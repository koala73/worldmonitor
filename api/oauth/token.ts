/**
 * POST /oauth/token
 *
 * U6 of plan 2026-05-10-001 (`feat-pro-mcp-clerk-auth-quota-plan`):
 *
 *   - `authorization_code` and `refresh_token` grants now branch on the
 *     consumed Redis record's `kind` discriminator. The resolver in
 *     `api/_oauth-token.js::resolveBearerToContext` reads existing tokens
 *     and Claude access records marked by accessRecord below.
 *
 *       Legacy (env-key path, written by `storeNewTokens`):
 *         oauth:token:<uuid>   = JSON.stringify("<sha256-hex-64>")
 *         oauth:refresh:<uuid> = JSON.stringify({client_id, api_key_hash, scope, family_id})
 *
 *       Pro (Clerk-grant path, written by `storeProTokens`):
 *         oauth:token:<uuid>   = JSON.stringify({kind:'pro', userId, mcpTokenId})
 *         oauth:refresh:<uuid> = JSON.stringify({kind:'pro', client_id, userId, mcpTokenId, scope, family_id})
 *
 *   - Pro refresh-grant additionally calls `validateProMcpToken(mcpTokenId)`
 *     against Convex (no positive cache; revoke must be authoritative on
 *     the next request — see U2). Null result → `invalid_grant` 400 (do
 *     NOT leak that the row was specifically revoked).
 *
 *   - Legacy `client_credentials` grant is intentionally untouched (see
 *     `storeLegacyToken`).
 *
 * Inner handler is exported as `tokenHandler(req, deps)` for unit tests
 * (mirrors `authorize-pro.ts`'s pattern). The default export wires the
 * production deps (Redis HTTP + Convex `validateProMcpToken`).
 */

import { Ratelimit } from '@upstash/ratelimit';
import { Redis } from '@upstash/redis';
import { upstashRedisOptions } from '../_upstash-redis-options.js';
// @ts-expect-error — JS module, no declaration file
import { getClientRateLimitKey, rateLimitErrorLevel, rateLimitFingerprintStage } from '../_rate-limit.js';
// @ts-expect-error — JS module, no declaration file
import { getPublicCorsHeaders } from '../_cors.js';
// @ts-expect-error — JS module, no declaration file
import { jsonResponse } from '../_json-response.js';
// @ts-expect-error — JS module, no declaration file
import { getOperatorKeys, keyFingerprint, sha256Hex, timingSafeIncludes, verifyPkceS256 } from '../_crypto.js';
// @ts-expect-error — JS module, no declaration file
import { isClientMetadataDocumentId, resolveOAuthClient } from './_client-metadata.js';
import { oauthRateLimitHeaders } from './_rate-limit-headers.js';
import { validateProMcpToken } from '../../server/_shared/pro-mcp-token';
import { exchangeEmaAssertion, resolveEmaWorkspace } from '../../server/_shared/ema-convex';
import { CLAUDE_MCP_CLIENT_ID, EMA_SETUP_SCOPE, EMA_SETUP_TOKEN_PREFIX } from '../../shared/ema-issuer.js';
import { mcpGrantName } from '../../shared/agent-client-source';
import { resolveMetadataOrigin } from '../_agent-metadata';
import {
  isPublishedMcpResource,
  loadIssuerKeySet,
  precheckAssertion,
  verifyAssertion,
  CLOCK_SKEW_SECONDS,
} from './_ema-assertion';
import type { ProMcpValidateUnion } from '../../server/_shared/pro-mcp-token';
// @ts-expect-error — JS module, no declaration file
import { captureSilentError } from '../_sentry-edge.js';
// @ts-expect-error — JS module, no declaration file
import { emitOAuthTokenUsage } from '../_usage-telemetry.js';
import {
  REFRESH_ATTEMPT_MARKER_TTL_SECONDS,
  REFRESH_REPLAY_GRACE_SECONDS,
  REFRESH_TTL_SECONDS,
  finalizeRefreshAttempt,
  markRefreshFamilyRevoked,
  parseRefreshSuccessor,
  persistRefreshFamilyPointer,
  rawRedisBeginRefreshAttempt,
  rawRedisFinalizeRefreshAttempt,
  rawRedisProtectFailedRefreshAttempt,
  rawRedisRestoreRefreshAttempt,
  refreshCommittedKey,
  refreshFamilyPointerKey,
  refreshFamilyRevocationKey,
  refreshSuccessorKey,
  restoreRefreshAttempt,
  serializeRefreshSuccessor,
} from './_refresh-recovery';
import type {
  PipelineCommand,
  PipelineResult,
  RefreshConsumeMiss,
  RefreshConsumeResult,
  RefreshRecoveryDeps,
  RefreshRestoreFailureContext,
} from './_refresh-recovery';

export const config = { runtime: 'edge' };

const TOKEN_TTL_SECONDS = 3600;
/** RFC 7523 JWT bearer grant carrying a Claude-issued identity assertion (EMA). */
export const JWT_BEARER_GRANT = 'urn:ietf:params:oauth:grant-type:jwt-bearer';
/** Express admin setup token: one PUT to /oauth/ema/trusted-issuer. */
const EMA_SETUP_TOKEN_TTL_SECONDS = 300;
const EMA_JTI_PREFIX = 'oauth:ema-jti:';
const EMA_UNVERIFIED_DESCRIPTION = 'The assertion could not be verified';
const CLIENT_TTL_SECONDS = 90 * 24 * 3600;

const NO_STORE = { 'Cache-Control': 'no-store', Pragma: 'no-cache' };

type WaitUntilCtx = { waitUntil: (promise: Promise<unknown>) => void };

interface TokenRateLimiter {
  limit(identifier: string): Promise<{ success: boolean; reason?: string }>;
}

type TokenRateLimitDecision =
  | { kind: 'allow' }
  | { kind: 'degraded' }
  | { kind: 'limited'; response: Response };

function jsonResp(body: unknown, status = 200): Response {
  return jsonResponse(body, status, { ...getPublicCorsHeaders('POST, OPTIONS'), ...NO_STORE });
}

function withRateLimitDegradedHeader(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set('X-RateLimit-Mode', 'degraded');
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

// Tight rate limiter for credential endpoint
let _rl: TokenRateLimiter | null = null;
let _rlOverride: TokenRateLimiter | null | undefined;
const DEGRADED_CAPTURE_DEDUP_MS = 60_000;
const lastDegradedCaptureAtByStage = new Map<string, number>();
const OAUTH_RATE_LIMIT_KEY_PATTERN = /rl:oauth-token(?:-ema|-ema-sub)?:(?:cid|cred|ip|sub):[^"\\]+/g;

function getRatelimit(): TokenRateLimiter | null {
  if (_rlOverride !== undefined) return _rlOverride;
  if (_rl) return _rl;
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return null;
  _rl = new Ratelimit({
    redis: new Redis(upstashRedisOptions(url, token)),
    limiter: Ratelimit.slidingWindow(10, '60 s'),
    prefix: 'rl:oauth-token',
    analytics: false,
  });
  return _rl;
}

// Enterprise Managed Auth exchanges arrive from Claude's servers, one per
// member per hour across every customer, so they get their own per-IP budget
// (an attacker choosing grant_type gains at most this tier, and every
// assertion still clears the free claim checks before any Convex call), plus a
// per-member budget once the signature verifies.
let _emaRl: TokenRateLimiter | null = null;
let _emaSubjectRl: TokenRateLimiter | null = null;
let _emaSubjectRlOverride: TokenRateLimiter | null | undefined;

function getEmaRatelimit(): TokenRateLimiter | null {
  if (_rlOverride !== undefined) return _rlOverride;
  if (_emaRl) return _emaRl;
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return null;
  _emaRl = new Ratelimit({
    redis: new Redis(upstashRedisOptions(url, token)),
    limiter: Ratelimit.slidingWindow(120, '60 s'),
    prefix: 'rl:oauth-token-ema',
    analytics: false,
  });
  return _emaRl;
}

function getEmaSubjectRatelimit(): TokenRateLimiter | null {
  if (_emaSubjectRlOverride !== undefined) return _emaSubjectRlOverride;
  if (_emaSubjectRl) return _emaSubjectRl;
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return null;
  _emaSubjectRl = new Ratelimit({
    redis: new Redis(upstashRedisOptions(url, token)),
    limiter: Ratelimit.slidingWindow(10, '60 s'),
    prefix: 'rl:oauth-token-ema-sub',
    analytics: false,
  });
  return _emaSubjectRl;
}

/** Test-only: per-member EMA limiter; `null` disables it. */
export function __setOAuthTokenEmaSubjectRatelimitForTest(rl: TokenRateLimiter | null | undefined): void {
  _emaSubjectRlOverride = rl;
}

/**
 * Test-only limiter injection. `null` forces the unconfigured path; omit via
 * `__resetOAuthTokenRateLimitForTest` to restore production construction.
 */
export function __setOAuthTokenRatelimitForTest(rl: TokenRateLimiter | null): void {
  _rlOverride = rl;
}

export function __resetOAuthTokenRateLimitForTest(): void {
  _rl = null;
  _rlOverride = undefined;
  _emaRl = null;
  _emaSubjectRl = null;
  _emaSubjectRlOverride = undefined;
  lastDegradedCaptureAtByStage.clear();
}

/**
 * Bounded ops signal when the token limiter cannot decide. Deduped per isolate
 * per stage so an Upstash outage does not mint one Sentry event per POST.
 * Logs and Sentry extras never include client secrets, codes, refresh tokens,
 * or full client identifiers (#7270).
 */
function boundedGrantTag(grantType: string | null): string {
  if (
    grantType === 'authorization_code'
    || grantType === 'refresh_token'
    || grantType === 'client_credentials'
  ) {
    return grantType;
  }
  if (grantType === JWT_BEARER_GRANT) return 'jwt_bearer';
  return grantType ? 'other' : 'none';
}

/**
 * `@upstash/redis` embeds the serialized command body in non-2xx errors.
 * Sliding-window keys contain the full limiter identifier, which must not
 * reach logs or Sentry (#7270).
 */
function sanitizeTokenRateLimitError(err: unknown): Error {
  const raw = err instanceof Error ? err.message : String(err);
  const msg = raw.replace(OAUTH_RATE_LIMIT_KEY_PATTERN, 'rl:oauth-token:<redacted>');
  if (err instanceof Error && msg === raw) return err;
  const sanitized = new Error(msg);
  if (err instanceof Error) {
    sanitized.name = err.name;
    if (typeof err.stack === 'string') {
      sanitized.stack = err.stack.split(raw).join(msg);
    }
  }
  return sanitized;
}

function reportTokenRateLimitDegraded(
  stage: string,
  err: unknown,
  ctx: WaitUntilCtx | undefined,
  grantType: string | null,
): void {
  const now = Date.now();
  const last = lastDegradedCaptureAtByStage.get(stage);
  if (last !== undefined && now - last < DEGRADED_CAPTURE_DEDUP_MS) return;
  lastDegradedCaptureAtByStage.set(stage, now);

  const sanitized = sanitizeTokenRateLimitError(err);
  const msg = sanitized.message;
  console.error(`[rate-limit] redis-error stage=${stage} msg=${msg}`);
  captureSilentError(sanitized, {
    tags: {
      surface: 'api',
      component: 'rate-limit',
      route: 'api/oauth/token',
      stage,
      grant: boundedGrantTag(grantType),
    },
    fingerprint: ['rate-limit', 'redis-error', rateLimitFingerprintStage(stage)],
    ctx,
    level: rateLimitErrorLevel(stage, sanitized.message),
  });
}

async function validateSecret(secret: string | null | undefined): Promise<boolean> {
  if (!secret) return false;
  const validKeys = getOperatorKeys();
  return timingSafeIncludes(secret, validKeys);
}

// ---------------------------------------------------------------------------
// Production Redis helpers (raw `oauth:*` keys, no env-prefix). Mirror the
// shape used by `api/oauth/authorize.js` so both sides agree on key bytes.
// ---------------------------------------------------------------------------

async function rawRedisPipeline(commands: PipelineCommand[]): Promise<PipelineResult[] | null> {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return null;
  try {
    const resp = await fetch(`${url}/pipeline`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'User-Agent': 'worldmonitor-edge/1.0' },
      body: JSON.stringify(commands),
      signal: AbortSignal.timeout(3_000),
    });
    if (!resp.ok) return null;
    return (await resp.json().catch(() => null)) as PipelineResult[] | null;
  } catch {
    return null;
  }
}

/**
 * Atomic GETDEL — read and delete in one round-trip. Returns null on genuine
 * key-miss; throws on transport/HTTP failure so callers can distinguish
 * "expired/used" from "storage unavailable".
 */
async function rawRedisGetDel(key: string): Promise<unknown | null> {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) throw new Error('Redis not configured');
  const resp = await fetch(`${url}/getdel/${encodeURIComponent(key)}`, {
    headers: { Authorization: `Bearer ${token}`, 'User-Agent': 'worldmonitor-edge/1.0' },
    signal: AbortSignal.timeout(3_000),
  });
  if (!resp.ok) throw new Error(`Redis HTTP ${resp.status}`);
  const data = (await resp.json()) as { result?: string | null };
  if (!data?.result) return null;
  try {
    return JSON.parse(data.result);
  } catch {
    return null;
  }
}

/** Returns null on genuine key-miss; throws on transport/HTTP failure. */
async function rawRedisGet(key: string): Promise<unknown | null> {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) throw new Error('Redis not configured');
  const resp = await fetch(`${url}/get/${encodeURIComponent(key)}`, {
    headers: { Authorization: `Bearer ${token}`, 'User-Agent': 'worldmonitor-edge/1.0' },
    signal: AbortSignal.timeout(3_000),
  });
  if (!resp.ok) throw new Error(`Redis HTTP ${resp.status}`);
  const data = (await resp.json()) as { result?: string | null };
  if (!data?.result) return null;
  try {
    return JSON.parse(data.result);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Token-record writers — split by shape so the pipeline values are obvious
// at the call site and tests can assert one writer was used (not the other).
// ---------------------------------------------------------------------------

/**
 * Legacy `client_credentials` writer — 16-char fingerprint, NOT the full
 * SHA-256. Backward compat with `oauth:token:<uuid>` records that pre-date
 * the authorization-code flow. Untouched by U6.
 */
async function storeLegacyToken(
  pipeline: (commands: PipelineCommand[]) => Promise<PipelineResult[] | null>,
  uuid: string,
  apiKey: string,
): Promise<boolean> {
  const fingerprint = await keyFingerprint(apiKey);
  const results = await pipeline([
    ['SET', `oauth:token:${uuid}`, JSON.stringify(fingerprint), 'EX', TOKEN_TTL_SECONDS],
  ]);
  return Array.isArray(results) && results[0]?.result === 'OK';
}

// Only the validated OAuth client selects this restriction. Keep it with
// the access record so a proxy dropping the caller's headers cannot lift it.
function accessRecord(clientId: string, record: string | Record<string, unknown>): string {
  if (!clientId.startsWith('https://claude.ai/')) return JSON.stringify(record);
  const fields = typeof record === 'string' ? { kind: 'env_key', api_key_hash: record } : record;
  return JSON.stringify({ ...fields, claude: true });
}

/**
 * Legacy `authorization_code` / `refresh_token` writer.
 *
 * Only Claude access records use the host marker above. Refresh records
 * still carry client_id and regenerate the marker on rotation.
 * GHSA-f6gj also writes sibling family pointers used for reuse containment:
 *   oauth:token:<uuid>   = JSON.stringify("<sha256-hex-64>")
 *   oauth:refresh:<uuid> = JSON.stringify({client_id, api_key_hash, scope, family_id})
 *   oauth:tokenfam:<uuid> = JSON.stringify(family_id)
 *   oauth:famptr:<uuid>   = JSON.stringify(family_id)
 */
async function storeNewTokens(
  pipeline: (commands: PipelineCommand[]) => Promise<PipelineResult[] | null>,
  accessUuid: string,
  refreshUuid: string,
  apiKeyHash: string,
  clientId: string,
  scope: string,
  familyId: string,
  kind?: 'user_key',
  successor?: RefreshSuccessorWrite,
): Promise<boolean> {
  return storeTokenSetWithSuccessor(
    pipeline,
    [
      ['SET', `oauth:token:${accessUuid}`, accessRecord(clientId, kind === 'user_key' ? { kind, api_key_hash: apiKeyHash, scope } : apiKeyHash), 'EX', TOKEN_TTL_SECONDS],
      ['SET', accessTokenFamilyKey(accessUuid), JSON.stringify(familyId), 'EX', TOKEN_TTL_SECONDS],
      [
        'SET',
        `oauth:refresh:${refreshUuid}`,
        JSON.stringify({ kind, client_id: clientId, api_key_hash: apiKeyHash, scope, family_id: familyId }),
        'EX',
        REFRESH_TTL_SECONDS,
      ],
      // Persistent family pointer (GHSA-f6gj): survives the GETDEL of the refresh
      // record so a later replay of this token can be traced to its family and
      // trigger family revocation. Same TTL as the refresh token.
      ['SET', refreshFamilyPointerKey(refreshUuid), JSON.stringify(familyId), 'EX', REFRESH_TTL_SECONDS],
    ],
    successor,
  );
}

/**
 * Replay grace record for a rotation (SM-092): written right after the rotated
 * token records succeed so commit markers are never published if a token record
 * write failed. Absent on the code exchange, which replaces no token.
 */
interface RefreshSuccessorWrite {
  /** `oauth:famsucc:<sha256 of the token being rotated away>` */
  key: string;
  /** `oauth:famrot:<sha256 of the token being rotated away>` */
  committedKey: string;
  value: string;
}

/**
 * Write all token records first, then publish `oauth:famsucc:` (replay grace),
 * and only after that succeeds publish `oauth:famrot:` (commit marker).
 *
 * Upstash pipelines execute each command independently without transaction
 * rollback: sequencing the three steps ensures neither an entry-level
 * `oauth:refresh:` error nor an entry-level `oauth:famsucc:` error can leave
 * `oauth:famrot:` published without a readable grace record (which would block
 * rollback and cause a normal same-client retry to revoke its own family).
 */
async function storeTokenSetWithSuccessor(
  pipeline: (commands: PipelineCommand[]) => Promise<PipelineResult[] | null>,
  tokenCommands: PipelineCommand[],
  successor?: RefreshSuccessorWrite,
): Promise<boolean> {
  const tokenResults = await pipeline(tokenCommands);
  if (!Array.isArray(tokenResults) || !tokenResults.every((r) => r?.result === 'OK')) {
    return false;
  }
  if (!successor) return true;
  const graceResults = await pipeline([
    ['SET', successor.key, successor.value, 'EX', REFRESH_REPLAY_GRACE_SECONDS],
  ]);
  if (!Array.isArray(graceResults) || !graceResults.every((r) => r?.result === 'OK')) {
    return false;
  }
  const committedResults = await pipeline([
    ['SET', successor.committedKey, '1', 'EX', REFRESH_ATTEMPT_MARKER_TTL_SECONDS],
  ]);
  return Array.isArray(committedResults) && committedResults.every((r) => r?.result === 'OK');
}

/**
 * NEW Pro writer — for tokens issued via the Clerk-grant `/oauth/authorize-pro`
 * flow. Produces the discriminated `kind:'pro'` shape consumed by
 * `resolveBearerToContext` (see `api/_oauth-token.js`).
 *
 * Pipeline values:
 *   oauth:token:<uuid>   = JSON.stringify({kind:'pro', userId, mcpTokenId})
 *   oauth:refresh:<uuid> = JSON.stringify({kind:'pro', client_id, userId, mcpTokenId, scope, family_id})
 *   oauth:tokenfam:<uuid> = JSON.stringify(family_id)
 *   oauth:famptr:<uuid>   = JSON.stringify(family_id)
 *
 * `family_id` is preserved across refresh rotation and, together with the
 * persistent `oauth:famptr:<uuid>` pointer, powers reuse-detection family
 * revocation (GHSA-f6gj) — replaying a rotated token revokes the whole family.
 */
async function storeProTokens(
  pipeline: (commands: PipelineCommand[]) => Promise<PipelineResult[] | null>,
  accessUuid: string,
  refreshUuid: string,
  userId: string,
  mcpTokenId: string,
  clientId: string,
  scope: string,
  familyId: string,
  successor?: RefreshSuccessorWrite,
): Promise<boolean> {
  return storeTokenSetWithSuccessor(
    pipeline,
    [
      [
        'SET',
        `oauth:token:${accessUuid}`,
        accessRecord(clientId, { kind: 'pro', userId, mcpTokenId, scope }),
        'EX',
        TOKEN_TTL_SECONDS,
      ],
      ['SET', accessTokenFamilyKey(accessUuid), JSON.stringify(familyId), 'EX', TOKEN_TTL_SECONDS],
      [
        'SET',
        `oauth:refresh:${refreshUuid}`,
        JSON.stringify({ kind: 'pro', client_id: clientId, userId, mcpTokenId, scope, family_id: familyId }),
        'EX',
        REFRESH_TTL_SECONDS,
      ],
      // Persistent family pointer (GHSA-f6gj) — see storeNewTokens.
      ['SET', refreshFamilyPointerKey(refreshUuid), JSON.stringify(familyId), 'EX', REFRESH_TTL_SECONDS],
    ],
    successor,
  );
}

function accessTokenFamilyKey(accessToken: string): string {
  return `oauth:tokenfam:${accessToken}`;
}

// ---------------------------------------------------------------------------
// Inner handler — exported for unit tests with injected deps.
// ---------------------------------------------------------------------------

export interface TokenHandlerDeps extends RefreshRecoveryDeps {
  /** Atomic GETDEL on `oauth:code:<code>`. Throws on transport failure. */
  redisGetDel: (key: string) => Promise<unknown | null>;
  /** Non-consuming parsed read of raw `oauth:*` keys. Throws on transport failure. */
  redisGet: (key: string) => Promise<unknown | null>;
  /** Pipeline writer used by the three storeXxx writers + the sliding TTL EXPIRE. */
  redisPipeline: (commands: PipelineCommand[]) => Promise<PipelineResult[] | null>;
  /**
   * Convex round-trip — discriminated union. Refresh-grant branches on the
   * `ok` discriminator: `valid` rotates, `revoked` returns invalid_grant
   * (consumes the token), `transient` restores the token to Redis and
   * returns 503 + Retry-After (so a Convex blip doesn't force re-auth).
   * F3 of the U7+U8 review pass.
   */
  validateProMcpToken: typeof validateProMcpToken;
  /** Random UUID — injectable so tests can assert specific ids in the response payload. */
  randomUuid: () => string;
  /** Attempt id used to fence one consumed refresh-token recovery. */
  randomPointerId: () => string;
  /** Optional Vercel isolate context so limiter Sentry/usage survive teardown. */
  ctx?: WaitUntilCtx;
  /** Fetch for CIMD client metadata documents; defaults to the global fetch. */
  fetchClientMetadata?: typeof fetch;
  /** Fetch for EMA issuer configuration and key sets; defaults to the global fetch. */
  fetchIssuerKeys?: typeof fetch;
  /** EMA Convex lookups; default to server/_shared/ema-convex.ts. */
  emaResolveWorkspace?: typeof resolveEmaWorkspace;
  emaExchange?: typeof exchangeEmaAssertion;
  /** Clock for the EMA grant; defaults to Date.now. */
  nowMs?: () => number;
}

interface CodeDataPro {
  kind: 'pro';
  userId: string;
  mcpTokenId: string;
  client_id: string;
  redirect_uri: string;
  code_challenge: string;
  scope?: string;
}

/** Written by authorize-pro for an approved express setup (`ema_issuer:manage`). */
interface CodeDataEmaSetup {
  kind: 'ema_setup';
  userId: string;
  accountId: string;
  client_id: string;
  redirect_uri: string;
  code_challenge: string;
  scope: string;
  /** The issuer the client discovered; the setup endpoint shares its origin. */
  iss: string;
}

interface CodeDataLegacy {
  client_id: string;
  redirect_uri: string;
  code_challenge: string;
  scope?: string;
  api_key_hash: string;
  kind?: 'user_key';
}

interface RefreshDataPro {
  kind: 'pro';
  client_id: string;
  userId: string;
  mcpTokenId: string;
  scope: string;
  family_id: string;
}

interface RefreshDataLegacy {
  client_id: string;
  api_key_hash: string;
  scope: string;
  family_id: string;
  kind?: 'user_key';
}

// ---------------------------------------------------------------------------
// Per-grant handlers — extracted so the top-level `tokenHandler` stays under
// the cognitive-complexity threshold (biome lint rule). Each helper assumes
// rate-limiting + method dispatch already happened at the caller.
// ---------------------------------------------------------------------------

async function handleAuthorizationCode(
  params: URLSearchParams,
  clientId: string | null,
  deps: TokenHandlerDeps,
): Promise<Response> {
  const code = params.get('code');
  const codeVerifier = params.get('code_verifier');
  const redirectUri = params.get('redirect_uri');

  if (!code || !codeVerifier || !clientId || !redirectUri) {
    return jsonResp(
      {
        error: 'invalid_request',
        error_description: 'Missing required parameters: code, code_verifier, client_id, redirect_uri',
      },
      400,
    );
  }

  // Validate code_verifier format before any crypto work
  if (
    codeVerifier.length < 43 ||
    codeVerifier.length > 128 ||
    !/^[A-Za-z0-9\-._~]+$/.test(codeVerifier)
  ) {
    return jsonResp(
      {
        error: 'invalid_request',
        error_description: 'code_verifier must be 43-128 URL-safe characters [A-Za-z0-9-._~]',
      },
      400,
    );
  }

  // A CIMD client is resolved before the code is consumed: it may need a live
  // fetch of its metadata document (always, for a no-store document such as
  // VS Code's), and a vendor blip there must answer a retryable 503 with the
  // code still redeemable, not burn it (#9244). DCR keeps its original order.
  const cimdClient = isClientMetadataDocumentId(clientId);
  if (cimdClient) {
    const clientCheck = await checkClientExists(deps, clientId);
    if (clientCheck) return clientCheck;
  }

  // Atomically consume the auth code (GETDEL — prevents concurrent exchange race).
  let codeData: CodeDataPro | CodeDataEmaSetup | CodeDataLegacy | null;
  try {
    codeData = (await deps.redisGetDel(`oauth:code:${code}`)) as CodeDataPro | CodeDataEmaSetup | CodeDataLegacy | null;
  } catch {
    return jsonResp(
      { error: 'server_error', error_description: 'Auth service temporarily unavailable. Please retry.' },
      503,
    );
  }
  if (!codeData) {
    return jsonResp(
      { error: 'invalid_grant', error_description: 'Authorization code is invalid, expired, or already used' },
      400,
    );
  }
  if (codeData.client_id !== clientId) {
    return jsonResp({ error: 'invalid_grant', error_description: 'client_id mismatch' }, 400);
  }
  if (codeData.redirect_uri !== redirectUri) {
    return jsonResp({ error: 'invalid_grant', error_description: 'redirect_uri mismatch' }, 400);
  }

  // Verify PKCE (same for both kinds)
  const pkceVerify = await verifyPkceS256(codeVerifier, codeData.code_challenge);
  if (pkceVerify === null) {
    return jsonResp({ error: 'invalid_request', error_description: 'Malformed PKCE parameters' }, 400);
  }
  if (pkceVerify === false) {
    return jsonResp(
      { error: 'invalid_grant', error_description: 'code_verifier does not match code_challenge' },
      400,
    );
  }

  if (!cimdClient) {
    const clientCheck = await checkClientExists(deps, clientId);
    if (clientCheck) return clientCheck;
  }

  const accessUuid = deps.randomUuid();

  if (codeData.kind === 'ema_setup') {
    return issueEmaSetupToken(codeData, accessUuid, deps);
  }

  const refreshUuid = deps.randomUuid();
  const familyId = deps.randomUuid();

  // Pro records carry `userId` + `mcpTokenId`; API-key records carry a hash.
  if (codeData.kind === 'pro') {
    const scope = codeData.scope ?? 'mcp_pro';
    const stored = await storeProTokens(
      deps.redisPipeline,
      accessUuid,
      refreshUuid,
      codeData.userId,
      codeData.mcpTokenId,
      clientId,
      scope,
      familyId,
    );
    if (!stored) {
      return jsonResp({ error: 'server_error', error_description: 'Token storage failed' }, 500);
    }
    return jsonResp({
      access_token: accessUuid,
      token_type: 'Bearer',
      expires_in: TOKEN_TTL_SECONDS,
      refresh_token: refreshUuid,
      scope,
    });
  }

  // Preserve dashboard-key identity; only operator keys use the legacy shape.
  const scope = codeData.scope ?? 'mcp';
  const stored = await storeNewTokens(
    deps.redisPipeline,
    accessUuid,
    refreshUuid,
    codeData.api_key_hash,
    clientId,
    scope,
    familyId,
    codeData.kind,
  );
  if (!stored) {
    return jsonResp({ error: 'server_error', error_description: 'Token storage failed' }, 500);
  }
  return jsonResp({
    access_token: accessUuid,
    token_type: 'Bearer',
    expires_in: TOKEN_TTL_SECONDS,
    refresh_token: refreshUuid,
    scope,
  });
}

async function handleRefreshToken(
  params: URLSearchParams,
  clientId: string | null,
  deps: TokenHandlerDeps,
): Promise<Response> {
  const refreshToken = params.get('refresh_token');

  if (!refreshToken || !clientId) {
    return jsonResp(
      {
        error: 'invalid_request',
        error_description: 'Missing required parameters: refresh_token, client_id',
      },
      400,
    );
  }

  // Consume the refresh record and create a recovery attempt in one Redis
  // script. A concurrent miss can then distinguish an in-flight attempt from
  // proven replay without changing the rollback-compatible family pointer.
  let consume: RefreshConsumeResult;
  try {
    consume = await deps.redisBeginRefreshAttempt(refreshToken, deps.randomPointerId());
  } catch {
    return temporaryAuthFailure();
  }

  if (consume.kind === 'miss') {
    return answerRefreshMiss(consume, refreshToken, clientId, deps);
  }

  const refreshData = consume.refreshData as RefreshDataPro | RefreshDataLegacy;
  const attemptValue = consume.attemptValue;
  const expiresAtMs = consume.expiresAtMs ?? null;
  if (!refreshData || typeof refreshData !== 'object') {
    return temporaryAuthFailure();
  }

  if (refreshData.client_id !== clientId) {
    if (!(await finalizeRefreshAttempt(deps, refreshToken, attemptValue))) return temporaryAuthFailure();
    return jsonResp({ error: 'invalid_grant', error_description: 'client_id mismatch' }, 400);
  }

  // New writes always use JSON.stringify(familyId). The old handler at the
  // merge base reads this exact shape, so rollback and mixed-version traffic
  // preserve replay revocation.
  let pointerStored = !refreshData.family_id;
  try {
    if (refreshData.family_id) {
      pointerStored = await persistRefreshFamilyPointer(deps, refreshToken, refreshData.family_id);
    }
  } catch {
    pointerStored = false;
  }
  if (!pointerStored) {
    await restoreRefreshAttempt(
      deps,
      refreshToken,
      attemptValue,
      refreshData,
      refreshData.family_id,
      'persist-family-pointer',
      expiresAtMs,
    );
    return temporaryAuthFailure();
  }

  // Reuse-detection containment (GHSA-f6gj): if this token's family was revoked
  // because a sibling token was replayed, refuse to rotate. The atomic claim
  // already consumed this token, so a revoked family forces the client to
  // re-authorize — this is what kills the attacker's rotated token (and the
  // victim's) once reuse is detected. Unknown revocation state is fail-closed:
  // restore the consumed token best-effort and ask the client to retry.
  if (refreshData.family_id) {
    let familyRevoked = false;
    try {
      familyRevoked = (await deps.redisGet(refreshFamilyRevocationKey(refreshData.family_id))) != null;
    } catch {
      await restoreRefreshAttempt(
        deps,
        refreshToken,
        attemptValue,
        refreshData,
        refreshData.family_id,
        'read-family-revocation',
        expiresAtMs,
      );
      return temporaryAuthFailure();
    }
    if (familyRevoked) {
      if (!(await finalizeRefreshAttempt(deps, refreshToken, attemptValue))) return temporaryAuthFailure();
      return invalidRefreshGrant();
    }
  }

  const clientCheck = await checkClientExists(deps, clientId);
  if (clientCheck) {
    const restored = await restoreRefreshAttempt(
      deps,
      refreshToken,
      attemptValue,
      refreshData,
      refreshData.family_id,
      'client-validation',
      expiresAtMs,
    );
    return restored ? clientCheck : temporaryAuthFailure();
  }

  const accessUuid = deps.randomUuid();
  const newRefreshUuid = deps.randomUuid();
  const refreshTokenHash = await sha256Hex(refreshToken);
  const successorKey = refreshSuccessorKey(refreshTokenHash);
  const committedKey = refreshCommittedKey(refreshTokenHash);
  const orphanKeys = [
    `oauth:token:${accessUuid}`,
    accessTokenFamilyKey(accessUuid),
    `oauth:refresh:${newRefreshUuid}`,
    refreshFamilyPointerKey(newRefreshUuid),
  ];

  if (refreshData.kind === 'pro') {
    // F3 (U7+U8 review pass): branch on the discriminated-union result so
    // a transient Convex blip does NOT consume the refresh token. The
    // atomic claim replaced the token with a marker; on `transient` we
    // best-effort write it BACK with the original TTL and return 503,
    // letting the client retry once Convex recovers.
    //
    // userId-mismatch defensive check on the `valid` branch: if Convex
    // ever returns a different user for this tokenId (impossible under
    // U1's schema, but cheap), refuse rather than silently rotate to the
    // wrong identity.
    const validation: ProMcpValidateUnion = await deps.validateProMcpToken(
      refreshData.mcpTokenId,
      { recordUsage: false },
    );

    if (validation.ok === 'transient') {
      // Restore the user's refresh token after the claim because Convex has not
      // ruled it revoked. Put it back so the
      // next attempt can succeed once the blip clears. Restore the family
      // pointer in the same operation so a restored near-expiry token cannot
      // outlive its replay-detection pointer.
      // If restoration fails, preserve a family-free recovery tombstone. The
      // retry must not be misclassified as reuse and revoke every sibling
      // session in the family (GHSA-f6gj).
      await restoreRefreshAttempt(
        deps,
        refreshToken,
        attemptValue,
        refreshData,
        refreshData.family_id,
        'convex-transient',
        expiresAtMs,
      );
      return temporaryAuthFailure();
    }

    if (validation.ok === 'revoked' || validation.userId !== refreshData.userId) {
      // Authoritatively revoked OR cross-user binding violation. The
      // refresh token is genuinely consumed (GETDEL); collapse to
      // `invalid_grant` so the client re-authorizes. Same opaque error
      // copy in both cases — don't leak revoked vs. cross-user.
      if (!(await finalizeRefreshAttempt(deps, refreshToken, attemptValue))) return temporaryAuthFailure();
      return invalidRefreshGrant();
    }

    const scope = refreshData.scope ?? 'mcp_pro';
    const stored = await storeProTokens(
      deps.redisPipeline,
      accessUuid,
      newRefreshUuid,
      refreshData.userId,
      refreshData.mcpTokenId,
      clientId,
      scope,
      refreshData.family_id,
      refreshSuccessorWrite(successorKey, committedKey, clientId, accessUuid, newRefreshUuid, scope),
    );
    if (!stored) {
      await restoreRefreshAttempt(
        deps,
        refreshToken,
        attemptValue,
        refreshData,
        refreshData.family_id,
        'store-rotated-token',
        expiresAtMs,
        orphanKeys,
      );
      return temporaryAuthFailure();
    }
    if (!(await finalizeRefreshAttempt(deps, refreshToken, attemptValue))) return temporaryAuthFailure();
    return jsonResp({
      access_token: accessUuid,
      token_type: 'Bearer',
      expires_in: TOKEN_TTL_SECONDS,
      refresh_token: newRefreshUuid,
      scope,
    });
  }

  // Preserve dashboard-key identity across refresh rotation.
  const scope = refreshData.scope ?? 'mcp';
  const stored = await storeNewTokens(
    deps.redisPipeline,
    accessUuid,
    newRefreshUuid,
    refreshData.api_key_hash,
    clientId,
    scope,
    refreshData.family_id,
    refreshData.kind,
    refreshSuccessorWrite(successorKey, committedKey, clientId, accessUuid, newRefreshUuid, scope),
  );
  if (!stored) {
    await restoreRefreshAttempt(
      deps,
      refreshToken,
      attemptValue,
      refreshData,
      refreshData.family_id,
      'store-rotated-token',
      expiresAtMs,
      orphanKeys,
    );
    return temporaryAuthFailure();
  }
  if (!(await finalizeRefreshAttempt(deps, refreshToken, attemptValue))) return temporaryAuthFailure();
  return jsonResp({
    access_token: accessUuid,
    token_type: 'Bearer',
    expires_in: TOKEN_TTL_SECONDS,
    refresh_token: newRefreshUuid,
    scope,
  });
}

/**
 * A refresh token that is not on file. Order matters: grace evidence first,
 * then in-flight evidence, then proven replay.
 *
 * 1. Replay grace (SM-092). A successor record means this token was rotated
 *    less than REFRESH_REPLAY_GRACE_SECONDS ago. The client that rotated it
 *    gets the same pair back while the successor refresh token is still
 *    unused, so a retry after a lost response, a lost finalize, or a duplicate
 *    concurrent refresh converges on the live pair instead of revoking it.
 * 2. In-flight or failed recovery keeps the retryable answer.
 * 3. An orphaned claim (attempt expired, marker still present) is a lost
 *    consume response: nothing rotated, nobody holds a successor. The token
 *    is gone, but that is not reuse.
 * 4. Everything else is reuse of a rotated token (GHSA-f6gj): outside the
 *    window, from a different client, or after the successor itself rotated.
 *    Revoke the family so neither the attacker's nor the victim's chain
 *    survives. Unknown revocation state stays fail-closed and retryable.
 */
async function answerRefreshMiss(
  consume: RefreshConsumeMiss,
  refreshToken: string,
  clientId: string,
  deps: TokenHandlerDeps,
): Promise<Response> {
  let successor: RefreshSuccessorLookup;
  try {
    successor = await replayRefreshSuccessor(consume, refreshToken, clientId, deps);
  } catch {
    return temporaryAuthFailure();
  }
  if (successor.kind === 'replay') return successor.response;

  // Only treat an in-flight/orphaned claim as non-reuse when no rotation
  // committed. Once a rotation committed (`successor.kind === 'reuse'`),
  // presenting the old token from another client, past grace, or after the
  // successor moved is proven reuse and must revoke the family even if the
  // original request's finalize failed and left the attempt marker behind.
  if (successor.kind === 'none') {
    if (consume.recoveryPending) return temporaryAuthFailure();
    if (consume.attemptMarkerPresent) return invalidRefreshGrant();
  }

  try {
    if (consume.familyId && !(await markRefreshFamilyRevoked(deps, consume.familyId))) {
      return temporaryAuthFailure();
    }
  } catch {
    return temporaryAuthFailure();
  }
  return invalidRefreshGrant();
}

type RefreshSuccessorLookup =
  | { kind: 'replay'; response: Response }
  | { kind: 'reuse' }
  | { kind: 'none' };

/**
 * Resolve replay grace or proven post-commit reuse for a consumed refresh
 * token. Throws on transport failure so the caller stays retryable rather than
 * guessing at replay.
 */
async function replayRefreshSuccessor(
  consume: RefreshConsumeMiss,
  refreshToken: string,
  clientId: string,
  deps: TokenHandlerDeps,
): Promise<RefreshSuccessorLookup> {
  const tokenHash = await sha256Hex(refreshToken);
  let record = parseRefreshSuccessor(
    await deps.redisGet(refreshSuccessorKey(tokenHash)),
  );
  if (!record) {
    if (
      (consume.recoveryPending || consume.attemptMarkerPresent)
      && (await deps.redisGet(refreshCommittedKey(tokenHash))) != null
    ) {
      // A concurrent store pipeline writes oauth:famsucc: before oauth:famrot:.
      // If it committed between our two reads, re-reading oauth:famsucc: now
      // observes the live successor so a normal same-client retry converges on
      // it instead of falsely revoking its own family; only if oauth:famsucc:
      // is still absent did its grace window already expire.
      record = parseRefreshSuccessor(
        await deps.redisGet(refreshSuccessorKey(tokenHash)),
      );
      if (!record) return { kind: 'reuse' };
    } else {
      return { kind: 'none' };
    }
  }
  if (record.client_id !== clientId) return { kind: 'reuse' };
  if (Date.now() - record.issued_at >= REFRESH_REPLAY_GRACE_SECONDS * 1000) {
    return { kind: 'reuse' };
  }

  // Only an unused successor is handed back. Once it has been consumed (a
  // live record is replaced by the in-flight marker, then deleted), the old
  // token's holder is behind by two rotations: that is reuse, not a retry.
  const successorRefresh = await deps.redisGet(`oauth:refresh:${record.refresh_token}`) as
    | { kind?: string; family_id?: string }
    | null;
  if (!successorRefresh || typeof successorRefresh !== 'object' || successorRefresh.kind === 'refresh_attempt') {
    return { kind: 'reuse' };
  }
  // A family revoked meanwhile stays contained: the bearer resolver would
  // already reject the pair, so do not hand it out in the first place.
  if (
    successorRefresh.family_id
    && (await deps.redisGet(refreshFamilyRevocationKey(successorRefresh.family_id))) != null
  ) {
    return { kind: 'reuse' };
  }

  const elapsedSeconds = Math.max(0, Math.floor((Date.now() - record.issued_at) / 1000));
  return {
    kind: 'replay',
    response: jsonResp({
      access_token: record.access_token,
      token_type: 'Bearer',
      expires_in: Math.max(1, TOKEN_TTL_SECONDS - elapsedSeconds),
      refresh_token: record.refresh_token,
      scope: record.scope,
    }),
  };
}

/** Grace record + commit marker for the pair that replaces the token at `key`, stamped with the rotation time. */
function refreshSuccessorWrite(
  key: string,
  committedKey: string,
  clientId: string,
  accessToken: string,
  refreshToken: string,
  scope: string,
): RefreshSuccessorWrite {
  return {
    key,
    committedKey,
    value: serializeRefreshSuccessor({
      client_id: clientId,
      access_token: accessToken,
      refresh_token: refreshToken,
      scope,
      issued_at: Date.now(),
    }),
  };
}

/**
 * Express admin setup: the code an enterprise admin approved for
 * `ema_issuer:manage` becomes a single-use setup token, stored apart from MCP
 * access tokens (`oauth:token:*`) so the MCP server never accepts it, and only
 * api/oauth/ema-trusted-issuer.ts reads it. No refresh token.
 */
async function issueEmaSetupToken(
  codeData: CodeDataEmaSetup,
  accessUuid: string,
  deps: TokenHandlerDeps,
): Promise<Response> {
  const expiresAt = Math.floor((deps.nowMs ?? Date.now)() / 1000) + EMA_SETUP_TOKEN_TTL_SECONDS;
  const results = await deps.redisPipeline([
    [
      'SET',
      `${EMA_SETUP_TOKEN_PREFIX}${accessUuid}`,
      JSON.stringify({ userId: codeData.userId, accountId: codeData.accountId, client_id: codeData.client_id, expiresAt }),
      'EX',
      EMA_SETUP_TOKEN_TTL_SECONDS,
    ],
  ]);
  if (!Array.isArray(results) || results[0]?.result !== 'OK') {
    return jsonResp({ error: 'server_error', error_description: 'Token storage failed' }, 500);
  }
  return jsonResp({
    access_token: accessUuid,
    token_type: 'Bearer',
    expires_in: EMA_SETUP_TOKEN_TTL_SECONDS,
    scope: EMA_SETUP_SCOPE,
    ema_setup_endpoint: `${codeData.iss}/oauth/ema/trusted-issuer`,
  });
}

function emaInvalidGrant(description: string): Response {
  return jsonResp({ error: 'invalid_grant', error_description: description }, 400);
}

const EMA_PRECHECK_DESCRIPTIONS: Record<string, string> = {
  issuer: 'Only Claude-issued assertions are accepted; iss must be https://identity.anthropic.com/issuers/<issuer-id>',
  audience: 'aud must be this authorization server\'s issuer',
  client_id: 'The assertion client_id does not match this request',
  exp: 'The assertion has expired',
  iat: 'The assertion was issued in the future',
  email: 'Claude-issued assertions must carry the member email',
};

async function hashHex(value: string): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Per-member budget; fail-open like the per-IP budget (Redis persistence still fails closed). */
async function limitEmaSubject(iss: string, sub: string): Promise<boolean> {
  const rl = getEmaSubjectRatelimit();
  if (!rl) return true;
  try {
    const result = await rl.limit(`sub:${(await hashHex(`${iss}\n${sub}`)).slice(0, 32)}`);
    return result.success || result.reason === 'timeout';
  } catch {
    return true;
  }
}

/**
 * RFC 7523 jwt-bearer grant for Enterprise Managed Auth
 * (https://claude.com/docs/connectors/building/enterprise-managed-auth).
 * Claude-issued assertions only. Order: free claim checks on the unverified
 * assertion, workspace resolution (before any key fetch), signature, replay,
 * resource, then the member lookup in Convex. Returns a one-hour access token
 * and no refresh token; Claude exchanges a fresh assertion when it expires.
 */
async function handleJwtBearer(
  req: Request,
  params: URLSearchParams,
  clientId: string | null,
  deps: TokenHandlerDeps,
): Promise<Response> {
  const assertion = params.get('assertion');
  if (!assertion || !clientId) {
    return jsonResp(
      { error: 'invalid_request', error_description: 'Missing required parameters: assertion, client_id' },
      400,
    );
  }
  // Claude-issued assertions are always minted for Claude's own client.
  if (clientId !== CLAUDE_MCP_CLIENT_ID) {
    return jsonResp(
      { error: 'unauthorized_client', error_description: 'This client may not use the jwt-bearer grant' },
      400,
    );
  }

  const nowMs = (deps.nowMs ?? Date.now)();
  const rules = { expectedAudience: resolveMetadataOrigin(req), clientId, nowSeconds: Math.floor(nowMs / 1000) };
  const pre = precheckAssertion(assertion, rules);
  if (!pre.ok) return emaInvalidGrant(EMA_PRECHECK_DESCRIPTIONS[pre.reason] ?? 'The assertion is malformed or invalid');

  const resolveWorkspace = deps.emaResolveWorkspace ?? resolveEmaWorkspace;
  const workspace = await resolveWorkspace(pre.claims.iss, pre.claims.audTenant);
  if (workspace.kind === 'transient') return temporaryAuthFailure();
  // One description for an unknown issuer and a bad signature: an unsigned
  // request must not learn which issuers a World Monitor workspace trusts.
  if (workspace.kind === 'not_found') return emaInvalidGrant(EMA_UNVERIFIED_DESCRIPTION);

  const fetchIssuerKeys = deps.fetchIssuerKeys ?? ((...args: Parameters<typeof fetch>) => globalThis.fetch(...args));
  const keys = await loadIssuerKeySet(pre.claims.iss, fetchIssuerKeys, nowMs);
  if (keys.ok === 'transient') return temporaryAuthFailure();
  if (!keys.ok) return emaInvalidGrant(EMA_UNVERIFIED_DESCRIPTION);

  const verified = await verifyAssertion(assertion, keys.getKey, rules);
  if (verified.ok === 'transient') return temporaryAuthFailure();
  if (!verified.ok) return emaInvalidGrant(EMA_UNVERIFIED_DESCRIPTION);
  const claims = verified.claims;

  if (!(await limitEmaSubject(claims.iss, claims.sub))) {
    return jsonResp({ error: 'rate_limit_exceeded', error_description: 'Too many token requests. Try again later.' }, 429);
  }

  const resource = params.get('resource');
  if (resource !== null && !isPublishedMcpResource(resource)) {
    return jsonResp(
      { error: 'invalid_target', error_description: 'resource is not a World Monitor MCP server' },
      400,
    );
  }

  const client = await resolveOAuthClient(clientId, {
    redisGet: deps.redisGet,
    redisSetEx: (key: string, value: unknown, ttlSeconds: number) =>
      deps.redisPipeline([['SET', key, JSON.stringify(value), 'EX', ttlSeconds]]),
    fetch: deps.fetchClientMetadata,
  });
  if (!client.ok) {
    if (client.transient) return temporaryAuthFailure();
    return jsonResp({ error: 'invalid_client', error_description: 'Client metadata document is not accepted.' }, 401);
  }

  // Replay: each jti once per issuer, remembered until exp plus clock skew.
  // Claimed last, just before the exchange, and released when the exchange
  // fails transiently, so the retry a 503 invites can succeed. Re-read the
  // clock here so a slow fetch cannot claim an already-expired assertion with
  // a short TTL that lets a concurrent replay slip through.
  const claimNowSeconds = Math.floor((deps.nowMs ?? Date.now)() / 1000);
  if (claims.exp + CLOCK_SKEW_SECONDS <= claimNowSeconds) {
    return emaInvalidGrant(EMA_PRECHECK_DESCRIPTIONS.exp ?? 'The assertion has expired');
  }
  const ttl = Math.max(1, Math.ceil(claims.exp + CLOCK_SKEW_SECONDS - claimNowSeconds));
  const jtiKey = `${EMA_JTI_PREFIX}${await hashHex(`${claims.iss}\n${claims.jti}`)}`;
  const claimed = await deps.redisPipeline([['SET', jtiKey, '1', 'NX', 'EX', ttl]]);
  if (!Array.isArray(claimed) || !claimed[0] || typeof claimed[0].error === 'string') {
    return temporaryAuthFailure();
  }
  if (claimed[0].result !== 'OK') return emaInvalidGrant('The assertion was already used');
  const releaseJti = async (): Promise<void> => {
    await deps.redisPipeline([['DEL', jtiKey]]).catch(() => null);
  };

  const exchange = await (deps.emaExchange ?? exchangeEmaAssertion)({
    issuer: claims.iss,
    ...(claims.audTenant !== undefined ? { audTenant: claims.audTenant } : {}),
    email: claims.email,
    clientId,
    name: mcpGrantName(client.client.client_name),
  });
  if (exchange.kind === 'transient') {
    await releaseJti();
    return temporaryAuthFailure();
  }
  if (exchange.kind === 'refused') {
    return emaInvalidGrant(
      exchange.reason === 'not_entitled'
        ? 'The member\'s World Monitor account has no MCP access'
        : 'No member of this workspace has a verified World Monitor account with this email',
    );
  }

  const accessUuid = deps.randomUuid();
  const scope = 'mcp_pro';
  const stored = await deps.redisPipeline([
    [
      'SET',
      `oauth:token:${accessUuid}`,
      accessRecord(clientId, { kind: 'pro', userId: exchange.userId, mcpTokenId: exchange.tokenId, scope }),
      'EX',
      TOKEN_TTL_SECONDS,
    ],
  ]);
  if (!Array.isArray(stored) || stored[0]?.result !== 'OK') {
    await releaseJti();
    return jsonResp({ error: 'server_error', error_description: 'Token storage failed' }, 500);
  }
  return jsonResp({
    access_token: accessUuid,
    token_type: 'Bearer',
    expires_in: TOKEN_TTL_SECONDS,
    scope,
  });
}

function temporaryAuthFailure(): Response {
  const response = jsonResp(
    { error: 'server_error', error_description: 'Auth service temporarily unavailable. Please retry.' },
    503,
  );
  response.headers.set('Retry-After', '5');
  return response;
}

function invalidRefreshGrant(): Response {
  return jsonResp(
    { error: 'invalid_grant', error_description: 'Refresh token is invalid, expired, or already used' },
    400,
  );
}

async function handleClientCredentials(
  clientSecret: string | null,
  deps: TokenHandlerDeps,
): Promise<Response> {
  if (!(await validateSecret(clientSecret))) {
    return jsonResp({ error: 'invalid_client', error_description: 'Invalid client credentials' }, 401);
  }
  const uuid = deps.randomUuid();
  const stored = await storeLegacyToken(deps.redisPipeline, uuid, clientSecret as string);
  if (!stored) {
    return jsonResp({ error: 'server_error', error_description: 'Token storage failed' }, 500);
  }
  return jsonResp({
    access_token: uuid,
    token_type: 'Bearer',
    expires_in: TOKEN_TTL_SECONDS,
    scope: 'mcp',
  });
}

/**
 * Verify the client still resolves — a DCR `oauth:client:<id>` row, or a CIMD
 * document that is still trusted and valid (#9244), so a vendor revoking or
 * changing its document takes effect on the next code exchange or refresh.
 * Returns a Response on failure (caller short-circuits) or null on success.
 * Also fires the DCR sliding-TTL EXPIRE.
 */
async function checkClientExists(deps: TokenHandlerDeps, clientId: string): Promise<Response | null> {
  const resolved = await resolveOAuthClient(clientId, {
    redisGet: deps.redisGet,
    redisSetEx: (key: string, value: unknown, ttl: number) =>
      deps.redisPipeline([['SET', key, JSON.stringify(value), 'EX', ttl]]),
    fetch: deps.fetchClientMetadata,
  });
  if (!resolved.ok) {
    if (resolved.transient) return temporaryAuthFailure();
    return jsonResp(
      {
        error: 'invalid_client',
        error_description: resolved.reason === 'unknown_client'
          ? 'Client registration not found or expired. Please re-register.'
          : 'Client metadata document is not accepted.',
      },
      401,
    );
  }
  // Extend client TTL (sliding 90-day window) — fire-and-forget
  if (!resolved.client.cimd) {
    deps.redisPipeline([['EXPIRE', `oauth:client:${clientId}`, CLIENT_TTL_SECONDS]]).catch(() => {});
  }
  return null;
}

/**
 * Abuse budget for POST /oauth/token. All grant types stay fail-open when the
 * limiter is unconfigured or throws: MCP clients abort the handshake on a 503
 * here, Redis persistence still fails closed downstream when storage is down,
 * and `client_credentials` still has the env-key allowlist. The current
 * fallback must stay operator-visible (#7270) — log + Sentry (deduped),
 * `X-RateLimit-Mode: degraded` on the response, and a usage `reason`.
 */
async function applyRateLimit(
  req: Request,
  grantType: string | null,
  ctx: WaitUntilCtx | undefined,
): Promise<TokenRateLimitDecision> {
  // Two statements, not a ternary: the rate-limit lint resolves a limiter
  // binding only from direct factory calls.
  let rl = getRatelimit();
  if (grantType === JWT_BEARER_GRANT) rl = getEmaRatelimit();
  if (!rl) {
    reportTokenRateLimitDegraded(
      'oauthToken:missing-config',
      new Error('Upstash Redis is not configured'),
      ctx,
      grantType,
    );
    return { kind: 'degraded' };
  }
  try {
    // Unvalidated credentials and client IDs must not select their own abuse budget.
    const result = await rl.limit(`ip:${getClientRateLimitKey(req)}`);
    // @upstash/ratelimit v2 races Redis against an internal timeout and
    // RESOLVES `{ success: true, reason: 'timeout' }` rather than rejecting,
    // so a slow Redis is indistinguishable from a genuine allow unless we
    // treat timeout as the same fail-open degraded path as a throw (#6412).
    if (result.reason === 'timeout') {
      reportTokenRateLimitDegraded(
        'oauthToken:timeout',
        new Error('Upstash rate-limit decision timed out'),
        ctx,
        grantType,
      );
      return { kind: 'degraded' };
    }
    if (!result.success) {
      return {
        kind: 'limited',
        response: jsonResponse(
          { error: 'rate_limit_exceeded', error_description: 'Too many token requests. Try again later.' },
          429,
          {
            ...getPublicCorsHeaders('POST, OPTIONS'),
            ...NO_STORE,
            ...oauthRateLimitHeaders(result),
          },
        ),
      };
    }
    return { kind: 'allow' };
  } catch (err) {
    reportTokenRateLimitDegraded('oauthToken', err, ctx, grantType);
    return { kind: 'degraded' };
  }
}

export async function tokenHandler(req: Request, deps: TokenHandlerDeps): Promise<Response> {
  const corsHeaders = getPublicCorsHeaders('POST, OPTIONS');

  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders });
  }
  if (req.method !== 'POST') {
    return jsonResponse({ error: 'method_not_allowed' }, 405, { ...corsHeaders, ...NO_STORE, Allow: 'POST, OPTIONS' });
  }

  const startedAt = Date.now();
  const params = new URLSearchParams(await req.text().catch(() => ''));
  const grantType = params.get('grant_type');
  const clientSecret = params.get('client_secret');
  const clientId = params.get('client_id');

  const rateLimit = await applyRateLimit(req, grantType, deps.ctx);
  if (rateLimit.kind === 'limited') {
    emitOAuthTokenUsage(deps.ctx, req, rateLimit.response, startedAt, 'rate_limit_429');
    return rateLimit.response;
  }

  let response: Response;
  if (grantType === 'authorization_code') {
    response = await handleAuthorizationCode(params, clientId, deps);
  } else if (grantType === 'refresh_token') {
    response = await handleRefreshToken(params, clientId, deps);
  } else if (grantType === 'client_credentials') {
    response = await handleClientCredentials(clientSecret, deps);
  } else if (grantType === JWT_BEARER_GRANT) {
    response = await handleJwtBearer(req, params, clientId, deps);
  } else {
    response = jsonResp({ error: 'unsupported_grant_type' }, 400);
  }

  if (rateLimit.kind === 'degraded') {
    response = withRateLimitDegradedHeader(response);
    emitOAuthTokenUsage(deps.ctx, req, response, startedAt, 'rate_limit_degraded');
  }
  return response;
}

// ---------------------------------------------------------------------------
// Default handler — wires production deps. The Vercel edge entry point.
// ---------------------------------------------------------------------------

export default async function handler(
  req: Request,
  ctx?: { waitUntil: (promise: Promise<unknown>) => void },
): Promise<Response> {
  return tokenHandler(req, {
    redisGetDel: rawRedisGetDel,
    redisGet: rawRedisGet,
    redisBeginRefreshAttempt: rawRedisBeginRefreshAttempt,
    redisRestoreRefreshAttempt: rawRedisRestoreRefreshAttempt,
    redisFinalizeRefreshAttempt: rawRedisFinalizeRefreshAttempt,
    redisProtectFailedRefreshAttempt: rawRedisProtectFailedRefreshAttempt,
    redisPipeline: rawRedisPipeline,
    validateProMcpToken,
    randomUuid: () => crypto.randomUUID(),
    randomPointerId: () => crypto.randomUUID(),
    ctx,
    captureRestoreFailure: (context: RefreshRestoreFailureContext) => {
      void captureSilentError(new Error('OAuth refresh token restore failed'), {
        tags: {
          route: 'api/oauth/token',
          step: 'refresh-restore',
          stage: context.stage,
        },
        fingerprint: ['api/oauth/token', 'refresh-restore', 'Error'],
        ctx,
      });
    },
  });
}

import { wwwAuthHeader } from '../_www-authenticate';
import { Ratelimit } from '@upstash/ratelimit';
import { Redis } from '@upstash/redis';
import { upstashRedisOptions } from '../_upstash-redis-options.js';
// @ts-expect-error — JS module, no declaration file
import { jsonResponse } from '../_json-response.js';
// @ts-expect-error — JS module, no declaration file
import { resolveBearerToContext } from '../_oauth-token.js';
// @ts-expect-error — JS module, no declaration file
import { getOperatorKeys, timingSafeIncludes } from '../_crypto.js';
// @ts-expect-error — JS module, no declaration file
import { getClientRateLimitKey, hasCloudflareTransitProof } from '../_client-ip.js';
// @ts-expect-error — JS module, no declaration file
import { captureSilentError } from '../_sentry-edge.js';
import { redisPipeline as rawRedisPipeline } from '../_upstash-json.js';
import { resolveAccountMcpBudget, resolveMcpBudget, type McpBudget } from './quota';
import { checkBurst } from '../../server/_shared/api-key-rate-limit';
import {
  getBillingVerificationDenial,
  getEntitlements,
  isEntitlementBackendConfigured,
} from '../../server/_shared/entitlement-check';
import { checkProMcpAccess } from '../../server/_shared/pro-mcp-gate';
import type { BillingVerificationCode } from './billing-denial';
import { mcpErrorFingerprint } from './error-fingerprint';
import {
  buildInternalMcpHeaders,
  signInternalMcpRequest,
} from '../../server/_shared/mcp-internal-hmac';
import { validateProMcpToken } from '../../server/_shared/pro-mcp-token';
import { validateUserApiKey } from '../../server/_shared/user-api-key';
import { hashKeySync } from '../../server/_shared/usage-identity';
import {
  checkFailClosedScopedIpRateLimit,
  RATE_LIMIT_DEGRADED_HEADERS,
  reportRateLimitDegraded,
} from '../../server/_shared/rate-limit';
import { rpcError, withMcpNoStore } from './rpc';
import type {
  AuthResolution,
  AuthResolutionRejected,
  McpAuthContext,
  McpHandlerDeps,
  McpPreCheckOptions,
  McpPreCheckResult,
} from './types';
import { emitMcpRateLimitHit } from './telemetry';
import { FREE_ACCOUNT_CALLS_PER_DAY } from './upgrade-constants';
import {
  API_PLAN_REQUIRED_MESSAGE,
  API_PLAN_REQUIRED_NEXT_STEP,
  API_PLAN_REQUIRED_NO_PRO_NEXT_STEP,
  HANDSHAKE_NO_ACCOUNT_NEXT_STEP,
  MCP_ELIGIBLE_USER_TTL_SECONDS,
  PAYMENT_FAILED_MCP_MESSAGE,
  START_UPGRADE_NO_ACCOUNT_NEXT_STEP,
  SUBSCRIPTION_LAPSED_MESSAGE,
  buildMcpStructuredDenial,
  mcpEligibleUserKey,
  type McpStaticDenialReason,
} from './upgrade';
import { relayApiStarterSwitchPreview, relayMcpCheckout } from './checkout';
import { connectInstruction, isChatGptHost } from './host-policy';

// ---------------------------------------------------------------------------
// Rate limiters
// ---------------------------------------------------------------------------
//   - Legacy per-key 60/min (Starter+ env-key bearers): prefix `rl:mcp`,
//     keyed `key:<apiKey>`. Unchanged from pre-U7.
//   - Per-user MCP burst: prefix `rl:mcp:pro-min`, keyed `pro-user:<userId>`.
//     Independent limiter so a Pro user with two Claude installations sees one
//     combined budget across both bearers (same userId). The threshold is the
//     plan's `mcpBurstRequestsPerMinute`, so one Ratelimit is cached per
//     distinct limit — Upstash applies the threshold at read time, so accounts
//     on different plans share the key family without a migration.
// ---------------------------------------------------------------------------

let mcpRatelimit: Ratelimit | null = null;
const mcpProMinRatelimits = new Map<number, Ratelimit>();
// Anonymous MCP discovery limiter (initialize / tools/list without credentials).
// Keyed by client IP so a public discovery surface can't be hammered by an
// unauthenticated caller. Separate prefix from the authed per-key/per-user
// limiters above so anon traffic never shares a bucket with a real principal.
let mcpAnonRatelimit: Ratelimit | null = null;

function getMcpRatelimit(): Ratelimit | null {
  if (mcpRatelimit) return mcpRatelimit;
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return null;
  mcpRatelimit = new Ratelimit({
    redis: new Redis(upstashRedisOptions(url, token, { retry: false })),
    limiter: Ratelimit.slidingWindow(60, '60 s'),
    prefix: 'rl:mcp',
    analytics: false,
  });
  return mcpRatelimit;
}

/**
 * Per-minute MCP burst for a caller whose plan limit is unreadable, and the
 * value every plan below API Business sells anyway.
 */
export const MCP_DEFAULT_BURST_PER_MINUTE = 60;
// One 64-read panel can establish a fresh connection per read, with initialize,
// initialized acknowledgment and one catalog/control request per connection.
export const MCP_PROTOCOL_BURST_PER_MINUTE = 192;

type McpMinuteScope = { kind: 'protocol' } | { kind: 'panel'; key: string };

/**
 * The burst threshold a plan sells, from `planLimits.mcpBurstRequestsPerMinute`.
 *
 * Only a finite integer of at least 1 is honoured. Everything else — undefined,
 * a legacy row with no `planLimits`, `null`, NaN, a negative, and a literal `0`
 * — resolves to `MCP_DEFAULT_BURST_PER_MINUTE`, which fails toward the lower of
 * the two ceilings the catalog sells for MCP (60 vs Business's 300).
 *
 * `0` is folded in rather than honoured for the same reason `server/gateway.ts`
 * guards `perMinute > 0` before `checkBurst` — a `slidingWindow(0)` rejects
 * every request, so honouring the free plan's `mcpBurstRequestsPerMinute: 0`
 * here would 429 the #6716 free-account funnel on its first call. That funnel's
 * real ceiling is its daily allowance, not this bucket.
 */
export function resolveMcpBurstPerMinute(planBurst?: number | null): number {
  if (typeof planBurst === 'number' && Number.isFinite(planBurst) && planBurst >= 1) {
    return Math.floor(planBurst);
  }
  return MCP_DEFAULT_BURST_PER_MINUTE;
}

function getMcpProMinRatelimit(perMinute: number): Ratelimit | null {
  const existing = mcpProMinRatelimits.get(perMinute);
  if (existing) return existing;
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return null;
  const limiter = new Ratelimit({
    redis: new Redis(upstashRedisOptions(url, token, { retry: false })),
    limiter: Ratelimit.slidingWindow(perMinute, '60 s'),
    prefix: 'rl:mcp:pro-min',
    analytics: false,
  });
  mcpProMinRatelimits.set(perMinute, limiter);
  return limiter;
}

function getMcpAnonRatelimit(): Ratelimit | null {
  if (mcpAnonRatelimit) return mcpAnonRatelimit;
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return null;
  mcpAnonRatelimit = new Ratelimit({
    redis: new Redis(upstashRedisOptions(url, token, { retry: false })),
    limiter: Ratelimit.slidingWindow(60, '60 s'),
    prefix: 'rl:mcp:anon',
    analytics: false,
  });
  return mcpAnonRatelimit;
}

/**
 * Build the Authorization header set for a downstream `_execute` fetch.
 *
 *   - env_key → `X-WorldMonitor-Key: <apiKey>` (legacy operator keys).
 *   - pro / user_key → `X-WM-MCP-Internal: <ts>.<sig>` + `X-WM-MCP-User-Id`.
 *               Signature binds method+pathname+queryHash+bodyHash+userId.
 *               Identity-resolved dashboard keys use this path so the
 *               gateway does not increment the shared daily account meter
 *               a second time after MCP already reserved the tool weight.
 *
 * `body` MUST be the EXACT bytes the caller passes to `fetch()` so the
 * signed payload matches the wire bytes. For JSON, pre-stringify on the
 * caller side and pass the same string here.
 */
export async function buildAuthHeaders(
  context: McpAuthContext,
  method: string,
  url: string,
  body: BodyInit | null | undefined,
): Promise<Record<string, string>> {
  if (context.kind === 'env_key') {
    return { 'X-WorldMonitor-Key': context.apiKey };
  }
  if (context.kind === 'free') {
    // U7: a free-tier context has no principal to authenticate as, so there is
    // nothing honest to sign. Throwing is the fail-closed choice — the
    // alternative (falling through to the HMAC branch below) would mint
    // an internally-trusted signature for an anonymous caller, which is the
    // one outcome the free tier must never produce. A free-tier tool that
    // reaches here is misconfigured: it declared `_freeTier` while calling a
    // credentialed downstream.
    throw new Error('buildAuthHeaders: free-tier context has no credentials — a free-tier tool must not call a credentialed downstream');
  }
  // context.kind === 'pro' | 'user_key'
  const secret = process.env.MCP_INTERNAL_HMAC_SECRET ?? '';
  if (!secret) {
    // Should never happen in production (deploy gate at U10) — surface as
    // an error so the tool fetch fails fast rather than silently 401-ing
    // at the gateway with a confusing "invalid_internal_mcp_signature".
    throw new Error('MCP_INTERNAL_HMAC_SECRET not configured');
  }
  const signed = await signInternalMcpRequest({
    method,
    url,
    body,
    userId: context.userId,
    secret,
  });
  return buildInternalMcpHeaders(signed);
}

const MCP_ELIGIBLE_USER_WRITE_TIMEOUT_MS = 400;

/**
 * Best-effort unprefixed Redis write (`mcp:eligible-user:<userId>`, 30d TTL)
 * with a bounded 400ms timeout so warm `/mcp-upgrade` clicks never race
 * background `waitUntil` flushes and Redis hiccups never stall refusals.
 */
export async function markMcpEligibleUserInRedis(userId: string): Promise<void> {
  if (!userId || !process.env.UPSTASH_REDIS_REST_URL || !process.env.UPSTASH_REDIS_REST_TOKEN) return;
  try {
    await rawRedisPipeline(
      [['SET', mcpEligibleUserKey(userId), '1', 'EX', String(MCP_ELIGIBLE_USER_TTL_SECONDS)]],
      MCP_ELIGIBLE_USER_WRITE_TIMEOUT_MS,
      true,
    );
  } catch {
    // Best-effort eligibility hint only.
  }
}

export const PRODUCTION_DEPS: McpHandlerDeps = {
  resolveBearerToContext,
  // Preserve the validator's revoked/transient distinction: revoked grants
  // are 401 invalid_token, while a Convex/network outage is a retryable 503.
  validateProMcpToken,
  getEntitlements,
  validateUserApiKey,
  guardUserApiKeyValidation: (request, corsHeaders) => checkFailClosedScopedIpRateLimit(
    request,
    'mcp:user-api-key:pre-auth-validation',
    60,
    '60 s',
    corsHeaders,
  ),
  // The quota/allowance counter keys are already deployment-prefixed by
  // quota.ts / free-account-allowance.ts (their envPrefix), so the pipeline
  // must send them verbatim rather than prefixing again (#7674).
  redisPipeline: (commands, timeoutMs, raw = true) => rawRedisPipeline(commands, timeoutMs, raw),
  createCheckout: (input) => relayMcpCheckout(input),
  previewApiStarterSwitch: (input) => relayApiStarterSwitchPreview(input),
  markMcpEligibleUser: markMcpEligibleUserInRedis,
};

// ---------------------------------------------------------------------------
// Auth + Pro-pre-check helpers (extracted from mcpHandler so the top-level
// handler stays under the cognitive-complexity threshold).
// ---------------------------------------------------------------------------

export { wwwAuthHeader };

/**
 * JSON-RPC denial with machine-readable reason + upgrade URL (#6716).
 * Defaults to HTTP 401 + WWW-Authenticate for auth-shaped denials. Callers may
 * select a terminal 403/-32002 denial; those responses deliberately omit the
 * Bearer challenge so clients do not enter an OAuth retry loop.
 */
export function mcpStructuredDenialResponse(
  reason: McpStaticDenialReason,
  resourceMetadataUrl: string,
  corsHeaders: Record<string, string>,
  id: unknown = null,
  opts?: {
    wwwAuthError?: string;
    message?: string;
    code?: number;
    status?: number;
    /** Replaces the reason's default `nextStep`. `reason` never changes. */
    nextStep?: string;
    /** Additive `data` fields; they cannot replace `reason` or `upgradeUrl`. */
    extraData?: Record<string, string>;
  },
): Response {
  const built = buildMcpStructuredDenial({ reason });
  const data: Record<string, unknown> = {
    ...built.data,
    ...(opts?.nextStep !== undefined ? { nextStep: opts.nextStep } : {}),
  };
  for (const [key, value] of Object.entries(opts?.extraData ?? {})) {
    if (!(key in data)) data[key] = value;
  }
  // A caller may keep its own, more specific `message` (e.g. the credential
  // mechanics on the auth-resolution 401s) while still gaining the machine-
  // readable `data`. Overriding the message never changes `data.reason`, so an
  // agent branching on the reason sees one vocabulary regardless of copy.
  const message = opts?.message ?? built.message;
  const status = opts?.status ?? 401;
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...corsHeaders,
  };
  if (status === 401) {
    headers['WWW-Authenticate'] = opts?.wwwAuthError !== undefined
      ? wwwAuthHeader(resourceMetadataUrl, opts.wwwAuthError)
      : wwwAuthHeader(resourceMetadataUrl, reason === 'no-account' ? '' : 'invalid_token');
  }
  return new Response(
    JSON.stringify({
      jsonrpc: '2.0',
      id: id ?? null,
      error: { code: opts?.code ?? -32001, message, data },
    }),
    {
      status,
      headers: withMcpNoStore(headers),
    },
  );
}

/** Where an agent or user reads how to connect each client. */
export const MCP_SETUP_URL = 'https://www.worldmonitor.app/docs/mcp-quickstart';

/**
 * The refusal for a request with no credential at all. `handshake` marks the
 * anonymous `initialize` and the GET discovery probe: a client refused there
 * cannot call get_sources, so its generic `nextStep` leaves that tool out.
 * Codex and Claude Code do not start sign-in from the 401 by themselves, so
 * they get the exact step to run instead.
 */
export function mcpAnonymousRefusalResponse(
  req: Request,
  resourceMetadataUrl: string,
  corsHeaders: Record<string, string>,
  id: unknown = null,
  opts?: { handshake?: boolean; startUpgrade?: boolean },
): Response {
  const startUpgradeHint = opts?.startUpgrade === true && !isChatGptHost(req);
  const nextStep = connectInstruction(req)
    ?? (startUpgradeHint
      ? START_UPGRADE_NO_ACCOUNT_NEXT_STEP
      : opts?.handshake
        ? HANDSHAKE_NO_ACCOUNT_NEXT_STEP
        : undefined);
  return mcpStructuredDenialResponse('no-account', resourceMetadataUrl, corsHeaders, id, {
    message: 'Sign-in required. Connect with OAuth (your client opens World Monitor sign-in; a free account works) '
      + 'or send an API key in the X-WorldMonitor-Key header.',
    nextStep,
    extraData: { setupUrl: MCP_SETUP_URL },
  });
}

function userKeyValidationBackpressureResponse(
  response: Response,
  corsHeaders: Record<string, string>,
  id: unknown = null,
): Response {
  const limited = response.status === 429;
  return new Response(
    JSON.stringify({
      jsonrpc: '2.0',
      id: id ?? null,
      error: {
        code: limited ? -32029 : -32603,
        message: limited ? 'Too many requests' : 'Auth service temporarily unavailable. Try again.',
      },
    }),
    {
      status: response.status,
      headers: withMcpNoStore({
        ...Object.fromEntries(response.headers.entries()),
        ...corsHeaders,
        'Content-Type': 'application/json',
      }),
    },
  );
}

export function getMcpBillingVerificationDenial(
  entitlements: {
    billingStatus?: BillingVerificationCode;
    retryAfterSeconds?: number;
    // Transient entitlement-lookup failure marker from getEntitlements()
    // (server/_shared/entitlement-check.ts) — mapped to the same retryable
    // envelope as a gateway-synthesized entitlement_verification_unavailable.
    verificationUnavailable?: boolean;
  } | null | undefined,
  corsHeaders: Record<string, string>,
  id: unknown = null,
): Response | null {
  const billingStatus = entitlements?.verificationUnavailable
    ? 'entitlement_verification_unavailable'
    : entitlements?.billingStatus;
  if (billingStatus === 'entitlement_verification_unavailable') {
    // Gateway-synthesized backend-unreachable 503 (server/gateway.ts wm_-key
    // branch). The shared Convex-facing helper doesn't recognize this code, so
    // build the same retryable envelope here; clamp mirrors the shared helper.
    const raw = entitlements?.retryAfterSeconds;
    const retryAfter = Number.isFinite(raw)
      ? Math.max(1, Math.min(60, Math.ceil(raw as number)))
      : 5;
    return new Response(
      JSON.stringify({
        jsonrpc: '2.0',
        id: id ?? null,
        error: {
          code: -32603,
          message: 'Unable to verify API access. Retry shortly.',
          data: { code: billingStatus },
        },
      }),
      {
        status: 503,
        headers: new Headers({
          ...corsHeaders,
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store',
          'Retry-After': String(retryAfter),
          'X-Billing-Verification': billingStatus,
        }),
      },
    );
  }

  // The shared helper owns status, retry normalization, no-store, and billing
  // headers. Its parameter asks only for the billing fields, so both the
  // McpHandlerDeps entitlement shape and dispatch's synthesized
  // BillingDenialError shape are directly assignable.
  const denial = getBillingVerificationDenial(
    billingStatus ? { billingStatus, retryAfterSeconds: entitlements?.retryAfterSeconds } : null,
    corsHeaders,
  );
  if (!denial || !billingStatus) return null;

  const retryable = denial.status === 503;
  const message = {
    subscription_lapsed: SUBSCRIPTION_LAPSED_MESSAGE,
    payment_failed: PAYMENT_FAILED_MCP_MESSAGE,
    renewal_verification_pending: 'Renewal verification pending. Retry shortly.',
    renewal_verification_failed: 'Renewal verification failed. Retry shortly.',
  }[billingStatus];
  const headers = new Headers(denial.headers);
  headers.set('Cache-Control', 'no-store');
  headers.set('Content-Type', 'application/json');

  // #6716 — a confirmed lapse detected after the entitlement pre-check stays
  // on the billing envelope (-32002 / 403), with agent-facing upgrade
  // attribution so clients can distinguish it from the free-account path.
  const structured = billingStatus === 'subscription_lapsed'
    ? buildMcpStructuredDenial({ reason: 'lapsed-subscription' })
    : billingStatus === 'payment_failed'
      ? buildMcpStructuredDenial({ reason: 'payment-failed' })
      : null;

  return new Response(
    JSON.stringify({
      jsonrpc: '2.0',
      id: id ?? null,
      error: {
        // -32002 is the confirmed-lapse code (HTTP 403, no WWW-Authenticate).
        // -32001 stays reserved for authentication failures at HTTP 401 per
        // docs/mcp-error-catalog.mdx — reusing it here sent doc-following
        // agents into a pointless OAuth re-auth loop.
        code: retryable ? -32603 : -32002,
        // #6716 F22: the MESSAGE stays the existing lapse copy. Its
        // "Re-authenticating will not help" clause is load-bearing — it is what
        // stops a doc-following agent from re-entering OAuth on a terminal
        // billing state, and docs/mcp-error-catalog.mdx quotes it verbatim.
        // The upgrade attribution belongs in `data`, which is additive, so
        // agents gain reason/nextStep/upgradeUrl without losing the warning.
        message,
        data: structured
          ? { code: billingStatus, ...structured.data }
          : { code: billingStatus },
      },
    }),
    { status: denial.status, headers },
  );
}

export async function resolveAuthContext(
  req: Request,
  deps: McpHandlerDeps,
  resourceMetadataUrl: string,
  corsHeaders: Record<string, string>,
  id: unknown = null,
  opts?: { handshake?: boolean; startUpgrade?: boolean },
): Promise<AuthResolution | AuthResolutionRejected> {
  const authHeader = req.headers.get('Authorization') ?? '';
  if (authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice(7).trim();
    let context: McpAuthContext | null;
    try {
      context = await deps.resolveBearerToContext(token);
    } catch {
      return {
        ok: false,
        response: new Response(
          JSON.stringify({ jsonrpc: '2.0', id: id ?? null, error: { code: -32603, message: 'Auth service temporarily unavailable. Try again.' } }),
          { status: 503, headers: withMcpNoStore({ 'Content-Type': 'application/json', 'Retry-After': '5', ...corsHeaders }) },
        ),
      };
    }
    if (!context) {
      // #6716 F19: SERVER_INSTRUCTIONS promises agents a structured denial with
      // reason + upgrade URL on unauthenticated gated calls. These auth-
      // resolution 401s are the ones an agent hits FIRST, so they must carry it
      // too — otherwise the promise holds only for the rarest branch. The
      // specific credential guidance stays as the message.
      return {
        ok: false,
        response: mcpStructuredDenialResponse('no-account', resourceMetadataUrl, corsHeaders, id, {
          wwwAuthError: 'invalid_token',
          message: 'Invalid or expired OAuth token. Re-authenticate via /oauth/token.',
        }),
      };
    }
    return { ok: true, context };
  }

  const candidateKey = req.headers.get('X-WorldMonitor-Key') ?? '';
  if (!candidateKey) {
    // #6716 F19: the single most common denial on this surface — no credential
    // at all against a gated tool. It now carries the same structured `data`
    // every other denial does, which is what SERVER_INSTRUCTIONS advertises.
    return {
      ok: false,
      response: mcpAnonymousRefusalResponse(req, resourceMetadataUrl, corsHeaders, id, opts),
    };
  }
  const validKeys = getOperatorKeys();
  if (await timingSafeIncludes(candidateKey, validKeys)) {
    return { ok: true, context: { kind: 'env_key', apiKey: candidateKey } };
  }

  // #4859: customer-issued dashboard keys (Convex userApiKeys). The env
  // allowlist above holds only legacy operator keys; every key a user mints
  // in the dashboard lives in Convex — before this fallback, ALL of them got
  // "Invalid API key" here while the same keys worked on the REST gateway.
  // Identity resolution only: the owner's mcpAccess entitlement is enforced
  // at the gated-method pre-check (runUserKeyPreChecks), symmetric with the
  // pro path, so a lapsed owner can still list tools but never call them.
  if (candidateKey.startsWith('wm_')) {
    let userKey: { userId: string } | null = null;
    try {
      // Identity is not known until after this Convex-backed lookup, so the
      // normal per-user MCP limit cannot protect it. Bound rotating unknown
      // wm_ guesses by client IP first; otherwise each unique key evades the
      // per-hash negative cache and reaches the auth backend.
      const validationGuardResponse = await deps.guardUserApiKeyValidation(req, corsHeaders);
      if (validationGuardResponse) {
        return {
          ok: false,
          response: userKeyValidationBackpressureResponse(validationGuardResponse, corsHeaders, id),
        };
      }
      userKey = await deps.validateUserApiKey(candidateKey);
    } catch {
      // validateUserApiKey throws UserApiKeyUnavailableError when Convex is
      // unreachable/misconfigured — 503 mirrors the bearer path (not 401).
      return {
        ok: false,
        response: new Response(
          JSON.stringify({ jsonrpc: '2.0', id: id ?? null, error: { code: -32603, message: 'Auth service temporarily unavailable. Try again.' } }),
          { status: 503, headers: withMcpNoStore({ 'Content-Type': 'application/json', 'Retry-After': '5', ...corsHeaders }) },
        ),
      };
    }
    if (userKey) {
      return { ok: true, context: { kind: 'user_key', apiKey: candidateKey, userId: userKey.userId } };
    }
  }

  // #6716 F19: same structured payload as the other credential-less/bad-credential
  // denials, so an agent can branch on `data.reason` uniformly.
  return {
    ok: false,
    response: mcpStructuredDenialResponse('no-account', resourceMetadataUrl, corsHeaders, id, {
      wwwAuthError: 'invalid_token',
      message: 'Invalid API key',
    }),
  };
}

/**
 * Pro-only pre-checks: validate Convex row + cross-user-binding + entitlement
 * re-check. On success the result also carries the plan's daily MCP allowance
 * (plan 2026-07-25-001 U3) — this is the one place on the gated path that has
 * the entitlement object in hand, so resolving it here spares the dispatcher a
 * second Convex round-trip.
 */
export async function runProPreChecks(
  context: Extract<McpAuthContext, { kind: 'pro' }>,
  deps: McpHandlerDeps,
  resourceMetadataUrl: string,
  corsHeaders: Record<string, string>,
  ctx?: { waitUntil: (p: Promise<unknown>) => void },
  id: unknown = null,
  options: McpPreCheckOptions = {},
): Promise<McpPreCheckResult> {
  // F12: Pro path is unusable without MCP_INTERNAL_HMAC_SECRET — every
  // tool fetch will throw inside buildAuthHeaders. Surface the misconfig
  // at auth-resolution time so operators see a single clear 503 rather
  // than a confusing mid-tool-fetch -32603. Belt-and-suspenders with the
  // U10 deploy gate; matches the runtime check in `buildAuthHeaders`.
  if (!process.env.MCP_INTERNAL_HMAC_SECRET) {
    captureSilentError(new Error('MCP_INTERNAL_HMAC_SECRET unset'), {
      tags: { route: 'api/mcp', step: 'pro-secret-preflight' },
      fingerprint: ['api/mcp', 'pro-secret-preflight', 'Error'],
      ctx,
    });
    return { ok: false, response: new Response(
      JSON.stringify({ jsonrpc: '2.0', id: id ?? null, error: { code: -32603, message: 'Service temporarily unavailable, retry in a moment.' } }),
      { status: 503, headers: withMcpNoStore({ 'Content-Type': 'application/json', 'Retry-After': '5', ...corsHeaders }) },
    ) };
  }

  const validation = await validateProMcpAuthorization(context, deps, resourceMetadataUrl, corsHeaders, ctx, id);
  if (!validation.ok) return validation;

  return checkMcpEntitlementGate(context.userId, deps, resourceMetadataUrl, corsHeaders, 'pro-entitlement-recheck', ctx, id, options);
}

/**
 * Re-check the durable Pro grant behind a bearer-derived context.
 *
 * Bearer parsing proves only that the signed token is structurally valid. The
 * authoritative mcpProTokens row can have been revoked since minting, so any
 * path that grants a credentialed per-user bucket must run this check first —
 * including always-free tools, which deliberately skip the entitlement and
 * daily-quota gates after the grant itself is validated.
 */
export async function validateProMcpAuthorization(
  context: Extract<McpAuthContext, { kind: 'pro' }>,
  deps: McpHandlerDeps,
  resourceMetadataUrl: string,
  corsHeaders: Record<string, string>,
  ctx?: { waitUntil: (p: Promise<unknown>) => void },
  id: unknown = null,
): Promise<McpPreCheckResult> {
  // #4860: this await was the only unguarded step on the gated path — the
  // wired helper never rejects today, but a rejection here previously escaped
  // mcpHandler (no top-level catch) as a raw 500 with zero Sentry. Fail
  // closed with the same retryable 503 shape as the bearer-resolve catch.
  let validation: Awaited<ReturnType<typeof deps.validateProMcpToken>> = null;
  try {
    validation = await deps.validateProMcpToken(context.mcpTokenId);
  } catch (err) {
    // Explicit fingerprint: this capture shares the minified edge bundle's
    // anonymous frames with every other `api/mcp` capture, so Sentry's default
    // stack grouping merges it into the WORLDMONITOR-T8 catch-all. `threw`
    // keeps the defect arm in its own group, separable from the fail-soft
    // `transient` arm below — see api/mcp/error-fingerprint.ts.
    captureSilentError(err, {
      tags: { route: 'api/mcp', step: 'pro-token-validate' },
      fingerprint: mcpErrorFingerprint('pro-token-validate', 'threw', err),
      ctx,
    });
    return { ok: false, response: new Response(
      JSON.stringify({ jsonrpc: '2.0', id: id ?? null, error: { code: -32603, message: 'Service temporarily unavailable, retry in a moment.' } }),
      { status: 503, headers: withMcpNoStore({ 'Content-Type': 'application/json', 'Retry-After': '5', ...corsHeaders }) },
    ) };
  }
  if (validation && 'ok' in validation && validation.ok === 'transient') {
    // `transient` is the validator's own fail-soft verdict — a Convex 5xx,
    // network error, timeout, or malformed body (see `ProMcpValidateUnion`).
    // The caller already gets a retryable 503 + `Retry-After`, so the request
    // is degraded, not defective, and the same union's other consumer
    // (api/oauth/token.ts) treats it as routine enough to capture nothing at
    // all. Capture at `warning` so a sustained Convex outage still escalates by
    // volume without routine blips paging on-call at `error` (WORLDMONITOR-ZR:
    // 6 events / 5 releases / 17 days, all isolated). Mirrors the
    // SERVICE_UNAVAILABLE precedent in api/user-prefs.ts and the identical call
    // in api/_rate-limit.js.
    //
    // A missing CONVEX_SITE_URL / CONVEX_SERVER_SHARED_SECRET also lands here
    // (getConvexEnv() → null). That is deliberately NOT split out: the same
    // misconfiguration breaks every other Convex-backed surface — checkout, the
    // gateway, entitlements, briefs — which alarm far louder than this gate.
    //
    // The `catch` above stays at `error`: a THROWN validator is an unexpected
    // defect, not this fail-soft path.
    //
    // The explicit fingerprint is what makes "escalates by volume" true. These
    // frames are the minified edge bundle's anonymous `(vc/edge/function`, so
    // default stack grouping merged this capture into the T8 catch-all
    // alongside unrelated tool-execution 4xx — WORLDMONITOR-ZR and T8 held the
    // SAME message concurrently, and ZR read as drained while the condition was
    // still firing into T8.
    const transientError = new Error('Pro MCP token validation temporarily unavailable');
    captureSilentError(transientError, {
      tags: { route: 'api/mcp', step: 'pro-token-validate' },
      fingerprint: mcpErrorFingerprint('pro-token-validate', 'transient', transientError),
      level: 'warning',
      ctx,
    });
    return { ok: false, response: new Response(
      JSON.stringify({ jsonrpc: '2.0', id: id ?? null, error: { code: -32603, message: 'Service temporarily unavailable, retry in a moment.' } }),
      { status: 503, headers: withMcpNoStore({ 'Content-Type': 'application/json', 'Retry-After': '5', ...corsHeaders }) },
    ) };
  }
  const validationUserId = validation && 'ok' in validation
    ? (validation.ok === 'valid' ? validation.userId : null)
    : validation?.userId ?? null;
  if (!validationUserId || validationUserId !== context.userId) {
    return {
      ok: false,
      response: mcpStructuredDenialResponse('no-account', resourceMetadataUrl, corsHeaders, id, {
        wwwAuthError: 'invalid_token',
        message: 'MCP authorization revoked. Re-authorize at https://worldmonitor.app/mcp-grant.',
      }),
    };
  }
  return { ok: true };
}

/** Current apiAccess on an entitlement read: the flag AND unexpired coverage. */
function hasCurrentApiAccess(ent: Awaited<ReturnType<McpHandlerDeps['getEntitlements']>>): boolean {
  if (!ent || typeof ent !== 'object' || !ent.features || typeof ent.features !== 'object') return false;
  const validUntil = Number((ent as { validUntil?: unknown }).validUntil ?? 0);
  return (ent.features as { apiAccess?: unknown }).apiAccess === true
    && Number.isFinite(validUntil)
    && validUntil >= Date.now();
}

/**
 * A covered tier>=1 owner whose row does not prove an API plan: the KTD5
 * downgrade case (Pro, Pro Business — `desktopKeyAccess: true`), read
 * fail-closed. An entitlement entry written before the catalog carried the
 * flag has it `undefined`, not `false`; reading that as "not a desktop-key
 * plan" let a downgraded owner keep MCP through a key for as long as the
 * legacy entry stayed warm. Every merged row carries the flag, so only a
 * legacy cache entry or a row from a backend predating the catalog change
 * lands here with it absent, and neither is evidence of an API plan — the
 * same fail-closed posture `mcpAccess` has in this file. Tier 0
 * is excluded so the #6716 free-account allowance is untouched.
 */
function lacksProvenApiPlan(ent: Awaited<ReturnType<McpHandlerDeps['getEntitlements']>>): boolean {
  if (!ent || typeof ent !== 'object' || !ent.features || typeof ent.features !== 'object') return false;
  const validUntil = Number((ent as { validUntil?: unknown }).validUntil ?? 0);
  if (!(ent.features.tier >= 1) || !Number.isFinite(validUntil) || validUntil < Date.now()) return false;
  const features = ent.features as { desktopKeyAccess?: unknown; apiAccess?: unknown };
  if (features.desktopKeyAccess === true) return true;
  // A legacy entry (flag absent) is a desktop-key plan when it explicitly
  // says it is not an API plan; `apiAccess` is a required catalog boolean,
  // so every real Pro row written before the flag carries `apiAccess: false`.
  return features.desktopKeyAccess === undefined && features.apiAccess === false;
}

/**
 * Shared mcpAccess entitlement gate for identity-resolved contexts (pro AND
 * user_key). Fail-closed per memory `entitlement-signal-server-outlier-sweep`.
 * Passes when the owner has an active tier>=1 + mcpAccess entitlement, or when
 * the shared gate confirms eligibility for the metered free-account path.
 * Authentication failures remain 401; terminal entitlement failures are 403;
 * unverifiable entitlement reads are retryable 503 responses.
 *
 * A passing result also reports `budget` — which counter this caller's MCP
 * calls charge and its ceiling — resolved off the entitlement this call already
 * fetched. API-tier subscribers reach this gate through the same OAuth door as
 * `user_key` callers and resolve the same shared REST budget, so the two
 * credential classes cannot disagree about the cap. A row with no `planLimits`
 * (legacy shape) resolves to the dedicated Pro default; the entitlement is NOT
 * re-fetched to fill the gap.
 *
 * Only `free_account` is admitted to the metered allowance. Other insufficient
 * entitlement states remain auth denials; thrown or unverifiable reads remain
 * retryable availability failures.
 */
async function checkMcpEntitlementGate(
  userId: string,
  deps: McpHandlerDeps,
  resourceMetadataUrl: string,
  corsHeaders: Record<string, string>,
  sentryStep: string,
  ctx?: { waitUntil: (p: Promise<unknown>) => void },
  id: unknown = null,
  options: McpPreCheckOptions & { requireApiAccess?: boolean } = {},
): Promise<McpPreCheckResult> {
  /**
   * Availability failure, not a billing verdict. Mirrors the retryable shape
   * `validateProMcpAuthorization` already uses for its own catch — 503 denies
   * the call (still fail-closed) without asserting anything false about the
   * caller's subscription.
   */
  const unavailable = (): McpPreCheckResult => ({
    ok: false,
    response: new Response(
      JSON.stringify({ jsonrpc: '2.0', id: id ?? null, error: { code: -32603, message: 'Service temporarily unavailable, retry in a moment.' } }),
      { status: 503, headers: withMcpNoStore({ 'Content-Type': 'application/json', 'Retry-After': '5', ...corsHeaders }) },
    ),
  });

  let ent: Awaited<ReturnType<typeof deps.getEntitlements>> = null;
  try {
    ent = options.requireTravelRiskShape
      ? await deps.getEntitlements(userId, { requireTravelRiskShape: true })
      : await deps.getEntitlements(userId);
  } catch (err) {
    captureSilentError(err, { tags: { route: 'api/mcp', step: sentryStep }, fingerprint: ['api/mcp', sentryStep, err instanceof Error ? err.name : 'Error'], ctx });
    // #6716 F21: a THROWN entitlement lookup is the backend being unreachable.
    // Reporting it as 'no-account' told an already-authenticated caller — a
    // paying subscriber, possibly — to "sign in and subscribe", and buried a
    // real outage as a routine upsell. Fail closed on a retryable envelope.
    return unavailable();
  }
  // Resolved once from the row this gate already holds: the burst threshold is
  // per-plan (API Business sells 300/min, everyone else 60), and a second
  // lookup on the hot path to learn it would be the round-trip KTD6 removed.
  const burstPerMinute = resolveMcpBurstPerMinute(ent?.features?.planLimits?.mcpBurstRequestsPerMinute);
  // An Enterprise contract member draws on the account's pool (shared with
  // REST and with every other member) whatever API_RATE_LIMIT_ENFORCE says,
  // and its burst is the account's.
  const accountBudget = resolveAccountMcpBudget(ent?.account);
  const resolvedTier = typeof ent?.features?.tier === 'number' && Number.isFinite(ent.features.tier)
    ? ent.features.tier
    : 0;
  const passed = (): McpPreCheckResult => ({
    ok: true,
    budget: accountBudget ?? {
      ...resolveMcpBudget(
        ent?.features?.planLimits?.mcpCallsPerDay,
        ent?.features?.planLimits?.apiRequestsPerDay,
      ),
      ...(resolvedTier >= 3 ? { enterprisePlan: true as const } : {}),
    },
    burstPerMinute: accountBudget?.account?.perMinuteBurst ?? burstPerMinute,
    tier: resolvedTier,
    ...(typeof ent?.planKey === 'string' ? { planKey: ent.planKey } : {}),
    // #10451: only an explicit true grants it; a missing field is a plan without it.
    ...(ent?.features?.travelRiskAssessment === true ? { travelRiskAssessment: true as const } : {}),
  });
  // Single-source Pro MCP decision. A current fallback entitlement still wins
  // over billing uncertainty; this caller keeps the JSON-RPC denial rendering.
  const gate = checkProMcpAccess(ent, Date.now(), {
    backendConfigured: isEntitlementBackendConfigured(),
  });
  // Plan 2026-10-25-001 KTD5 / R4: MCP via a `wm_` key is an API-plan
  // surface. The shared gate above still decides Pro/free/billing exactly as
  // for OAuth, so the two doors cannot disagree about those; on top of it,
  // a key whose owner is on a desktop-key plan (Pro, Pro Business) without
  // current apiAccess — a downgraded API customer — is refused here. A free
  // owner's key keeps the #6716 free-account allowance; the plan does not
  // change that. Billing-verification states keep their retryable 503 below.
  if (
    options.requireApiAccess &&
    gate?.kind !== 'billing_verification' &&
    lacksProvenApiPlan(ent) &&
    !hasCurrentApiAccess(ent)
  ) {
    return {
      ok: false,
      apiPlanRequired: true,
      hasProMcpAccess: !gate,
      tier: resolvedTier,
      ...(typeof ent?.planKey === 'string' ? { planKey: ent.planKey } : {}),
      response: mcpStructuredDenialResponse('upgrade-required', resourceMetadataUrl, corsHeaders, id, {
        code: -32002,
        status: 403,
        message: API_PLAN_REQUIRED_MESSAGE,
        nextStep: !gate ? API_PLAN_REQUIRED_NEXT_STEP : API_PLAN_REQUIRED_NO_PRO_NEXT_STEP,
        extraData: { recommendedPlan: 'api_starter' },
      }),
    };
  }
  if (!gate) {
    return passed();
  }
  // Retryable billing-verification states keep their 503/-32603 envelopes.
  // Provider-confirmed ended coverage is reclassified by the shared gate to
  // `free_account` below; a lapse that lands later during a Pro tool call still
  // uses the downstream 403/-32002 billing envelope in dispatch.
  if (gate.kind === 'billing_verification') {
    const billingDenial = getMcpBillingVerificationDenial(ent, corsHeaders, id);
    if (billingDenial) {
      return {
        ok: false,
        tier: resolvedTier,
        ...(typeof ent?.planKey === 'string' ? { planKey: ent.planKey } : {}),
        response: billingDenial,
      };
    }
    // #6716 F10: reaching here means the gate classified a billing state that
    // `ent` alone cannot render — in practice `unverifiableEntitlementDenial`,
    // returned when the entitlement backend is unconfigured and getEntitlements
    // yields a bare null (entitlement-check.ts's own "MISCONFIGURATION HAZARD").
    // That state is RETRYABLE. Answering it with a terminal
    // 'lapsed-subscription' told a paying subscriber their subscription ended
    // because of OUR deploy misconfiguration — the exact retryable/terminal
    // flattening pro-mcp-gate.ts forbids, and the shape of #5600.
    return unavailable();
  }
  if (gate.kind === 'free_account') {
    // Shared free-account interpretation (#6716), also honored by OAuth
    // issuance. Admission here is eligibility; the idle-gap + call counters
    // live in dispatch.
    return {
      ok: true,
      budget: { allowance: 'mcp', limit: FREE_ACCOUNT_CALLS_PER_DAY },
      burstPerMinute,
      freeAccountAllowance: true,
      ...(gate.paymentFailed ? { paymentFailed: true as const } : {}),
      tier: 0,
      // A confirmed lapse keeps its old paid plan key on the row, but the
      // caller is on the free allowance now, so it is upgraded as free.
      planKey: 'free',
    };
  }

  // A non-free insufficient entitlement (expired/disabled paid row or a
  // malformed shape) must not inherit the free allowance.
  return {
    ok: false,
    tier: resolvedTier,
    ...(typeof ent?.planKey === 'string' ? { planKey: ent.planKey } : {}),
    response: mcpStructuredDenialResponse('upgrade-required', resourceMetadataUrl, corsHeaders, id, {
      code: -32002,
      status: 403,
      message: 'Subscription not active.',
    }),
  };
}

/**
 * user_key (#4859) pre-check: the key row proved identity at auth-resolution
 * time; data methods must additionally verify the OWNER still has an active
 * mcpAccess entitlement. Without this, a user_key context would be the one
 * credential class that skips the entitlement gate (env_key is operator-owned
 * and intentionally ungated; pro re-checks on every gated call).
 */
export async function runUserKeyPreChecks(
  context: Extract<McpAuthContext, { kind: 'user_key' }>,
  deps: McpHandlerDeps,
  resourceMetadataUrl: string,
  corsHeaders: Record<string, string>,
  ctx?: { waitUntil: (p: Promise<unknown>) => void },
  id: unknown = null,
  options: McpPreCheckOptions = {},
): Promise<McpPreCheckResult> {
  // Same F12 posture as the OAuth door: identity-resolved user_key fetches
  // sign with the internal HMAC, so a missing secret must fail closed here
  // rather than reserve a slot and then throw mid-dispatch.
  if (!process.env.MCP_INTERNAL_HMAC_SECRET) {
    captureSilentError(new Error('MCP_INTERNAL_HMAC_SECRET unset'), {
      tags: { route: 'api/mcp', step: 'user-key-secret-preflight' },
      fingerprint: ['api/mcp', 'user-key-secret-preflight', 'Error'],
      ctx,
    });
    return { ok: false, response: new Response(
      JSON.stringify({ jsonrpc: '2.0', id: id ?? null, error: { code: -32603, message: 'Service temporarily unavailable, retry in a moment.' } }),
      { status: 503, headers: withMcpNoStore({ 'Content-Type': 'application/json', 'Retry-After': '5', ...corsHeaders }) },
    ) };
  }

  const gate = await checkMcpEntitlementGate(
    context.userId, deps, resourceMetadataUrl, corsHeaders, 'user-key-entitlement', ctx, id,
    { ...options, requireApiAccess: true },
  );
  // The budget now passes through verbatim. KTD6 dropped it here so a `user_key`
  // caller fell back to the hardcoded 50/day while the same subscriber's OAuth
  // token would have resolved the catalog's 1,000 — the asymmetry the exception
  // list existed to paper over. Both doors resolve one shared REST budget, so
  // there is nothing left to withhold.
  return gate;
}

/**
 * Kind-dispatched pre-checks for gated (data/quota) methods. env_key needs
 * none; pro and user_key each run their own. Single entry point so a future
 * context kind can't silently ship without deciding its gate (the tracer
 * finding on #4859: mapping user keys onto env_key would have bypassed
 * entitlements entirely).
 */
export async function runContextPreChecks(
  context: McpAuthContext,
  deps: McpHandlerDeps,
  resourceMetadataUrl: string,
  corsHeaders: Record<string, string>,
  ctx?: { waitUntil: (p: Promise<unknown>) => void },
  id: unknown = null,
  options: McpPreCheckOptions = {},
): Promise<McpPreCheckResult> {
  if (context.kind === 'pro') {
    return runProPreChecks(context, deps, resourceMetadataUrl, corsHeaders, ctx, id, options);
  }
  if (context.kind === 'user_key') {
    return runUserKeyPreChecks(context, deps, resourceMetadataUrl, corsHeaders, ctx, id, options);
  }
  if (context.kind === 'free') {
    // U7: no entitlement to check — admission was already decided by the
    // free-tier roster in the handler, and the abuse ceiling there is what
    // bounds this caller. Reaching the entitlement gate would fail closed on a
    // caller who correctly has no entitlement.
    return { ok: true };
  }
  // env_key: operator-owned and ungated. Its daily ceiling is reserved per key
  // in dispatch (OPERATOR_KEY_DAILY_CEILINGS), not through an entitlement.
  return { ok: true };
}

/** Per-minute rate limit. Both paths fail-OPEN on Upstash error (graceful);
 *  the daily quota is the hard-cap fail-CLOSED gate. Returns null on success
 *  or pass-through, a Response on a real burst limit hit.
 *  `perMinute` is the caller's plan threshold, carried from the pre-check that
 *  already read the entitlement. Data-free protocol requests use a separate
 *  fixed user bucket so connection setup cannot spend the data burst.
 *  user_key (#4859) shares the per-USER limiter with pro — the principal is
 *  the key OWNER, so a user with an OAuth connection and a dashboard key gets
 *  one combined budget instead of two stackable ones.
 *  `id` is the caller's already-validated JSON-RPC request id (#7818). It rides
 *  down so the denial is a spec-valid `JSONRPCError` a client can correlate
 *  with its pending request; the MCP schema's `RequestId` union is
 *  `string | number`, so a null id there fails client-side response validation
 *  outright. It defaults to null for the GET/SSE replay caller, which is a
 *  transport-level request carrying no JSON-RPC id to echo.
 *  `account` (an Enterprise contract member's budget pool): the call spends the
 *  account's burst bucket — the same `checkBurst(perMinuteBurst, 'acct:<id>')`
 *  bucket the gateway charges for the members' REST requests — instead of the
 *  per-user MCP limiter. Protocol and panel scopes keep their own buckets. */
export async function applyPerMinuteLimit(
  context: McpAuthContext,
  headers: Record<string, string> = {},
  perMinute: number = MCP_DEFAULT_BURST_PER_MINUTE,
  id: unknown = null,
  scope?: McpMinuteScope,
  account?: McpBudget['account'],
): Promise<Response | null> {
  if (context.kind === 'env_key') {
    const rl = getMcpRatelimit();
    if (!rl) return null;
    let denied = false;
    try {
      // Hash the operator key. The raw WORLDMONITOR_VALID_KEYS value must not
      // sit in Redis under rl:mcp — telemetry and SSE replay already use
      // hashKeySync for the same reason.
      const { success } = await rl.limit(`key:${hashKeySync(context.apiKey)}`);
      if (!success) {
        // Operator env keys are ungated and carry no entitlement row, so this
        // branch keeps the fixed legacy threshold rather than a plan's.
        emitMcpRateLimitHit(context, {
          dimension: 'mcp_minute_burst',
          limit: MCP_DEFAULT_BURST_PER_MINUTE,
          windowSeconds: 60,
        });
        denied = true;
      }
    } catch { /* graceful degradation */ }
    // Built OUTSIDE the fail-open catch (#7818). `rpcError` JSON-stringifies the
    // caller-supplied `id`; leaving that inside a catch whose recovery is "allow
    // the request unmetered" would turn a serialization throw into a silent
    // rate-limit bypass. The id is validated upstream, so this is defence in
    // depth for a future caller, not a live bug — but the limiter decision and
    // the response construction do not belong under one catch-all.
    if (denied) return rpcError(id, -32029, `Rate limit exceeded. Max ${MCP_DEFAULT_BURST_PER_MINUTE} requests per minute per API key.`, { ...headers, 'X-RateLimit-Limit': String(MCP_DEFAULT_BURST_PER_MINUTE), 'X-RateLimit-Remaining': '0' });
    return null;
  }
  if (context.kind === 'free') {
    // U7: a free principal has no per-user bucket to key on — its ceiling is
    // `applyFreeTierLimit`, applied by IP on the anon branch before the context
    // is minted. Returning null here is not a bypass: this function is only
    // reached on the credentialed branch, and the free caller was already
    // bounded. Keying an anonymous caller into the per-USER limiter would be
    // worse than useless — every free caller would share one bucket.
    return null;
  }
  if (account && !scope) {
    // Fails open on an unavailable limiter like the per-user bucket below.
    const burst = await checkBurst(account.perMinuteBurst, account.identity);
    if (burst.ok !== false) return null;
    emitMcpRateLimitHit(context, {
      dimension: 'mcp_minute_burst',
      limit: account.perMinuteBurst,
      windowSeconds: 60,
    });
    return rpcError(
      id,
      -32029,
      `Rate limit exceeded. Max ${account.perMinuteBurst} requests per minute per account, shared with REST API requests.`,
      { ...headers, 'X-RateLimit-Limit': String(account.perMinuteBurst), 'X-RateLimit-Remaining': '0' },
    );
  }
  if (scope?.kind === 'protocol') perMinute = MCP_PROTOCOL_BURST_PER_MINUTE;
  const rl = getMcpProMinRatelimit(perMinute);
  if (!rl) return null;
  let denied = false;
  try {
    const principal = scope?.kind === 'panel'
      ? `pro-panel:${hashKeySync(scope.key)}`
      : `${scope?.kind === 'protocol' ? 'pro-protocol' : 'pro-user'}:${context.userId}`;
    const { success } = await rl.limit(principal);
    if (!success) {
      // The emitted limit must be the one that actually rejected: the
      // `mcp_minute_burst` scanner query reads `observed_limit` from this
      // field, so a hardcoded 60 would report the wrong ceiling for every
      // API Business account.
      emitMcpRateLimitHit(context, {
        dimension: 'mcp_minute_burst',
        limit: perMinute,
        windowSeconds: 60,
      });
      denied = true;
    }
  } catch { /* graceful degradation */ }
  // Outside the fail-open catch — see the env_key branch above.
  const bucket = scope?.kind === 'panel' ? 'panel' : scope?.kind === 'protocol' ? 'user protocol bucket' : 'user';
  if (denied) return rpcError(id, -32029, `Rate limit exceeded. Max ${perMinute} requests per minute per ${bucket}.`, { ...headers, 'X-RateLimit-Limit': String(perMinute), 'X-RateLimit-Remaining': '0' });
  return null;
}

/** Per-IP rate limit for the UNAUTHENTICATED discovery path (initialize /
 *  tools/list without credentials — the metadata surface agent scanners probe).
 *  Keyed on the trusted client IP (cf-connecting-ip / x-real-ip; falls back to a
 *  shared bucket so x-forwarded-for spoofing can't rotate identities). Fail-OPEN
 *  on Upstash error, matching `applyPerMinuteLimit` — the discovery response is a
 *  cheap in-memory payload, so availability beats strict enforcement here.
 *  Returns null on success/skip, a Response on a real 60/min limit hit.
 *  `id` carries the caller's already-validated JSON-RPC request id (#7818) so
 *  the denial stays correlatable — see `applyPerMinuteLimit` for why a null id
 *  breaks MCP client-side response validation. */
export async function applyAnonDiscoveryLimit(
  req: Request,
  headers: Record<string, string> = {},
  id: unknown = null,
): Promise<Response | null> {
  const rl = getMcpAnonRatelimit();
  if (!rl) return null;
  let denied = false;
  try {
    const { success } = await rl.limit(`ip:${getClientRateLimitKey(req)}`);
    denied = !success;
  } catch { /* graceful degradation */ }
  // Outside the fail-open catch — see `applyPerMinuteLimit`'s env_key branch.
  if (denied) return rpcError(id, -32029, 'Rate limit exceeded. Max 60 unauthenticated discovery requests per minute per IP.', headers);
  return null;
}

// U7 (R15): the always-free tool subset's own ceiling, deliberately separate
// from the discovery limiter above.
//
// The discovery limiter's fail-OPEN is justified in its own comment by the
// response carrying no data — that justification does not survive contact with
// a tool that returns real data, so this one fails CLOSED: an unreachable
// limiter refuses the call rather than serving unlimited free data. The
// budget is also far tighter than 60/min, because 60/min sustained is ~86k
// free calls a day from a single IP.
const FREE_TIER_LIMIT_PER_MINUTE = 10;
let mcpFreeTierRatelimit: Ratelimit | null = null;
let freeTierMissingConfigReported = false;
let freeTierEdgeProofReported = false;

function getMcpFreeTierRatelimit(): Ratelimit | null {
  if (mcpFreeTierRatelimit) return mcpFreeTierRatelimit;
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return null;
  mcpFreeTierRatelimit = new Ratelimit({
    redis: new Redis(upstashRedisOptions(url, token, { retry: false })),
    limiter: Ratelimit.slidingWindow(FREE_TIER_LIMIT_PER_MINUTE, '60 s'),
    prefix: 'rl:mcp:free',
    analytics: false,
  });
  return mcpFreeTierRatelimit;
}

function freeTierRateLimitDegradedResponse(id: unknown, headers: Record<string, string>): Response {
  return jsonResponse(
    {
      jsonrpc: '2.0',
      id: id ?? null,
      error: { code: -32603, message: 'Rate-limit service temporarily unavailable. Try again.' },
    },
    503,
    withMcpNoStore({ ...RATE_LIMIT_DEGRADED_HEADERS, ...headers }),
  );
}

function freeTierRateLimitExhaustedResponse(
  id: unknown,
  reset: number,
  headers: Record<string, string>,
): Response {
  const resetSeconds = Number.isFinite(reset)
    ? Math.max(1, Math.ceil((reset - Date.now()) / 1000))
    : 60;
  return jsonResponse(
    {
      jsonrpc: '2.0',
      id: id ?? null,
      error: {
        code: -32029,
        message: `Free-tier rate limit. Max ${FREE_TIER_LIMIT_PER_MINUTE} unauthenticated tool calls per minute per IP.`,
      },
    },
    429,
    withMcpNoStore({
      'RateLimit-Policy': `"mcp-free";q=${FREE_TIER_LIMIT_PER_MINUTE};w=60`,
      'RateLimit-Limit': String(FREE_TIER_LIMIT_PER_MINUTE),
      'RateLimit-Remaining': '0',
      'RateLimit-Reset': String(resetSeconds),
      RateLimit: `"mcp-free";r=0;t=${resetSeconds}`,
      'Retry-After': String(resetSeconds),
      ...headers,
    }),
  );
}

/**
 * Fail-CLOSED ceiling for uncredentialed calls to the always-free tool subset.
 * Returns null when the call may proceed, a Response when it must not — and a
 * Response (never null) when the limiter itself cannot be reached or errors.
 */
export async function applyFreeTierLimit(
  req: Request,
  headers: Record<string, string> = {},
  id: unknown = null,
): Promise<Response | null> {
  // A Cloudflare client-IP header without the configured transit proof makes
  // getClientIp fall back to the shared Cloudflare-PoP x-real-ip. For a tight
  // 10/min public-data budget that would turn one caller into a 429 for every
  // user on the PoP. Report the stable deployment drift once per isolate and
  // fail closed explicitly; the header itself is caller-controlled on a direct
  // origin request, so logging every rejection would create an amplification
  // path.
  if (req.headers.get('cf-connecting-ip') && !hasCloudflareTransitProof(req)) {
    if (!freeTierEdgeProofReported) {
      freeTierEdgeProofReported = true;
      reportRateLimitDegraded(
        'mcpFreeTierRateLimit:edge-proof',
        new Error('Cloudflare client IP arrived without a valid x-wm-edge-proof'),
        'api',
      );
    }
    return freeTierRateLimitDegradedResponse(id, headers);
  }
  const rl = getMcpFreeTierRatelimit();
  // No limiter configured is an UNBOUNDED free-data path, not a green light.
  if (!rl) {
    const stage = 'mcpFreeTierRateLimit:missing-config';
    // A deploy misconfiguration is stable for the lifetime of this isolate.
    // Report it once rather than emitting one identical Sentry event per call.
    if (!freeTierMissingConfigReported) {
      freeTierMissingConfigReported = true;
      reportRateLimitDegraded(
        stage,
        new Error('UPSTASH_REDIS_REST_URL or UPSTASH_REDIS_REST_TOKEN missing'),
        'api',
      );
    }
    return freeTierRateLimitDegradedResponse(id, headers);
  }
  try {
    const result = await rl.limit(`ip:${getClientRateLimitKey(req)}`);
    // @upstash/ratelimit can resolve a timeout as success:true rather than
    // rejecting. Treat that as unavailable, not as verified headroom.
    if (result.reason === 'timeout') {
      reportRateLimitDegraded(
        'mcpFreeTierRateLimit:timeout',
        new Error('Upstash free-tier rate-limit decision timed out'),
        'api',
      );
      return freeTierRateLimitDegradedResponse(id, headers);
    }
    if (!result.success) return freeTierRateLimitExhaustedResponse(id, result.reset, headers);
  } catch (err) {
    // Fail closed: an unreachable counter must not serve free data.
    reportRateLimitDegraded('mcpFreeTierRateLimit', err, 'api');
    return freeTierRateLimitDegradedResponse(id, headers);
  }
  return null;
}

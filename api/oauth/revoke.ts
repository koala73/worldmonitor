/**
 * POST /oauth/revoke (rewritten to /api/oauth/revoke)
 *
 * RFC 7009 OAuth 2.0 Token Revocation endpoint for public clients
 * (`revocation_endpoint_auth_methods_supported: ["none"]`).
 *
 * Supports revoking both refresh tokens and access tokens issued by
 * `api/oauth/token.ts`:
 *   - Refresh token: deletes `oauth:refresh:<token>` and any 60s rotation
 *     grace record `oauth:famsucc:<sha256(token)>`, and writes
 *     `oauth:famrev:<family_id>` so every access token and rotated successor
 *     in the same grant family is invalidated immediately (RFC 7009 §2.1).
 *     For Pro Clerk-grant tokens (`kind: 'pro'`), also best-effort revokes
 *     the Convex `mcpProTokens` row and writes the negative cache sentinel.
 *   - Access token: deletes `oauth:token:<token>` and `oauth:tokenfam:<token>`.
 *   - Unknown, expired, or already-revoked tokens: responds HTTP 200 per
 *     RFC 7009 §2.2 (never leaks token validity).
 *   - Unsupported `token_type_hint`: ignored per RFC 7009 §2.1 & §2.2.1;
 *     all supported token types are still searched.
 *
 * Inner handler is exported as `revokeHandler(req, deps)` for unit tests.
 */

// @ts-expect-error — JS module, no declaration file
import { getPublicCorsHeaders } from '../_cors.js';
// @ts-expect-error — JS module, no declaration file
import { sha256Hex } from '../_crypto.js';
// @ts-expect-error — JS module, no declaration file
import { jsonResponse } from '../_json-response.js';
// @ts-expect-error — JS module, no declaration file
import { checkRateLimit } from '../_rate-limit.js';
// @ts-expect-error — JS module, no declaration file
import { captureSilentError } from '../_sentry-edge.js';
import { invalidateProMcpTokenCache } from '../../server/_shared/pro-mcp-token';
import {
  REFRESH_TTL_SECONDS,
  familyIdFromRefreshPointer,
  parseRefreshSuccessor,
  refreshFamilyPointerKey,
  refreshFamilyRevocationKey,
  refreshSuccessorKey,
} from './_refresh-recovery';
import type { PipelineCommand, PipelineResult } from './_refresh-recovery';

export const config = { runtime: 'edge' };

const NO_STORE = { 'Cache-Control': 'no-store', Pragma: 'no-cache' };
const MAX_BODY_BYTES = 8_192;
const MAX_TOKEN_LENGTH = 512;
const CONVEX_TIMEOUT_MS = 3_000;

type WaitUntilCtx = { waitUntil: (promise: Promise<unknown>) => void };

export interface RevokeHandlerDeps {
  /** Per-IP abuse budget; returning a Response refuses the request. */
  rateLimit: (req: Request, headers: Record<string, string>) => Promise<Response | null>;
  /** Raw `oauth:*` Redis pipeline (no env prefix, matching `api/oauth/token.ts`). */
  redisPipeline: (commands: PipelineCommand[]) => Promise<PipelineResult[] | null>;
  /**
   * Best-effort Convex revocation for Pro OAuth grants (`kind: 'pro'`).
   * Runs only after Redis family revocation has already committed.
   */
  convexRevoke: (userId: string, tokenId: string) => Promise<boolean>;
  /** Best-effort Pro token negative-cache write after Convex revoke. */
  invalidateProCache: (tokenId: string) => Promise<void>;
  ctx?: WaitUntilCtx;
}

interface RefreshRecord {
  kind?: string;
  client_id?: string;
  userId?: string;
  mcpTokenId?: string;
  family_id?: string;
}

async function rawRedisPipeline(commands: PipelineCommand[]): Promise<PipelineResult[] | null> {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return null;
  try {
    const resp = await fetch(`${url}/pipeline`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'User-Agent': 'worldmonitor-edge/1.0',
      },
      body: JSON.stringify(commands),
      signal: AbortSignal.timeout(3_000),
    });
    if (!resp.ok) return null;
    return (await resp.json().catch(() => null)) as PipelineResult[] | null;
  } catch {
    return null;
  }
}

async function callConvexRevoke(userId: string, tokenId: string, ctx?: WaitUntilCtx): Promise<boolean> {
  const siteUrl = process.env.CONVEX_SITE_URL;
  const sharedSecret = process.env.CONVEX_SERVER_SHARED_SECRET;
  if (!siteUrl || !sharedSecret) return false;
  try {
    const resp = await fetch(`${siteUrl}/api/internal-revoke-pro-mcp-token`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'worldmonitor-gateway/1.0',
        'x-convex-shared-secret': sharedSecret,
      },
      body: JSON.stringify({ userId, tokenId }),
      signal: AbortSignal.timeout(CONVEX_TIMEOUT_MS),
    });
    return resp.ok || resp.status === 409;
  } catch (err) {
    captureSilentError(err, {
      tags: { route: 'api/oauth/revoke', step: 'convex-revoke' },
      fingerprint: ['api/oauth/revoke', 'convex-revoke', err instanceof Error ? err.name : 'Error'],
      ctx,
    });
    return false;
  }
}

function parsePipelineJson(entry: PipelineResult | undefined): unknown | null {
  if (!entry || entry.error || typeof entry.result !== 'string' || !entry.result) return null;
  try {
    return JSON.parse(entry.result);
  } catch {
    return null;
  }
}

function okEmpty(headers: Record<string, string>): Response {
  return new Response(null, { status: 200, headers });
}

function unavailable(headers: Record<string, string>): Response {
  return jsonResponse(
    { error: 'server_error', error_description: 'Auth service temporarily unavailable. Please retry.' },
    503,
    { ...headers, 'Retry-After': '5' },
  );
}

async function executePipeline(
  deps: RevokeHandlerDeps,
  commands: PipelineCommand[],
): Promise<boolean> {
  if (commands.length === 0) return true;
  const res = await deps.redisPipeline(commands);
  return Array.isArray(res) && res.length === commands.length && res.every((r) => !r?.error);
}

async function revokeProGrantBestEffort(
  deps: RevokeHandlerDeps,
  userId: string,
  mcpTokenId: string,
): Promise<void> {
  try {
    const revoked = await deps.convexRevoke(userId, mcpTokenId);
    if (revoked) {
      await deps.invalidateProCache(mcpTokenId);
    }
  } catch (err) {
    captureSilentError(err, {
      tags: { route: 'api/oauth/revoke', step: 'pro-cleanup' },
      fingerprint: ['api/oauth/revoke', 'pro-cleanup', err instanceof Error ? err.name : 'Error'],
      ctx: deps.ctx,
    });
  }
}

async function readBoundedText(req: Request): Promise<string | null> {
  const contentLength = req.headers.get('content-length');
  if (contentLength !== null) {
    const parsed = Number(contentLength);
    if (Number.isFinite(parsed) && parsed > MAX_BODY_BYTES) return null;
  }
  if (!req.body) {
    const text = await req.text().catch(() => '');
    return new TextEncoder().encode(text).byteLength > MAX_BODY_BYTES ? null : text;
  }
  const reader = req.body.getReader();
  const decoder = new TextDecoder();
  let total = 0;
  let text = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > MAX_BODY_BYTES) {
        await reader.cancel().catch(() => {});
        return null;
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    return text;
  } catch {
    return '';
  } finally {
    reader.releaseLock();
  }
}

export async function revokeHandler(req: Request, deps: RevokeHandlerDeps): Promise<Response> {
  const corsHeaders = getPublicCorsHeaders('POST, OPTIONS');
  const baseHeaders = { ...corsHeaders, ...NO_STORE };

  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders });
  }
  if (req.method !== 'POST') {
    return jsonResponse(
      { error: 'method_not_allowed' },
      405,
      { ...baseHeaders, Allow: 'POST, OPTIONS' },
    );
  }

  const limited = await deps.rateLimit(req, baseHeaders);
  if (limited) return limited;

  const rawBody = await readBoundedText(req);
  if (rawBody === null) {
    return jsonResponse(
      { error: 'invalid_request', error_description: 'Request body too large' },
      400,
      baseHeaders,
    );
  }

  const params = new URLSearchParams(rawBody);
  const token = (params.get('token') ?? '').trim();
  const tokenTypeHint = (params.get('token_type_hint') ?? '').trim();
  const clientId = (params.get('client_id') ?? '').trim();

  if (!token) {
    return jsonResponse(
      { error: 'invalid_request', error_description: 'Missing required parameter: token' },
      400,
      baseHeaders,
    );
  }

  // Tokens issued by this server are UUIDs. Oversized or obviously invalid
  // values are treated as unknown tokens and answered 200 per RFC 7009 §2.2
  // without touching Redis.
  if (token.length > MAX_TOKEN_LENGTH) {
    return okEmpty(baseHeaders);
  }

  const tokenHash = await sha256Hex(token);
  const successorKey = refreshSuccessorKey(tokenHash);
  const lookup = await deps.redisPipeline([
    ['GET', `oauth:refresh:${token}`],
    ['GET', refreshFamilyPointerKey(token)],
    ['GET', successorKey],
    ['GET', `oauth:token:${token}`],
  ]);
  if (!Array.isArray(lookup) || lookup.length < 4 || lookup.some((entry) => entry?.error)) {
    return unavailable(baseHeaders);
  }

  const refreshRaw = parsePipelineJson(lookup[0]);
  const famPtrRaw = parsePipelineJson(lookup[1]);
  const successorRecord = parseRefreshSuccessor(parsePipelineJson(lookup[2]));
  const accessRaw = parsePipelineJson(lookup[3]);

  const tryRevokeAccess = async (): Promise<Response | null> => {
    if (accessRaw == null) return null;
    const ok = await executePipeline(deps, [
      ['DEL', `oauth:token:${token}`],
      ['DEL', `oauth:tokenfam:${token}`],
    ]);
    return ok ? okEmpty(baseHeaders) : unavailable(baseHeaders);
  };

  const tryRevokeRefresh = async (): Promise<Response | null> => {
    const isRefreshRecordObj = Boolean(
      refreshRaw && typeof refreshRaw === 'object' && !Array.isArray(refreshRaw),
    );
    const isRefreshAttempt = isRefreshRecordObj
      && (refreshRaw as RefreshRecord).kind === 'refresh_attempt';

    if (isRefreshRecordObj && !isRefreshAttempt) {
      const record = refreshRaw as RefreshRecord;
      if (clientId && typeof record.client_id === 'string' && record.client_id && record.client_id !== clientId) {
        return okEmpty(baseHeaders);
      }
      const commands: PipelineCommand[] = [
        ['DEL', `oauth:refresh:${token}`],
        ['DEL', successorKey],
      ];
      if (typeof record.family_id === 'string' && record.family_id) {
        commands.push(['SET', refreshFamilyRevocationKey(record.family_id), '1', 'EX', REFRESH_TTL_SECONDS]);
      }
      const ok = await executePipeline(deps, commands);
      if (!ok) return unavailable(baseHeaders);

      if (
        record.kind === 'pro'
        && typeof record.userId === 'string' && record.userId
        && typeof record.mcpTokenId === 'string' && record.mcpTokenId
      ) {
        await revokeProGrantBestEffort(deps, record.userId, record.mcpTokenId);
      }
      return okEmpty(baseHeaders);
    }

    const familyId = familyIdFromRefreshPointer(famPtrRaw);
    if (familyId || successorRecord) {
      if (clientId && successorRecord && successorRecord.client_id !== clientId) {
        return okEmpty(baseHeaders);
      }
      const commands: PipelineCommand[] = [['DEL', successorKey]];
      if (isRefreshAttempt) {
        commands.push(['DEL', `oauth:refresh:${token}`]);
      }
      if (successorRecord) {
        commands.push(['DEL', `oauth:refresh:${successorRecord.refresh_token}`]);
        commands.push(['DEL', `oauth:token:${successorRecord.access_token}`]);
      }
      if (familyId) {
        commands.push(['SET', refreshFamilyRevocationKey(familyId), '1', 'EX', REFRESH_TTL_SECONDS]);
      }
      const ok = await executePipeline(deps, commands);
      return ok ? okEmpty(baseHeaders) : unavailable(baseHeaders);
    }

    return null;
  };

  // RFC 7009 §2.1: honor token_type_hint as a lookup optimization, but always
  // extend the search across all supported token types if the hinted lookup
  // misses (and ignore unknown hints per §2.2.1).
  if (tokenTypeHint === 'access_token') {
    const accessResp = await tryRevokeAccess();
    if (accessResp) return accessResp;
    const refreshResp = await tryRevokeRefresh();
    if (refreshResp) return refreshResp;
    return okEmpty(baseHeaders);
  }

  const refreshResp = await tryRevokeRefresh();
  if (refreshResp) return refreshResp;
  const accessResp = await tryRevokeAccess();
  if (accessResp) return accessResp;

  return okEmpty(baseHeaders);
}

export default async function handler(
  req: Request,
  ctx?: WaitUntilCtx,
): Promise<Response> {
  return revokeHandler(req, {
    rateLimit: (request, headers) => checkRateLimit(request, headers, {
      scope: 'oauth-revoke',
      limit: 30,
      window: '60 s',
      ctx,
    }),
    redisPipeline: rawRedisPipeline,
    convexRevoke: (userId, tokenId) => callConvexRevoke(userId, tokenId, ctx),
    invalidateProCache: invalidateProMcpTokenCache,
    ctx,
  });
}

/**
 * PUT /oauth/ema/trusted-issuer (rewritten to /api/oauth/ema-trusted-issuer)
 *
 * Enterprise Managed Auth express admin setup
 * (https://claude.com/docs/connectors/building/enterprise-managed-auth).
 * An Enterprise account admin approved `ema_issuer:manage` for Claude at
 * /mcp-grant; /oauth/token returned a five-minute setup token and this URL as
 * `ema_setup_endpoint`. Claude sends `{"ema_issuer": "<Claude issuer URL>"}`
 * once, without following redirects.
 *
 * The token is single-use (GETDEL) and lives under `oauth:ema-setup:*`, apart
 * from MCP access tokens, so an ordinary sign-in's token is refused here and a
 * setup token is refused by the MCP server. Convex re-checks that the approver
 * still administers the account, that the issuer is a Claude issuer URL, and
 * that no other account registered it; the issuer then replaces the account's
 * trusted issuers and EMA turns on. The response carries the tenant ID
 * (`aud_tenant`), which Claude puts in the assertions it signs.
 *
 * Refusals change nothing and answer 4xx with `error` and `error_description`,
 * which Claude shows the admin.
 */

// @ts-expect-error — JS module, no declaration file
import { getPublicCorsHeaders } from '../_cors.js';
// @ts-expect-error — JS module, no declaration file
import { jsonResponse } from '../_json-response.js';
// @ts-expect-error — JS module, no declaration file
import { checkRateLimit } from '../_rate-limit.js';
import { applyEmaSetup } from '../../server/_shared/ema-convex';
import { EMA_SETUP_TOKEN_PREFIX } from '../../shared/ema-issuer.js';

export const config = { runtime: 'edge' };

const NO_STORE = { 'Cache-Control': 'no-store', Pragma: 'no-cache' };
const MAX_BODY_BYTES = 4_096;
const MAX_RESTORE_TTL_SECONDS = 300;
const FALLBACK_RESTORE_TTL_SECONDS = 60;

export interface TrustedIssuerDeps {
  /** Per-IP admission, before any Redis or Convex work. Returns a response to send when refused. */
  rateLimit: (req: Request, headers: Record<string, string>) => Promise<Response | null>;
  /** Atomic GETDEL on a raw `oauth:*` key. Throws on transport failure. */
  redisGetDel: (key: string) => Promise<unknown | null>;
  /** Best-effort restore (SET key value NX EX ttl) when Convex fails transiently so the advertised retry works. */
  redisRestore?: (key: string, value: unknown, ttlSeconds: number) => Promise<boolean>;
  /** Clock override in ms for deterministic remaining-TTL checks in tests. */
  nowMs?: () => number;
  applySetup: typeof applyEmaSetup;
}

function reply(body: unknown, status: number, extra: Record<string, string> = {}): Response {
  return jsonResponse(body, status, { ...getPublicCorsHeaders('PUT, OPTIONS'), ...NO_STORE, ...extra });
}

function refuse(status: number, error: string, description: string, extra: Record<string, string> = {}): Response {
  return reply({ error, error_description: description }, status, extra);
}

const REFUSALS: Record<'access_denied' | 'issuer_in_use' | 'invalid_issuer', [number, string, string]> = {
  access_denied: [403, 'access_denied', 'You must be an admin of an active World Monitor Enterprise account to turn on Enterprise Managed Auth.'],
  issuer_in_use: [409, 'issuer_in_use', 'Another World Monitor workspace already trusts this issuer. Contact World Monitor support.'],
  invalid_issuer: [400, 'invalid_request', 'World Monitor accepts only Claude-issued assertions. Choose Claude-issued as the identity source; ema_issuer must be https://identity.anthropic.com/issuers/<issuer-id>.'],
};

interface SetupRecord {
  userId?: unknown;
  accountId?: unknown;
  expiresAt?: unknown;
}

export async function trustedIssuerHandler(req: Request, deps: TrustedIssuerDeps): Promise<Response> {
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: getPublicCorsHeaders('PUT, OPTIONS') });
  }
  if (req.method !== 'PUT') {
    return refuse(405, 'invalid_request', 'Use PUT.', { Allow: 'PUT, OPTIONS' });
  }

  const limited = await deps.rateLimit(req, { ...getPublicCorsHeaders('PUT, OPTIONS'), ...NO_STORE });
  if (limited) return limited;

  const auth = req.headers.get('authorization') ?? '';
  const match = /^Bearer\s+([A-Za-z0-9-]{1,128})$/i.exec(auth.trim());
  if (!match) {
    return refuse(401, 'invalid_token', 'A setup access token is required.', { 'WWW-Authenticate': 'Bearer error="invalid_token"' });
  }

  const raw = await req.text().catch(() => '');
  if (raw.length > MAX_BODY_BYTES) return refuse(400, 'invalid_request', 'Request body is too large.');
  let body: { ema_issuer?: unknown } | null = null;
  try {
    body = JSON.parse(raw) as { ema_issuer?: unknown };
  } catch {
    body = null;
  }
  if (!body || typeof body !== 'object' || typeof body.ema_issuer !== 'string' || !body.ema_issuer) {
    return refuse(400, 'invalid_request', 'Body must be JSON with an ema_issuer string.');
  }

  const setupKey = `${EMA_SETUP_TOKEN_PREFIX}${match[1]}`;
  let record: SetupRecord | null;
  try {
    record = (await deps.redisGetDel(setupKey)) as SetupRecord | null;
  } catch {
    return refuse(503, 'temporarily_unavailable', 'Auth service temporarily unavailable. Please retry.', { 'Retry-After': '5' });
  }
  if (!record || typeof record.userId !== 'string' || typeof record.accountId !== 'string') {
    return refuse(401, 'invalid_token', 'The setup access token is invalid, expired, or already used.', {
      'WWW-Authenticate': 'Bearer error="invalid_token"',
    });
  }

  const result = await deps.applySetup(record.userId, record.accountId, body.ema_issuer);
  if (result.kind === 'transient') {
    // applyEmaSetup is idempotent; restore the consumed token for its remaining
    // TTL so the client can honor Retry-After instead of restarting OAuth.
    const nowSeconds = Math.floor((deps.nowMs ?? Date.now)() / 1000);
    const remainingTtl = typeof record.expiresAt === 'number' && Number.isFinite(record.expiresAt)
      ? Math.min(MAX_RESTORE_TTL_SECONDS, Math.floor(record.expiresAt - nowSeconds))
      : FALLBACK_RESTORE_TTL_SECONDS;
    let restored = false;
    if (remainingTtl > 0 && deps.redisRestore) {
      restored = await deps.redisRestore(setupKey, record, remainingTtl).catch(() => false);
    }
    if (restored) {
      return refuse(503, 'temporarily_unavailable', 'Auth service temporarily unavailable. Please retry.', { 'Retry-After': '5' });
    }
    return refuse(503, 'temporarily_unavailable', 'Auth service temporarily unavailable. Run setup again.');
  }
  if (result.kind === 'refused') {
    const [status, error, description] = REFUSALS[result.error];
    return refuse(status, error, description);
  }
  return reply({ aud_tenant: result.audTenant }, 200);
}

async function rawRedisGetDel(key: string): Promise<unknown | null> {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) throw new Error('Redis not configured');
  const resp = await fetch(`${url}/getdel/${encodeURIComponent(key)}`, {
    headers: { Authorization: `Bearer ${token}`, 'User-Agent': 'WorldMonitor-OAuth/1.0' },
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

async function rawRedisRestore(key: string, value: unknown, ttlSeconds: number): Promise<boolean> {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return false;
  const ttl = Math.max(1, Math.ceil(ttlSeconds));
  const resp = await fetch(`${url}/pipeline`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'User-Agent': 'WorldMonitor-OAuth/1.0',
    },
    body: JSON.stringify([['SET', key, JSON.stringify(value), 'NX', 'EX', ttl]]),
    signal: AbortSignal.timeout(3_000),
  });
  if (!resp.ok) return false;
  const data = (await resp.json().catch(() => null)) as Array<{ result?: unknown; error?: string }> | null;
  return Array.isArray(data) && !data[0]?.error && data[0]?.result === 'OK';
}

export default function handler(req: Request): Promise<Response> {
  return trustedIssuerHandler(req, {
    rateLimit: (request, headers) => checkRateLimit(request, headers, {
      scope: 'oauth-ema-setup',
      limit: 10,
      window: '60 s',
    }),
    redisGetDel: rawRedisGetDel,
    redisRestore: rawRedisRestore,
    applySetup: applyEmaSetup,
  });
}

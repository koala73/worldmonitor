/**
 * POST /api/internal/mcp-grant-mint
 *
 * Apex-domain edge function. Bridges the Clerk session at
 * `worldmonitor.app/mcp-grant` to the api-subdomain consent flow at
 * `api.worldmonitor.app/oauth/authorize-pro` (U5).
 *
 * Flow:
 *   1. Caller is the Clerk-authenticated apex page; sends Bearer JWT +
 *      JSON `{nonce}` (nonce minted by `api/oauth/authorize.js` and
 *      stored at `oauth:nonce:<n>`).
 *   2. Resolve userId via Clerk JWKS verify (local), apply the per-user
 *      rate limit on that identity, then confirm the token's session is
 *      still live at Clerk (the grant outlives the bearer, so a revoked
 *      session must not be able to mint one; a limited caller must not
 *      spend the shared Clerk quota). 401 on miss.
 *   3. Validate `oauth:nonce:<n>` exists (DO NOT consume — U5 consumes).
 *   4. Resolve the client: `oauth:client:<client_id>` for DCR, or the CIMD
 *      document for a URL client_id (#9244).
 *   5. Re-validate the client's `redirect_uri`: against the same allowlist
 *      DCR enforced, or against the CIMD document and its host policy
 *      (defense-in-depth).
 *   6. Check `getEntitlements(userId).features.tier >= 1` (Pro gate).
 *   7. Mint a HMAC-signed grant token over `{userId, nonce, exp:+5min}`
 *      and store a one-shot `mcp-grant:<n>` Redis record with the same
 *      `{userId, exp}` payload (5-min TTL).
 *   8. Return JSON `{redirect: '<fixed url>?nonce=<n>&grant=<token>'}`.
 *
 * The redirect URL host is FIXED to `https://api.worldmonitor.app` —
 * never user-controllable — to defeat the consent-phishing class
 * (see plan Risks: "Cross-subdomain CSRF / consent phishing").
 *
 * All responses set Cache-Control: no-store. Errors return structured
 * JSON `{error, error_description}` with stable error codes:
 *   - UNAUTHENTICATED              401  no/invalid Clerk JWT
 *   - INVALID_REQUEST              400  malformed body / missing nonce
 *   - INVALID_NONCE                400  Redis nonce miss / expired
 *   - UNKNOWN_CLIENT               400  Redis client miss
 *   - INVALID_REDIRECT_URI         400  client redirect_uri no longer allowlisted
 *   - INSUFFICIENT_TIER            403  genuinely insufficient non-free tier,
 *                                       no mcpAccess, expired, or malformed.
 *                                       Provider-confirmed ended coverage uses
 *                                       the restricted free-account path.
 *   - BROWSER_MISMATCH             403  request lacks the browser-binding cookie
 *                                       the nonce was minted with
 *   - NONCE_CLAIMED_BY_OTHER_USER  403  nonce already claimed by a different
 *                                       Clerk userId (anti-hijack — see F2)
 *   - TIER_VERIFICATION_UNAVAILABLE 503 entitlement could not be VERIFIED, or a
 *                                       renewal re-check is in flight. Retryable:
 *                                       carries Retry-After +
 *                                       X-Billing-Verification (#5622). Distinct
 *                                       from INSUFFICIENT_TIER on purpose —
 *                                       flattening the two is #5600.
 *   - SERVICE_UNAVAILABLE          503  Redis SETEX failure
 *   - CONFIGURATION_ERROR          500  MCP_PRO_GRANT_HMAC_SECRET unset
 *
 * F2 (U7+U8 review pass) — anti-hijack semantics:
 *   `oauth:nonce:<n>` carries no Clerk userId binding. Without F2, any
 *   Pro user could mint a grant for any nonce, then deliver the redirect
 *   URL to a victim, who would exchange it for a bearer bound to the
 *   ATTACKER's userId. F2 introduces a SET-NX-style claim on
 *   `mcp-grant:<n>` itself: the FIRST mint atomically claims the nonce
 *   and writes the userId into the record; subsequent mints from a
 *   DIFFERENT userId are refused with NONCE_CLAIMED_BY_OTHER_USER. Mints
 *   from the SAME userId (multi-tab) succeed idempotently. The
 *   companion check at `/api/internal/mcp-grant-context` returns the
 *   same 403 so the apex page also refuses to render context for a
 *   hijacked nonce.
 */

export const config = { runtime: 'edge' };

import { verifyClerkSessionActive, type ClerkSessionCheck } from '../../server/auth-session';
import { resolveVerifiedClerkSession, type ClerkSession } from '../../server/_shared/auth-session';
// @ts-expect-error — JS module, no declaration file
import { checkRateLimit } from '../_rate-limit.js';
import {
  getEntitlements,
  isEntitlementBackendConfigured,
} from '../../server/_shared/entitlement-check';
import {
  checkProMcpAccess,
  grantSessionVerificationUnavailableResponse,
  proMcpGateDenialResponse,
  type ProMcpEntitlement,
} from '../../server/_shared/pro-mcp-gate';
// @ts-expect-error — JS module, no declaration file
import { isAllowedRedirectUri } from '../oauth/_redirect-uri.js';
import { GrantConfigError, signGrant } from '../_mcp-grant-hmac';
import { getEmaSetupContext } from '../../server/_shared/ema-convex';
import { CLAUDE_MCP_CLIENT_ID, CLAUDE_MCP_REDIRECT_URI, EMA_SETUP_SCOPE } from '../../shared/ema-issuer.js';
// @ts-expect-error — JS module, no declaration file
import { requestMatchesOAuthBinding } from '../oauth/_browser-binding.js';
// @ts-expect-error — JS module, no declaration file
import { clientAllowsRedirectUri, resolveOAuthClient } from '../oauth/_client-metadata.js';
import { markMcpEligibleUserInRedis } from '../_mcp-eligible-user';
import { getMcpProOfferPlan, isChatGptOAuthGrant } from './_mcp-oauth-nonce';

// Fixed return URL — NOT user-controllable (anti-phishing).
const AUTHORIZE_PRO_URL = 'https://api.worldmonitor.app/oauth/authorize-pro';

/** 5-minute exp for the signed grant + matching Redis one-shot. */
const GRANT_TTL_MS = 5 * 60 * 1000;
const GRANT_TTL_SECONDS = 300;

const NO_STORE_JSON: Record<string, string> = {
  'Content-Type': 'application/json',
  'Cache-Control': 'no-store',
};

function jsonError(error: string, error_description: string, status: number): Response {
  return new Response(JSON.stringify({ error, error_description }), { status, headers: NO_STORE_JSON });
}

interface NonceData {
  client_id: string;
  redirect_uri: string;
  code_challenge: string;
  state?: string;
  bind_hash?: string;
  requested_scope?: string;
  created_at?: number;
}

interface ClientData {
  client_name?: string;
  redirect_uris?: unknown;
  cimd?: boolean;
}

// ---------------------------------------------------------------------------
// Redis helpers — read raw `oauth:*` keys via Upstash REST. These keys are
// written by api/oauth/authorize.js and api/oauth/register.js with NO
// deployment prefix, so we MUST match their on-the-wire format.
// ---------------------------------------------------------------------------

async function rawRedisGet(key: string): Promise<unknown | null> {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) throw new Error('Redis not configured');
  const resp = await fetch(`${url}/get/${encodeURIComponent(key)}`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(3_000),
  });
  if (!resp.ok) throw new Error(`Redis HTTP ${resp.status}`);
  const data = await resp.json() as { result?: string | null };
  if (!data?.result) return null;
  try { return JSON.parse(data.result); } catch { return null; }
}

async function rawRedisSetEx(key: string, value: unknown, ttlSeconds: number): Promise<boolean> {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return false;
  try {
    const resp = await fetch(`${url}/pipeline`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify([['SET', key, JSON.stringify(value), 'EX', ttlSeconds]]),
      signal: AbortSignal.timeout(3_000),
    });
    if (!resp.ok) return false;
    const results = await resp.json().catch(() => null);
    return Array.isArray(results) && results[0]?.result === 'OK';
  } catch { return false; }
}

/**
 * Atomic SET with NX (only set if key does not exist) + EX TTL.
 *
 * F2 (U7+U8 review pass): used to claim `mcp-grant:<n>` for a userId.
 * Returns `true` if the key was claimed (SET NX returned OK), `false` if
 * the key already existed (SET NX returned nil) OR on any transport
 * failure. Caller then GETs the existing record to compare userIds.
 *
 * Upstash REST returns `{result: "OK"}` on success and `{result: null}`
 * on NX-collision. We check string equality on the result.
 */
async function rawRedisSetNxEx(key: string, value: unknown, ttlSeconds: number): Promise<boolean> {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return false;
  try {
    const resp = await fetch(`${url}/pipeline`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify([['SET', key, JSON.stringify(value), 'EX', ttlSeconds, 'NX']]),
      signal: AbortSignal.timeout(3_000),
    });
    if (!resp.ok) return false;
    const results = await resp.json().catch(() => null);
    return Array.isArray(results) && results[0]?.result === 'OK';
  } catch { return false; }
}

// ---------------------------------------------------------------------------
// Inner handler — exported for unit tests with injected deps.
// ---------------------------------------------------------------------------

export interface MintDeps {
  /**
   * The bearer's identity from the local JWKS check only (no outbound call).
   * Null = unauth; a Response = the token could not be verified (retryable).
   */
  resolveSession: (req: Request) => Promise<ClerkSession | Response | null>;
  /** Per-user limit on the locally verified identity, before any Clerk call. */
  rateLimit: (req: Request, userId: string) => Promise<Response | null>;
  /** Is that session still live at Clerk, for this user? Runs after the limit. */
  verifySession: (sessionId: string, userId: string) => Promise<ClerkSessionCheck>;
  /** Reads a raw `oauth:*` or `mcp-grant:*` key from Redis. Throws on transport failure. */
  redisGet: (key: string) => Promise<unknown | null>;
  /** Writes a raw `mcp-grant:*` key with TTL. Returns false on failure. */
  redisSetEx: (key: string, value: unknown, ttlSeconds: number) => Promise<boolean>;
  /**
   * F2: atomic SET NX EX of `mcp-grant:<n>`. Returns true if the key was
   * claimed (no prior record), false if a prior record exists OR on
   * transport failure. Caller decides whether to GET-and-compare or 503.
   */
  redisSetNxEx: (key: string, value: unknown, ttlSeconds: number) => Promise<boolean>;
  /**
   * Returns Pro entitlement info or null. Includes the billing-verification
   * fields, which the gate classifies (#5622) — a stub omitting them would
   * type-check while only ever exercising the terminal branch.
   */
  getEntitlements: (userId: string) => Promise<ProMcpEntitlement | null>;
  /** Same allowlist DCR uses. */
  isAllowedRedirectUri: (uri: string) => boolean;
  /** Signs the wire-format grant token. Throws GrantConfigError if env unset. */
  signGrant: (payload: { userId: string; nonce: string; exp: number; approvedWriteScope?: boolean; emaAccountId?: string }) => Promise<string>;
  /** Enterprise Managed Auth setup: the account this user administers; defaults to Convex. */
  getEmaSetupContext?: typeof getEmaSetupContext;
  /** Injectable for deterministic tests. */
  now: () => number;
  /** Fetch for CIMD client metadata documents; defaults to the global fetch. */
  fetchClientMetadata?: typeof fetch;
  /**
   * Best-effort write of the 30-day MCP offer-eligibility marker once a free,
   * non-ChatGPT user approves a connection, so `/mcp-upgrade` in another
   * browser or after the 10-minute nonce TTL still finds them eligible.
   */
  markMcpEligibleUser?: (userId: string) => Promise<void>;
}

export async function mintGrantHandler(req: Request, deps: MintDeps): Promise<Response> {
  if (req.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'METHOD_NOT_ALLOWED' }), {
      status: 405, headers: { ...NO_STORE_JSON, Allow: 'POST' },
    });
  }

  const session = await deps.resolveSession(req);
  if (session instanceof Response) return grantSessionVerificationUnavailableResponse();
  // No `sid` means this is not a session token: nothing to keep live.
  if (!session?.sessionId) {
    return jsonError('UNAUTHENTICATED', 'A valid Clerk session is required.', 401);
  }
  const userId = session.userId;

  // The limiter keys on the network-free identity and runs before the Clerk
  // call, so a limited caller cannot spend the instance-wide Clerk quota.
  const limited = await deps.rateLimit(req, userId);
  if (limited) return limited;

  const liveness = await deps.verifySession(session.sessionId, userId);
  if (liveness === 'unavailable') return grantSessionVerificationUnavailableResponse();
  if (liveness !== 'active') {
    return jsonError('UNAUTHENTICATED', 'A valid Clerk session is required.', 401);
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return jsonError('INVALID_REQUEST', 'Request body must be JSON.', 400);
  }
  const nonce = (body as { nonce?: unknown })?.nonce;
  if (typeof nonce !== 'string' || nonce.length === 0) {
    return jsonError('INVALID_REQUEST', 'Missing or empty `nonce`.', 400);
  }

  // Redis: read nonce + client. Both throws on transport failure are
  // surfaced as 503 — distinct from the 400 "no such key" miss.
  let nonceData: NonceData | null;
  try {
    nonceData = (await deps.redisGet(`oauth:nonce:${nonce}`)) as NonceData | null;
  } catch {
    return jsonError('SERVICE_UNAVAILABLE', 'Authorization storage is temporarily unavailable.', 503);
  }
  if (!nonceData || typeof nonceData.client_id !== 'string' || typeof nonceData.redirect_uri !== 'string') {
    return jsonError('INVALID_NONCE', 'The authorization nonce is missing or expired.', 400);
  }
  // The nonce must be redeemed by the browser that started the flow; otherwise
  // a forwarded /mcp-grant link would mint the victim's grant for the
  // attacker's redirect_uri and state.
  if (!(await requestMatchesOAuthBinding(req, nonceData))) {
    return jsonError('BROWSER_MISMATCH', 'This authorization was started in a different browser. Start over from your MCP client in this browser.', 403);
  }

  const resolved = await resolveOAuthClient(nonceData.client_id, {
    redisGet: deps.redisGet,
    redisSetEx: deps.redisSetEx,
    fetch: deps.fetchClientMetadata,
  });
  if (!resolved.ok) {
    if (resolved.transient) {
      return jsonError('SERVICE_UNAVAILABLE', 'Authorization storage is temporarily unavailable.', 503);
    }
    return jsonError('UNKNOWN_CLIENT', 'The OAuth client is not registered.', 400);
  }
  const clientData = resolved.client as ClientData;

  // Defense-in-depth: re-validate the redirect_uri the nonce committed to.
  // DCR: still on the global allowlist (it could be tightened post-
  // registration — fail closed). CIMD: still in the freshly resolved
  // document and inside the CIMD host policy, which replaces that list.
  if (!clientAllowsRedirectUri(clientData, nonceData.redirect_uri)
    || (!clientData.cimd && !deps.isAllowedRedirectUri(nonceData.redirect_uri))) {
    return jsonError('INVALID_REDIRECT_URI', 'The redirect URI is no longer permitted.', 400);
  }

  const ent = await deps.getEntitlements(userId);
  const now = deps.now();
  // Shared with mcp-grant-context.ts and oauth/authorize-pro.ts
  // (server/_shared/pro-mcp-gate.ts): both tier >= 1 AND mcpAccess === true are
  // required — gating on tier alone lets a tier-1 user without mcpAccess get a
  // token row, then 401 every call — and an entitlement that could not be
  // VERIFIED answers the retryable 503 rather than the terminal
  // INSUFFICIENT_TIER (#5622).
  const gate = checkProMcpAccess(ent, now, {
    backendConfigured: isEntitlementBackendConfigured(),
  });
  // #6716: a CONFIRMED free account continues the handshake.
  //
  // The free allowance is selected only after a user-bound credential resolves,
  // and this is one of the four gates on the only path to that credential
  // (a `wm_` key is not an option — convex/apiKeys.ts requires `apiAccess`,
  // which the free plan does not have). Refusing here made the allowance
  // reachable only by accounts that had ALREADY been Pro, while
  // SERVER_INSTRUCTIONS advertised it to every client on `initialize`.
  //
  // This widens ISSUANCE only. `checkProMcpAccess` classifies confirmed free
  // accounts (including provider-confirmed lapses) as `free_account`; the MCP
  // dispatcher restricts that credential to cache-backed allowance tools, while
  // `server/gateway.ts` and `server/_shared/premium-check.ts` still refuse
  // downstream Pro execution — so the credential grants no paid capability.
  //
  // Every other denial kind still refuses: `insufficient_tier` (an expired or
  // disabled paid row, or a malformed entitlement) and `billing_verification`
  // (a retryable renewal/unverifiable read). A provider-confirmed lapse becomes
  // `free_account`; minting on an unverifiable read would hand out credentials
  // during an entitlement outage.
  if (gate && gate.kind !== 'free_account') return proMcpGateDenialResponse(gate);

  // Enterprise Managed Auth express setup (`ema_issuer:manage`, set only for
  // Claude's client and exact redirect by /oauth/authorize). The grant names
  // the account the approving admin administers; authorize-pro and the setup
  // endpoint re-check that role. The explicit flag keeps a consent card that
  // does not describe setup (a stale bundle) from approving it.
  let emaAccountId: string | undefined;
  if (nonceData.requested_scope === EMA_SETUP_SCOPE) {
    if (nonceData.client_id !== CLAUDE_MCP_CLIENT_ID || nonceData.redirect_uri !== CLAUDE_MCP_REDIRECT_URI) {
      return jsonError('INVALID_REQUEST', 'This client may not request Enterprise Managed Auth setup.', 400);
    }
    if ((body as { approve_ema_setup?: unknown })?.approve_ema_setup !== true) {
      return jsonError('EMA_SETUP_NOT_APPROVED', 'Enterprise Managed Auth setup was not approved.', 400);
    }
    const ema = await (deps.getEmaSetupContext ?? getEmaSetupContext)(userId);
    if (ema.kind === 'transient') {
      return jsonError('SERVICE_UNAVAILABLE', 'Account lookup is temporarily unavailable.', 503);
    }
    if (ema.kind === 'not_admin') {
      return jsonError('NOT_WORKSPACE_ADMIN', 'Only an admin of an active World Monitor Enterprise account can turn on Enterprise Managed Auth.', 403);
    }
    emaAccountId = ema.accountId;
  }

  // Mint the signed grant first (cheaper to fail before the Redis write).
  const requestsWriteScope = typeof nonceData.requested_scope === 'string'
    && nonceData.requested_scope.trim().split(/\s+/).includes('mcp:write');
  const approvedWriteScope = requestsWriteScope
    && (body as { approve_write_scope?: unknown })?.approve_write_scope === true;
  const exp = now + GRANT_TTL_MS;
  let grantToken: string;
  try {
    grantToken = await deps.signGrant({
      userId,
      nonce,
      exp,
      ...(approvedWriteScope ? { approvedWriteScope: true } : {}),
      ...(emaAccountId ? { emaAccountId } : {}),
    });
  } catch (err) {
    if (err instanceof GrantConfigError) {
      console.warn('[mcp-grant-mint] missing MCP_PRO_GRANT_HMAC_SECRET');
      return jsonError('CONFIGURATION_ERROR', 'Pro MCP authorization is misconfigured.', 500);
    }
    throw err;
  }

  // F2: claim the nonce atomically via SET NX. The FIRST mint that
  // reaches Redis writes `{userId, exp}` and wins. Subsequent mints
  // either:
  //   - same userId (multi-tab / retry on the same Clerk session) →
  //     idempotently re-issue the redirect with a fresh grant token
  //     pointing at the existing claim. The old grant exp is preserved
  //     so the existing record stays valid; we re-sign with a NEW exp
  //     (also +5min from now) — but the redis record already holds the
  //     claim's exp, so `/oauth/authorize-pro` strictly compares them
  //     (line 293) and would 401 a "different exp" mint. To keep the
  //     idempotent path working, we re-sign with the EXISTING claim's
  //     exp from Redis, not a fresh one.
  //   - different userId (attacker tries to mint for victim's nonce) →
  //     403 NONCE_CLAIMED_BY_OTHER_USER.
  //
  // The SET NX path makes this race-safe: two concurrent mints from
  // different users for the same nonce can't both win. The loser's GET
  // sees the winner's record and either succeeds (same userId) or 403s.
  const grantKey = `mcp-grant:${nonce}`;
  const claim = {
    userId,
    exp,
    ...(approvedWriteScope ? { approvedWriteScope: true } : {}),
    ...(emaAccountId ? { emaAccountId } : {}),
  };
  const claimed = await deps.redisSetNxEx(grantKey, claim, GRANT_TTL_SECONDS);
  if (!claimed) {
    // Either NX collision or transport failure. Disambiguate via GET.
    let existing: { userId?: unknown; exp?: unknown; approvedWriteScope?: unknown; emaAccountId?: unknown } | null;
    try {
      existing = (await deps.redisGet(grantKey)) as { userId?: unknown; exp?: unknown; approvedWriteScope?: unknown; emaAccountId?: unknown } | null;
    } catch {
      return jsonError('SERVICE_UNAVAILABLE', 'Could not persist the authorization grant.', 503);
    }
    if (!existing || typeof existing.userId !== 'string' || typeof existing.exp !== 'number') {
      // No prior record + SET NX failed → genuine transport failure.
      return jsonError('SERVICE_UNAVAILABLE', 'Could not persist the authorization grant.', 503);
    }
    if (existing.userId !== userId) {
      // F2 anti-hijack: the nonce has been claimed by a DIFFERENT Clerk
      // user. Refuse — the legitimate user must start a fresh OAuth
      // flow (which mints a fresh oauth:nonce + mcp-grant pair).
      return jsonError(
        'NONCE_CLAIMED_BY_OTHER_USER',
        'This authorization request has already been claimed by another account.',
        403,
      );
    }
    // Same userId — idempotent multi-tab retry. Re-sign the grant with
    // the EXISTING claim's exp and approvedWriteScope so `/oauth/authorize-pro`'s
    // strict tuple equality succeeds against the Redis record.
    try {
      grantToken = await deps.signGrant({
        userId,
        nonce,
        exp: existing.exp as number,
        ...(existing.approvedWriteScope === true ? { approvedWriteScope: true } : {}),
        ...(typeof existing.emaAccountId === 'string' ? { emaAccountId: existing.emaAccountId } : {}),
      });
    } catch (err) {
      if (err instanceof GrantConfigError) {
        console.warn('[mcp-grant-mint] missing MCP_PRO_GRANT_HMAC_SECRET on idempotent re-sign');
        return jsonError('CONFIGURATION_ERROR', 'Pro MCP authorization is misconfigured.', 500);
      }
      throw err;
    }
  }

  // The user approved a connection: only now is the free MCP offer earned.
  // The consent card's GET must not write it, or a viewer who declines would
  // keep 30 days of eligibility without ever connecting a client.
  if (
    deps.markMcpEligibleUser
    && gate?.kind === 'free_account'
    && !gate.paymentFailed
    && !emaAccountId
    && getMcpProOfferPlan()
    && !isChatGptOAuthGrant({
      redirectHost: redirectHostOf(nonceData.redirect_uri),
      clientName: clientData.client_name ?? null,
      clientId: nonceData.client_id,
    })
  ) {
    await deps.markMcpEligibleUser(userId).catch(() => undefined);
  }

  const redirect = `${AUTHORIZE_PRO_URL}?nonce=${encodeURIComponent(nonce)}&grant=${encodeURIComponent(grantToken)}`;
  return new Response(JSON.stringify({ redirect }), { status: 200, headers: NO_STORE_JSON });
}

function redirectHostOf(uri: string): string | null {
  try {
    return new URL(uri).hostname;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Production handler — wires up the real deps.
// ---------------------------------------------------------------------------

/**
 * The limiter guards the outbound Clerk session check, so it fails closed: an
 * unavailable limiter must not let one caller spend the shared Clerk quota.
 */
export function mintRateLimitPolicy(userId: string) {
  return {
    scope: 'mcp-grant-mint',
    identifier: `user:${userId}`,
    limit: 20,
    window: '10 m',
    failClosed: true,
  } as const;
}

export default async function handler(req: Request): Promise<Response> {
  return mintGrantHandler(req, {
    resolveSession: resolveVerifiedClerkSession,
    rateLimit: (request, userId) => checkRateLimit(request, NO_STORE_JSON, mintRateLimitPolicy(userId)),
    verifySession: verifyClerkSessionActive,
    redisGet: rawRedisGet,
    redisSetEx: rawRedisSetEx,
    redisSetNxEx: rawRedisSetNxEx,
    getEntitlements: (userId) => getEntitlements(userId),
    isAllowedRedirectUri,
    signGrant: (payload) => signGrant(payload),
    markMcpEligibleUser: markMcpEligibleUserInRedis,
    now: () => Date.now(),
  });
}

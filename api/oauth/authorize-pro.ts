/**
 * GET /oauth/authorize-pro
 *
 * U5 of plan 2026-05-10-001 — receives the bounce-back from the apex
 * `/mcp-grant` flow (U3) and finishes the OAuth authorization on the
 * api subdomain. This endpoint:
 *
 *   1. HMAC-verifies the signed grant FIRST (via `verifyGrant` from
 *      `api/_mcp-grant-hmac.ts`). On any failure (malformed / bad-sig /
 *      expired / invalid-payload) → vague HTML error. Never reveal which
 *      piece failed (avoids enumeration).
 *   2. Asserts the grant payload's `nonce` matches the URL `?nonce=` query
 *      parameter (defense vs grant-payload-swap forgery class).
 *      Then reads `oauth:nonce:<n>` without consuming it: a CIMD client is
 *      resolved here, so a vendor blip answers 503 before step 3 or 4 spends
 *      the link. Step 4's GETDEL stays the authoritative, one-shot read.
 *   3. Atomically `GETDEL mcp-grant:<n>` → recovers `{userId, exp}` written
 *      by U3. Strict equality check against grant payload's `userId` AND
 *      `exp` (defense vs grant-without-redis-record forgery + token cloning
 *      across users).
 *   4. Atomically `GETDEL oauth:nonce:<n>` → recovers
 *      `{client_id, redirect_uri, code_challenge, state}` written by
 *      `api/oauth/authorize.js`. One-shot — replay fails on the second hit.
 *   5. Resolves the client (non-consuming read of `oauth:client:<client_id>`,
 *      or the CIMD document for a URL client_id, #9244) for client_name +
 *      redirect_uri re-check (defense-in-depth; DCR validated this at
 *      register time but allowlist could be tightened since).
 *   6. Re-fetches `getEntitlements(userId)` from Convex — the grant could
 *      be up to 5 minutes old; tier may have lapsed since mint. A denial here
 *      is split three ways (#5622): an unverifiable entitlement or in-flight
 *      renewal check renders a retryable 503 page (`Retry-After` +
 *      `X-Billing-Verification`), provider-confirmed ended coverage continues
 *      as a restricted free account, and only a genuinely insufficient non-free
 *      row gets the "Pro Subscription Required" upsell.
 *   7. Calls `issueProMcpTokenForUser` to insert a Convex `mcpProTokens`
 *      row. NO `wm_` key, NO `WORLDMONITOR_VALID_KEYS` write — Pro identity
 *      lives only in Convex, the OAuth code carries the row id.
 *   8. Writes `oauth:code:<code>` = `{kind:'pro', userId, mcpTokenId,
 *      client_id, redirect_uri, code_challenge, scope:'mcp_pro'}` with
 *      10-min TTL (matches the legacy authorize.js code TTL).
 *   9. On `oauth:code` SETEX failure: best-effort `revokeProMcpToken`
 *      rollback (does NOT throw per U2's contract) so we don't leave
 *      orphaned `mcpProTokens` rows.
 *  10. 302 → `redirect_uri?code=<code>` (+ optional `state`). Cache-Control:
 *      no-store on every response (memory `warmping-origin-trust-cdn-401-poisoning`:
 *      CF can poison-cache 4xx; we never want intermediate caches holding
 *      either the redirect or an error page).
 *
 * Security invariants:
 *   - HMAC verify happens BEFORE any Redis call. Forged grants never burn
 *     the one-shot Redis nonces.
 *   - Both `mcp-grant:<n>` and `oauth:nonce:<n>` are GETDEL'd (one-shot).
 *     Replay of either fails the second time.
 *   - `oauth:code` value uses `kind:'pro'` discriminator — U6's bearer
 *     resolver branches on this. The shape is load-bearing for U6.
 *
 * Discriminated `oauth:code:<code>` shape (LOAD-BEARING — see U6):
 *
 *   {
 *     kind: 'pro',
 *     userId: string,
 *     mcpTokenId: string,
 *     client_id: string,
 *     redirect_uri: string,
 *     code_challenge: string,
 *     scope: 'mcp_pro',
 *   }
 *
 * Errors return HTML (browser-facing flow). All errors set Cache-Control:
 * no-store. The error copy is intentionally vague to avoid leaking which
 * security check tripped.
 */

export const config = { runtime: 'edge' };

import { verifyGrant, GrantConfigError } from '../_mcp-grant-hmac';
import {
  getEntitlements,
  isEntitlementBackendConfigured,
  type BillingVerificationDenial,
} from '../../server/_shared/entitlement-check';
import { checkProMcpAccess, type ProMcpEntitlement } from '../../server/_shared/pro-mcp-gate';
import {
  issueProMcpTokenForUser,
  revokeProMcpToken,
  ProMcpIssueFailed,
} from '../../server/_shared/pro-mcp-token';
// @ts-expect-error — JS module, no declaration file
import { captureSilentError } from '../_sentry-edge.js';
import { isChatGptRedirectHost, mcpGrantName } from '../../shared/agent-client-source';
// @ts-expect-error — JS module, no declaration file
import { checkRateLimit } from '../_rate-limit.js';
// @ts-expect-error — JS module, no declaration file
import { CHATGPT_OAUTH_CLIENT_ID, clientAllowsRedirectUri, describeClientFailure, isClientMetadataDocumentId, resolveOAuthClient } from './_client-metadata.js';
// @ts-expect-error — JS module, no declaration file
import { isAllowedRedirectUri, redirectDisplayHost } from './_redirect-uri.js';
import { getEmaSetupContext } from '../../server/_shared/ema-convex';
import { CLAUDE_MCP_CLIENT_ID, CLAUDE_MCP_REDIRECT_URI, EMA_SETUP_SCOPE } from '../../shared/ema-issuer.js';

/** OAuth authorization-code TTL — matches `api/oauth/authorize.js:10`. */
const CODE_TTL_SECONDS = 600;

const PAGE_HEADERS: Record<string, string> = {
  'Content-Type': 'text/html; charset=utf-8',
  'X-Frame-Options': 'DENY',
  'Cache-Control': 'no-store',
  Pragma: 'no-cache',
};

const GLOBE_SVG =
  '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="M2 12h20M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/></svg>';

function escapeHtml(str: string): string {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#x27;');
}

/**
 * HTML error response — mirrors the visual style of
 * `api/oauth/authorize.js::htmlError` (line 89). Kept identical so the
 * user experience is consistent between the legacy API-key path and the
 * Pro Clerk path. Status defaults to 400; pass 500/503 for server-side
 * issues so monitoring distinguishes them, but copy is vague to the user.
 */
function htmlError(
  title: string,
  detail: string,
  status: number = 400,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(
    `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Error &#x2014; WorldMonitor MCP</title>
<style>*{box-sizing:border-box;margin:0;padding:0}body{font-family:ui-monospace,'SF Mono','Cascadia Code',monospace;background:#0a0a0a;color:#e8e8e8;min-height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;padding:1.5rem}.wm-logo{display:flex;align-items:center;gap:.5rem;margin-bottom:2rem;text-decoration:none}.wm-logo svg{color:#2d8a6e}.wm-logo-text{font-size:.75rem;color:#555;letter-spacing:.1em;text-transform:uppercase}.card{width:100%;max-width:420px;background:#111;border:1px solid #1e1e1e;padding:2rem}h1{font-size:.95rem;font-weight:600;color:#ef4444;margin-bottom:.75rem;letter-spacing:.02em}p{font-size:.85rem;color:#666;line-height:1.6}.back{display:inline-block;margin-top:1.5rem;font-size:.75rem;color:#444;text-decoration:none;letter-spacing:.03em}.back:hover{color:#888}.footer{margin-top:1.5rem;font-size:.7rem;color:#2a2a2a;text-align:center}.footer a{color:#333;text-decoration:none}.footer a:hover{color:#555}</style></head>
<body><a href="https://www.worldmonitor.app" class="wm-logo" target="_blank" rel="noopener">${GLOBE_SVG}<span class="wm-logo-text">WorldMonitor MCP</span></a>
<div class="card"><h1>${escapeHtml(title)}</h1><p>${escapeHtml(detail)}</p><a href="#" id="back" class="back">&#8592; go back</a></div>
<script>document.getElementById('back').addEventListener('click',function(e){e.preventDefault();history.back();});</script>
<p class="footer"><a href="https://www.worldmonitor.app" target="_blank" rel="noopener">worldmonitor.app</a></p>
</body></html>`,
    { status, headers: { ...PAGE_HEADERS, ...extraHeaders } },
  );
}

function proRequiredPage(): Response {
  return htmlError(
    'Pro Subscription Required',
    'A WorldMonitor Pro subscription is required for this connection. Please subscribe and try again.',
    403,
  );
}

/**
 * The Pro gate's HTML rendering of the shared billing-verification contract
 * (#5622). Six JSON endpoints adopted that contract in #5600; this page was
 * deliberately left out because it needed a copy decision, and until now it
 * flattened an *unverifiable* entitlement into the same terminal "Pro
 * Subscription Required" page a confirmed free user sees.
 *
 * Two things make the copy here different from the JSON surfaces:
 *
 *  1. **Retrying THIS URL cannot work.** By the time the gate runs, both
 *     one-shot Redis keys (`mcp-grant:<n>`, `oauth:nonce:<n>`) have been
 *     GETDEL'd in steps 3-4, so a reload fails as an expired session. The copy
 *     therefore sends the user back to their MCP client to start the connection
 *     again — it never says "reload this page". The machine-readable retry
 *     signal still goes out as `Retry-After` + `X-Billing-Verification` for
 *     monitoring and for any non-browser client following the redirect.
 *  2. **No locale fan-out.** This page is hardcoded `lang="en"` with literal
 *     English copy (matching `api/oauth/authorize.js::htmlError`), so it is not
 *     part of the ~25-locale surface — new copy here costs no translation work.
 */
function billingVerificationPage(
  denial: BillingVerificationDenial,
): Response {
  const headers: Record<string, string> = { 'X-Billing-Verification': denial.code };
  if (!denial.retryable) {
    return htmlError(
      'Subscription Lapsed',
      'Your WorldMonitor Pro subscription is no longer active, so this connection '
      + 'cannot be authorized. Renew your subscription at worldmonitor.app, then '
      + 'start the connection again from your MCP client.',
      403,
      headers,
    );
  }
  headers['Retry-After'] = String(denial.retryAfterSeconds);
  return htmlError(
    'Verifying Your Subscription',
    `We could not confirm your WorldMonitor Pro subscription just now — this is `
    + `temporary and does not mean your subscription has a problem. Wait about `
    + `${denial.retryAfterSeconds} seconds, then start the connection again from your `
    + `MCP client. (This authorization session is single-use, so it has to be `
    + `restarted rather than reloaded.)`,
    503,
    headers,
  );
}

// ---------------------------------------------------------------------------
// Redis helpers — match the on-the-wire format used by api/oauth/authorize.js
// (raw `oauth:*` and `mcp-grant:*` keys, no env prefix).
// ---------------------------------------------------------------------------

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

async function rawRedisSetEx(key: string, value: unknown, ttlSeconds: number): Promise<boolean> {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return false;
  try {
    const resp = await fetch(`${url}/pipeline`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'User-Agent': 'worldmonitor-edge/1.0' },
      body: JSON.stringify([['SET', key, JSON.stringify(value), 'EX', ttlSeconds]]),
      signal: AbortSignal.timeout(3_000),
    });
    if (!resp.ok) return false;
    const results = (await resp.json().catch(() => null)) as Array<{ result?: string }> | null;
    return Array.isArray(results) && results[0]?.result === 'OK';
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Inner handler — exported for unit tests with injected deps.
// ---------------------------------------------------------------------------

export interface NonceData {
  client_id: string;
  redirect_uri: string;
  code_challenge: string;
  state?: string;
  /** RFC 9207 issuer captured by GET /oauth/authorize; absent on older nonces. */
  iss?: string;
  /** Requested scope captured by GET /oauth/authorize (e.g. 'mcp' or 'mcp mcp:write'). */
  requested_scope?: string;
  created_at?: number;
}

export interface ClientData {
  client_name?: string;
  redirect_uris?: unknown;
  /** True for a client resolved from a CIMD document. */
  cimd?: boolean;
}

export interface GrantRedisData {
  userId: string;
  exp: number;
  approvedWriteScope?: boolean;
  /** Enterprise Managed Auth express setup: the account the admin approved for. */
  emaAccountId?: string;
}

export interface AuthorizeProDeps {
  /** Atomic GETDEL on a raw `mcp-grant:*` or `oauth:nonce:*` key. */
  redisGetDel: (key: string) => Promise<unknown | null>;
  /** Non-consuming read of `oauth:nonce:<n>`, the `oauth:client:<id>` row, and the CIMD cache. */
  redisGet: (key: string) => Promise<unknown | null>;
  /** SETEX of `oauth:code:<code>`. Returns false on failure (caller rolls back). */
  redisSetEx: (key: string, value: unknown, ttlSeconds: number) => Promise<boolean>;
  /** Verifies the wire-format HMAC grant. */
  verifyGrant: typeof verifyGrant;
  /** Charges the grant owner's budget; a Response means refused. Runs before any Redis read. */
  rateLimit: (req: Request, userId: string) => Promise<Response | null>;
  /**
   * Returns Pro entitlement info or null.
   *
   * The billing-verification fields are part of the contract, not incidental:
   * the gate below classifies them to decide retryable-vs-terminal (#5622), so
   * a stub that omits them would type-check while silently exercising only the
   * terminal branch.
   */
  getEntitlements: (userId: string) => Promise<ProMcpEntitlement | null>;
  /** Issues the Convex mcpProTokens row. Throws ProMcpIssueFailed on failure. */
  issueProMcpTokenForUser: typeof issueProMcpTokenForUser;
  /** Best-effort revoke for the rollback path. Must NOT throw (matches U2 contract). */
  revokeProMcpToken: typeof revokeProMcpToken;
  /** Random code generator — injectable for deterministic tests. */
  randomCode: () => string;
  /** Wall clock — injectable for deterministic tests. */
  now: () => number;
  /** Fetch for CIMD client metadata documents; defaults to the global fetch. */
  fetchClientMetadata?: typeof fetch;
  /** Enterprise Managed Auth setup: the account this user administers; defaults to Convex. */
  getEmaSetupContext?: typeof getEmaSetupContext;
}

export async function authorizeProHandler(req: Request, deps: AuthorizeProDeps): Promise<Response> {
  if (req.method !== 'GET') {
    return new Response(null, {
      status: 405,
      headers: { Allow: 'GET', 'Cache-Control': 'no-store' },
    });
  }

  const url = new URL(req.url);
  const nonce = url.searchParams.get('nonce') ?? '';
  const grantToken = url.searchParams.get('grant') ?? '';

  if (!nonce || !grantToken) {
    // Edge: missing params → HTML error WITHOUT touching Redis.
    return htmlError(
      'Invalid Authorization Request',
      'The authorization link is missing required parameters. Please start over from your dashboard.',
    );
  }

  // ----- 1. HMAC-verify FIRST (cheap; saves Redis round-trips on forged tokens) -----
  let verifyResult: Awaited<ReturnType<typeof verifyGrant>>;
  try {
    verifyResult = await deps.verifyGrant(grantToken, undefined, deps.now());
  } catch (err) {
    if (err instanceof GrantConfigError) {
      console.warn('[authorize-pro] missing MCP_PRO_GRANT_HMAC_SECRET');
      return htmlError(
        'Service Unavailable',
        'Pro MCP authorization is temporarily unavailable. Please try again shortly.',
        500,
      );
    }
    throw err;
  }
  if (!verifyResult.ok) {
    // Vague copy — do NOT distinguish malformed / bad-sig / expired / invalid-payload.
    return htmlError(
      'Authorization Expired',
      'This authorization link is no longer valid. Please start over from your dashboard.',
    );
  }
  const grantPayload = verifyResult.payload;

  // ----- 2. Grant payload's nonce MUST match the URL nonce -----
  // Defense vs grant-payload-swap: an attacker who captures a grant for one
  // nonce can't paste it onto a different nonce's URL.
  if (grantPayload.nonce !== nonce) {
    return htmlError(
      'Authorization Mismatch',
      'This authorization link is no longer valid. Please start over from your dashboard.',
    );
  }

  // ----- 2b. Resolve a CIMD client before consuming anything -----
  // Resolving fetches the vendor's document, which can fail for a moment.
  // Doing it after the GETDELs below would burn this one-shot link on a
  // retryable error. A DCR lookup has no such dependency and stays in step 5.
  const limited = await deps.rateLimit(req, grantPayload.userId);
  if (limited) {
    const forwarded: Record<string, string> = {};
    for (const name of ['Retry-After', 'X-RateLimit-Mode']) {
      const value = limited.headers.get(name);
      if (value) forwarded[name] = value;
    }
    return limited.status === 429
      ? htmlError('Too Many Requests', 'Too many authorization attempts. Please wait a few minutes and start over from your dashboard.', 429, forwarded)
      : htmlError('Service Unavailable', 'Authorization service is temporarily unavailable. Please try again shortly.', limited.status, forwarded);
  }

  let preResolved: { clientId: string; result: Awaited<ReturnType<typeof resolveOAuthClient>> } | null = null;
  let peeked: NonceData | null = null;
  try {
    peeked = (await deps.redisGet(`oauth:nonce:${nonce}`)) as NonceData | null;
  } catch {
    // Without the client_id there is no telling whether step 5 would fetch,
    // so stop before anything is consumed.
    return htmlError(
      'Service Unavailable',
      'Authorization service is temporarily unavailable. Please try again shortly.',
      503,
    );
  }
  if (peeked && typeof peeked.client_id === 'string' && isClientMetadataDocumentId(peeked.client_id)) {
    const early = await resolveOAuthClient(peeked.client_id, {
      redisGet: deps.redisGet,
      redisSetEx: deps.redisSetEx,
      fetch: deps.fetchClientMetadata,
    });
    if (!early.ok && early.transient) {
      return htmlError('Service Unavailable', describeClientFailure(early), 503);
    }
    // A permanent failure is reported in step 5, after the link is spent.
    preResolved = { clientId: peeked.client_id, result: early };
  }

  // ----- 3. Atomic GETDEL mcp-grant:<n> -----
  let grantRedis: GrantRedisData | null;
  try {
    grantRedis = (await deps.redisGetDel(`mcp-grant:${nonce}`)) as GrantRedisData | null;
  } catch {
    return htmlError(
      'Service Unavailable',
      'Authorization service is temporarily unavailable. Please try again shortly.',
      503,
    );
  }
  if (!grantRedis || typeof grantRedis.userId !== 'string' || typeof grantRedis.exp !== 'number') {
    // Replay (already consumed) or never minted → vague.
    return htmlError(
      'Authorization Expired',
      'This authorization link is no longer valid. Please start over from your dashboard.',
    );
  }
  // Strict tuple equality with the signed payload. Even a valid HMAC can't
  // forge a record that doesn't exist in Redis under the matching userId+exp+write-approval.
  if (
    grantRedis.userId !== grantPayload.userId ||
    grantRedis.exp !== grantPayload.exp ||
    Boolean(grantRedis.approvedWriteScope) !== Boolean(grantPayload.approvedWriteScope) ||
    (grantRedis.emaAccountId ?? null) !== (grantPayload.emaAccountId ?? null)
  ) {
    return htmlError(
      'Authorization Mismatch',
      'This authorization link is no longer valid. Please start over from your dashboard.',
    );
  }
  const userId = grantPayload.userId;

  // ----- 4. Atomic GETDEL oauth:nonce:<n> -----
  let nonceData: NonceData | null;
  try {
    nonceData = (await deps.redisGetDel(`oauth:nonce:${nonce}`)) as NonceData | null;
  } catch {
    return htmlError(
      'Service Unavailable',
      'Authorization service is temporarily unavailable. Please try again shortly.',
      503,
    );
  }
  if (
    !nonceData ||
    typeof nonceData.client_id !== 'string' ||
    typeof nonceData.redirect_uri !== 'string' ||
    typeof nonceData.code_challenge !== 'string'
  ) {
    return htmlError(
      'Session Expired',
      'Your authorization session has expired. Please start over from your dashboard.',
    );
  }
  const { client_id, redirect_uri, code_challenge } = nonceData;
  const state = typeof nonceData.state === 'string' ? nonceData.state : '';

  // ----- 5. Resolve the client (DCR row or CIMD document; no consume) -----
  // Reuse step 2b's result only for the client_id it resolved.
  const resolved = preResolved && preResolved.clientId === client_id
    ? preResolved.result
    : await resolveOAuthClient(client_id, {
      redisGet: deps.redisGet,
      redisSetEx: deps.redisSetEx,
      fetch: deps.fetchClientMetadata,
    });
  if (!resolved.ok) {
    if (resolved.transient) {
      return htmlError('Service Unavailable', describeClientFailure(resolved), 503);
    }
    return htmlError(
      'Unknown Client',
      resolved.reason === 'unknown_client'
        ? 'The OAuth client registration has expired. Please re-register the client.'
        : describeClientFailure(resolved),
    );
  }
  const clientData = resolved.client as ClientData;

  // ----- 6. Defense-in-depth: redirect_uri re-check -----
  // A DCR registration keeps the URIs it was created with, so re-check the
  // current allowlist (as mcp-grant-mint.ts does) to honour a removal.
  if (!clientAllowsRedirectUri(clientData, redirect_uri)
    || (!clientData.cimd && !isAllowedRedirectUri(redirect_uri))) {
    return htmlError(
      'Redirect URI Mismatch',
      'The redirect_uri does not match any registered redirect URI for this client.',
    );
  }

  // ----- 6b. Enterprise Managed Auth express setup -----
  // No MCP grant row: the code becomes a single-use setup token at
  // /oauth/token (kind 'ema_setup'), which only /oauth/ema/trusted-issuer reads.
  if (nonceData.requested_scope === EMA_SETUP_SCOPE || grantPayload.emaAccountId !== undefined) {
    return completeEmaSetup(deps, userId, grantPayload.emaAccountId, nonceData, state);
  }

  // ----- 7. Re-fetch entitlement (grant could be up to 5min old; tier may have lapsed) -----
  // The decision is shared with api/internal/mcp-grant-{mint,context}.ts
  // (server/_shared/pro-mcp-gate.ts) so the three gates in this flow cannot
  // drift: both tier >= 1 AND mcpAccess === true are required — mirroring the
  // downstream MCP-edge gate, because gating on tier alone lets a tier-1 user
  // lacking mcpAccess complete OAuth and get a token row, then have every
  // tools/call fail at the gateway — and an entitlement that could not be
  // VERIFIED renders the retryable page rather than the terminal upsell (#5622).
  const ent = await deps.getEntitlements(userId);
  const gate = checkProMcpAccess(ent, deps.now(), {
    backendConfigured: isEntitlementBackendConfigured(),
  });
  // #6716: a CONFIRMED free account completes authorization. This is the last
  // of the three edge gates and it must agree with grant-context, grant-mint,
  // and Convex issuance — a free account that cleared consent and minted a
  // grant only to fail on the final redirect is worse than one refused up
  // front. Their token meters against the free allowance on every gated call
  // and is restricted to cache-backed tools.
  if (gate && gate.kind !== 'free_account') {
    if (gate.kind === 'billing_verification') {
      return billingVerificationPage(gate.denial);
    }
    return proRequiredPage();
  }

  // ----- 8. Issue the Convex mcpProTokens row -----
  const redirectHost = redirectDisplayHost(redirect_uri);
  const isChatGpt = isChatGptRedirectHost(redirectHost) || client_id === CHATGPT_OAUTH_CLIENT_ID;
  let issueResult: { tokenId: string };
  try {
    issueResult = await deps.issueProMcpTokenForUser(
      userId,
      client_id,
      mcpGrantName(clientData.client_name),
      { redirectHost, isChatGpt },
    );
  } catch (err) {
    if (err instanceof ProMcpIssueFailed) {
      if (err.kind === 'pro-required') {
        return proRequiredPage();
      }
      if (err.kind === 'invalid-user-id') {
        return htmlError(
          'Authorization Failed',
          'Could not complete authorization. Please sign out, sign in again, and try again.',
          400,
        );
      }
      if (err.kind === 'config') {
        console.warn('[authorize-pro] Convex config missing for issue helper');
        return htmlError(
          'Service Unavailable',
          'Pro MCP authorization is temporarily unavailable. Please try again shortly.',
          500,
        );
      }
      // network / unknown
      return htmlError(
        'Service Unavailable',
        'Pro MCP authorization is temporarily unavailable. Please try again shortly.',
        503,
      );
    }
    throw err;
  }

  // ----- 9. Mint OAuth code + write oauth:code:<code> -----
  const code = deps.randomCode();
  const requestsWriteScope = typeof nonceData.requested_scope === 'string'
    && nonceData.requested_scope.trim().split(/\s+/).includes('mcp:write');
  const writeScopeApproved = requestsWriteScope
    && grantPayload.approvedWriteScope === true
    && grantRedis.approvedWriteScope === true;
  const codeData = {
    kind: 'pro' as const,
    userId,
    mcpTokenId: issueResult.tokenId,
    client_id,
    redirect_uri,
    code_challenge,
    scope: writeScopeApproved ? 'mcp_pro mcp:write' : 'mcp_pro',
  };

  let codeStored = false;
  try {
    codeStored = await deps.redisSetEx(`oauth:code:${code}`, codeData, CODE_TTL_SECONDS);
  } catch {
    codeStored = false;
  }

  if (!codeStored) {
    // ----- 10. Best-effort rollback of the just-issued mcpProTokens row -----
    // U2's revokeProMcpToken does NOT throw — returns {ok, reason}. We log
    // outcome but do NOT mask the original storage failure: even if revoke
    // fails, the user sees "Server Error" + the orphaned row will get cleaned
    // up by the per-user 5-row cap rotation in U1 over time.
    try {
      const rollback = await deps.revokeProMcpToken(userId, issueResult.tokenId);
      if (!rollback.ok) {
        console.warn(
          `[authorize-pro] orphaned mcpProTokens row ${issueResult.tokenId} for user ${userId}: revoke failed (${rollback.reason})`,
        );
      }
    } catch (err) {
      // Defensive: U2's contract says no-throw, but if a future change breaks
      // that we still complete the error response.
      console.warn(
        `[authorize-pro] revoke rollback unexpectedly threw for token ${issueResult.tokenId}:`,
        err instanceof Error ? err.message : String(err),
      );
      captureSilentError(err, {
        tags: { route: 'api/oauth/authorize-pro', step: 'rollback-revoke' },
        fingerprint: ['api/oauth/authorize-pro', 'rollback-revoke', err instanceof Error ? err.name : 'Error'],
      });
    }
    return htmlError(
      'Server Error',
      'Failed to store authorization code. Please try again.',
      500,
    );
  }

  // ----- 11. 302 redirect -----
  return codeRedirect(redirect_uri, code, state, nonceData.iss);
}

function codeRedirect(redirectUri: string, code: string, state: string, iss: string | undefined): Response {
  const redirectUrl = new URL(redirectUri);
  redirectUrl.searchParams.set('code', code);
  if (state) redirectUrl.searchParams.set('state', state);
  // The issuer the client discovered, not this host (always api.*).
  if (typeof iss === 'string' && iss) {
    redirectUrl.searchParams.set('iss', iss);
  }

  return new Response(null, {
    status: 302,
    headers: {
      Location: redirectUrl.toString(),
      'Cache-Control': 'no-store',
      Pragma: 'no-cache',
    },
  });
}

/**
 * Express setup's last browser step. The nonce, the signed grant and Claude's
 * exact client and redirect must all say setup, and the approver must still
 * administer the account the grant names.
 */
async function completeEmaSetup(
  deps: AuthorizeProDeps,
  userId: string,
  grantAccountId: string | undefined,
  nonceData: NonceData,
  state: string,
): Promise<Response> {
  if (
    nonceData.requested_scope !== EMA_SETUP_SCOPE
    || !grantAccountId
    || nonceData.client_id !== CLAUDE_MCP_CLIENT_ID
    || nonceData.redirect_uri !== CLAUDE_MCP_REDIRECT_URI
    || typeof nonceData.iss !== 'string'
    || !nonceData.iss
  ) {
    return htmlError(
      'Authorization Mismatch',
      'This authorization link is no longer valid. Start setup again from Claude.',
    );
  }
  const ema = await (deps.getEmaSetupContext ?? getEmaSetupContext)(userId);
  if (ema.kind === 'transient') {
    return htmlError('Service Unavailable', 'Account lookup is temporarily unavailable. Start setup again from Claude.', 503);
  }
  if (ema.kind === 'not_admin' || ema.accountId !== grantAccountId) {
    return htmlError(
      'Admin Required',
      'Only an admin of an active World Monitor Enterprise account can turn on Enterprise Managed Auth.',
      403,
    );
  }

  const code = deps.randomCode();
  const codeData = {
    kind: 'ema_setup' as const,
    userId,
    accountId: ema.accountId,
    client_id: nonceData.client_id,
    redirect_uri: nonceData.redirect_uri,
    code_challenge: nonceData.code_challenge,
    scope: EMA_SETUP_SCOPE,
    iss: nonceData.iss,
  };
  let stored = false;
  try {
    stored = await deps.redisSetEx(`oauth:code:${code}`, codeData, CODE_TTL_SECONDS);
  } catch {
    stored = false;
  }
  if (!stored) {
    return htmlError('Server Error', 'Failed to store authorization code. Please try again.', 500);
  }
  return codeRedirect(nonceData.redirect_uri, code, state, nonceData.iss);
}

// ---------------------------------------------------------------------------
// Production handler — wires up the real deps.
// ---------------------------------------------------------------------------

export default async function handler(req: Request): Promise<Response> {
  return authorizeProHandler(req, {
    redisGetDel: rawRedisGetDel,
    redisGet: rawRedisGet,
    redisSetEx: rawRedisSetEx,
    verifyGrant,
    // Keyed by the grant's user, because api/internal/mcp-grant-mint.ts limits
    // minting per user (20 / 10 min). Fail closed like the mint.
    rateLimit: (request, userId) => checkRateLimit(request, { 'Cache-Control': 'no-store' }, {
      scope: 'oauth-authorize-pro', identifier: `user:${userId}`, limit: 30, window: '10 m', failClosed: true,
    }),
    getEntitlements,
    issueProMcpTokenForUser,
    revokeProMcpToken,
    randomCode: () => crypto.randomUUID(),
    now: () => Date.now(),
  });
}

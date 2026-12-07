/**
 * GET /api/internal/mcp-grant-context?nonce=<n>
 *
 * Read-only companion to `api/internal/mcp-grant-mint.ts` (U3). The apex
 * `/mcp-grant` SPA calls this on mount to render the REAL `client_name`
 * + `redirect_host` extracted from the registered OAuth client metadata,
 * so the user can spot consent-phishing attempts (a malicious client
 * cannot lie about its display name to a Pro user).
 *
 * Validation matches the mint endpoint exactly — a signed-in caller the
 * entitlement gate refuses receives no client metadata, and a missing
 * nonce MUST return the same INVALID_NONCE shape the mint emits. This
 * keeps the SPA's error handling on a single canonical contract. The
 * signed-out `preview=1` read below discloses display fields only to the
 * browser that started the flow.
 *
 * Errors:
 *   - UNAUTHENTICATED              401  no/invalid Clerk JWT
 *   - INVALID_REQUEST              400  missing nonce
 *   - INVALID_NONCE                400  Redis nonce miss / expired
 *   - UNKNOWN_CLIENT               400  Redis client miss
 *   - INSUFFICIENT_TIER            403  user tier < 1, no mcpAccess, expired, or
 *                                       a provider-CONFIRMED lapse (which also
 *                                       sets X-Billing-Verification). Do NOT
 *                                       leak client_name to non-Pro callers.
 *   - NONCE_CLAIMED_BY_OTHER_USER  403  the nonce has been claimed by a
 *                                       different Clerk userId (F2 — the
 *                                       apex page must NOT render context
 *                                       for a hijacked nonce).
 *   - TIER_VERIFICATION_UNAVAILABLE 503 entitlement unverifiable / renewal
 *                                       re-check in flight. Retryable, with
 *                                       Retry-After + X-Billing-Verification
 *                                       (#5622). Leaks nothing either.
 *   - SERVICE_UNAVAILABLE          503  Redis transport failure
 *
 * GET /api/internal/mcp-grant-context?nonce=<n>&preview=1 needs no session. It
 * names the client on the signed-out sign-in screen, the first screen a new
 * user sees after the authorize redirect. It answers only the browser that
 * started the flow (binding cookie), which already saw the client's name when
 * it started it, returns display fields alone (no scopes, no account data),
 * and is rate limited by IP.
 *
 * Cache-Control: no-store on every path.
 */

export const config = { runtime: 'edge' };

import { resolveVerifiedSessionUserId } from '../../server/_shared/auth-session';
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
import { redirectDisplayHost } from '../oauth/_redirect-uri.js';
import { getEmaSetupContext } from '../../server/_shared/ema-convex';
import { EMA_SETUP_SCOPE } from '../../shared/ema-issuer.js';
// @ts-expect-error — JS module, no declaration file
import { requestMatchesOAuthBinding } from '../oauth/_browser-binding.js';
// @ts-expect-error — JS module, no declaration file
import { clientDisplayInfo, resolveOAuthClient } from '../oauth/_client-metadata.js';
import { getMcpProOfferPlan, isChatGptOAuthGrant } from './_mcp-oauth-nonce';
import { mcpFreeUpgradeUrl } from '../../shared/mcp-attribution';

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
  bind_hash?: string;
  requested_scope?: string;
}

interface ClientData {
  client_name?: string;
  redirect_uris?: unknown;
  cimd?: boolean;
}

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

export interface ContextDeps {
  resolveUserId: (req: Request) => Promise<string | Response | null>;
  /**
   * Charges the caller's per-user budget, or the IP budget for a signed-out
   * preview (`userId` null); a Response means refused. Runs before any Redis read.
   */
  rateLimit: (req: Request, userId: string | null) => Promise<Response | null>;
  redisGet: (key: string) => Promise<unknown | null>;
  getEntitlements: (userId: string) => Promise<ProMcpEntitlement | null>;
  now: () => number;
  /** Fetch for CIMD client metadata documents; defaults to the global fetch. */
  fetchClientMetadata?: typeof fetch;
  /** Enterprise Managed Auth setup: the account this user administers; defaults to Convex. */
  getEmaSetupContext?: typeof getEmaSetupContext;
}

export async function grantContextHandler(req: Request, deps: ContextDeps): Promise<Response> {
  if (req.method !== 'GET') {
    return new Response(JSON.stringify({ error: 'METHOD_NOT_ALLOWED' }), {
      status: 405, headers: { ...NO_STORE_JSON, Allow: 'GET' },
    });
  }

  const url = new URL(req.url);
  if (url.searchParams.get('preview') === '1') return previewContext(req, url.searchParams.get('nonce') ?? '', deps);

  const userId = await deps.resolveUserId(req);
  if (userId instanceof Response) return grantSessionVerificationUnavailableResponse();
  if (!userId) {
    return jsonError('UNAUTHENTICATED', 'A valid Clerk session is required.', 401);
  }
  const limited = await deps.rateLimit(req, userId);
  if (limited) return limited;

  const nonce = url.searchParams.get('nonce') ?? '';
  if (!nonce) {
    return jsonError('INVALID_REQUEST', 'Missing `nonce` query parameter.', 400);
  }

  // Pro gate BEFORE leaking any client_name — a tier-0 caller probing the
  // endpoint must not see whether a given nonce/client exists.
  //
  // The decision is shared with mcp-grant-mint.ts and oauth/authorize-pro.ts
  // (server/_shared/pro-mcp-gate.ts) so the gates cannot drift: both tier >= 1
  // AND mcpAccess === true are required — mirroring the downstream MCP-edge gate
  // (api/mcp.ts runProPreChecks), because gating on tier alone lets a tier-1
  // user without mcpAccess complete OAuth, get a tokenId, then have every
  // tools/call fail at the gateway — and an entitlement that could not be
  // VERIFIED answers a retryable 503 instead of the terminal INSUFFICIENT_TIER
  // (#5622). Both paths still reveal nothing about the nonce or client.
  const ent = await deps.getEntitlements(userId);
  const gate = checkProMcpAccess(ent, deps.now(), {
    backendConfigured: isEntitlementBackendConfigured(),
  });
  // #6716: a CONFIRMED free account gets the consent card, mirroring
  // mcp-grant-mint — the mint immediately after now accepts it, and refusing
  // here would strand a free account mid-flow on an error page.
  //
  // The client-metadata disclosure this gate was written to prevent is still
  // bounded: a signed-in caller must pass this gate, and the signed-out
  // `preview=1` read answers only the browser holding the flow's binding
  // cookie, which saw the client name when it started the flow. What
  // changed is that the session no longer has to be a paying one — which the
  // consent card itself requires, since a user cannot meaningfully approve a
  // connection without seeing what they are approving.
  //
  // Every other denial kind still refuses, so an expired paid row, a malformed
  // entitlement, or an unverifiable read discloses nothing.
  if (gate && gate.kind !== 'free_account') return proMcpGateDenialResponse(gate);

  // F2 (U7+U8 review pass): if `mcp-grant:<n>` exists with a userId that
  // doesn't match the Clerk session's userId, the nonce has been claimed
  // by another user. The apex SPA MUST refuse to render context for a
  // hijacked nonce — otherwise the SPA would happily display the
  // attacker-mintable client_name and let the victim "Approve". We
  // surface 403 NONCE_CLAIMED_BY_OTHER_USER so the SPA can show a clear
  // anti-hijack message rather than the normal consent UI. Absence of
  // the record (no claim yet) is acceptable — the victim's page renders
  // the consent UI normally and the FIRST mint (theirs) will claim the
  // nonce.
  let claim: { userId?: unknown } | null;
  try {
    claim = (await deps.redisGet(`mcp-grant:${nonce}`)) as { userId?: unknown } | null;
  } catch {
    return jsonError('SERVICE_UNAVAILABLE', 'Authorization storage is temporarily unavailable.', 503);
  }
  if (claim && typeof claim.userId === 'string' && claim.userId !== userId) {
    return jsonError(
      'NONCE_CLAIMED_BY_OTHER_USER',
      'This authorization request has already been claimed by another account.',
      403,
    );
  }

  const bound = await readBoundClient(req, nonce, deps);
  if (bound instanceof Response) return bound;
  const { nonceData, display: shown } = bound;
  const requestsWriteScope = typeof nonceData.requested_scope === 'string'
    && nonceData.requested_scope.trim().split(/\s+/).includes('mcp:write');

  // Enterprise Managed Auth express setup: the card names the workspace, and
  // only its admin sees an Approve button (mcp-grant-mint enforces the same).
  let emaSetup: { requests_ema_setup: true; workspace_name: string } | null = null;
  if (nonceData.requested_scope === EMA_SETUP_SCOPE) {
    const ema = await (deps.getEmaSetupContext ?? getEmaSetupContext)(userId);
    if (ema.kind === 'transient') {
      return jsonError('SERVICE_UNAVAILABLE', 'Account lookup is temporarily unavailable.', 503);
    }
    if (ema.kind === 'not_admin') {
      return jsonError(
        'NOT_WORKSPACE_ADMIN',
        'Only an admin of an active World Monitor Enterprise account can turn on Enterprise Managed Auth.',
        403,
      );
    }
    emaSetup = { requests_ema_setup: true, workspace_name: ema.accountName };
  }
  const isChatGptGrant = isChatGptOAuthGrant({
    redirectHost: shown.redirect_host,
    clientName: shown.client_name,
    clientId: nonceData.client_id,
  });
  const accountTier = gate?.kind === 'free_account' ? 'free' : 'paid';
  const offerPlan = getMcpProOfferPlan();
  const mcpOfferEligible = Boolean(
    gate?.kind === 'free_account'
    && !gate.paymentFailed
    && !isChatGptGrant
    && !emaSetup
    && offerPlan,
  );
  const body = {
    ...shown,
    account_tier: accountTier,
    mcp_offer_eligible: mcpOfferEligible,
    ...(isChatGptGrant ? { is_chatgpt_surface: true } : {}),
    ...(mcpOfferEligible && offerPlan
      ? {
          mcp_offer: {
            label: `Unlock Pro at $${offerPlan.priceFormatted}/mo MCP rate →`,
            url: mcpFreeUpgradeUrl('mcp-grant', { medium: 'oauth', nonce }),
          },
        }
      : {}),
    ...(requestsWriteScope ? { requests_write_scope: true } : {}),
    ...(emaSetup ?? {}),
  };
  return new Response(JSON.stringify(body), {
    status: 200, headers: NO_STORE_JSON,
  });
}

interface ClientDisplay {
  client_name: string;
  redirect_host: string;
  client_host?: string;
  localhost_redirect?: boolean;
}

/**
 * The nonce, checked against this browser's binding cookie, and the client's
 * display fields. Binding comes before the client lookup, so a forwarded link
 * learns nothing about the client.
 */
async function readBoundClient(
  req: Request,
  nonce: string,
  deps: ContextDeps,
): Promise<Response | { nonceData: NonceData; display: ClientDisplay }> {
  let nonceData: NonceData | null;
  try {
    nonceData = (await deps.redisGet(`oauth:nonce:${nonce}`)) as NonceData | null;
  } catch {
    return jsonError('SERVICE_UNAVAILABLE', 'Authorization storage is temporarily unavailable.', 503);
  }
  if (!nonceData || typeof nonceData.client_id !== 'string' || typeof nonceData.redirect_uri !== 'string') {
    return jsonError('INVALID_NONCE', 'The authorization nonce is missing or expired.', 400);
  }
  // Refuse before rendering consent UI for a link forwarded from another
  // browser; the mint enforces the same binding.
  if (!(await requestMatchesOAuthBinding(req, nonceData))) {
    return jsonError('BROWSER_MISMATCH', 'This authorization was started in a different browser. Start over from your MCP client in this browser.', 403);
  }

  // Read-only here: no cache write, so this endpoint never stores anything.
  const resolved = await resolveOAuthClient(nonceData.client_id, {
    redisGet: deps.redisGet,
    fetch: deps.fetchClientMetadata,
  });
  if (!resolved.ok) {
    if (resolved.transient) {
      return jsonError('SERVICE_UNAVAILABLE', 'Authorization storage is temporarily unavailable.', 503);
    }
    return jsonError('UNKNOWN_CLIENT', 'The OAuth client is not registered.', 400);
  }
  const clientData = resolved.client as ClientData;

  let redirectHost = '';
  try {
    redirectHost = redirectDisplayHost(nonceData.redirect_uri);
  } catch {
    // Already validated at registration time; defense-in-depth catch.
    return jsonError('INVALID_REDIRECT_URI', 'The registered redirect URI is malformed.', 400);
  }

  const client_name = typeof clientData.client_name === 'string' && clientData.client_name.length > 0
    ? clientData.client_name
    : 'Unknown Client';

  // CIMD clients add the host that published their document, and whether
  // this authorization goes to localhost (the consent page warns on that).
  const display = clientDisplayInfo(clientData, nonceData.redirect_uri);
  return {
    nonceData,
    display: {
      client_name,
      redirect_host: redirectHost,
      ...(clientData.cimd
        ? { client_host: display.client_host, localhost_redirect: display.localhost_redirect }
        : {}),
    },
  };
}

async function previewContext(req: Request, nonce: string, deps: ContextDeps): Promise<Response> {
  const limited = await deps.rateLimit(req, null);
  if (limited) return limited;
  if (!nonce) return jsonError('INVALID_REQUEST', 'Missing `nonce` query parameter.', 400);
  const bound = await readBoundClient(req, nonce, deps);
  if (bound instanceof Response) return bound;
  const isChatGptGrant = isChatGptOAuthGrant({
    redirectHost: bound.display.redirect_host,
    clientName: bound.display.client_name,
    clientId: bound.nonceData.client_id,
  });
  const body = isChatGptGrant
    ? { ...bound.display, is_chatgpt_surface: true }
    : bound.display;
  return new Response(JSON.stringify(body), { status: 200, headers: NO_STORE_JSON });
}

/**
 * Rate-limit policy: a signed-in read is charged to the user, a signed-out
 * preview to the caller IP (checkRateLimit's default identifier). Both fail
 * closed like api/internal/mcp-grant-mint.ts, the next step of the same page.
 */
export function contextRateLimitOptions(userId: string | null): Record<string, unknown> {
  return userId
    ? { scope: 'mcp-grant-context', identifier: `user:${userId}`, limit: 60, window: '10 m', failClosed: true }
    : { scope: 'mcp-grant-context-preview', limit: 30, window: '10 m', failClosed: true };
}

export default async function handler(req: Request): Promise<Response> {
  return grantContextHandler(req, {
    resolveUserId: resolveVerifiedSessionUserId,
    rateLimit: (request, userId) => checkRateLimit(request, NO_STORE_JSON, contextRateLimitOptions(userId)),
    redisGet: rawRedisGet,
    getEntitlements: (userId) => getEntitlements(userId),
    now: () => Date.now(),
  });
}

/**
 * POST /api/internal/mcp-upgrade-checkout
 *
 * Server-verified checkout creator for `https://www.worldmonitor.app/mcp-upgrade`.
 *
 * - Strict same-origin `NO_STORE_JSON` (no permissive CORS).
 * - Authenticates via Clerk bearer token (`validateBearerToken`) AND live
 *   session confirmation (`verifyClerkSessionActive`) so revoked sessions
 *   cannot mint checkouts and `email`/`name` are forwarded for Dodo prefill.
 * - Enforces fail-closed per-user and per-IP (`CHECKOUT_PER_IP_RATE_POLICY`)
 *   rate limits plus `Idempotency-Key` deduplication.
 * - Re-verifies free non-ChatGPT MCP eligibility server-side before relaying
 *   to Convex `/relay/create-checkout` with server-hardcoded `pro_monthly_mcp`
 *   `productId`, `checkoutChannel: 'mcp'`, `attributionSource: 'mcp-upgrade-web'`,
 *   and `returnUrl: 'https://www.worldmonitor.app/mcp-upgrade?checkout=success'`.
 */

export const config = { runtime: 'edge' };

// @ts-expect-error — JS module, no declaration file
import { checkRateLimit } from '../_rate-limit.js';
import {
  beginStandaloneIdempotency,
  completeStandaloneIdempotency,
  getIdempotencyKey,
  peekStandaloneIdempotency,
} from '../_idempotency.js';
import { CHECKOUT_PER_IP_RATE_POLICY, ENDPOINT_RATE_POLICIES } from '../../server/_shared/rate-limit';
import { getEntitlements } from '../../server/_shared/entitlement-check';
import {
  validateBearerToken,
  verifyClerkSessionActive,
  type ClerkSessionCheck,
  type SessionResult,
} from '../../server/auth-session';
import {
  MCP_FREE_UPGRADE_RETURN_URL,
  MCP_UPGRADE_WEB_ATTRIBUTION_SOURCE,
} from '../../shared/mcp-attribution';
import { classifyAgentClient, normalizeMcpClientName } from '../../shared/agent-client-source';
import { type RequestReason, type WaitUntilCtx } from '../../server/_shared/usage';
import {
  convexSiteUrl,
  emitInternalMcpFunnelEvent,
  NO_STORE_JSON,
  queryConvexMcpGrantStatus,
  rawRedisGet,
  resolveMcpUpgradeEligibility,
  sanitizeUpgradeSurface,
  type McpUpgradeEligibilityDeps,
} from './_mcp-oauth-nonce';

const CHECKOUT_RELAY_USER_AGENT = 'worldmonitor-mcp-upgrade-checkout-edge/1.0';
const CHECKOUT_RATE_POLICY = ENDPOINT_RATE_POLICIES['/api/create-checkout'] ?? { limit: 5, window: '10 m' };

function jsonResponse(body: unknown, status: number, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...NO_STORE_JSON, ...extraHeaders },
  });
}

function idempotencyReason(kind: string): RequestReason {
  switch (kind) {
    case 'replay': return 'idempotent_replay';
    case 'conflict': return 'idempotency_conflict';
    case 'mismatch': return 'idempotency_mismatch';
    case 'invalid': return 'idempotency_invalid';
    default: return 'mcp_upgrade_checkout_unavailable';
  }
}

function rateLimitReason(status: number): RequestReason {
  return status === 429 ? 'mcp_upgrade_checkout_rate_limited' : 'mcp_upgrade_checkout_unavailable';
}

export interface UpgradeCheckoutDeps extends McpUpgradeEligibilityDeps {
  validateBearerToken: (token: string) => Promise<SessionResult>;
  verifySessionActive: (sessionId: string, userId: string) => Promise<ClerkSessionCheck>;
  checkRateLimit: typeof checkRateLimit;
  fetch: typeof fetch;
  peekIdempotency?: typeof peekStandaloneIdempotency;
  beginIdempotency?: typeof beginStandaloneIdempotency;
  completeIdempotency?: typeof completeStandaloneIdempotency;
  emitCheckoutEvent?: (event: {
    userId: string | null;
    status: number;
    reason: RequestReason;
    surface: string;
    planKey?: string | null;
    offerPlan?: string | null;
  }) => void;
}

export async function mcpUpgradeCheckoutHandler(
  req: Request,
  deps: UpgradeCheckoutDeps,
  ctx?: WaitUntilCtx,
): Promise<Response> {
  if (req.method !== 'POST') {
    return jsonResponse({ error: 'METHOD_NOT_ALLOWED' }, 405, { Allow: 'POST' });
  }

  const t0 = Date.now();
  const url = new URL(req.url);
  let surface = sanitizeUpgradeSurface(url.searchParams.get('utm_content') ?? url.searchParams.get('surface'));
  const recordCheckoutEvent = (
    status: number,
    reason: RequestReason,
    opts: {
      userId?: string | null;
      tier?: number;
      planKey?: string | null;
      offerPlan?: string | null;
      mcpClientName?: string | null;
    } = {},
  ): void => {
    const userId = opts.userId ?? null;
    deps.emitCheckoutEvent?.({
      userId,
      status,
      reason,
      surface,
      planKey: opts.planKey ?? null,
      offerPlan: opts.offerPlan ?? null,
    });
    emitInternalMcpFunnelEvent(ctx, req, {
      route: '/api/internal/mcp-upgrade-checkout',
      method: 'POST',
      status,
      durationMs: Date.now() - t0,
      userId,
      authKind: userId ? 'clerk_jwt' : 'anon',
      tier: opts.tier ?? 0,
      planKey: opts.planKey ?? null,
      reason,
      offerPlan: opts.offerPlan ?? null,
      upgradeSurface: surface,
      mcpClientName: opts.mcpClientName ?? null,
    });
  };

  const authHeader = req.headers.get('Authorization') ?? '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  if (!token) {
    recordCheckoutEvent(401, 'auth_401');
    return jsonResponse({ error: 'UNAUTHENTICATED', message: 'Sign in with your World Monitor account to continue.' }, 401);
  }

  const session = await deps.validateBearerToken(token);
  if (!session.valid || !session.userId) {
    if (session.reason === 'unverifiable') {
      recordCheckoutEvent(503, 'mcp_upgrade_checkout_unavailable');
      return jsonResponse(
        { error: 'SERVICE_UNAVAILABLE', message: 'Unable to verify session. Retry shortly.' },
        503,
        { 'Retry-After': '5', 'X-Billing-Verification': 'entitlement_verification_unavailable' },
      );
    }
    recordCheckoutEvent(401, 'auth_401');
    return jsonResponse({ error: 'UNAUTHENTICATED', message: 'Your session expired. Sign in again to continue.' }, 401);
  }

  const idempotencyRequest = req.clone();
  const idempotencyKey = getIdempotencyKey(req);
  const idempotencyOptions = idempotencyKey
    ? {
        request: idempotencyRequest,
        pathname: '/api/internal/mcp-upgrade-checkout',
        scope: `user:${session.userId}`,
        idempotencyKey,
        corsHeaders: NO_STORE_JSON,
        completedTtlSeconds: 10 * 60,
      }
    : null;

  const peekIdem = deps.peekIdempotency ?? peekStandaloneIdempotency;
  const beginIdem = deps.beginIdempotency ?? beginStandaloneIdempotency;
  const completeIdem = deps.completeIdempotency ?? completeStandaloneIdempotency;

  if (idempotencyOptions) {
    const existing = await peekIdem(idempotencyOptions);
    if (existing.kind !== 'miss' && existing.kind !== 'disabled') {
      recordCheckoutEvent(existing.response.status, idempotencyReason(existing.kind), { userId: session.userId });
      return existing.response;
    }
  }

  const userLimited = await deps.checkRateLimit(req, NO_STORE_JSON, {
    scope: 'mcp-upgrade-checkout',
    identifier: `user:${session.userId}`,
    limit: CHECKOUT_RATE_POLICY.limit,
    window: CHECKOUT_RATE_POLICY.window,
    failClosed: true,
    ctx,
  });
  if (userLimited) {
    recordCheckoutEvent(userLimited.status, rateLimitReason(userLimited.status), { userId: session.userId });
    return userLimited;
  }

  const ipLimited = await deps.checkRateLimit(req, NO_STORE_JSON, {
    scope: 'mcp-upgrade-checkout-ip',
    limit: CHECKOUT_PER_IP_RATE_POLICY.limit,
    window: CHECKOUT_PER_IP_RATE_POLICY.window,
    failClosed: true,
    ctx,
  });
  if (ipLimited) {
    recordCheckoutEvent(ipLimited.status, rateLimitReason(ipLimited.status), { userId: session.userId });
    return ipLimited;
  }

  if (!session.sessionId) {
    recordCheckoutEvent(401, 'auth_401', { userId: session.userId });
    return jsonResponse({ error: 'UNAUTHENTICATED', message: 'A live browser session is required.' }, 401);
  }
  const sessionCheck = await deps.verifySessionActive(session.sessionId, session.userId);
  if (sessionCheck === 'unavailable') {
    recordCheckoutEvent(503, 'mcp_upgrade_checkout_unavailable', { userId: session.userId });
    return jsonResponse(
      { error: 'SERVICE_UNAVAILABLE', message: 'Unable to verify session. Retry shortly.' },
      503,
      { 'Retry-After': '5' },
    );
  }
  if (sessionCheck !== 'active') {
    recordCheckoutEvent(401, 'auth_401', { userId: session.userId });
    return jsonResponse({ error: 'UNAUTHENTICATED', message: 'Your session is no longer active. Sign in again.' }, 401);
  }

  let body: { nonce?: unknown; surface?: unknown } = {};
  const rawBody = await req.text().catch(() => '');
  if (rawBody.trim().length > 0) {
    try {
      const parsed: unknown = JSON.parse(rawBody);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        body = parsed as { nonce?: unknown; surface?: unknown };
      } else {
        recordCheckoutEvent(400, 'malformed_request', { userId: session.userId });
        return jsonResponse({ error: 'INVALID_JSON', message: 'Request body must be a JSON object.' }, 400);
      }
    } catch {
      recordCheckoutEvent(400, 'malformed_request', { userId: session.userId });
      return jsonResponse({ error: 'INVALID_JSON', message: 'Invalid JSON request body.' }, 400);
    }
  }
  if (typeof body.surface === 'string' && body.surface.trim().length > 0) {
    surface = sanitizeUpgradeSurface(body.surface);
  }

  const idempotency = idempotencyOptions ? await beginIdem(idempotencyOptions) : null;
  if (idempotency && idempotency.kind !== 'proceed' && idempotency.kind !== 'disabled') {
    recordCheckoutEvent(idempotency.response.status, idempotencyReason(idempotency.kind), { userId: session.userId });
    return idempotency.response;
  }

  const finish = (response: Response) => completeIdem(idempotency, response);

  const nonce = typeof body.nonce === 'string' ? body.nonce : null;
  const verdict = await resolveMcpUpgradeEligibility(req, session.userId, { nonce, fresh: false }, deps);

  if (verdict.status === 'billing_verification') {
    recordCheckoutEvent(503, 'billing_verification_503', { userId: session.userId });
    return finish(jsonResponse(
      { error: verdict.code, message: 'Billing status is being verified. Retry shortly.', retryAfterSeconds: verdict.retryAfterSeconds },
      503,
      { 'Retry-After': String(verdict.retryAfterSeconds), 'X-Billing-Verification': verdict.code },
    ));
  }
  if (verdict.status === 'service_unavailable') {
    recordCheckoutEvent(503, 'mcp_upgrade_checkout_unavailable', { userId: session.userId });
    return finish(jsonResponse(
      { error: 'SERVICE_UNAVAILABLE', message: 'Upgrade service is temporarily unavailable. Retry shortly.' },
      503,
      { 'Retry-After': '5' },
    ));
  }
  if (verdict.status === 'already_active') {
    recordCheckoutEvent(409, 'mcp_upgrade_checkout_blocked', {
      userId: session.userId,
      tier: verdict.tier,
      planKey: verdict.planKey,
      mcpClientName: verdict.clientName ?? null,
    });
    return finish(jsonResponse(
      {
        error: 'ACTIVE_SUBSCRIPTION_EXISTS',
        message: 'This account already has active paid access.',
        planKey: verdict.planKey,
      },
      409,
    ));
  }
  if (verdict.status === 'payment_failed') {
    recordCheckoutEvent(409, 'mcp_upgrade_checkout_blocked', {
      userId: session.userId,
      planKey: 'free',
    });
    return finish(jsonResponse(
      {
        error: 'PAYMENT_FAILED',
        message: 'Update your payment method in the billing portal to restore access.',
        billingPortalUrl: verdict.billingPortalUrl,
      },
      409,
    ));
  }
  if (verdict.status !== 'eligible') {
    recordCheckoutEvent(403, 'mcp_upgrade_checkout_ineligible', {
      userId: session.userId,
      planKey: 'free',
    });
    return finish(jsonResponse(
      {
        error: verdict.status.toUpperCase(),
        message: 'This account is not eligible for the MCP Pro upgrade offer.',
      },
      403,
    ));
  }

  const siteUrl = convexSiteUrl();
  const secret = process.env.CONVEX_TENANT_RELAY_SECRET ?? '';
  if (!siteUrl || !secret) {
    recordCheckoutEvent(503, 'mcp_upgrade_checkout_unavailable', {
      userId: session.userId,
      planKey: 'free',
      offerPlan: verdict.offer.planKey,
      mcpClientName: verdict.clientName ?? null,
    });
    return finish(jsonResponse({ error: 'SERVICE_UNAVAILABLE', message: 'Checkout service is temporarily unavailable.' }, 503, { 'Retry-After': '5' }));
  }

  const mcpClientSource = classifyAgentClient(verdict.clientName);
  const mcpClientName = normalizeMcpClientName(verdict.clientName);
  try {
    const resp = await deps.fetch(`${siteUrl}/relay/create-checkout`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${secret}`,
        'User-Agent': CHECKOUT_RELAY_USER_AGENT,
      },
      body: JSON.stringify({
        userId: session.userId,
        email: session.email,
        name: session.name,
        productId: verdict.offer.dodoProductId,
        returnUrl: MCP_FREE_UPGRADE_RETURN_URL,
        checkoutChannel: 'mcp',
        attributionSource: MCP_UPGRADE_WEB_ATTRIBUTION_SOURCE,
        ...(mcpClientSource ? { mcpClientSource } : {}),
        ...(mcpClientName ? { mcpClientName } : {}),
      }),
      signal: AbortSignal.timeout(15_000),
    });
    const data = (await resp.json().catch(() => ({}))) as Record<string, unknown>;

    if (resp.ok) {
      const checkoutUrl = typeof data.checkout_url === 'string' ? data.checkout_url : '';
      if (!checkoutUrl.startsWith('https://')) {
        recordCheckoutEvent(503, 'mcp_upgrade_checkout_unavailable', {
          userId: session.userId,
          planKey: 'free',
          offerPlan: verdict.offer.planKey,
          mcpClientName: verdict.clientName ?? null,
        });
        return finish(jsonResponse({ error: 'SERVICE_UNAVAILABLE', message: 'Checkout service returned an invalid URL.' }, 503, { 'Retry-After': '5' }));
      }
      recordCheckoutEvent(200, 'mcp_upgrade_checkout_created', {
        userId: session.userId,
        planKey: 'free',
        offerPlan: verdict.offer.planKey,
        mcpClientName: verdict.clientName ?? null,
      });
      return finish(jsonResponse({ checkout_url: checkoutUrl, planKey: verdict.offer.planKey }, 200));
    }

    if (resp.status === 409) {
      const errCode = typeof data.error === 'string' ? data.error : 'CHECKOUT_BLOCKED';
      recordCheckoutEvent(409, 'mcp_upgrade_checkout_blocked', {
        userId: session.userId,
        planKey: typeof data.entitlementPlanKey === 'string' ? data.entitlementPlanKey : 'free',
        offerPlan: verdict.offer.planKey,
        mcpClientName: verdict.clientName ?? null,
      });
      return finish(jsonResponse(
        {
          error: errCode,
          message: typeof data.message === 'string' ? data.message : 'Checkout could not be started for this account.',
          ...(data.subscription !== undefined ? { subscription: data.subscription } : {}),
          ...(typeof data.entitlementPlanKey === 'string' ? { entitlementPlanKey: data.entitlementPlanKey } : {}),
          ...(typeof data.hasBillingPortal === 'boolean' ? { hasBillingPortal: data.hasBillingPortal } : {}),
          ...(data.pendingPayment !== undefined ? { pendingPayment: data.pendingPayment } : {}),
        },
        409,
      ));
    }

    if (resp.status === 429) {
      const retryAfter = resp.headers.get('retry-after') ?? '10';
      recordCheckoutEvent(429, 'mcp_upgrade_checkout_rate_limited', {
        userId: session.userId,
        planKey: 'free',
        offerPlan: verdict.offer.planKey,
        mcpClientName: verdict.clientName ?? null,
      });
      return finish(jsonResponse(
        {
          error: typeof data.error === 'string' ? data.error : 'CHECKOUT_RATE_LIMITED',
          message: typeof data.message === 'string' ? data.message : 'Checkout is temporarily rate limited. Retry shortly.',
        },
        429,
        { 'Retry-After': retryAfter },
      ));
    }

    recordCheckoutEvent(503, 'mcp_upgrade_checkout_unavailable', {
      userId: session.userId,
      planKey: 'free',
      offerPlan: verdict.offer.planKey,
      mcpClientName: verdict.clientName ?? null,
    });
    return finish(jsonResponse(
      { error: 'SERVICE_UNAVAILABLE', message: 'Checkout service is temporarily unavailable. Retry shortly.' },
      503,
      { 'Retry-After': '5' },
    ));
  } catch {
    recordCheckoutEvent(503, 'mcp_upgrade_checkout_unavailable', {
      userId: session.userId,
      planKey: 'free',
      offerPlan: verdict.offer.planKey,
      mcpClientName: verdict.clientName ?? null,
    });
    return finish(jsonResponse(
      { error: 'SERVICE_UNAVAILABLE', message: 'Checkout service is temporarily unavailable. Retry shortly.' },
      503,
      { 'Retry-After': '5' },
    ));
  }
}

export default async function handler(
  req: Request,
  ctx?: WaitUntilCtx,
): Promise<Response> {
  return mcpUpgradeCheckoutHandler(req, {
    validateBearerToken: (token) => validateBearerToken(token, { resolvePlan: false }),
    verifySessionActive: verifyClerkSessionActive,
    checkRateLimit,
    fetch: (...args) => globalThis.fetch(...args),
    getEntitlements: (userId, options) => getEntitlements(userId, options),
    redisGet: rawRedisGet,
    queryMcpGrantStatus: (userId) => queryConvexMcpGrantStatus(userId),
    now: () => Date.now(),
  }, ctx);
}

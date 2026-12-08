/**
 * GET /api/internal/mcp-upgrade-context
 *
 * Server-verified eligibility and offer context for `https://www.worldmonitor.app/mcp-upgrade`.
 *
 * - Strict same-origin `NO_STORE_JSON` (no permissive CORS).
 * - Authenticates via Clerk JWT, enforces fail-closed per-user and per-IP rate
 *   limits (tighter budget when `?fresh=1` post-payment polling is active).
 * - Uses uncached `getEntitlements(userId, { bypassCache: true })` +
 *   `checkProMcpAccess` as the single billing-state source of truth.
 * - Actively evicts any stale Redis entitlement negative cache when `?fresh=1`
 *   confirms `tier >= 1`.
 * - Verifies non-ChatGPT MCP proof via bound non-ChatGPT OAuth nonce,
 *   unprefixed Redis `mcp:eligible-user:<userId>`, or Convex `/relay/mcp-grant-status`.
 * - Emits a structured Axiom funnel event capturing verdict and `utm_content`.
 */

export const config = { runtime: 'edge' };

import { resolveVerifiedClerkSession, type ClerkSession } from '../../server/_shared/auth-session';
// @ts-expect-error — JS module, no declaration file
import { checkRateLimit } from '../_rate-limit.js';
import {
  evictEntitlementCache,
  getEntitlements,
} from '../../server/_shared/entitlement-check';
import {
  buildRequestEvent,
  deriveAcceptLanguage,
  deriveCountry,
  deriveExecutionRegion,
  deriveHost,
  deriveIp,
  deriveIpCity,
  deriveIpRegion,
  deriveReferer,
  deriveReqBytes,
  deriveRequestId,
  deriveSentryTraceId,
  deriveUserAgent,
  emitUsageEvents,
  type WaitUntilCtx,
} from '../../server/_shared/usage';
import {
  NO_STORE_JSON,
  queryConvexMcpGrantStatus,
  rawRedisGet,
  resolveMcpUpgradeEligibility,
  type McpUpgradeEligibilityDeps,
  type McpUpgradeEligibilityVerdict,
} from './_mcp-oauth-nonce';

const KNOWN_UTM_SURFACES: ReadonlySet<string> = new Set([
  'refusal',
  'allowance',
  'locked-cache',
  'widget',
  'mcp-grant',
  'instructions',
  'direct',
]);

function sanitizeSurface(raw: string | null): string {
  if (!raw) return 'direct';
  const normalized = raw.trim().toLowerCase();
  return KNOWN_UTM_SURFACES.has(normalized) ? normalized : 'other';
}

export function upgradeContextRateLimitOptions(
  kind: 'user' | 'ip',
  userId: string | null,
  fresh: boolean,
): Record<string, unknown> {
  if (fresh) {
    return kind === 'user'
      ? { scope: 'mcp-upgrade-context-fresh', identifier: `user:${userId}`, limit: 25, window: '2 m', failClosed: true }
      : { scope: 'mcp-upgrade-context-fresh-ip', limit: 40, window: '2 m', failClosed: true };
  }
  return kind === 'user'
    ? { scope: 'mcp-upgrade-context', identifier: `user:${userId}`, limit: 60, window: '10 m', failClosed: true }
    : { scope: 'mcp-upgrade-context-ip', limit: 120, window: '10 m', failClosed: true };
}

export interface UpgradeContextDeps extends McpUpgradeEligibilityDeps {
  resolveSession: (req: Request) => Promise<ClerkSession | Response | null>;
  rateLimit: (
    req: Request,
    kind: 'user' | 'ip',
    userId: string | null,
    fresh: boolean,
  ) => Promise<Response | null>;
  emitFunnelEvent?: (event: {
    userId: string;
    verdict: McpUpgradeEligibilityVerdict['status'];
    surface: string;
    fresh: boolean;
    proof?: string;
    planKey?: string;
    tier?: number;
  }) => void;
}

function upgradeContextReason(
  verdictStatus: McpUpgradeEligibilityVerdict['status'],
):
  | 'mcp_upgrade_eligible'
  | 'mcp_upgrade_already_active'
  | 'mcp_upgrade_payment_failed'
  | 'mcp_upgrade_ineligible_chatgpt'
  | 'mcp_upgrade_ineligible_no_mcp'
  | 'mcp_upgrade_ineligible_billing'
  | 'billing_verification_503'
  | 'mcp_upgrade_service_unavailable' {
  switch (verdictStatus) {
    case 'eligible': return 'mcp_upgrade_eligible';
    case 'already_active': return 'mcp_upgrade_already_active';
    case 'payment_failed': return 'mcp_upgrade_payment_failed';
    case 'ineligible_chatgpt': return 'mcp_upgrade_ineligible_chatgpt';
    case 'ineligible_no_mcp_connection': return 'mcp_upgrade_ineligible_no_mcp';
    case 'ineligible_billing_state': return 'mcp_upgrade_ineligible_billing';
    case 'billing_verification': return 'billing_verification_503';
    case 'service_unavailable': return 'mcp_upgrade_service_unavailable';
  }
}

function jsonResponse(body: unknown, status: number, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...NO_STORE_JSON, ...extraHeaders },
  });
}

export async function mcpUpgradeContextHandler(
  req: Request,
  deps: UpgradeContextDeps,
  ctx?: WaitUntilCtx,
): Promise<Response> {
  if (req.method !== 'GET') {
    return jsonResponse({ error: 'METHOD_NOT_ALLOWED' }, 405, { Allow: 'GET' });
  }

  const t0 = Date.now();
  const url = new URL(req.url);
  const fresh = url.searchParams.get('fresh') === '1';
  const nonce = url.searchParams.get('nonce');
  const surface = sanitizeSurface(url.searchParams.get('utm_content') ?? url.searchParams.get('surface'));

  const session = await deps.resolveSession(req);
  if (session instanceof Response) {
    return jsonResponse(
      { error: 'SERVICE_UNAVAILABLE', message: 'Unable to verify session. Retry shortly.' },
      503,
      { 'Retry-After': '5', 'X-Billing-Verification': 'entitlement_verification_unavailable' },
    );
  }
  if (!session) {
    return jsonResponse({ error: 'UNAUTHENTICATED', message: 'Sign in with your World Monitor account to continue.' }, 401);
  }

  const userLimited = await deps.rateLimit(req, 'user', session.userId, fresh);
  if (userLimited) return userLimited;
  const ipLimited = await deps.rateLimit(req, 'ip', null, fresh);
  if (ipLimited) return ipLimited;

  const verdict = await resolveMcpUpgradeEligibility(req, session.userId, { nonce, fresh }, deps);

  let status = 200;
  let extraHeaders: Record<string, string> = {};
  let payload: Record<string, unknown>;

  switch (verdict.status) {
    case 'eligible':
      payload = {
        status: 'eligible',
        proof: verdict.proof,
        offer: {
          planKey: verdict.offer.planKey,
          displayName: verdict.offer.displayName,
          priceCents: verdict.offer.priceCents,
          priceUsd: verdict.offer.priceUsd,
          priceFormatted: verdict.offer.priceFormatted,
          billingPeriod: verdict.offer.billingPeriod,
          ...(verdict.offer.standardPriceCents !== undefined && verdict.offer.standardPriceFormatted && verdict.offer.savingsPercent
            ? {
                standardPriceCents: verdict.offer.standardPriceCents,
                standardPriceFormatted: verdict.offer.standardPriceFormatted,
                savingsPercent: verdict.offer.savingsPercent,
              }
            : {}),
        },
        nonceLive: verdict.nonceLive,
        ...(verdict.nonceReturnUrl ? { nonceReturnUrl: verdict.nonceReturnUrl } : {}),
        ...(verdict.clientName ? { clientName: verdict.clientName } : {}),
      };
      break;
    case 'already_active':
      payload = {
        status: 'already_active',
        planKey: verdict.planKey,
        tier: verdict.tier,
        nonceLive: verdict.nonceLive,
        ...(verdict.nonceReturnUrl ? { nonceReturnUrl: verdict.nonceReturnUrl } : {}),
        ...(verdict.clientName ? { clientName: verdict.clientName } : {}),
      };
      break;
    case 'payment_failed':
      payload = {
        status: 'payment_failed',
        billingPortalUrl: verdict.billingPortalUrl,
      };
      break;
    case 'ineligible_chatgpt':
      payload = { status: 'ineligible_chatgpt' };
      break;
    case 'ineligible_no_mcp_connection':
      payload = { status: 'ineligible_no_mcp_connection' };
      break;
    case 'ineligible_billing_state':
      payload = {
        status: 'ineligible_billing_state',
        billingPortalUrl: verdict.billingPortalUrl,
      };
      break;
    case 'billing_verification':
      status = 503;
      extraHeaders = {
        'Retry-After': String(verdict.retryAfterSeconds),
        'X-Billing-Verification': verdict.code,
      };
      payload = {
        status: 'billing_verification',
        error: verdict.code,
        retryAfterSeconds: verdict.retryAfterSeconds,
      };
      break;
    case 'service_unavailable':
      status = 503;
      extraHeaders = { 'Retry-After': '5' };
      payload = {
        status: 'service_unavailable',
        error: 'SERVICE_UNAVAILABLE',
      };
      break;
  }

  const tier = verdict.status === 'already_active' ? verdict.tier : 0;
  const planKey = verdict.status === 'already_active' ? verdict.planKey : 'free';
  const proof = verdict.status === 'eligible' ? verdict.proof : undefined;

  deps.emitFunnelEvent?.({
    userId: session.userId,
    verdict: verdict.status,
    surface,
    fresh,
    proof,
    planKey,
    tier,
  });

  if (ctx) {
    try {
      const event = buildRequestEvent({
        requestId: deriveRequestId(req),
        domain: 'mcp',
        route: '/api/internal/mcp-upgrade-context',
        method: 'GET',
        status,
        durationMs: Date.now() - t0,
        reqBytes: deriveReqBytes(req),
        resBytes: null,
        customerId: session.userId,
        principalId: session.userId,
        authKind: 'clerk_jwt',
        tier,
        planKey,
        country: deriveCountry(req),
        ipCity: deriveIpCity(req),
        ipRegion: deriveIpRegion(req),
        executionRegion: deriveExecutionRegion(req),
        executionPlane: 'vercel-edge',
        originKind: 'browser-same-origin',
        cacheTier: 'no-store',
        ip: deriveIp(req),
        userAgent: deriveUserAgent(req),
        uaHash: null,
        referer: deriveReferer(req),
        acceptLanguage: deriveAcceptLanguage(req),
        host: deriveHost(req),
        sentryTraceId: deriveSentryTraceId(req),
        reason: upgradeContextReason(verdict.status),
        rpcMethod: null,
        toolName: null,
        requestedTool: null,
        toolErrorKind: null,
        toolResultBytes: null,
        toolJmespath: null,
        mcpProtocolVersion: null,
        mcpEra: null,
        mcpClientName: (verdict.status === 'eligible' || verdict.status === 'already_active')
          ? (verdict.clientName ?? null)
          : null,
        accountId: null,
        overage: null,
        offerPlan: verdict.status === 'eligible' ? verdict.offer.planKey : null,
        upgradeSurface: surface,
      });
      emitUsageEvents(ctx, [event]);
    } catch {
      // Telemetry must never affect response delivery.
    }
  }

  return jsonResponse(payload, status, extraHeaders);
}

export default async function handler(req: Request, ctx?: WaitUntilCtx): Promise<Response> {
  return mcpUpgradeContextHandler(req, {
    resolveSession: resolveVerifiedClerkSession,
    rateLimit: (request, kind, userId, fresh) => checkRateLimit(
      request,
      NO_STORE_JSON,
      upgradeContextRateLimitOptions(kind, userId, fresh),
    ),
    getEntitlements: (userId, options) => getEntitlements(userId, options),
    evictEntitlementCache,
    redisGet: rawRedisGet,
    queryMcpGrantStatus: (userId) => queryConvexMcpGrantStatus(userId),
    now: () => Date.now(),
  }, ctx);
}

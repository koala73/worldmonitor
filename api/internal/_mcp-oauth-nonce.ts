/**
 * Shared OAuth-nonce ownership, ChatGPT exclusion, and MCP-upgrade eligibility
 * verification helpers used by:
 *   - api/internal/mcp-grant-context.ts
 *   - api/internal/mcp-upgrade-context.ts
 *   - api/internal/mcp-upgrade-checkout.ts
 */

import mcpOffers from '../../shared/mcp-offer-plans.generated.json';
import productCatalog from '../../shared/product-catalog.generated.json';
import { MCP_ELIGIBLE_USER_TTL_SECONDS, mcpEligibleUserKey } from '../../shared/mcp-attribution';
import { CHATGPT_OAUTH_CLIENT_ID, isChatGptRedirectHost, mcpGrantClientSource } from '../../shared/agent-client-source.js';
import {
  BILLING_PORTAL_URL,
  isEntitlementBackendConfigured,
  type CachedEntitlements,
} from '../../server/_shared/entitlement-check';
import { checkProMcpAccess, type ProMcpEntitlement } from '../../server/_shared/pro-mcp-gate';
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
  type RequestReason,
  type WaitUntilCtx,
} from '../../server/_shared/usage';
import type { AuthKind } from '../../server/_shared/usage-identity';
// @ts-expect-error — JS module, no declaration file
import { requestMatchesOAuthBinding } from '../oauth/_browser-binding.js';
// @ts-expect-error — JS module, no declaration file
import { clientDisplayInfo, resolveOAuthClient } from '../oauth/_client-metadata.js';
// @ts-expect-error — JS module, no declaration file
import { isAllowedRedirectUri, redirectDisplayHost } from '../oauth/_redirect-uri.js';

export const NO_STORE_JSON: Record<string, string> = {
  'Content-Type': 'application/json',
  'Cache-Control': 'no-store',
};

export const MCP_GRANT_APEX_URL = 'https://worldmonitor.app/mcp-grant';
const UPGRADE_RELAY_USER_AGENT = 'worldmonitor-mcp-upgrade-edge/1.0';
const NONCE_PATTERN = /^[A-Za-z0-9._~-]{8,256}$/;
const MCP_ELIGIBLE_WRITE_TIMEOUT_MS = 400;

const KNOWN_UTM_SURFACES: ReadonlySet<string> = new Set([
  'refusal',
  'allowance',
  'locked-cache',
  'widget',
  'mcp-grant',
  'instructions',
  'direct',
]);

export function sanitizeUpgradeSurface(raw: string | null | undefined): string {
  if (!raw) return 'direct';
  const normalized = raw.trim().toLowerCase();
  return KNOWN_UTM_SURFACES.has(normalized) ? normalized : 'other';
}

/**
 * Best-effort unprefixed Redis write (`mcp:eligible-user:<userId>`, 30d TTL)
 * with a bounded 400ms timeout. Called whenever a free non-ChatGPT MCP user is
 * verified via `/mcp-grant` or an `oauth_nonce` on `/mcp-upgrade` so switching
 * browsers (e.g. Chrome -> Firefox) or exceeding the 10m OAuth nonce TTL never
 * falsely rejects them with `ineligible_no_mcp_connection`.
 */
export async function markMcpEligibleUser(userId: string): Promise<void> {
  if (!userId) return;
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return;
  try {
    await fetch(`${url}/pipeline`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'User-Agent': UPGRADE_RELAY_USER_AGENT,
      },
      body: JSON.stringify([['SET', mcpEligibleUserKey(userId), '1', 'EX', String(MCP_ELIGIBLE_USER_TTL_SECONDS)]]),
      signal: AbortSignal.timeout(MCP_ELIGIBLE_WRITE_TIMEOUT_MS),
    });
  } catch {
    // Best-effort eligibility persistence only; never fail the user request.
  }
}

export function emitInternalMcpFunnelEvent(
  ctx: WaitUntilCtx | undefined,
  req: Request,
  opts: {
    route: '/api/internal/mcp-upgrade-context' | '/api/internal/mcp-upgrade-checkout' | '/api/internal/mcp-grant-context';
    method: 'GET' | 'POST';
    status: number;
    durationMs: number;
    userId: string | null;
    authKind: AuthKind;
    tier: number;
    planKey: string | null;
    reason: RequestReason;
    offerPlan?: string | null;
    upgradeSurface?: string | null;
    mcpClientName?: string | null;
  },
): void {
  if (!ctx) return;
  try {
    const event = buildRequestEvent({
      requestId: deriveRequestId(req),
      domain: 'mcp',
      route: opts.route,
      method: opts.method,
      status: opts.status,
      durationMs: opts.durationMs,
      reqBytes: deriveReqBytes(req),
      resBytes: null,
      customerId: opts.userId,
      principalId: opts.userId,
      authKind: opts.authKind,
      tier: opts.tier,
      planKey: opts.planKey,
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
      reason: opts.reason,
      rpcMethod: null,
      toolName: null,
      requestedTool: null,
      toolErrorKind: null,
      toolResultBytes: null,
      toolJmespath: null,
      mcpProtocolVersion: null,
      mcpEra: null,
      mcpClientName: opts.mcpClientName ?? null,
      accountId: null,
      overage: null,
      offerPlan: opts.offerPlan ?? null,
      upgradeSurface: opts.upgradeSurface ?? null,
    });
    emitUsageEvents(ctx, [event]);
  } catch {
    // Telemetry must never affect response delivery.
  }
}

export interface OAuthNonceData {
  client_id: string;
  redirect_uri: string;
  bind_hash?: string;
  requested_scope?: string;
}

interface OAuthClientData {
  client_name?: string;
  redirect_uris?: unknown;
  cimd?: boolean;
}

export interface BoundOAuthClientDisplay {
  client_name: string;
  redirect_host: string;
  client_host?: string;
  localhost_redirect?: boolean;
}

export type BoundOAuthNonceResult =
  | {
      ok: true;
      nonceData: OAuthNonceData;
      display: BoundOAuthClientDisplay;
      isChatGpt: boolean;
    }
  | {
      ok: false;
      reason:
        | 'invalid_nonce'
        | 'claimed_by_other_user'
        | 'browser_mismatch'
        | 'invalid_redirect_uri'
        | 'unknown_client'
        | 'service_unavailable';
    };

export interface McpOfferPlanDetails {
  planKey: string;
  dodoProductId: string;
  displayName: string;
  tierGroup: string;
  billingPeriod: string;
  priceCents: number;
  priceUsd: number;
  priceFormatted: string;
  standardPriceCents?: number;
  standardPriceFormatted?: string;
  savingsPercent?: number;
}

const MCP_OFFER_PLANS = mcpOffers.plans as Array<{
  planKey: string;
  dodoProductId: string;
  displayName: string;
  tierGroup: string;
  billingPeriod: string;
  priceCents: number;
  selfServe: boolean;
  currentForCheckout: boolean;
}>;

const PUBLIC_CATALOG_PLANS = productCatalog.facts.plans as Array<{
  planKey: string;
  tierGroup: string;
  billingPeriod?: string;
  price?: number;
  selfServe: boolean;
  currentForCheckout: boolean;
}>;

export function getMcpProOfferPlan(): McpOfferPlanDetails | null {
  const plan = MCP_OFFER_PLANS.find((candidate) => candidate.tierGroup === 'pro' && candidate.selfServe && candidate.currentForCheckout);
  if (!plan) return null;
  const priceUsd = plan.priceCents / 100;
  const standardPlan = PUBLIC_CATALOG_PLANS.find(
    (candidate) =>
      candidate.tierGroup === plan.tierGroup
      && candidate.billingPeriod === plan.billingPeriod
      && candidate.selfServe
      && candidate.currentForCheckout
      && typeof candidate.price === 'number'
      && candidate.price > 0,
  );
  const standardPriceCents = standardPlan && typeof standardPlan.price === 'number'
    ? Math.round(standardPlan.price * 100)
    : undefined;
  const hasSavingsAnchor = standardPriceCents !== undefined && standardPriceCents > plan.priceCents;
  const savingsPercent = hasSavingsAnchor
    ? Math.round((1 - plan.priceCents / standardPriceCents) * 100)
    : undefined;
  return {
    planKey: plan.planKey,
    dodoProductId: plan.dodoProductId,
    displayName: plan.displayName,
    tierGroup: plan.tierGroup,
    billingPeriod: plan.billingPeriod,
    priceCents: plan.priceCents,
    priceUsd,
    priceFormatted: priceUsd.toFixed(2),
    ...(hasSavingsAnchor && savingsPercent !== undefined && savingsPercent > 0
      ? {
          standardPriceCents,
          standardPriceFormatted: (standardPriceCents / 100).toFixed(2),
          savingsPercent,
        }
      : {}),
  };
}

/**
 * Authoritative ChatGPT classification for OAuth consent & MCP upgrade flows.
 * Checks redirect host, CIMD client_id URL, and client_name (with Codex
 * disambiguated ahead of ChatGPT in shared/agent-client-source.js).
 */
export function isChatGptOAuthGrant(input: {
  redirectHost?: string | null;
  clientName?: string | null;
  clientId?: string | null;
}): boolean {
  if (input.redirectHost && isChatGptRedirectHost(input.redirectHost)) return true;
  if (typeof input.clientId === 'string' && input.clientId.trim()) {
    const trimmed = input.clientId.trim().toLowerCase();
    if (trimmed === CHATGPT_OAUTH_CLIENT_ID) return true;
    try {
      if (isChatGptRedirectHost(new URL(trimmed).hostname)) return true;
    } catch {
      // Non-URL client_id (e.g. DCR id); fall through to clientName check.
    }
  }
  if (typeof input.clientName === 'string' && mcpGrantClientSource(input.clientName) === 'chatgpt') {
    return true;
  }
  return false;
}

export async function rawRedisGet(key: string): Promise<unknown | null> {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) throw new Error('Redis not configured');
  const resp = await fetch(`${url}/get/${encodeURIComponent(key)}`, {
    headers: {
      Authorization: `Bearer ${token}`,
      'User-Agent': UPGRADE_RELAY_USER_AGENT,
    },
    signal: AbortSignal.timeout(3_000),
  });
  if (!resp.ok) throw new Error(`Redis HTTP ${resp.status}`);
  const data = (await resp.json()) as { result?: string | null };
  if (!data?.result) return null;
  try {
    return JSON.parse(data.result);
  } catch {
    return data.result;
  }
}

export async function readMcpEligibleMarker(
  userId: string,
  redisGet: (key: string) => Promise<unknown | null> = rawRedisGet,
): Promise<boolean> {
  if (!userId) return false;
  try {
    const value = await redisGet(mcpEligibleUserKey(userId));
    return value === 1 || value === '1' || value === true;
  } catch {
    return false;
  }
}

export interface ValidateBoundNonceDeps {
  redisGet: (key: string) => Promise<unknown | null>;
  fetchClientMetadata?: typeof fetch;
}

/**
 * Shared bound OAuth client reader used by both `/api/internal/mcp-grant-context`
 * and `/api/internal/mcp-upgrade-context` / `/api/internal/mcp-upgrade-checkout`.
 *
 * Enforces browser binding before resolving client metadata and aligns redirect
 * URI validation with `api/internal/mcp-grant-mint.ts` (`!clientData.cimd &&
 * !isAllowedRedirectUri(redirect_uri)`).
 */
export async function readBoundOAuthClient(
  req: Request,
  nonce: string,
  deps: ValidateBoundNonceDeps,
): Promise<BoundOAuthNonceResult> {
  if (!nonce || !NONCE_PATTERN.test(nonce)) {
    return { ok: false, reason: 'invalid_nonce' };
  }

  let nonceData: OAuthNonceData | null;
  try {
    nonceData = (await deps.redisGet(`oauth:nonce:${nonce}`)) as OAuthNonceData | null;
  } catch {
    return { ok: false, reason: 'service_unavailable' };
  }
  if (!nonceData || typeof nonceData !== 'object' || typeof nonceData.client_id !== 'string' || typeof nonceData.redirect_uri !== 'string') {
    return { ok: false, reason: 'invalid_nonce' };
  }
  if (!(await requestMatchesOAuthBinding(req, nonceData))) {
    return { ok: false, reason: 'browser_mismatch' };
  }

  const resolved = await resolveOAuthClient(nonceData.client_id, {
    redisGet: deps.redisGet,
    fetch: deps.fetchClientMetadata,
  });
  if (!resolved.ok) {
    return { ok: false, reason: resolved.transient ? 'service_unavailable' : 'unknown_client' };
  }
  const clientData = resolved.client as OAuthClientData;
  if (!clientData.cimd && !isAllowedRedirectUri(nonceData.redirect_uri)) {
    return { ok: false, reason: 'invalid_redirect_uri' };
  }

  let redirectHost = '';
  try {
    redirectHost = redirectDisplayHost(nonceData.redirect_uri);
  } catch {
    return { ok: false, reason: 'invalid_redirect_uri' };
  }

  const client_name = typeof clientData.client_name === 'string' && clientData.client_name.length > 0
    ? clientData.client_name
    : 'Unknown Client';
  const display = clientDisplayInfo(clientData, nonceData.redirect_uri);
  const isChatGpt = isChatGptOAuthGrant({
    redirectHost,
    clientName: client_name,
    clientId: nonceData.client_id,
  });

  return {
    ok: true,
    nonceData,
    display: {
      client_name,
      redirect_host: redirectHost,
      ...(clientData.cimd
        ? { client_host: display.client_host, localhost_redirect: display.localhost_redirect }
        : {}),
    },
    isChatGpt,
  };
}

/**
 * Validate an OAuth consent nonce for a signed-in Clerk user:
 *  - checks `mcp-grant:<nonce>` ownership (anti-hijack),
 *  - delegates nonce lookup, browser binding, client resolution, redirect
 *    validation (with CIMD parity), and ChatGPT classification to
 *    `readBoundOAuthClient`.
 */
export async function validateBoundOAuthNonce(
  req: Request,
  nonce: string,
  userId: string,
  deps: ValidateBoundNonceDeps,
): Promise<BoundOAuthNonceResult> {
  if (!nonce || !NONCE_PATTERN.test(nonce)) {
    return { ok: false, reason: 'invalid_nonce' };
  }
  let claim: { userId?: unknown } | null;
  try {
    claim = (await deps.redisGet(`mcp-grant:${nonce}`)) as { userId?: unknown } | null;
  } catch {
    return { ok: false, reason: 'service_unavailable' };
  }
  if (claim && typeof claim === 'object' && typeof claim.userId === 'string' && claim.userId !== userId) {
    return { ok: false, reason: 'claimed_by_other_user' };
  }
  return readBoundOAuthClient(req, nonce, deps);
}

export type ConvexMcpGrantStatusResult =
  | { ok: true; hasNonChatGptMcpGrant: boolean }
  | { ok: false; cause: string };

export function convexSiteUrl(): string {
  return process.env.CONVEX_SITE_URL
    ?? (process.env.CONVEX_URL ?? '').replace('.convex.cloud', '.convex.site');
}

export async function queryConvexMcpGrantStatus(
  userId: string,
  fetchImpl: typeof fetch = (...args) => globalThis.fetch(...args),
): Promise<ConvexMcpGrantStatusResult> {
  const siteUrl = convexSiteUrl();
  const secret = process.env.CONVEX_TENANT_RELAY_SECRET ?? '';
  if (!siteUrl || !secret) return { ok: false, cause: 'relay-unconfigured' };
  try {
    const resp = await fetchImpl(`${siteUrl}/relay/mcp-grant-status`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${secret}`,
        'User-Agent': UPGRADE_RELAY_USER_AGENT,
      },
      body: JSON.stringify({ userId }),
      signal: AbortSignal.timeout(5_000),
    });
    if (!resp.ok) return { ok: false, cause: `relay-${resp.status}` };
    const data = (await resp.json().catch(() => null)) as { hasNonChatGptMcpGrant?: unknown } | null;
    if (!data || typeof data.hasNonChatGptMcpGrant !== 'boolean') {
      return { ok: false, cause: 'invalid-payload' };
    }
    return { ok: true, hasNonChatGptMcpGrant: data.hasNonChatGptMcpGrant };
  } catch (err) {
    return { ok: false, cause: err instanceof Error ? err.name : 'fetch-failed' };
  }
}

export type McpUpgradeEligibilityVerdict =
  | {
      status: 'eligible';
      proof: 'oauth_nonce' | 'redis_marker' | 'mcp_grant';
      offer: McpOfferPlanDetails;
      nonceLive: boolean;
      nonceReturnUrl?: string;
      clientName?: string;
    }
  | {
      status: 'already_active';
      planKey: string;
      tier: number;
      nonceLive: boolean;
      nonceReturnUrl?: string;
      clientName?: string;
    }
  | {
      status: 'payment_failed';
      billingPortalUrl: string;
    }
  | {
      status: 'ineligible_chatgpt';
    }
  | {
      status: 'ineligible_no_mcp_connection';
    }
  | {
      status: 'ineligible_billing_state';
      billingPortalUrl: string;
    }
  | {
      status: 'billing_verification';
      code: string;
      retryAfterSeconds: number;
    }
  | {
      status: 'service_unavailable';
    };

export interface McpUpgradeEligibilityDeps {
  getEntitlements: (userId: string, options?: { bypassCache?: boolean }) => Promise<(CachedEntitlements | ProMcpEntitlement) | null>;
  evictEntitlementCache?: (userId: string) => Promise<void>;
  redisGet: (key: string) => Promise<unknown | null>;
  queryMcpGrantStatus: (userId: string) => Promise<ConvexMcpGrantStatusResult>;
  fetchClientMetadata?: typeof fetch;
  now: () => number;
  backendConfigured?: () => boolean;
}

export async function resolveMcpUpgradeEligibility(
  req: Request,
  userId: string,
  opts: { nonce?: string | null; fresh?: boolean },
  deps: McpUpgradeEligibilityDeps,
): Promise<McpUpgradeEligibilityVerdict> {
  const ent = await deps.getEntitlements(userId, { bypassCache: true });
  const gate = checkProMcpAccess(ent, deps.now(), {
    backendConfigured: (deps.backendConfigured ?? isEntitlementBackendConfigured)(),
  });

  // Check optional nonce liveness cleanly (never blocks already_active if expired).
  let nonceResult: BoundOAuthNonceResult | null = null;
  const nonce = typeof opts.nonce === 'string' && opts.nonce.trim().length > 0 ? opts.nonce.trim() : null;
  if (nonce) {
    nonceResult = await validateBoundOAuthNonce(req, nonce, userId, {
      redisGet: deps.redisGet,
      fetchClientMetadata: deps.fetchClientMetadata,
    });
  }
  const nonceLive = nonceResult?.ok === true && !nonceResult.isChatGpt;
  const nonceReturnUrl = nonceLive && nonce
    ? `${MCP_GRANT_APEX_URL}?nonce=${encodeURIComponent(nonce)}`
    : undefined;
  const clientName = nonceLive && nonceResult?.ok ? nonceResult.display.client_name : undefined;

  if (gate?.kind === 'billing_verification') {
    return {
      status: 'billing_verification',
      code: gate.denial.code,
      retryAfterSeconds: gate.denial.retryAfterSeconds,
    };
  }

  const entTier = typeof ent?.features?.tier === 'number' && Number.isFinite(ent.features.tier)
    ? ent.features.tier
    : 0;
  // Single uncached entitlement verdict: any active tier >= 1 (including Pro,
  // Pro Business, API Starter/Business, Pro Pass, Enterprise, seat grants, comp)
  // is already paid and must never be offered pro_monthly_mcp.
  if (!gate || entTier >= 1) {
    if (opts.fresh && deps.evictEntitlementCache) {
      await deps.evictEntitlementCache(userId);
    }
    const rawPlanKey = ent && 'planKey' in ent ? ent.planKey : undefined;
    return {
      status: 'already_active',
      planKey: typeof rawPlanKey === 'string' && rawPlanKey ? rawPlanKey : 'pro',
      tier: Math.max(1, entTier),
      nonceLive,
      ...(nonceReturnUrl ? { nonceReturnUrl } : {}),
      ...(clientName ? { clientName } : {}),
    };
  }

  if (gate.kind === 'free_account' && gate.paymentFailed) {
    return {
      status: 'payment_failed',
      billingPortalUrl: BILLING_PORTAL_URL,
    };
  }

  if (gate.kind !== 'free_account') {
    return {
      status: 'ineligible_billing_state',
      billingPortalUrl: BILLING_PORTAL_URL,
    };
  }

  // Confirmed free_account && !paymentFailed. Enforce ChatGPT exclusion first.
  if (nonceResult?.ok && nonceResult.isChatGpt) {
    return { status: 'ineligible_chatgpt' };
  }

  const offer = getMcpProOfferPlan();
  if (!offer) {
    return { status: 'service_unavailable' };
  }

  if (nonceLive) {
    return {
      status: 'eligible',
      proof: 'oauth_nonce',
      offer,
      nonceLive: true,
      nonceReturnUrl,
      clientName,
    };
  }

  const hasMarker = await readMcpEligibleMarker(userId, deps.redisGet);
  if (hasMarker) {
    return {
      status: 'eligible',
      proof: 'redis_marker',
      offer,
      nonceLive: false,
    };
  }

  const grantStatus = await deps.queryMcpGrantStatus(userId);
  if (!grantStatus.ok) {
    return { status: 'service_unavailable' };
  }
  if (grantStatus.hasNonChatGptMcpGrant) {
    return {
      status: 'eligible',
      proof: 'mcp_grant',
      offer,
      nonceLive: false,
    };
  }

  return { status: 'ineligible_no_mcp_connection' };
}

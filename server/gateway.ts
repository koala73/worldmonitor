import { bindIncidentAccess } from './_shared/incident-access';
import { bindAdmittedCallerIpKey, consumeSubRequestAdmission } from './_shared/sub-request-admission';
import { bindCountryHistoryAccess, countryHistoryDays } from './_shared/country-history-access';
import { hasCurrentEntitlementCoverage } from './_shared/entitlement-coverage';
/**
 * Shared gateway logic for per-domain Vercel edge functions.
 *
 * Each domain edge function calls `createDomainGateway(routes)` to get a
 * request handler that applies CORS, API-key validation, rate limiting,
 * POST-to-GET compat, error boundary, and cache-tier headers.
 *
 * Splitting domains into separate edge functions means Vercel bundles only the
 * code for one domain per function, cutting cold-start cost by ~20×.
 */

import { createRouter, toHeadResponse, type RouteDescriptor } from './router';
import { getCorsHeaders, getOriginDeniedCorsHeaders, isDisallowedOrigin, isAllowedOrigin } from './cors';
import { isPublicSharedRpcRequest } from '../src/shared/public-rpc-cache';
import { PRO_FRESH_CACHE_RPC_PATHS } from '../src/shared/pro-fresh-rpc';
// @ts-expect-error — JS module, no declaration file
import { USER_API_KEY_GATEWAY_VALIDATION_ERROR, getHeaderApiKey, validateApiKey } from '../api/_api-key.js';
// @ts-expect-error — JS module, no declaration file
import { timingSafeEqualSecret } from '../api/_crypto.js';
import { apiKeyChallenge } from '../api/_www-authenticate';
// @ts-expect-error — JS module, no declaration file
import { captureSilentError } from '../api/_sentry-edge.js';
import { mapErrorToResponse } from './error-mapper';
import {
  checkRateLimit,
  checkEndpointRateLimit,
  checkFailClosedScopedIpRateLimit,
  formatTrustedRateLimitPrincipal,
  hasEndpointRatePolicy,
  isGlobalRateLimitDenialKnown,
  RATE_LIMIT_DEGRADED_HEADERS,
  TRUSTED_RATE_LIMIT_PRINCIPAL_HEADER,
  type RateLimitOptions,
} from './_shared/rate-limit';
import {
  drainResponseHeaders,
  drainRetryableResponse,
  drainLlmProviderAccepted,
  drainSuccessStatusOverride,
  drainUnservedLlmResponse,
} from './_shared/response-headers';
import {
  appendDeprecationPolicyLink,
  appendDeprecationPolicyLinkToRecord,
  DEPRECATION_POLICY_LINK,
} from './_shared/deprecation-policy';
import {
  REST_ATTRIBUTION_EXPRESSIONS,
  buildAttributionRider,
  mergeAttributionRider,
} from '../shared/attribution-rider';
import {
  enforceRestProjectionOutputLimit,
  projectJsonResponse,
} from './_shared/response-projection';
import { getRpcNoStoreReasonFromJson } from './_shared/cache-contract';
import {
  checkEntitlementDetailed,
  getBillingVerificationDenial,
  getRequiredTier,
  getEntitlements,
  type CachedEntitlements,
} from './_shared/entitlement-check';
import { EMBED_KEY_RPC_PATHS } from '../shared/embed-panels';
import { VESSEL_SNAPSHOT_PATH, asksForVesselPositions, markVesselPositionsWithheld, withoutVesselPositionParams } from './_shared/vessel-position-access';
import { EMBED_PARENT_ORIGIN_HEADER, hasEmbedAccess, isEmbedOriginAllowed } from '../shared/embed-access';
import { checkProMcpAccess } from './_shared/pro-mcp-gate';
import { resolveClerkSession, sessionVerificationUnavailableResponse } from './_shared/auth-session';
import {
  INTERNAL_MCP_SIG_HEADER,
  INTERNAL_MCP_USER_ID_HEADER,
  INTERNAL_MCP_NONCE_HEADER,
  INTERNAL_MCP_VERIFIED_HEADER,
  TRUSTED_USER_ID_HEADER,
  INTERNAL_MCP_REPLAY_CACHE_TTL_SECONDS,
  getInternalMcpVerifiedNonce,
  sha256Hex,
  verifyInternalMcpRequestDetailed,
  type InternalMcpVerifyFailure,
} from './_shared/mcp-internal-hmac';
import { buildUsageIdentity, hashKeySync, type UsageIdentityInput } from './_shared/usage-identity';
import { runRedisPipeline } from './_shared/redis';
import {
  beginIdempotency,
  peekIdempotency,
  IDEMPOTENCY_HEADER,
  IDEMPOTENCY_EXEMPT_RPC_PATHS,
  IDEMPOTENT_REPLAYED_HEADER,
  type IdempotencyOutcome,
} from './_shared/idempotency';
import {
  checkBurst,
  reserveDailyMeter,
  rateLimitHeaders,
  ENTERPRISE_API_RATE_LIMIT,
} from './_shared/api-key-rate-limit';
import {
  accountRateLimitPlan,
  accountSafetyLimitResponse,
  accountServedHeaders,
  type AccountRateLimitPlan,
} from './_shared/account-rate-limit';
import { isApiOnlyPath } from './_shared/api-only-paths';
import {
  DESKTOP_KEY_API_ONLY_ERROR,
  DESKTOP_KEY_CLIENT_ERROR,
  DESKTOP_KEY_LIMIT_ERROR,
  admitsDesktopKeyClientRequest,
  needsDesktopKeyShape,
  resolveUserKeyEntitlement,
  resolveUserKeyScope,
} from './_shared/desktop-key-principal';
import { chargeDesktopKeyBudget } from './_shared/desktop-key-meter';
import type { UserKeyPrincipal } from './_shared/user-api-key';
import {
  DIRECT_LLM_DAILY_QUOTA_LIMIT,
  DIRECT_LLM_UNVERIFIED_DAILY_QUOTA_LIMIT,
  DIRECT_LLM_GATEWAY_QUOTA_PATHS,
  resolveActiveDirectLlmLimit,
  reserveDirectLlmQuota,
} from './_shared/direct-llm-quota';
import {
  OPERATOR_KEY_DAILY_CEILINGS,
  operatorKeyQuotaPrincipal,
  reportHighUsageIfCrossed,
} from './_shared/high-usage-alarm';
import {
  deliverUsageEvents,
  buildRequestEvent,
  deriveRequestId,
  deriveExecutionRegion,
  deriveCountry,
  deriveIpCity,
  deriveIpRegion,
  deriveReqBytes,
  deriveSentryTraceId,
  deriveOriginKind,
  deriveUaHash,
  deriveIp,
  deriveUserAgent,
  deriveReferer,
  deriveAcceptLanguage,
  deriveHost,
  maybeAttachDevHealthHeader,
  runWithUsageScope,
  type CacheTier as UsageCacheTier,
  type RequestReason,
} from './_shared/usage';
import { timingSafeEqual } from './_shared/internal-auth';
import type { ServerOptions } from '../src/generated/server/worldmonitor/seismology/v1/service_server';
import { validateGeneratedRequest } from './request-validator';
import {
  buildMarkdownTwinResponse,
  isMarkdownTwinPath,
} from '../api/_md-url-twin';

export const serverOptions: ServerOptions = {
  onError: mapErrorToResponse,
  validateRequest: validateGeneratedRequest,
};

/**
 * Internal-MCP request body size cap (256 KB). Internal-MCP fetches
 * carry small JSON-RPC params; this ceiling prevents the gateway from
 * buffering arbitrarily large bodies on the strip / HMAC-verify paths.
 *
 * Applied at:
 *   - The trust-marker strip block (any Pro-marked inbound request)
 *   - The HMAC-verify block (signed internal-MCP requests)
 *
 * Both Content-Length AND post-buffer byte count are checked because
 * Content-Length can be absent / wrong for chunked or streamed bodies.
 *
 * F8 (U7+U8 review pass).
 */
const MAX_INTERNAL_MCP_BODY = 256 * 1024;

type InternalMcpReplayClaim = 'fresh' | 'replay' | 'unavailable';

/**
 * The ONE response every internal-MCP signature rejection returns.
 *
 * Routed through a single constructor on purpose: the security property is
 * that a caller cannot tell a stale timestamp from a forged signature from a
 * spent nonce, and that property is only as strong as the guarantee that no
 * branch builds its own subtly different reply. Add a new rejection mode and
 * it returns this too — status, body and headers, identical.
 */
function internalMcpSignatureDenial(corsHeaders: Record<string, string>): Response {
  return new Response(
    JSON.stringify({ error: 'invalid_internal_mcp_signature' }),
    { status: 401, headers: { 'Content-Type': 'application/json', ...corsHeaders } },
  );
}

/**
 * Server-side telemetry label for a verification failure. This is the half of
 * the rejection that IS allowed to differ — it goes to wm_api_usage, never to
 * the caller.
 */
function internalMcpReasonFor(failure: InternalMcpVerifyFailure): RequestReason {
  switch (failure) {
    // Cannot normally happen here: the handler returns 500 CONFIGURATION
    // before reaching the verifier when the secret is absent. Mapped to the
    // existing config reason so a deploy incident never lands in an auth
    // dashboard.
    case 'no_secret': return 'hmac_secret_unconfigured';
    case 'no_user_id': return 'internal_mcp_no_user';
    case 'missing_signature':
    case 'malformed_signature': return 'internal_mcp_malformed_sig';
    case 'invalid_nonce': return 'internal_mcp_bad_nonce';
    case 'timestamp_window': return 'internal_mcp_ts_window';
    case 'malformed_request': return 'internal_mcp_bad_request';
    case 'signature_mismatch': return 'internal_mcp_sig_mismatch';
  }
}

function getRateLimitTelemetryReason(
  response: Response,
  rejectedReason: RequestReason,
): RequestReason {
  return response.status === 503 &&
    response.headers.get('X-RateLimit-Mode') === 'degraded'
    ? 'rate_limit_degraded'
    : rejectedReason;
}

async function claimInternalMcpReplayNonce(userId: string, nonce: string): Promise<InternalMcpReplayClaim> {
  const digest = await sha256Hex(`${userId}:${nonce}`);
  const key = `internal-mcp-replay:v1:${digest}`;
  const result = await runRedisPipeline([
    ['SET', key, '1', 'EX', INTERNAL_MCP_REPLAY_CACHE_TTL_SECONDS, 'NX'],
  ]);
  if (result.length === 0) return 'unavailable';
  const claim = result[0] as { result?: unknown; error?: unknown } | undefined;
  if (claim?.error) return 'unavailable';
  return claim?.result === 'OK' ? 'fresh' : 'replay';
}

// --- Edge cache tier definitions ---
// NOTE: This map is shared across all domain bundles (~3KB). Kept centralised for
// single-source-of-truth maintainability; the size is negligible vs handler code.

type CacheTier = 'fast' | 'medium' | 'slow' | 'slow-browser' | 'live-browser' | 'static' | 'daily' | 'no-store' | 'live';

// Three-tier caching: browser (max-age) → CF edge (s-maxage) → Vercel CDN (CDN-Cache-Control).
// CF ignores Vary: Origin so it may pin a single ACAO value, but this is acceptable
// since production traffic is same-origin and preview deployments hit Vercel CDN directly.
//
// 'live' tier (60s) is for endpoints with strict freshness contracts — the
// energy-atlas live-tanker map layer requires position fixes to refresh on
// the order of one minute. Every shorter-than-medium tier is custom; we keep
// the existing tiers untouched so unrelated endpoints aren't impacted.
const TIER_HEADERS: Record<CacheTier, string> = {
  fast: 'public, max-age=60, s-maxage=300, stale-while-revalidate=60, stale-if-error=600',
  medium: 'public, max-age=120, s-maxage=600, stale-while-revalidate=120, stale-if-error=900',
  slow: 'public, max-age=300, s-maxage=1800, stale-while-revalidate=300, stale-if-error=3600',
  'slow-browser': 'max-age=300, stale-while-revalidate=60, stale-if-error=1800',
  'live-browser': 'private, max-age=30, stale-while-revalidate=60, stale-if-error=300',
  static: 'public, max-age=600, s-maxage=3600, stale-while-revalidate=600, stale-if-error=14400',
  daily: 'public, max-age=3600, s-maxage=14400, stale-while-revalidate=7200, stale-if-error=172800',
  'no-store': 'no-store',
  live: 'public, max-age=30, s-maxage=60, stale-while-revalidate=60, stale-if-error=300',
};

// Vercel CDN-specific cache TTLs — CDN-Cache-Control overrides Cache-Control for
// Vercel's own edge cache, so Vercel can still cache aggressively (and respects
// Vary: Origin correctly) while CF sees no public s-maxage and passes through.
const TIER_CDN_CACHE: Record<CacheTier, string | null> = {
  fast: 'public, s-maxage=600, stale-while-revalidate=300, stale-if-error=1200',
  medium: 'public, s-maxage=1200, stale-while-revalidate=600, stale-if-error=1800',
  slow: 'public, s-maxage=3600, stale-while-revalidate=900, stale-if-error=7200',
  'slow-browser': 'public, s-maxage=900, stale-while-revalidate=60, stale-if-error=1800',
  'live-browser': null,
  static: 'public, s-maxage=14400, stale-while-revalidate=3600, stale-if-error=28800',
  daily: 'public, s-maxage=86400, stale-while-revalidate=14400, stale-if-error=172800',
  'no-store': null,
  live: 'public, s-maxage=60, stale-while-revalidate=60, stale-if-error=300',
};

const RPC_CACHE_TIER: Record<string, CacheTier> = {
  // Server cache owns enrichment lifetime; provider disablement must be immediate.
  '/api/cyber/v1/get-network-info': 'no-store',
  // 'live' tier — bbox-quantized + tanker-aware caching upstream of the
  // 60s in-handler cache, absorbing identical-bbox requests at the CDN
  // before they hit this Vercel function. Energy Atlas live-tanker layer.
  '/api/maritime/v1/get-vessel-snapshot': 'live',

  '/api/market/v1/list-market-quotes': 'medium',
  '/api/market/v1/list-crypto-quotes': 'medium',
  '/api/market/v1/list-crypto-sectors': 'slow',
  '/api/market/v1/list-defi-tokens': 'slow',
  '/api/market/v1/list-ai-tokens': 'slow',
  '/api/market/v1/list-other-tokens': 'slow',
  '/api/market/v1/list-commodity-quotes': 'medium',
  '/api/market/v1/get-physical-premiums': 'no-store',
  '/api/market/v1/get-physical-divergence-index': 'no-store',
  '/api/market/v1/list-stablecoin-markets': 'medium',
  '/api/market/v1/get-sector-summary': 'medium',
  '/api/market/v1/get-fear-greed-index': 'slow',
  '/api/market/v1/get-market-breadth-history': 'daily',
  '/api/market/v1/list-gulf-quotes': 'medium',
  '/api/market/v1/analyze-stock': 'slow',
  '/api/market/v1/get-stock-analysis-history': 'medium',
  '/api/market/v1/backtest-stock': 'slow',
  '/api/market/v1/list-stored-stock-backtests': 'medium',
  '/api/infrastructure/v1/list-service-statuses': 'slow',
  '/api/seismology/v1/list-earthquakes': 'fast',
  '/api/infrastructure/v1/list-internet-outages': 'slow',
  // Read through the shared public URL; the seed runs every 30 minutes. 'fast'
  // keeps a CDN copy to 15 minutes, 'slow' would allow 75.
  '/api/infrastructure/v1/list-internet-connectivity': 'fast',
  '/api/infrastructure/v1/list-internet-ddos-attacks': 'slow',
  '/api/infrastructure/v1/list-internet-traffic-anomalies': 'slow',
  '/api/forecast/v1/get-forecast-scorecard': 'fast',
  '/api/safety/v1/get-toronto-safety': 'slow',

  '/api/unrest/v1/list-unrest-events': 'slow',
  '/api/cyber/v1/list-cyber-threats': 'static',
  '/api/conflict/v1/list-acled-events': 'slow',
  '/api/military/v1/get-theater-posture': 'slow',
  '/api/intelligence/v1/get-country-signal-observations': 'no-store',
  '/api/military/v1/get-defense-industrial-base': 'daily',
  '/api/infrastructure/v1/get-temporal-baseline': 'slow',
  '/api/aviation/v1/list-airport-delays': 'static',
  '/api/aviation/v1/get-airport-ops-summary': 'static',
  '/api/aviation/v1/list-airport-flights': 'static',
  '/api/aviation/v1/get-carrier-ops': 'slow',
  '/api/aviation/v1/get-flight-status': 'fast',
  '/api/aviation/v1/track-aircraft': 'no-store',
  '/api/aviation/v1/list-aircraft-emergencies': 'no-store',
  '/api/aviation/v1/search-flight-prices': 'medium',
  '/api/aviation/v1/search-google-flights': 'no-store',
  '/api/aviation/v1/search-google-dates': 'medium',
  '/api/aviation/v1/list-aviation-news': 'slow',
  '/api/market/v1/get-country-stock-index': 'slow',
  '/api/market/v1/get-price-history': 'static',

  '/api/natural/v1/list-natural-events': 'slow',
  '/api/wildfire/v1/list-fire-detections': 'static',
  '/api/maritime/v1/list-navigational-warnings': 'static',
  '/api/maritime/v1/list-ukmto-incidents': 'no-store',
  '/api/supply-chain/v1/get-china-corridor-control-towers': 'medium',
  '/api/supply-chain/v1/get-shipping-rates': 'daily',
  '/api/supply-chain/v1/list-pipelines': 'static',
  '/api/supply-chain/v1/get-pipeline-detail': 'static',
  '/api/supply-chain/v1/list-storage-facilities': 'static',
  '/api/supply-chain/v1/get-storage-facility-detail': 'static',
  '/api/supply-chain/v1/list-fuel-shortages': 'medium',
  '/api/supply-chain/v1/get-fuel-shortage-detail': 'medium',
  '/api/supply-chain/v1/list-energy-disruptions': 'medium',
  '/api/supply-chain/v1/get-hormuz-monitor': 'fast',
  '/api/economic/v1/get-fred-series': 'static',
  '/api/economic/v1/get-bls-series': 'daily',
  '/api/economic/v1/get-energy-prices': 'static',
  '/api/research/v1/list-arxiv-papers': 'static',
  '/api/research/v1/list-trending-repos': 'static',
  '/api/giving/v1/get-giving-summary': 'static',
  '/api/intelligence/v1/get-country-intel-brief': 'static',
  // The canonical Railway projection refreshes every 15 minutes. Keep the
  // public composition route's Vercel TTL (10m on fast) inside that cadence so
  // the seeder cannot keep re-publishing a two-hour-old medium-tier response.
  '/api/intelligence/v1/get-china-decision-signals': 'fast',
  '/api/intelligence/v1/get-gdelt-topic-timeline': 'medium',
  '/api/climate/v1/list-climate-anomalies': 'daily',
  '/api/climate/v1/list-climate-disasters': 'daily',
  '/api/climate/v1/get-co2-monitoring': 'daily',
  '/api/climate/v1/get-ocean-ice-data': 'daily',
  '/api/climate/v1/list-air-quality-data': 'fast',
  '/api/climate/v1/list-climate-news': 'slow',
  '/api/climate/v1/list-reservoir-levels': 'daily',
  '/api/sanctions/v1/list-sanctions-pressure': 'daily',
  '/api/sanctions/v1/lookup-sanction-entity': 'no-store',
  '/api/radiation/v1/list-radiation-observations': 'slow',
  '/api/thermal/v1/list-thermal-escalations': 'slow',
  '/api/research/v1/list-tech-events': 'daily',
  // Read through the shared public URL. 'daily' would keep a replaced report on
  // the CDN for up to 28 hours; 'slow' keeps it for 75 minutes.
  '/api/military/v1/get-usni-fleet-report': 'slow',
  '/api/military/v1/list-defense-patents': 'daily',
  '/api/conflict/v1/list-ucdp-events': 'daily',
  '/api/conflict/v1/get-humanitarian-summary': 'daily',
  '/api/conflict/v1/list-iran-events': 'slow',
  '/api/displacement/v1/get-displacement-summary': 'daily',
  '/api/displacement/v1/get-internal-displacement': 'slow',
  '/api/displacement/v1/get-cross-border-movements': 'daily',
  '/api/displacement/v1/get-population-exposure': 'daily',
  '/api/economic/v1/get-bis-policy-rates': 'daily',
  '/api/economic/v1/get-bis-exchange-rates': 'daily',
  '/api/economic/v1/get-bis-credit': 'daily',
  '/api/trade/v1/get-tariff-trends': 'daily',
  '/api/trade/v1/get-bilateral-tariff': 'daily',
  '/api/trade/v1/get-us-import-duty': 'daily',
  '/api/trade/v1/get-trade-flows': 'daily',
  '/api/trade/v1/get-trade-barriers': 'daily',
  '/api/trade/v1/get-trade-restrictions': 'daily',
  '/api/trade/v1/get-customs-revenue': 'daily',
  '/api/trade/v1/list-comtrade-flows': 'daily',
  '/api/trade/v1/get-monthly-sitc-trade': 'daily',
  '/api/economic/v1/list-world-bank-indicators': 'daily',
  '/api/economic/v1/get-energy-capacity': 'daily',
  '/api/economic/v1/list-grocery-basket-prices': 'daily',
  '/api/economic/v1/list-bigmac-prices': 'daily',
  '/api/economic/v1/list-fuel-prices': 'daily',
  '/api/economic/v1/get-fao-food-price-index': 'daily',
  '/api/economic/v1/get-food-prices': 'slow',
  '/api/economic/v1/get-crude-inventories': 'daily',
  '/api/economic/v1/get-nat-gas-storage': 'daily',
  '/api/economic/v1/get-eu-yield-curve': 'daily',
  // Daily macro seed. A miss returns unavailable:true, which the gateway
  // already keeps out of the shared cache.
  '/api/economic/v1/get-us-cpi-monthly': 'daily',
  '/api/economic/v1/get-us-treasury-par-yield-curve': 'daily',
  '/api/economic/v1/get-us-interest-rates': 'daily',
  '/api/economic/v1/get-world-cpi-monthly': 'daily',
  // Weekly seed of quarterly IMF/BIS sources. A miss returns unavailable:true.
  '/api/economic/v1/get-capital-flows': 'daily',
  // Daily yield-curve bundle. A miss returns unavailable:true, which the
  // gateway already keeps out of the shared cache.
  '/api/economic/v1/get-government-yield-curve': 'daily',
  '/api/supply-chain/v1/get-critical-minerals': 'daily',
  '/api/supply-chain/v1/get-mineral-production': 'daily',
  '/api/military/v1/get-aircraft-details': 'static',
  '/api/military/v1/get-wingbits-status': 'static',
  '/api/military/v1/get-wingbits-live-flight': 'no-store',

  '/api/military/v1/list-military-flights': 'slow',
  '/api/market/v1/list-etf-flows': 'slow',
  '/api/research/v1/list-hackernews-items': 'slow',
  '/api/intelligence/v1/get-country-risk': 'slow',
  '/api/intelligence/v1/get-country-history': 'no-store',
  // get-country-coverage is premium-gated via PREMIUM_RPC_PATHS, so the gateway
  // short-circuits to 'slow-browser' before consulting this map — same as
  // get-regional-snapshot below. This entry exists to satisfy the parity
  // contract in tests/route-cache-tier.test.mjs and to record the intended tier
  // if the endpoint ever stops being premium: `medium` rather than the sibling
  // `slow`, because the response can carry degraded=true and an hour of shared
  // edge cache would pin a transient upstream failure long after it healed.
  '/api/intelligence/v1/get-country-coverage': 'medium',
  '/api/intelligence/v1/get-risk-scores': 'slow',
  // Live, not slow: the relay publishes a BestTime reading every 15 min, and
  // an hour of CDN cache kept venues CLOSED long after they opened.
  '/api/intelligence/v1/get-pizzint-status': 'live',
  '/api/intelligence/v1/classify-event': 'static',
  '/api/intelligence/v1/search-gdelt-documents': 'slow',
  '/api/infrastructure/v1/get-cable-health': 'slow',
  '/api/positive-events/v1/list-positive-geo-events': 'slow',

  '/api/military/v1/list-military-bases': 'daily',
  '/api/economic/v1/get-macro-signals': 'medium',
  '/api/economic/v1/get-national-debt': 'daily',
  '/api/prediction/v1/list-prediction-markets': 'medium',
  '/api/forecast/v1/get-forecasts': 'medium',
  '/api/forecast/v1/get-simulation-package': 'slow',
  '/api/forecast/v1/get-simulation-outcome': 'slow',
  '/api/supply-chain/v1/get-chokepoint-status': 'fast',
  '/api/supply-chain/v1/get-chokepoint-history': 'slow',
  // Fast, not slow: the digest is rebuilt into Redis every 15 min, and a CDN
  // holding one body for an hour made the CDN the freshness floor.
  '/api/news/v1/list-feed-digest': 'fast',
  '/api/news/v1/list-country-headlines': 'fast',
  '/api/news/v1/list-media-perspective': 'fast',
  '/api/news/v1/list-news-pool': 'fast',
  '/api/incidents/v1/list-incidents': 'no-store',
  '/api/incidents/v1/list-incident-changes': 'no-store',
  '/api/incidents/v1/get-incident-coverage': 'fast',
  // Account-private: one user's delivered alerts must never enter a shared cache.
  '/api/news/v1/list-sent-alerts': 'no-store',
  // #9796: cached feed rows for a panel's enabled sources below the category cap.
  '/api/news/v1/list-source-items': 'fast',
  '/api/news/v1/list-label-changes': 'fast',
  // #9093 operator queue: never cached, it is gated by a secret header.
  '/api/news/v1/list-error-reports': 'no-store',
  // #9094: per-claim fact-check lookup; the CDN key includes the claim.
  '/api/news/v1/search-fact-checks': 'slow',
  // /verify claim search over the feed caches; the CDN key includes the claim.
  '/api/news/v1/search-claim-headlines': 'fast',
  // Cmd+K headline search. Never stored: an operator revocation is applied on
  // every request the handler answers, and a stored answer (the caller's own
  // browser kept one for five minutes, thirty on an error) would go on
  // listing the revoked article. The browser search source remembers answers
  // itself for backspacing.
  '/api/news/v1/search-headlines': 'no-store',
  '/api/news/v1/search-headline-archive': 'no-store',
  '/api/intelligence/v1/get-country-facts': 'daily',
  // The dashboard reads this through its shared public URL and the seed is hourly,
  // so 'fast' keeps a CDN copy to 15 minutes (30 while the origin fails); 'slow'
  // would allow 75 (180).
  '/api/intelligence/v1/list-security-advisories': 'fast',
  '/api/intelligence/v1/list-satellites': 'static',
  '/api/intelligence/v1/list-gps-interference': 'slow',
  '/api/intelligence/v1/list-cross-source-signals': 'medium',
  '/api/intelligence/v1/list-oref-alerts': 'fast',
  '/api/intelligence/v1/list-ukraine-alerts': 'no-store',
  '/api/intelligence/v1/list-telegram-feed': 'fast',
  '/api/intelligence/v1/list-x-feed': 'fast',
  '/api/intelligence/v1/get-company-enrichment': 'slow',
  '/api/intelligence/v1/list-company-signals': 'slow',
  '/api/intelligence/v1/search-sec-filings': 'medium',
  '/api/intelligence/v1/list-material-events': 'medium',
  '/api/news/v1/summarize-article-cache': 'slow',

  '/api/imagery/v1/search-imagery': 'static',
  '/api/orbital/v1/list-imaging-satellites': 'slow',
  // Premium-gated, so served private in practice; the tiers document intent.
  '/api/orbital/v1/get-point-passes': 'medium',
  '/api/orbital/v1/get-country-imagery-evidence': 'slow',
  '/api/orbital/v1/get-watched-site-imagery': 'slow',

  '/api/infrastructure/v1/list-temporal-anomalies': 'medium',
  '/api/infrastructure/v1/get-ip-geo': 'no-store',
  '/api/infrastructure/v1/reverse-geocode': 'slow',
  '/api/infrastructure/v1/search-place': 'slow',
  '/api/infrastructure/v1/get-bootstrap-data': 'no-store',
  '/api/webcam/v1/get-webcam-image': 'no-store',
  '/api/webcam/v1/list-webcams': 'no-store',

  '/api/consumer-prices/v1/get-consumer-price-overview': 'slow',
  '/api/consumer-prices/v1/get-consumer-price-basket-series': 'slow',
  '/api/consumer-prices/v1/list-consumer-price-categories': 'slow',
  '/api/consumer-prices/v1/list-consumer-price-movers': 'slow',
  '/api/consumer-prices/v1/list-retailer-price-spreads': 'slow',
  '/api/consumer-prices/v1/get-consumer-price-freshness': 'slow',

  '/api/aviation/v1/get-youtube-live-stream-info': 'fast',

  '/api/market/v1/list-earnings-calendar': 'slow',
  '/api/market/v1/get-cot-positioning': 'slow',
  '/api/market/v1/get-gold-intelligence': 'slow',
  '/api/market/v1/get-hyperliquid-flow': 'medium',
  '/api/market/v1/get-insider-transactions': 'slow',
  '/api/economic/v1/get-economic-calendar': 'slow',
  '/api/economic/v1/get-china-macro-snapshot': 'slow',
  '/api/economic/v1/get-china-activity-nowcast': 'medium',
  // Daily seed (#9722); the CDN key carries the country_code, region_id and kind filters.
  '/api/economic/v1/get-no2-activity': 'slow',
  '/api/intelligence/v1/list-market-implications': 'slow',
  '/api/intelligence/v1/list-wsb-tickers': 'no-store',
  '/api/economic/v1/get-ecb-fx-rates': 'slow',
  '/api/economic/v1/get-eurostat-country-data': 'slow',
  '/api/economic/v1/get-eu-gas-storage': 'slow',
  '/api/economic/v1/get-oil-stocks-analysis': 'static',
  '/api/economic/v1/get-oil-inventories': 'slow',
  '/api/economic/v1/get-energy-crisis-policies': 'static',
  '/api/economic/v1/list-global-tenders': 'medium',
  '/api/economic/v1/get-eu-fsi': 'slow',
  '/api/economic/v1/get-economic-stress': 'slow',
  '/api/supply-chain/v1/get-shipping-stress': 'medium',
  '/api/supply-chain/v1/get-country-chokepoint-index': 'slow-browser',
  '/api/supply-chain/v1/get-bypass-options': 'slow-browser',
  '/api/supply-chain/v1/get-country-cost-shock': 'slow-browser',
  '/api/supply-chain/v1/get-country-products': 'slow-browser',
  // These responses differ by caller redistribution rights. The gateway cache
  // key does not vary on session/API-key audience, so they must never be stored.
  '/api/supply-chain/v1/get-country-vulnerabilities': 'no-store',
  '/api/supply-chain/v1/get-chokepoint-dependencies': 'no-store',
  '/api/supply-chain/v1/list-vulnerability-rankings': 'no-store',
  '/api/supply-chain/v1/get-multi-sector-cost-shock': 'slow-browser',
  '/api/supply-chain/v1/get-sector-dependency': 'slow-browser',
  '/api/supply-chain/v1/get-route-explorer-lane': 'slow-browser',
  '/api/supply-chain/v1/get-route-impact': 'slow-browser',
  // Scenario engine: list-scenario-templates is a compile-time constant catalog;
  // daily tier gives browser max-age=3600 matching the legacy /api/scenario/v1/templates
  // endpoint header. get-scenario-status is premium-gated — gateway short-circuits
  // to 'slow-browser' but the entry is still required by tests/route-cache-tier.test.mjs.
  '/api/scenario/v1/list-scenario-templates': 'daily',
  '/api/scenario/v1/get-scenario-status': 'slow-browser',
  '/api/health/v1/list-disease-outbreaks': 'slow',
  '/api/health/v1/list-air-quality-alerts': 'fast',
  '/api/intelligence/v1/get-social-velocity': 'fast',
  '/api/intelligence/v1/get-country-energy-profile': 'slow',
  // Premium-gated; the gateway serves it as 'slow-browser' regardless.
  '/api/intelligence/v1/compute-energy-shock': 'slow-browser',
  '/api/intelligence/v1/get-country-port-activity': 'slow',
  // NOTE: get-regional-snapshot is premium-gated via PREMIUM_RPC_PATHS; the
  // gateway short-circuits to 'slow-browser' before consulting this map. The
  // entry below exists to satisfy the parity contract enforced by
  // tests/route-cache-tier.test.mjs (every generated GET route needs a tier)
  // and documents the intended tier if the endpoint ever becomes non-premium.
  '/api/intelligence/v1/get-regional-snapshot': 'slow',
  // get-regime-history is premium-gated same as get-regional-snapshot; this
  // entry is required by tests/route-cache-tier.test.mjs even though the
  // gateway short-circuits premium paths to slow-browser.
  '/api/intelligence/v1/get-regime-history': 'slow',
  // get-regional-brief is premium-gated; slow-browser in practice, slow entry for route-parity.
  '/api/intelligence/v1/get-regional-brief': 'slow',
  // Historical intelligence memory (#5694) — the timeline is a generated GET
  // and therefore requires an explicit gateway cache tier. The two semantic
  // reads are POSTs and cache successful results inside their handlers.
  '/api/intelligence/v1/get-intel-timeline': 'slow',
  '/api/resilience/v1/get-resilience-score': 'slow',
  '/api/resilience/v1/get-resilience-indicators': 'slow',
  '/api/resilience/v1/get-resilience-ranking': 'slow',
  '/api/resilience/v1/get-food-stocks': 'slow',
  '/api/resilience/v1/get-demographics-capability': 'slow',
  '/api/resilience/v1/get-runtime-manifest': 'no-store',
  '/api/scorecard/v1/get-five-factor-scorecard': 'slow',
  '/api/scorecard/v1/list-five-factor-scorecards': 'slow',
  '/api/scorecard/v1/get-bloc-scorecard': 'slow',

  // Partner-facing shipping/v2. route-intelligence is premium-gated; gateway
  // short-circuits to slow-browser. Entry required by tests/route-cache-tier.test.mjs.
  '/api/v2/shipping/route-intelligence': 'slow-browser',
  // GET /webhooks lists caller's webhooks — premium-gated; short-circuited to
  // slow-browser. Entry required by tests/route-cache-tier.test.mjs.
  '/api/v2/shipping/webhooks': 'slow-browser',

  // Company Monitoring is account-private and remains unrouted until #6003.
  // Keep every generated read no-store so future activation cannot inherit a
  // shared CDN tier before its account isolation is proven end to end.
  '/api/company-monitoring/v1/get-company-coverage': 'no-store',
  '/api/company-monitoring/v1/get-company-material-event': 'no-store',
  '/api/company-monitoring/v1/get-company-monitoring-status': 'no-store',
  '/api/company-monitoring/v1/list-company-event-changes': 'no-store',
  '/api/company-monitoring/v1/list-company-event-impacts': 'no-store',
  '/api/company-monitoring/v1/list-monitored-companies': 'no-store',

  '/api/investigations/v1/list-investigations': 'fast',
  '/api/investigations/v1/get-investigation': 'fast',
  '/api/investigations/v1/list-zero-day-sensors': 'fast',
  '/api/investigations/v1/get-sensor-health': 'fast',
  '/api/investigations/v1/get-investigation-user-state': 'no-store',
};

import { PREMIUM_RPC_PATHS } from '../src/shared/premium-paths';

/**
 * Routes that answer with one account's private data, read by the user id the
 * gateway stamps on the request.
 *
 * On these routes only a verified Clerk session is the account. A `wm_` key is
 * never looked up, so it can never select whose data is read:
 *   - A desktop that stores user A's key while user B is signed in forwards
 *     both credentials. B gets B's data, on B's own entitlement.
 *   - The same desktop forwards no bearer for a signed-in user who is not Pro,
 *     and none while a session token is slow to load. That request is key-only
 *     and indistinguishable from an API client's, so a key alone is refused.
 *
 * Every other route keeps the rule that a valid `wm_` key outranks the bearer.
 *
 * Each path here must be tier-gated (ENDPOINT_ENTITLEMENTS): only a tier gate
 * resolves the session and lets it stand in for a key.
 * server/__tests__/gateway-list-sent-alerts.test.ts fails for one that is not.
 * Give it `no-store` in RPC_CACHE_TIER as well.
 */
export const ACCOUNT_PRIVATE_RPC_PATHS = new Set<string>([
  '/api/news/v1/list-sent-alerts',
  '/api/investigations/v1/subscribe-investigation-tripwire',
  '/api/investigations/v1/vote-investigation',
  '/api/investigations/v1/pin-investigation',
  '/api/investigations/v1/get-investigation-user-state',
]);
const ACCOUNT_PRIVATE_SESSION_ERROR = 'Sign in to read account data; an API key cannot select the account';

export const PUBLIC_NO_AUTH_RPC_PATHS = new Set<string>([
  '/api/scorecard/v1/get-five-factor-scorecard',
  '/api/scorecard/v1/get-bloc-scorecard',
  '/api/scorecard/v1/list-five-factor-scorecards',
  '/api/intelligence/v1/get-china-decision-signals',
  '/api/resilience/v1/get-runtime-manifest',
  // Lead-capture RPCs serve ANONYMOUS prospects by definition: the /pro
  // marketing page contact form and the waitlist/desktop signup both POST
  // without a wms_ session or API key (see pro-test/src/App.tsx onSubmit and
  // src/services/runtime.ts isKeyFreeApiTarget). A freely-mintable anonymous
  // session token would add zero abuse protection here — the real gates live
  // in the handlers: server-side Turnstile (fails closed in production),
  // honeypot, free-email-domain rejection, per-IP endpoint rate limits
  // (server/_shared/rate-limit.ts: 3/h and 5/h), and the Convex per-email
  // throttle. Pinned by tests/leads-gateway-public.test.mts.
  '/api/leads/v1/submit-contact',
  '/api/leads/v1/register-interest',
  // #9093 "Report an error": readers report without an account by design. The
  // gates are the handler's honeypot and validation, a fail-closed per-IP
  // endpoint limit (server/_shared/rate-limit.ts), and a bounded review queue
  // that refuses rather than evicts, with a per-network share cap so one /48
  // or /24 cannot fill it. Reports are never applied automatically.
  '/api/news/v1/submit-error-report',
  // #8721 agent feedback: agents without a key are the reporters we most want
  // (threat model Decision 1), so REST callers are always anonymous. Gates:
  // the 24 KB body cap, the outer per-IP endpoint limit, and
  // admitFeedbackReport's fail-closed buckets. Reports are never acted on
  // automatically.
  '/api/feedback/v1/submit-report',
  // #9093 /trust page: public label history and today's counts. Read-only,
  // public coverage metadata; a visitor who lands on /trust directly has no
  // session cookie. Bounded by a per-IP endpoint limit and the 'fast' CDN tier.
  '/api/news/v1/list-label-changes',
  // #9093 operator review. The gate is TRUST_REVIEW_SECRET, checked in the
  // handler (X-Trust-Review-Key, constant-time): unset → every call is 401.
  // A browser session would add nothing an operator secret does not already
  // prove, and the standalone review page has none. Fail-closed per-IP limits
  // bound guessing; list-error-reports is no-store.
  '/api/news/v1/list-error-reports',
  '/api/news/v1/review-error-report',
  // #9094 /verify: published fact-checks for a claim, cited with attribution.
  // Free like /verify (owner decision), which needs no account; bounded by a
  // fail-closed per-IP limit and a day-long per-claim cache of the upstream.
  '/api/news/v1/search-fact-checks',
  // /verify: the fresh headlines that share a claim's words, read from the
  // RSS caches the digest already writes (no publisher fetch). Free like
  // /verify; bounded by a per-IP limit and the 'fast' CDN tier.
  '/api/news/v1/search-claim-headlines',
  // #11763 /verify physical verification: public like /verify alongside
  // search-claim-headlines and search-fact-checks; bounded by fail-closed
  // per-IP rate limits, per-sensor timeouts, and no-store when degraded.
  '/api/news/v1/verify-claim-physical',
  // Living investigations read-only public index, detail, and sanitized sensor telemetry.
  '/api/investigations/v1/list-investigations',
  '/api/investigations/v1/get-investigation',
  '/api/investigations/v1/list-zero-day-sensors',
  '/api/investigations/v1/get-sensor-health',
]);

// Cacheable, non-premium RPC endpoints the Railway relay periodically warm-pings
// to keep their compute caches hot (so the first real user request isn't a cold
// miss). These require a browser session token or an API key in normal traffic;
// the relay is a trusted internal service with neither, so it authenticates as
// itself via WORLDMONITOR_RELAY_KEY (validated below in isRelayWarmPingRequest).
//
// Least privilege: WORLDMONITOR_RELAY_KEY is a DEDICATED relay↔gateway secret —
// it does NOT need to be (and should not be) a WORLDMONITOR_VALID_KEYS enterprise
// key. It unlocks ONLY a cache-warm on these specific free endpoints — exactly
// what any session holder could already trigger — so the blast radius of the
// secret is a recompute on public data: no premium access, no entitlement bypass
// beyond anonymous-equivalent. Mirrors the isResilienceRankingSeedRefreshRequest
// internal-auth path below.
export const RELAY_WARM_PING_PATHS = new Set<string>([
  '/api/infrastructure/v1/list-service-statuses',
  '/api/infrastructure/v1/get-cable-health',
  '/api/infrastructure/v1/list-temporal-anomalies',
  '/api/intelligence/v1/get-risk-scores',
  '/api/supply-chain/v1/get-chokepoint-status',
  // Classify reads the same public digest a session holder can already trigger
  // so self-host / Railway can send WORLDMONITOR_RELAY_KEY instead of an
  // enterprise key (#7437).
  '/api/news/v1/list-feed-digest',
]);

/**
 * Creates a Vercel Edge handler for a single domain's routes.
 *
 * Applies the full gateway pipeline: origin check → CORS → OPTIONS preflight →
 * API key → rate limit → route match (with POST→GET compat) → execute → cache headers.
 */
export type GatewayCtx = { waitUntil: (p: Promise<unknown>) => void };

const POST_TO_GET_MAX_BODY_BYTES = 1_048_576;
const POST_TO_GET_MAX_ARRAY_VALUES_PER_KEY = 200;

export const REQUIRED_BBOX_QUERY_PARAMS = ['sw_lat', 'sw_lon', 'ne_lat', 'ne_lon'] as const;

// Issue #4595 is scoped to military RPCs whose handlers require bbox.
// Other bbox-capable RPCs support lookup/global modes and must not emit this diagnostic.
export const REQUIRED_BBOX_RPC_PATHS = [
  '/api/military/v1/list-military-bases',
  '/api/military/v1/list-military-flights',
] as const;

const REQUIRED_BBOX_RPC_PATH_SET = new Set<string>(REQUIRED_BBOX_RPC_PATHS);
const MILITARY_BBOX_DIAGNOSTIC_PATH_SET = new Set<string>(REQUIRED_BBOX_RPC_PATHS);

function isPostToGetCompatibleBodySize(headers: Headers): boolean {
  const rawContentLength = headers.get('Content-Length');
  if (rawContentLength === null || !/^\d+$/.test(rawContentLength)) return false;

  const contentLength = Number(rawContentLength);
  return Number.isSafeInteger(contentLength) && contentLength < POST_TO_GET_MAX_BODY_BYTES;
}

type PostToGetScalar = string | number | boolean;

function isPostToGetScalar(value: unknown): value is PostToGetScalar {
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';
}

function isPostToGetPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

type PostToGetCompatField =
  | { kind: 'scalar'; name: string; value: string }
  | { kind: 'array'; name: string; values: string[] };

type PostToGetCompatParse =
  | { status: 'ok'; fields: PostToGetCompatField[] }
  | { status: 'too_large' }
  | { status: 'malformed_json' }
  | { status: 'unsupported_body' }
  | { status: 'unsupported_value'; parameter: string }
  | { status: 'oversized_array'; parameter: string };

/**
 * Decode a legacy POST body into GET query fields.
 *
 * Empty / whitespace-only bodies stay on the silent GET fallback for stale
 * clients that POST with no payload. Any other body is all-or-nothing: a
 * JSON object of scalars and scalar arrays becomes query parameters; mixed
 * or nested values, non-object JSON, and malformed JSON return 400 without
 * applying a partial translation. Compatibility-body errors are only
 * returned when a GET handler exists for the path; unknown routes still
 * 404/405. Body-read failures return 400. The 1 MB byte cap and
 * 200-values-per-key cap from #3550 still bound expansion cost.
 */
const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder();
const CACHE_TIER_OVERRIDE_ENV_KEY_CACHE = new Map<string, string>();

function getCacheTierOverrideEnvKey(pathname: string): string {
  let envKey = CACHE_TIER_OVERRIDE_ENV_KEY_CACHE.get(pathname);
  if (envKey === undefined) {
    const slashIdx = pathname.lastIndexOf('/');
    const rpcName = slashIdx === -1 ? pathname : pathname.slice(slashIdx + 1);
    envKey = `CACHE_TIER_OVERRIDE_${rpcName.replace(/-/g, '_').toUpperCase()}`;
    if (CACHE_TIER_OVERRIDE_ENV_KEY_CACHE.size < 512) {
      CACHE_TIER_OVERRIDE_ENV_KEY_CACHE.set(pathname, envKey);
    }
  }
  return envKey;
}

function setHeadersFromRecord(target: Headers, source: Record<string, string>): void {
  for (const key in source) {
    if (Object.prototype.hasOwnProperty.call(source, key)) {
      target.set(key, source[key]!);
    }
  }
}

function parsePostToGetCompatBody(bodyText: string): PostToGetCompatParse {
  if (
    bodyText.length * 3 >= POST_TO_GET_MAX_BODY_BYTES &&
    UTF8_ENCODER.encode(bodyText).byteLength >= POST_TO_GET_MAX_BODY_BYTES
  ) {
    return { status: 'too_large' };
  }
  if (bodyText.trim().length === 0) {
    return { status: 'ok', fields: [] };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    return { status: 'malformed_json' };
  }

  if (!isPostToGetPlainObject(parsed)) {
    return { status: 'unsupported_body' };
  }

  const fields: PostToGetCompatField[] = [];
  for (const [name, value] of Object.entries(parsed)) {
    if (Array.isArray(value)) {
      if (value.length > POST_TO_GET_MAX_ARRAY_VALUES_PER_KEY) {
        return { status: 'oversized_array', parameter: name };
      }
      const values: string[] = [];
      for (const item of value) {
        if (!isPostToGetScalar(item)) {
          return { status: 'unsupported_value', parameter: name };
        }
        values.push(String(item));
      }
      fields.push({ kind: 'array', name, values });
      continue;
    }
    if (isPostToGetScalar(value)) {
      fields.push({ kind: 'scalar', name, value: String(value) });
      continue;
    }
    return { status: 'unsupported_value', parameter: name };
  }
  return { status: 'ok', fields };
}

function applyPostToGetCompatFields(searchParams: URLSearchParams, fields: PostToGetCompatField[]): void {
  for (const field of fields) {
    if (field.kind === 'scalar') {
      searchParams.set(field.name, field.value);
      continue;
    }
    for (const value of field.values) {
      searchParams.append(field.name, value);
    }
  }
}

// The REST API spells the country query parameter `countryCode` on some routes
// and `country_code` on others (#12657). Each generated route reads only its
// own spelling, so a caller using the other one got a 400 on camelCase routes
// and a silent empty 200 on snake_case routes. When only one spelling is
// present, copy it to the other; a route reads whichever one it declares. When
// both are present the request is left alone, so the documented one wins.
const COUNTRY_CODE_QUERY_ALIASES = ['countryCode', 'country_code'] as const;

// Applied only to the request handed to the route handler, after rate limits,
// sub-request admission and idempotency have read the caller's own URL: a
// prepaid batch admission is bound to the exact query the caller sent.
export function withCountryCodeQueryAlias(request: Request): Request {
  if (request.method !== 'GET' && request.method !== 'HEAD') return request;
  const qIdx = request.url.indexOf('?');
  if (qIdx === -1) return request;
  if (
    request.url.indexOf('countryCode', qIdx) === -1 &&
    request.url.indexOf('country_code', qIdx) === -1 &&
    request.url.indexOf('%', qIdx) === -1
  ) {
    return request;
  }
  const url = new URL(request.url);
  if (!mirrorCountryCodeQueryAlias(url)) return request;
  return new Request(url.toString(), { method: request.method, headers: request.headers, signal: request.signal });
}

export function mirrorCountryCodeQueryAlias(url: URL): boolean {
  const [camel, snake] = COUNTRY_CODE_QUERY_ALIASES;
  const hasCamel = url.searchParams.has(camel);
  const hasSnake = url.searchParams.has(snake);
  if (hasCamel === hasSnake) return false;
  const [from, to] = hasCamel ? [camel, snake] : [snake, camel];
  url.searchParams.set(to, url.searchParams.get(from) ?? '');
  return true;
}

function postToGetCompatErrorBody(parsed: Exclude<PostToGetCompatParse, { status: 'ok' }>): Record<string, unknown> {
  if (parsed.status === 'too_large') return { error: 'malformed_request' };
  if (parsed.status === 'malformed_json') return { error: 'Invalid JSON body for POST compatibility' };
  if (parsed.status === 'unsupported_body') return { error: 'Unsupported POST compatibility body' };
  if (parsed.status === 'oversized_array') {
    return {
      error: 'Too many values for POST compatibility parameter',
      parameter: parsed.parameter,
      maxValues: POST_TO_GET_MAX_ARRAY_VALUES_PER_KEY,
    };
  }
  return {
    error: 'Unsupported value for POST compatibility parameter',
    parameter: parsed.parameter,
  };
}

function getRequiredBboxQueryProblems(searchParams: URLSearchParams): { missing: string[]; invalid: string[]; allZero: boolean } {
  const absent: string[] = [];
  const invalid: string[] = [];
  const values: number[] = [];

  for (const param of REQUIRED_BBOX_QUERY_PARAMS) {
    const raw = searchParams.get(param);
    if (raw == null) {
      absent.push(param);
      continue;
    }
    if (raw.trim() === '') {
      invalid.push(param);
      continue;
    }
    const value = Number(raw);
    if (!Number.isFinite(value)) {
      invalid.push(param);
      continue;
    }
    values.push(value);
  }

  const missing = absent.length === REQUIRED_BBOX_QUERY_PARAMS.length ? [...REQUIRED_BBOX_QUERY_PARAMS] : [];
  return {
    missing,
    invalid,
    allZero: absent.length === 0 && invalid.length === 0 && values.every((value) => value === 0),
  };
}

type RequiredBboxDiagnostic = {
  status: 'missing' | 'invalid';
  missing: string[];
  invalid: string[];
};

function getRequiredBboxDiagnostic(request: Request, pathname: string): RequiredBboxDiagnostic | null {
  if (!REQUIRED_BBOX_RPC_PATH_SET.has(pathname)) return null;

  const { searchParams } = new URL(request.url);
  const { missing, invalid, allZero } = getRequiredBboxQueryProblems(searchParams);
  if (missing.length === 0 && invalid.length === 0 && !allZero) return null;

  return {
    status: missing.length > 0 ? 'missing' : 'invalid',
    missing,
    invalid: allZero ? [...REQUIRED_BBOX_QUERY_PARAMS] : invalid,
  };
}

function attachRequiredBboxDiagnosticHeaders(
  headers: Headers,
  pathname: string,
  diagnostic: RequiredBboxDiagnostic | null,
): void {
  if (!diagnostic) return;
  headers.set('X-WorldMonitor-Bbox', diagnostic.status);
  if (diagnostic.missing.length > 0) headers.set('X-WorldMonitor-Bbox-Missing', diagnostic.missing.join(','));
  if (diagnostic.invalid.length > 0) headers.set('X-WorldMonitor-Bbox-Invalid', diagnostic.invalid.join(','));
  if (MILITARY_BBOX_DIAGNOSTIC_PATH_SET.has(pathname)) {
    // Issue #4595 explicitly requested the military alias; keep it as a stable consumer affordance.
    headers.set('X-Military-Bbox', diagnostic.status);
  }
}

// `TRUSTED_USER_ID_HEADER` (a.k.a. `x-user-id`) and
// `TRUSTED_RATE_LIMIT_PRINCIPAL_HEADER` are gateway-internal: the gateway is
// the ONLY layer permitted to set them, and each must reflect an
// authenticated principal. Inbound client copies are stripped at handler
// entry (see stripClientTrustedHeaders); the authenticated user id is re-
// injected after Clerk / wm_ user-key / legacy bearer auth via
// withAuthenticatedUserId, and the rate-limit principal is stamped once all
// auth has resolved (see withTrustedRateLimitPrincipal).
//
// The sub-request header remains untrusted until its one-use Redis admission
// is consumed. Presence alone never bypasses a gateway limit.
function cloneRequestWithHeaders(request: Request, headers: Headers): Request {
  return new Request(request, { headers });
}

function stripClientTrustedHeaders(request: Request): Request {
  if (
    !request.headers.has(TRUSTED_USER_ID_HEADER) &&
    !request.headers.has(TRUSTED_RATE_LIMIT_PRINCIPAL_HEADER)
  ) {
    return request;
  }
  const headers = new Headers(request.headers);
  headers.delete(TRUSTED_USER_ID_HEADER);
  headers.delete(TRUSTED_RATE_LIMIT_PRINCIPAL_HEADER);
  return cloneRequestWithHeaders(request, headers);
}

function withAuthenticatedUserId(request: Request, userId: string): Request {
  const headers = new Headers(request.headers);
  headers.set(TRUSTED_USER_ID_HEADER, userId);
  return cloneRequestWithHeaders(request, headers);
}

// Stamped after auth resolution with the principal the gateway itself charged,
// so a handler that re-dispatches sub-requests (the batch fan-out) charges the
// same bucket a direct call would instead of guessing from raw credentials.
function withTrustedRateLimitPrincipal(
  request: Request,
  userId: string,
  scope: 'session' | 'api_key',
): Request {
  const headers = new Headers(request.headers);
  headers.set(
    TRUSTED_RATE_LIMIT_PRINCIPAL_HEADER,
    formatTrustedRateLimitPrincipal(userId, scope),
  );
  return cloneRequestWithHeaders(request, headers);
}

function normalizeAuthError(error: string | undefined): string {
  if (!error || error === USER_API_KEY_GATEWAY_VALIDATION_ERROR) return 'Invalid API key';
  return error;
}

// Overloads make the challenge impossible to forget: a 401 must pass the
// request, a 403 must not (it is an authenticated denial and carries none).
function createGatewayAuthErrorResponse(
  status: 403,
  error: string | undefined,
  corsHeaders: Record<string, string>,
): Response;
function createGatewayAuthErrorResponse(
  status: 401,
  error: string | undefined,
  corsHeaders: Record<string, string>,
  request: Request,
): Response;
function createGatewayAuthErrorResponse(
  status: 401 | 403,
  error: string | undefined,
  corsHeaders: Record<string, string>,
  request?: Request,
): Response {
  return new Response(JSON.stringify({ error: normalizeAuthError(error) }), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      ...corsHeaders,
      Link: DEPRECATION_POLICY_LINK,
      // Advertise REST API-key setup, not MCP's incompatible OAuth flow.
      // Authenticated denials (403) carry no challenge.
      ...(status === 401 && request ? { 'WWW-Authenticate': apiKeyChallenge(request) } : {}),
    },
  });
}

const GATEWAY_DIRECT_LLM_QUOTA_METHODS: Record<string, string> = {
  '/api/intelligence/v1/classify-event': 'GET',
  '/api/intelligence/v1/deduct-situation': 'POST',
  '/api/intelligence/v1/get-country-intel-brief': 'GET',
  '/api/market/v1/analyze-stock': 'GET',
  '/api/news/v1/summarize-article': 'POST',
};

const COUNTRY_INTEL_BRIEF_PATH = '/api/intelligence/v1/get-country-intel-brief';

// A direct-LLM reservation that dispatch() has charged but not yet settled,
// keyed by the request it was charged for. dispatch() releases it itself on
// every unserved outcome it can see; this map exists for the one it cannot:
// a throw after the handler returned (a rejecting response body stream, a
// failed response construction), which leaves dispatch() without a return
// value and the platform answering 500. The outer handler drains it on a
// rejected dispatch and releases the slot there.
const pendingDirectLlmReservations = new WeakMap<Request, () => Promise<void>>();
// Same contract for the daily request meter: nothing served, nothing billed.
const pendingDailyMeterReleases = new WeakMap<Request, () => Promise<void>>();

function methodForGetEquivalentPolicy(method: string): string {
  return method === 'HEAD' ? 'GET' : method;
}

async function shouldReserveGatewayDirectLlmQuota(request: Request, pathname: string): Promise<boolean> {
  if (!DIRECT_LLM_GATEWAY_QUOTA_PATHS.has(pathname)) return false;
  if (GATEWAY_DIRECT_LLM_QUOTA_METHODS[pathname] !== methodForGetEquivalentPolicy(request.method)) return false;
  if (pathname !== '/api/news/v1/summarize-article') return true;

  const contentLength = Number(request.headers.get('Content-Length') ?? '0');
  if (Number.isFinite(contentLength) && contentLength >= POST_TO_GET_MAX_BODY_BYTES) {
    return true;
  }
  try {
    const body = await request.clone().json() as { mode?: unknown };
    return body.mode !== 'translate';
  } catch {
    // Malformed summarize requests cannot reach provider spend; let the handler
    // return the established validation error without charging quota.
    return false;
  }
}

function createDirectLlmQuotaFailureResponse(
  reservation: Awaited<ReturnType<typeof reserveDirectLlmQuota>>,
  corsHeaders: Record<string, string>,
): Response {
  if (reservation.ok) {
    throw new Error('createDirectLlmQuotaFailureResponse called for successful reservation');
  }

  if (reservation.reason === 'cap-exceeded') {
    return new Response(JSON.stringify({
      error: 'Direct LLM daily quota exceeded',
      limit: reservation.floor ?? DIRECT_LLM_DAILY_QUOTA_LIMIT,
      resetsAt: 'next UTC midnight',
    }), {
      status: 429,
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
        'Retry-After': String(reservation.retryAfterSec),
        ...corsHeaders,
      },
    });
  }

  return new Response(JSON.stringify({ error: 'Direct LLM quota unavailable' }), {
    status: 503,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      'Retry-After': String(reservation.retryAfterSec),
      ...corsHeaders,
    },
  });
}

function markAuthErrorNoStore(response: Response): Response {
  response.headers.set('Cache-Control', 'no-store');
  response.headers.delete('CDN-Cache-Control');
  response.headers.delete('Vercel-CDN-Cache-Control');
  return response;
}

/**
 * Every request header the gateway or a sibling auth path treats as a
 * credential (#8400). `hasCredentialBearingHeader` consumes this list so a
 * new credential header cannot be added without appearing in the cache-tier
 * guard. `mcp-internal-hmac.ts` service-auth headers export their own
 * constants and stay OUT: their verification is route-scoped (the
 * internal-MCP pre-check) rather than consumed as a bearer by an auth path — per-principal
 * bodies behind those MUST be no-store at the handler instead of relying on
 * this audience overwrite.
 *
 * Exported so a divergence test can pin the list against the auth-path
 * readers. When adding an entry here, extend the pinned literal in
 * server/__tests__/gateway-credential-headers.test.ts.
 */
export const CREDENTIAL_BEARING_HEADERS = [
  'Authorization',
  'X-WorldMonitor-Key',
  'X-Api-Key',
  // Widget tester keys (validated in api/widget-agent.ts:273-274). Both are
  // per-principal credentials like the operator keys above: X-Widget-Key
  // unlocks basic, X-Pro-Key unlocks Pro-tier generation.
  'X-Widget-Key',
  'X-Pro-Key',
  'Cookie',
] as const;

// The only caller headers a `.md` twin's in-process sibling request carries:
// the network identity the rate limiters and usage telemetry key on, and the
// Origin the CORS allowlist checks. Credentials (CREDENTIAL_BEARING_HEADERS)
// and gateway-internal markers are deliberately absent.
const MARKDOWN_TWIN_CALLER_HEADERS = [
  'x-real-ip',
  'x-vercel-forwarded-for',
  'cf-connecting-ip',
  'x-wm-edge-proof',
  'origin',
] as const;

export function hasCredentialBearingHeader(request: Request): boolean {
  return CREDENTIAL_BEARING_HEADERS.some((header) => Boolean(request.headers.get(header)));
}

// Only bounded reads. Military viewports write to Redis, so they wait. The
// handler may apply a time cutoff before admission, so a route with one belongs
// here only if callers may already reuse its answer for longer than the limit
// check takes (natural events, max-age=300). PizzINT's full status is no-store,
// so it checks its source deadline after admission. Calls that arrive before a
// denial is known have already started their read, so a large read belongs here
// only if instances reuse it (ACLED, UCDP). Displacement (120 KB) and commodity
// quotes (58 KB) read Redis on every call and stay out.
const GLOBAL_RATE_LIMIT_OVERLAP_PATHS = new Set([
  '/api/news/v1/list-source-items',
  '/api/conflict/v1/list-acled-events',
  '/api/conflict/v1/list-ucdp-events',
  '/api/unrest/v1/list-unrest-events',
  '/api/military/v1/get-usni-fleet-report',
  '/api/military/v1/get-theater-posture',
  '/api/natural/v1/list-natural-events',
]);

// Bounded per-isolate memo of accounts currently denied by the per-account burst
// or daily limiter, mirroring isGlobalRateLimitDenialKnown so denied accounts do
// not run speculative handler reads until their rate-limit window resets.
const API_KEY_DENIAL_MEMO_MAX = 512;
const apiKeyRateLimitDenialUntil = new Map<string, number>();

function isApiKeyRateLimitDenialKnown(identity: string, now = Date.now()): boolean {
  const until = apiKeyRateLimitDenialUntil.get(identity);
  if (until === undefined) return false;
  if (until <= now) {
    apiKeyRateLimitDenialUntil.delete(identity);
    return false;
  }
  return true;
}

function recordApiKeyRateLimitDenial(identity: string, resetMs: number, now = Date.now()): void {
  if (!Number.isFinite(resetMs) || resetMs <= now) return;
  const existing = apiKeyRateLimitDenialUntil.get(identity);
  const nextUntil = existing !== undefined ? Math.max(existing, resetMs) : resetMs;
  apiKeyRateLimitDenialUntil.delete(identity);
  apiKeyRateLimitDenialUntil.set(identity, nextUntil);
  if (apiKeyRateLimitDenialUntil.size > API_KEY_DENIAL_MEMO_MAX) {
    for (const [k, v] of apiKeyRateLimitDenialUntil) {
      if (v <= now) apiKeyRateLimitDenialUntil.delete(k);
    }
    for (const k of apiKeyRateLimitDenialUntil.keys()) {
      if (apiKeyRateLimitDenialUntil.size <= API_KEY_DENIAL_MEMO_MAX) break;
      apiKeyRateLimitDenialUntil.delete(k);
    }
  }
}

function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 1 && value.charCodeAt(end - 1) === 47) end -= 1;
  return end === value.length ? value : value.slice(0, end);
}

async function isResilienceRankingSeedRefreshRequest(request: Request, pathname: string): Promise<boolean> {
  if (pathname !== '/api/resilience/v1/get-resilience-ranking') return false;
  const expected = process.env.WORLDMONITOR_SEED_REFRESH_KEY?.trim() ?? '';
  if (!expected) return false;
  try {
    const url = new URL(request.url);
    if (url.searchParams.get('refresh') !== '1') return false;
  } catch {
    return false;
  }
  const candidate = request.headers.get('X-WorldMonitor-Key') ?? '';
  return timingSafeEqual(candidate, expected);
}

// Authenticate a relay warm-ping as a trusted internal caller. True only when
// the path is an explicit warm-ping target AND the request carries the dedicated
// relay secret in X-WorldMonitor-Key (timing-safe compared). Returns false when
// the secret is unset so a misconfigured deploy fails CLOSED (no bypass) rather
// than silently opening these paths. Mirrors isResilienceRankingSeedRefreshRequest.
export async function isRelayWarmPingRequest(request: Request, pathname: string): Promise<boolean> {
  if (!RELAY_WARM_PING_PATHS.has(pathname)) return false;
  const expected = process.env.WORLDMONITOR_RELAY_KEY?.trim() ?? '';
  if (!expected) return false;
  const candidate = request.headers.get('X-WorldMonitor-Key') ?? '';
  return timingSafeEqual(candidate, expected);
}

function assertProMcpGatewayHmacConfig(): void {
  const proGrantSecret = process.env.MCP_PRO_GRANT_HMAC_SECRET?.trim() ?? '';
  const internalSecret = process.env.MCP_INTERNAL_HMAC_SECRET?.trim() ?? '';
  if (proGrantSecret && !internalSecret) {
    throw new Error('MCP_INTERNAL_HMAC_SECRET must be configured when MCP_PRO_GRANT_HMAC_SECRET is set');
  }
}

export function createDomainGateway(
  routes: RouteDescriptor[],
): (req: Request, ctx?: GatewayCtx) => Promise<Response> {
  assertProMcpGatewayHmacConfig();
  const router = createRouter(routes);

  async function dispatch(originalRequest: Request, ctx?: GatewayCtx): Promise<Response> {
    const originalUrl = new URL(originalRequest.url);
    const originalPathname = originalUrl.pathname;

    // Vercel resolves versioned API paths such as
    // `/api/forecast/v1/get-forecast-scorecard.md` to the more-specific
    // `api/<domain>/v1/[rpc].ts` function before the root API catch-all, so
    // every dynamic domain gateway serves the site-wide `.md` twin contract
    // here without a broad rewrite that would shadow the real endpoints
    // (#4724). The sibling is dispatched back through this gateway in-process,
    // so origin, auth and both rate limiters run exactly as on a direct call.
    if (
      originalPathname.startsWith('/api/') &&
      isMarkdownTwinPath(originalPathname) &&
      (originalRequest.method === 'GET' || originalRequest.method === 'HEAD')
    ) {
      return serveMarkdownTwin(originalRequest, originalPathname, ctx);
    }

    let request = stripClientTrustedHeaders(originalRequest);
    const rawPathname = originalPathname;
    const pathname = stripTrailingSlashes(rawPathname);
    const t0 = Date.now();

    // Usage-telemetry identity inputs — accumulated as gateway auth resolution progresses.
    // Read at every return point; null/0 defaults are valid for early returns.
    //
    // x-widget-key is intentionally NOT trusted here: a header is attacker-
    // controllable, and emitting it as `customer_id` would let unauthenticated
    // callers poison per-customer dashboards (per koala #3403 review). We only
    // populate `widgetKey` after validating it against the configured
    // WIDGET_AGENT_KEY — same check used in api/widget-agent.ts.
    const rawWidgetKey = request.headers.get('x-widget-key') ?? null;
    const widgetAgentKey = process.env.WIDGET_AGENT_KEY ?? '';
    const validatedWidgetKey =
      await timingSafeEqualSecret(rawWidgetKey, widgetAgentKey) ? rawWidgetKey : null;
    const usage: UsageIdentityInput = {
      sessionUserId: null,
      isUserApiKey: false,
      enterpriseApiKey: null,
      widgetKey: validatedWidgetKey,
      clerkOrgId: null,
      userApiKeyCustomerRef: null,
      tier: null,
      planKey: null,
    };
    function recordUsageEntitlement(ent: CachedEntitlements | null): void {
      if (!ent) return;
      // The synthesized verification marker is not an answer about this
      // caller's plan — it is free-SHAPED so the gates deny, nothing more.
      // Copying its tier-0/'free' fields into usage telemetry would durably
      // label unverifiable paying callers as free in Axiom, and it would do so
      // precisely during the outage window this data exists to diagnose. Leave
      // both fields null, which is what an unanswered lookup used to record
      // back when this state arrived as a null (#5619 follow-up).
      if (ent.verificationUnavailable) return;
      usage.tier = typeof ent.features.tier === 'number' ? ent.features.tier : 0;
      usage.planKey = ent.planKey;
    }
    // Domain segment for telemetry. Path layouts:
    //   /api/<domain>/v1/<rpc>          → parts[2] = domain
    //   /api/v2/<domain>/<rpc>          → parts[2] = "v2", parts[3] = domain
    const _parts = pathname.split('/');
    const domain = (/^v\d+$/.test(_parts[2] ?? '') ? _parts[3] : _parts[2]) ?? '';
    const reqBytes = deriveReqBytes(request);

    // #3199: in shadow mode a per-account limit that WOULD have triggered is
    // recorded on the single terminal success emit (never a second event) so the
    // volume signal Phase-2 pricing reuses isn't double-counted. Overrides only
    // a successful terminal reason (status < 400); a real 4xx/5xx outcome wins.
    let pendingShadowReason: RequestReason | null = null;
    // Shared emit+return for the three billing-verification denial sites below
    // (internal-MCP re-check, wm_ key, legacy bearer).
    function denyForBillingVerification(
      ent: CachedEntitlements | null | undefined,
      cors: Record<string, string>,
      capabilityCovered = false,
    ): Response | null {
      if (capabilityCovered) return null;
      const billingDenial = getBillingVerificationDenial(ent, cors);
      if (!billingDenial) return null;
      emitRequest(
        billingDenial.status,
        billingDenial.status === 503 ? 'billing_verification_503' : 'tier_403',
        null,
      );
      return billingDenial;
    }
    function emitRequest(status: number, reason: RequestReason, cacheTier: UsageCacheTier | null, resBytes = 0): void {
      if (!ctx?.waitUntil) return;
      const effectiveReason: RequestReason =
        pendingShadowReason && status < 400 ? pendingShadowReason : reason;
      const identity = buildUsageIdentity(usage);
      // Single ctx.waitUntil() registered synchronously in the request phase.
      // The IIFE awaits ua_hash (SHA-256) then awaits delivery directly via
      // deliverUsageEvents — no nested waitUntil call, which Edge runtimes
      // (Cloudflare/Vercel) may drop after the response phase ends.
      ctx.waitUntil((async () => {
        const uaHash = await deriveUaHash(originalRequest);
        await deliverUsageEvents([
          buildRequestEvent({
            requestId: deriveRequestId(originalRequest),
            domain,
            route: pathname,
            method: originalRequest.method,
            status,
            durationMs: Date.now() - t0,
            reqBytes,
            resBytes,
            customerId: identity.customer_id,
            principalId: identity.principal_id,
            authKind: identity.auth_kind,
            tier: identity.tier,
            planKey: identity.plan_key,
            country: deriveCountry(originalRequest),
            ipCity: deriveIpCity(originalRequest),
            ipRegion: deriveIpRegion(originalRequest),
            executionRegion: deriveExecutionRegion(originalRequest),
            executionPlane: 'vercel-edge',
            originKind: deriveOriginKind(originalRequest),
            cacheTier,
            ip: deriveIp(originalRequest),
            userAgent: deriveUserAgent(originalRequest),
            uaHash,
            referer: deriveReferer(originalRequest),
            acceptLanguage: deriveAcceptLanguage(originalRequest),
            host: deriveHost(originalRequest),
            sentryTraceId: deriveSentryTraceId(originalRequest),
            reason: effectiveReason,
            accountId: identity.account_id,
            overage: identity.overage,
          }),
        ]);
      })());
    }

    // Fail closed on CORS-header generation errors. Previous behaviour fell
    // back to a wildcard ACAO, which converted the allowlist into wildcard
    // CORS on the error path. Now we omit CORS headers and surface a 500
    // so the browser blocks any cross-origin read. See issue #3705.
    let corsHeaders: Record<string, string>;
    try {
      corsHeaders = isDisallowedOrigin(request)
        ? getOriginDeniedCorsHeaders(request)
        : getCorsHeaders(request);
    } catch (err) {
      // Pass the Sentry delivery promise through ctx.waitUntil so the
      // Vercel Edge isolate survives long enough to actually flush the
      // event. (captureSilentError uses keepalive:true as a transport
      // fallback when ctx is absent, but the explicit waitUntil is the
      // documented best practice.)
      const captured = captureSilentError(err, {
        tags: { route: 'gateway', step: 'cors_headers' },
      });
      ctx?.waitUntil(captured);
      emitRequest(500, 'cors_error', null);
      return new Response(JSON.stringify({ error: 'Internal server error' }), {
        status: 500,
        headers: {
          'Content-Type': 'application/json',
          // Prevent CDN/edge from caching the 500 — a transient CORS
          // failure must not be pinned for downstream callers.
          'Cache-Control': 'no-store',
        },
      });
    }

    // RFC 9745 policy discovery on every CORS-bearing response, including
    // 401/403/404/405 early returns. Idempotent if a handler already set
    // rel="deprecation". Absolute URL: api.worldmonitor.app would 404 a
    // root-relative /api-versioning.md.
    appendDeprecationPolicyLinkToRecord(corsHeaders);

    // OPTIONS preflight must succeed even for origins we refuse on the actual
    // request — otherwise the browser never sends POST/GET and origin_403 is
    // an opaque network error (#6411).
    if (request.method === 'OPTIONS') {
      emitRequest(204, 'preflight', null);
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    // Origin check — refuse with readable CORS so the browser can surface the
    // 403 instead of an opaque network error (#6411).
    if (isDisallowedOrigin(request)) {
      emitRequest(403, 'origin_403', null);
      return new Response(JSON.stringify({ error: 'Origin not allowed' }), {
        status: 403,
        headers: {
          'Content-Type': 'application/json',
          ...corsHeaders,
        },
      });
    }

    // ----------------------------------------------------------------------
    // Defense-in-depth: strip client-controlled copies of the trusted
    // internal-MCP markers BEFORE any other logic runs. The gateway is the
    // ONLY layer permitted to set `x-wm-mcp-internal-verified` /
    // `x-user-id` / the rate-limit principal stamp. Without the strip step,
    // an attacker who sends `x-wm-mcp-internal-verified: 1` from outside
    // could spoof premium context to any handler that reads these markers
    // via `isCallerPremium`, and a forged principal stamp would let any
    // caller name the bucket their fan-out is charged to. The strip MUST run
    // regardless of whether the X-WM-MCP-Internal header is present, so that
    // the legacy `validateApiKey` path also receives a sanitised request.
    //
    // Sub-request admission is verified separately before rate limiting.
    //
    // Mutation invariant: every subsequent request reconstruction in this
    // function must build from the (already-stripped) `request`, not from
    // `originalRequest`.
    // ----------------------------------------------------------------------
    {
      const inboundHeaders = request.headers;
      if (
        inboundHeaders.has(INTERNAL_MCP_VERIFIED_HEADER) ||
        inboundHeaders.has(TRUSTED_USER_ID_HEADER) ||
        inboundHeaders.has(TRUSTED_RATE_LIMIT_PRINCIPAL_HEADER)
      ) {
        const stripped = new Headers(inboundHeaders);
        stripped.delete(INTERNAL_MCP_VERIFIED_HEADER);
        stripped.delete(TRUSTED_USER_ID_HEADER);
        stripped.delete(TRUSTED_RATE_LIMIT_PRINCIPAL_HEADER);
        // For GET/HEAD: no body to forward. For other methods: buffer the
        // body bytes and pass them to the new Request — `body: request.body`
        // (a ReadableStream) requires `duplex: 'half'` in Node's undici
        // Request constructor, and the cleaner cross-runtime approach is
        // to forward bytes. Internal-MCP payloads are small JSON RPC params.
        //
        // F8: cap the buffered body at MAX_INTERNAL_MCP_BODY (256 KB).
        // Internal-MCP and gateway-bypass-strip paths only carry small
        // JSON-RPC params; 256 KB is a safe ceiling that prevents an
        // attacker from forcing the gateway to allocate megabytes of
        // memory just by setting Content-Length on a forged request.
        const reInit: RequestInit = { method: request.method, headers: stripped };
        if (request.method !== 'GET' && request.method !== 'HEAD') {
          const contentLen = parseInt(request.headers.get('Content-Length') ?? '0', 10);
          if (Number.isFinite(contentLen) && contentLen > MAX_INTERNAL_MCP_BODY) {
            // F14: distinct reason label for body-size rejections so
            // telemetry separates this class from auth-401s.
            emitRequest(413, 'malformed_request', null);
            return new Response(JSON.stringify({ error: 'payload_too_large' }), {
              status: 413,
              headers: { 'Content-Type': 'application/json', ...corsHeaders },
            });
          }
          try {
            const bytes = await request.clone().arrayBuffer();
            // Defense-in-depth: also reject if the actual buffered byte
            // count exceeds the cap (Content-Length can be absent or
            // wrong on chunked / streamed bodies).
            if (bytes.byteLength > MAX_INTERNAL_MCP_BODY) {
              emitRequest(413, 'malformed_request', null);
              return new Response(JSON.stringify({ error: 'payload_too_large' }), {
                status: 413,
                headers: { 'Content-Type': 'application/json', ...corsHeaders },
              });
            }
            reInit.body = bytes;
          } catch {
            // If we can't buffer the body, we can't safely forward the
            // request without trust-markers stripped. 400 the caller.
            // F14: use a distinct telemetry reason — "auth_401" was
            // misleading (this is a body-buffer failure, not an auth
            // outcome).
            emitRequest(400, 'malformed_request', null);
            return new Response(JSON.stringify({ error: 'malformed_request' }), {
              status: 400,
              headers: { 'Content-Type': 'application/json', ...corsHeaders },
            });
          }
        }
        request = new Request(request.url, reInit);
      }
    }

    // ----------------------------------------------------------------------
    // Internal-MCP HMAC pre-check — runs BEFORE `validateApiKey` so that a
    // verified Pro tool fetch never needs an `X-WorldMonitor-Key`. If
    // `X-WM-MCP-Internal` is present, treat as a deliberate signed request:
    //   - verify ⇒ entitlement re-check ⇒ rebuild Request with trusted markers
    //   - verify FAILS ⇒ 401 immediately (do NOT fall through; present-but-
    //     invalid is a forge attempt, falling through to validateApiKey
    //     would let an attacker chain the legacy auth path).
    // If the header is absent, fall through to the existing validateApiKey
    // path with the (header-stripped) request — Starter+ wm_ keys remain
    // unchanged.
    //
    // When this flag is true, downstream auth gates (validateApiKey, the
    // PREMIUM_RPC_PATHS bearer gate, IP rate limiting) are skipped. The MCP
    // edge already enforced 50/day + 60/min/userId; the gateway-level
    // entitlement check for ENDPOINT_ENTITLEMENTS is also skipped here
    // because we re-checked tier ≥ 1 + mcpAccess === true above.
    // ----------------------------------------------------------------------
    let internalMcpVerified = false;
    if (request.headers.has(INTERNAL_MCP_SIG_HEADER)) {
      const hmacSecret = process.env.MCP_INTERNAL_HMAC_SECRET ?? '';
      if (!hmacSecret) {
        // Server misconfiguration on the HMAC-attempt path. Surface as 500
        // CONFIGURATION so operators see it; legacy wm_ key path is
        // unaffected because we only enter this branch when the caller
        // explicitly tried to use the internal-MCP route.
        // Telemetry must not use auth_401 here: that reason is for caller
        // authentication failure, and a missing HMAC secret is a deploy
        // configuration incident (#7277).
        emitRequest(500, 'hmac_secret_unconfigured', null);
        return new Response(
          JSON.stringify({ error: 'CONFIGURATION' }),
          { status: 500, headers: { 'Content-Type': 'application/json', ...corsHeaders } },
        );
      }
      // Read the body bytes ONCE upfront. We need them in three places:
      //   1. Inside verifyInternalMcpRequest for the bodyHash compare
      //   2. To rebuild a fresh Request with trusted markers (Node's undici
      //      Request constructor refuses a ReadableStream body without
      //      `duplex: 'half'`; passing bytes sidesteps that)
      //   3. To make the body re-readable by the downstream handler — once
      //      a stream is locked, subsequent reads throw.
      // Reading then passing buffered bytes is safe for internal-MCP
      // payloads (small JSON RPC params); not appropriate for streamed
      // uploads, which this path doesn't carry.
      let bodyBytes: ArrayBuffer | null = null;
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        // F8: cap inbound body BEFORE buffering. Internal-MCP signed
        // requests carry small JSON-RPC params; 256 KB is a safe ceiling.
        const contentLen = parseInt(request.headers.get('Content-Length') ?? '0', 10);
        if (Number.isFinite(contentLen) && contentLen > MAX_INTERNAL_MCP_BODY) {
          emitRequest(413, 'malformed_request', null);
          return new Response(JSON.stringify({ error: 'payload_too_large' }), {
            status: 413,
            headers: { 'Content-Type': 'application/json', ...corsHeaders },
          });
        }
        try {
          bodyBytes = await request.clone().arrayBuffer();
        } catch {
          emitRequest(401, 'internal_mcp_bad_request', null);
          return internalMcpSignatureDenial(corsHeaders);
        }
        if (bodyBytes.byteLength > MAX_INTERNAL_MCP_BODY) {
          emitRequest(413, 'malformed_request', null);
          return new Response(JSON.stringify({ error: 'payload_too_large' }), {
            status: 413,
            headers: { 'Content-Type': 'application/json', ...corsHeaders },
          });
        }
        // Reconstruct request from buffered bytes so verify can clone freely
        // and the downstream handler can read the body normally.
        request = new Request(request.url, {
          method: request.method,
          headers: request.headers,
          body: bodyBytes,
        });
      }
      // X-WM-MCP-User-Id missing, malformed signature header, timestamp out of
      // window, and a failed HMAC compare all collapse to ONE 401 — telling a
      // forge probe which piece failed is exactly the oracle this must not be.
      // That stays true below: every branch returns the identical response
      // built in one place. Only the emitted telemetry reason differs, and it
      // never leaves the server.
      const verifyResult = await verifyInternalMcpRequestDetailed(request, hmacSecret);
      if (!verifyResult.ok) {
        emitRequest(401, internalMcpReasonFor(verifyResult.failure), null);
        return internalMcpSignatureDenial(corsHeaders);
      }
      const verified = verifyResult.verified;
      const replayClaim = await claimInternalMcpReplayNonce(verified.userId, verified.nonce);
      if (replayClaim === 'unavailable') {
        // Fail closed: without an atomic replay-cache claim, a valid captured
        // signature could be reused throughout the timestamp window.
        emitRequest(503, 'replay_cache_unavailable', null);
        return new Response(
          JSON.stringify({ error: 'internal_mcp_replay_cache_unavailable' }),
          { status: 503, headers: { 'Content-Type': 'application/json', ...corsHeaders } },
        );
      }
      if (replayClaim === 'replay') {
        // Same response as a bad signature, by design — a probe must not learn
        // that its nonce was the thing that was already spent.
        emitRequest(401, 'internal_mcp_replay', null);
        return internalMcpSignatureDenial(corsHeaders);
      }
      // Entitlement re-check at the gateway: the MCP edge already verifies
      // tier ≥ 1 + mcpAccess + validUntil before signing the outbound
      // fetch (api/mcp.ts). This second check defends against (a) the
      // edge being bypassed (e.g. captured signature + leaked secret), (b)
      // mid-request entitlement lapse, (c) future regressions where a
      // non-edge caller signs requests.
      //
      // F1 (U7+U8 review pass): include `validUntil < Date.now()` in the
      // rejection condition. The cache-hot path in `entitlement-check.ts`
      // self-validates `validUntil >= Date.now()` at line 134, but the
      // Convex fallback at lines 154-156 does not — without this check
      // an entitlement row with stale `validUntil` would pass the gateway
      // re-check via the fallback path. Mirror the per-handler runProPreChecks
      // and authorize-pro entitlement guards.
      const ent = await getEntitlements(verified.userId);
      // Single-source Pro MCP decision. The gateway keeps its HTTP denial and
      // telemetry contract; the shared gate owns access and billing precedence.
      const gate = checkProMcpAccess(ent, Date.now());
      const mcpCovered = gate === null;
      const billingDenial = denyForBillingVerification(
        ent,
        corsHeaders,
        mcpCovered,
      );
      if (billingDenial) return billingDenial;
      if (!mcpCovered) {
        emitRequest(401, 'auth_401', null);
        return new Response(
          JSON.stringify({ error: 'insufficient_entitlement' }),
          { status: 401, headers: { 'Content-Type': 'application/json', ...corsHeaders } },
        );
      }
      // Rebuild Request with trusted markers — sanitised header set
      // already had inbound copies stripped above, so this is the ONLY
      // place those markers can enter the downstream path. Body is
      // re-supplied from the bytes we buffered (bodyBytes is null for
      // GET/HEAD, in which case we omit the body field entirely).
      //
      // The verified-marker value is a per-process-startup random nonce,
      // NOT the constant '1'. This protects direct edge functions that
      // call `isCallerPremium` but don't route through this gateway —
      // an attacker can't guess the nonce, so spoofing the marker on
      // those endpoints fails closed.
      //
      // F7 (U7+U8 review pass): strip the inbound HMAC headers BEFORE
      // setting the trusted markers. The gateway has consumed them via
      // verifyInternalMcpRequest; downstream handlers should only see
      // the trusted-marker pair, not the raw signature/userId headers.
      // Defense-in-depth — handlers shouldn't have any reason to read
      // the inbound HMAC.
      const trusted = new Headers(request.headers);
      trusted.delete(INTERNAL_MCP_SIG_HEADER);
      trusted.delete(INTERNAL_MCP_USER_ID_HEADER);
      trusted.delete(INTERNAL_MCP_NONCE_HEADER);
      trusted.set(INTERNAL_MCP_VERIFIED_HEADER, getInternalMcpVerifiedNonce());
      trusted.set(TRUSTED_USER_ID_HEADER, verified.userId);
      // The verified MCP caller is a confirmed paid principal: stamp the
      // rate-limit principal here too, so a downstream fan-out (e.g. a batch
      // issued through the MCP tool path) charges the verified userId bucket
      // instead of silently downgrading to the caller's IP.
      trusted.set(
        TRUSTED_RATE_LIMIT_PRINCIPAL_HEADER,
        formatTrustedRateLimitPrincipal(verified.userId, 'session'),
      );
      const rebuildInit: RequestInit = { method: request.method, headers: trusted };
      if (bodyBytes !== null) rebuildInit.body = bodyBytes;
      request = new Request(request.url, rebuildInit);
      usage.sessionUserId = verified.userId;
      recordUsageEntitlement(ent);
      internalMcpVerified = true;
    }

    // Tier gate check first — JWT resolution is expensive (JWKS + RS256) and only needed
    // for tier-gated endpoints. Non-tier-gated endpoints never use sessionUserId.
    //
    // Internal-MCP verified path skips the tier gate / Clerk JWT resolution
    // entirely: we already resolved the userId via HMAC verify and confirmed
    // tier ≥ 1 + mcpAccess === true. Re-running the JWT path on a request
    // that has no Authorization header would just no-op anyway.
    // Two high-volume, caller-invariant dashboard reads expose an exact
    // `public=1` URL shape. The marker creates a CDN key separate from the
    // legacy credentialed URL, which remains session/key gated and no-store.
    // Classification ignores attached credentials because a Vercel cache hit
    // happens before this function sees them; the public URL must therefore
    // have one response contract for every caller.
    const isCountryHistoryRpc = pathname === '/api/intelligence/v1/get-country-history';
    const isOptionalAuthFlightSearchRpc = pathname === '/api/aviation/v1/search-google-flights';
    const isPublicNoAuthRpc = PUBLIC_NO_AUTH_RPC_PATHS.has(pathname)
      || isPublicSharedRpcRequest(request.url, request.method);
    // The sidecar verifies its native transport token before dispatch. Local
    // Ollama translation needs neither cloud identity nor a Redis spend budget.
    let isSidecarOllamaTranslation = false;
    if (process.env.LOCAL_API_MODE === 'tauri-sidecar'
      && request.method === 'POST' && pathname === '/api/news/v1/summarize-article') {
      try {
        const body = await request.clone().json() as { provider?: unknown; mode?: unknown };
        isSidecarOllamaTranslation = body.provider === 'ollama' && body.mode === 'translate';
      } catch { /* malformed requests retain the normal authentication path */ }
    }
    // Both are route-scoped credential checks that read only the request, and
    // either can short-circuit to `false` without touching the other. This is
    // the per-request dispatch path, so resolve them together.
    const [seedRefreshVerified, relayWarmPingVerified] = await Promise.all([
      isResilienceRankingSeedRefreshRequest(request, pathname),
      isRelayWarmPingRequest(request, pathname),
    ]);
    // Resolve the quota policy against the route POST compatibility will use.
    // Keep body validation after auth and abuse limiting; invalid bodies still
    // return before reservation or dispatch.
    let directLlmPolicyRequest = request;
    if (
      request.method === 'POST'
      && !PUBLIC_NO_AUTH_RPC_PATHS.has(pathname)
      && GATEWAY_DIRECT_LLM_QUOTA_METHODS[pathname] === 'GET'
      && isPostToGetCompatibleBodySize(request.headers)
      && !router.match(request)
    ) {
      const getProbe = new Request(request.url, { method: 'GET', headers: request.headers });
      if (router.match(getProbe)) directLlmPolicyRequest = getProbe;
    }
    const requiresDirectLlmQuota = !internalMcpVerified && await shouldReserveGatewayDirectLlmQuota(directLlmPolicyRequest, pathname);
    const isTierGated = !internalMcpVerified && !isPublicNoAuthRpc && !seedRefreshVerified && !relayWarmPingVerified && getRequiredTier(pathname) !== null;
    // Docker self-hosting has no Clerk/Convex entitlement backend. Its browser
    // still obtains and presents a server-signed anonymous session, so that
    // proof remains the gateway authentication boundary on this one route.
    // Cloud deployments do not set LOCAL_API_MODE=docker, and every other
    // premium route retains forceKey + entitlement enforcement below.
    const isDockerSelfHostCountryBrief =
      (request.method === 'GET' || request.method === 'HEAD') &&
      pathname === COUNTRY_INTEL_BRIEF_PATH &&
      process.env.LOCAL_API_MODE === 'docker';
    const needsLegacyProBearerGate = !internalMcpVerified && !isPublicNoAuthRpc && PREMIUM_RPC_PATHS.has(pathname) && !isTierGated;
    const isProFreshCacheRpc = PRO_FRESH_CACHE_RPC_PATHS.has(pathname);
    const needsProFreshnessResolution =
      !internalMcpVerified &&
      !isPublicNoAuthRpc &&
      isProFreshCacheRpc &&
      request.headers.get('Authorization')?.startsWith('Bearer ') === true;
    let rateLimitPrincipalUserId: string | undefined;

    // Session resolution — extract userId from bearer token (Clerk JWT) if present.
    // Runs only for tier gates, direct-LLM quota, or the explicit Pro-fresh
    // market allowlist to avoid JWKS lookup on every request.
    let sessionUserId: string | null = null;
    let sessionRole: 'free' | 'pro' | null = null;
    let quotaEntitlements: CachedEntitlements | null = null;
    let directLlmDailyLimit: number | null | undefined;
    if (isTierGated || requiresDirectLlmQuota || needsProFreshnessResolution || ((isCountryHistoryRpc || isOptionalAuthFlightSearchRpc) && !internalMcpVerified && request.headers.has('Authorization'))) {
      const session = await resolveClerkSession(request);
      if (session && 'reason' in session) {
        emitRequest(503, 'billing_verification_503', null);
        return sessionVerificationUnavailableResponse(corsHeaders);
      }
      sessionUserId = session?.userId ?? null;
      sessionRole = session?.role ?? null;
      usage.sessionUserId = sessionUserId;
      usage.clerkOrgId = session?.orgId ?? null;
      if (sessionUserId) {
        request = withAuthenticatedUserId(request, sessionUserId);
      }
    }

    // API key validation — tier-gated endpoints require EITHER an API key OR a valid bearer token.
    // Authenticated users (sessionUserId present) bypass the API key requirement.
    //
    // Internal-MCP verified path: skip validateApiKey entirely. The HMAC
    // verify replaced the API key contract for this request — running
    // validateApiKey would 401 every Pro tool fetch (no wm_ key on the
    // request). Telemetry stays attributed via the verified userId set
    // above; entitlement re-check (`features.tier ≥ 1 && mcpAccess`) was
    // already performed before flipping `internalMcpVerified = true`.
    let keyCheck: { valid: boolean; required: boolean; error?: string; kind?: 'enterprise' | 'session' | 'user'; credential?: string } = internalMcpVerified || isPublicNoAuthRpc || seedRefreshVerified || relayWarmPingVerified || isSidecarOllamaTranslation
      ? { valid: true, required: false }
      : ((await validateApiKey(request, {
          forceKey: ((isTierGated && !sessionUserId) || needsLegacyProBearerGate)
            && !isDockerSelfHostCountryBrief,
        })) as { valid: boolean; required: boolean; error?: string; kind?: 'enterprise' | 'session' | 'user'; credential?: string });
    // Read here, before later steps rewrite keyCheck without its kind: only
    // validateApiKey's own choice says the request authenticated as an
    // anonymous app session rather than an operator, tester or widget key.
    const authenticatedByAppSession = keyCheck.valid && keyCheck.kind === 'session';

    // User-owned API keys (wm_ prefix): when the static WORLDMONITOR_VALID_KEYS
    // check fails, try async Convex-backed validation for user-issued keys.
    //
    // Run this before the Clerk-session override below. A request can carry both
    // a valid bearer session and an X-Api-Key wm_ header; when that happens, the
    // wm_ key is still an explicit authenticating credential and its owner must
    // pass the #4611 apiAccess gate.
    //
    // Except on ACCOUNT_PRIVATE_RPC_PATHS: there the key is never looked up, so
    // its owner cannot become the account. A request with a session is admitted
    // as that session by the Clerk-session override below; one without is a 401.
    const isAccountPrivateRpc = ACCOUNT_PRIVATE_RPC_PATHS.has(pathname);
    let isUserApiKey = false;
    // The validated wm_ principal with its kind (plan 2026-10-25-001). Set
    // together with isUserApiKey; the #4611 gate below reads the kind.
    let userKeyPrincipal: UserKeyPrincipal | null = null;
    // Live-Redis prefetched entitlement row (populated ONLY from a live shared
    // Redis pipeline read on this exact request, never from isolate memory).
    let prefetchedUserKeyEntitlement: CachedEntitlements | undefined;
    const wmKey = getHeaderApiKey(request);
    const dockerSelfHostSessionAuthorized =
      isDockerSelfHostCountryBrief &&
      keyCheck.valid &&
      !keyCheck.required &&
      keyCheck.kind === 'session';
    if (isAccountPrivateRpc && keyCheck.required && !keyCheck.valid && wmKey.startsWith('wm_')) {
      keyCheck = { ...keyCheck, error: ACCOUNT_PRIVATE_SESSION_ERROR };
    } else if (keyCheck.required && !keyCheck.valid && wmKey.startsWith('wm_')) {
      // Only destructure validateUserApiKeyPrincipal: several gateway unit tests
      // mock this module with a partial surface (vitest's proxy throws on any
      // unmocked export access). Attach prefetchLiveWithEntitlement onto the
      // function itself so partial mocks never see an unknown export name.
      const { validateUserApiKeyPrincipal } = await import('./_shared/user-api-key');
      const prefetchLiveWithEntitlement = (
        validateUserApiKeyPrincipal as {
          prefetchLiveWithEntitlement?: (
            key: string,
            entitlementKeyForUser: ((userId: string) => string) | null,
          ) => Promise<{ principal: UserKeyPrincipal; rawEntitlement?: unknown } | null>;
        }
      ).prefetchLiveWithEntitlement;
      const entHelpers = getEntitlements as typeof getEntitlements & {
        acceptCachedRow?: (cached: unknown) => CachedEntitlements | null;
        redisKeyForUser?: (userId: string) => string;
      };
      const canPrefetchLive =
        typeof prefetchLiveWithEntitlement === 'function' &&
        typeof entHelpers.acceptCachedRow === 'function' &&
        typeof entHelpers.redisKeyForUser === 'function';

      // Always enforce the fail-closed pre-auth IP rate limit before trusting
      // any credential or touching Convex. For previously-seen key hashes only
      // (unknown/rotating keys skip speculation with 0 Redis calls), overlap a
      // live shared-Redis pipeline reading BOTH user-api-key:<hash> and
      // entitlements:<env>:<hintUserId> in the same RTT so revocations and
      // permission removals take effect immediately across all isolates.
      const validationGuardPromise = checkFailClosedScopedIpRateLimit(
        request,
        'user-api-key:pre-auth-validation',
        600,
        '60 s',
        corsHeaders,
      );
      const livePrefetchPromise = canPrefetchLive
        ? prefetchLiveWithEntitlement(wmKey, entHelpers.redisKeyForUser!).catch(() => null)
        : Promise.resolve(null);

      // The prefetch already handles rejection. A denial needs no data from it.
      const validationGuardResponse = await validationGuardPromise;
      if (validationGuardResponse) {
        const reason = getRateLimitTelemetryReason(
          validationGuardResponse,
          'rate_limit_429',
        );
        emitRequest(validationGuardResponse.status, reason, null);
        return validationGuardResponse;
      }

      try {
        const livePrefetch = await livePrefetchPromise;
        const userKeyResult = livePrefetch?.principal ?? await validateUserApiKeyPrincipal(wmKey);
        if (livePrefetch?.principal && livePrefetch.rawEntitlement !== undefined && entHelpers.acceptCachedRow) {
          const accepted = entHelpers.acceptCachedRow(livePrefetch.rawEntitlement);
          if (accepted) prefetchedUserKeyEntitlement = accepted;
        }
        if (userKeyResult) {
          isUserApiKey = true;
          userKeyPrincipal = userKeyResult;
          usage.isUserApiKey = true;
          usage.userApiKeyCustomerRef = userKeyResult.userId;
          keyCheck = { valid: true, required: true };
          // Propagate the resolved key-owner identity to downstream route
          // handlers via x-user-id. The entitlement check itself takes the
          // userId argument directly (see checkEntitlement(sessionUserId, …))
          // so it no longer depends on this header — the header is now for
          // handler consumption + the internal-MCP `isCallerPremium` path.
          sessionUserId = userKeyResult.userId;
          // The Clerk role belongs to the bearer subject, not the user-key owner.
          // Once the explicit wm_ key becomes the identity source, require the
          // key owner's Convex entitlement to drive tier-gated access.
          sessionRole = null;
          usage.sessionUserId = sessionUserId;
          usage.clerkOrgId = null;
          request = withAuthenticatedUserId(request, sessionUserId);
        }
      } catch (err) {
        // Transient Convex validation outage must not look like an invalid key.
        // Mirror api/_user-api-key.js serviceUnavailable() (503 + Retry-After +
        // X-Validation-Mode: degraded) so clients retry instead of rotating keys.
        // Duck-type on `code` so partial test mocks of user-api-key still work.
        const code =
          typeof err === 'object' && err !== null
            ? (err as { code?: unknown }).code
            : undefined;
        if (code === 'validation_unavailable') {
          emitRequest(503, 'validation_unavailable', null);
          return new Response(JSON.stringify({ error: 'Service temporarily unavailable' }), {
            status: 503,
            headers: {
              'Content-Type': 'application/json',
              'Cache-Control': 'no-store',
              'Retry-After': '5',
              'X-Validation-Mode': 'degraded',
              ...corsHeaders,
            },
          });
        }
        throw err;
      }
    }

    // ── Partner-embed keys (`wme_`) ─────────────────────────────────────────
    // Accepted ONLY on the RPC paths a paid embed panel declares in the panel
    // registry, and nowhere else. `EMBED_KEY_RPC_PATHS` is derived from those
    // declarations, so this surface cannot widen without a panel owning it.
    //
    // Not an escalation: neither declared path is tier-gated or in
    // PREMIUM_RPC_PATHS, so both already answer an anonymous wms_ session
    // token. What this buys is a credential SHAPE the gateway understands for
    // a frame that has no session and must stop being handed a wm_ key — the
    // over-powered credential the whole embed-key stack exists to retire.
    // Without it, /api/embed/entitlement answers 200 for a wme_ key and the
    // panel's own data read still 401s, which is a feature that does not work.
    //
    // `isUserApiKey` deliberately stays false: an embed key must not enter the
    // per-account REST meter (#3199) or the apiAccess gate (#4611), and must
    // not become the request's rate-limit principal — an embed is read by many
    // viewers on many IPs, so the per-IP bucket is the correct one.
    if (
      keyCheck.required &&
      !keyCheck.valid &&
      wmKey.startsWith('wme_') &&
      EMBED_KEY_RPC_PATHS.has(pathname)
    ) {
      // Same amplification guard, and the same reasoning, as the wm_ branch
      // above: an unknown wme_ key costs a Convex lookup, and rotating keys
      // defeats the per-hash negative cache. Fails closed when Redis is down.
      const embedGuardResponse = await checkFailClosedScopedIpRateLimit(
        request,
        'embed-key:pre-auth-validation',
        600,
        '60 s',
        corsHeaders,
      );
      if (embedGuardResponse) {
        const reason = getRateLimitTelemetryReason(embedGuardResponse, 'rate_limit_429');
        emitRequest(embedGuardResponse.status, reason, null);
        return embedGuardResponse;
      }

      const { validateEmbedKey } = await import('./_shared/embed-key');
      try {
        const embedKeyResult = await validateEmbedKey(wmKey);
        if (
          embedKeyResult &&
          !isEmbedOriginAllowed(
            embedKeyResult.allowedOrigins,
            request.headers.get(EMBED_PARENT_ORIGIN_HEADER)?.trim() || null,
          )
        ) {
          // Terminal, like the session and entitlement endpoints: the key is
          // real but this embedding site is not one its owner declared.
          emitRequest(403, 'auth_403', null);
          return new Response(JSON.stringify({ error: 'origin_not_allowed' }), {
            status: 403,
            headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...corsHeaders },
          });
        }
        if (embedKeyResult) {
          const embedEntitlement = await getEntitlements(embedKeyResult.userId);
          const embedCovered = hasEmbedAccess(embedEntitlement, Date.now());
          // A transient billing lookup failure must stay retryable rather than
          // collapse into "invalid key" — the frame backs off on 503 and keeps
          // its last render, but treats 401/403 as terminal.
          const billingDenial = denyForBillingVerification(
            embedEntitlement,
            corsHeaders,
            embedCovered,
          );
          if (billingDenial) return billingDenial;
          if (embedCovered) {
            keyCheck = { valid: true, required: true };
          }
        }
      } catch (err) {
        const code =
          typeof err === 'object' && err !== null
            ? (err as { code?: unknown }).code
            : undefined;
        if (code === 'validation_unavailable') {
          emitRequest(503, 'validation_unavailable', null);
          return new Response(JSON.stringify({ error: 'Service temporarily unavailable' }), {
            status: 503,
            headers: {
              'Content-Type': 'application/json',
              'Cache-Control': 'no-store',
              'Retry-After': '5',
              'X-Validation-Mode': 'degraded',
              ...corsHeaders,
            },
          });
        }
        throw err;
      }
    }

    // Clerk session is itself proof of authentication (validated at line 410).
    // validateApiKey is strict-no-trust-of-headers per #3541 and would 401 every
    // Clerk-authenticated user who hasn't also minted a wms_ session token.
    // Override: routes that deliberately resolved a sessionUserId pass this layer.
    // Never for a legacy Pro bearer route: a session proves identity, not Pro,
    // and skipping that gate would hand a free account the premium handler.
    if (
      (isTierGated || requiresDirectLlmQuota || needsProFreshnessResolution || isCountryHistoryRpc || isOptionalAuthFlightSearchRpc) &&
      !needsLegacyProBearerGate &&
      sessionUserId &&
      keyCheck.required &&
      !keyCheck.valid
    ) {
      keyCheck = { valid: true, required: false };
    }

    // Enterprise API key (WORLDMONITOR_VALID_KEYS): require kind === 'enterprise'.
    // Without this, anonymous wms_ tokens slipped through (validateApiKey marks
    // them valid, wmKey is set, !isUserApiKey, and 'wms_' doesn't startsWith
    // 'wm_'), so telemetry mislabelled them as enterprise_api_key with
    // customer_id='enterprise-unmapped'. PR #3557 round-3 review.
    // A browser request can carry both an automatic wms_ header and an HttpOnly
    // enterprise cookie. Use the credential validateApiKey actually selected;
    // the raw header belongs to a different anonymous principal.
    const enterpriseCredential = keyCheck.valid && keyCheck.kind === 'enterprise'
      ? (keyCheck.credential ?? wmKey)
      : '';
    if (enterpriseCredential && !isUserApiKey) {
      usage.enterpriseApiKey = enterpriseCredential;
    }

    // ── Active-subscription gate for user API keys (#4611) ──────────────────
    // A wm_ user key that authenticated this request must map to an owner with
    // ACTIVE apiAccess on EVERY keyed route — not just PREMIUM_RPC_PATHS. A
    // cancelled/downgraded customer keeps a valid (un-revoked) key that still
    // resolves to their userId, so without a route-wide gate the key keeps
    // serving the whole paid programmatic surface for free: the API Starter
    // product leaks past churn. Runs BEFORE the #3199 per-account rate-limit
    // block so an expired key is rejected outright, never metered — and the
    // resolved entitlement is reused there to avoid a second lookup.
    //
    // Scoped to isUserApiKey: the wm_ key IS the authenticating credential
    // (isUserApiKey ⇒ sessionUserId is the resolved key owner, set above).
    // This intentionally does NOT re-validate wm_ keys on any other route class:
    //   - Enterprise operator keys (kind 'enterprise', incl. legacy wm_-prefixed
    //     relay keys) never set isUserApiKey and carry no user entitlement row.
    //   - Verified internal paths (MCP / seed-refresh / relay warm-ping) never
    //     set isUserApiKey.
    //   - PUBLIC_NO_AUTH_RPC_PATHS serve free data to everyone; the key is not
    //     the authenticator there. Re-validating an arbitrary header key on that
    //     anonymous surface would add an unauthenticated Convex-lookup
    //     amplification vector (a rotating fake wm_ key per request defeats the
    //     negative cache, ahead of any rate limit) for no revenue gain — public
    //     data is not the paid product — and would wrongly gate the
    //     intentionally-anonymous lead-capture forms.
    //
    // Kind routes before plan (plan 2026-10-25-001, KTD4/KTD5): a `desktop`
    // key never enters the apiAccess branch. It — or a downgraded owner's
    // `api` key within `maxDesktopKeys` — is admitted when the owner is
    // covered and holds desktopKeyAccess (or apiAccess, the R8 upgrade case),
    // then gets exactly the checks a signed-in Pro session gets below
    // (checkEntitlementDetailed on the owner's tier, the legacy Pro bearer
    // gate already satisfied by the key), the owner as rate-limit principal,
    // the desktop meter instead of the #3199 REST meter, and a 403 on every
    // path in the API-only set (KTD7). An `api` key whose owner has apiAccess
    // keeps today's behaviour exactly.
    let userKeyEntitlement: CachedEntitlements | null | undefined;
    let isDesktopPrincipal = false;
    if (isUserApiKey && sessionUserId && userKeyPrincipal) {
      // Reuse the live-Redis entitlement row already fetched in the key+entitlement
      // pipeline on this exact request when it satisfies the desktop-key shape check;
      // otherwise run resolveUserKeyEntitlement (which fetches from Redis/Convex).
      userKeyEntitlement =
        prefetchedUserKeyEntitlement !== undefined &&
        !needsDesktopKeyShape(userKeyPrincipal, prefetchedUserKeyEntitlement)
          ? prefetchedUserKeyEntitlement
          : await resolveUserKeyEntitlement(sessionUserId, userKeyPrincipal);
      recordUsageEntitlement(userKeyEntitlement);
      const keyScope = resolveUserKeyScope(userKeyPrincipal, userKeyEntitlement);
      const billingDenial = denyForBillingVerification(
        userKeyEntitlement,
        corsHeaders,
        keyScope.scope !== 'denied',
      );
      if (billingDenial) return billingDenial;
      // Key ownership does not prove paid access. Missing configuration and
      // unresolved entitlements must remain retryable failures, not grants.
      if (!userKeyEntitlement) {
        emitRequest(503, 'billing_verification_503', null);
        return new Response(
          JSON.stringify({
            error: 'Unable to verify API access',
            code: 'entitlement_verification_unavailable',
          }),
          {
            status: 503,
            headers: {
              ...corsHeaders,
              'Content-Type': 'application/json',
              'Cache-Control': 'no-store',
              'Retry-After': '5',
              'X-Billing-Verification': 'entitlement_verification_unavailable',
            },
          },
        );
      } else if (keyScope.scope === 'denied') {
        emitRequest(403, 'tier_403', null);
        return createGatewayAuthErrorResponse(
          403,
          keyScope.reason === 'over_cap'
            ? DESKTOP_KEY_LIMIT_ERROR
            : userKeyPrincipal.keyKind === 'desktop'
              ? 'Pro subscription required'
              : 'API access requires an active subscription',
          corsHeaders,
        );
      } else if (keyScope.scope === 'desktop') {
        if (isApiOnlyPath(pathname)) {
          emitRequest(403, 'tier_403', null);
          return createGatewayAuthErrorResponse(403, DESKTOP_KEY_API_ONLY_ERROR, corsHeaders);
        }
        if (!admitsDesktopKeyClientRequest(request)) {
          emitRequest(403, 'tier_403', null);
          return createGatewayAuthErrorResponse(403, DESKTOP_KEY_CLIENT_ERROR, corsHeaders);
        }
        // Pro-session treatment from here on, attributed to the owner.
        isDesktopPrincipal = true;
        rateLimitPrincipalUserId = sessionUserId;
      } else {
        // A validated user key plus active apiAccess is a trusted paid
        // principal even on routes without an endpoint tier policy.
        rateLimitPrincipalUserId = sessionUserId;
      }
    }

    // Pro freshness is an optional paid benefit, not an access gate. Resolve
    // only identities that were already verified above (Clerk bearer or a
    // user-owned API key), then fail closed to the ordinary cache policy when
    // entitlement state is absent, expired, or temporarily unavailable.
    //
    // Do not accept the Clerk role alone here: this contract is specifically
    // for active plans, while role='pro' can also represent legacy/test grants.
    let hasProFreshCacheAccess = internalMcpVerified && isProFreshCacheRpc;
    if (!hasProFreshCacheAccess && isProFreshCacheRpc && sessionUserId) {
      const ent =
        userKeyEntitlement !== undefined
          ? userKeyEntitlement
          : await getEntitlements(sessionUserId);
      recordUsageEntitlement(ent);
      hasProFreshCacheAccess =
        !!ent &&
        ent.features.tier >= 1 &&
        hasCurrentEntitlementCoverage(ent);
      if (hasProFreshCacheAccess) {
        rateLimitPrincipalUserId = sessionUserId;
      }
    }

    if (isCountryHistoryRpc && !keyCheck.valid && !wmKey && !request.headers.has('Authorization')) {
      keyCheck = { valid: true, required: false };
    }

    if (keyCheck.required && !keyCheck.valid) {
      if (needsLegacyProBearerGate) {
        const authHeader = request.headers.get('Authorization');
        if (authHeader?.startsWith('Bearer ')) {
          const { validateBearerToken } = await import('./auth-session');
          const session = await validateBearerToken(authHeader.slice(7));
          if (!session.valid) {
            emitRequest(401, 'auth_401', null);
            return createGatewayAuthErrorResponse(401, 'Invalid or expired session', corsHeaders, request);
          }
          // Capture identity for telemetry — legacy bearer auth bypasses the
          // earlier resolveClerkSession() block (only runs for tier-gated routes),
          // so without this premium bearer requests would emit as anonymous.
          if (session.userId) {
            sessionUserId = session.userId;
            usage.sessionUserId = session.userId;
            request = withAuthenticatedUserId(request, session.userId);
          }
          // Accept EITHER a Clerk 'pro' role OR a Convex Dodo entitlement with
          // tier >= 1. The Dodo webhook pipeline writes Convex entitlements but
          // does NOT sync Clerk publicMetadata.role, so a paying subscriber's
          // session.role stays 'free' indefinitely. A Clerk-role-only check
          // would block every paying user on legacy premium endpoints despite
          // a valid Dodo subscription. This mirrors the two-signal logic in
          // server/_shared/premium-check.ts::isCallerPremium so the gateway
          // gate and the per-handler gate agree on who is premium — same split
          // already documented at the frontend layer (panel-gating.ts:11-27).
          //
          // Note: validateBearerToken returns session.userId directly, so we
          // use it without needing to resolveSessionUserId() — sessionUserId
          // is intentionally only resolved for ENDPOINT_ENTITLEMENTS-tier-gated
          // endpoints earlier (line 292) to avoid a JWKS lookup on every
          // legacy premium request. validateBearerToken already does its own
          // verification here (line 360) and exposes userId on the result.
          let allowed = session.role === 'pro';
          if (!allowed && session.userId) {
            const ent = await getEntitlements(session.userId);
            recordUsageEntitlement(ent);
            const proCovered = !!ent &&
              ent.features.tier >= 1 &&
              hasCurrentEntitlementCoverage(ent);
            const billingDenial = denyForBillingVerification(
              ent,
              corsHeaders,
              proCovered,
            );
            if (billingDenial) return billingDenial;
            allowed = !!ent && ent.features.tier >= 1 && hasCurrentEntitlementCoverage(ent);
          }
          if (!allowed) {
            emitRequest(403, 'tier_403', null);
            return createGatewayAuthErrorResponse(403, 'Pro subscription required', corsHeaders);
          }
          rateLimitPrincipalUserId = session.userId;
          // Valid pro session (Clerk role OR Dodo entitlement) — fall through to route handling.
        } else {
          emitRequest(401, 'auth_401', null);
          return createGatewayAuthErrorResponse(401, keyCheck.error, corsHeaders, request);
        }
      } else {
        emitRequest(401, 'auth_401', null);
        return createGatewayAuthErrorResponse(401, keyCheck.error, corsHeaders, request);
      }
    }

    // Entitlement check — blocks tier-gated endpoints for users below required tier.
    // Admin API-key holders (WORLDMONITOR_VALID_KEYS, kind: 'enterprise') bypass.
    // User API keys do NOT bypass — the key owner's tier is checked normally.
    // Anonymous wms_ session tokens (kind: 'session') do NOT bypass — they are
    // freely mintable by any caller and are NOT user-bound (PR #3557 review).
    //
    // Internal-MCP verified path also bypasses: we already confirmed
    // tier ≥ 1 + mcpAccess === true above. Some ENDPOINT_ENTITLEMENTS
    // routes require tier 2, but Pro MCP callers only reach the gateway
    // through the MCP edge's whitelisted tool set.
    const isEnterpriseAuth = keyCheck.valid
      && Boolean(enterpriseCredential)
      && !isUserApiKey
      && keyCheck.kind === 'enterprise';
    if (requiresDirectLlmQuota && isEnterpriseAuth && enterpriseCredential !== wmKey) {
      const origin = request.headers.get('Origin');
      const hasRequestIntent = origin
        ? isAllowedOrigin(origin)
        : request.headers.get('Sec-Fetch-Site') === 'same-origin';
      if (!hasRequestIntent) {
        emitRequest(403, 'auth_403', null);
        return createGatewayAuthErrorResponse(403, 'Request intent required for cookie-authorized AI work', corsHeaders);
      }
    }
    // On ACCOUNT_PRIVATE_RPC_PATHS the session is the account, so its own
    // entitlement decides even when an operator key rides along. With no
    // session the handler refuses the operator key itself (401).
    if (
      !dockerSelfHostSessionAuthorized &&
      (!isEnterpriseAuth || (isAccountPrivateRpc && Boolean(sessionUserId))) &&
      !internalMcpVerified &&
      !seedRefreshVerified &&
      !relayWarmPingVerified
    ) {
      const entitlementCheck = await checkEntitlementDetailed(sessionUserId, pathname, corsHeaders, {
        clerkRole: sessionRole,
      });
      quotaEntitlements = entitlementCheck.entitlements;
      recordUsageEntitlement(entitlementCheck.entitlements);
      const entitlementResponse = entitlementCheck.response;
      if (entitlementResponse) {
        const entReason: RequestReason =
          entitlementResponse.status === 401 ? 'auth_401'
          : entitlementResponse.status === 403 ? 'tier_403'
          : entitlementResponse.status === 503 ? 'billing_verification_503'
          : 'ok';
        emitRequest(entitlementResponse.status, entReason, null);
        return entitlementResponse.status === 401 || entitlementResponse.status === 403
          ? markAuthErrorNoStore(entitlementResponse)
          : entitlementResponse;
      }

      // A successful tier gate proves this server-derived principal currently
      // holds the paid access required by the route. Reuse that authorization
      // decision for both endpoint and global limiter attribution so Pro users
      // behind a NAT do not share an IP bucket with unrelated traffic.
      if (sessionUserId && isTierGated) {
        rateLimitPrincipalUserId = sessionUserId;
      }

      // #5206: summarize refreshes from multiple active Pro users can share a
      // NAT/public IP and collectively exhaust the endpoint's 30/min abuse
      // bucket. Keep the exact same fail-closed endpoint policy, but isolate
      // confirmed active paid principals. Signed-in free, anonymous, expired,
      // and unresolvable callers deliberately retain the per-IP bucket.
      // requiresDirectLlmQuota intentionally limits this exception to
      // spend-bearing summarize requests: translate/malformed requests do not
      // spend direct LLM quota and keep ordinary per-IP behavior, while cache
      // lookup is handled by its distinct route.
      if (
        pathname === '/api/news/v1/summarize-article' &&
        requiresDirectLlmQuota &&
        sessionUserId
      ) {
        // This guard runs before the entitlement lookup needed to choose the
        // final endpoint bucket. Its distinct 600/min IP namespace matches the
        // repo-wide global ceiling (20x the endpoint's 30/min spend cap): enough
        // NAT headroom for legitimate Pro refreshes, while bounding per-IP
        // entitlement-I/O amplification and failing closed when Redis degrades.
        const attributionGuardResponse = await checkFailClosedScopedIpRateLimit(
          request,
          'summarize-article:principal-attribution',
          600,
          '60 s',
          corsHeaders,
        );
        if (attributionGuardResponse) {
          const reason = getRateLimitTelemetryReason(
            attributionGuardResponse,
            'rate_limit_429',
          );
          emitRequest(attributionGuardResponse.status, reason, null);
          return attributionGuardResponse;
        }

        const ent = entitlementCheck.entitlements ?? (
          userKeyEntitlement !== undefined
            ? userKeyEntitlement
            : await getEntitlements(sessionUserId)
        );
        quotaEntitlements = ent;
        recordUsageEntitlement(ent);
        if (ent && ent.features.tier >= 1 && hasCurrentEntitlementCoverage(ent)) {
          rateLimitPrincipalUserId = sessionUserId;
        }
      }
    }

    // Route matching — if POST doesn't match, convert to GET for stale clients.
    // Never apply POST-to-GET fallback on PUBLIC_NO_AUTH_RPC_PATHS: CDNs do not
    // cache POST, so rewriting POST {} to GET on a public read-only route lets
    // an unauthenticated caller bypass CDN caching and hit origin/Redis directly.
    // Strict compatibility 400s stay pending until the normal endpoint/global
    // limiter path runs so malformed or nested bodies still consume the GET
    // route's abuse budget. The pending response is returned before
    // direct-LLM quota and handler dispatch.
    let matchedHandler = router.match(request);
    let pendingPostToGetCompatError: Response | null = null;
    if (!matchedHandler && request.method === 'POST' && !PUBLIC_NO_AUTH_RPC_PATHS.has(pathname)) {
      if (isPostToGetCompatibleBodySize(request.headers)) {
        const url = new URL(request.url);
        const getProbe = new Request(url.toString(), { method: 'GET', headers: request.headers });
        const getProbeHandler = router.match(getProbe);
        if (getProbeHandler) {
          let compatErrorBody: Record<string, unknown> | null = null;
          let compatFields: PostToGetCompatField[] = [];
          try {
            const parsed = parsePostToGetCompatBody(await request.clone().text());
            if (parsed.status === 'ok') {
              compatFields = parsed.fields;
            } else {
              compatErrorBody = postToGetCompatErrorBody(parsed);
            }
          } catch {
            compatErrorBody = { error: 'malformed_request' };
          }
          if (compatErrorBody) {
            pendingPostToGetCompatError = new Response(JSON.stringify(compatErrorBody), {
              status: 400,
              headers: { 'Content-Type': 'application/json', ...corsHeaders },
            });
            matchedHandler = getProbeHandler;
            request = getProbe;
          } else {
            applyPostToGetCompatFields(url.searchParams, compatFields);
            const getReq = new Request(url.toString(), { method: 'GET', headers: request.headers });
            matchedHandler = router.match(getReq);
            if (matchedHandler) request = getReq;
          }
        }
      }
    }
    if (!matchedHandler) {
      const allowed = router.allowedMethods(rawPathname);
      if (allowed.length > 0) {
        emitRequest(405, 'method_not_allowed', null);
        return new Response(JSON.stringify({ error: 'Method not allowed' }), {
          status: 405,
          headers: { 'Content-Type': 'application/json', Allow: allowed.join(', '), ...corsHeaders },
        });
      }
      emitRequest(404, 'unknown_route', null);
      return new Response(JSON.stringify({ error: 'Not found' }), {
        status: 404,
        headers: { 'Content-Type': 'application/json', ...corsHeaders },
      });
    }

    const requiredBboxDiagnostic = getRequiredBboxDiagnostic(request, pathname);
    const identityForScope = buildUsageIdentity(usage);

    // ── Idempotency-Key support (mutation retry-safety) ──────────────────────
    // Opt-in: only a POST carrying the header. POST→GET-converted batch reads
    // (compat block above) are already GET here and are skipped. Scope by the
    // resolved principal so a key can never replay another caller's response.
    // Fail-open: any Redis issue proceeds without idempotency (see the module).
    // Routes in IDEMPOTENCY_EXEMPT_RPC_PATHS own their own retry semantics (per-row
    // outcomes recomputed against current state), so generic whole-response replay would
    // violate their contract. The published OpenAPI already omits the parameter for them;
    // ignore the header here too, otherwise a client that sends it anyway still gets the
    // replay the spec says it cannot.
    let idempotency: IdempotencyOutcome | null = null;
    const hasIdempotencyKey = request.method === 'POST'
      && request.headers.has(IDEMPOTENCY_HEADER)
      && !IDEMPOTENCY_EXEMPT_RPC_PATHS.has(pathname);
    const idScope = isUserApiKey && pathname === '/api/v2/shipping/webhooks'
      ? userKeyPrincipal?.keyHash ?? null
      : identityForScope.principal_id ?? identityForScope.customer_id;
    const idempotencyScope = idScope ? `${identityForScope.auth_kind}:${idScope}` : null;

    // Look up an existing idempotency record before rate-limit/quota counters.
    // This lets a retry of completed work replay without charging a duplicate
    // unit. A miss does NOT claim the key; fresh executions still pass through
    // the normal abuse controls before `beginIdempotency()` below.
    if (hasIdempotencyKey) {
      const peek = await peekIdempotency({
        request,
        pathname,
        scope: idempotencyScope,
        idempotencyKey: request.headers.get(IDEMPOTENCY_HEADER) ?? '',
        corsHeaders,
      });
      switch (peek.kind) {
        case 'invalid':
          emitRequest(400, 'idempotency_invalid', null);
          return peek.response;
        case 'replay':
          emitRequest(peek.response.status, 'idempotent_replay', null);
          return peek.response;
        case 'conflict':
          emitRequest(409, 'idempotency_conflict', null);
          return peek.response;
        case 'mismatch':
          emitRequest(422, 'idempotency_mismatch', null);
          return peek.response;
        // 'miss' proceeds to rate limiting; 'disabled' preserves fail-open behavior.
      }
    }

    // Gateway rate limiting — two-phase: endpoint-specific first, then global fallback.
    // Confirmed paid principals use per-user buckets; other traffic uses IP.
    //
    // Only a single-use admission for this exact request waives the prepaid
    // endpoint/global limit. Account meters and auth still run for every call.
    const subRequestAdmission = await consumeSubRequestAdmission(request, rateLimitPrincipalUserId
      ? formatTrustedRateLimitPrincipal(rateLimitPrincipalUserId, isUserApiKey ? 'api_key' : 'session')
      : null);
    if (subRequestAdmission.status === 'unavailable') {
      const response = new Response(JSON.stringify({ error: 'Rate-limit service temporarily unavailable' }), {
        status: 503,
        headers: {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store',
          ...RATE_LIMIT_DEGRADED_HEADERS,
          ...corsHeaders,
        },
      });
      emitRequest(503, 'rate_limit_degraded', null);
      return response;
    }
    const isServerSubRequest = subRequestAdmission.status === 'admitted';
    // Google searches and Living Investigations write RPCs keep their tighter
    // per-endpoint budget even after verified MCP admission.
    const enforceMcpEndpointLimit = pathname === '/api/aviation/v1/search-google-flights'
      || pathname === '/api/aviation/v1/search-google-dates'
      || pathname === '/api/investigations/v1/subscribe-investigation-tripwire'
      || pathname === '/api/investigations/v1/pin-investigation'
      || pathname === '/api/investigations/v1/vote-investigation';
    if (!isServerSubRequest && internalMcpVerified && enforceMcpEndpointLimit) {
      const endpointRlResponse = await checkEndpointRateLimit(request, pathname, corsHeaders, {
        principalUserId: request.headers.get(TRUSTED_USER_ID_HEADER)!,
        principalScope: 'session',
      });
      if (endpointRlResponse) {
        const reason = getRateLimitTelemetryReason(endpointRlResponse, 'rate_limit_429_endpoint');
        emitRequest(endpointRlResponse.status, reason, null);
        return endpointRlResponse;
      }
    }

    // Rate-limit headers (+ the overage marker) a pooled Enterprise account
    // request carries on its served response; set by the per-account block
    // below once the request is counted on the account's day key.
    let accountResponseHeaders: Record<string, string> | null = null;
    // Releases the daily-meter charge (pooled account, per-user or desktop)
    // for a request that ends without being served, and drops the overage
    // marker and account headers with it. Idempotent.
    let rollbackDailyMeter: (() => Promise<void>) | undefined;
    const releaseDailyMeter = async (): Promise<void> => {
      const rollback = rollbackDailyMeter;
      rollbackDailyMeter = undefined;
      usage.overage = null;
      accountResponseHeaders = null;
      if (rollback) await rollback();
    };
    // If dispatch throws later (e.g. a handler response body that fails to
    // stream), the outer wrapper releases the charge.
    pendingDailyMeterReleases.set(originalRequest, releaseDailyMeter);

    let pendingGlobalRateLimit: Promise<Response | null> | null = null;
    let pendingApiKeyRateLimit: Promise<{ response: Response | null; governed: boolean }> | null = null;
    let apiKeyFallbackRateLimitOptions: RateLimitOptions | null = null;

    // Internal-MCP verified requests skip the remaining gateway layer: the MCP edge
    // already enforced 50/day + 60/min per userId in api/mcp.ts. A second
    // limiter here would create misleading double-counting and could 429
    // legitimate Pro tool fetches that pass the upstream cap.
    //
    if (!internalMcpVerified) {
      // These local provider lookups use the sidecar cache without Upstash.
      // Keep these exceptions exact-path; cloud requests retain the provider cap.
      const isSidecarProviderLookup = process.env.LOCAL_API_MODE === 'tauri-sidecar'
        && (pathname === '/api/aviation/v1/track-aircraft'
          || pathname === '/api/military/v1/get-wingbits-live-flight'
          || pathname === '/api/imagery/v1/search-imagery'
          || pathname === '/api/webcam/v1/get-webcam-image');
      const endpointRlResponse = isServerSubRequest || isSidecarProviderLookup || isSidecarOllamaTranslation ? null : rateLimitPrincipalUserId
        ? await checkEndpointRateLimit(request, pathname, corsHeaders, {
            principalUserId: rateLimitPrincipalUserId,
            principalScope: isUserApiKey ? 'api_key' : 'session',
          })
        : await checkEndpointRateLimit(request, pathname, corsHeaders);
      if (endpointRlResponse) {
        const reason = getRateLimitTelemetryReason(
          endpointRlResponse,
          'rate_limit_429_endpoint',
        );
        emitRequest(endpointRlResponse.status, reason, null);
        return endpointRlResponse;
      }

      // ── Per-account API rate limit (#3199) ──────────────────────────────
      // Eligible authenticated keys — a valid user key (which carries NO
      // keyCheck.kind, so `isUserApiKey` is the discriminator) or an enterprise
      // env key — are governed by a per-account burst + daily meter (enforced
      // at the sold allowance, #4635) instead of the global fallback. In ENFORCE
      // confirmed burst admission bypasses that fallback; in SHADOW they record telemetry
      // and still fall through to it. Validated user keys use their trusted
      // principal there, while enterprise keys retain IP attribution.
      // Limits are NOT in scope here (checkEntitlement discards `features`), so
      // user keys resolve getEntitlements explicitly (cached); enterprise keys
      // carry no entitlement and use hardcoded limits.
      let governedByApiKeyLayer = false;

      // WORLDMONITOR-12A: scope the bucket to the credential, not just the
      // user. An API key and a browser session resolve to the same Clerk id,
      // so without this a customer's own scraper drains the 600/min budget
      // and their dashboard 429s. In production on 2026-09-11 that was 598
      // scraper successes against 2 for the same person's browser.
      const rateLimitOptions: RateLimitOptions = rateLimitPrincipalUserId
        ? {
            principalUserId: rateLimitPrincipalUserId,
            principalScope: isUserApiKey ? 'api_key' : 'session',
          }
        : {};
      let startedGlobalRateLimit: Promise<Response | null> | null = null;

      // ── Per-account desktop-key meter (plan 2026-10-25-001, KTD6) ────────
      // One counter per OWNER per UTC day plus a per-minute burst bucket, so
      // two keys share one allowance and revoke-and-recreate cannot reset it.
      // Replaces the #3199 REST meter for desktop principals (they are Pro
      // subscribers, not API customers) and runs on every route, sub-requests
      // included, like the account meters above. Fails CLOSED: a Redis error
      // is the same rate-limit-degraded 503 the sub-request admission emits.
      if (isDesktopPrincipal && sessionUserId) {
        const budget = await chargeDesktopKeyBudget({
          userId: sessionUserId,
          entitlement: userKeyEntitlement,
          pipeline: (cmds) => runRedisPipeline(cmds),
        });
        if (!budget.ok) {
          emitRequest(
            budget.status,
            budget.reason === 'unavailable' ? 'rate_limit_degraded' : budget.reason === 'daily' ? 'rl_ceiling_429' : 'rl_min_429',
            null,
          );
          return new Response(JSON.stringify(budget.body), {
            status: budget.status,
            headers: { 'Content-Type': 'application/json', ...budget.headers, ...corsHeaders },
          });
        }
        // Daily only: an unserved request keeps its burst slot spent.
        rollbackDailyMeter = budget.releaseDaily;
      }

      if (keyCheck.valid && (isUserApiKey || isEnterpriseAuth) && !isDesktopPrincipal) {
        const flagEnforce = process.env.API_RATE_LIMIT_ENFORCE === 'true';
        let perMinute = 0;
        let allowance = -1;
        let identity = '';
        let planKey = ''; // #4635 — hoisted for the informative 429 (ent is block-scoped below)
        // Enterprise contract member: the key owner's requests draw on the
        // account's pooled day key and burst bucket (`acct:<id>`), shared with
        // every other member and with their MCP calls. `allowance` below is
        // then the SAFETY LIMIT (contract allowance × breaker multiple), not
        // the contract allowance: requests between the two are served and
        // billed as overage.
        let account: AccountRateLimitPlan | null = null;
        if (isEnterpriseAuth) {
          perMinute = ENTERPRISE_API_RATE_LIMIT; // hardcoded — no entitlement row
          // A circuit-breaker ceiling, not a plan limit (high-usage-alarm.ts).
          allowance = OPERATOR_KEY_DAILY_CEILINGS.restRequests;
          planKey = 'enterprise'; // top tier — named in the 429, but no upgrade_url
          usage.tier = 3; // enterprise tier — no entitlement row to read it from
          // (plan_key defaults to 'enterprise' in buildUsageIdentity)
          // Enterprise burst and daily meter are keyed PER KEY (not per
          // account) by design: these are operator-issued
          // WORLDMONITOR_VALID_KEYS with no shared userId, so each operator key
          // gets its own budget rather than contending for one shared bucket.
          // (User keys below key on userId so a customer can't multiply their
          // allowance.)
          identity = hashKeySync(enterpriseCredential);
        } else if (sessionUserId) {
          // Reuse the entitlement the #4611 gate above already resolved for this
          // same user key (undefined ⇒ the gate didn't run, e.g. a Clerk-session
          // caller with no wm_ key — resolve it now). Avoids a duplicate lookup
          // on the hot active-key path.
          const ent =
            userKeyEntitlement !== undefined
              ? userKeyEntitlement
              : await getEntitlements(sessionUserId);
          if (ent) {
            // #4572 — attribute the usage event to the caller's real tier +
            // plan (recorded even for downgraded keys), so the limit-abuse
            // audit can compare each request to the customer's actual cap.
            recordUsageEntitlement(ent);
          }
          account = ent && !ent.verificationUnavailable ? accountRateLimitPlan(ent.account) : null;
          if (ent && account) {
            perMinute = account.perMinuteBurst;
            allowance = account.breakerCeiling;
            planKey = ent.planKey;
            identity = account.identity;
            usage.accountId = account.id;
          } else if (ent && ent.features.apiAccess && ent.features.apiRateLimit > 0) {
            perMinute = ent.features.apiRateLimit;
            // undefined ⇒ fail-open (no daily limit); -1 ⇒ unlimited.
            allowance =
              typeof ent.features.apiDailyAllowance === 'number'
                ? ent.features.apiDailyAllowance
                : -1;
            planKey = ent.planKey;
            identity = sessionUserId;
          }
          // else: downgraded / null entitlement ⇒ not eligible (perMinute = 0),
          // falls through to the per-IP path — never a slidingWindow(0).
        }

        // Account limits are contract terms, not the self-serve rollout, so
        // they are enforced whatever API_RATE_LIMIT_ENFORCE says. Everyone
        // else stays governed by the flag exactly as before.
        const enforce = flagEnforce || account !== null;
        if (perMinute > 0 && identity) {
          // #4635 — informative 429 upgrade link; omitted for enterprise/top tier.
          const upgradeUrl =
            planKey && planKey !== 'enterprise' ? 'https://worldmonitor.app/' : undefined;
          const runApiKeyLimit = async (): Promise<{ response: Response | null; governed: boolean }> => {
            // 1. Per-minute burst (hard limit).
            const burst = await checkBurst(perMinute, identity);
            if (burst.ok === false) {
              if (enforce) {
                recordApiKeyRateLimitDenial(identity, burst.reset);
                const retryAfterSec = Math.max(1, Math.ceil((burst.reset - Date.now()) / 1000));
                emitRequest(429, 'rl_min_429', null);
                return {
                  governed: true,
                  response: new Response(JSON.stringify({
                    error: 'Too many requests',
                    plan: planKey || undefined,
                    limit: burst.limit,
                    limit_type: 'per_minute',
                    reset: new Date(burst.reset).toISOString(),
                    upgrade_url: upgradeUrl,
                  }), {
                    status: 429,
                    headers: {
                      'Content-Type': 'application/json',
                      'Cache-Control': 'no-store',
                      ...rateLimitHeaders({ limit: burst.limit, remaining: 0, resetMs: burst.reset, retryAfterSec, windowSec: 60 }),
                      ...corsHeaders,
                    },
                  }),
                };
              }
              pendingShadowReason = 'rl_min_shadow';
            } else if (allowance >= 0) {
              // 2. Daily meter — hard-rejects at the sold allowance (#4635).
              //    Skipped for unlimited (-1); reserveDailyMeter fail-opens on <=0.
              const meter = await reserveDailyMeter({
                userId: identity,
                allowance,
                pipeline: (cmds) => runRedisPipeline(cmds),
                // Pooled meters also count the member, for the per-member
                // breakdown of the account's day.
                ...(account && sessionUserId ? { memberUserId: sessionUserId } : {}),
              });
              if (meter.metered) rollbackDailyMeter = meter.rollback;
              // Tier-3 ceilings are circuit breakers; page well before one trips.
              // A contract account has its own breaker (the safety limit below)
              // and expected overage, so the self-serve Enterprise page is not
              // for it.
              if (meter.metered && planKey === 'enterprise' && !account) {
                reportHighUsageIfCrossed({
                  meter: 'rest',
                  credential: isEnterpriseAuth ? 'operator-key' : 'enterprise-plan',
                  principal: identity,
                  newCount: meter.count,
                  ceiling: allowance,
                  ctx,
                });
              }
              if (meter.overLimit && account) {
                // The breaker, not the allowance (account-rate-limit.ts).
                recordApiKeyRateLimitDenial(identity, Date.now() + meter.retryAfterSec * 1000);
                await meter.rollback();
                emitRequest(429, 'rl_ceiling_429', null);
                return { governed: true, response: accountSafetyLimitResponse(account, meter, corsHeaders, planKey) };
              }
              if (meter.metered && account) {
                usage.overage = meter.count > account.dailyAllowance;
                accountResponseHeaders = accountServedHeaders(account, meter);
              }
              if (meter.overLimit) {
                if (enforce) {
                  recordApiKeyRateLimitDenial(identity, Date.now() + meter.retryAfterSec * 1000);
                  await meter.rollback();
                  emitRequest(429, 'rl_ceiling_429', null);
                  return {
                    governed: true,
                    response: new Response(JSON.stringify({
                      error: 'Daily request limit reached',
                      plan: planKey || undefined,
                      limit: allowance,
                      limit_type: 'daily',
                      reset: new Date(Date.now() + meter.retryAfterSec * 1000).toISOString(),
                      upgrade_url: upgradeUrl,
                    }), {
                      status: 429,
                      headers: {
                        'Content-Type': 'application/json',
                        'Cache-Control': 'no-store',
                        ...rateLimitHeaders({
                          limit: allowance,
                          remaining: 0,
                          resetMs: Date.now() + meter.retryAfterSec * 1000,
                          retryAfterSec: meter.retryAfterSec,
                          // Daily ceiling window (24 h) for the advertised policy.
                          windowSec: 86_400,
                        }),
                        ...corsHeaders,
                      },
                    }),
                  };
                }
                pendingShadowReason = 'rl_ceiling_shadow';
              }
            }
            // Confirmed burst admission + enforce ⇒ the per-account layer governs
            // this request and skips the global fallback. If unavailable or in shadow, keep that
            // fallback active: validated user keys use their trusted principal,
            // while enterprise keys retain IP attribution.
            return { governed: enforce && burst.ok === true, response: null };
          };

          const canOverlapApiKeyLimit = enforce
            && !isServerSubRequest
            && !hasEndpointRatePolicy(pathname)
            && GLOBAL_RATE_LIMIT_OVERLAP_PATHS.has(pathname)
            && request.method === 'GET'
            && !isApiKeyRateLimitDenialKnown(identity)
            && !isGlobalRateLimitDenialKnown(request, rateLimitOptions)
            && !isPublicNoAuthRpc
            && !pendingPostToGetCompatError
            && !requiresDirectLlmQuota
            && !hasIdempotencyKey
            && !isCountryHistoryRpc;

          // In shadow mode the account check never denies and never replaces the
          // global fallback below, so both always run, on separate counters.
          // Starting them together saves one Redis round trip.
          if (!enforce && !isServerSubRequest && !hasEndpointRatePolicy(pathname)) {
            startedGlobalRateLimit = checkRateLimit(request, corsHeaders, rateLimitOptions);
            void startedGlobalRateLimit.catch(() => {});
          }

          if (canOverlapApiKeyLimit) {
            pendingApiKeyRateLimit = runApiKeyLimit();
            void pendingApiKeyRateLimit.catch(() => {});
            apiKeyFallbackRateLimitOptions = rateLimitOptions;
            governedByApiKeyLayer = true;
          } else {
            const apiKeyLimitOutcome = await runApiKeyLimit();
            if (apiKeyLimitOutcome.response) return apiKeyLimitOutcome.response;
            if (apiKeyLimitOutcome.governed) governedByApiKeyLayer = true;
          }
        }
      }

      if (!isServerSubRequest && !governedByApiKeyLayer && !hasEndpointRatePolicy(pathname)) {
        // Read before a new checkRateLimit, which may record a denial, and after
        // the account check, during which an early one may have.
        const denialKnown = isGlobalRateLimitDenialKnown(request, rateLimitOptions);
        const rateLimitCheck = startedGlobalRateLimit ?? checkRateLimit(request, corsHeaders, rateLimitOptions);
        // All remaining pre-handler gates must be inactive before speculating.
        // A caller already denied in this window waits, so its handler never
        // runs: repeat 429s cost no handler Redis reads. Unauthenticated
        // public=1 cache misses also wait for checkRateLimit so cache-busting
        // probes cannot execute handler Redis reads ahead of rate-limit enforcement.
        if (GLOBAL_RATE_LIMIT_OVERLAP_PATHS.has(pathname) && request.method === 'GET' && !denialKnown
          && !isPublicNoAuthRpc
          && !pendingPostToGetCompatError && !requiresDirectLlmQuota && !hasIdempotencyKey && !isCountryHistoryRpc) {
          pendingGlobalRateLimit = rateLimitCheck;
          void pendingGlobalRateLimit.catch(() => {});
        }
        const rateLimitResponse = pendingGlobalRateLimit ? null : await rateLimitCheck;
        if (rateLimitResponse) {
          await releaseDailyMeter();
          const reason = getRateLimitTelemetryReason(
            rateLimitResponse,
            'rate_limit_429_global',
          );
          emitRequest(rateLimitResponse.status, reason, null);
          return rateLimitResponse;
        }
      }
    }

    if (pendingPostToGetCompatError) {
      await releaseDailyMeter();
      emitRequest(400, 'malformed_request', null);
      return pendingPostToGetCompatError;
    }

    // Held from reservation until the outcome is known. reserveDirectLlmQuota
    // charges the caller's daily allowance up front (INCR before the handler
    // runs); every path below that ends without serving an answer releases
    // it through this handle instead of leaving the slot spent (#5147, and
    // the same defect api/chat-analyst.ts fixed for its own reservation in
    // #7217). rollback is idempotent, so calling it from more than one exit
    // path is safe.
    let directLlmRollback: (() => Promise<void>) | null = null;
    const releaseDirectLlmReservation = async (): Promise<void> => {
      const rollback = directLlmRollback;
      directLlmRollback = null;
      pendingDirectLlmReservations.delete(originalRequest);
      if (rollback) await rollback();
    };

    if (requiresDirectLlmQuota) {
      // The Docker principal is deliberately derived from nginx's trusted
      // X-Real-IP value (docker/nginx.conf stamps $remote_addr), not from the
      // freely mintable token: rotating sessions must not reset spend.
      // Hashing keeps the raw address out of Redis keys.
      const dockerQuotaUserId = dockerSelfHostSessionAuthorized
        ? `docker:${hashKeySync(deriveIp(request) ?? 'unknown')}`
        : null;
      // Operator keys carry no account, so they are metered per key on the
      // bucket api/widget-agent.ts already charges for the same key.
      const operatorQuotaUserId = isEnterpriseAuth
        ? await operatorKeyQuotaPrincipal(enterpriseCredential)
        : null;
      const quotaUserId = operatorQuotaUserId ?? sessionUserId ?? dockerQuotaUserId;
      if (!quotaUserId) {
        await releaseDailyMeter();
        emitRequest(401, 'auth_401', null);
        return createGatewayAuthErrorResponse(401, 'Pro authentication required', corsHeaders, request);
      }

      let ent: CachedEntitlements | null = null;
      if (isEnterpriseAuth) {
        directLlmDailyLimit = OPERATOR_KEY_DAILY_CEILINGS.directLlmCalls;
      } else {
        // Tier-1 legacy Clerk-role grants intentionally bypass the ordinary
        // entitlement lookup. Re-read the cached row when available so Pro
        // Business/API plans still receive their catalog-specific dashboard-AI
        // allowance.
        ent = quotaEntitlements ?? (
          sessionUserId
            ? userKeyEntitlement !== undefined
              ? userKeyEntitlement
              : await getEntitlements(sessionUserId)
            : null
        );
        if (ent) recordUsageEntitlement(ent);
        // resolveActiveDirectLlmLimit — NOT the raw catalog read — decides this.
        // A caller we cannot confirm as actively paid (free tier, lapsed row, no
        // row, or a verification outage) must land on the unverified floor, never
        // on the paid default: this endpoint spends real provider budget, and
        // two of the DIRECT_LLM_GATEWAY_QUOTA_PATHS carry no tier gate at all.
        directLlmDailyLimit = sessionUserId
          ? resolveActiveDirectLlmLimit(ent)
          : DIRECT_LLM_UNVERIFIED_DAILY_QUOTA_LIMIT;
      }

      // `null` is unlimited. The catalog no longer sells it, but a malformed
      // row can still resolve there; skip Redis for it rather than guess.
      if (directLlmDailyLimit !== null) {
        const reservation = await reserveDirectLlmQuota({
          userId: quotaUserId,
          limit: directLlmDailyLimit,
          pipeline: (cmds) => runRedisPipeline(cmds, true),
        });
        if (!reservation.ok) {
          await releaseDailyMeter();
          const response = createDirectLlmQuotaFailureResponse(reservation, corsHeaders);
          emitRequest(
            response.status,
            response.status === 429 ? 'rate_limit_429_direct_llm' : 'rate_limit_degraded',
            null,
          );
          return response;
        }
        if (isEnterpriseAuth || (ent?.features.tier ?? 0) >= 3) {
          reportHighUsageIfCrossed({
            meter: 'direct-llm',
            credential: isEnterpriseAuth ? 'operator-key' : 'enterprise-plan',
            principal: isEnterpriseAuth ? hashKeySync(enterpriseCredential) : quotaUserId,
            newCount: reservation.newCount,
            ceiling: directLlmDailyLimit,
            ctx,
          });
        }
        directLlmRollback = reservation.rollback;
        pendingDirectLlmReservations.set(originalRequest, reservation.rollback);
      }
    }

    // Gate on presence (not truthiness) so a present-but-empty header is
    // rejected as malformed rather than silently ignored.
    if (hasIdempotencyKey) {
      idempotency = await beginIdempotency({
        request,
        pathname,
        // Tag the scope with the auth kind so value spaces (Clerk id vs hashed
        // key vs customer ref) can never collide across authentication methods.
        scope: idempotencyScope,
        idempotencyKey: request.headers.get(IDEMPOTENCY_HEADER) ?? '',
        corsHeaders,
      });
      // The peek above ran before the reservation, so these short-circuits
      // only fire when a concurrent request for the same key completed in
      // between. None of them executes the handler; give the slot back.
      switch (idempotency.kind) {
        case 'invalid':
          await releaseDirectLlmReservation();
          await releaseDailyMeter();
          emitRequest(400, 'idempotency_invalid', null);
          return idempotency.response;
        case 'replay':
          await releaseDirectLlmReservation();
          await releaseDailyMeter();
          emitRequest(idempotency.response.status, 'idempotent_replay', null);
          return idempotency.response;
        case 'conflict':
          await releaseDirectLlmReservation();
          await releaseDailyMeter();
          emitRequest(409, 'idempotency_conflict', null);
          return idempotency.response;
        case 'mismatch':
          await releaseDirectLlmReservation();
          await releaseDailyMeter();
          emitRequest(422, 'idempotency_mismatch', null);
          return idempotency.response;
        // 'disabled' (fail-open) and 'proceed' fall through to execution.
      }
    }

    // Execute handler with top-level error boundary.
    // Wrap in runWithUsageScope so deep fetch helpers (fetchJson,
    // cachedFetchJsonWithMeta) can attribute upstream calls to this customer
    // without leaf handlers having to thread a usage hook through every call.
    let response: Response;
    const handlerCall = matchedHandler;
    // Handlers that re-dispatch sub-requests must charge the caller's own
    // budget; the identity resolved above is the only trustworthy source for
    // it, since raw credential headers are unvalidated at that point. Absent
    // a resolved principal the marker stays unset and handlers fall back to
    // the caller's IP, matching this gateway's own attribution.
    let aliasedRequest = withCountryCodeQueryAlias(request);
    // Ship positions stay in our own apps (#11665): an allowlist, so any
    // caller kind not named here (user, operator, tester, widget key, internal
    // MCP, seed or relay paths, and anything added later) is stripped. A
    // Docker self-host or desktop sidecar serves its operator's own relay.
    let vesselPositionsWithheld = false;
    let vesselPositionsAsked = false;
    if (pathname === VESSEL_SNAPSHOT_PATH && process.env.LOCAL_API_MODE !== 'docker' && process.env.LOCAL_API_MODE !== 'tauri-sidecar') {
      vesselPositionsAsked = asksForVesselPositions(aliasedRequest);
      const mayReadPositions = isDesktopPrincipal
        || (authenticatedByAppSession && !isUserApiKey && !isEnterpriseAuth && !internalMcpVerified);
      if (!mayReadPositions) {
        const stripped = withoutVesselPositionParams(aliasedRequest);
        aliasedRequest = stripped.request;
        vesselPositionsWithheld = stripped.asked;
      }
    }
    const requestForHandler = rateLimitPrincipalUserId
      ? withTrustedRateLimitPrincipal(
          aliasedRequest,
          rateLimitPrincipalUserId,
          isUserApiKey ? 'api_key' : 'session',
        )
      : aliasedRequest;
    if (vesselPositionsWithheld) markVesselPositionsWithheld(requestForHandler);
    if (subRequestAdmission.status === 'admitted' && subRequestAdmission.callerIpKey) {
      bindAdmittedCallerIpKey(requestForHandler, subRequestAdmission.callerIpKey);
    }
    if (pathname.startsWith('/api/incidents/v1/')) {
      const principal = rateLimitPrincipalUserId ?? sessionUserId;
      const tier = isEnterpriseAuth ? 3 : usage.tier ?? (principal && isTierGated ? 1 : 0);
      if (principal || isEnterpriseAuth) {
        const principalScope = isEnterpriseAuth ? `enterprise:${hashKeySync(enterpriseCredential)}` : `user:${principal}`;
        bindIncidentAccess(requestForHandler, {
          tier,
          commercialRedistributionAllowed: isEnterpriseAuth || tier >= 2,
          principalScope,
        });
      }
    }
    if (isCountryHistoryRpc) {
      const userId = sessionUserId ?? usage.sessionUserId;
      const ent = !isEnterpriseAuth && userId ? (userKeyEntitlement ?? quotaEntitlements ?? await getEntitlements(userId)) : null;
      const denial = ent?.verificationUnavailable ? getBillingVerificationDenial(ent, corsHeaders) : null;
      if (denial) {
        await releaseDailyMeter();
        return denial;
      }
      bindCountryHistoryAccess(requestForHandler, isEnterpriseAuth ? 365 : countryHistoryDays(ent));
    }
    try {
      const handlerResult = runWithUsageScope(
        {
          ctx: ctx ?? { waitUntil: () => {} },
          requestId: deriveRequestId(originalRequest),
          customerId: identityForScope.customer_id,
          route: pathname,
          tier: identityForScope.tier,
        },
        () => handlerCall(requestForHandler),
      );
      if (pendingApiKeyRateLimit) {
        // A denied request discards even a rejected handler result.
        void handlerResult.catch(() => {});
        const apiKeyLimitOutcome = await pendingApiKeyRateLimit;
        if (apiKeyLimitOutcome.response) {
          return apiKeyLimitOutcome.response;
        }
        if (!apiKeyLimitOutcome.governed && apiKeyFallbackRateLimitOptions) {
          const fallbackResponse = await checkRateLimit(request, corsHeaders, apiKeyFallbackRateLimitOptions);
          if (fallbackResponse) {
            await releaseDailyMeter();
            const reason = getRateLimitTelemetryReason(fallbackResponse, 'rate_limit_429_global');
            emitRequest(fallbackResponse.status, reason, null);
            return fallbackResponse;
          }
        }
      }
      if (pendingGlobalRateLimit) {
        // A denied request discards even a rejected handler result.
        void handlerResult.catch(() => {});
        const rateLimitResponse = await pendingGlobalRateLimit;
        if (rateLimitResponse) {
          await releaseDailyMeter();
          const reason = getRateLimitTelemetryReason(rateLimitResponse, 'rate_limit_429_global');
          emitRequest(rateLimitResponse.status, reason, null);
          return rateLimitResponse;
        }
      }
      response = await handlerResult;
    } catch (err) {
      console.error('[gateway] Unhandled handler error:', err);
      // A crash in our handler is not a served request; do not bill it.
      await releaseDailyMeter();
      response = new Response(JSON.stringify({ message: 'Internal server error' }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    // A server error is never billed: give the daily-meter charge back so it
    // neither consumes the allowance nor counts as contract overage.
    if (response.status >= 500) await releaseDailyMeter();

    // Merge CORS + handler side-channel headers into response.
    // Every side channel below is keyed by the Request object the handler
    // wrote it on, which is requestForHandler: a stamped principal makes it
    // a clone, so draining the pre-stamp request would silently drop every
    // header, retryable marker and status override set by an authenticated
    // caller's handler.
    const mergedHeaders = new Headers(response.headers);
    setHeadersFromRecord(mergedHeaders, corsHeaders);
    const extraHeaders = drainResponseHeaders(requestForHandler);
    if (extraHeaders) {
      setHeadersFromRecord(mergedHeaders, extraHeaders);
    }
    appendDeprecationPolicyLink(mergedHeaders);
    if (accountResponseHeaders) {
      setHeadersFromRecord(mergedHeaders, accountResponseHeaders);
    }
    const retryableResponse = drainRetryableResponse(requestForHandler);

    // Release the direct-LLM reservation when the request was not served: the
    // handler threw (500 above), returned any 4xx/5xx, reported a retryable
    // error inside a 200 envelope, or degraded to an empty LLM result and
    // said so via markUnservedLlmResponse. A delivered answer, cached or
    // partial, stays charged. So does any request whose prompt a provider
    // accepted (markLlmProviderAccepted): the provider billed it, and
    // refunding a reply the handler then rejected let a caller replay such
    // replies past the daily cap. Settling it here also drops the pending
    // entry, so a body that later fails to stream does not refund it either.
    // Both markers are drained unconditionally so one set on a request that
    // carried no reservation cannot leak into a later decision.
    const unservedLlmResponse = drainUnservedLlmResponse(requestForHandler);
    const llmProviderAccepted = drainLlmProviderAccepted(requestForHandler);
    if (directLlmRollback && llmProviderAccepted) {
      directLlmRollback = null;
      pendingDirectLlmReservations.delete(originalRequest);
    } else if (directLlmRollback && (response.status >= 400 || retryableResponse || unservedLlmResponse)) {
      await releaseDirectLlmReservation();
    }
    attachRequiredBboxDiagnosticHeaders(mergedHeaders, pathname, requiredBboxDiagnostic);

    // Handler side-channel status override (setSuccessStatusOverride): applied
    // only when the handler actually produced a 200 on a POST — async-enqueue
    // endpoints (run-scenario) upgrade their success to 202 Accepted, while
    // thrown ApiError statuses always win. GET success flows are excluded:
    // the ETag/304 + CDN-cache path below assumes 200. Always drained so a
    // set-but-unapplied override can't leak state.
    const statusOverride = drainSuccessStatusOverride(requestForHandler);
    const finalStatus =
      statusOverride !== undefined && request.method === 'POST' && response.status === 200
        ? statusOverride
        : response.status;

    // For GET 200 responses: read body once for cache-header decisions + ETag
    let resolvedCacheTier: CacheTier | null = null;
    if (response.status === 200 && (request.method === 'GET' || request.method === 'HEAD') && response.body) {
      const bodyBytes = await response.arrayBuffer();

      const bodyStr = UTF8_DECODER.decode(bodyBytes);
      const noStoreReason = getRpcNoStoreReasonFromJson(bodyStr, { pathname });

      const envOverride = process.env[getCacheTierOverrideEnvKey(pathname)] as CacheTier | undefined;
      const mapTier = RPC_CACHE_TIER[pathname];
      // The route's own declared tier (an env override wins over the map for
      // normal tiers). A route declared no-store is a hard freshness/privacy
      // floor: the audience overwrite below must never upgrade it to a
      // browser-cacheable tier for a credentialed caller — and a map-declared
      // no-store (account-private company-monitoring reads, live feeds) is not
      // even an env override may downgrade (#6771).
      const declaredTier = (envOverride && envOverride in TIER_HEADERS ? envOverride : null) ?? mapTier;

      // A position request's reply depends on the caller kind, which the
      // browser cache does not key on (#11665), so it is never stored.
      if (mergedHeaders.get('X-No-Cache') || noStoreReason || vesselPositionsAsked || declaredTier === 'no-store' || mapTier === 'no-store') {
        mergedHeaders.set('Cache-Control', 'no-store');
        mergedHeaders.delete('CDN-Cache-Control');
        mergedHeaders.delete('Vercel-CDN-Cache-Control');
        mergedHeaders.set('X-Cache-Tier', 'no-store');
        resolvedCacheTier = 'no-store';
      } else {
        const isPremium = PREMIUM_RPC_PATHS.has(pathname) || getRequiredTier(pathname) !== null;
        const hasCredentialedNonPublicGet = !isPublicNoAuthRpc && hasCredentialBearingHeader(request);
        const tier = hasProFreshCacheAccess ? 'live-browser' as CacheTier
          : isPremium || hasCredentialedNonPublicGet ? 'slow-browser' as CacheTier
          : declaredTier ?? 'medium';
        resolvedCacheTier = tier;
        // A credentialed non-public response must never be stored by a shared
        // cache, even at a browser tier — mark it private so only the caller's
        // own browser retains it. Vary is Origin-only, so without this a shared
        // proxy could serve one principal's body to another (#6771). Covers the
        // standard credential headers and premium/internal-MCP callers (whose
        // HMAC auth headers are not in hasCredentialBearingHeader but still
        // carry per-principal bodies). (live-browser is already private;
        // no-store handled above; anonymous public routes keep their CDN tier.)
        const isPrivateResponse = hasCredentialedNonPublicGet || (isPremium && !isPublicNoAuthRpc);
        const cacheControl = isPrivateResponse && !TIER_HEADERS[tier].includes('private')
          ? `private, ${TIER_HEADERS[tier]}`
          : TIER_HEADERS[tier];
        mergedHeaders.set('Cache-Control', cacheControl);
        // Only allow Vercel CDN caching for trusted origins (worldmonitor.app, Vercel previews,
        // Tauri). No-origin server-side requests (external scrapers) must always reach the edge
        // function so the auth check in validateApiKey() can run. Without this guard, a cached
        // 200 from a trusted-origin browser request could be served to a no-origin scraper,
        // bypassing auth entirely.
        const reqOrigin = request.headers.get('origin') || '';
        const cdnCache = !hasProFreshCacheAccess && !isPremium && !hasCredentialedNonPublicGet && isAllowedOrigin(reqOrigin)
          ? TIER_CDN_CACHE[tier]
          : null;
        mergedHeaders.delete('CDN-Cache-Control');
        mergedHeaders.delete('Vercel-CDN-Cache-Control');
        if (cdnCache) mergedHeaders.set('CDN-Cache-Control', cdnCache);
        mergedHeaders.set('X-Cache-Tier', tier);

        // Keep per-origin ACAO (already set from corsHeaders above) and preserve Vary: Origin.
        // ACAO: * with no Vary would collapse all origins into one cache entry, bypassing
        // isDisallowedOrigin() for cache hits — Vercel CDN serves s-maxage responses without
        // re-invoking the function, so a disallowed origin could read a cached ACAO: * response.
      }
      mergedHeaders.delete('X-No-Cache');
      const hasResponseQuery = request.url.indexOf('?') !== -1;
      const responseSearchParams = hasResponseQuery
        ? (request.url === originalRequest.url ? originalUrl.searchParams : new URL(request.url).searchParams)
        : null;
      if (!responseSearchParams?.has('_debug')) {
        mergedHeaders.delete('X-Cache-Tier');
      }

      // Universal optional JMESPath projection (REST parity with the MCP
      // server's `jmespath` tool argument). Applied to the JSON body BEFORE the
      // ETag hash so the ETag reflects the projected payload; the ?jmespath=
      // expression is part of the request URL, so Vercel's CDN keys each
      // projection separately. GET-only: mutating POSTs are already fully typed
      // via their requestBody and their responses are not cached/ETagged here.
      // See server/_shared/response-projection.ts + /docs/mcp-jmespath.
      let responseView = new Uint8Array(bodyBytes);
      const jmespathExpr = responseSearchParams?.get('jmespath') ?? null;
      if (jmespathExpr && (mergedHeaders.get('Content-Type') ?? '').includes('application/json')) {
        let projection = projectJsonResponse(bodyStr, jmespathExpr);
        if (projection.ok) {
          // Attribution accompaniment — REST parity with the MCP dispatch rider
          // (shared/attribution-rider.ts). These paths were refused outright
          // before; refusal protected two supply-chain paths that carry no
          // licence field at all while `/api/safety/v1/get-toronto-safety`, which
          // does, was never on the list. The rider replaces the roster: the
          // sources are extracted from the UNPROJECTED body and merged AROUND
          // the projected document, so no expression can reach or remove them.
          //
          // Merged BEFORE the ETag hash below, so the ETag covers the rider.
          // Only the success path carries it: a failed projection is an HTTP 400
          // that serves no data, so there is nothing to accompany.
          const attributionExpr = REST_ATTRIBUTION_EXPRESSIONS[pathname];
          if (attributionExpr !== undefined) {
            let unprojected: unknown;
            try {
              unprojected = JSON.parse(bodyStr);
            } catch {
              unprojected = null;
            }
            const rider = buildAttributionRider(unprojected, attributionExpr);
            if (rider !== null) {
              const projectedBody = mergeAttributionRider(projection.body, rider);
              projection = enforceRestProjectionOutputLimit(projectedBody, unprojected);
            }
          }
        }
        if (!projection.ok) {
          // The handler completed its work. A caller-controlled projection
          // failure must not refund it and bypass the daily provider-spend cap.
          const errorBody = JSON.stringify(projection.envelope);
          emitRequest(400, 'malformed_request', null, errorBody.length);
          maybeAttachDevHealthHeader(mergedHeaders);
          return new Response(errorBody, {
            status: 400,
            headers: {
              ...corsHeaders,
              'Content-Type': 'application/json; charset=utf-8',
              'X-Content-Type-Options': 'nosniff',
              'Cache-Control': 'no-store',
            },
          });
        }
        responseView = UTF8_ENCODER.encode(projection.body);
        // The projected body has a different length than the handler's — drop any
        // stale Content-Length so the runtime recomputes it (a leftover value
        // would truncate the response).
        mergedHeaders.delete('Content-Length');
      }

      // FNV-1a inspired fast hash — good enough for cache validation
      let hash = 2166136261;
      const view = responseView;
      for (let i = 0; i < view.length; i++) {
        hash ^= view[i]!;
        hash = Math.imul(hash, 16777619);
      }
      const etag = `"${(hash >>> 0).toString(36)}-${view.length.toString(36)}"`;
      mergedHeaders.set('ETag', etag);

      const ifNoneMatch = request.headers.get('If-None-Match');
      if (ifNoneMatch === etag) {
        emitRequest(304, 'ok', resolvedCacheTier, 0);
        maybeAttachDevHealthHeader(mergedHeaders);
        return new Response(null, { status: 304, headers: mergedHeaders });
      }

      emitRequest(response.status, 'ok', resolvedCacheTier, view.length);
      maybeAttachDevHealthHeader(mergedHeaders);
      return new Response(responseView, {
        status: response.status,
        statusText: response.statusText,
        headers: mergedHeaders,
      });
    }

    if (response.status === 200 && (request.method === 'GET' || request.method === 'HEAD')) {
      if (mergedHeaders.get('X-No-Cache')) {
        mergedHeaders.set('Cache-Control', 'no-store');
      }
      mergedHeaders.delete('X-No-Cache');
    }

    // Idempotent POST (opt-in): buffer the body so it can be persisted for
    // replay, then echo the key. Only reached when the client sent a valid
    // Idempotency-Key on a first request; normal POSTs keep the streaming path
    // below untouched.
    if (idempotency?.kind === 'proceed') {
      const bodyBytes = response.body ? await response.arrayBuffer() : new ArrayBuffer(0);
      mergedHeaders.set(IDEMPOTENCY_HEADER, idempotency.key);
      mergedHeaders.set(IDEMPOTENT_REPLAYED_HEADER, 'false');
      // Awaited (not waitUntil'd) so a sub-second retry sees the completed
      // record rather than a lingering 'processing' lock → 409. store() is
      // best-effort/fail-open, so a Redis blip degrades to a re-executable
      // retry, never a failed response.
      // Generated response-envelope RPCs can report a retryable ServiceError
      // inside HTTP 200. Feed store() a retryable status only for its
      // persist-vs-release decision; the client still receives finalStatus.
      await idempotency.store(
        retryableResponse ? 503 : finalStatus,
        bodyBytes,
        response.headers.get('content-type'),
      );
      emitRequest(finalStatus, 'ok', resolvedCacheTier, bodyBytes.byteLength);
      maybeAttachDevHealthHeader(mergedHeaders);
      return new Response(bodyBytes, {
        status: finalStatus,
        statusText: response.statusText,
        headers: mergedHeaders,
      });
    }

    // Streaming/non-GET-200 responses: res_bytes is best-effort 0 (Content-Length
    // is often absent on chunked responses; teeing the stream would add latency).
    const finalContentLen = response.headers.get('content-length');
    const finalResBytes = finalContentLen ? Number(finalContentLen) || 0 : 0;
    emitRequest(finalStatus, 'ok', resolvedCacheTier, finalResBytes);
    maybeAttachDevHealthHeader(mergedHeaders);
    return new Response(response.body, {
      status: finalStatus,
      statusText: response.statusText,
      headers: mergedHeaders,
    });
  }

  // A `.md` twin of an API route. The sibling request never leaves this
  // isolate: an HTTP self-fetch reaches the gateway from the platform egress
  // address with no caller headers, so every per-IP limiter charged one bucket
  // shared by all twin readers and the caller was never charged at all.
  //
  // The sibling carries only the caller's network identity and Origin. Never a
  // credential: a twin is an anonymous rendering, and its body is cached by
  // the sibling's rules. The identity headers arrive from the platform exactly
  // as on the twin request itself, and the gateway re-derives trust from them
  // (edge proof, Origin allowlist) the same way it does for a direct call.
  async function serveMarkdownTwin(caller: Request, markdownPath: string, ctx?: GatewayCtx): Promise<Response> {
    let corsHeaders: Record<string, string>;
    try {
      corsHeaders = isDisallowedOrigin(caller) ? getOriginDeniedCorsHeaders(caller) : getCorsHeaders(caller);
    } catch {
      // Fail closed: no CORS headers means a browser blocks any cross-origin
      // read. The sibling dispatch reports the same failure as its own 500.
      corsHeaders = {};
    }
    const callerOrigin = new URL(caller.url).origin;
    const dispatchSibling = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      // Only a route this gateway serves; never a network fetch. A redirect
      // onto any other path ends as a plain 404.
      if (url.origin !== callerOrigin || router.allowedMethods(stripTrailingSlashes(url.pathname)).length === 0) {
        return new Response(null, { status: 404, headers: { 'Cache-Control': 'no-store' } });
      }
      const headers = new Headers(init?.headers);
      for (const name of MARKDOWN_TWIN_CALLER_HEADERS) {
        const value = caller.headers.get(name);
        if (value) headers.set(name, value);
      }
      return gatewayHandler(new Request(url, { method: init?.method ?? 'GET', headers, signal: init?.signal }), ctx);
    }) as typeof fetch;
    return buildMarkdownTwinResponse(caller, markdownPath, dispatchSibling, {
      corsHeaders,
      inheritSiblingCacheControl: true,
    });
  }

  const gatewayHandler = async function handler(originalRequest: Request, ctx?: GatewayCtx): Promise<Response> {
    let response: Response;
    try {
      response = await dispatch(originalRequest, ctx);
    } catch (err) {
      // dispatch() threw after charging a direct-LLM reservation and before
      // producing a response: nothing was served, so the slot goes back.
      const rollback = pendingDirectLlmReservations.get(originalRequest);
      if (rollback) {
        pendingDirectLlmReservations.delete(originalRequest);
        await rollback();
      }
      const releaseMeter = pendingDailyMeterReleases.get(originalRequest);
      if (releaseMeter) {
        pendingDailyMeterReleases.delete(originalRequest);
        await releaseMeter();
      }
      throw err;
    }
    pendingDirectLlmReservations.delete(originalRequest);
    pendingDailyMeterReleases.delete(originalRequest);
    return originalRequest.method === 'HEAD' ? toHeadResponse(response) : response;
  };
  return gatewayHandler;
}

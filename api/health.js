import { getCorsHeaders, isDisallowedOrigin } from './_cors.js';
import { jsonResponse } from './_json-response.js';
import { USER_API_KEY_GATEWAY_VALIDATION_ERROR, validateApiKey } from './_api-key.js';
import {
  hasPoolCoverageShortfall,
  parsePoolCounts,
  poolCoverageMargins,
  PREDICTION_MARKET_MIN_POOL_COUNTS,
} from './_pool-coverage.js';
import {
  EDUCATION_MIN_RANKABLE_RECORD_COUNT,
  SUPPLY_VULNERABILITY_MIN_RANKABLE_RECORD_COUNT,
  parseEducationPayloadRankableRecordCount,
  parseRankableRecordCount,
} from './_rankable-coverage.js';
import { assessCiiInputs, CII_INPUT_POLICY } from './_cii-input-health.js';
import { CII_COVERAGE_BASELINE } from './_cii-coverage-baseline.generated.js';
// Seed-envelope helper. PR 1 imports it here so PR 2 can wire envelope-aware
// reads at specific call sites without further plumbing. It's a no-op on
// legacy-shape seed-meta values (they have no `_seed` wrapper and pass through
// as `.data`), so importing it is behavior-preserving.
import { unwrapEnvelope } from './_seed-envelope.js';
// @ts-expect-error — JS module, no declaration file
import { redisPipeline, applyRedisKeyPrefix, getRedisCredentials, readExistsFlags } from './_upstash-json.js';
import { isAppOwnedRedisKey } from './_redis-key-ownership.js';
import { CII_RISK_SCORE_CACHE_KEYS } from './_cii-risk-cache-keys.js';
import { BOOTSTRAP_CACHE_KEYS } from './_bootstrap-tier-keys.js';
import { CANADA_ALERTS_CUTOVER_FALLBACK_KEYS } from './_canada-alerts-cutover.js';
import {
  projectChinaDecisionGroupDiagnostics,
} from './_china-decision-health.js';
import {
  buildContentFreshnessAssessment,
  CONTENT_FRESHNESS_ROLLOUT_UNTIL_MS,
  getActiveContentFreshnessActivationWindow,
  PORTWATCH_CONTENT_FRESHNESS_ACTIVATION_KEY,
  projectContentFreshnessForWire,
} from './_content-freshness.js';
import { assessContentAge } from './_content-age.js';
import { readHumanitarianRetention } from './_humanitarian-retention.js';
import { captureSilentError } from './_sentry-edge.js';

export const config = { runtime: 'edge' };

// These tags are written into the ranking and interval seed metadata. Public
// health must verify the metadata against this deployment's active scorer
// state; key presence and a recent fetchedAt alone cannot prove that a cron
// refreshed the cache after a formula or education rollback/activation.
const RESILIENCE_INTERVAL_METHODOLOGY = 'weight-perturbation-sensitivity-v3';
const RESILIENCE_INTERVAL_MIN_RECORD_COUNT = 180;

function isEnabledEnv(name, defaultValue) {
  return String(process.env[name] ?? defaultValue).toLowerCase() === 'true';
}

function isResiliencePillarCombineEnabled() {
  // Mirrors server/worldmonitor/resilience/v1/_shared.ts exactly: only an
  // explicit normalized `false` selects the rollback formula. Unset and all
  // other values keep the production-default pillar formula active.
  return process.env.RESILIENCE_PILLAR_COMBINE_ENABLED?.trim().toLowerCase() !== 'false';
}

function currentResilienceCacheFormula() {
  return isResiliencePillarCombineEnabled()
    && isEnabledEnv('RESILIENCE_SCHEMA_V2_ENABLED', 'true')
    ? 'pc'
    : 'd6';
}

function currentResilienceEducationState() {
  return isEnabledEnv('RESILIENCE_EDUCATION_ENABLED', 'true')
    ? 'education-on'
    : 'education-off';
}

function assessResilienceCacheState(meta) {
  const formula = meta?._formula === 'pc' || meta?._formula === 'd6'
    ? meta._formula
    : null;
  const educationState = meta?._educationState === 'education-on'
    || meta?._educationState === 'education-off'
    ? meta._educationState
    : null;
  const intervalMethodology = meta?._intervalMethodology === RESILIENCE_INTERVAL_METHODOLOGY
    ? meta._intervalMethodology
    : null;
  const requiredFormula = currentResilienceCacheFormula();
  const requiredEducationState = currentResilienceEducationState();
  return {
    ok: formula === requiredFormula
      && educationState === requiredEducationState
      && intervalMethodology === RESILIENCE_INTERVAL_METHODOLOGY,
    formula,
    requiredFormula,
    educationState,
    requiredEducationState,
    intervalMethodology,
    requiredIntervalMethodology: RESILIENCE_INTERVAL_METHODOLOGY,
  };
}

// Kept literal, mirroring api/seed-health.js: this Edge function imports only
// from api/_*.js, so it cannot reach shared/china-decision-signal-manifest.ts.
// Registry parity across the three literal copies is enforced by
// scripts/audit-china-decision-parity.mjs.
const CHINA_DECISION_SIGNAL_GROUP_IDS = Object.freeze([
  'macro',
  'policy-enforcement',
  'cross-strait-activity',
  'corporate-disclosures',
  'corridor-conditions',
  'activity-nowcast',
]);
const CHINA_DECISION_SIGNAL_STATES = new Set([
  'available',
  'partial',
  'stale',
  'unavailable',
]);
// The one unavailable cause that still counts as operational source coverage:
// the upstream answered and had nothing qualifying to report. Must stay in
// lockstep with CHINA_DECISION_SIGNAL_COVERED_UNAVAILABLE_CAUSE in
// scripts/seed-china-decision-signals.mjs, which computes the record count
// this projection explains.
const CHINA_DECISION_HEALTHY_QUIET_CAUSE = 'healthy_quiet_window';

// HTTP responses stay `no-store`, but the expensive Redis-wide verdict is
// shared briefly at the origin. At the measured browser poll rate this turns
// ~390 Redis commands per request into one GET, plus one sweep per minute.
// v2 invalidates pre-#6111 snapshots because they cannot carry the bounded
// content-freshness activation deadline used to decide whether a cache hit is
// still allowed to soften a missing producer block.
const HEALTH_VERDICT_SNAPSHOT_BASE_KEY = 'health:verdict:v2';
function healthVerdictRedisKey(baseKey, vercelEnv, commitSha) {
  if (!vercelEnv || vercelEnv === 'production') return baseKey;
  return `${vercelEnv}:${commitSha?.slice(0, 8) || 'dev'}:${baseKey}`;
}
// How long a STALE_CONTENT diagnosis stays visible without counting toward
// `warn`. Deliberately source-agnostic: it absorbs boundary jitter for a
// publisher that is merely late, and is short next to the per-source
// `maxContentAgeMin` budgets it defers — those budgets, not this constant, are
// what detect a genuine upstream freeze (issue #3845).
const STALE_CONTENT_GRACE_MS = 3 * 60 * 60 * 1_000;
const STALE_CONTENT_GRACE_STATE_KEY = healthVerdictRedisKey(
  'health:stale-content-grace:v1',
  process.env.VERCEL_ENV,
  process.env.VERCEL_GIT_COMMIT_SHA,
);
const HEALTH_VERDICT_SNAPSHOT_KEY = healthVerdictRedisKey(
  HEALTH_VERDICT_SNAPSHOT_BASE_KEY,
  process.env.VERCEL_ENV,
  process.env.VERCEL_GIT_COMMIT_SHA,
);
// The memoized verdict is stored TWICE, and the difference is the whole point.
// The full snapshot carries the entire `checks` map (~228 entries, ~20 KB). The
// compact snapshot carries what `?compact=1` actually returns — status, summary,
// checkedAt and the handful of problem entries — about 1 KB.
//
// `?compact=1` is the browser poll: every client hits it every 5 minutes (~115k
// times/day). Before this split each of those reads pulled the full 20 KB blob out
// of Redis to render ~1 KB of it, which is ~2.2 GB/day of egress for bytes the
// caller throws away (#5300). One sweep writes both keys, so they can never
// disagree.
const HEALTH_VERDICT_COMPACT_SNAPSHOT_BASE_KEY = 'health:verdict:compact:v2';
const HEALTH_VERDICT_COMPACT_SNAPSHOT_KEY = healthVerdictRedisKey(
  HEALTH_VERDICT_COMPACT_SNAPSHOT_BASE_KEY,
  process.env.VERCEL_ENV,
  process.env.VERCEL_GIT_COMMIT_SHA,
);
const HEALTH_VERDICT_SNAPSHOT_TTL_SECONDS = 60;
const CONTRACTS_FINDER_CANONICAL_KEY = 'economic:global-tenders:v1';
// Edge runtime mirror of scripts/china-coverage-manifest.mjs. Edge functions
// cannot import scripts/; tests enforce key and status-projection parity.
const CHINA_COVERAGE_SUMMARY_KEY = 'health:china-coverage:v1';
// China decision cards are useful for hours, not minutes. Keep health pending
// for three hours after proven full operational coverage while the current partial
// snapshot stays visible and the 15-minute producer records every attempt. The
// same ceiling is enforced by the seed-age budget and freshness monitor.
const CHINA_DECISION_SIGNALS_PENDING_MS = 3 * 60 * 60 * 1_000;
const CHINA_TRANSIENT_COVERAGE_REASONS = new Set([
  'CHINA_COVERAGE_PARTIAL',
  'TRANSPORT_ERROR',
]);
const HEALTH_VERDICT_SNAPSHOT_TTL_MS = HEALTH_VERDICT_SNAPSHOT_TTL_SECONDS * 1_000;
const HEALTH_VERDICT_REFRESH_LOCK_KEY = `${HEALTH_VERDICT_SNAPSHOT_KEY}:refresh-lock`;
// Bound abandoned ownership. Snapshot publication and release also verify
// the token, because a paused invocation can outlive any fixed lease.
const HEALTH_VERDICT_REFRESH_LOCK_TTL_SECONDS = 30;
const HEALTH_VERDICT_REFRESH_WAIT_ATTEMPTS = 45;
const HEALTH_VERDICT_REFRESH_WAIT_MS = 3_000;
// The last published verdict outlives the 60s snapshot so a request that loses
// the refresh election answers 200 with that verdict, marked `stale`, instead
// of a 503: UptimeRobot, scripts/capture-seed-recovery.mjs and
// scripts/capture-resilience-energy-v2-acceptance.mjs all read any non-2xx as
// down. Only a waiter with no prior verdict at all gets REFRESH_PENDING.
const HEALTH_VERDICT_LAST_KNOWN_KEY = `${HEALTH_VERDICT_SNAPSHOT_KEY}:last-known`;
const HEALTH_VERDICT_COMPACT_LAST_KNOWN_KEY = `${HEALTH_VERDICT_COMPACT_SNAPSHOT_KEY}:last-known`;
const HEALTH_VERDICT_LAST_KNOWN_TTL_SECONDS = 600;
const HEALTH_VERDICT_LAST_KNOWN_READ_TIMEOUT_MS = 2_000;
// Avoid starting a Redis HTTP request that cannot realistically complete
// inside the remaining contention budget. Contention serves the last-known
// verdict (or REFRESH_PENDING without one); only failed Redis operations
// report REDIS_DOWN.
const HEALTH_VERDICT_MIN_REDIS_TIMEOUT_MS = 100;
// One deadline per request, measured from handler entry. Vercel's edge runtime
// must send the first byte within 25 s; with every Redis command running to its
// own timeout the refresh owner's sequential path (snapshot read, lease, sweep,
// contracts/humanitarian proofs, grace claim, relay-gate cache/lease/probe/
// publish, snapshot write) used to take ~55 s. Each of those operations now
// times out at min(its own timeout, what is left of the work budget), and an
// owner that runs out serves the last published verdict as a stale 200. The
// work budget stops early enough for that last-known read to fit, and the whole
// request stays inside the 30 s refresh lease, so the owner answers before its
// lease can lapse. 3 s guard band under the edge limit.
const HEALTH_REQUEST_DEADLINE_MS = 22_000;
const HEALTH_REQUEST_WORK_BUDGET_MS = HEALTH_REQUEST_DEADLINE_MS - HEALTH_VERDICT_LAST_KNOWN_READ_TIMEOUT_MS;

class HealthBudgetExhaustedError extends Error {
  constructor() {
    super('health request deadline exhausted');
    this.name = 'HealthBudgetExhaustedError';
  }
}

function createHealthRequestBudget(startedAt, workBudgetMs = HEALTH_REQUEST_WORK_BUDGET_MS) {
  const workDeadline = startedAt + workBudgetMs;
  const responseDeadline = workDeadline + HEALTH_VERDICT_LAST_KNOWN_READ_TIMEOUT_MS;
  const remaining = () => workDeadline - Date.now();
  return {
    workDeadline,
    remaining,
    // Too little left to start another Redis request that could complete.
    exhausted: () => remaining() < HEALTH_VERDICT_MIN_REDIS_TIMEOUT_MS,
    // The timeout for one operation: its own ceiling or the remaining budget.
    clamp: (timeoutMs) => Math.max(1, Math.min(timeoutMs, remaining())),
    // The stale fallback read gets what is left before the response deadline.
    fallbackTimeout: () => Math.min(HEALTH_VERDICT_LAST_KNOWN_READ_TIMEOUT_MS, responseDeadline - Date.now()),
  };
}
// #6339 deploy-before-provisioning bridge. A production health sweep claims
// this versioned deadline with SET NX, so the 24h window starts when the reader
// actually reaches production rather than when its PR was authored. The key
// deliberately has no TTL: an unprovisioned producer cannot re-enter grace
// after the deadline by waiting for rollout state to expire.
const RUNTIME_ROLLOUT_PENDING_POLICIES = Object.freeze({
  fredRatesSeeder: Object.freeze({
    deadlineKey: 'health:rollout-deadline:economic:fred-rates:v1',
    durationMs: 24 * 60 * 60 * 1_000,
  }),
});
const FRED_RATES_ROLLOUT_DEADLINE_KEY = RUNTIME_ROLLOUT_PENDING_POLICIES.fredRatesSeeder.deadlineKey;
const FRED_RATES_ROLLOUT_DURATION_MS = RUNTIME_ROLLOUT_PENDING_POLICIES.fredRatesSeeder.durationMs;
const HEALTH_VERDICT_RELEASE_LOCK_SCRIPT = [
  "if redis.call('get', KEYS[1]) == ARGV[1] then",
  "  return redis.call('del', KEYS[1])",
  'end',
  'return 0',
].join('\n');

// Fence publication as well as release: a paused owner can resume after its
// lease expired and a successor already published a newer verdict.
// The same fenced write refreshes the last-known copies (KEYS[4], KEYS[5]),
// so a stale fallback is always a verdict some lease owner published.
const HEALTH_VERDICT_WRITE_SNAPSHOT_SCRIPT = [
  "if redis.call('get', KEYS[1]) ~= ARGV[1] then return nil end",
  "redis.call('set', KEYS[2], ARGV[2], 'EX', ARGV[4])",
  "redis.call('set', KEYS[3], ARGV[3], 'EX', ARGV[4])",
  "redis.call('set', KEYS[4], ARGV[2], 'EX', ARGV[5])",
  "redis.call('set', KEYS[5], ARGV[3], 'EX', ARGV[5])",
  "return 'OK'",
].join('\n');

const HEALTH_VERDICT_MUTATION_SCRIPT = [
  "if redis.call('get', KEYS[1]) ~= ARGV[1] then return nil end",
  "return redis.call(ARGV[2], KEYS[2], unpack(ARGV, 3))",
].join('\n');
const HEALTH_REFRESH_MUTATIONS = new Set(['SET', 'DEL', 'HSETNX', 'HDEL', 'PEXPIRE', 'LPUSH', 'LTRIM', 'EXPIRE']);

// All callers provide final keys: seeder-owned rollout state stays raw while
// route-owned grace/history keys carry this deployment's prefix exactly once.
function fenceHealthMutations(commands, token) {
  return commands.map(([op, key, ...args]) => HEALTH_REFRESH_MUTATIONS.has(op)
    ? ['EVAL', HEALTH_VERDICT_MUTATION_SCRIPT, '2', HEALTH_VERDICT_REFRESH_LOCK_KEY, key, token, op, ...args]
    : [op, key, ...args]);
}

// Middle East strike feed (conflict:iran-events:v1, produced by ais-relay from
// Telegram + GDELT). Default OFF everywhere; IRAN_EVENTS_ENABLED=true enables
// the producer and every reader. Mirrors the backend *_ENABLED env idiom
// (server/worldmonitor/resilience/v1/_shared.ts).
const IRAN_EVENTS_ENABLED = (process.env.IRAN_EVENTS_ENABLED ?? 'false').toLowerCase() === 'true';

const BOOTSTRAP_KEYS = {
  earthquakes:       'seismology:earthquakes:v1',
  outages:           'infra:outages:v1',
  sectors:           'market:sectors:v2',
  etfFlows:          'market:etf-flows:v1',
  climateAnomalies:  'climate:anomalies:v2',
  climateDisasters:  'climate:disasters:v1',
  climateAirQuality: 'climate:air-quality:v1',
  co2Monitoring:     'climate:co2-monitoring:v1',
  oceanIce:          'climate:ocean-ice:v1',
  wildfires:         'wildfire:fires:v1',
  wildfiresBootstrap: 'wildfire:fires-bootstrap:v1',
  marketQuotes:      'market:stocks-bootstrap:v1',
  commodityQuotes:   'market:commodities-bootstrap:v1',
  cyberThreats:      'cyber:threats-bootstrap:v2',
  techReadiness:     'economic:worldbank-techreadiness:v1',
  progressData:      'economic:worldbank-progress:v1',
  renewableEnergy:   'economic:worldbank-renewable:v1',
  positiveGeoEvents: 'positive_events:geo-bootstrap:v1',
  riskScores:        CII_RISK_SCORE_CACHE_KEYS.stale,
  naturalEvents:     'natural:events:v1',
  flightDelays:      'aviation:delays-bootstrap:v2',
  newsInsights:      'news:insights:v1',
  predictionMarkets: 'prediction:markets-bootstrap:v1',
  cryptoQuotes:      'market:crypto:v1',
  gulfQuotes:        'market:gulf-quotes:v1',
  stablecoinMarkets: 'market:stablecoins:v1',
  unrestEvents:      'unrest:events:v1',
  iranEvents:        'conflict:iran-events:v1',
  ucdpEvents:        'conflict:ucdp-events:v1',
  ucdpEventsBootstrap: 'conflict:ucdp-events-bootstrap:v1',
  weatherAlerts:     'weather:alerts:v1',
  canadaRoads:       'infra:ontario-511:v1',
  albertaRoads:      'infra:alberta-511:v1',
  manitobaRoads:     'infra:manitoba-511:v1',
  torontoRoads:      'infra:toronto-roads:v1',
  bcOpen511:         'infra:bc-open511:v1',
  canadaAlerts:      'alerts:canada:v1',
  spending:          'economic:spending:v1',
  techEvents:        'research:tech-events-bootstrap:v1',
  gdeltIntel:        'intelligence:gdelt-intel:v1',
  correlationCards:   'correlation:cards-bootstrap:v1',
  crossStraitActivity: 'military:cross-strait-activity:v1',
  crossStraitActivityBootstrap: 'military:cross-strait-activity-bootstrap:v1',
  forecasts:         'forecast:predictions:v2',
  forecastsBootstrap: 'forecast:predictions-bootstrap:v1',
  securityAdvisories: 'intelligence:advisories-bootstrap:v1',
  customsRevenue:    'trade:customs-revenue:v1',
  comtradeFlows:     'comtrade:flows:v1',
  blsSeries:         'bls:series:v1',
  sanctionsPressure: 'sanctions:pressure:v1',
  crossSourceSignals: 'intelligence:cross-source-signals:v1',
  sanctionsEntities: 'sanctions:entities:v1',
  radiationWatch:    'radiation:observations:v1',
  consumerPricesOverview:   'consumer-prices:overview:ae',
  consumerPricesCategories: 'consumer-prices:categories:ae:30d',
  consumerPricesMovers:     'consumer-prices:movers:ae:30d',
  consumerPricesSpread:     'consumer-prices:retailer-spread:ae:essentials-ae',
  consumerPricesFreshness:  'consumer-prices:freshness:ae',
  consumerPricesCoverage:   'consumer-prices:coverage:ae',
  groceryBasket:     'economic:grocery-basket:v1',
  bigmac:            'economic:bigmac:v1',
  fuelPrices:        'economic:fuel-prices:v1',
  faoFoodPriceIndex: 'economic:fao-ffpi:v1',
  nationalDebt:      'economic:national-debt:v1',
  defiTokens:        'market:defi-tokens:v1',
  aiTokens:          'market:ai-tokens:v1',
  otherTokens:       'market:other-tokens:v1',
  fredBatch:         'economic:fred:v1:FEDFUNDS:0',
  ecbEstr:           'economic:fred:v1:ESTR:0',
  ecbEuribor3m:      'economic:fred:v1:EURIBOR3M:0',
  ecbEuribor6m:      'economic:fred:v1:EURIBOR6M:0',
  ecbEuribor1y:      'economic:fred:v1:EURIBOR1Y:0',
  fearGreedIndex:    'market:fear-greed:v1',
  breadthHistory:    'market:breadth-history:v1',
  euYieldCurve:      'economic:yield-curve-eu:v1',
  earningsCalendar:  'market:earnings-calendar:v1',
  econCalendar:      'economic:econ-calendar:v1',
  chinaMacro:        BOOTSTRAP_CACHE_KEYS.chinaMacro,
  chinaReleaseCalendar: BOOTSTRAP_CACHE_KEYS.chinaReleaseCalendar,
  chinaCorporateDisclosures: 'market:china:corporate-disclosures:v1',
  chinaPolicyEvents: 'china:policy-events:v1',
  chinaDecisionSignals: BOOTSTRAP_CACHE_KEYS.chinaDecisionSignals,
  cotPositioning:    'market:cot:v1',
  hyperliquidFlow:   'market:hyperliquid:flow:v1',
  crudeInventories:  'economic:crude-inventories:v1',
  natGasStorage:     'economic:nat-gas-storage:v1',
  spr:               'economic:spr:v1',
  refineryInputs:    'economic:refinery-inputs:v1',
  ecbFxRates:        'economic:ecb-fx-rates:v1',
  eurostatCountryData: 'economic:eurostat-country-data:v1',
  eurostatHousePrices: 'economic:eurostat:house-prices:v1',
  eurostatGovDebtQ:    'economic:eurostat:gov-debt-q:v1',
  eurostatIndProd:     'economic:eurostat:industrial-production:v1',
  euGasStorage:      'economic:eu-gas-storage:v1',
  euFsi:             'economic:fsi-eu:v1',
  shippingStress:    'supply_chain:shipping_stress:v1',
  diseaseOutbreaks:  'health:disease-outbreaks:v1',
  healthAirQuality:  'health:air-quality:v1',
  socialVelocity:    'intelligence:social:reddit:v1',
  wsbTickers:        'intelligence:wsb-tickers:v1',
  vpdTrackerRealtime:   'health:vpd-tracker:realtime:v1',
  vpdTrackerHistorical: 'health:vpd-tracker:historical:v1',
  electricityPrices:    'energy:electricity:v1:index',
  gasStorageCountries: 'energy:gas-storage:v1:_countries',
  aaiiSentiment:       'market:aaii-sentiment:v1',
  cryptoSectors:       'market:crypto-sectors:v1',
  ddosAttacks:         'cf:radar:ddos:v1',
  economicStress:      'economic:stress-index:v1',
  trafficAnomalies:    'cf:radar:traffic-anomalies:v1',
};

// Temporary #6659 cutover fallback. Public bootstrap serves the Alberta
// sibling first, then the abandoned legacy key, only while the Canada
// aggregate is cleanly absent. Include both fallback keys in the same health
// sweep so the canadaAlerts probe grades the data clients actually receive.
const STANDALONE_KEYS = {
  // IODA country reachability (scripts/seed-ioda-connectivity.mjs), read by
  // ListInternetConnectivity for the Internet Disruptions panel (#12367).
  iodaConnectivity: 'infra:ioda-connectivity:v1',
  // Headline framing labels (scripts/seed-media-framing.mjs), read by ListMediaPerspective.
  mediaFraming: 'news:media-framing:v1:index',
  publicSafetyIncidents: 'incidents:public-safety:v1:store',
  ukmtoIncidents: 'maritime:ukmto-incidents:v1',
  // ICESat-2 strategic reservoir levels (scripts/seed-reservoir-levels.mjs). Served by
  // /api/climate/v1/list-reservoir-levels with no dashboard consumer yet.
  reservoirLevels: 'climate:reservoir-levels:v1',
  nationalDebtTreasury: 'economic:national-debt-treasury:v1',
  // Imaging-satellite orbit elements and their daily ring (scripts/seed-orbital-catalog.mjs).
  // No dashboard consumer yet; the orbital lookup reads it through its own RPC.
  orbitalCatalog: 'orbital:catalog:v1',
  // Watched-site satellite evidence index (scripts/seed-orbital-sites.mjs); per-site and
  // per-country records sit beside it. Read by the orbital RPCs, not the dashboard.
  orbitalSites: 'orbital:sites:v1',
  orbitalWaterExtent: 'orbital:water-extent:v1',
  // Public chokepoint status open dataset index (/data/v2/chokepoints/), published
  // daily by .github/workflows/open-data-chokepoints.yml. Read only by
  // api/open-data-chokepoints.js, never by the dashboard. v1 is frozen and has
  // no publisher, so it is not checked (#13158).
  openDataChokepoints: 'open-data:chokepoints:v2:index',
  sanctionsChanges: 'sanctions:changes:v1',
  // NVD CVE reference store for the CISA KEV subset (#6229). Seeded daily by
  // scripts/seed-cve-reference.mjs; no dashboard consumer yet, so it is
  // monitored here rather than bootstrap-tiered.
  cveReference: 'cyber:cve-reference:v1',
  predictionCountryMarkets: 'prediction:markets-country-index:v1',
  // US HTS chapter 99 duty index (catalog; coverage shards are versioned by
  // release under trade:us-hts:coverage:v1). Read only by get-us-import-duty.
  usHtsDuties: 'trade:us-hts:catalog:v1',
  // Per-country GDELT article index (#7748): read only by the search route's
  // country form and the weekly crawlable freeze, never by the dashboard, so
  // it is monitored here rather than bootstrap-tiered. Without this gate an
  // evicted or stale index stays invisible until the next weekly freeze.
  gdeltCountryArticles: 'gdelt:bulk:country-articles:v1',
  gdeltDyadTension: 'gdelt:bulk:dyad-tension:v1',
  // Non-news evidence per tension pair, read only by get-pizzint-status for
  // the tension popup, so monitored here.
  tensionEvidence: 'intelligence:tension-evidence:v1',
  // Per-country GDELT conflict counts and own-baseline medians, read only by the
  // CII conflict component (get-risk-scores), so monitored here.
  gdeltCountryEvents: 'gdelt:bulk:country-events:v1',
  // 30 days of per-country strike tallies the relay builds from the Middle East
  // strike feed; read only by the CII strike pressure (get-risk-scores), so
  // monitored here. Gated by IRAN_EVENTS_ENABLED like the feed itself.
  strikePressure:     'conflict:strike-pressure:v1',
  // The same tally under CII v15 Stage B3's rules (version 2: deduplicated,
  // current, landed strikes only), written beside v1 by the relay's shadow loop.
  // Nothing on main reads it; it accumulates days for the v15 calibration
  // captures. Gated by IRAN_EVENTS_ENABLED like the v1 tally.
  strikePressureV2:   'conflict:strike-pressure:v2',
  chinaCoverage:      CHINA_COVERAGE_SUMMARY_KEY,
  // Control-plane heartbeat only. Convex owns every durable scan lease,
  // checkpoint, receipt, and replay decision; this Redis value is disposable.
  companyMonitoringWorker: 'company-monitoring:worker-health:v1',
  // Per-tick status of the chokepoint webhook delivery worker (#9217). No
  // dashboard reads it; recordCount is the number of active subscribers.
  shippingWebhookWorker: 'shipping:webhook-worker:v1',
  // Seeded and health-monitored; no dashboard consumer yet (#6155 is the
  // data layer only), so it is standalone rather than bootstrap-tiered.
  chinaStockConnect:  'market:china:stock-connect:v1',
  // Seeded by seed-no2-activity (#9722): the global Sentinel-5P NO2 dataset
  // keyed by region, read by the China activity nowcast RPC for its
  // atmosphere family, so no bootstrap tier.
  no2Activity:        'economic:no2-activity:v1',
  hkoWarnings:        'weather:hko-warnings:v1',
  imdCycloneMarine:   'weather:imd-cyclone-marine:v1',
  // Seeded by seed-live-video-resolved (#8545); read by the live video players
  // through the on-demand bootstrap URL. Strict once activated (SEED_META).
  liveVideoResolved: BOOTSTRAP_CACHE_KEYS.liveVideoResolved,
  // Seeded by seed-cross-border-arrivals (#9023); read by the displacement
  // panel and map layer through the on-demand bootstrap URL.
  crossBorderArrivals: BOOTSTRAP_CACHE_KEYS.crossBorderArrivals,
  gridDisruptionClock: BOOTSTRAP_CACHE_KEYS.gridDisruptionClock,
  // Seeded by seed-cyber-incidents (#12333); read by the Cyber Incidents map
  // layer through the on-demand bootstrap URL.
  cyberIncidents: BOOTSTRAP_CACHE_KEYS.cyberIncidents,
  euPublicSafetyReports: 'news:report-retention:v1:last-run',
  canadaAlertsAbSource: 'alerts:canada:alberta-aea:v1',
  canadaAlertsBcSource: 'alerts:canada:bc-evacuation:v1',
  canadaAlertsSkSource: 'alerts:canada:saskalert:v1',
  ukraineAlerts:        'alerts:ukraine:v1',
  humanitarianSummary: 'conflict:humanitarian:v1',
  // #4920 completeness measurement (daily GH Actions publishers) — ops
  // keys: health-monitored but NOT bootstrap-hydrated into page loads.
  newsFeedHealth:    'news:feed-health:v1',
  newsRecallBenchmark: 'news:recall-benchmark:v1',
  serviceStatuses:       'infra:service-statuses:v1',
  macroSignals:          'economic:macro-signals:v1',
  energyPrices:          'economic:energy:v1:all',
  bisPolicy:             'economic:bis:policy:v1',
  bisExchange:           'economic:bis:eer:v1',
  fxYoy:                 'economic:fx:yoy:v1',
  sharedFxRates:          'shared:fx-rates:v1',
  // Operational batch written by seed-fred-rates. The UI and MCP surfaces
  // consume the individual FRED series keys, not this producer envelope.
  fredRatesSeeder:        'economic:fred:batch:v1',
  bisCredit:             'economic:bis:credit:v1',
  bisDsr:                'economic:bis:dsr:v1',
  // Bank of Russia official rates: health-monitored but deliberately NOT a
  // bootstrap key. Its dashboard consumer (the FX panel's RUB tab, #6231)
  // reads it on demand through the credential-less per-key bootstrap URL, so
  // registering it in a tier would add ~6KB to a payload every client
  // downloads and only the opt-in panel consumes.
  cbrRates:              'economic:cbr-rates:v1',
  bocValet:              'economic:boc-valet:v1',
  statcanWds:            'economic:statcan-wds:v1',
  // SGE physical premiums. The dashboard fetches them on demand via
  // GET /api/market/v1/get-physical-premiums, not bootstrap hydration.
  // classifyKey only treats ON_DEMAND_KEYS as pending when allowOnDemand is
  // true, and that flag is set only on the STANDALONE_KEYS walk. Keeping this
  // here (not in BOOTSTRAP_KEYS) is what makes the activation-marker cutover
  // pending before the first successful publish and strict after it.
  physicalPremiums:      'market:physical-premium:v1',
  physicalDivergence:    'market:physical-divergence:v1',
  bisPropertyResidential: 'economic:bis:property-residential:v1',
  bisPropertyCommercial:  'economic:bis:property-commercial:v1',
  imfMacro:             'economic:imf:macro:v2',
  imfGrowth:            'economic:imf:growth:v1',
  imfLabor:             'economic:imf:labor:v1',
  imfExternal:          'economic:imf:external:v1',
  // plan 2026-04-25-004 Phase 2: financialSystemExposure data keys.
  wbExternalDebt:       'economic:wb-external-debt:v1',
  bisLbs:               'economic:bis-lbs:v1',
  capitalFlows:         'economic:capital-flows:v1',
  fatfListing:          'economic:fatf-listing:v1',
  climateZoneNormals:    'climate:zone-normals:v1',
  shippingRates:         'supply_chain:shipping:v2',
  chokepoints:           'supply_chain:chokepoints:v4',
  minerals:              'supply_chain:minerals:v2',
  mineralProduction:     'supply-chain:mineral-production:v1',
  giving:                'giving:summary:v2',
  gpsjam:                'intelligence:gpsjam:v2',
  // Corporate intelligence (issue #5695): SEC ticker→CIK registry + 8-K
  // material-events stream. Health-monitored, not bootstrap-hydrated.
  secCikMap:             'intelligence:sec-cik-map:v1',
  sec8kStream:           'intelligence:sec-8k-stream:v1',
  theaterPosture:        'theater_posture:sebuf:stale:v1',
  theaterPostureLive:    'theater-posture:sebuf:v1',
  theaterPostureBackup:  'theater-posture:sebuf:backup:v1',
  riskScoresLive:        CII_RISK_SCORE_CACHE_KEYS.live,
  riskScoresHistory:     CII_RISK_SCORE_CACHE_KEYS.dailyHistoryIndex,
  ciiStructuralPrior:    'intelligence:cii-structural-prior:v1',
  ciiEconomicStress:     'intelligence:cii-economic-stress:v1',
  countryHistory:        'history:country:index',
  usniFleet:             'usni-fleet:sebuf:v1',
  usniFleetStale:        'usni-fleet:sebuf:stale:v1',
  faaDelays:             'aviation:delays:faa:v1',
  intlDelays:            'aviation:delays:intl:v3',
  notamClosures:         'aviation:notam:closures:v2',
  notamAirspace:         'aviation:notam:airspace:v1',
  notamNmsClosures:      'aviation:notam:nms:closures:v1',
  positiveEventsLive:    'positive-events:geo:v1',
  cableHealth:           'cable-health-v1',
  submarineCables:       'infrastructure:submarine-cables:v1',
  cyberThreatsRpc:       'cyber:threats:v2',
  militaryBases:         'military:bases:active',
  militaryFlights:       'military:flights:v1',
  aisGaps:               'maritime:ais-gaps:v1',
  militaryFlightsStale:  'military:flights:stale:v1',
  // STANDALONE (not BOOTSTRAP) by design — value is a single keyed payload
  // (asOf + per-country aggregate), no per-record gating needed; health just
  // verifies existence + freshness via the matching SEED_META entry. Same
  // shape as militaryFlights above.
  militaryCii:           'intelligence:military-cii:v1',
  // Derived by seed-fire-detections from the canonical wildfires key (#9509):
  // per-country intensity rows plus the FIRMS clock, read by the CII and
  // temporal-anomaly rebuilds instead of the 2-5 MB canonical payload. Same
  // single-payload shape as militaryCii; health checks existence + freshness.
  wildfiresSummary:      'wildfire:fires-summary:v1',
  // Derived by both UCDP writers (ais-relay.cjs, seed-ucdp-events.mjs) from
  // the window's `classificationDays` (#12132): per-country monthly events and UCDP best-estimate deaths so
  // WM Analyst can answer country totals without reading the ~1.5 MB key.
  ucdpCountryMonths:     'conflict:ucdp-country-months:v1',
  globalTendersSam:             'economic:global-tenders:v1:source:sam',
  globalTendersTed:             'economic:global-tenders:v1:source:ted',
  globalTendersContractsFinder: 'economic:global-tenders:v1:source:contracts-finder',
  globalTendersCanadaBuys:      'economic:global-tenders:v1:source:canada-buys',
  globalTendersGets:            'economic:global-tenders:v1:source:gets',
  globalTendersWorldBank:       'economic:global-tenders:v1:source:world-bank',
  globalTendersColombiaSecop:   'economic:global-tenders:v1:source:colombia-secop',
  globalTendersKenyaPpip:       'economic:global-tenders:v1:source:kenya-ppip',
  globalTendersSouthAfricaEtenders: 'economic:global-tenders:v1:source:south-africa-etenders',
  globalTendersChileMercadoPublico: 'economic:global-tenders:v1:source:chile-mercado-publico',
  globalTendersBrazilPncp:      'economic:global-tenders:v1:source:brazil-pncp',
  globalTendersUkraineProzorro: 'economic:global-tenders:v1:source:ukraine-prozorro',
  globalTendersBulgariaEop:     'economic:global-tenders:v1:source:bulgaria-eop',
  globalTendersLatviaIub:       'economic:global-tenders:v1:source:latvia-iub',
  globalTendersPolandBzp:       'economic:global-tenders:v1:source:poland-bzp',
  globalTendersPakistanPpra:    'economic:global-tenders:v1:source:pakistan-ppra',
  globalTendersPakistanEpads:   'economic:global-tenders:v1:source:pakistan-epads',
  globalTendersGeorgiaSpa:      'economic:global-tenders:v1:source:georgia-spa',
  globalTendersArmeniaArmeps:   'economic:global-tenders:v1:source:armenia-armeps',
  globalTendersAlbaniaApp:      'economic:global-tenders:v1:source:albania-app',
  globalTendersDominicanRepublicDgcp: 'economic:global-tenders:v1:source:dominican-republic-dgcp',
  globalTendersMalaysiaMyprocurement: 'economic:global-tenders:v1:source:malaysia-myprocurement',
  crossStraitActivityTaiwanMnd: 'military:cross-strait-activity:v1:source:taiwan-mnd',
  crossStraitActivityJapanMod:  'military:cross-strait-activity:v1:source:japan-mod',
  defensePatents:        'patents:defense:latest',
  temporalAnomalies:     'temporal:anomalies:v1',
  displacement:          `displacement:summary:v1:${new Date().getUTCFullYear()}`,
  displacementPrev:      `displacement:summary:v1:${new Date().getUTCFullYear() - 1}`,
  dtmDisplacement:       'displacement:dtm:v1',
  borderUk: 'displacement:border-uk:v1',
  borderCbp: 'displacement:border-cbp:v1',
  borderFrontex: 'displacement:border-frontex:v1',
  borderPanama: 'displacement:border-panama:v1',
  // Seeded by seed-idmc-idu-displacement (#9014); read by the displacement
  // panel and map layer through the on-demand bootstrap URL, and by MCP.
  idmcIduDisplacement: BOOTSTRAP_CACHE_KEYS.idmcIduDisplacement,
  acledIntel:            'conflict:acled:v1:all:0:0',
  satellites:            'intelligence:satellites:tle:v1',
  portwatch:             'supply_chain:portwatch:v1',
  portwatchDisruptions:  'portwatch:disruptions:active:v1',
  portwatchPortActivity: 'supply_chain:portwatch-ports:v1:_countries',
  corridorrisk:          'supply_chain:corridorrisk:v1',
  chokepointTransits:    'supply_chain:chokepoint_transits:v1',
  transitSummaries:      'supply_chain:transit-summaries:v1',
  // Meta-only aggregate: payloads are sharded by country, so use the seed-meta
  // key as the probe target rather than pretending one country key is global.
  comtradeBilateralHs4:  'seed-meta:comtrade:bilateral-hs4',
  // Extended headings (rubber, cocoa, fish, processed food, oleochemicals):
  // same per-country sharding, so the same meta-only probe.
  comtradeBilateralHs4Ext: 'seed-meta:comtrade:bilateral-hs4-ext',
  // Meta-only probes. The CPI and par-curve documents are sharded, and the
  // canonical curve is large enough to time out a health GET.
  usCpiMonthly:          'seed-meta:economic:us-cpi',
  usTreasuryParYield:    'seed-meta:economic:us-treasury-par-yield',
  usInterestRates:       'seed-meta:economic:us-interest-rates',
  // #8538. One probe per worldwide CPI source. The canonical keys are 115 KB –
  // 1 MB and the read path pipelines four of them, so health reads the
  // seed-meta keys instead of paying for the full payloads.
  // Food prices: STRLEN on the cache GetFoodPrices reads (O(1), never loads the
  // payload), so an evicted cache cannot read OK while its seed-meta survives.
  foodPricesPihps: 'economic:food-prices:pihps:v1',
  foodPricesPbs: 'economic:food-prices:pbs:v1',
  foodPricesDa: 'economic:food-prices:da:v1',
  foodPricesCbsl: 'economic:food-prices:cbsl:v1',
  foodPricesSniim: 'economic:food-prices:sniim:v1',
  foodPricesGiews: 'economic:food-prices:giews:v1',
  foodPricesOnagri: 'economic:food-prices:onagri:v1',
  foodPricesNabc: 'economic:food-prices:nabc:v1',
  foodPricesNsckg: 'economic:food-prices:nsckg:v1',
  foodPricesStatkz: 'economic:food-prices:statkz:v1',
  foodPricesStatuz: 'economic:food-prices:statuz:v1',
  foodPricesMaga: 'economic:food-prices:maga:v1',
  foodPricesOcpv: 'economic:food-prices:ocpv:v1',
  foodPricesSima: 'economic:food-prices:sima:v1',
  foodPricesMit: 'economic:food-prices:mit:v1',
  foodPricesUcda: 'economic:food-prices:ucda:v1',
  foodPricesAmman: 'economic:food-prices:amman:v1',
  foodPricesMadr: 'economic:food-prices:madr:v1',
  foodPricesNsomn: 'economic:food-prices:nsomn:v1',
  foodPricesFewssd: 'economic:food-prices:fewssd:v1',
  foodPricesFewsss: 'economic:food-prices:fewsss:v1',
  foodPricesFewsye: 'economic:food-prices:fewsye:v1',
  foodPricesFewsht: 'economic:food-prices:fewsht:v1',
  foodPricesTwmoa: 'economic:food-prices:twmoa:v1',
  foodPricesGeostat: 'economic:food-prices:geostat:v1',
  foodPricesPricecatcher: 'economic:food-prices:pricecatcher:v1',
  foodPricesMcba: 'economic:food-prices:mcba:v1',
  foodPricesCso: 'economic:food-prices:cso:v1',
  foodPricesStatec: 'economic:food-prices:statec:v1',
  foodPricesFoagfruit: 'economic:food-prices:foagfruit:v1',
  foodPricesFoagegg: 'economic:food-prices:foagegg:v1',
  foodPricesFoagmilk: 'economic:food-prices:foagmilk:v1',
  foodPricesCsblv: 'economic:food-prices:csblv:v1',
  foodPricesMakstat: 'economic:food-prices:makstat:v1',
  foodPricesOdepa: 'economic:food-prices:odepa:v1',
  foodPricesStatcan: 'economic:food-prices:statcan:v1',
  foodPricesIbge: 'economic:food-prices:ibge:v1',
  foodPricesInsee: 'economic:food-prices:insee:v1',
  foodPricesMic: 'economic:food-prices:mic:v1',

  worldCpiImf:           'seed-meta:economic:world-cpi-imf',
  worldCpiEurostat:      'seed-meta:economic:world-cpi-eurostat',
  worldCpiEstat:         'seed-meta:economic:world-cpi-estat',
  worldCpiAbs:           'seed-meta:economic:world-cpi-abs',
  // Meta-only probe: the DOSM SITC history (~0.5 MB) is served by GetMonthlySitcTrade.
  sitcTradeMy:           'seed-meta:trade:monthly-sitc-my',
  // Meta-only probes for the yield-curve bundle. Every market's history is
  // sharded per year; the canonical payloads are too large to probe directly.
  yieldCurveJp:          'seed-meta:economic:yield-curve-jp',
  yieldCurveCa:          'seed-meta:economic:yield-curve-ca',
  yieldCurveDe:          'seed-meta:economic:yield-curve-de',
  yieldCurveGb:          'seed-meta:economic:yield-curve-gb',
  yieldCurveAu:          'seed-meta:economic:yield-curve-au',
  yieldCurveCh:          'seed-meta:economic:yield-curve-ch',
  yieldCurveNo:          'seed-meta:economic:yield-curve-no',
  yieldCurveSe:          'seed-meta:economic:yield-curve-se',
  oecdLtRates:           'seed-meta:economic:oecd-lt-rates',
  // Authoritative shared cohort pointer read by all vulnerability RPCs. The
  // country and inverse manifests are compatibility projections; probing only
  // them can report OK while every public handler is unavailable.
  supplyVulnerability:   'supply-chain:vulnerability:cohort:v1',
  supplyChokepointDependencies: 'supply-chain:chokepoint-dependencies:v1',
  thermalEscalation:     'thermal:escalation:v1',
  thermalEscalationBootstrap: 'thermal:escalation-bootstrap:v1',
  // Meta-only aggregate: payloads are sharded one key per reporter, so probe
  // the seed-meta key rather than electing one reporter (or one lookback) to
  // stand for the fleet. Pre-#6316 this pointed at the US years=10 data key.
  tariffTrendsUs:           'seed-meta:trade:tariffs',
  // Meta-only aggregate: payloads are sharded one key per reporter, so probe
  // the seed-meta key rather than electing one reporter to stand for the fleet.
  tradeFlows:               'seed-meta:trade:flows',
  militaryForecastInputs:   'military:forecast-inputs:stale:v1',
  militarySurges:           'military:surges:stale:v1',
  gscpi:                    'economic:fred:v1:GSCPI:0',
  forecastFredWalcl:        'economic:fred:v1:WALCL:0',
  forecastFredT10y2y:       'economic:fred:v1:T10Y2Y:0',
  forecastFredUnrate:       'economic:fred:v1:UNRATE:0',
  forecastFredCpiaucsl:     'economic:fred:v1:CPIAUCSL:0',
  forecastFredDgs10:        'economic:fred:v1:DGS10:0',
  forecastFredVixcls:       'economic:fred:v1:VIXCLS:0',
  forecastFredGdp:          'economic:fred:v1:GDP:0',
  forecastFredM2sl:         'economic:fred:v1:M2SL:0',
  forecastFredDcoilwtico:   'economic:fred:v1:DCOILWTICO:0',
  marketImplications:       'intelligence:market-implications:v1',
  hormuzTracker:            'supply_chain:hormuz_tracker:v1',
  hormuzMonitor:            'supply_chain:hormuz_monitor:v1',
  simulationPackageLatest:  'forecast:simulation-package:latest',
  simulationOutcomeLatest:  'forecast:simulation-outcome:latest',
  newsThreatSummary:        'news:threat:summary:v1',
  climateNews:              'climate:news-intelligence:v1',
  pizzint:                  'intelligence:pizzint:seed:v1',
  // Retained PizzINT observations (docs/architecture/pizzint-history.md). No
  // browser or RPC consumer, so it is registered here per the standalone-health
  // rule. The watched key is the provider-agnostic heartbeat the archive's Lua
  // advances on every successful write: the daily buckets themselves rotate by
  // UTC date and split by provider, so watching one of those would read EMPTY at
  // every midnight and STALE whenever the BestTime fallback took over.
  pizzintHistory:           'seed-meta:intelligence:pizzint:history:v1',
  // National civil air traffic series (scripts/shared/air-traffic-history.cjs).
  // No dashboard consumer yet. Points live in one hash per UTC day, which health
  // cannot STRLEN, so the stable heartbeat each ok point advances is watched.
  airTrafficHistory:        'seed-meta:aviation:traffic-history',
  // The same series from Wingbits receivers, kept apart as a cross-check.
  airTrafficHistoryWingbits: 'seed-meta:aviation:traffic-history-wingbits',
  // The departure-collapse detector (scripts/shared/air-traffic-detector.cjs):
  // the relay advances this heartbeat after each run that saved its state.
  airTrafficDetector:       'seed-meta:aviation:traffic-detector',
  resilienceStaticIndex:    'resilience:static:index:v1',
  resilienceStaticFao:      'resilience:static:fao',
  // USDA PSD food stocks + FAOSTAT production fill (#6440). RPC/MCP only —
  // not bootstrap-hydrated; country deep-dive fetches on demand.
  foodStocks:               'resilience:food-stocks:v1',
  // UN WPP + UNESCO/World Bank + ILOSTAT capability data (#6437). The country
  // deep-dive fetches this seeded key on demand; it is not bootstrap-hydrated.
  demographicsCapability:   'demographics:capability:v1',
  // Atomic country evidence + derived five-factor results (#6441). The public
  // API and MCP service read this key only; no request-time source fan-out.
  scorecardFiveFactor:       'scorecard:five-factor:v1',
  resilienceRanking:        'resilience:ranking:v30',
  productCatalog:           'product-catalog:v3',
  energySpineCountries:     'energy:spine:v1:_countries',
  energyExposure:           'energy:exposure:v1:index',
  energyMixAll:             'energy:mix:v1:_all',
  regulatoryActions:        'regulatory:actions:v1',
  energyIntelligence:       'energy:intelligence:feed:v1',
  ieaOilStocks:             'energy:iea-oil-stocks:v1:index',
  oilStocksAnalysis:        'energy:oil-stocks-analysis:v1',
  eiaPetroleum:             'energy:eia-petroleum:v1',
  jodiGas:                  'energy:jodi-gas:v1:_countries',
  lngVulnerability:         'energy:lng-vulnerability:v1',
  jodiOil:                  'energy:jodi-oil:v1:_countries',
  oilTradeSeries:           'energy:oil-trade-series:v1',
  chokepointBaselines:      'energy:chokepoint-baselines:v1',
  portwatchChokepointsRef:  'portwatch:chokepoints:ref:v1',
  chokepointFlows:          'energy:chokepoint-flows:v1',
  emberElectricity:         'energy:ember:v1:_all',
  regionalEnergyPgcb:       'energy:regional:pgcb:v1',
  regionalEnergyPetrobangla: 'energy:regional:petrobangla:v1',
  regionalEnergyNiso:       'energy:regional:niso:v1',
  regionalEnergyEskom:      'energy:regional:eskom:v1',
  regionalEnergyCammesa:    'energy:regional:cammesa:v1',
  regionalEnergyGse:        'energy:regional:gse:v1',
  regionalEnergyOns:        'energy:regional:ons:v1',
  regionalEnergyAnp:        'energy:regional:anp:v1',
  regionalEnergyEvn:        'energy:regional:evn:v1',
  regionalEnergyKorem:      'energy:regional:korem:v1',
  regionalEnergyCoes:       'energy:regional:coes:v1',
  regionalEnergyIccc:       'energy:regional:iccc:v1',
  regionalEnergyFccc:       'energy:regional:fccc:v1',
  regionalEnergyMem:        'energy:regional:mem:v1',
  regionalEnergyQatarenergy: 'energy:regional:qatarenergy:v1',
  regionalEnergyErb:      'energy:regional:erb:v1',
  regionalEnergyNpa:      'energy:regional:npa:v1',
  regionalEnergySonabhy:  'energy:regional:sonabhy:v1',
  regionalEnergyZera:     'energy:regional:zera:v1',
  regionalEnergyDoe:      'energy:regional:doe:v1',
  regionalEnergyAnptl:    'energy:regional:anptl:v1',
  regionalEnergyCreg:     'energy:regional:creg:v1',
  regionalEnergyUrsea:    'energy:regional:ursea:v1',
  regionalEnergyFuelwatch: 'energy:regional:fuelwatch:v1',
  regionalEnergyOil111:   'energy:regional:oil111:v1',
  regionalEnergyEms:     'energy:regional:ems:v1',
  regionalEnergyNosbih:  'energy:regional:nosbih:v1',
  regionalEnergyMepso:   'energy:regional:mepso:v1',
  regionalEnergyOsinergmin: 'energy:regional:osinergmin:v1',
  regionalEnergyEppo: 'energy:regional:eppo:v1',
  regionalEnergyAnre: 'energy:regional:anre:v1',
  resilienceIntervals:      'resilience:intervals:v13:US',
  sprPolicies:              'energy:spr-policies:v1',
  pipelinesGas:             'energy:pipelines:gas:v1',
  pipelinesOil:             'energy:pipelines:oil:v1',
  storageFacilities:        'energy:storage-facilities:v1',
  fuelShortages:            'energy:fuel-shortages:v1',
  energyDisruptions:        'energy:disruptions:v1',
  energyCrisisPolicies:     'energy:crisis-policies:v1',
  regionalSnapshots:        'intelligence:regional-snapshots:summary:v1',
  regionalBriefs:           'intelligence:regional-briefs:summary:v1',
  recoveryFiscalSpace:      'resilience:recovery:fiscal-space:v1',
  recoveryReserveAdequacy:  'resilience:recovery:reserve-adequacy:v1',
  recoveryExternalDebt:     'resilience:recovery:external-debt:v1',
  recoveryImportHhi:        'resilience:recovery:import-hhi:v1',
  // recoveryFuelStocks: probe removed. The seeder
  // (seed-recovery-fuel-stocks.mjs) still runs in seed-bundle-resilience-
  // recovery so the data is preserved for a future replacement dimension,
  // but `scoreFuelStockDays` in _dimension-scorers.ts is hard-wired to
  // return coverage=0/imputationClass=null (retired in PR 3 §3.5) and
  // never calls getCachedJson on this key. Probing it surfaced a green
  // STATUS:OK that meant "the cron ran", not "the data is used"; that's
  // an actively-misleading signal so it's gone. Re-add this slot if and
  // when a future PR wires scoreFuelStockDays to read real data again.
  recoveryReexportShare:    'resilience:recovery:reexport-share:v1',
  recoverySovereignWealth:  'resilience:recovery:sovereign-wealth:v1',
  // PR 1 v2 energy-construct seeds. STRICT SEED_META (not ON_DEMAND):
  // plan 2026-04-24-001 removed these from ON_DEMAND_KEYS so /api/health
  // reports CRIT (not WARN) when they are absent. This is the intended
  // alarm on the Railway bundle-not-provisioned state. See the ON_DEMAND_KEYS
  // comment block below for the full rationale.
  lowCarbonGeneration:      'resilience:low-carbon-generation:v1',
  fossilElectricityShare:   'resilience:fossil-electricity-share:v1',
  powerLosses:              'resilience:power-losses:v1',
  // Same strict treatment as the v2 energy seeds above: the education seeder is
  // a seed-bundle-macro member, so an absent key means the bundle stopped
  // publishing, which is a real outage and must read CRIT rather than WARN.
  educationAttainment:      'resilience:education-attainment:v1',
  goldExtended:             'market:gold-extended:v1',
  goldEtfFlows:             'market:gold-etf-flows:v1',
  goldCbReserves:           'market:gold-cb-reserves:v1',
  // Relay-side loop heartbeats. ais-relay.cjs writes these on successful child
  // exit for the two execFile-spawned seeders (chokepoint-flows, climate-news).
  // A stale heartbeat means the relay loop itself is broken (child dying at
  // import, parent event-loop blocked, container in a restart loop, etc.)
  // and alarms earlier than the underlying seed-meta staleness window.
  chokepointFlowsRelayHeartbeat: 'relay:heartbeat:chokepoint-flows',
  climateNewsRelayHeartbeat:     'relay:heartbeat:climate-news',
  // News digest warm cycle (scripts/lib/news-digest-warm.cjs): written only
  // when at least half the (edition, language) digests served news (#9766).
  newsDigestWarmRelayHeartbeat: 'relay:heartbeat:news-digest-warm',
  // The relay's cross-wording matcher over the last hour (#11426).
  newsCrossWordingMatcher: 'news:cross-wording-health:v1',
  // Bundle tick heartbeat written by `_bundle-runner.mjs` on every container
  // start, including skip-all ticks. Detects Railway cron-scheduler freeze
  // (#6691) that member seed-meta budgets (17.5d+) cannot see.
  staticRefBundleTick:           'bundle:heartbeat:static-ref',
  staticRefHeavyBundleTick:      'bundle:heartbeat:static-ref-heavy',
  telegramFeed:                  'intelligence:telegram-feed:v1',
  xFeed:                         'intelligence:x-feed:v1',
  digestNotifications:           'digest:last-run',
  readoutDigest:                 'readout:digest:last-run',
  webcams:                       'webcam:cameras:active',
  forecastResolutions:           'forecast:resolutions:v1',
  forecastProbabilityTrail:      'forecast:probability-trail:v1',
  forecastArchive:               'forecast:archive:v1',
  forecastScorecard:             'forecast:scorecard:v1',
  forecastCalibrationMap:        'forecast:calibration-map:v1',
  marketAlertLedger:             'correlation:market-alerts:ledger:v1',
  marketAlertScorecard:          'correlation:market-alerts:scorecard:v1',
  intelligenceFindings:          'correlation:findings:v1',
  forecastBets:                  'forecast:bets:history:v1',
  forecastFunnel:                'forecast:funnel:health:v1',
  // The seeder advances this only after publishing the successful arXiv categories.
  researchArxivHnTrending:       'seed-meta:research:arxiv-hn-trending',
  techEventsSeeder:              'research:tech-events:v1',
  // #5736 — historical-intelligence ingest health, one record per collector.
  // These are NOT the collectors' canonical keys: scripts/_seed-history.mjs
  // appends to the Convex intel-history store fail-open, so a permanently
  // broken relay leg (missing RELAY_SHARED_SECRET, rejecting relay, dead
  // embedder) left every canonical key fresh and the store empty. The paired
  // seed-meta below carries the last HEALTHY append, so "history stopped
  // accumulating" ages into STALE_SEED while canonical publication stays OK.
  intelHistoryIngestConflictAcled:    'intel-history:ingest-health:conflict:acled-intel:v1',
  intelHistoryIngestMilitaryCrossStrait: 'intel-history:ingest-health:military:cross-strait-activity:v1',
  intelHistoryIngestEnergyIntelligence:  'intel-history:ingest-health:energy:intelligence:v1',
  // #11245 collectors (scripts/_intel-history-collectors.mjs).
  intelHistoryIngestConflictUcdp:         'intel-history:ingest-health:conflict:ucdp-events:v1',
  intelHistoryIngestUnrestEvents:         'intel-history:ingest-health:unrest:events:v1',
  intelHistoryIngestCyberThreats:         'intel-history:ingest-health:cyber:threats:v1',
  intelHistoryIngestMaritimePortwatch:    'intel-history:ingest-health:maritime:portwatch-disruptions:v1',
  intelHistoryIngestNaturalEarthquakes:   'intel-history:ingest-health:natural:earthquakes:v1',
  intelHistoryIngestNaturalEvents:        'intel-history:ingest-health:natural:events:v1',
  intelHistoryIngestAviationIntl:         'intel-history:ingest-health:aviation:intl:v1',
  // VIA Rail Tracker unofficial live JSON (#6615). No dashboard consumer.
  viarailLive:           'transit:viarail:live',
  // #7012 TPS Open Data — retrospective MCI + annual Calls Attended. Not live
  // CAD, not bootstrap. Seeded by seed-bundle-canada at a 6h member interval
  // since #7036: "on-demand" had no invoker, so the 24h canonical TTL emptied
  // both keys a day after each hand run while seed-meta still read `ok`.
  tpsMci: 'safety:toronto:tps-mci:v1',
  tpsCallsAttended: 'safety:toronto:tps-calls-attended:v1',
  // Seeded and health-monitored; no transit panel yet (#6623).
  ttcAlerts: 'transit:ttc:alerts:v1',
  // Official Toronto Fire Services live CAD (#6682). Own key; not folded into
  // canadaAlerts / canadaRoads / torontoRoads. No map panel yet.
  torontoTfs: 'safety:toronto-tfs:v1',
  investigationsIndex: 'investigations:index:v1',
  // Official TPS public-safety calls for service (#6682). Own key; not folded
  // into canadaAlerts / canadaRoads / torontoRoads. No map panel yet.
  torontoTps: 'safety:toronto-tps:v1',
};

const FIVE_FACTOR_SCORECARD_READ_MODEL_KEY = 'scorecard:five-factor:v1:read-model';

// Source keys written by scripts/seed-sanctions-pressure.mjs: OFAC, EU, UK, UN
// and SEMA feed pressure; the CSL and US restricted-party lists feed screening and changes.
const SANCTIONS_PRESSURE_SOURCES = ['SDN', 'CONSOLIDATED', 'eu-fsf', 'uk-fcdo', 'un-sc', 'sema-ca'];
const SANCTIONS_ALL_SOURCES = [
  ...SANCTIONS_PRESSURE_SOURCES,
  'CSL-EL', 'CSL-DPL', 'CSL-UVL', 'CSL-MEU', 'CSL-DTC', 'CSL-ACN',
  'US-1260H', 'US-889', 'US-FCC', 'US-UFLPA',
];
// The seeder serves a missed source's last-good rows through its retention
// window, so one miss is held for a run and a second consecutive miss warns.
// 420 min is the 6h cron plus run time: a held miss with no next run also warns.
const SANCTIONS_SOURCE_FAILURE = {
  warnAfterConsecutive: 2,
  maxPendingMin: 420,
  minRemainingRetentionMin: 0,
  successAtField: 'lastSourceSuccessAt',
};

const SEED_META = {
  investigationsIndex: {
    key: 'seed-meta:investigations:index',
    maxStaleMin: 90,
    activationKey: 'seed-activated:investigations:index',
    cutover: {
      mode: 'activation-marker',
      fromKey: null,
      issue: 11556,
      activationKey: 'seed-activated:investigations:index',
    },
  },
  gridDisruptionClock: {
    key: 'seed-meta:infra:grid-disruption-clock',
    maxStaleMin: 30,
    // The seeder lists regions whose inputs were missing, stale or unavailable
    // on two consecutive runs; a one-run upstream blip is not listed.
    projectFailedDatasets: true,
    activationKey: 'seed-activated:infra:grid-disruption-clock',
    cutover: {
      mode: 'activation-marker', fromKey: null,
      issue: 10698,
      activationKey: 'seed-activated:infra:grid-disruption-clock',
    },
  },
  publicSafetyIncidents: {
    key: 'seed-meta:incidents:public-safety', maxStaleMin: 90,
    activationKey: 'seed-activated:incidents:public-safety',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 12538, activationKey: 'seed-activated:incidents:public-safety' },
  },
  ukmtoIncidents: {
    key: 'seed-meta:maritime:ukmto-incidents', maxStaleMin: 75,
    activationKey: 'seed-activated:maritime:ukmto-incidents',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 9831, activationKey: 'seed-activated:maritime:ukmto-incidents' },
  },
  // scripts/seed-cyber-incidents.mjs runs every 30min in seed-bundle-derived-signals;
  // 90min = 3x the interval. The seeder publishes nothing when every LLM
  // extraction call fails, so a dead extraction reads STALE_SEED here.
  cyberIncidents: {
    key: 'seed-meta:cyber:incidents', maxStaleMin: 90,
    activationKey: 'seed-activated:cyber:incidents',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 12333, activationKey: 'seed-activated:cyber:incidents' },
  },
  euPublicSafetyReports: {
    key: 'seed-meta:news:eu-public-safety-reports', maxStaleMin: 90,
    activationKey: 'seed-activated:news:eu-public-safety-reports',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 12533, activationKey: 'seed-activated:news:eu-public-safety-reports' },
  },
  // scripts/seed-conflict-intel.mjs cron runs every 15min, while HAPI is gated
  // to one bulk refresh every 2h. Bounded above by
  // HAPI_TTL (360min / 6h) — the per-country data key's own Redis TTL — not
  // by cron headroom alone: this MUST fire before a per-country key can expire,
  // or users see empty data for up to 6h before health notices (#5554 review;
  // an earlier 720min value left exactly that blind spot). 300 (5h) is ~10x
  // the HAPI refresh interval (headroom for missed/lock-contended ticks) while staying
  // a full hour below the 6h data-expiry floor.
  humanitarianSummary: { key: 'seed-meta:conflict:humanitarian',  maxStaleMin: 300, minRecordCount: 41 },
  chinaCoverage:   { key: 'seed-meta:health:china-coverage',   maxStaleMin: 180 },
  // Always-on loop publishes every few seconds. Five minutes tolerates deploy
  // churn while still detecting a stopped worker well before leases age out.
  companyMonitoringWorker: { key: 'seed-meta:company-monitoring:worker', maxStaleMin: 5, workerControl: true },
  // Ticks every 5 minutes; 15 tolerates 2 missed ticks across a deploy.
  shippingWebhookWorker: {
    key: 'seed-meta:shipping:webhook-worker',
    maxStaleMin: 15,
    activationKey: 'seed-activated:shipping:webhook-worker',
    cutover: {
      mode: 'activation-marker',
      fromKey: null,
      issue: 9217,
      activationKey: 'seed-activated:shipping:webhook-worker',
    },
  },
  earthquakes: {
    key: 'seed-meta:seismology:earthquakes', maxStaleMin: 30,
    sourceFailure: {
      warnAfterConsecutive: 2, maxPendingMin: 10,
      successAtField: 'lastSourceSuccessAt',
      failureCodePattern: /^EARTHQUAKE_UPSTREAM_INCOMPLETE$/,
    },
  },
  wildfires:        {
    key: 'seed-meta:wildfire:fires',
    maxStaleMin: 360,
    // Read by tests/seed-ttl-contract.test.mjs. The 360-minute gate is sized to FIRMS
    // NRT, whose new-day data takes 3-6h, so it cannot catch a stopped seeder in time.
    // The 2h data TTL does: the panel blanks and health reports EMPTY (crit). Raising
    // the TTL above the gate would serve 3h-old fire data silently. A seeder that runs
    // but fails renews the TTL on each run; sourceFailure covers that case.
    expiryIsTheAlarm: 'a stopped fire seeder must page within 2h, sooner than the FIRMS-sized gate',
    sourceFailure: [
      { warnAfterConsecutive: 2, failureCodePattern: /^FIRMS_PARTIAL_COVERAGE$/ },
      {
        warnAfterConsecutive: 3, maxPendingMin: 180,
        successAtField: 'lastSourceSuccessAt',
        sources: ['cwfis', 'firms', 'bc'],
        failureCodePattern: /^CWFIS_SOURCE_FAILED$/,
      },
      // One Canadian subsource failing while the rest of the payload, or a
      // retained BC snapshot, keeps serving is transient until it repeats.
      { warnAfterConsecutive: 3, failureCodePattern: /^(BC_WILDFIRE_SOURCE_FAILED|CWFIS_PRESCRIBED_FAILED)$/ },
    ],
  }, // FIRMS NRT resets at midnight UTC; new-day data takes 3-6h to accumulate
  wildfiresBootstrap: { key: 'seed-meta:wildfire:fires-bootstrap', maxStaleMin: 360, expiryIsTheAlarm: 'same as wildfires; it is in MISSING_DATA_IS_FAILURE_KEYS, so its expiry reports EMPTY' }, // Compact CDN payload is a distinct publish target; monitor it so canonical fallback cannot hide transform/write failures.
  // Derived summary the CII and temporal-anomaly rebuilds read (#9509). Same
  // seeder run and 2h TTL as the canonical key; monitored on its own so the
  // readers' canonical fallback cannot hide a broken summary write. Softened
  // until seed-fire-detections writes the durable marker on its first publish.
  wildfiresSummary: {
    key: 'seed-meta:wildfire:fires-summary',
    maxStaleMin: 360,
    activationKey: 'seed-activated:wildfire:fires-summary',
    cutover: {
      mode: 'activation-marker',
      fromKey: null,
      issue: 9509,
      activationKey: 'seed-activated:wildfire:fires-summary',
    },
  },
  outages:          { key: 'seed-meta:infra:outages',           maxStaleMin: 30 },
  // seed-live-video-resolved cron `0 */6 * * *` (#8545); 1080 = 3× cadence per
  // project convention. The PR registers the probe before the Railway service
  // exists, so it softens to EMPTY_ON_DEMAND only until the seeder's first
  // publish writes the activation marker; from then on it is strict forever
  // (EMPTY / STALE_SEED). Not in EMPTY_DATA_OK_KEYS: a dead cron must alarm.
  liveVideoResolved: {
    key: 'seed-meta:live-video:resolved',
    maxStaleMin: 1080,
    activationKey: 'seed-activated:live-video:resolved',
    cutover: {
      mode: 'activation-marker',
      fromKey: null,
      issue: 8545,
      activationKey: 'seed-activated:live-video:resolved',
    },
  },
  climateAnomalies: { key: 'seed-meta:climate:anomalies',       maxStaleMin: 540 }, // bundled into seed-bundle-climate (cron `0 */3 * * *`, every 3h); 540 = 3× cron cadence per project convention. Prior 240 (1.33× cron) flipped to silent-EMPTY between minute 180 (TTL_DATA expiry) and 240 (alarm trigger) on every routine cron-jitter cycle — see scripts/seed-climate-anomalies.mjs CACHE_TTL comment.
  climateDisasters: { key: 'seed-meta:climate:disasters',       maxStaleMin: 720 }, // runs every 6h; 720min = 2x interval
  climateAirQuality:{ key: 'seed-meta:health:air-quality',      maxStaleMin: 180 }, // hourly cron; 180 = 3x interval — shares meta key with healthAirQuality (same seeder run)
  climateZoneNormals: { key: 'seed-meta:climate:zone-normals',  maxStaleMin: 89280 }, // monthly cron on the 1st; 62d = 2x 31-day cadence
  co2Monitoring:    { key: 'seed-meta:climate:co2-monitoring',  maxStaleMin: 4320 }, // daily cron at 06:00 UTC; 72h tolerates two missed runs
  oceanIce:         { key: 'seed-meta:climate:ocean-ice',       maxStaleMin: 2880 }, // daily cron at 08:00 UTC; 48h = 2× interval, tolerates one missed run
  climateNews:      { key: 'seed-meta:climate:news-intelligence', maxStaleMin: 90 }, // relay loop every 30min; 90 = 3× interval
  // Daily climate bundle member; 4320 = 3x the daily interval. Observation age (50-150 days
  // behind real time) is a property of ICESat-2 data latency and is never staleness here.
  // New probe: ROLLOUT_PENDING for up to a day after deploy, until the seeder writes its
  // durable activation marker after its first successful publication.
  // minRecordCount = watchlist size (scripts/data/strategic-reservoirs.json, pinned by
  // tests/reservoir-levels-health.test.mjs). recordCount drops a reservoir that lost its
  // level or whose CMR discovery failed DISCOVERY_ALERT_RUNS runs in a row.
  reservoirLevels:  { key: 'seed-meta:climate:reservoir-levels', maxStaleMin: 4320, minRecordCount: 50, firstPublicationMaxWaitMin: 1440, activationKey: 'seed-activated:climate:reservoir-levels',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 10490, activationKey: 'seed-activated:climate:reservoir-levels' } },
  // Climate bundle member every 3h; 540 = 3x the cadence. New probe: ROLLOUT_PENDING for up to a
  // day after deploy, until the seeder writes its activation marker after its first publication.
  // minRecordCount sits below the 297 profiled satellites the seeder kept from a 2026-11-14 CelesTrak active list.
  orbitalCatalog:   { key: 'seed-meta:orbital:catalog', maxStaleMin: 540, minRecordCount: 250, firstPublicationMaxWaitMin: 1440, activationKey: 'seed-activated:orbital:catalog',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 10615, activationKey: 'seed-activated:orbital:catalog' } },
  // Climate bundle member every 12 hours; 4320 = 3 days. One run evaluates the sites its budget
  // allows (171 of 705 on the 2026-11-16 launch run) and the count is the sites evaluated within the
  // 3-day rollup window, so it fills over about two days and then holds the whole registry.
  // minRecordCount sits below one run's count so a cold start's first run is not partial, and a
  // seeder that stops evaluating still drops under it as its records age out of the window.
  // The deadline key is separate from the one claimed on 2026-11-14 while dark, so launch starts a fresh window.
  orbitalSites:     { key: 'seed-meta:orbital:sites', maxStaleMin: 4320, minRecordCount: 150, firstPublicationMaxWaitMin: 1440, activationKey: 'seed-activated:orbital:sites',
    rolloutDeadlineKey: 'health:rollout-deadline:orbital:sites:v1:launch',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 10615, activationKey: 'seed-activated:orbital:sites' } },
  // Daily climate bundle member; 4320 = 3 missed days. Counts reservoirs with a radar reading in the
  // last 60 days; a few huge lakes no single scene covers never get one (#10714).
  orbitalWaterExtent: { key: 'seed-meta:orbital:water-extent', maxStaleMin: 4320, minRecordCount: 35, firstPublicationMaxWaitMin: 1440, activationKey: 'seed-activated:orbital:water-extent',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 10714, activationKey: 'seed-activated:orbital:water-extent' } },
  unrestEvents:     { key: 'seed-meta:unrest:events',           maxStaleMin: 120 }, // 45min cron; 120 = 2h grace (was 75 = 30min buffer, too tight)
  cyberThreats:     { key: 'seed-meta:cyber:threats',           maxStaleMin: 240 }, // 2h interval; 240min = 2x interval
  cveReference: {
    key: 'seed-meta:cyber:cve-reference', maxStaleMin: 2880, minRecordCount: 1000,
    activationKey: 'seed-activated:cyber:cve-reference',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 6229, activationKey: 'seed-activated:cyber:cve-reference' },
  }, // daily NVD KEV sync; 2880 = 2x interval; KEV has held above 1,300 CVEs since 2024
  cryptoQuotes:     { key: 'seed-meta:market:crypto',           maxStaleMin: 30 },
  etfFlows:         { key: 'seed-meta:market:etf-flows',        maxStaleMin: 60 },
  gulfQuotes:       { key: 'seed-meta:market:gulf-quotes',      maxStaleMin: 30 },
  stablecoinMarkets:{ key: 'seed-meta:market:stablecoins',      maxStaleMin: 60 },
  naturalEvents:    {
    key: 'seed-meta:natural:events',
    // Sole producer: the seed-natural-events Railway service, every 30 min.
    // 120 = 4x cadence: two missed runs plus start jitter stay fresh; the third alarms.
    maxStaleMin: 120,
    sourceFailure: [
      {
        warnAfterConsecutive: 2,
        // The next */30 run settles a single miss; 60 holds past it with jitter.
        maxPendingMin: 60,
        successAtField: 'lastSourceSuccessAt',
        failureCodePattern: /^NHC_(POINT_REQUEST_FAILED|POINT_RESPONSE_INVALID)$/,
      },
      // WORLDMONITOR-1AG: a GDACS type or EONET miss whose validated records are
      // retained (9h / 18h) is pending until 4 consecutive misses (~2h), 6h of
      // remaining retention, or the 150-min pending window (3 misses + 1 deploy-
      // killed run + jitter). Requires a per-source failure clock on every failed
      // source, so an unretained source, an NHC failure in the same run, or every
      // source failing at once alarms on the first miss.
      {
        warnAfterConsecutive: 4,
        maxPendingMin: 150,
        minRemainingRetentionMin: 360,
        successAtField: 'lastSourceSuccessAt',
        sources: ['gdacs:EQ', 'gdacs:TC', 'gdacs:FL', 'gdacs:VO', 'gdacs:DR', 'gdacs:WF', 'eonet'],
        failureCodePattern: /^(GDACS_TYPE_COVERAGE_INCOMPLETE|EONET_SOURCE_FAILED)$/,
      },
    ],
  },
  hkoWarnings:      { key: 'seed-meta:weather:hko-warnings',    maxStaleMin: 540 }, // successful HKO responses publish a snapshot even when no tropical-cyclone warning is active.
  // #6987: moved off seed-meta:aviation:faa, which carries the FAA-ONLY alert
  // count. This probe's data key is the combined page-load aggregate, so a quiet
  // FAA window published recordCount=0 while 115 alerts were still being served
  // and classifyKey read that zero as EMPTY_DATA. seed-aviation now publishes a
  // meta from the aggregate's own payload, so the probe counts the population it
  // actually serves — and an aggregate that is genuinely empty still alarms.
  flightDelays:     {
    key: 'seed-meta:aviation:delays-bootstrap',
    maxStaleMin: 90, // CACHE_TTL=7200s; matches notamClosures from same cron
    cutover: { mode: 'expiring-ack', fromKey: 'seed-meta:aviation:faa', issue: 6987, status: 'STALE_SEED' },
  },
  notamClosures:    { key: 'seed-meta:aviation:notam',          maxStaleMin: 240 }, // 2h interval; 240min = 2x interval
  // FAA NMS-API seeder (scripts/seed-notam-nms.mjs, */5 cron). Soft until the
  // first production publish writes the activation marker: the FAA issues
  // production credentials only after pre-prod validation.
  notamAirspace: {
    key: 'seed-meta:aviation:notam-airspace',
    maxStaleMin: 20, // 4× the */5 Railway cron
    activationKey: 'seed-activated:aviation:notam-nms:v1',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 9635, activationKey: 'seed-activated:aviation:notam-nms:v1' },
  },
  notamNmsClosures: {
    key: 'seed-meta:aviation:notam-nms-closures',
    maxStaleMin: 20, // same run as notamAirspace
    activationKey: 'seed-activated:aviation:notam-nms:v1',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 9635, activationKey: 'seed-activated:aviation:notam-nms:v1' },
  },
  predictionMarkets: {
    key: 'seed-meta:prediction:markets',
    maxStaleMin: 90,
    minRecordCount: 20,
    // #5875: one is the narrowest floor that detects a dead category signal
    // without treating ordinary pool-volume variation as an incident.
    minPoolCounts: PREDICTION_MARKET_MIN_POOL_COUNTS,
  },
  predictionCountryMarkets: {
    key: 'seed-meta:prediction:markets-country-index',
    maxStaleMin: 90,
    minRecordCount: 1,
    activationKey: 'seed-activated:prediction:markets-country-index',
    cutover: {
      mode: 'activation-marker',
      fromKey: null,
      issue: 7489,
      activationKey: 'seed-activated:prediction:markets-country-index',
    },
  },
  // 30-min cron; four missed runs before STALE. The Railway service lands
  // planned (#12367); health stays soft until the first publish sets the marker.
  iodaConnectivity: {
    key: 'seed-meta:infra:ioda-connectivity', maxStaleMin: 120,
    activationKey: 'seed-activated:infra:ioda-connectivity',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 12367, activationKey: 'seed-activated:infra:ioda-connectivity' },
  },
  // 30-min cron; four missed runs before STALE. The Railway service lands
  // planned (#11384); health stays soft until the first publish sets the marker.
  mediaFraming: {
    key: 'seed-meta:news:media-framing', maxStaleMin: 120,
    activationKey: 'seed-activated:news:media-framing',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 11384, activationKey: 'seed-activated:news:media-framing' },
  },
  newsInsights:     {
    key: 'seed-meta:news:insights',
    maxStaleMin: 30,
    // `fetchedAt` is deliberately held at the served LKG timestamp when a
    // synthesis is rejected. This separate bounded contract warns before the
    // generic 30-minute seed-age gate when repeated attempts keep failing.
    synthesisFailure: {
      warnAfterConsecutive: 2,
      warnAfterAgeMin: 20,
      warnWithoutSuccess: true,
      // Declared explicitly rather than relying on readSeedMeta's fallback:
      // an omitted pattern silently DROPS every code the producer writes, so
      // the contract is only safe if each key names its own vocabulary. A test
      // asserts every synthesisFailure entry declares one.
      //
      // #5947: the LEAD_* codes and COMPOSER_ERROR name WHICH editorial gate
      // rejected the synthesis — GATE stays as the producer's residual bucket.
      // This list is the second source of truth for that vocabulary, and an
      // unmatched code is dropped SILENTLY, so widening the seeder's codes
      // without widening this makes them invisible in health. A test asserts
      // every INSIGHTS_SYNTHESIS_FAILURE_CODES value matches this pattern.
      failureCodePattern:
        /^INSIGHTS_SYNTHESIS_(PARSE|GATE|MISSING_CLUSTER|PROVIDER|COMPOSER_ERROR|LEAD_(EMPTY|UNCITED|PROPER_NOUN|NUMERIC_FACT|STATUS_QUALIFIER|UNATTRIBUTED|GROUNDING))$/,
    },
  },
  // #4920: daily GH Actions cadence; 2880 = 2x — one fully missed day alarms
  newsFeedHealth:   { key: 'seed-meta:news:feed-health',        maxStaleMin: 2880 },
  newsRecallBenchmark: { key: 'seed-meta:news:recall-benchmark', maxStaleMin: 2880 },
  // Daily GH Actions publisher at 06:23 UTC; 2880 = 2x, so one fully missed day alarms.
  // v2 has its own markers so the empty v2 index reads as pending, not as a
  // dead publisher, until the first v2 publish (#13158).
  openDataChokepoints: {
    key: 'seed-meta:open-data:chokepoints:v2', maxStaleMin: 2880,
    activationKey: 'seed-activated:open-data:chokepoints:v2',
    cutover: { mode: 'activation-marker', fromKey: 'seed-meta:open-data:chokepoints', issue: 13158, activationKey: 'seed-activated:open-data:chokepoints:v2' },
  },
  marketQuotes:     { key: 'seed-meta:market:stocks',         maxStaleMin: 30 },
  // #6235: the country-index RPC is seeded for every serviceable country in the
  // enum. The seeding pass is deliberately best-effort (one country's provider
  // failure must not cost the others their refresh) and therefore never
  // throws — so without this entry a run where every country failed would leave
  // seed-meta:market:stocks fresh and health green while the country caches
  // expired and the RPC silently reverted to per-request Yahoo fetches.
  // #6240: countries whose Yahoo symbol is dead carry `unavailable` in
  // shared/openapi-filter-param-contracts.json and are not seeded (38 of 45 as
  // of 2026-09-13). 30 leaves headroom for 8 transient failures;
  // tests/country-stock-index-health.test.mjs keeps it below the seedable count.
  countryStockIndexes: { key: 'seed-meta:market:country-indexes', maxStaleMin: 30, minRecordCount: 30 },
  commodityQuotes:  { key: 'seed-meta:market:commodities',    maxStaleMin: 30 },
  physicalPremiums: {
    key: 'seed-meta:market:physical-premium',
    maxStaleMin: 4320,
    minRecordCount: 2,
    activationKey: 'seed-activated:market:physical-premium',
    cutover: {
      mode: 'activation-marker',
      fromKey: null,
      issue: 6436,
      activationKey: 'seed-activated:market:physical-premium',
    },
  },
  physicalDivergence: {
    key: 'seed-meta:market:physical-divergence',
    maxStaleMin: 4320,
    minRecordCount: 2,
    enforceInputFreshUntil: true,
    activationKey: 'seed-activated:market:physical-divergence',
    cutover: {
      mode: 'activation-marker',
      fromKey: null,
      issue: 6448,
      activationKey: 'seed-activated:market:physical-divergence',
    },
  },
  goldExtended:     { key: 'seed-meta:market:gold-extended',  maxStaleMin: 30 },
  goldEtfFlows:     { key: 'seed-meta:market:gold-etf-flows', maxStaleMin: 2880 }, // SPDR publishes daily; 2× = 48h tolerance
  goldCbReserves:   { key: 'seed-meta:market:gold-cb-reserves', maxStaleMin: 44640 }, // IMF IFS is monthly w/ ~2-3mo lag; 31d tolerance
  // RPC/warm-ping keys — seed-meta written by relay loops or handlers
  // serviceStatuses: moved to ON_DEMAND — RPC-populated, no dedicated seed, goes stale when no users visit
  cableHealth:      { key: 'seed-meta:cable-health',              maxStaleMin: 90 }, // ais-relay warm-ping runs every 30min; 90min = 3× interval catches missed pings without false positives
  submarineCables:  { key: 'seed-meta:infrastructure:submarine-cables', maxStaleMin: 25200 },
  macroSignals:     { key: 'seed-meta:economic:macro-signals',    maxStaleMin: 150 }, // seed-economy afterPublish-derived stress/macro key
  chinaMacro:       { key: 'seed-meta:economic:china-macro-transport', maxStaleMin: 4_320 }, // oldest required-source last success; preserved failures do not refresh it
  chinaReleaseCalendar: { key: 'seed-meta:economic:china-release-calendar', maxStaleMin: 4_320 },
  chinaCorporateDisclosures: { key: 'seed-meta:market:china-corporate-disclosures', maxStaleMin: 180 },
  chinaStockConnect: { key: 'seed-meta:market:china-stock-connect', maxStaleMin: 180 },
  // seed-no2-activity daily cron `20 6 * * *` (#9722); 4320 = 3x cadence.
  no2Activity: {
    key: 'seed-meta:economic:no2-activity',
    maxStaleMin: 4320,
    activationKey: 'seed-activated:economic:no2-activity',
    cutover: {
      mode: 'activation-marker',
      fromKey: null,
      issue: 9722,
      activationKey: 'seed-activated:economic:no2-activity',
    },
  },
  crossStraitActivity: { key: 'seed-meta:military:cross-strait-activity', maxStaleMin: 720 },
  crossStraitActivityBootstrap: { key: 'seed-meta:military:cross-strait-activity-bootstrap', maxStaleMin: 720 },
  crossStraitActivityTaiwanMnd: {
    key: 'seed-meta:military:cross-strait-activity:taiwan-mnd',
    maxStaleMin: 720,
    sourceFailure: {
      warnAfterConsecutive: 2,
      maxPendingMin: 210,
      failureCodePattern: /^MND_[A-Z0-9_]{1,60}$/,
    },
  },
  // One X read per 12-hour UTC slot, run by a 3-hour bundle: a healthy read can
  // be 15h old, so 18h tolerates bundle lag but not a missed slot.
  crossStraitActivityJapanMod: {
    key: 'seed-meta:military:cross-strait-activity:japan-mod',
    maxStaleMin: 1080,
    sourceFailure: {
      warnAfterConsecutive: 2,
      maxPendingMin: 210,
      failureCodePattern: /^JMOD_X_BUDGET_UNAVAILABLE$/,
    },
  },
  chinaPolicyEvents: { key: 'seed-meta:china:policy-events', maxStaleMin: 2_160 },
  // decisionGroups (#6060): the seeder's afterPublish diagnostics name which
  // groups are quiet, stale, or unavailable, so a shortfall is actionable
  // rather than a bare 4/6. minRecordCount stays the verdict — it counts
  // operationally covered groups, which now includes a healthy quiet
  // disclosure window (the exchanges answered; there was nothing to report)
  // but no other unavailable cause.
  chinaDecisionSignals: {
    key: 'seed-meta:intelligence:china-decision-signals',
    maxStaleMin: 180,
    minRecordCount: 6,
    decisionGroups: CHINA_DECISION_SIGNAL_GROUP_IDS,
  },
  energyPrices:     { key: 'seed-meta:economic:energy-prices',    maxStaleMin: 150 }, // seed-economy primary runSeed resource
  bisPolicy:        { key: 'seed-meta:economic:bis',              maxStaleMin: 10080 }, // runSeed('economic','bis',...) writes seed-meta:economic:bis
  // seed-bis-extended.mjs is a child-process section spawned by
  // scripts/seed-bundle-macro.mjs. The bundle's Railway cron fires more
  // often than the per-section `intervalMs: 12 * HOUR` gate (production
  // logs 2026-04-26T08:00:45 show "BIS-Extended Skipped, last seeded
  // 175min ago, interval: 720min" — gate actively load-bearing on every
  // bundle tick). So the EFFECTIVE write cadence is governed by the 12h
  // gate, not the bundle cron. Per-dataset seed-meta is only written when
  // THAT dataset published fresh entries — so a single-dataset BIS outage
  // (e.g. WS_DSR 500s) goes STALE in health without dragging down the
  // healthy ones.
  //
  // The previous 1440 (= 2× the 12h gate, but only 1× the actual rolled-up
  // cadence after typical cron drift) had ZERO grace. All three keys
  // flipped to STALE_SEED synchronously at minute 1442 on 2026-04-27
  // (gate-eligible run delayed by ~24h after one failed intermediate cron).
  // 2160min = 3× the 12h gate covers cron drift + one degraded-to-24h
  // cycle, fires within 36h on a real outage.
  bisDsr:                { key: 'seed-meta:economic:bis-dsr',                  maxStaleMin: 2160 },
  bisPropertyResidential:{ key: 'seed-meta:economic:bis-property-residential', maxStaleMin: 2160 },
  bisPropertyCommercial: { key: 'seed-meta:economic:bis-property-commercial',  maxStaleMin: 2160 },
  imfMacro:         { key: 'seed-meta:economic:imf-macro',        maxStaleMin: 100800 }, // monthly seed; 100800min = 70 days = 2× interval (absorbs one missed run)
  imfGrowth:        { key: 'seed-meta:economic:imf-growth',       maxStaleMin: 100800 }, // monthly seed; 70d threshold matches imfMacro (same WEO release cadence)
  imfLabor:         { key: 'seed-meta:economic:imf-labor',        maxStaleMin: 100800 }, // monthly seed; 70d threshold matches imfMacro
  imfExternal:      { key: 'seed-meta:economic:imf-external',     maxStaleMin: 100800 }, // monthly seed; 70d threshold matches imfMacro
  // plan 2026-04-25-004 Phase 2: financialSystemExposure component seeders.
  // Bundle: scripts/seed-bundle-macro.mjs (Codex R1 #5, Option A).
  wbExternalDebt:   { key: 'seed-meta:economic:wb-external-debt', maxStaleMin: 100800 }, // annual WB IDS publication; 70d threshold matches IMF cadence pattern
  // Weekly macro-bundle seed of quarterly IMF BOP/PIP + BIS LBS (#9394);
  // 10d = weekly interval + slack. Activation marker bridges deploy-before-first-tick.
  capitalFlows: {
    key: 'seed-meta:economic:capital-flows',
    maxStaleMin: 14400,
    activationKey: 'seed-activated:economic:capital-flows',
    cutover: {
      mode: 'activation-marker',
      fromKey: null,
      issue: 9394,
      activationKey: 'seed-activated:economic:capital-flows',
    },
  },
  bisLbs:           { key: 'seed-meta:economic:bis-lbs',          maxStaleMin: 14400 }, // BIS LBS quarterly publication; 10d threshold = ~1× publish lag tolerance after macro bundle daily refresh
  fatfListing:      { key: 'seed-meta:economic:fatf-listing',     maxStaleMin: 60480 }, // FATF plenary 3×/year; 42d threshold = >1 plenary cycle (catches missed-update if cron silently fails)
  shippingRates:    { key: 'seed-meta:supply_chain:shipping',     maxStaleMin: 1140 },
  chokepoints:      { key: 'seed-meta:supply_chain:chokepoints',  maxStaleMin: 60, minRecordCount: 13 }, // 13 canonical chokepoints; get-chokepoint-status writes covered-count → < 13 = upstream partial (portwatch/ArcGIS dropped some)
  // minerals + giving: on-demand cachedFetchJson only, no seed-meta writer — freshness checked via TTL
  // bisExchange + bisCredit: extras written by same BIS script via writeExtraKey, no dedicated seed-meta
  fxYoy:            { key: 'seed-meta:economic:fx-yoy',           maxStaleMin: 1500 }, // daily cron; 25h tolerance + 1h drift
  sharedFxRates:    { key: 'seed-meta:shared:fx-rates',           maxStaleMin: 3600 }, // daily seed; 60h tolerance covers a missed 25h cache refresh
  gpsjam:           { key: 'seed-meta:intelligence:gpsjam',       maxStaleMin: 1440 }, // Wingbits API (scripts/fetch-gpsjam.mjs); 1440min = 24h tolerance gives operator headroom to handle upstream outages and monthly quota exhaustion (HTTP 402 observed 2026-04-29) without dashboard noise. Seeder catch-block extends TTL on fail without refreshing fetchedAt, so STALE_SEED via age is the only alarm path.
  positiveGeoEvents:{ key: 'seed-meta:positive-events:geo',       maxStaleMin: 60 },
  riskScores:       { key: 'seed-meta:intelligence:risk-scores',  maxStaleMin: 30, minRecordCount: 2 }, // CII warm-ping every 8min; recordCount is realtime signal-density coverage for score-relevant conflict (ACLED or UCDP) and news families, not raw feed availability; quiet-but-fresh feeds may warn COVERAGE_PARTIAL. Per-input availability (seed-meta `inputs`) is graded by composeRiskScoresInputHealth.
  ciiEconomicStress: {
    key: 'seed-meta:intelligence:cii-economic-stress', maxStaleMin: 180,
    activationKey: 'seed-activated:intelligence:cii-economic-stress',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 10577, activationKey: 'seed-activated:intelligence:cii-economic-stress' },
    expectedCountries: CII_COVERAGE_BASELINE.families.economicStress,
  },
  ciiStructuralPrior: {
    key: 'seed-meta:intelligence:cii-structural-prior', maxStaleMin: 50400,
    activationKey: 'seed-activated:intelligence:cii-structural-prior',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 10577, activationKey: 'seed-activated:intelligence:cii-structural-prior' },
    year: 2025,
    requiredCountries: ['US', 'RU', 'CN', 'UA', 'IR', 'IL', 'TW', 'KP', 'SA', 'TR', 'PL', 'DE', 'FR', 'GB', 'IN', 'PK', 'SY', 'YE', 'MM', 'VE', 'CU', 'MX', 'BR', 'AE', 'KR', 'IQ', 'AF', 'LB', 'EG', 'JP', 'QA'],
  },
  riskScoresHistory: {
    key: 'seed-meta:intelligence:risk-scores-history', maxStaleMin: 30, minRecordCount: 31,
    activationKey: CII_RISK_SCORE_CACHE_KEYS.dailyHistoryActivation,
    cutover: { mode: 'activation-marker', fromKey: null, issue: 9354, activationKey: CII_RISK_SCORE_CACHE_KEYS.dailyHistoryActivation },
  },
  countryHistory: {
    key: 'seed-meta:history:country', maxStaleMin: 2160, minRecordCount: 196,
    activationKey: 'seed-activated:history:country',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 4276, activationKey: 'seed-activated:history:country' },
  },
  iranEvents:       { key: 'seed-meta:conflict:iran-events',      maxStaleMin: 45 }, // ais-relay Middle East strike loop (Telegram + GDELT) every 10min; 45 = 4 missed ticks. The relay withholds seed-meta when the Telegram poll is stale or the classifier fails, so either outage turns STALE_SEED rather than reading a frozen feed as fresh.
  ucdpEvents:       { key: 'seed-meta:conflict:ucdp-events',      maxStaleMin: 420 },
  ucdpEventsBootstrap: { key: 'seed-meta:conflict:ucdp-events-bootstrap', maxStaleMin: 420 }, // Same cron. Monitored separately because the bootstrap tier now hydrates from the compact projection, and a transform/write failure there must not hide behind a healthy canonical key (#5300).
  ucdpCountryMonths: {
    key: 'seed-meta:conflict:ucdp-country-months',
    maxStaleMin: 420,
    activationKey: 'seed-activated:conflict:ucdp-country-months',
    cutover: {
      mode: 'activation-marker',
      fromKey: null,
      issue: 12132,
      activationKey: 'seed-activated:conflict:ucdp-country-months',
    },
  },
  acledIntel:       { key: 'seed-meta:conflict:acled-intel',      maxStaleMin: 38 }, // conflict:acled:v1:all:0:0, now ACLED-or-GDELT fallback for the forecast EMA input (#5099).
  militaryFlights:  { key: 'seed-meta:military:flights',           maxStaleMin: 30 }, // cron ~10min (LIVE_TTL=600s); 30min = 3x interval,
  // These are late-stage outputs of the same ~10min seeder. Keep their
  // budgets tied to the cron rather than the payload TTL (24h), so a run that
  // writes flights and then dies still becomes visible as the downstream
  // snapshots age.
  militaryForecastInputs: { key: 'seed-meta:military-forecast-inputs', maxStaleMin: 30 },
  militarySurges:     { key: 'seed-meta:military-surges',      maxStaleMin: 30 },
  // #6845 item 3: staleness was invisible — the bases corpus was monitored
  // only through the presence of military:bases:active, which is a pointer, not
  // a clock: it stayed green while the corpus behind it aged indefinitely.
  //
  // Cadence: Military-Bases runs on seed-bundle-static-ref-heavy, NOT
  // seed-bundle-static-ref — #6806 split the three expensive members onto their
  // own daily cron because they could not share leftover's 570s tick. The
  // member's own intervalMs is unchanged at 30 * DAY, so 86_400min (60d) is
  // still two intervals.
  //
  // The heavy bundle rotates its lead slot (dayIndex % 3), so a member that has
  // become due waits at most ~3 days for a tick it can be admitted on. Worst
  // case is therefore ~33d, not 30d — comfortably inside the 60d budget, and
  // the reason this is not sized any tighter.
  //
  // This config uses the existing militaryBases standalone check. Its data key
  // is the active-version pointer, while this seed-meta supplies the freshness
  // clock and integrity floor for the version behind that pointer. The
  // ON_DEMAND entry keeps an absent pointer soft here; /api/seed-health uses
  // that same atomicSwitch pointer to distinguish a never-published deployment
  // from a published corpus whose seed-meta was later lost.
  //
  // Pre-seed rather than an acknowledgement: the key is already seeded, and
  // classifyKey against the live value returns OK (14,730min of an 86,400min
  // budget; 125,380 records over the 100,000 floor). An expiring
  // acknowledgement here would declare a status the probe does not produce.
  militaryBases: {
    key: 'seed-meta:military:bases',
    maxStaleMin: 86_400,
    minRecordCount: 100_000,
    cutover: {
      mode: 'preseed',
      fromKey: null,
      issue: 6845,
      verifiedAt: '2026-08-19T08:33:42.000Z',
      evidence: {
        platform: 'railway',
        service: 'seed-bundle-static-ref-heavy',
        probeKey: 'seed-meta:military:bases',
        compactHealthStatus: 'OK',
        reference: 'https://github.com/koala73/worldmonitor/issues/6845#issuecomment-5339597917',
      },
    },
  },
  militaryCii:      { key: 'seed-meta:intelligence:military-cii',  maxStaleMin: 45 }, // seed-military-cii cron ~10min; 45 = generous grace (relay-dependent; preserve-last-good runs still refresh meta)
  defensePatents:   { key: 'seed-meta:military:defense-patents',  maxStaleMin: 25200 },
  satellites:       { key: 'seed-meta:intelligence:satellites',    maxStaleMin: 240 }, // CelesTrak every 120min; 240min = absorbs one missed cycle
  temporalAnomalies:{ key: 'seed-meta:temporal:anomalies',          maxStaleMin: 45 }, // rebuild-stamped ONLY (TEMPORAL_ANOMALIES_REBUILD_AFTER_MS=20min in infrastructure/v1/_shared.ts) — only producer-route traffic can rebuild and refresh this request-driven stamp, so a traffic lull can age it past 45min; 45min leaves ~2.25x margin. Data TTL is 60min so health reaches STALE_SEED before EMPTY. Content freshness is a separate clock: the producer stamps newestItemAt/maxContentAgeMin from all five COUNT_SOURCE_KEYS payloads (news, FIRMS, military flights, theater-posture vessels, AIS gaps — TEMPORAL_ANOMALIES_MAX_CONTENT_AGE_MIN); a frozen-but-200 upstream keeps fetchedAt fresh and reads STALE_CONTENT.
  weatherAlerts: {
    key: 'seed-meta:weather:alerts', maxStaleMin: 45,
    sourceFailure: {
      warnAfterConsecutive: 2, maxPendingMin: 20,
      successAtField: 'lastSourceSuccessAt',
      failureCodePattern: /^WEATHER_ALERT_SOURCE_INCOMPLETE$/,
      sources: ['nws', 'eccc', 'swic'],
    },
  },
  // Public-bulletin seeder (#7005, #7730). This is an activation-marker cutover
  // rather than a 24h expiring acknowledgement.
  // Softening stays on-demand until the durable marker is written.
  imdCycloneMarine: {
    key: 'seed-meta:weather:imd-cyclone-marine',
    maxStaleMin: 45, // 3× the live */15 Railway cron
    sourceFailure: { warnAfterConsecutive: 2, failureCodePattern: /^IMD_PRODUCT_PARTIAL$/ },
    activationKey: 'seed-activated:weather:imd-cyclone-marine:v2',
    cutover: {
      mode: 'activation-marker',
      fromKey: null,
      issue: 7005,
      activationKey: 'seed-activated:weather:imd-cyclone-marine:v2',
    },
  },
  canadaRoads:      {
    key: 'seed-meta:infra:ontario-511',
    maxStaleMin: 45, // seed-provincial-511 cron */15; 45 = 3× interval
    cutover: {
      mode: 'expiring-ack',
      fromKey: null,
      issue: 6608,
      status: 'EMPTY',
    },
  },
  albertaRoads:     {
    key: 'seed-meta:infra:alberta-511',
    maxStaleMin: 45, // same seed-provincial-511 cron */15; 45 = 3× interval
    cutover: {
      mode: 'expiring-ack',
      fromKey: null,
      issue: 6612,
      status: 'EMPTY',
    },
  },
  manitobaRoads:    {
    key: 'seed-meta:infra:manitoba-511',
    maxStaleMin: 45, // same seed-provincial-511 cron */15; 45 = 3× interval
    cutover: {
      mode: 'expiring-ack',
      fromKey: null,
      issue: 6622,
      status: 'EMPTY',
    },
  },
  torontoRoads:     {
    key: 'seed-meta:infra:toronto-roads',
    maxStaleMin: 360, // seed-bundle-canada member interval 2h; 360 = 3× interval. At the old 45 (sized for a */15 cron) a healthy 2h publisher read STALE_SEED permanently, because normal data age reaches 120min.
    cutover: {
      mode: 'expiring-ack',
      fromKey: null,
      issue: 6609,
      status: 'EMPTY',
    },
  },
  bcOpen511:        {
    key: 'seed-meta:infra:bc-open511',
    maxStaleMin: 90, // seed-bundle-canada member interval 30min; 90 = 3× interval. At the old 45 a single missed tick tripped STALE_SEED.
    cutover: {
      mode: 'expiring-ack',
      fromKey: null,
      issue: 6611,
      status: 'EMPTY',
    },
  },
  canadaAlerts:     {
    key: 'seed-meta:alerts:canada-union',
    maxStaleMin: 45, // union rebuilds on the */15 Alberta tick; 45 = 3× interval
    cutover: {
      mode: 'expiring-ack',
      fromKey: 'seed-meta:alerts:alberta-aea',
      issue: 6659,
      status: 'EMPTY',
    },
  },
  canadaAlertsAbSource: {
    key: 'seed-meta:alerts:alberta-aea',
    maxStaleMin: 45, // seed-alberta-emergency-alert cron */15; 45 = 3× interval
    cutover: { mode: 'expiring-ack', fromKey: null, issue: 6659, status: 'EMPTY' },
  },
  // Event modification dates do not expire BC orders; fetchedAt ages active-list verification.
  canadaAlertsBcSource: {
    key: 'seed-meta:alerts:bc-emergency-info',
    maxStaleMin: 45,
    cutover: { mode: 'expiring-ack', fromKey: null, issue: 6659, status: 'EMPTY' },
  },
  canadaAlertsSkSource: {
    key: 'seed-meta:alerts:saskalert',
    maxStaleMin: 45,
    cutover: { mode: 'expiring-ack', fromKey: null, issue: 6659, status: 'STALE_SEED' },
  },
  ukraineAlerts: {
    key: 'seed-meta:alerts:ukraine',
    maxStaleMin: 10, // ais-relay polls Ubilling every 15s and heartbeats every 60s; >10min means dead or frozen feed
    activationKey: 'seed-activated:alerts:ukraine',
    cutover: {
      mode: 'activation-marker',
      fromKey: null,
      issue: 12363,
      activationKey: 'seed-activated:alerts:ukraine',
    },
  },
  // seed-meta is `seed-meta:${domain}:${resource}` from runSeed('transit', 'ttc-alerts'),
  // so the key takes a HYPHEN — it is NOT the canonical transit:ttc:alerts:v1 with
  // :v1 stripped. The colon form probed a key the seeder never writes, which reads
  // absent forever no matter how healthy the seeder is.
  ttcAlerts:        { key: 'seed-meta:transit:ttc-alerts',         maxStaleMin: 30, cutover: { mode: 'expiring-ack', fromKey: null, issue: 6623, status: 'EMPTY' } }, // 5min bundle member; 30 = 6× interval. Empty until first Railway tick is an expiring acknowledgement, not a crit.
  // #7012/#7036 TPS Open Data, now seed-bundle-canada members at a 6h interval;
  // 1080 = 3× interval, the same sizing rule torontoRoads documents. The old
  // 14d was sized for a manual writer and would have hidden a stopped bundle
  // for two weeks — the opposite of what a scheduled publisher needs. Content
  // age stays governed separately by the adapter's maxContentAgeMin, so this
  // bound is about the seeder running, not about upstream refreshing. GTA
  // Update is intentionally absent: its writer is disabled pending the rights gate.
  tpsMci:           {
    key: 'seed-meta:safety:tps-mci',
    maxStaleMin: 1080,
    sourceFailure: { warnAfterConsecutive: 2, failureCodePattern: /^TPS_SOURCE_FAILED$/ },
    cutover: { mode: 'expiring-ack', fromKey: null, issue: 7035, status: 'EMPTY' },
  },
  tpsCallsAttended: {
    key: 'seed-meta:safety:tps-calls-attended',
    maxStaleMin: 1080,
    sourceFailure: { warnAfterConsecutive: 2, failureCodePattern: /^TPS_SOURCE_FAILED$/ },
    cutover: { mode: 'expiring-ack', fromKey: null, issue: 7036, status: 'EMPTY' },
  },
  torontoTfs: {
    key: 'seed-meta:safety:toronto-tfs',
    maxStaleMin: 15, // TFS live CAD refreshes every ~5min; 15 = 3× interval
    activationKey: 'seed-activated:safety:toronto-tfs',
    cutover: {
      mode: 'activation-marker',
      fromKey: null,
      issue: 7037,
      activationKey: 'seed-activated:safety:toronto-tfs',
    },
  },
  torontoTps: {
    key: 'seed-meta:safety:toronto-tps',
    maxStaleMin: 90,
    activationKey: 'seed-activated:safety:toronto-tps',
    cutover: {
      mode: 'activation-marker',
      fromKey: null,
      issue: 7038,
      activationKey: 'seed-activated:safety:toronto-tps',
    },
  },
  spending:         { key: 'seed-meta:economic:spending',          maxStaleMin: 120 },
  // Daily relay-backup bundle member; 4320 = 3 missed runs (tests/global-tenders-daily-cadence.test.mts).
  globalTenders:    { key: 'seed-meta:economic:global-tenders',   maxStaleMin: 4320 },
  // Per-source tender health: the producer keeps a failed source's last-good
  // open tenders for 3 days (TENDER_SOURCE_RETENTION_MS in scripts/_global-tenders.mjs),
  // and seed-meta fetchedAt is the last SUCCESS, so a rate-limited, unpublished
  // or weekend-quiet portal is OK until that success is three days old, then
  // STALE_SEED. sourceFailureWithinBudgetOk keeps a failed attempt from
  // reporting SEED_ERROR inside that budget only while the source still serves
  // something true: retained rows ('stale') or a verified empty result. An
  // 'error' with nothing retained still warns.
  globalTendersSam:             { key: 'seed-meta:economic:global-tenders:sam',              maxStaleMin: 4320, sourceFailureWithinBudgetOk: true },
  globalTendersTed:             { key: 'seed-meta:economic:global-tenders:ted',              maxStaleMin: 4320, sourceFailureWithinBudgetOk: true },
  // Contracts Finder keeps its bespoke first-failure containment instead
  // (composeContractsFinderHealth), which recounts usable canonical rows.
  globalTendersContractsFinder: { key: 'seed-meta:economic:global-tenders:contracts-finder', maxStaleMin: 4320 },
  globalTendersCanadaBuys:      { key: 'seed-meta:economic:global-tenders:canada-buys',      maxStaleMin: 4320, sourceFailureWithinBudgetOk: true },
  globalTendersGets:            { key: 'seed-meta:economic:global-tenders:gets',             maxStaleMin: 4320, sourceFailureWithinBudgetOk: true },
  globalTendersWorldBank:       { key: 'seed-meta:economic:global-tenders:world-bank',       maxStaleMin: 4320, sourceFailureWithinBudgetOk: true },
  globalTendersColombiaSecop: {
    key: 'seed-meta:economic:global-tenders:colombia-secop', maxStaleMin: 4320, sourceFailureWithinBudgetOk: true,
    activationKey: 'seed-activated:economic:global-tenders:colombia-secop',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 9840, activationKey: 'seed-activated:economic:global-tenders:colombia-secop' },
  },
  globalTendersKenyaPpip: {
    key: 'seed-meta:economic:global-tenders:kenya-ppip', maxStaleMin: 4320, sourceFailureWithinBudgetOk: true,
    activationKey: 'seed-activated:economic:global-tenders:kenya-ppip',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 9840, activationKey: 'seed-activated:economic:global-tenders:kenya-ppip' },
  },
  globalTendersSouthAfricaEtenders: {
    key: 'seed-meta:economic:global-tenders:south-africa-etenders', maxStaleMin: 4320, sourceFailureWithinBudgetOk: true,
    activationKey: 'seed-activated:economic:global-tenders:south-africa-etenders',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 9840, activationKey: 'seed-activated:economic:global-tenders:south-africa-etenders' },
  },
  globalTendersChileMercadoPublico: {
    key: 'seed-meta:economic:global-tenders:chile-mercado-publico', maxStaleMin: 4320, sourceFailureWithinBudgetOk: true,
    activationKey: 'seed-activated:economic:global-tenders:chile-mercado-publico',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 9840, activationKey: 'seed-activated:economic:global-tenders:chile-mercado-publico' },
  },
  globalTendersBrazilPncp: {
    key: 'seed-meta:economic:global-tenders:brazil-pncp', maxStaleMin: 4320, sourceFailureWithinBudgetOk: true,
    activationKey: 'seed-activated:economic:global-tenders:brazil-pncp',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 9840, activationKey: 'seed-activated:economic:global-tenders:brazil-pncp' },
  },
  globalTendersUkraineProzorro: {
    key: 'seed-meta:economic:global-tenders:ukraine-prozorro', maxStaleMin: 4320, sourceFailureWithinBudgetOk: true,
    activationKey: 'seed-activated:economic:global-tenders:ukraine-prozorro',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 9840, activationKey: 'seed-activated:economic:global-tenders:ukraine-prozorro' },
  },
  globalTendersBulgariaEop: {
    key: 'seed-meta:economic:global-tenders:bulgaria-eop', maxStaleMin: 4320, sourceFailureWithinBudgetOk: true,
    activationKey: 'seed-activated:economic:global-tenders:bulgaria-eop',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 9840, activationKey: 'seed-activated:economic:global-tenders:bulgaria-eop' },
  },
  globalTendersLatviaIub: {
    key: 'seed-meta:economic:global-tenders:latvia-iub', maxStaleMin: 4320, sourceFailureWithinBudgetOk: true,
    activationKey: 'seed-activated:economic:global-tenders:latvia-iub',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 9840, activationKey: 'seed-activated:economic:global-tenders:latvia-iub' },
  },
  globalTendersPolandBzp: {
    key: 'seed-meta:economic:global-tenders:poland-bzp', maxStaleMin: 4320, sourceFailureWithinBudgetOk: true,
    activationKey: 'seed-activated:economic:global-tenders:poland-bzp',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 9840, activationKey: 'seed-activated:economic:global-tenders:poland-bzp' },
  },
  globalTendersPakistanPpra: {
    key: 'seed-meta:economic:global-tenders:pakistan-ppra', maxStaleMin: 4320, sourceFailureWithinBudgetOk: true,
    activationKey: 'seed-activated:economic:global-tenders:pakistan-ppra',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 9840, activationKey: 'seed-activated:economic:global-tenders:pakistan-ppra' },
  },
  globalTendersPakistanEpads: {
    key: 'seed-meta:economic:global-tenders:pakistan-epads', maxStaleMin: 4320, sourceFailureWithinBudgetOk: true,
    activationKey: 'seed-activated:economic:global-tenders:pakistan-epads',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 9894, activationKey: 'seed-activated:economic:global-tenders:pakistan-epads' },
  },
  globalTendersGeorgiaSpa: {
    key: 'seed-meta:economic:global-tenders:georgia-spa', maxStaleMin: 4320, sourceFailureWithinBudgetOk: true,
    activationKey: 'seed-activated:economic:global-tenders:georgia-spa',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 9894, activationKey: 'seed-activated:economic:global-tenders:georgia-spa' },
  },
  globalTendersArmeniaArmeps: {
    key: 'seed-meta:economic:global-tenders:armenia-armeps', maxStaleMin: 4320, sourceFailureWithinBudgetOk: true,
    activationKey: 'seed-activated:economic:global-tenders:armenia-armeps',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 9894, activationKey: 'seed-activated:economic:global-tenders:armenia-armeps' },
  },
  globalTendersAlbaniaApp: {
    key: 'seed-meta:economic:global-tenders:albania-app', maxStaleMin: 4320, sourceFailureWithinBudgetOk: true,
    activationKey: 'seed-activated:economic:global-tenders:albania-app',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 10052, activationKey: 'seed-activated:economic:global-tenders:albania-app' },
  },
  globalTendersDominicanRepublicDgcp: {
    key: 'seed-meta:economic:global-tenders:dominican-republic-dgcp', maxStaleMin: 4320, sourceFailureWithinBudgetOk: true,
    activationKey: 'seed-activated:economic:global-tenders:dominican-republic-dgcp',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 10052, activationKey: 'seed-activated:economic:global-tenders:dominican-republic-dgcp' },
  },
  globalTendersMalaysiaMyprocurement: {
    key: 'seed-meta:economic:global-tenders:malaysia-myprocurement', maxStaleMin: 4320, sourceFailureWithinBudgetOk: true,
    activationKey: 'seed-activated:economic:global-tenders:malaysia-myprocurement',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 10052, activationKey: 'seed-activated:economic:global-tenders:malaysia-myprocurement' },
  },
  techEvents:       { key: 'seed-meta:research:tech-events',       maxStaleMin: 480 },
  techEventsSeeder: {
    key: 'seed-meta:research:tech-events:seeder',
    maxStaleMin: 180,
    cutover: {
      mode: 'preseed',
      fromKey: null,
      issue: 8572,
      verifiedAt: '2026-09-24T08:57:09.430Z',
      evidence: {
        platform: 'railway',
        service: 'seed-research',
        probeKey: 'seed-meta:research:tech-events:seeder',
        compactHealthStatus: 'OK',
        reference: 'https://github.com/koala73/worldmonitor/blob/codex/8572-tech-events-feed-health/docs/snapshots/tech-events-seeder-preseed-2026-09-24.json',
      },
    },
  },
  researchArxivHnTrending: { key: 'seed-meta:research:arxiv-hn-trending', maxStaleMin: 150 },
  gdeltIntel:       {
    key: 'seed-meta:intelligence:gdelt-intel',
    maxStaleMin: 45, // 15min bulk materializer; 45min = 3× cadence and expires before the 24h canonical key.
    sourceFailure: { warnAfterConsecutive: 2, failureCodePattern: /^GDELT_BULK_(OUTPUTS_INCOMPLETE|CURSOR_WRITE_FAILED)$/ },
  },
  gdeltDyadTension: {
    key: 'seed-meta:gdelt:bulk:dyad-tension', maxStaleMin: 45,
    activationKey: 'seed-activated:gdelt:bulk:dyad-tension',
    cutover: {
      mode: 'activation-marker', fromKey: null, issue: 8676,
      activationKey: 'seed-activated:gdelt:bulk:dyad-tension',
    },
  },
  // 15-minute derived-signals section; 45 = 3 missed runs.
  tensionEvidence: {
    key: 'seed-meta:intelligence:tension-evidence', maxStaleMin: 45,
    activationKey: 'seed-activated:intelligence:tension-evidence',
    cutover: {
      mode: 'activation-marker', fromKey: null, issue: 8676,
      activationKey: 'seed-activated:intelligence:tension-evidence',
    },
  },
  // Same materializer tick; pending until its first country-events publish
  // writes the durable marker, strict after it. The 32-day data TTL outlives this gate.
  gdeltCountryEvents: {
    key: 'seed-meta:gdelt:bulk:country-events', maxStaleMin: 45,
    activationKey: 'seed-activated:gdelt:bulk:country-events',
    cutover: {
      mode: 'activation-marker', fromKey: null, issue: 7582,
      activationKey: 'seed-activated:gdelt:bulk:country-events',
    },
  },
  // ais-relay strike loop (10min) adds each healthy window to the 30-day tally;
  // seed-meta advances only on a healthy cycle, like iranEvents. Pending until
  // the first healthy tally publish writes the durable marker, strict after it.
  // The 35-day data TTL outlives this gate.
  strikePressure: {
    key: 'seed-meta:conflict:strike-pressure', maxStaleMin: 45,
    activationKey: 'seed-activated:conflict:strike-pressure',
    cutover: {
      mode: 'activation-marker', fromKey: null, issue: 7582,
      activationKey: 'seed-activated:conflict:strike-pressure',
    },
  },
  // The relay's v2 shadow loop (10min), same publish rules as strikePressure.
  // Pending until its first healthy tally publish writes the durable marker,
  // strict after it. Owner: CII v15 (#10577).
  strikePressureV2: {
    key: 'seed-meta:conflict:strike-pressure:v2', maxStaleMin: 45,
    activationKey: 'seed-activated:conflict:strike-pressure:v2',
    cutover: {
      mode: 'activation-marker', fromKey: null, issue: 10577,
      activationKey: 'seed-activated:conflict:strike-pressure:v2',
    },
  },
  // Same materializer tick as gdeltIntel; the 2-day data TTL outlives this
  // gate. Pending until the materializer's first successful index publish
  // writes the durable marker, strict after it (#7748).
  gdeltCountryArticles: {
    key: 'seed-meta:gdelt:bulk:country-articles',
    maxStaleMin: 45,
    activationKey: 'seed-activated:gdelt:bulk:country-articles',
    cutover: {
      mode: 'activation-marker',
      fromKey: null,
      issue: 7748,
      activationKey: 'seed-activated:gdelt:bulk:country-articles',
    },
  },
  telegramFeed:     { key: 'seed-meta:intelligence:telegram-feed:v1', maxStaleMin: 10 }, // 60s poll interval; 10min grace catches poll failures before they go stale in the panel
  xFeed:            { key: 'seed-meta:intelligence:x-feed:v1', maxStaleMin: 45 }, // Fixed 15min List slots; 45min = 3 missed slots. Freshness advances only after an accepted page is published.
  // The digest-notifications cron is scheduled every 30 min, but runs take
  // 20-30 min, so heartbeats land about hourly. 120 = 2x that, so one run a
  // deploy stops before its send-phase heartbeat does not alarm (#11970),
  // while a dead cron still alarms long before a daily digest is missed.
  digestNotifications: { key: 'seed-meta:digest:last-run',          maxStaleMin: 120 },
  readoutDigest: {
    key: 'seed-meta:readout:digest',
    maxStaleMin: 26 * 60, // Daily 02:00 UTC (06:00 GST) digest + 03:30 UTC watchdog; 26h catches a missed UTC day.
    activationKey: 'seed-activated:readout:digest',
    cutover: {
      mode: 'activation-marker',
      fromKey: null,
      issue: 11625,
      activationKey: 'seed-activated:readout:digest',
    },
  },
  // seed-forecasts runs hourly and every deploy that touches its watched
  // scripts kills a run in progress, so one killed run leaves ~2 h between good
  // writes. 150 min absorbs that one miss and still alarms after two.
  forecasts:        { key: 'seed-meta:forecast:predictions',       maxStaleMin: 150 },
  forecastProbabilityTrail: {
    key: 'seed-meta:forecast:probability-trail', maxStaleMin: 150,
    activationKey: 'seed-activated:forecast:probability-trail',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 9353, activationKey: 'seed-activated:forecast:probability-trail' },
  },
  forecastArchive: {
    key: 'seed-meta:forecast:archive', maxStaleMin: 2160,
    activationKey: 'seed-activated:forecast:archive',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 9353, activationKey: 'seed-activated:forecast:archive' },
  },
  forecastsBootstrap: { key: 'seed-meta:forecast:predictions-bootstrap', maxStaleMin: 150 }, // Same cron and budget as forecasts. Monitored separately: the fast tier now hydrates from the dashboard list, and a transform/write failure there must not hide behind a healthy canonical key (#5300).
  forecastResolutions: { key: 'seed-meta:forecast:resolutions',     maxStaleMin: 2160 }, // daily Bet-2 resolver; 36h catches a missed cron without flapping on normal daily jitter
  forecastScorecard:   { key: 'seed-meta:forecast:scorecard',       maxStaleMin: 2160 }, // scorecard extra key written by seed-forecast-resolutions
  // #7070 shadow calibration map, extra key of seed-forecast-resolutions.
  forecastCalibrationMap: {
    key: 'seed-meta:forecast:calibration-map',
    maxStaleMin: 2160,
    activationKey: 'seed-activated:forecast:calibration-map',
    cutover: {
      mode: 'activation-marker',
      fromKey: null,
      issue: 7070,
      activationKey: 'seed-activated:forecast:calibration-map',
    },
  },
  // #8867 market-alert ledger and its scorecard, written every 5-minute tick
  // by seed-market-alert-ledger (seed-bundle-derived-signals). Both bind the
  // one activation marker the seeder sets after its first publish.
  marketAlertLedger: {
    key: 'seed-meta:correlation:market-alerts',
    maxStaleMin: 30,
    activationKey: 'seed-activated:correlation:market-alerts',
    cutover: {
      mode: 'activation-marker',
      fromKey: null,
      issue: 8867,
      activationKey: 'seed-activated:correlation:market-alerts',
    },
  },
  // #11687 intelligence findings, written every 5-minute tick by
  // seed-intelligence-findings (seed-bundle-derived-signals); it sets the
  // activation marker after its first publish.
  intelligenceFindings: {
    key: 'seed-meta:correlation:findings',
    maxStaleMin: 30,
    activationKey: 'seed-activated:correlation:findings',
    cutover: {
      mode: 'activation-marker',
      fromKey: null,
      issue: 11687,
      activationKey: 'seed-activated:correlation:findings',
    },
  },
  marketAlertScorecard: {
    key: 'seed-meta:correlation:market-alerts-scorecard',
    maxStaleMin: 30,
    activationKey: 'seed-activated:correlation:market-alerts',
    cutover: {
      mode: 'activation-marker',
      fromKey: null,
      issue: 8867,
      activationKey: 'seed-activated:correlation:market-alerts',
    },
  },
  forecastBets:        { key: 'seed-meta:forecast:bets',            maxStaleMin: 2880 }, // #5233 shadow bet-engine seeder; daily cron (05:00 UTC), 48h = 2× interval
  forecastMarketsResolution: { key: 'seed-meta:prediction:markets-resolution', maxStaleMin: 2160 }, // #5525 market settlement feed; written every resolver run (even zero-due), so it shares the resolver's 36h window
  forecastFunnel:      { key: 'seed-meta:forecast:funnel:health:v1', maxStaleMin: 180 }, // funnel-diversity guardrail (#5233); written by seed-forecasts afterPublish each hourly run (3× cadence). A collapsed funnel (too few domains / mostly synthetic) is recorded as information and never sets status:'error' (#8990)
  sectors:          { key: 'seed-meta:market:sectors',             maxStaleMin: 30 },
  techReadiness:    { key: 'seed-meta:economic:worldbank-techreadiness:v1', maxStaleMin: 10080 },
  progressData:     { key: 'seed-meta:economic:worldbank-progress:v1',     maxStaleMin: 10080 },
  renewableEnergy:  { key: 'seed-meta:economic:worldbank-renewable:v1',    maxStaleMin: 10080 },
  intlDelays:       { key: 'seed-meta:aviation:intl',           maxStaleMin: 90 },
  // #6987: faaDelays used to have no entry here, on the grounds that it "shares
  // flightDelays's meta key". That sharing WAS the bug — it leaked FAA's
  // allowed-empty count into the aggregate probe, which is not allowed to be
  // empty. Now that flightDelays reads the aggregate's own meta, the FAA sidecar
  // gets an explicit entry rather than an implicit one (ported from #6988).
  //
  // faaDelays stays in EMPTY_DATA_OK_KEYS, so a quiet FAA window remains a VALID
  // state; this entry adds the staleness coverage it never had, which is the
  // half that was genuinely missing.
  faaDelays:        {
    key: 'seed-meta:aviation:faa',
    maxStaleMin: 90,
    // Pre-seed, not an acknowledgement: the key itself has existed for a long
    // time (it was registered under flightDelays), so classifyKey against the
    // live value already returns OK. recordCount=0 is VALID here because
    // faaDelays is in EMPTY_DATA_OK_KEYS.
    cutover: {
      mode: 'preseed',
      fromKey: null,
      issue: 6987,
      verifiedAt: '2026-08-20T10:36:00.000Z',
      evidence: {
        platform: 'railway',
        service: 'seed-aviation',
        probeKey: 'seed-meta:aviation:faa',
        compactHealthStatus: 'OK',
        reference: 'https://github.com/koala73/worldmonitor/issues/6987#issuecomment-5354967398',
      },
    },
  },
  theaterPosture:   { key: 'seed-meta:theater-posture',         maxStaleMin: 60 },
  correlationCards: { key: 'seed-meta:correlation:cards',       maxStaleMin: 30 }, // 5min cron (seed-bundle-derived-signals); 30min = 6× interval. Was 15 (3× = gold-standard floor) — overnight UptimeRobot flips when bundle jitter spaced two consecutive runs ~9-10min apart, producing 15-19min gaps that tripped STALE_SEED briefly. See WM 2026-05-10 health:failure-log.
  portwatch:           { key: 'seed-meta:supply_chain:portwatch',            maxStaleMin: 720 },
  portwatchDisruptions: { key: 'seed-meta:portwatch:disruptions',             maxStaleMin: 150 },
  // 12h cron; 36h = 3x interval; #3613 requires full 174-country coverage before OK.
  // requireContentFreshness (#6060): cardinality and transport freshness alone
  // let a 174/174 run report healthy while China's cached observation was 170h
  // old — past the 144h budget the China corridor adapter and activity-nowcast
  // enforce. The seeder publishes contentFreshness; a missing block is
  // COVERAGE_DEGRADED, a stale country is STALE_CONTENT.
  //
  // The value is the country set health REQUIRES the producer to cover, not a
  // bare `true`: it mirrors PORTWATCH_DECISION_CRITICAL_COUNTRIES in
  // scripts/seed-portwatch-port-activity.mjs and CHINA_CORRIDOR_KEYS in
  // get-china-corridor-control-towers.ts, and it exists so a producer-side
  // change cannot narrow the alarm scope without health noticing.
  portwatchPortActivity: { key: 'seed-meta:supply_chain:portwatch-ports',   maxStaleMin: 2160, minRecordCount: 174, requireContentFreshness: { countries: ['CN', 'HK'], budgetMinutes: 10 * 24 * 60 }, contentFreshnessActivation: 'portwatchContentFreshness' },
  corridorrisk:        { key: 'seed-meta:supply_chain:corridorrisk',         maxStaleMin: 120 },
  // Gate-to-gate counting (#9551) only measures straits AISStream's shore
  // receivers can see. A 2026-10-31 probe and 42h of gate journals found zero
  // positions at the narrows of Hormuz, Suez, Bab el-Mandeb, Malacca, Panama,
  // Taiwan, Bosporus, Korea, Kerch and Lombok; the old 5/13 came from 2° circles
  // counting nearby port traffic. Dover, Gibraltar and Cape are the measurable
  // set: the floor is three, and composeChokepointTransitsCoverage requires
  // those three by name. PortWatch supplies the rest.
  chokepointTransits:  { key: 'seed-meta:supply_chain:chokepoint_transits', maxStaleMin: 30, minRecordCount: 3 },
  transitSummaries:    { key: 'seed-meta:supply_chain:transit-summaries',    maxStaleMin: 30 }, // relay every 10min; 30min = 3x interval,
  usniFleet:           { key: 'seed-meta:military:usni-fleet',               maxStaleMin: 720 }, // relay loop every 6h; 720 = 2× interval (was 480 = 1.3×, too tight)
  aisGaps:             {
    key: 'seed-meta:maritime:ais-gaps',
    maxStaleMin: 30, // relay loop every 10min; feeds the temporal anomalies ais_gaps count source (COUNT_SOURCE_KEYS #7574). 30min = 3× interval, matching militaryFlights' budget style.
    cutover: {
      mode: 'expiring-ack',
      fromKey: null,
      issue: 7574,
      // Bounded deploy-order window: until the Railway relay's first publish,
      // the data key is absent and reads plain EMPTY. Acknowledged with an
      // expiry bounded to the first scheduled producer run.
      status: 'EMPTY',
    },
  },
  securityAdvisories: {
    key: 'seed-meta:intelligence:advisories',
    maxStaleMin: 120,
    sourceFailure: {
      warnAfterConsecutive: 2,
      // Hold one miss only while every failed register still has retained rows.
      maxPendingMin: 180,
      minRemainingRetentionMin: 0,
      successAtField: 'lastSourceSuccessAt',
      sources: ['AU', 'UK', 'US'],
      failureCodePattern: /^ADVISORY_REGISTER_MISSING_(AU|UK|AU_UK)$/,
    },
  },
  secCikMap:           { key: 'seed-meta:intelligence:sec-cik-map',          maxStaleMin: 2880, minRecordCount: 5000 }, // daily bundle section; 2880min = 48h = 2x interval. minRecordCount mirrors MIN_CIK_ENTRIES in scripts/seed-sec-cik-map.mjs.
  sec8kStream:         { key: 'seed-meta:intelligence:sec-8k-stream',        maxStaleMin: 120, minRecordCount: 50 }, // 30min bundle section; 120min = 4x interval. minRecordCount mirrors MIN_STREAM_EVENTS in scripts/seed-sec-8k-stream.mjs — a drained window means Atom-parse decay, not a quiet market.
  customsRevenue:      { key: 'seed-meta:trade:customs-revenue',              maxStaleMin: 1440 },
  // 6h cron, 48h data TTL (US_HTS_TTL) so the catalog outlives maxStaleMin 1440
  // and a missed day reports STALE_SEED instead of EMPTY. 134 measures in
  // HTS 2026 Rev 24. seed-supply-chain-trade sets the marker after its first
  // catalog publish.
  usHtsDuties: {
    key: 'seed-meta:trade:us-hts:catalog',
    maxStaleMin: 1440,
    minRecordCount: 100,
    activationKey: 'seed-activated:trade:us-hts',
    cutover: {
      mode: 'activation-marker',
      fromKey: null,
      issue: 9086,
      activationKey: 'seed-activated:trade:us-hts',
    },
  },
  comtradeFlows:       { key: 'seed-meta:trade:comtrade-flows',               maxStaleMin: 2880 }, // 24h cron; 2880min = 48h = 2x interval
  comtradeBilateralHs4: { key: 'seed-meta:comtrade:bilateral-hs4',             maxStaleMin: 50400, minRecordCount: 110 }, // 35d health budget for monthly seed; 40d payload/meta TTL leaves a 5d stale-but-queryable warning window. minRecordCount mirrors MIN_COUNTRY_COVERAGE in scripts/seed-comtrade-bilateral-hs4.mjs (110 of 197 clusters) so a shrunken run reads COVERAGE_PARTIAL, not OK — without it 3-of-197 and 197-of-197 were indistinguishable for the full 35d window.
  comtradeBilateralHs4Ext: {
    key: 'seed-meta:comtrade:bilateral-hs4-ext', maxStaleMin: 50400, minRecordCount: 110,
    // The Railway service lands planned (#10939); health stays soft until the
    // first run that writes a country sets this marker.
    activationKey: 'seed-activated:comtrade:bilateral-hs4-ext',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 10939, activationKey: 'seed-activated:comtrade:bilateral-hs4-ext' },
  }, // Same monthly budget and floor as comtradeBilateralHs4; mirrors MIN_COUNTRY_COVERAGE in scripts/seed-comtrade-bilateral-hs4-ext.mjs.
  supplyVulnerability: {
    key: 'seed-meta:supply-chain:vulnerability',
    maxStaleMin: 2880,
    minRecordCount: 110,
    minRankableRecordCount: SUPPLY_VULNERABILITY_MIN_RANKABLE_RECORD_COUNT,
    requiredRedistributionPolicyVersion: 1,
    // Mirrors buildVulnerabilityCoverageRequirements() in
    // scripts/shared/supply-vulnerability-coverage.mjs; the operations test pins
    // this object to that output. completeCountryCount is diagnostic only.
    requireVulnerabilityCoverage: {
      countrySpecificImportCountryCount: 110,
      globalProductionCommodityCount: 1,
      rankableCountryCount: 110,
      rankableRecordCount: SUPPLY_VULNERABILITY_MIN_RANKABLE_RECORD_COUNT,
      freshRankableRecordCount: 1,
      reviewedCommodityCount: 23,
      reviewedHs4Count: 22,
      reviewedHs2Count: 9,
    },
    activationKey: 'seed-activated:supply-chain:vulnerability',
    cutover: {
      mode: 'activation-marker',
      fromKey: null,
      issue: 6449,
      activationKey: 'seed-activated:supply-chain:vulnerability',
    },
  },
  supplyChokepointDependencies: {
    key: 'seed-meta:supply-chain:chokepoint-dependencies',
    maxStaleMin: 2880,
    minRecordCount: 7,
    requiredRedistributionPolicyVersion: 1,
    activationKey: 'seed-activated:supply-chain:vulnerability',
    cutover: {
      mode: 'activation-marker',
      fromKey: null,
      issue: 6449,
      activationKey: 'seed-activated:supply-chain:vulnerability',
    },
  },
  blsSeries:           { key: 'seed-meta:economic:bls-series',                maxStaleMin: 2880 }, // daily seed; 2880min = 48h = 2x interval
  sanctionsPressure: { // 6h cron; 12h = 2× interval, before the 18h data TTL
    key: 'seed-meta:sanctions:pressure', maxStaleMin: 720,
    sourceFailure: {
      ...SANCTIONS_SOURCE_FAILURE,
      sources: SANCTIONS_PRESSURE_SOURCES,
      failureCodePattern: /^(OFAC|EU|UK|UN|SEMA)_INGEST_FAILED$/,
    },
  },
  crossSourceSignals:  { key: 'seed-meta:intelligence:cross-source-signals',  maxStaleMin: 30 }, // 15min cron; 30min = 2x interval
  regionalSnapshots:   { key: 'seed-meta:intelligence:regional-snapshots',    maxStaleMin: 720 }, // 6h cron via seed-bundle-derived-signals; 720min = 12h = 2x interval
  regionalBriefs:      { key: 'seed-meta:intelligence:regional-briefs',      maxStaleMin: 20160 }, // weekly cron; 20160min = 14 days = 2x interval
  sanctionsEntities: { // same 6h producer; co-pinned with pressure so both alarm before the 18h TTL
    key: 'seed-meta:sanctions:entities', maxStaleMin: 720,
    sourceFailure: {
      ...SANCTIONS_SOURCE_FAILURE,
      sources: SANCTIONS_ALL_SOURCES,
      failureCodePattern: /^(OFAC|EU|UK|UN|SEMA|CSL|URP)_INGEST_FAILED$/,
    },
  },
  sanctionsChanges: {
    key: 'seed-meta:sanctions:changes', maxStaleMin: 720,
    // No maxPendingMin: a quiet change log has zero records, and a timed hold
    // requires a positive count. maxStaleMin still bounds a stalled producer.
    sourceFailure: {
      warnAfterConsecutive: 2,
      sources: SANCTIONS_ALL_SOURCES,
      failureCodePattern: /^SANCTIONS_CHANGES_SOURCE_FAILED$/,
    },
    activationKey: 'seed-activated:sanctions:changes',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 9352, activationKey: 'seed-activated:sanctions:changes' },
  },
  radiationWatch:      { key: 'seed-meta:radiation:observations',             maxStaleMin: 45 }, // 3x the 15-min cron: one late tick must not page
  groceryBasket:       { key: 'seed-meta:economic:grocery-basket',            maxStaleMin: 10080 }, // weekly seed; 10080 = 7 days
  bigmac:              { key: 'seed-meta:economic:bigmac',                    maxStaleMin: 10080 }, // weekly seed; 10080 = 7 days
  fuelPrices:          { key: 'seed-meta:economic:fuel-prices',               maxStaleMin: 11520 }, // weekly cron (Tue 06:00 UTC); 8d = one run plus a day of grace, still under the 10d CACHE_TTL. Exactly 7d expired as each run started (WORLDMONITOR-1DG)
  faoFoodPriceIndex:   { key: 'seed-meta:economic:fao-ffpi',                  maxStaleMin: 86400 }, // monthly seed; 86400 = 60 days (2x interval)
  thermalEscalation:   { key: 'seed-meta:thermal:escalation',                 maxStaleMin: 360 }, // cron every 2h; 360 = 3x interval (was 240 = 2x)
  thermalEscalationBootstrap: { key: 'seed-meta:thermal:escalation-bootstrap', maxStaleMin: 360 }, // Same cron as above. Monitored separately because the bootstrap tier now hydrates from the compact projection, and a transform/write failure there must not hide behind a healthy canonical key (#5300).
  nationalDebt:        { key: 'seed-meta:economic:national-debt',              maxStaleMin: 86400 }, // monthly seed (seed-bundle-macro intervalMs: 30 * DAY); 60d = 2x interval absorbs one missed run. Prior 10080 (7d) was narrower than the cron interval so every cron past day 7 alarmed STALE_SEED.
  // Daily US Treasury re-anchor of economic:national-debt:v1, first at 10:00 UTC and second at 08:00/09:00; 48h alarms after one
  // fully missed day. New probe: ROLLOUT_PENDING for up to a day after deploy, until the first run writes its activation marker.
  nationalDebtTreasury: { key: 'seed-meta:economic:national-debt-treasury', maxStaleMin: 2880, firstPublicationMaxWaitMin: 1440, activationKey: 'seed-activated:economic:national-debt-treasury',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 11891, activationKey: 'seed-activated:economic:national-debt-treasury' } },
  // recordCount is the number of reporter/World pairs actually published, so a
  // shortfall reads as COVERAGE_PARTIAL (warn) while a dead seeder still reads
  // as STALE_SEED — which is the distinction #6309 needs: "WTO never had this
  // combination" and "the seeder stopped" must not share one verdict.
  // Floor derived from measurement, not from the fixture, and measured against
  // the rule THIS change ships rather than the one it replaced: a 47-reporter
  // spread (every 6th of the 278 the WTO /reporters endpoint advertises) driven
  // through the real fetchFlowPair on 2026-08-07 published 46, a 97.9% rate,
  // projecting ~272 pairs. That is above the 256 the old seeder held in Redis —
  // the both-indicators gate costs nothing in practice (0 one-sided years across
  // the sample) while the 30-year window picks up reporters with no recent data.
  // 200 leaves ~26% headroom for reporter-list drift and still fires well before
  // a real collapse.
  // maxStaleMin sits INSIDE the 1440min (24h, #4873) TRADE_TTL, not outside it. This is
  // a meta-only probe (STANDALONE_KEYS.tradeFlows is the seed-meta key itself,
  // because the payload is sharded one key per reporter), so the hasData/EMPTY
  // backstop watches the meta record — which writeSeedMeta gives a 7-day TTL —
  // and not the 24h data keys. Nothing else would notice the data expiring. A
  // budget past 1440 would therefore be silently green while every flow key was
  // already gone. 1140 = three 6h ticks plus one hour of grace, so health reaches
  // STALE_SEED 5 hours BEFORE the keys it vouches for lapse. Same shape as the
  // meta-only comtradeBilateralHs4 entry above (35d budget, 40d payload TTL).
  tradeFlows:          { key: 'seed-meta:trade:flows',                        maxStaleMin: 1140, legacyMaxStaleMin: 420, minRecordCount: 200, dominantFailureMode: true },
  // Same meta-only shape as tradeFlows above (#6316 moved tariffs off the
  // single-key US years=10 probe). maxStaleMin 1140 sits inside TARIFF_TTL
  // (1440min since #4873). A floor of 140 leaves headroom below the observed low of 149 (#11982).
  tariffTrendsUs:      { key: 'seed-meta:trade:tariffs',                      maxStaleMin: 1140, legacyMaxStaleMin: 420, minRecordCount: 140 },
  // publish.ts runs each day at 02:30-05:30 UTC (hourly); seed-meta TTL=52h — maxStaleMin must cover the full 24h cycle
  consumerPricesOverview:   { key: 'seed-meta:consumer-prices:overview:ae',     maxStaleMin: 1500, minSuccessRate: 0.5 }, // 25h = 24h cadence + 1h grace; warn when <50% snapshots succeeded
  consumerPricesCategories: { key: 'seed-meta:consumer-prices:categories:ae:30d',            maxStaleMin: 1500 },
  consumerPricesMovers:     { key: 'seed-meta:consumer-prices:movers:ae:30d',               maxStaleMin: 1500 },
  consumerPricesSpread:     { key: 'seed-meta:consumer-prices:retailer-spread:ae:essentials-ae', maxStaleMin: 1500 },
  consumerPricesFreshness:  { key: 'seed-meta:consumer-prices:freshness:ae',    maxStaleMin: 1500 },
  consumerPricesCoverage:   { key: 'seed-meta:consumer-prices:coverage:ae',      maxStaleMin: 1500, minSuccessRate: 0.5, requireCoverage: true },
  // defiTokens/aiTokens/otherTokens all share one seed run (seed-token-panels cron, every 30min)
  defiTokens:        { key: 'seed-meta:market:token-panels', maxStaleMin: 90 },
  aiTokens:          { key: 'seed-meta:market:token-panels', maxStaleMin: 90 },
  otherTokens:       { key: 'seed-meta:market:token-panels', maxStaleMin: 90 },
  fredBatch:         { key: 'seed-meta:economic:fred:v1:FEDFUNDS:0', maxStaleMin: 1500 }, // daily cron
  fredRatesSeeder:   { key: 'seed-meta:economic:fred-rates', maxStaleMin: 180, minRecordCount: 24 }, // independent hourly FRED/rates seeder; publication accepts 18/24, but health requires full consumer coverage
  forecastFredWalcl:      { key: 'seed-meta:economic:fred:v1:WALCL:0',      maxStaleMin: 1500 },
  forecastFredT10y2y:     { key: 'seed-meta:economic:fred:v1:T10Y2Y:0',     maxStaleMin: 1500 },
  forecastFredUnrate:     { key: 'seed-meta:economic:fred:v1:UNRATE:0',     maxStaleMin: 1500 },
  forecastFredCpiaucsl:   { key: 'seed-meta:economic:fred:v1:CPIAUCSL:0',   maxStaleMin: 1500 },
  forecastFredDgs10:      { key: 'seed-meta:economic:fred:v1:DGS10:0',      maxStaleMin: 1500 },
  forecastFredVixcls:     { key: 'seed-meta:economic:fred:v1:VIXCLS:0',     maxStaleMin: 1500 },
  forecastFredGdp:        { key: 'seed-meta:economic:fred:v1:GDP:0',        maxStaleMin: 1500 },
  forecastFredM2sl:       { key: 'seed-meta:economic:fred:v1:M2SL:0',       maxStaleMin: 1500 },
  forecastFredDcoilwtico: { key: 'seed-meta:economic:fred:v1:DCOILWTICO:0', maxStaleMin: 1500 },
  ecbEstr:           { key: 'seed-meta:economic:ecb-short-rates',   maxStaleMin: 4320 }, // daily ECB publish; 4320min = 3d = TTL/interval
  ecbEuribor3m:      { key: 'seed-meta:economic:ecb-short-rates',   maxStaleMin: 4320 }, // shared meta key with ecbEstr
  ecbEuribor6m:      { key: 'seed-meta:economic:ecb-short-rates',   maxStaleMin: 4320 }, // shared meta key with ecbEstr
  ecbEuribor1y:      { key: 'seed-meta:economic:ecb-short-rates',   maxStaleMin: 4320 }, // shared meta key with ecbEstr
  gscpi:             { key: 'seed-meta:economic:gscpi',               maxStaleMin: 2880 }, // 24h interval; 2880min = 48h = 2x interval
  fearGreedIndex:    { key: 'seed-meta:market:fear-greed',            maxStaleMin: 720 }, // 6h cron; 720min = 12h = 2x interval
  breadthHistory:    { key: 'seed-meta:market:breadth-history',       maxStaleMin: 5760 }, // cron at 02:00 UTC, Tue-Sat (captures Mon-Fri market close); max gap Sat→Tue = 72h + 24h miss buffer = 96h = 5760min. 48h was wrong — alarmed every Monday morning when Sun+Mon are intentionally skipped.
  marketCorrelationSeries: {
    key: 'seed-meta:market:correlation-series',
    maxStaleMin: 45,
    minRecordCount: 6,
    cutover: {
      mode: 'expiring-ack',
      fromKey: null,
      issue: 6418,
      status: 'EMPTY',
    },
  }, // 15min bundle member; three missed runs should alert before the 14d chart ages materially.
  hormuzTracker:     { key: 'seed-meta:supply_chain:hormuz_tracker',  maxStaleMin: 2880 }, // daily cron; 2880min = 48h = 2x interval
  hormuzMonitor:     {
    key: 'seed-meta:supply_chain:hormuz_monitor',
    maxStaleMin: 120,
    maxContentAgeMin: 360,
    activationKey: 'seed-activated:supply-chain:hormuz-monitor',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 11725, activationKey: 'seed-activated:supply-chain:hormuz-monitor' },
  }, // 30min bundle member (seed-bundle-relay-backup); 120min = 4x interval, 360min content age, bridged until first publish
  earningsCalendar:  { key: 'seed-meta:market:earnings-calendar',     maxStaleMin: 1440 }, // 12h cron; 1440min = 24h = 2x interval
  econCalendar:      { key: 'seed-meta:economic:econ-calendar',       maxStaleMin: 1440 }, // 12h cron; 1440min = 24h = 2x interval
  cotPositioning:    { key: 'seed-meta:market:cot',                   maxStaleMin: 14400 }, // weekly CFTC release; 14400min = 10d = 1.4x interval (weekend + delay buffer)
  hyperliquidFlow:   { key: 'seed-meta:market:hyperliquid-flow',      maxStaleMin: 30 }, // 5min cron (bundled in seed-bundle-market-backup); 30min = 6× interval. Was 15 (3× = gold-standard floor with zero safety margin) — same exposure as correlationCards. Pre-fix comment said "Railway cron" but it's bundle-driven, so subject to the 80% skip-gate that produced 9-19min jitter under load.
  crudeInventories:  { key: 'seed-meta:economic:crude-inventories',   maxStaleMin: 20160 }, // weekly EIA data; 20160min = 14 days = 2x weekly cadence
  natGasStorage:     { key: 'seed-meta:economic:nat-gas-storage',     maxStaleMin: 20160 }, // weekly EIA data; 20160min = 14 days = 2x weekly cadence
  spr:               { key: 'seed-meta:economic:spr',                 maxStaleMin: 20160 }, // weekly EIA data; 20160min = 14 days = 2x weekly cadence
  refineryInputs:    { key: 'seed-meta:economic:refinery-inputs',     maxStaleMin: 20160 }, // weekly EIA data; 20160min = 14 days = 2x weekly cadence
  ecbFxRates:        { key: 'seed-meta:economic:ecb-fx-rates',        maxStaleMin: 5760 }, // daily seed (weekdays + holidays); 5760min = 96h = covers Wed→Mon Easter gap
  // daily seed (seed-bundle-macro); 4320min = 72h = 3x interval, and below the 4d
  // canonical TTL so the key outlives its own gate. minRecordCount mirrors
  // MIN_RATE_COUNT in scripts/seed-cbr-rates.mjs (30 currencies + the key rate):
  // a truncated cbr.ru body still parses into a handful of well-formed rows, so
  // a shrunken table must surface as COVERAGE_PARTIAL rather than OK.
  cbrRates:          { key: 'seed-meta:economic:cbr-rates',           maxStaleMin: 4320, minRecordCount: 31 },
  // UNHCR Operational Data Portal situations (seed-cross-border-arrivals.mjs,
  // daily health bundle, #9023). 48h = two missed ticks; report age is
  // checked by maxContentAgeMin.
  borderUk: { key: 'seed-meta:displacement:border-uk', maxStaleMin: 2880, activationKey: 'seed-activated:displacement:border-uk', cutover: { mode: 'activation-marker', fromKey: null, issue: 9023, activationKey: 'seed-activated:displacement:border-uk' } },
  borderCbp: { key: 'seed-meta:displacement:border-cbp', maxStaleMin: 2880, activationKey: 'seed-activated:displacement:border-cbp', cutover: { mode: 'activation-marker', fromKey: null, issue: 9023, activationKey: 'seed-activated:displacement:border-cbp' } },
  borderFrontex: { key: 'seed-meta:displacement:border-frontex', maxStaleMin: 2880, activationKey: 'seed-activated:displacement:border-frontex', cutover: { mode: 'activation-marker', fromKey: null, issue: 9023, activationKey: 'seed-activated:displacement:border-frontex' } },
  borderPanama: { key: 'seed-meta:displacement:border-panama', maxStaleMin: 2880, activationKey: 'seed-activated:displacement:border-panama', cutover: { mode: 'activation-marker', fromKey: null, issue: 9023, activationKey: 'seed-activated:displacement:border-panama' } },
  crossBorderArrivals: {
    key: 'seed-meta:displacement:cross-border',
    maxStaleMin: 2880,
    minRecordCount: 12,
    activationKey: 'seed-activated:displacement:cross-border',
    cutover: {
      mode: 'activation-marker',
      fromKey: null,
      issue: 9023,
      activationKey: 'seed-activated:displacement:cross-border',
    },
  },
  // IOM DTM operations (seed-dtm-displacement.mjs, daily health bundle, #9014).
  // 48h = two missed ticks; round age is checked by maxContentAgeMin.
  dtmDisplacement: {
    key: 'seed-meta:displacement:dtm',
    maxStaleMin: 2880,
    minRecordCount: 15,
    activationKey: 'seed-activated:displacement:dtm',
    cutover: {
      mode: 'activation-marker',
      fromKey: null,
      issue: 9014,
      activationKey: 'seed-activated:displacement:dtm',
    },
  },
  // IDMC Internal Displacement Updates from HDX (seed-idmc-idu-displacement.mjs,
  // daily health bundle, #9014). 48h = two missed ticks.
  idmcIduDisplacement: {
    key: 'seed-meta:displacement:idmc-idu',
    maxStaleMin: 2880,
    minRecordCount: 500,
    activationKey: 'seed-activated:displacement:idmc-idu',
    cutover: {
      mode: 'activation-marker',
      fromKey: null,
      issue: 9014,
      activationKey: 'seed-activated:displacement:idmc-idu',
    },
  },
  bocValet:          {
    key: 'seed-meta:economic:boc-valet',
    maxStaleMin: 4320,
    minRecordCount: 19,
    cutover: {
      mode: 'expiring-ack',
      fromKey: null,
      issue: 6616,
      status: 'EMPTY',
    },
  }, // daily seed-bundle-macro 08:00 UTC; 4320min = 3x interval. minRecordCount = 15 FX pairs + policy rate + 2y/5y/10y yields.
  statcanWds:        {
    key: 'seed-meta:economic:statcan-wds',
    maxStaleMin: 4320,
    minRecordCount: 2,
    cutover: {
      mode: 'expiring-ack',
      fromKey: null,
      issue: 6676,
      status: 'EMPTY',
    },
  }, // daily seed-bundle-macro 08:00 UTC. Toronto-today 409 "not released yet" is quiet like 404; CPI/LFS still POST. First-publish EMPTY ack #6676 retired after recovery. Floor is the two resilience cubes (CPI YoY + LFS).
  eurostatCountryData: { key: 'seed-meta:economic:eurostat-country-data', maxStaleMin: 4320 }, // daily seed; 4320min = 3 days = 3x interval
  eurostatHousePrices: { key: 'seed-meta:economic:eurostat-house-prices', maxStaleMin: 60 * 24 * 50 }, // weekly cron, annual data; 50d threshold = 35d TTL + 15d buffer
  eurostatGovDebtQ:    { key: 'seed-meta:economic:eurostat-gov-debt-q',   maxStaleMin: 60 * 24 * 14 }, // 2d cron, quarterly data; 14d threshold matches TTL + quarterly release drift
  eurostatIndProd:     { key: 'seed-meta:economic:eurostat-industrial-production', maxStaleMin: 60 * 24 * 5 }, // daily cron, monthly data; 5d threshold matches TTL
  euGasStorage:      { key: 'seed-meta:economic:eu-gas-storage',      maxStaleMin: 2880 }, // daily seed (T+1); 2880min = 48h = 2x interval
  euYieldCurve:      { key: 'seed-meta:economic:yield-curve-eu',      maxStaleMin: 4320 }, // daily seed (weekdays only); 4320min = 72h = covers Fri→Mon gap
  usCpiMonthly: {
    key: 'seed-meta:economic:us-cpi',
    maxStaleMin: 4320, // daily macro-bundle tail; 72h covers one missed tick. CPI content age is separate.
    activationKey: 'seed-activated:economic:us-cpi',
    cutover: {
      mode: 'activation-marker',
      fromKey: null,
      issue: 8480,
      activationKey: 'seed-activated:economic:us-cpi',
    },
  },
  usTreasuryParYield: {
    key: 'seed-meta:economic:us-treasury-par-yield',
    maxStaleMin: 4320, // daily macro-bundle tail; 72h covers one missed tick. Curve content age is separate.
    activationKey: 'seed-activated:economic:us-treasury-par-yield',
    cutover: {
      mode: 'activation-marker',
      fromKey: null,
      issue: 8480,
      activationKey: 'seed-activated:economic:us-treasury-par-yield',
    },
  },
  usInterestRates: {
    key: 'seed-meta:economic:us-interest-rates',
    maxStaleMin: 4320, // daily macro-bundle tail; 72h covers one missed tick. DFF content age is separate.
    activationKey: 'seed-activated:economic:us-interest-rates',
    cutover: {
      mode: 'activation-marker',
      fromKey: null,
      issue: 8485,
      activationKey: 'seed-activated:economic:us-interest-rates',
    },
  },
  // #8538. Worldwide CPI sources. Each is a macro-bundle tail section on a
  // daily interval, so 72h covers one missed tick; content age is the tighter
  // clock and is declared per seeder (IMF 120d, Eurostat 120d,
  // e-Stat 120d, ABS 400d) because their publication lags differ structurally.
  // Food prices: source payloads include history, so probe metadata.
  foodPricesPihps: {
    key: 'seed-meta:economic:food-prices-pihps',
    maxStaleMin: 4320,
    activationKey: 'seed-activated:economic:food-prices-pihps',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 9841, activationKey: 'seed-activated:economic:food-prices-pihps' },
  },
  foodPricesPbs: {
    key: 'seed-meta:economic:food-prices-pbs',
    maxStaleMin: 14400,
    activationKey: 'seed-activated:economic:food-prices-pbs',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 9841, activationKey: 'seed-activated:economic:food-prices-pbs' },
  },
  foodPricesDa: {
    key: 'seed-meta:economic:food-prices-da',
    maxStaleMin: 4320,
    activationKey: 'seed-activated:economic:food-prices-da',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 9841, activationKey: 'seed-activated:economic:food-prices-da' },
  },
  foodPricesCbsl: {
    key: 'seed-meta:economic:food-prices-cbsl',
    maxStaleMin: 4320,
    activationKey: 'seed-activated:economic:food-prices-cbsl',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 9841, activationKey: 'seed-activated:economic:food-prices-cbsl' },
  },
  foodPricesSniim: {
    key: 'seed-meta:economic:food-prices-sniim',
    maxStaleMin: 4320,
    activationKey: 'seed-activated:economic:food-prices-sniim',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 9841, activationKey: 'seed-activated:economic:food-prices-sniim' },
  },
  foodPricesGiews: {
    key: 'seed-meta:economic:food-prices-giews',
    maxStaleMin: 20160,
    activationKey: 'seed-activated:economic:food-prices-giews',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 9841, activationKey: 'seed-activated:economic:food-prices-giews' },
  },
  foodPricesOnagri: {
    key: 'seed-meta:economic:food-prices-onagri',
    maxStaleMin: 64800,
    activationKey: 'seed-activated:economic:food-prices-onagri',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 9841, activationKey: 'seed-activated:economic:food-prices-onagri' },
  },
  foodPricesNabc: {
    key: 'seed-meta:economic:food-prices-nabc',
    maxStaleMin: 4320,
    activationKey: 'seed-activated:economic:food-prices-nabc',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 9892, activationKey: 'seed-activated:economic:food-prices-nabc' },
  },
  foodPricesNsckg: {
    key: 'seed-meta:economic:food-prices-nsckg',
    maxStaleMin: 4320,
    activationKey: 'seed-activated:economic:food-prices-nsckg',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 9892, activationKey: 'seed-activated:economic:food-prices-nsckg' },
  },
  foodPricesStatkz: {
    key: 'seed-meta:economic:food-prices-statkz',
    maxStaleMin: 14400,
    activationKey: 'seed-activated:economic:food-prices-statkz',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 9892, activationKey: 'seed-activated:economic:food-prices-statkz' },
  },
  foodPricesStatuz: {
    key: 'seed-meta:economic:food-prices-statuz',
    maxStaleMin: 64800,
    activationKey: 'seed-activated:economic:food-prices-statuz',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 9892, activationKey: 'seed-activated:economic:food-prices-statuz' },
  },
  foodPricesMaga: {
    key: 'seed-meta:economic:food-prices-maga',
    maxStaleMin: 4320,
    activationKey: 'seed-activated:economic:food-prices-maga',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 9892, activationKey: 'seed-activated:economic:food-prices-maga' },
  },
  foodPricesOcpv: {
    key: 'seed-meta:economic:food-prices-ocpv',
    maxStaleMin: 14400,
    activationKey: 'seed-activated:economic:food-prices-ocpv',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 9892, activationKey: 'seed-activated:economic:food-prices-ocpv' },
  },
  foodPricesSima: {
    key: 'seed-meta:economic:food-prices-sima',
    maxStaleMin: 14400,
    activationKey: 'seed-activated:economic:food-prices-sima',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 9892, activationKey: 'seed-activated:economic:food-prices-sima' },
  },
  foodPricesMit: {
    key: 'seed-meta:economic:food-prices-mit',
    maxStaleMin: 4320,
    activationKey: 'seed-activated:economic:food-prices-mit',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 9892, activationKey: 'seed-activated:economic:food-prices-mit' },
  },
  foodPricesUcda: {
    key: 'seed-meta:economic:food-prices-ucda',
    maxStaleMin: 4320,
    activationKey: 'seed-activated:economic:food-prices-ucda',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 9892, activationKey: 'seed-activated:economic:food-prices-ucda' },
  },
  foodPricesAmman: {
    key: 'seed-meta:economic:food-prices-amman',
    maxStaleMin: 4320,
    activationKey: 'seed-activated:economic:food-prices-amman',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 9892, activationKey: 'seed-activated:economic:food-prices-amman' },
  },
  foodPricesMadr: {
    key: 'seed-meta:economic:food-prices-madr',
    maxStaleMin: 4320,
    activationKey: 'seed-activated:economic:food-prices-madr',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 10050, activationKey: 'seed-activated:economic:food-prices-madr' },
  },
  foodPricesNsomn: {
    key: 'seed-meta:economic:food-prices-nsomn',
    maxStaleMin: 14400,
    activationKey: 'seed-activated:economic:food-prices-nsomn',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 10050, activationKey: 'seed-activated:economic:food-prices-nsomn' },
  },
  foodPricesFewssd: {
    key: 'seed-meta:economic:food-prices-fewssd',
    maxStaleMin: 64800,
    activationKey: 'seed-activated:economic:food-prices-fewssd',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 10112, activationKey: 'seed-activated:economic:food-prices-fewssd' },
  },
  foodPricesFewsss: {
    key: 'seed-meta:economic:food-prices-fewsss',
    maxStaleMin: 64800,
    activationKey: 'seed-activated:economic:food-prices-fewsss',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 10112, activationKey: 'seed-activated:economic:food-prices-fewsss' },
  },
  foodPricesFewsye: {
    key: 'seed-meta:economic:food-prices-fewsye',
    maxStaleMin: 64800,
    activationKey: 'seed-activated:economic:food-prices-fewsye',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 10112, activationKey: 'seed-activated:economic:food-prices-fewsye' },
  },
  foodPricesFewsht: {
    key: 'seed-meta:economic:food-prices-fewsht',
    maxStaleMin: 64800,
    activationKey: 'seed-activated:economic:food-prices-fewsht',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 10112, activationKey: 'seed-activated:economic:food-prices-fewsht' },
  },
  foodPricesTwmoa: {
    key: 'seed-meta:economic:food-prices-twmoa',
    maxStaleMin: 4320,
    activationKey: 'seed-activated:economic:food-prices-twmoa',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 10112, activationKey: 'seed-activated:economic:food-prices-twmoa' },
  },
  foodPricesGeostat: {
    key: 'seed-meta:economic:food-prices-geostat',
    maxStaleMin: 64800,
    activationKey: 'seed-activated:economic:food-prices-geostat',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 10112, activationKey: 'seed-activated:economic:food-prices-geostat' },
  },
  foodPricesPricecatcher: {
    key: 'seed-meta:economic:food-prices-pricecatcher',
    maxStaleMin: 4320,
    activationKey: 'seed-activated:economic:food-prices-pricecatcher',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 10146, activationKey: 'seed-activated:economic:food-prices-pricecatcher' },
  },
  foodPricesMcba: {
    key: 'seed-meta:economic:food-prices-mcba',
    maxStaleMin: 4320,
    activationKey: 'seed-activated:economic:food-prices-mcba',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 10146, activationKey: 'seed-activated:economic:food-prices-mcba' },
  },
  foodPricesCso: {
    key: 'seed-meta:economic:food-prices-cso',
    maxStaleMin: 64800,
    activationKey: 'seed-activated:economic:food-prices-cso',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 10146, activationKey: 'seed-activated:economic:food-prices-cso' },
  },
  foodPricesStatec: {
    key: 'seed-meta:economic:food-prices-statec',
    maxStaleMin: 64800,
    activationKey: 'seed-activated:economic:food-prices-statec',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 10146, activationKey: 'seed-activated:economic:food-prices-statec' },
  },
  foodPricesFoagfruit: {
    key: 'seed-meta:economic:food-prices-foagfruit',
    maxStaleMin: 64800,
    activationKey: 'seed-activated:economic:food-prices-foagfruit',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 10146, activationKey: 'seed-activated:economic:food-prices-foagfruit' },
  },
  foodPricesFoagegg: {
    key: 'seed-meta:economic:food-prices-foagegg',
    maxStaleMin: 64800,
    activationKey: 'seed-activated:economic:food-prices-foagegg',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 10146, activationKey: 'seed-activated:economic:food-prices-foagegg' },
  },
  foodPricesFoagmilk: {
    key: 'seed-meta:economic:food-prices-foagmilk',
    maxStaleMin: 64800,
    activationKey: 'seed-activated:economic:food-prices-foagmilk',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 10146, activationKey: 'seed-activated:economic:food-prices-foagmilk' },
  },
  foodPricesCsblv: {
    key: 'seed-meta:economic:food-prices-csblv',
    maxStaleMin: 64800,
    activationKey: 'seed-activated:economic:food-prices-csblv',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 10146, activationKey: 'seed-activated:economic:food-prices-csblv' },
  },
  foodPricesMakstat: {
    key: 'seed-meta:economic:food-prices-makstat',
    maxStaleMin: 64800,
    activationKey: 'seed-activated:economic:food-prices-makstat',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 10146, activationKey: 'seed-activated:economic:food-prices-makstat' },
  },
  foodPricesOdepa: {
    key: 'seed-meta:economic:food-prices-odepa',
    maxStaleMin: 14400,
    activationKey: 'seed-activated:economic:food-prices-odepa',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 11153, activationKey: 'seed-activated:economic:food-prices-odepa' },
  },
  foodPricesStatcan: {
    key: 'seed-meta:economic:food-prices-statcan',
    maxStaleMin: 64800,
    activationKey: 'seed-activated:economic:food-prices-statcan',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 10837, activationKey: 'seed-activated:economic:food-prices-statcan' },
  },
  foodPricesIbge: {
    key: 'seed-meta:economic:food-prices-ibge',
    maxStaleMin: 64800,
    activationKey: 'seed-activated:economic:food-prices-ibge',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 10837, activationKey: 'seed-activated:economic:food-prices-ibge' },
  },
  foodPricesInsee: {
    key: 'seed-meta:economic:food-prices-insee',
    maxStaleMin: 64800,
    activationKey: 'seed-activated:economic:food-prices-insee',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 12060, activationKey: 'seed-activated:economic:food-prices-insee' },
  },
  foodPricesMic: {
    key: 'seed-meta:economic:food-prices-mic',
    maxStaleMin: 64800,
    activationKey: 'seed-activated:economic:food-prices-mic',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 12568, activationKey: 'seed-activated:economic:food-prices-mic' },
  },
  worldCpiImf: {
    key: 'seed-meta:economic:world-cpi-imf',
    maxStaleMin: 4320,
    activationKey: 'seed-activated:economic:world-cpi-imf',
    cutover: {
      mode: 'activation-marker',
      fromKey: null,
      issue: 8538,
      activationKey: 'seed-activated:economic:world-cpi-imf',
    },
  },
  worldCpiEurostat: {
    key: 'seed-meta:economic:world-cpi-eurostat',
    maxStaleMin: 4320,
    activationKey: 'seed-activated:economic:world-cpi-eurostat',
    cutover: {
      mode: 'activation-marker',
      fromKey: null,
      issue: 8538,
      activationKey: 'seed-activated:economic:world-cpi-eurostat',
    },
  },
  worldCpiEstat: {
    key: 'seed-meta:economic:world-cpi-estat',
    maxStaleMin: 4320,
    activationKey: 'seed-activated:economic:world-cpi-estat',
    cutover: {
      mode: 'activation-marker',
      fromKey: null,
      issue: 8538,
      activationKey: 'seed-activated:economic:world-cpi-estat',
    },
  },
  worldCpiAbs: {
    key: 'seed-meta:economic:world-cpi-abs',
    maxStaleMin: 4320,
    activationKey: 'seed-activated:economic:world-cpi-abs',
    cutover: {
      mode: 'activation-marker',
      fromKey: null,
      issue: 8538,
      activationKey: 'seed-activated:economic:world-cpi-abs',
    },
  },
  // Malaysia DOSM monthly trade by SITC section (macro bundle, daily). Monthly
  // releases land about four weeks after the reference month; content age is
  // checked separately by the seed's maxContentAgeMin.
  sitcTradeMy: {
    key: 'seed-meta:trade:monthly-sitc-my',
    maxStaleMin: 4320,
    activationKey: 'seed-activated:trade:monthly-sitc-my',
    cutover: {
      mode: 'activation-marker',
      fromKey: null,
      issue: 10930,
      activationKey: 'seed-activated:trade:monthly-sitc-my',
    },
  },
  yieldCurveJp: {
    key: 'seed-meta:economic:yield-curve-jp',
    maxStaleMin: 4320, // daily business-day source; 72h covers the Fri→Mon gap. Curve content age is separate.
    activationKey: 'seed-activated:economic:yield-curve-jp',
    cutover: {
      mode: 'activation-marker',
      fromKey: null,
      issue: 8522,
      activationKey: 'seed-activated:economic:yield-curve-jp',
    },
  },
  yieldCurveCa: {
    key: 'seed-meta:economic:yield-curve-ca',
    maxStaleMin: 4320,
    activationKey: 'seed-activated:economic:yield-curve-ca',
    cutover: {
      mode: 'activation-marker',
      fromKey: null,
      issue: 8522,
      activationKey: 'seed-activated:economic:yield-curve-ca',
    },
  },
  yieldCurveDe: {
    key: 'seed-meta:economic:yield-curve-de',
    maxStaleMin: 4320,
    activationKey: 'seed-activated:economic:yield-curve-de',
    cutover: {
      mode: 'activation-marker',
      fromKey: null,
      issue: 8522,
      activationKey: 'seed-activated:economic:yield-curve-de',
    },
  },
  // The GB cold start (39 MB BoE archive) can be budget-deferred behind the
  // 570s bundle budget; 4460min still sits inside the 7d canonical TTL.
  yieldCurveGb: {
    key: 'seed-meta:economic:yield-curve-gb',
    maxStaleMin: 4460,
    activationKey: 'seed-activated:economic:yield-curve-gb',
    cutover: {
      mode: 'activation-marker',
      fromKey: null,
      issue: 8522,
      activationKey: 'seed-activated:economic:yield-curve-gb',
    },
  },
  yieldCurveAu: {
    key: 'seed-meta:economic:yield-curve-au',
    maxStaleMin: 4460,
    activationKey: 'seed-activated:economic:yield-curve-au',
    cutover: {
      mode: 'activation-marker',
      fromKey: null,
      issue: 8522,
      activationKey: 'seed-activated:economic:yield-curve-au',
    },
  },
  yieldCurveCh: {
    key: 'seed-meta:economic:yield-curve-ch',
    maxStaleMin: 4460,
    activationKey: 'seed-activated:economic:yield-curve-ch',
    cutover: {
      mode: 'activation-marker',
      fromKey: null,
      issue: 8522,
      activationKey: 'seed-activated:economic:yield-curve-ch',
    },
  },
  yieldCurveNo: {
    key: 'seed-meta:economic:yield-curve-no',
    maxStaleMin: 4320,
    activationKey: 'seed-activated:economic:yield-curve-no',
    cutover: {
      mode: 'activation-marker',
      fromKey: null,
      issue: 8522,
      activationKey: 'seed-activated:economic:yield-curve-no',
    },
  },
  yieldCurveSe: {
    key: 'seed-meta:economic:yield-curve-se',
    maxStaleMin: 4460,
    activationKey: 'seed-activated:economic:yield-curve-se',
    cutover: {
      mode: 'activation-marker',
      fromKey: null,
      issue: 8522,
      activationKey: 'seed-activated:economic:yield-curve-se',
    },
  },
  oecdLtRates: {
    key: 'seed-meta:economic:oecd-lt-rates',
    // budgetMinutes is the widest entry of OECD_LT_SOURCE_BUDGET_MIN in
    // scripts/lib/yield-curves/oecd-lt.mjs (FRED/OECD route, 120d); the producer
    // judges ECB-sourced markets at the tighter 114d budget before publishing.
    requireContentFreshness: { countries: ['DE', 'JP', 'GB', 'CA', 'AU', 'CH', 'NO', 'SE', 'IT', 'ES', 'KR', 'MX', 'ZA', 'PL', 'NL', 'BE', 'AT', 'PT', 'IE', 'FI', 'DK', 'GR', 'CZ', 'HU', 'CL', 'FR', 'US'], budgetMinutes: 120 * 24 * 60 },
    maxStaleMin: 4320, // daily bundle section; 72h = 3x interval. Per-market content age is separate.
    activationKey: 'seed-activated:economic:oecd-lt-rates',
    cutover: {
      mode: 'activation-marker',
      fromKey: null,
      issue: 8522,
      activationKey: 'seed-activated:economic:oecd-lt-rates',
    },
  },
  euFsi:             { key: 'seed-meta:economic:fsi-eu',               maxStaleMin: 5760 }, // daily seed (weekdays + holidays); 5760min = 96h = covers Wed→Mon Easter gap. Data freshness is tracked separately via content-age (STALE_CONTENT) — see seed-fsi-eu.mjs.
  newsThreatSummary: { key: 'seed-meta:news:threat-summary',          maxStaleMin: 60 }, // relay classify writes every 15min (27-48min across restarts); 60min budget sits under the 2h payload TTL so this goes stale before the key vanishes
  shippingStress:    { key: 'seed-meta:supply_chain:shipping_stress',  maxStaleMin: 45 }, // relay loop every 15min; 45 = 3x interval (was 30 = 2×, too tight on relay hiccup)
  diseaseOutbreaks:  { key: 'seed-meta:health:disease-outbreaks',      maxStaleMin: 2880 }, // daily seed; 2880 = 48h = 2x interval
  healthAirQuality:  { key: 'seed-meta:health:air-quality',            maxStaleMin: 180 }, // hourly cron; 180 = 3x interval for shared health/climate seed
  socialVelocity:    { key: 'seed-meta:intelligence:social-reddit',    maxStaleMin: 540 }, // relay loop every 180min (3h; was 60min, dropped now that ScrapeCreators handles Reddit); 540 = 3x interval. Co-pinned with SOCIAL_VELOCITY_TTL=43200 (ais-relay.cjs): the data-key TTL must STRICTLY exceed this (720min > 540min) so a dead relay shows STALE_SEED before the key expires to EMPTY.
  wsbTickers:        { key: 'seed-meta:intelligence:wsb-tickers',      maxStaleMin: 540 }, // relay loop every 180min (3h); 540 = 3x interval. Co-pinned with WSB_TICKERS_TTL=43200 (ais-relay.cjs); TTL strictly > maxStaleMin (see socialVelocity note).
  pizzint:           { key: 'seed-meta:intelligence:pizzint',          maxStaleMin: 45 }, // relay loop every 15min; 45 = 3x interval
  // Same relay loop and cadence as pizzint above, so the same 3x-interval budget.
  // The archive write is fire-and-forget alongside live publication, so this can
  // go stale while the live key stays fresh — that asymmetry is the signal, and
  // it is the only one an operator gets that archiving has stopped.
  pizzintHistory:    {
    key: 'seed-meta:intelligence:pizzint:history:v1',
    maxStaleMin: 45,
    // The archive's Lua writes this marker on its first write that lands records,
    // so the on-demand EMPTY grace below expires on evidence rather than never.
    activationKey: 'seed-activated:intelligence:pizzint-history',
    cutover: {
      mode: 'activation-marker',
      fromKey: null,
      issue: 8679,
      activationKey: 'seed-activated:intelligence:pizzint-history',
    },
  },
  // Relay loop every 5min; the heartbeat is the last ok fetch time. 20 = three
  // missed ticks plus margin. Gap points (an OpenSky
  // failure or cooldown) never advance the heartbeat, so a run of gaps goes
  // stale here while the loop itself is alive.
  airTrafficHistory: {
    key: 'seed-meta:aviation:traffic-history',
    maxStaleMin: 20,
    activationKey: 'seed-activated:aviation:traffic-history',
    cutover: {
      mode: 'activation-marker',
      fromKey: null,
      issue: 10719,
      activationKey: 'seed-activated:aviation:traffic-history',
    },
  },
  // Same loop schedule and heartbeat rule as airTrafficHistory, from Wingbits.
  airTrafficHistoryWingbits: {
    key: 'seed-meta:aviation:traffic-history-wingbits',
    maxStaleMin: 20,
    // The relay has the key, so a series still unpublished an hour (12 bins)
    // after deploy is broken, not pending.
    firstPublicationMaxWaitMin: 60,
    activationKey: 'seed-activated:aviation:traffic-history-wingbits',
    cutover: {
      mode: 'activation-marker',
      fromKey: null,
      issue: 10719,
      activationKey: 'seed-activated:aviation:traffic-history-wingbits',
    },
  },
  // Runs after every OpenSky point, so 20 minutes is three missed runs plus
  // margin, the same as airTrafficHistory. recordCount is the markets still
  // able to raise a collapse; a market blind for an hour of busy bins (its
  // feed or coverage check failing) drops out and health reads COVERAGE_PARTIAL.
  // With every market blind, recordCount 0 reads EMPTY_DATA: the detector can
  // raise a collapse nowhere. Its records count checks, not data a reader is
  // served, so no warning is contained behind them.
  airTrafficDetector: {
    key: 'seed-meta:aviation:traffic-detector',
    maxStaleMin: 20,
    minRecordCount: 6,
    recordsAreDiagnostics: true,
    firstPublicationMaxWaitMin: 60,
    activationKey: 'seed-activated:aviation:traffic-detector',
    cutover: {
      mode: 'activation-marker',
      fromKey: null,
      issue: 10719,
      activationKey: 'seed-activated:aviation:traffic-detector',
    },
  },
  productCatalog:    { key: 'seed-meta:product-catalog',               maxStaleMin: 1080 }, // relay loop every 6h; 1080 = 18h = 3x interval
  vpdTrackerRealtime:   { key: 'seed-meta:health:vpd-tracker',         maxStaleMin: 2880 }, // daily seed (0 2 * * *); 2880min = 48h = 2x interval
  vpdTrackerHistorical: { key: 'seed-meta:health:vpd-tracker',         maxStaleMin: 2880 }, // shares seed-meta key with vpdTrackerRealtime (same run)
  resilienceStaticIndex: { key: 'seed-meta:resilience:static',         maxStaleMin: 576000, projectFailedDatasets: true }, // annual October snapshot; 400d threshold matches TTL and preserves prior-year data on source outages
  resilienceStaticFao:   { key: 'seed-meta:resilience:static',         maxStaleMin: 576000 }, // same seeder + same heartbeat as resilienceStaticIndex; required so EMPTY_DATA_OK + missing data degrades to STALE_SEED instead of silent OK
  foodStocks:            {
    key: 'seed-meta:resilience:food-stocks',
    maxStaleMin: 86400, // monthly WASDE cycle; 86400min = 60d = 2× interval. Content-age is marketing-year presence (see seed-food-stocks.mjs), not this fetch clock.
    cutover: {
      mode: 'expiring-ack',
      fromKey: null,
      issue: 6440,
      status: 'EMPTY',
    },
  },
  demographicsCapability: {
    key: 'seed-meta:demographics:capability',
    maxStaleMin: 36000, // 25d: static-ref refreshes every 20d; data TTL is 30d.
    minRecordCount: 150,
    cutover: {
      mode: 'expiring-ack',
      fromKey: null,
      issue: 6437,
      status: 'EMPTY',
    },
  },
  scorecardFiveFactor: {
    key: 'seed-meta:scorecard:five-factor',
    maxStaleMin: 2160, // Daily section; 36h allows one delayed Railway tick before the 3d data TTL.
    minRecordCount: 180,
    minPoolCounts: { population: 150, food: 80, energy: 120, demographics: 150, technology: 110, defense: 30 },
    // These minimums are byte-identical to SCORECARD_PUBLICATION_FLOORS in
    // server/worldmonitor/scorecard/v1/_snapshot.ts, so the producer refuses to
    // publish any cohort that would trip the shortfall check — health can only
    // ever see a passing cohort or a stale one, and COVERAGE_PARTIAL is
    // unreachable here. This margin makes the remaining headroom observable
    // while the cohort still passes. Informational only (COVERAGE_MARGIN_LOW
    // buckets to `ok`); 10 is a starting distance, not a calibrated one — worth
    // revisiting against published poolCounts history before anything alerts.
    poolCountMargin: 10,
    activationKey: 'seed-activated:scorecard:five-factor',
    cutover: {
      mode: 'activation-marker',
      fromKey: null,
      issue: 6441,
      activationKey: 'seed-activated:scorecard:five-factor',
    },
  },
  resilienceRanking:   { key: 'seed-meta:resilience:ranking',          maxStaleMin: 840, requireResilienceCacheState: true }, // RPC cache (12h TTL, refreshed every 6h by seed-resilience-scores cron); 14h budget tolerates 1 missed tick (12h gap) + ~2h jitter for in-flight deploys that preempt a scheduled tick; alerts at 2 missed ticks (18h gap). Bumped from 720 — see comment below.
  resilienceIntervals: { key: 'seed-meta:resilience:intervals',        maxStaleMin: 840, minRecordCount: RESILIENCE_INTERVAL_MIN_RECORD_COUNT, requireResilienceCacheState: true }, // bundled into seed-bundle-resilience, written by the Resilience-Scores section. Real Railway cron is `0 */6 * * *` (every 6h on the hour, UTC) — empirically verified 2026-04-28 via Railway logs showing 6h gaps between successful runs (the prior `intervalMs=2h with hourly fires` claim did not match what's deployed; either the bundle interval gate or the Railway service schedule makes the effective cadence 6h). 840 = 14h staleness ≈ 2.33× cadence: tolerates 1 missed tick (12h gap) + ~2h jitter for in-flight deploys; alerts at 2 missed ticks (18h gap). The 180-record floor matches the atomic publisher: a fresh probe cannot hide a mixed or shrunken fleet. Matches resilienceRanking above (same Resilience-Scores section writes both). Prior values: 20160 (14d, 168× — silent on real outage), 1080 (18h, 3× — over-permissive: masks a 12h outage), 720 (12h, 2× — exact floor; flipped UptimeRobot WARNING for ~1min on every Railway-deploy-preempted tick: 2026-05-10 incident at 18:02 UTC, seedAgeMin=722 vs maxStale=720 after the 12:00 UTC tick was skipped during an in-flight deploy), 360 (1× — false-positive on routine jitter, 2026-04-28: seedAgeMin=367 vs maxStale=360). Re-tighten ONLY if/when the actual Railway cron schedule is verified sub-6h.
  energyExposure:       { key: 'seed-meta:economic:owid-energy-mix',   maxStaleMin: 50400 }, // monthly cron on 1st; 50400min = 35d = TTL matches cron cadence + 5d buffer
  energyMixAll:         { key: 'seed-meta:economic:owid-energy-mix',   maxStaleMin: 50400 }, // same seed run as energyExposure; shares seed-meta key
  regulatoryActions:    { key: 'seed-meta:regulatory:actions',          maxStaleMin: 360 }, // 2h cron; 360min = 3x interval
  energySpineCountries: { key: 'seed-meta:energy:spine',                maxStaleMin: 2880 }, // daily cron (06:00 UTC); 2880min = 48h = 2x interval
  electricityPrices:    { key: 'seed-meta:energy:electricity-prices',   maxStaleMin: 3000 }, // one snapshot per UTC day, tried at 14/17/20/23 UTC; two days + 2h margin
  gasStorageCountries:  { key: 'seed-meta:energy:gas-storage-countries', maxStaleMin: 2880 }, // daily cron at 10:30 UTC; 2880min = 48h = 2x interval
  energyIntelligence:   { key: 'seed-meta:energy:intelligence',          maxStaleMin: 720 }, // 6h cron; 720min = 2x interval
  // `chinaCoverage` opts these three into the producer diagnostic below. An
  // unusable China row no longer withholds the JODI publish (#6395), so the
  // freshness verdict now describes the 51-63 countries that DID publish and
  // the China gap rides alongside it, named, instead of surfacing 40 days
  // later as a generic STALE_SEED. Content age is producer-declared
  // (newestItemAt/maxContentAgeMin in seed-meta) — a frozen upstream file
  // reads STALE_CONTENT rather than passing as fresh.
  jodiOil:              { key: 'seed-meta:energy:jodi-oil',               maxStaleMin: 60 * 24 * 40, chinaRow: true }, // 15d bundle interval (monthly publisher); 40d allows missed runs plus a late publish. Data/meta TTL is 70d so last-good outlives this gate and one missed monthly publish.
  // Weekly bundle tick (seed-bundle-energy-sources); 14d = two missed runs. minRecordCount
  // mirrors MIN_COUNTRIES_WITH_PRODUCTION in scripts/seed-oil-trade-series.mjs. Content age is
  // the newest EIA STEO month (newestItemAt/maxContentAgeMin in seed-meta).
  oilTradeSeries: {
    key: 'seed-meta:energy:oil-trade-series',
    maxStaleMin: 20160,
    minRecordCount: 18,
    activationKey: 'seed-activated:energy:oil-trade-series',
    cutover: {
      mode: 'activation-marker',
      fromKey: null,
      issue: 9392,
      activationKey: 'seed-activated:energy:oil-trade-series',
    },
  },
  ieaOilStocks:         { key: 'seed-meta:energy:iea-oil-stocks',        maxStaleMin: 60 * 24 * 40 }, // monthly cron on 15th; 40d threshold = TTL_SECONDS
  oilStocksAnalysis:    { key: 'seed-meta:energy:oil-stocks-analysis',   maxStaleMin: 60 * 24 * 50 }, // afterPublish of ieaOilStocks; 50d = matches seed-meta TTL (exceeds 40d data TTL)
  eiaPetroleum:         { key: 'seed-meta:energy:eia-petroleum',         maxStaleMin: 4320 }, // daily bundle cron (seed-bundle-energy-sources); 72h = 3× interval, well under 7d data TTL
  jodiGas:              { key: 'seed-meta:energy:jodi-gas',               maxStaleMin: 60 * 24 * 40, chinaRow: true }, // 15d bundle interval; 40d allows missed runs. Data/meta TTL is 70d so last-good outlives this gate and several intervals.
  lngVulnerability:     { key: 'seed-meta:energy:jodi-gas',               maxStaleMin: 60 * 24 * 40, chinaRow: true }, // written by jodi-gas seeder afterPublish; shares seed-meta key and the 70d GAS_TTL
  chokepointBaselines:  { key: 'seed-meta:energy:chokepoint-baselines', maxStaleMin: 60 * 24 * 400 }, // 400 days
  // maxStaleMin is 120d = 2x the 60-day bundle interval, matching the repo's
  // 2-3x norm. The data is annual but the PUBLISHER runs every 60 days, so the
  // previous 400-day budget (6.7x cadence) would have let a dead seeder read OK
  // until ~2027-09; the 540-day content-age gate would not have covered it
  // either. Sized to the publisher, not the source.
  mineralProduction:    {
    key: 'seed-meta:supply-chain:mineral-production',
    maxStaleMin: 60 * 24 * 120,
    cutover: {
      mode: 'expiring-ack',
      fromKey: null,
      issue: 6439,
      status: 'EMPTY',
    },
  },
  sprPolicies:          { key: 'seed-meta:energy:spr-policies',         maxStaleMin: 60 * 24 * 400 }, // 400 days; static registry, same cadence as chokepoint baselines
  // Evidence age is hand-curation age, not seeder health: the rows re-verify
  // on no schedule, and the Energy Atlas badges already show DISPUTED once a
  // REDUCED / OFFLINE claim's evidence passes 14 days. Report the age, never
  // grade it (#12183).
  pipelinesGas:         { key: 'seed-meta:energy:pipelines-gas',        maxStaleMin: 20_160, contentAgeInformational: true }, // 14d — weekly cron (7d) × 2 headroom
  pipelinesOil:         { key: 'seed-meta:energy:pipelines-oil',        maxStaleMin: 20_160, contentAgeInformational: true }, // 14d — same seed-pipelines.mjs publishes both keys
  storageFacilities:    { key: 'seed-meta:energy:storage-facilities',   maxStaleMin: 20_160, contentAgeInformational: true }, // 14d — weekly cron (7d) × 2 headroom
  fuelShortages:        { key: 'seed-meta:energy:fuel-shortages',       maxStaleMin: 2880 },   // 2d — daily cron × 2 headroom
  energyDisruptions:    { key: 'seed-meta:energy:disruptions',          maxStaleMin: 20_160 }, // 14d — weekly cron × 2 headroom
  energyCrisisPolicies: { key: 'seed-meta:energy:crisis-policies',      maxStaleMin: 60 * 24 * 400 }, // static data, ~400d TTL matches seeder
  aaiiSentiment:        { key: 'seed-meta:market:aaii-sentiment',       maxStaleMin: 20160 }, // weekly cron; 20160min = 14 days = 2x weekly cadence
  portwatchChokepointsRef: { key: 'seed-meta:portwatch:chokepoints-ref', maxStaleMin: 60 * 24 * 14 }, // seed-bundle-portwatch runs this at WEEK cadence; 14d = 2× interval
  chokepointFlows:      { key: 'seed-meta:energy:chokepoint-flows',     maxStaleMin: 720 }, // 6h cron; 720min = 2x interval
  // Relay-side heartbeat written by ais-relay.cjs on successful child exit.
  // Detects "relay loop fires but child dies at import/runtime" failures
  // (e.g. ERR_MODULE_NOT_FOUND from a missing Dockerfile COPY) 4h earlier
  // than the 720min seed-meta threshold above. TTL is 18h on the writer.
  chokepointFlowsRelayHeartbeat: { key: 'relay:heartbeat:chokepoint-flows', maxStaleMin: 480 }, // 6h loop; 8h alarm
  climateNewsRelayHeartbeat:     { key: 'relay:heartbeat:climate-news',     maxStaleMin: 60 },  // 30m loop; 60m alarm
  // Written by every 15-minute relay classify cycle (#11426), so 60 minutes is
  // the classify threat summary's budget. The relay writes sourceState
  // `degraded` when at least two of the last hour's cross-wording checks failed
  // and they were more than half of the checks made (an OpenRouter 402 fails
  // every one), naming the commonest failure in errorCode; an hour without
  // candidates is `ok`. A relay without OPENROUTER_API_KEY writes `unavailable`.
  // Its records are matcher cycles, not data any reader is served, so a
  // degraded matcher is never contained; and once the meta is past
  // maxStaleMin its sourceState describes a relay that stopped, so the probe
  // reads STALE_SEED rather than a current failure or NOT_CONFIGURED.
  newsCrossWordingMatcher: {
    key: 'seed-meta:news:cross-wording-health',
    maxStaleMin: 60,
    recordsAreDiagnostics: true,
    sourceStateExpires: true,
    activationKey: 'seed-activated:news:cross-wording-health',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 11426, activationKey: 'seed-activated:news:cross-wording-health' },
  },
  // 15m heartbeat; 64m covers 3 missed plus the ~13m a restarted relay needs
  // before its first one (#11970). Soft until the first healthy heartbeat.
  newsDigestWarmRelayHeartbeat: {
    key: 'relay:heartbeat:news-digest-warm',
    maxStaleMin: 64,
    activationKey: 'seed-activated:news:digest-warm:v1',
    cutover: {
      mode: 'activation-marker',
      fromKey: null,
      issue: 9766,
      activationKey: 'seed-activated:news:digest-warm:v1',
    },
  },
  staticRefBundleTick: {
    key: 'bundle:heartbeat:static-ref',
    maxStaleMin: 2880, // daily cron `0 3 * * *`; 48h = 2× cadence
    cutover: {
      mode: 'expiring-ack',
      fromKey: null,
      issue: 6691,
      status: 'EMPTY',
    },
  },
  // The heavy half of static-ref: Arms-Suppliers, Military-Bases and
  // Mineral-Production on one rotating daily tick (#6806). One heartbeat, not
  // three — the 570s bundle budget means no two of those members
  // can share a tick, but they share a BUNDLE and the runner defers the loser
  // to tomorrow, which is free at 10/30/60-day cadences.
  staticRefHeavyBundleTick: {
    key: 'bundle:heartbeat:static-ref-heavy',
    maxStaleMin: 2880, // daily cron `0 4 * * *`; 48h = 2× cadence
    cutover: {
      mode: 'expiring-ack',
      fromKey: null,
      issue: 6806,
      status: 'EMPTY',
    },
  },
  emberElectricity:     { key: 'seed-meta:energy:ember',                maxStaleMin: 2880 }, // daily cron (08:00 UTC); 2880min = 48h = 2x interval
  regionalEnergyPgcb:  { key: 'seed-meta:energy:regional-pgcb', maxStaleMin: 180, firstPublicationMaxWaitMin: 180, maxContentAgeMin: 720, activationKey: 'seed-activated:energy:regional-pgcb',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 9842, activationKey: 'seed-activated:energy:regional-pgcb' } },
  regionalEnergyPetrobangla: { key: 'seed-meta:energy:regional-petrobangla', maxStaleMin: 4320, firstPublicationMaxWaitMin: 1440, maxContentAgeMin: 7200, activationKey: 'seed-activated:energy:regional-petrobangla',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 9842, activationKey: 'seed-activated:energy:regional-petrobangla' } },
  regionalEnergyNiso: { key: 'seed-meta:energy:regional-niso', maxStaleMin: 1080, firstPublicationMaxWaitMin: 1080, maxContentAgeMin: 7200, activationKey: 'seed-activated:energy:regional-niso',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 9842, activationKey: 'seed-activated:energy:regional-niso' } },
  regionalEnergyEskom: { key: 'seed-meta:energy:regional-eskom', maxStaleMin: 4320, firstPublicationMaxWaitMin: 1440, maxContentAgeMin: 10080, activationKey: 'seed-activated:energy:regional-eskom',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 9842, activationKey: 'seed-activated:energy:regional-eskom' } },
  regionalEnergyCammesa: { key: 'seed-meta:energy:regional-cammesa', maxStaleMin: 180, firstPublicationMaxWaitMin: 180, maxContentAgeMin: 720, activationKey: 'seed-activated:energy:regional-cammesa',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 9842, activationKey: 'seed-activated:energy:regional-cammesa' } },
  regionalEnergyGse: { key: 'seed-meta:energy:regional-gse', maxStaleMin: 4320, firstPublicationMaxWaitMin: 1440, maxContentAgeMin: 129600, activationKey: 'seed-activated:energy:regional-gse',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 9842, activationKey: 'seed-activated:energy:regional-gse' } },
  regionalEnergyOns: { key: 'seed-meta:energy:regional-ons', maxStaleMin: 2160, firstPublicationMaxWaitMin: 1440, maxContentAgeMin: 7200, activationKey: 'seed-activated:energy:regional-ons',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 9842, activationKey: 'seed-activated:energy:regional-ons' } },
  regionalEnergyAnp: { key: 'seed-meta:energy:regional-anp', maxStaleMin: 4320, firstPublicationMaxWaitMin: 1440, maxContentAgeMin: 172800, activationKey: 'seed-activated:energy:regional-anp',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 9842, activationKey: 'seed-activated:energy:regional-anp' } },
  // EVN usually skips the Saturday post and publishes the Friday and Saturday
  // bulletins together on Sunday, so Thursday's bulletin stays newest until
  // then. 96h runs from Thursday 00:00Z to Monday 00:00Z (#11969).
  regionalEnergyEvn: { key: 'seed-meta:energy:regional-evn', maxStaleMin: 1080, firstPublicationMaxWaitMin: 1080, maxContentAgeMin: 5760, activationKey: 'seed-activated:energy:regional-evn',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 9893, activationKey: 'seed-activated:energy:regional-evn' } },
  regionalEnergyKorem: { key: 'seed-meta:energy:regional-korem', maxStaleMin: 1080, firstPublicationMaxWaitMin: 1080, maxContentAgeMin: 4320, activationKey: 'seed-activated:energy:regional-korem',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 9893, activationKey: 'seed-activated:energy:regional-korem' } },
  regionalEnergyCoes: { key: 'seed-meta:energy:regional-coes', maxStaleMin: 180, firstPublicationMaxWaitMin: 180, maxContentAgeMin: 360, activationKey: 'seed-activated:energy:regional-coes',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 9893, activationKey: 'seed-activated:energy:regional-coes' } },
  regionalEnergyIccc: { key: 'seed-meta:energy:regional-iccc', maxStaleMin: 2160, firstPublicationMaxWaitMin: 1440, maxContentAgeMin: 64800, activationKey: 'seed-activated:energy:regional-iccc',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 9893, activationKey: 'seed-activated:energy:regional-iccc' } },
  regionalEnergyFccc: { key: 'seed-meta:energy:regional-fccc', maxStaleMin: 2160, firstPublicationMaxWaitMin: 1440, maxContentAgeMin: 64800, activationKey: 'seed-activated:energy:regional-fccc',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 9893, activationKey: 'seed-activated:energy:regional-fccc' } },
  regionalEnergyMem: { key: 'seed-meta:energy:regional-mem', maxStaleMin: 2160, firstPublicationMaxWaitMin: 1440, maxContentAgeMin: 30240, activationKey: 'seed-activated:energy:regional-mem',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 9893, activationKey: 'seed-activated:energy:regional-mem' } },
  regionalEnergyQatarenergy: { key: 'seed-meta:energy:regional-qatarenergy', maxStaleMin: 2160, firstPublicationMaxWaitMin: 1440, maxContentAgeMin: 100800, activationKey: 'seed-activated:energy:regional-qatarenergy',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 10051, activationKey: 'seed-activated:energy:regional-qatarenergy' } },
  regionalEnergyErb: { key: 'seed-meta:energy:regional-erb', maxStaleMin: 2160, firstPublicationMaxWaitMin: 1440, maxContentAgeMin: 64800, activationKey: 'seed-activated:energy:regional-erb',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 10051, activationKey: 'seed-activated:energy:regional-erb' } },
  regionalEnergyNpa: { key: 'seed-meta:energy:regional-npa', maxStaleMin: 2160, firstPublicationMaxWaitMin: 1440, maxContentAgeMin: 64800, activationKey: 'seed-activated:energy:regional-npa',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 10051, activationKey: 'seed-activated:energy:regional-npa' } },
  regionalEnergySonabhy: { key: 'seed-meta:energy:regional-sonabhy', maxStaleMin: 4320, firstPublicationMaxWaitMin: 1440, maxContentAgeMin: 576000, activationKey: 'seed-activated:energy:regional-sonabhy',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 10051, activationKey: 'seed-activated:energy:regional-sonabhy' } },
  regionalEnergyZera: { key: 'seed-meta:energy:regional-zera', maxStaleMin: 2160, firstPublicationMaxWaitMin: 1440, maxContentAgeMin: 64800, activationKey: 'seed-activated:energy:regional-zera',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 10051, activationKey: 'seed-activated:energy:regional-zera' } },
  // Weekly DOE bulletin: 21 days covers a late bulletin after one missed week (#11982).
  regionalEnergyDoe: { key: 'seed-meta:energy:regional-doe', maxStaleMin: 2160, firstPublicationMaxWaitMin: 1440, maxContentAgeMin: 30240, activationKey: 'seed-activated:energy:regional-doe',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 10051, activationKey: 'seed-activated:energy:regional-doe' } },
  regionalEnergyAnptl: { key: 'seed-meta:energy:regional-anptl', maxStaleMin: 4320, firstPublicationMaxWaitMin: 1440, maxContentAgeMin: 129600, activationKey: 'seed-activated:energy:regional-anptl',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 10051, activationKey: 'seed-activated:energy:regional-anptl' } },
  regionalEnergyCreg: { key: 'seed-meta:energy:regional-creg', maxStaleMin: 2160, firstPublicationMaxWaitMin: 1440, maxContentAgeMin: 64800, activationKey: 'seed-activated:energy:regional-creg',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 10051, activationKey: 'seed-activated:energy:regional-creg' } },
  regionalEnergyUrsea: { key: 'seed-meta:energy:regional-ursea', maxStaleMin: 2160, firstPublicationMaxWaitMin: 1440, maxContentAgeMin: 64800, activationKey: 'seed-activated:energy:regional-ursea',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 10051, activationKey: 'seed-activated:energy:regional-ursea' } },
  regionalEnergyFuelwatch: { key: 'seed-meta:energy:regional-fuelwatch', maxStaleMin: 2160, firstPublicationMaxWaitMin: 1440, maxContentAgeMin: 5760, activationKey: 'seed-activated:energy:regional-fuelwatch',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 10838, activationKey: 'seed-activated:energy:regional-fuelwatch' } },
  regionalEnergyOil111: { key: 'seed-meta:energy:regional-oil111', maxStaleMin: 4320, firstPublicationMaxWaitMin: 1440, maxContentAgeMin: 30240, activationKey: 'seed-activated:energy:regional-oil111',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 10113, activationKey: 'seed-activated:energy:regional-oil111' } },
  regionalEnergyEms: { key: 'seed-meta:energy:regional-ems', maxStaleMin: 180, firstPublicationMaxWaitMin: 1440, maxContentAgeMin: 4320, activationKey: 'seed-activated:energy:regional-ems',
    // EMS publishes one part (today's hours or the consolidated day) when the other fails. Hourly runs: the third
    // in a row warns within the 180 minutes a fully failed feed gets.
    sourceFailure: { warnAfterConsecutive: 3, failureCodePattern: /^EMS_(?:LIVE|REALISED)_FAILED$/ },
    cutover: { mode: 'activation-marker', fromKey: null, issue: 10051, activationKey: 'seed-activated:energy:regional-ems' } },
  // NOS BiH actuals lagged nearly 12 hours overnight. Allow 15 hours for publication and polling (#11982).
  regionalEnergyNosbih: { key: 'seed-meta:energy:regional-nosbih', maxStaleMin: 180, firstPublicationMaxWaitMin: 1440, maxContentAgeMin: 900, activationKey: 'seed-activated:energy:regional-nosbih',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 10051, activationKey: 'seed-activated:energy:regional-nosbih' } },
  regionalEnergyMepso: { key: 'seed-meta:energy:regional-mepso', maxStaleMin: 1080, firstPublicationMaxWaitMin: 1440, maxContentAgeMin: 10080, activationKey: 'seed-activated:energy:regional-mepso',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 10051, activationKey: 'seed-activated:energy:regional-mepso' } },
  regionalEnergyOsinergmin: { key: 'seed-meta:energy:regional-osinergmin', maxStaleMin: 2160, firstPublicationMaxWaitMin: 1440, maxContentAgeMin: 20160, activationKey: 'seed-activated:energy:regional-osinergmin',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 11559, activationKey: 'seed-activated:energy:regional-osinergmin' } },
  regionalEnergyEppo: { key: 'seed-meta:energy:regional-eppo', maxStaleMin: 2160, firstPublicationMaxWaitMin: 1440, maxContentAgeMin: 30240, activationKey: 'seed-activated:energy:regional-eppo',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 12061, activationKey: 'seed-activated:energy:regional-eppo' } },
  // Weekly ANRE survey, published Wednesday 14:00 JST. Daily poll; 21 days covers one missed week (#12569).
  regionalEnergyAnre: { key: 'seed-meta:energy:regional-anre', maxStaleMin: 4320, firstPublicationMaxWaitMin: 1440, maxContentAgeMin: 30240, activationKey: 'seed-activated:energy:regional-anre',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 12569, activationKey: 'seed-activated:energy:regional-anre' } },
  cryptoSectors:        { key: 'seed-meta:market:crypto-sectors',             maxStaleMin: 120 }, // relay loop every ~30min; 120min = 2h = 4x interval
  ddosAttacks:          { key: 'seed-meta:cf:radar:ddos',                    maxStaleMin: 60 }, // seed-internet-outages publishes the payload before advancing this clock; outages cron ~15min; 60 = 4x interval
  economicStress:       { key: 'seed-meta:economic:stress-index',            maxStaleMin: 180 }, // computed in seed-economy afterPublish; cron ~1h; 180min = 3x interval
  marketImplications:   {
    key: 'seed-meta:intelligence:market-implications',
    maxStaleMin: 120, // LLM-generated in seed-forecasts; cron ~1h; 120min = 2x interval
    // The tail LLM stage misses regularly — an observed five-attempt window
    // produced three publications and two provider timeouts — while the cards
    // it publishes stay useful for hours. seed-forecasts holds `fetchedAt` at
    // the served vintage on a miss (so the 120min gate above still governs)
    // and records the streak here. Thresholds are sized to the SAME hourly
    // cadence as maxStaleMin: two consecutive misses is ~2h without a fresh
    // generation, and a failure with no follow-up attempt for 120min means
    // the stage stopped running at all. `warnWithoutSuccess` is deliberately
    // absent: the producer only records a streak when it has a served payload
    // to point at, which is itself proof of an earlier success, so the flag
    // could never fire here.
    synthesisFailure: {
      warnAfterConsecutive: 2,
      warnAfterAgeMin: 120,
      failureCodePattern: /^MARKET_IMPLICATIONS_(LLM_NO_RESPONSE|NO_PARSEABLE_CARDS|VALIDATION|UNKNOWN)$/,
    },
  },
  trafficAnomalies:     { key: 'seed-meta:cf:radar:traffic-anomalies',       maxStaleMin: 60 }, // seed-internet-outages publishes the payload before advancing this clock; ANOMALIES_TTL is co-pinned to exceed this gate (see the seeder)
  chokepointExposure:   { key: 'seed-meta:supply_chain:chokepoint-exposure', maxStaleMin: 2880 }, // daily cron; 2880min = 48h = 2x interval
  recoveryFiscalSpace:     { key: 'seed-meta:resilience:recovery:fiscal-space',     maxStaleMin: 129600 }, // monthly cron; 129600min = 90d = 3x interval (bumped from 86400/60d = 2x in PR #3669 for month-2 hiccup margin)
  recoveryReserveAdequacy: { key: 'seed-meta:resilience:recovery:reserve-adequacy', maxStaleMin: 86400 }, // monthly cron; 86400min = 60d = 2x interval
  recoveryExternalDebt:    { key: 'seed-meta:resilience:recovery:external-debt',    maxStaleMin: 86400 }, // monthly cron; 86400min = 60d = 2x interval
  recoveryImportHhi:       { key: 'seed-meta:resilience:recovery:import-hhi',       maxStaleMin: 50400 }, // monthly cron; 50400min = 35d catches missed import-HHI runs before stale country coverage lingers for 46d+
  // recoveryFuelStocks: probe removed (PR #3764). See STANDALONE_KEYS comment.
  recoveryReexportShare:   { key: 'seed-meta:resilience:recovery:reexport-share',   maxStaleMin: 86400 }, // monthly cron; 86400min = 60d = 2x interval
  recoverySovereignWealth: { key: 'seed-meta:resilience:recovery:sovereign-wealth', maxStaleMin: 86400 }, // monthly cron; 86400min = 60d = 2x interval
  // PR 1 v2 energy seeds — weekly cron (8d * 1440 = 11520min = 2x interval).
  // STRICT SEED_META (not ON_DEMAND): plan 2026-04-24-001 made /api/health
  // CRIT on absent/stale so operators see the Railway-bundle gap before
  // the flag flips. See the ON_DEMAND_KEYS "do not add back" note below.
  lowCarbonGeneration:     { key: 'seed-meta:resilience:low-carbon-generation',     maxStaleMin: 11520 },
  fossilElectricityShare:  { key: 'seed-meta:resilience:fossil-electricity-share',  maxStaleMin: 11520 },
  powerLosses:             { key: 'seed-meta:resilience:power-losses',              maxStaleMin: 11520 },
  // Education attainment — 8d budget. The bundle runs a DAILY Railway cron and
  // gates each member on its own intervalMs (7d here), so a failed attempt
  // retries on the next daily tick rather than a week later; 8d is the 7d
  // interval plus roughly one day of retry headroom, not "2x interval". The
  // budget alarms on the SEEDER being dead, not on the data being old —
  // content-age staleness is the seeder's own 48-month maxContentAgeMin.
  educationAttainment:     {
    key: 'seed-meta:resilience:education-attainment',
    maxStaleMin: 11520,
    minRankableRecordCount: EDUCATION_MIN_RANKABLE_RECORD_COUNT,
    // Pre-seed evidence per scripts/check-health-probe-cutovers.mts. #6450 shipped
    // the seeder but Railway refused the merge commit (its post-merge check suite
    // was red on two unrelated tests), so seed-bundle-macro ran an image without
    // the script and the probe could not be registered then. The service was
    // deployed to a green head on 2026-08-11 and this entry cites its first real
    // publish. See docs/methodology/education-flag-flip-runbook.md.
    cutover: {
      mode: 'preseed',
      fromKey: null,
      issue: 6452,
      verifiedAt: '2026-08-11T08:03:25.357Z',
      evidence: {
        platform: 'railway',
        service: 'seed-bundle-macro',
        probeKey: 'seed-meta:resilience:education-attainment',
        compactHealthStatus: 'OK',
        reference: 'https://github.com/koala73/worldmonitor/issues/6452#issuecomment-5252687464',
      },
    },
  },
  webcams:                 { key: 'seed-meta:webcam:cameras:geo',                   maxStaleMin: 1440 }, // seed-webcams writes 24h geo/meta keys plus a 30h active pointer; stale at 24h before the layer goes blank.
  // #5736 — history-ingest freshness per collector. `fetchedAt` here is the
  // last HEALTHY append (success, or a correctly-detected unconfigured run),
  // NEVER the last attempt, so a relay that rejects every chunk ages this out
  // while the collector's own seed-meta stays fresh. Budgets mirror each
  // collector's canonical maxStaleMin above — the hook runs once per successful
  // publish, so a tighter budget would alarm on the parent's cadence, not on
  // history. Keep in step with api/seed-health.js (intervalMin = maxStaleMin/2).
  intelHistoryIngestConflictAcled:       { key: 'seed-meta:intel-history:conflict:acled-intel',            maxStaleMin: 38 },  // mirrors acledIntel
  intelHistoryIngestMilitaryCrossStrait: { key: 'seed-meta:intel-history:military:cross-strait-activity',  maxStaleMin: 720 }, // mirrors crossStraitActivity
  intelHistoryIngestEnergyIntelligence:  { key: 'seed-meta:intel-history:energy:intelligence',             maxStaleMin: 720 }, // mirrors energyIntelligence
  // #11245 collectors. New probes, so each binds its activation marker (the
  // hook writes it on its first report, configured or not) to the owner issue.
  intelHistoryIngestConflictUcdp: {
    key: 'seed-meta:intel-history:conflict:ucdp-events', maxStaleMin: 720, // relay appends every 6h; one failed append must not read stale. The backup skips while canonical is fresh, so it does not cover a missed append.
    activationKey: 'seed-activated:intel-history:conflict:ucdp-events',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 11245, activationKey: 'seed-activated:intel-history:conflict:ucdp-events' },
  },
  intelHistoryIngestUnrestEvents: {
    key: 'seed-meta:intel-history:unrest:events', maxStaleMin: 120, // mirrors unrestEvents
    activationKey: 'seed-activated:intel-history:unrest:events',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 11245, activationKey: 'seed-activated:intel-history:unrest:events' },
  },
  intelHistoryIngestCyberThreats: {
    key: 'seed-meta:intel-history:cyber:threats', maxStaleMin: 240, // mirrors cyberThreats
    activationKey: 'seed-activated:intel-history:cyber:threats',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 11245, activationKey: 'seed-activated:intel-history:cyber:threats' },
  },
  intelHistoryIngestMaritimePortwatch: {
    key: 'seed-meta:intel-history:maritime:portwatch-disruptions', maxStaleMin: 150, // mirrors portwatchDisruptions
    activationKey: 'seed-activated:intel-history:maritime:portwatch-disruptions',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 11245, activationKey: 'seed-activated:intel-history:maritime:portwatch-disruptions' },
  },
  intelHistoryIngestNaturalEarthquakes: {
    key: 'seed-meta:intel-history:natural:earthquakes', maxStaleMin: 30, // mirrors earthquakes
    activationKey: 'seed-activated:intel-history:natural:earthquakes',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 11245, activationKey: 'seed-activated:intel-history:natural:earthquakes' },
  },
  intelHistoryIngestNaturalEvents: {
    key: 'seed-meta:intel-history:natural:events', maxStaleMin: 120, // mirrors naturalEvents
    activationKey: 'seed-activated:intel-history:natural:events',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 11245, activationKey: 'seed-activated:intel-history:natural:events' },
  },
  intelHistoryIngestAviationIntl: {
    key: 'seed-meta:intel-history:aviation:intl', maxStaleMin: 90, // mirrors intlDelays
    activationKey: 'seed-activated:intel-history:aviation:intl',
    cutover: { mode: 'activation-marker', fromKey: null, issue: 11245, activationKey: 'seed-activated:intel-history:aviation:intl' },
  },
  // Unofficial tsimobile.viarail.ca JSON. The source needs no credentials, so
  // fetch/shape failures write sourceState stale and surface as SEED_ERROR when
  // no last-good value exists. 15min cron; 45 = 3x cadence. EMPTY_DATA_OK makes
  // a pre-first-publish absence STALE_SEED (warn), not EMPTY (crit).
  viarailLive: {
    key: 'seed-meta:transit:viarail-live',
    maxStaleMin: 45,
    cutover: {
      mode: 'expiring-ack',
      fromKey: null,
      issue: 6615,
      status: 'STALE_SEED',
    },
  },
};

// consumer-prices-core publishes coverage for every currently enabled market.
// The Edge health registry cannot import the package YAML, so keep this small
// list synchronized with consumer-prices-core/configs/retailers/*.yaml. AE keeps
// its historical public health name; the other markets use explicit suffixes.
const CONSUMER_PRICE_HEALTH_MARKETS = Object.freeze(['ae', 'au', 'br', 'gb', 'in', 'sa', 'sg', 'us']);
const consumerPriceCoverageHealthName = (market) => (
  market === 'ae' ? 'consumerPricesCoverage' : `consumerPricesCoverage${market.toUpperCase()}`
);
for (const market of CONSUMER_PRICE_HEALTH_MARKETS) {
  if (market === 'ae') continue;
  const name = consumerPriceCoverageHealthName(market);
  BOOTSTRAP_KEYS[name] = `consumer-prices:coverage:${market}`;
  SEED_META[name] = {
    key: `seed-meta:consumer-prices:coverage:${market}`,
    maxStaleMin: 1500,
    minSuccessRate: 0.5,
    requireCoverage: true,
  };
}

// Middle East strike feed: when disabled (default), the relay producer does
// not run, so drop the key from all health classification; otherwise it would
// raise STALE_SEED or EMPTY for a feed that is off by design. Re-enabling restores both.
if (!IRAN_EVENTS_ENABLED) {
  delete BOOTSTRAP_KEYS.iranEvents;
  delete SEED_META.iranEvents;
  delete STANDALONE_KEYS.strikePressure;
  delete SEED_META.strikePressure;
  delete STANDALONE_KEYS.strikePressureV2;
  delete SEED_META.strikePressureV2;
}

// Sources whose content is a scheduled government release (food-price sheets
// from ministries, statistics offices and FAO/FEWS NET). These publishers run
// days or weeks late without anything being broken on our side, so a
// STALE_CONTENT incident waits GOVERNMENT_RELEASE_INCIDENT_GRACE_MIN past the
// content limit before it goes to Sentry (WORLDMONITOR-1DQ). Health status and
// the panel's stale label still change at the limit itself.
const GOVERNMENT_RELEASE_KEYS = new Set(
  Object.entries(SEED_META)
    .filter(([, meta]) => meta.key.startsWith('seed-meta:economic:food-prices-'))
    .map(([name]) => name),
);
const GOVERNMENT_RELEASE_INCIDENT_GRACE_MIN = 30 * 24 * 60;

// Standalone keys that are populated on-demand by RPC handlers (not seeds).
// Empty = WARN not CRIT since they only exist after first request.
//
// POLICY (2026-05-01): If the seed-meta key feeds a panel that renders on the
// DEFAULT homepage layout (`enabled: true, priority: 1` in src/config/panels.ts
// or per-variant equivalents), it MUST NOT be in this set. ON_DEMAND softens
// EMPTY to WARN, which is correct ONLY when data is genuinely populated lazily
// after a user action (premium RPC caches that warm on click, intermediate
// seed-to-seed pipeline keys, relay heartbeats, click-warmed lookups). For a
// homepage panel, chronic absence is a real outage and deserves CRIT — softening
// it masks production breakage behind an OK summary.
//
// Specific incident that motivated this policy: marketImplications (homepage
// panel, default-enabled in panels.ts:114) sat at age=988 max=120 (8.2× the
// staleness budget) for 16+ hours while the LLM provider returned HTTP 402 on
// every cron run. /api/health stayed onDemandWarn=1 instead of crit, so the
// chronic outage went undetected until a user noticed the panel was stuck on
// "Loading...". Removed marketImplications below.
const ON_DEMAND_KEYS = new Set([
  'gridDisruptionClock',
  'ukraineAlerts',
  'newsCrossWordingMatcher',
  'comtradeBilateralHs4Ext',
  'foodPricesPihps', 'foodPricesPbs', 'foodPricesDa', 'foodPricesCbsl',
  'foodPricesSniim', 'foodPricesGiews', 'foodPricesOnagri',
  'foodPricesNabc',
  'foodPricesNsckg',
  'foodPricesStatkz',
  'foodPricesStatuz',
  'foodPricesMaga',
  'foodPricesOcpv',
  'foodPricesSima',
  'foodPricesMit',
  'foodPricesUcda',
  'foodPricesAmman',
  'foodPricesMadr',
  'foodPricesNsomn',
  'foodPricesFewssd', 'foodPricesFewsss', 'foodPricesFewsye', 'foodPricesFewsht',
  'foodPricesTwmoa', 'foodPricesGeostat', 'foodPricesPricecatcher', 'foodPricesMcba',
  'foodPricesCso', 'foodPricesStatec', 'foodPricesFoagfruit', 'foodPricesFoagegg', 'foodPricesFoagmilk',
  'foodPricesCsblv', 'foodPricesMakstat', 'foodPricesOdepa', 'foodPricesStatcan', 'foodPricesIbge', 'foodPricesInsee', 'foodPricesMic',
  'regionalEnergyPgcb',
  'regionalEnergyPetrobangla',
  'regionalEnergyNiso',
  'regionalEnergyEskom',
  'regionalEnergyCammesa',
  'regionalEnergyGse',
  'regionalEnergyOns',
  'regionalEnergyAnp',
  'regionalEnergyEvn',
  'regionalEnergyKorem',
  'regionalEnergyCoes',
  'regionalEnergyIccc',
  'regionalEnergyFccc',
  'regionalEnergyMem',
  'regionalEnergyQatarenergy',
  'regionalEnergyErb',
  'regionalEnergyNpa',
  'regionalEnergySonabhy',
  'regionalEnergyZera',
  'regionalEnergyDoe',
  'regionalEnergyAnptl',
  'regionalEnergyCreg',
  'regionalEnergyUrsea',
  'regionalEnergyFuelwatch',
  'regionalEnergyOil111',
  'regionalEnergyEms',
  'regionalEnergyNosbih',
  'regionalEnergyMepso',
  'regionalEnergyOsinergmin',
  'regionalEnergyEppo',
  'regionalEnergyAnre',
  // New ICESat-2 probe: absent before the first daily climate bundle run. firstPublicationMaxWaitMin
  // bounds the grace to one day; seed-activated:climate:reservoir-levels revokes it.
  'reservoirLevels',
  // New Treasury re-anchor probe: absent before the first macro run after deploy. firstPublicationMaxWaitMin
  // bounds the grace to one day; seed-activated:economic:national-debt-treasury revokes it.
  'nationalDebtTreasury',
  // New imaging catalog: absent before the climate bundle's first run after deploy.
  'orbitalCatalog',
  'orbitalSites',
  'orbitalWaterExtent',

  'globalTendersColombiaSecop',
  'globalTendersKenyaPpip',
  'globalTendersSouthAfricaEtenders',
  'globalTendersChileMercadoPublico',
  'globalTendersBrazilPncp',
  'globalTendersUkraineProzorro',
  'globalTendersBulgariaEop',
  'globalTendersLatviaIub',
  'globalTendersPolandBzp',
  'globalTendersPakistanPpra',
  'globalTendersPakistanEpads',
  'globalTendersGeorgiaSpa',
  'globalTendersArmeniaArmeps',
  'globalTendersAlbaniaApp',
  'globalTendersDominicanRepublicDgcp',
  'globalTendersMalaysiaMyprocurement',
  'publicSafetyIncidents',
  'ukmtoIncidents',
  'cyberIncidents',
  'euPublicSafetyReports',
  'hormuzMonitor',
  'openDataChokepoints',
  // Deployment-order bridge: Vercel can ship this reader before Railway's
  // hourly bundle publishes the first summary. The seeder writes a durable
  // activation marker after its first successful publish; after that, a
  // missing/stale summary is strict forever.
  'chinaCoverage',
  // Deployment-order bridge (#9509): Vercel can ship the summary readers before
  // seed-fire-detections' next 10-minute tick writes the key. The seeder SETs
  // the durable marker on every successful publish; strict from then on.
  'wildfiresSummary',
  // Deployment-order bridge (#12132): Vercel can ship the reader before the
  // next 6h UCDP tick writes the country-months key. Both UCDP writers SET the
  // durable marker on every successful publish; strict from then on.
  'ucdpCountryMonths',
  // Deployment-order bridge. The worker writes a permanent activation marker
  // on its first healthy loop report; absence becomes strict immediately after.
  'companyMonitoringWorker',
  // Deployment-order bridge (#9217): this reader ships before the
  // shipping-webhook-worker Railway service is provisioned. The worker SETs the
  // durable marker on its first tick that reads the score feed; strict from then on.
  'shippingWebhookWorker',
  'sanctionsChanges',
  // Same deployment-order bridge as chinaCoverage: Vercel can ship this reader
  // before seed-bundle-macro's next 08:00 UTC tick publishes the first CBR
  // table, and the every-15-minute freshness monitor would otherwise report an
  // unactionable EMPTY/CRIT for up to a day. seed-cbr-rates.mjs SETs the durable
  // marker after its first successful publish; from then on it is strict forever.
  'cbrRates',
  // Same bridge: the reader ships before the seed-media-framing Railway service
  // exists. seed-media-framing.mjs SETs the marker after its first publish.
  'mediaFraming',
  // Same bridge: the reader ships before the seed-ioda-connectivity Railway
  // service exists. seed-ioda-connectivity.mjs SETs the marker after its first publish.
  'iodaConnectivity',
  // Same bridge for IOM DTM: the reader ships before seed-bundle-health's next
  // daily tick publishes. seed-dtm-displacement.mjs SETs the marker after its
  // first successful publish.
  'dtmDisplacement',
  // Same bridge for the IDMC IDU events (seed-idmc-idu-displacement.mjs).
  'idmcIduDisplacement',
  // Same bridge for the oil trade series: the reader ships before the energy
  // bundle's first tick publishes. seed-oil-trade-series.mjs SETs the marker.
  'oilTradeSeries',
  // Same bridge for the UNHCR cross-border movements (#9023).
  // Deploy-before-first-tick bridge for the weekly capital-flows seed (#9394).
  'capitalFlows',
  'crossBorderArrivals', 'borderUk', 'borderCbp', 'borderFrontex', 'borderPanama',
  // Same deploy-before-first-tick bridge as cbrRates for the two Canada
  // national-statistics seeders: bocValet (#6616) and statcanWds (#6676).
  // Softening lifts once the durable activation marker exists.
  'bocValet',
  'statcanWds',
  // Deployment-order bridge (#8545): this reader ships before the
  // seed-live-video-resolved Railway service is provisioned. The seeder SETs the
  // durable marker after its first successful publish; strict from then on.
  'liveVideoResolved',
  // Same bridge (#9722): the nowcast reader ships before the
  // seed-no2-activity Railway service is provisioned.
  'no2Activity',
  // #8480. The macro bundle can ship the reader before the tail sections
  // publish. Each marker is written after the first successful publish.
  'usCpiMonthly',
  'usTreasuryParYield',
  // #8485. Same deploy-before-first-tick bridge for the US rate basket.
  'usInterestRates',
  // #8538. Same bridge for the four worldwide CPI sources: the reader ships
  // with the world CPI endpoint before the macro-bundle tail sections run.
  'worldCpiImf',
  'worldCpiEurostat',
  'worldCpiEstat',
  'worldCpiAbs',
  // Same bridge for the DOSM SITC trade reader, which ships before the macro
  // bundle's tail section first publishes.
  'sitcTradeMy',
  // Scheduled Toronto CAD producer deployment bridges. Each seeder writes a
  // permanent marker after its first successful canonical publish; health is
  // strict from that point onward.
  'torontoTfs',
  'torontoTps',
  // Scheduled country-index projection. The marker is written only after the
  // projection and its seed metadata publish successfully.
  'predictionCountryMarkets',
  'cveReference',
  // Per-country GDELT article index (#7748). The 15-minute materializer
  // writes the marker after the index and its seed-meta publish; absence is
  // pending until that first tick and strict afterward.
  'gdeltCountryArticles',
  'gdeltDyadTension',
  'gdeltCountryEvents',
  // Written by scripts/seed-tension-evidence.mjs after each publish.
  'tensionEvidence',
  // Relay strike-pressure tally: the marker is written after its first healthy publish.
  'strikePressure',
  'strikePressureV2',
  // Relay digest warm cycle: the marker is written after its first healthy cycle.
  'newsDigestWarmRelayHeartbeat',
  // Scheduled producer. The marker is written only after a successful
  // publish of the canonical snapshot. Before that first publish, absence is
  // pending activation; after it, missing or stale data is strict.
  'physicalPremiums',
  'physicalDivergence',
  // US HTS chapter 99 duty index: pending until seed-supply-chain-trade's
  // first catalog publish writes the marker, strict afterward.
  'usHtsDuties',
  // Five-factor scorecard (#6441). Vercel can ship this probe before the
  // Railway resilience bundle publishes the first daily cohort. The seeder
  // writes a permanent marker in the same EVAL as that first successful
  // cohort; absence is pending until then and strict afterward.
  'scorecardFiveFactor',
  // Daily commodity-vulnerability producer. One durable cohort marker bridges
  // the Edge reader deploy to the first Railway publish; both projections are
  // strict forever after the marker exists.
  'supplyVulnerability',
  'supplyChokepointDependencies',
  'riskScoresLive',
  'usniFleetStale', 'positiveEventsLive',
  'bisPolicy', 'bisExchange', 'bisCredit',
  // bisDsr/bisPropertyResidential/bisPropertyCommercial have dedicated SEED_META
  // entries (seed-bis-extended.mjs), so they are not on-demand.
  // shippingRates is a scheduled 6h producer and FAST bootstrap key;
  // absence must be EMPTY/CRIT rather than on-demand.
  'macroSignals', 'chokepoints', 'minerals', 'giving',
  'cyberThreatsRpc', 'militaryBases', 'displacement',
  // militaryBases keeps the existing standalone pointer check. Its seed-meta
  // supplies strict freshness and integrity verdicts once that pointer exists;
  // an absent pointer remains the existing EMPTY_ON_DEMAND warning.
  'corridorrisk', // intermediate key; data flows through transit-summaries:v1
  'serviceStatuses', // RPC-populated; seed-meta written on fresh fetch only, goes stale between visits
  // marketImplications removed 2026-05-01 — see policy block above. Homepage panel,
  // chronic LLM-provider failures must surface as CRIT.
  'simulationPackageLatest', // written by writeSimulationPackage after deep forecast runs; only present after first successful deep run
  'simulationOutcomeLatest', // written by writeSimulationOutcome after simulation runs; only present after first successful simulation
  // #4927 review P1: activation-gated on the operator adding UPSTASH_* as GH
  // Actions secrets — the publishers skip silently without them, so a
  // never-activated key must read as soft EMPTY_ON_DEMAND, not EMPTY/CRIT,
  // while the workflow stays green. On-demand softening is REVOKED once the
  // durable activation marker exists (see ACTIVATION_MARKERS): after the
  // first publish, missing data/meta is EMPTY/STALE_SEED like any other key.
  'newsFeedHealth',
  'imdCycloneMarine',
  'notamAirspace',
  'notamNmsClosures',
  'forecastCalibrationMap',
  'marketAlertLedger',
  'marketAlertScorecard',
  'intelligenceFindings',
  'newsRecallBenchmark',
  'resilienceRanking', // on-demand RPC cache populated after ranking requests; missing before first Pro use is expected
  'recoveryFiscalSpace', 'recoveryReserveAdequacy', 'recoveryExternalDebt',
  // NOTE (2026-04-24, plan 2026-04-24-001): the PR 1 v2 energy seeds
  // (`lowCarbonGeneration`, `fossilElectricityShare`, `powerLosses`)
  // are INTENTIONALLY NOT listed in ON_DEMAND_KEYS. They stay strict
  // SEED_META so `/api/health` returns CRIT (not WARN) when they are
  // absent — which is the alarm a future operator needs before flipping
  // `RESILIENCE_ENERGY_V2_ENABLED=true`. The scorer fails closed via
  // ResilienceConfigurationError if the flag flips before the seeds
  // populate (server/worldmonitor/resilience/v1/_dimension-scorers.ts
  // #scoreEnergy). Do NOT add these labels back to ON_DEMAND_KEYS
  // without revisiting that plan.
  'displacementPrev', // covered by cascade onto current-year displacement; empty most of the year
  // The archive starts empty on the deploy that introduces it and stays empty
  // until the first relay poll. Absence is therefore not a fault; a STOPPED
  // archive is, and that still reports STALE_SEED because on-demand softening
  // never covers a key that has data behind it (see classifyKey).
  'pizzintHistory',
  'airTrafficHistory', // empty until the relay's first ok point after deploy
  'airTrafficHistoryWingbits', // empty until the relay's first ok Wingbits point after deploy
  'airTrafficDetector', // empty until the relay's first detector run after deploy
  'riskScoresHistory', // first fresh leader build atomically activates daily history
  'investigationsIndex', // activation-gated standalone investigations snapshot
  'ciiEconomicStress', // pending until the first economic publication
  'ciiStructuralPrior', // pending until the first complete prior publication
  'countryHistory',
  // #6070 retired six expired deployment-order bridges after live producer
  // verification. Future temporary softening needs an activation marker or an
  // enforced wall-clock expiry; a prose-only removal reminder is not a control.
  // #5736 deployment-order bridge, activation-gated like chinaCoverage: Vercel
  // ships this registry the moment the PR merges, but the record only exists
  // after the collector's next Railway tick (up to 6h for energy/intelligence).
  // Softening is revoked the instant the durable marker appears — after the
  // first report, an absent record is EMPTY and a stalled one is STALE_SEED.
  'intelHistoryIngestConflictAcled',
  'intelHistoryIngestMilitaryCrossStrait',
  'intelHistoryIngestEnergyIntelligence',
  'intelHistoryIngestConflictUcdp',
  'intelHistoryIngestUnrestEvents',
  'intelHistoryIngestCyberThreats',
  'intelHistoryIngestMaritimePortwatch',
  'intelHistoryIngestNaturalEarthquakes',
  'intelHistoryIngestNaturalEvents',
  'intelHistoryIngestAviationIntl',
  // #7012 TPS Open Data is on-demand. Absence before the first explicit fetch
  // is pending, not CRIT. GTA Update is not registered: writer disabled.
  'tpsMci',
  'tpsCallsAttended',
  'forecastProbabilityTrail',
  'forecastArchive',
  'readoutDigest',
]);

// Legacy broad empty-data exemptions. classifyKey uses this set in both the
// missing-key and zero-record branches, so entries here can be OK while fresh
// even when the data key has strlen=0. For producer-specific cases where the
// payload must exist but recordCount=0 is valid, add to ZERO_RECORD_DATA_OK_KEYS
// only.
// #4927 re-review P1: "has ever published" must survive the 7d seed-meta
// TTL — inferring activation from meta existence meant a publisher that ran
// once and died read as healthy pending-activation again after the meta
// expired. Publishers SET these markers with NO TTL on every successful
// publish; when the marker exists the key leaves ON_DEMAND softening and
// normal EMPTY/STALE_SEED rules apply.
const ACTIVATION_MARKERS = {
  gridDisruptionClock: SEED_META.gridDisruptionClock.activationKey,
  ukraineAlerts: SEED_META.ukraineAlerts.activationKey,
  newsCrossWordingMatcher: SEED_META.newsCrossWordingMatcher.activationKey,
  comtradeBilateralHs4Ext: SEED_META.comtradeBilateralHs4Ext.activationKey,
  regionalEnergyPgcb: SEED_META.regionalEnergyPgcb.activationKey,
  regionalEnergyPetrobangla: SEED_META.regionalEnergyPetrobangla.activationKey,
  regionalEnergyNiso: SEED_META.regionalEnergyNiso.activationKey,
  regionalEnergyEskom: SEED_META.regionalEnergyEskom.activationKey,
  regionalEnergyCammesa: SEED_META.regionalEnergyCammesa.activationKey,
  regionalEnergyGse: SEED_META.regionalEnergyGse.activationKey,
  regionalEnergyOns: SEED_META.regionalEnergyOns.activationKey,
  regionalEnergyAnp: SEED_META.regionalEnergyAnp.activationKey,
  regionalEnergyEvn: SEED_META.regionalEnergyEvn.activationKey,
  regionalEnergyKorem: SEED_META.regionalEnergyKorem.activationKey,
  regionalEnergyCoes: SEED_META.regionalEnergyCoes.activationKey,
  regionalEnergyIccc: SEED_META.regionalEnergyIccc.activationKey,
  regionalEnergyFccc: SEED_META.regionalEnergyFccc.activationKey,
  regionalEnergyMem: SEED_META.regionalEnergyMem.activationKey,
  regionalEnergyQatarenergy: SEED_META.regionalEnergyQatarenergy.activationKey,
  regionalEnergyErb: SEED_META.regionalEnergyErb.activationKey,
  regionalEnergyNpa: SEED_META.regionalEnergyNpa.activationKey,
  regionalEnergySonabhy: SEED_META.regionalEnergySonabhy.activationKey,
  regionalEnergyZera: SEED_META.regionalEnergyZera.activationKey,
  regionalEnergyDoe: SEED_META.regionalEnergyDoe.activationKey,
  regionalEnergyAnptl: SEED_META.regionalEnergyAnptl.activationKey,
  regionalEnergyCreg: SEED_META.regionalEnergyCreg.activationKey,
  regionalEnergyUrsea: SEED_META.regionalEnergyUrsea.activationKey,
  regionalEnergyFuelwatch: SEED_META.regionalEnergyFuelwatch.activationKey,
  regionalEnergyOil111: SEED_META.regionalEnergyOil111.activationKey,
  regionalEnergyEms: SEED_META.regionalEnergyEms.activationKey,
  regionalEnergyNosbih: SEED_META.regionalEnergyNosbih.activationKey,
  regionalEnergyMepso: SEED_META.regionalEnergyMepso.activationKey,
  regionalEnergyOsinergmin: SEED_META.regionalEnergyOsinergmin.activationKey,
  regionalEnergyEppo: SEED_META.regionalEnergyEppo.activationKey,
  regionalEnergyAnre: SEED_META.regionalEnergyAnre.activationKey,
  reservoirLevels: SEED_META.reservoirLevels.activationKey,
  nationalDebtTreasury: SEED_META.nationalDebtTreasury.activationKey,
  orbitalCatalog: SEED_META.orbitalCatalog.activationKey,
  orbitalSites: SEED_META.orbitalSites.activationKey,
  orbitalWaterExtent: SEED_META.orbitalWaterExtent.activationKey,

  globalTendersColombiaSecop: SEED_META.globalTendersColombiaSecop.activationKey,
  globalTendersKenyaPpip: SEED_META.globalTendersKenyaPpip.activationKey,
  globalTendersSouthAfricaEtenders: SEED_META.globalTendersSouthAfricaEtenders.activationKey,
  globalTendersChileMercadoPublico: SEED_META.globalTendersChileMercadoPublico.activationKey,
  globalTendersBrazilPncp: SEED_META.globalTendersBrazilPncp.activationKey,
  globalTendersUkraineProzorro: SEED_META.globalTendersUkraineProzorro.activationKey,
  globalTendersBulgariaEop: SEED_META.globalTendersBulgariaEop.activationKey,
  globalTendersLatviaIub: SEED_META.globalTendersLatviaIub.activationKey,
  globalTendersPolandBzp: SEED_META.globalTendersPolandBzp.activationKey,
  globalTendersPakistanPpra: SEED_META.globalTendersPakistanPpra.activationKey,
  globalTendersPakistanEpads: SEED_META.globalTendersPakistanEpads.activationKey,
  globalTendersGeorgiaSpa: SEED_META.globalTendersGeorgiaSpa.activationKey,
  globalTendersArmeniaArmeps: SEED_META.globalTendersArmeniaArmeps.activationKey,
  globalTendersAlbaniaApp: SEED_META.globalTendersAlbaniaApp.activationKey,
  globalTendersDominicanRepublicDgcp: SEED_META.globalTendersDominicanRepublicDgcp.activationKey,
  globalTendersMalaysiaMyprocurement: SEED_META.globalTendersMalaysiaMyprocurement.activationKey,
  publicSafetyIncidents: SEED_META.publicSafetyIncidents.activationKey,
  ukmtoIncidents: 'seed-activated:maritime:ukmto-incidents',
  cyberIncidents: SEED_META.cyberIncidents.activationKey,
  euPublicSafetyReports: SEED_META.euPublicSafetyReports.activationKey,
  hormuzMonitor: SEED_META.hormuzMonitor.activationKey,
  openDataChokepoints: SEED_META.openDataChokepoints.activationKey,
  chinaCoverage: 'seed-activated:health:china-coverage',
  // Written by the PizzINT archive's Lua (scripts/shared/pizzint-history.cjs).
  pizzintHistory: SEED_META.pizzintHistory.activationKey,
  // Written with the first ok point (scripts/shared/air-traffic-history.cjs).
  airTrafficHistory: SEED_META.airTrafficHistory.activationKey,
  airTrafficHistoryWingbits: SEED_META.airTrafficHistoryWingbits.activationKey,
  airTrafficDetector: SEED_META.airTrafficDetector.activationKey,
  riskScoresHistory: SEED_META.riskScoresHistory.activationKey,
  ciiStructuralPrior: SEED_META.ciiStructuralPrior.activationKey,
  ciiEconomicStress: SEED_META.ciiEconomicStress.activationKey,
  countryHistory: SEED_META.countryHistory.activationKey,
  companyMonitoringWorker: 'seed-activated:company-monitoring:worker',
  shippingWebhookWorker: SEED_META.shippingWebhookWorker.activationKey,
  sanctionsChanges: SEED_META.sanctionsChanges.activationKey,
  // Written by scripts/seed-cbr-rates.mjs (CBR_ACTIVATION_KEY) in runSeed's
  // afterPublish hook, so it exists only once a real table has been published.
  cbrRates: 'seed-activated:economic:cbr-rates',
  mediaFraming: SEED_META.mediaFraming.activationKey,
  iodaConnectivity: SEED_META.iodaConnectivity.activationKey,
  // Written by scripts/seed-dtm-displacement.mjs in runSeed's afterPublish hook.
  dtmDisplacement: SEED_META.dtmDisplacement.activationKey,
  // Written by scripts/seed-idmc-idu-displacement.mjs in runSeed's afterPublish hook.
  idmcIduDisplacement: SEED_META.idmcIduDisplacement.activationKey,
  // Written by scripts/seed-oil-trade-series.mjs in runSeed's afterPublish hook.
  oilTradeSeries: SEED_META.oilTradeSeries.activationKey,
  // Written by scripts/seed-cross-border-arrivals.mjs in runSeed's afterPublish hook.
  crossBorderArrivals: SEED_META.crossBorderArrivals.activationKey,
  borderUk: SEED_META.borderUk.activationKey,
  borderCbp: SEED_META.borderCbp.activationKey,
  borderFrontex: SEED_META.borderFrontex.activationKey,
  borderPanama: SEED_META.borderPanama.activationKey,
  // Written by scripts/seed-capital-flows.mjs in runSeed's afterPublish hook.
  capitalFlows: SEED_META.capitalFlows.activationKey,
  bocValet: 'seed-activated:economic:boc-valet',
  statcanWds: 'seed-activated:economic:statcan-wds',
  // Written by scripts/seed-live-video-resolved.mjs in runSeed's afterPublish hook.
  liveVideoResolved: SEED_META.liveVideoResolved.activationKey,
  // Written atomically with the dataset by scripts/seed-no2-activity.mjs.
  no2Activity: SEED_META.no2Activity.activationKey,
  // Written by scripts/seed-fire-detections.mjs in runSeed's afterFreshness hook,
  // after the summary extra key and the canonical seed-meta (#9509).
  wildfiresSummary: SEED_META.wildfiresSummary.activationKey,
  // Written by both UCDP writers (ais-relay.cjs, seed-ucdp-events.mjs) after
  // publishing conflict:ucdp-country-months:v1 and its seed-meta (#12132).
  ucdpCountryMonths: SEED_META.ucdpCountryMonths.activationKey,
  usCpiMonthly: SEED_META.usCpiMonthly.activationKey,
  usTreasuryParYield: SEED_META.usTreasuryParYield.activationKey,
  usInterestRates: SEED_META.usInterestRates.activationKey,
  worldCpiImf: SEED_META.worldCpiImf.activationKey,
  worldCpiEurostat: SEED_META.worldCpiEurostat.activationKey,
  worldCpiEstat: SEED_META.worldCpiEstat.activationKey,
  worldCpiAbs: SEED_META.worldCpiAbs.activationKey,
  sitcTradeMy: SEED_META.sitcTradeMy.activationKey,
  foodPricesPihps: SEED_META.foodPricesPihps.activationKey,
  foodPricesPbs: SEED_META.foodPricesPbs.activationKey,
  foodPricesDa: SEED_META.foodPricesDa.activationKey,
  foodPricesCbsl: SEED_META.foodPricesCbsl.activationKey,
  foodPricesSniim: SEED_META.foodPricesSniim.activationKey,
  foodPricesGiews: SEED_META.foodPricesGiews.activationKey,
  foodPricesOnagri: SEED_META.foodPricesOnagri.activationKey,
  foodPricesNabc: SEED_META.foodPricesNabc.activationKey,
  foodPricesNsckg: SEED_META.foodPricesNsckg.activationKey,
  foodPricesStatkz: SEED_META.foodPricesStatkz.activationKey,
  foodPricesStatuz: SEED_META.foodPricesStatuz.activationKey,
  foodPricesMaga: SEED_META.foodPricesMaga.activationKey,
  foodPricesOcpv: SEED_META.foodPricesOcpv.activationKey,
  foodPricesSima: SEED_META.foodPricesSima.activationKey,
  foodPricesMit: SEED_META.foodPricesMit.activationKey,
  foodPricesUcda: SEED_META.foodPricesUcda.activationKey,
  foodPricesAmman: SEED_META.foodPricesAmman.activationKey,
  foodPricesMadr: SEED_META.foodPricesMadr.activationKey,
  foodPricesNsomn: SEED_META.foodPricesNsomn.activationKey,
  foodPricesFewssd: SEED_META.foodPricesFewssd.activationKey,
  foodPricesFewsss: SEED_META.foodPricesFewsss.activationKey,
  foodPricesFewsye: SEED_META.foodPricesFewsye.activationKey,
  foodPricesFewsht: SEED_META.foodPricesFewsht.activationKey,
  foodPricesTwmoa: SEED_META.foodPricesTwmoa.activationKey,
  foodPricesGeostat: SEED_META.foodPricesGeostat.activationKey,
  foodPricesPricecatcher: SEED_META.foodPricesPricecatcher.activationKey,
  foodPricesMcba: SEED_META.foodPricesMcba.activationKey,
  foodPricesCso: SEED_META.foodPricesCso.activationKey,
  foodPricesStatec: SEED_META.foodPricesStatec.activationKey,
  foodPricesFoagfruit: SEED_META.foodPricesFoagfruit.activationKey,
  foodPricesFoagegg: SEED_META.foodPricesFoagegg.activationKey,
  foodPricesFoagmilk: SEED_META.foodPricesFoagmilk.activationKey,
  foodPricesCsblv: SEED_META.foodPricesCsblv.activationKey,
  foodPricesMakstat: SEED_META.foodPricesMakstat.activationKey,
  foodPricesOdepa: SEED_META.foodPricesOdepa.activationKey,
  foodPricesStatcan: SEED_META.foodPricesStatcan.activationKey,
  foodPricesIbge: SEED_META.foodPricesIbge.activationKey,
  foodPricesInsee: SEED_META.foodPricesInsee.activationKey,
  foodPricesMic: SEED_META.foodPricesMic.activationKey,

  torontoTfs: SEED_META.torontoTfs.activationKey,
  torontoTps: SEED_META.torontoTps.activationKey,
  predictionCountryMarkets: SEED_META.predictionCountryMarkets.activationKey,
  cveReference: SEED_META.cveReference.activationKey,
  // Written by scripts/seed-gdelt-bulk-materializer.mjs after the per-country
  // article index publishes with its seed-meta (#7748).
  gdeltCountryArticles: SEED_META.gdeltCountryArticles.activationKey,
  gdeltDyadTension: SEED_META.gdeltDyadTension.activationKey,
  tensionEvidence: SEED_META.tensionEvidence.activationKey,
  gdeltCountryEvents: SEED_META.gdeltCountryEvents.activationKey,
  // Written by scripts/ais-relay.cjs after the first healthy strike-pressure publish.
  strikePressure: 'seed-activated:conflict:strike-pressure',
  // A literal like strikePressure: the IRAN_EVENTS_ENABLED gate above deletes its SEED_META entry.
  strikePressureV2: 'seed-activated:conflict:strike-pressure:v2',
  // Written by scripts/ais-relay.cjs after the first healthy digest warm cycle.
  newsDigestWarmRelayHeartbeat: SEED_META.newsDigestWarmRelayHeartbeat.activationKey,
  physicalPremiums: SEED_META.physicalPremiums.activationKey,
  // Written by publishUsHtsIndex in scripts/seed-supply-chain-trade.mjs.
  usHtsDuties: SEED_META.usHtsDuties.activationKey,
  physicalDivergence: SEED_META.physicalDivergence.activationKey,
  scorecardFiveFactor: SEED_META.scorecardFiveFactor.activationKey,
  imdCycloneMarine: SEED_META.imdCycloneMarine.activationKey,
  notamAirspace: SEED_META.notamAirspace.activationKey,
  notamNmsClosures: SEED_META.notamNmsClosures.activationKey,
  forecastCalibrationMap: SEED_META.forecastCalibrationMap.activationKey,
  intelligenceFindings: SEED_META.intelligenceFindings.activationKey,
  forecastProbabilityTrail: SEED_META.forecastProbabilityTrail.activationKey,
  forecastArchive: SEED_META.forecastArchive.activationKey,
  readoutDigest: SEED_META.readoutDigest.activationKey,
  marketAlertLedger: SEED_META.marketAlertLedger.activationKey,
  marketAlertScorecard: SEED_META.marketAlertScorecard.activationKey,
  supplyVulnerability: SEED_META.supplyVulnerability.activationKey,
  supplyChokepointDependencies: SEED_META.supplyChokepointDependencies.activationKey,
  newsFeedHealth: 'seed-activated:news:feed-health',
  newsRecallBenchmark: 'seed-activated:news:recall-benchmark',
  // Written by scripts/_seed-history.mjs on every ingest-health report,
  // including an `unconfigured` one — "the hook ran" is the activation signal,
  // not "the relay answered". See historyIngestActivationKey there.
  intelHistoryIngestConflictAcled: 'seed-activated:intel-history:conflict:acled-intel',
  intelHistoryIngestMilitaryCrossStrait: 'seed-activated:intel-history:military:cross-strait-activity',
  intelHistoryIngestEnergyIntelligence: 'seed-activated:intel-history:energy:intelligence',
  intelHistoryIngestConflictUcdp: 'seed-activated:intel-history:conflict:ucdp-events',
  intelHistoryIngestUnrestEvents: 'seed-activated:intel-history:unrest:events',
  intelHistoryIngestCyberThreats: 'seed-activated:intel-history:cyber:threats',
  intelHistoryIngestMaritimePortwatch: 'seed-activated:intel-history:maritime:portwatch-disruptions',
  intelHistoryIngestNaturalEarthquakes: 'seed-activated:intel-history:natural:earthquakes',
  intelHistoryIngestNaturalEvents: 'seed-activated:intel-history:natural:events',
  intelHistoryIngestAviationIntl: 'seed-activated:intel-history:aviation:intl',
  // #6060 deployment-order softening. This Edge function redeploys within
  // minutes of merge; the producer is a 12h Railway cron. The marker is written
  // on the first run that publishes a contentFreshness block, so "the producer
  // has never shipped this field" reads as pending rather than as a fault —
  // while a block that DISAPPEARS after activation still fails closed.
  portwatchContentFreshness: PORTWATCH_CONTENT_FRESHNESS_ACTIVATION_KEY,
  // Written without a TTL by scripts/seed-fred-rates.mjs only after runSeed
  // successfully publishes the version-1 canonical batch. The marker makes
  // first publication one-way: a later disappearance is strict forever.
  fredRatesSeeder: 'seed-activated:economic:fred-rates:v1',
  investigationsIndex: SEED_META.investigationsIndex.activationKey,
};

// #6182 — the terminal failure class behind a partial market's counts.
//
// The vocabulary is per-producer and CLOSED, like every other code health
// echoes back to operators: anything outside this list is dropped rather than
// relayed. Keep in lockstep with COVERAGE_FAILURE_REASONS in
// consumer-prices-core/src/jobs/scrape-coverage.ts; tests/consumer-prices-
// coverage-contract.test.mjs pins the two together.
export const COVERAGE_FAILURE_REASONS = Object.freeze([
  'provider-cooldown',
  'provider-error',
  'source-http-error',
  'missing-price',
  'price-evidence-missing',
  'quantity-as-price',
  'currency-mismatch',
  'title-mismatch',
  'validator-rejected',
  'parsed-zero-products',
  'pin-validator-rejected',
  'match-admission-persist-failed',
  'unknown-error',
]);

// Counts must be whole and positive: the map is a breakdown of errorsCount, so
// a fractional or negative entry is producer drift, not a diagnostic.
function sanitizeCoverageFailureReasons(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const clean = {};
  for (const reason of COVERAGE_FAILURE_REASONS) {
    const count = Number(raw[reason]);
    if (Number.isSafeInteger(count) && count > 0) clean[reason] = count;
  }
  return clean;
}

// Read the lease even on hits so a lease read error still fails this slot.
// A former owner may read a deadline but cannot start a new window.
const HEALTH_ROLLOUT_DEADLINE_SCRIPT = [
  "local owner = redis.call('get', KEYS[1])",
  "return redis.call('get', KEYS[2]) or",
  "  (owner == ARGV[1] and redis.call('set', KEYS[2], ARGV[2], 'NX') and ARGV[2])",
].join('\n');

function rolloutDeadlineCommand(key, candidateUntil, token) {
  return ['EVAL', HEALTH_ROLLOUT_DEADLINE_SCRIPT, '2', HEALTH_VERDICT_REFRESH_LOCK_KEY, key, token, String(candidateUntil)];
}

function fredRatesRolloutCommands(now, token, vercelEnv = process.env.VERCEL_ENV) {
  // Preview deployments can run for days before merge and can share the same
  // Redis credentials. Letting one claim the deadline would recreate the fixed
  // pre-merge-date bug under a different clock, so only production may start it.
  if (vercelEnv !== 'production') return [];
  return [rolloutDeadlineCommand(FRED_RATES_ROLLOUT_DEADLINE_KEY, now + FRED_RATES_ROLLOUT_DURATION_MS, token)];
}

const REGIONAL_ENERGY_ROLLOUT_NAMES = Object.keys(SEED_META)
  .filter(name => SEED_META[name].firstPublicationMaxWaitMin != null);

function regionalEnergyRolloutCommands(now, token, vercelEnv = process.env.VERCEL_ENV) {
  if (vercelEnv !== 'production') return [];
  return REGIONAL_ENERGY_ROLLOUT_NAMES.map(name => {
    const deadlineKey = SEED_META[name].rolloutDeadlineKey ?? `health:rollout-deadline:${STANDALONE_KEYS[name]}`;
    return rolloutDeadlineCommand(deadlineKey, now + SEED_META[name].firstPublicationMaxWaitMin * 60_000, token);
  });
}

function parseRolloutUntil(entry) {
  // GET and ARGV both return bulk strings. Accept only canonical epoch
  // milliseconds that can be rendered by Date.toISOString().
  if (entry?.error != null || typeof entry?.result !== 'string' || !/^[1-9]\d{0,15}$/.test(entry.result)) return null;
  const until = Number(entry.result);
  return until <= 8_640_000_000_000_000 ? until : null;
}

function parseKeyVersionRolloutUntil(results) {
  if (!Array.isArray(results) || results.length !== 2) return null;
  if (results[0]?.error || results[1]?.error) return null;
  const until = Number(results[1]?.result);
  return Number.isSafeInteger(until) && until > 0 ? until : null;
}

// A PR that bumps a versioned data key (`family:vN:...`) deploys this reader on
// merge, but a cron writer keeps its previous code until its next scheduled
// tick (a Railway deploy does not run the job). #9044 moved resilienceIntervals
// from v11 to v12 at 08:55 UTC on 2026-10-08, and health read EMPTY (crit) for
// three hours beside a fresh seed-meta written by the v11 code. A fresh writer
// whose `sourceVersion` names an older version of the read key's family is that
// state, so the absent key gets the ROLLOUT_PENDING window the FRED rollout
// uses. The window is the key's own staleness budget capped at one day, claimed
// once per data key version in production; a writer that still writes the old
// version after it reads EMPTY again. The cap matters for budgets of weeks or
// months (resilienceStaticIndex: 400 days): the gap is one writer tick, and a
// writer that never moves to the new version must not keep the key at warn.
const KEY_VERSION_ROLLOUT_DEADLINE_PREFIX = 'health:rollout-deadline:key-version:';
const KEY_VERSION_ROLLOUT_MAX_MS = 24 * 60 * 60 * 1_000;

function keyVersionRolloutDurationMs(seedCfg) {
  return Math.min(seedCfg.maxStaleMin * 60_000, KEY_VERSION_ROLLOUT_MAX_MS);
}

function versionedKeyFamily(dataKey) {
  const match = /^(.+?):v(\d+)(?=:|$)/.exec(dataKey);
  return match ? { family: match[1], version: Number(match[2]) } : null;
}

function writerKeyVersionBehind(dataKey, sourceVersion) {
  const target = versionedKeyFamily(dataKey);
  if (!target || typeof sourceVersion !== 'string') return false;
  const family = target.family.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`(?:^|:)${family}:v(\\d+)(?=:|$)`).exec(sourceVersion);
  return match !== null && Number(match[1]) < target.version;
}

function keyVersionRolloutCandidates(registries, keyStrens, keyErrors, keyMetaValues, keyMetaErrors, now) {
  const candidates = [];
  for (const registry of registries) {
    for (const [name, dataKey] of Object.entries(registry)) {
      const seedCfg = SEED_META[name];
      if (!seedCfg || keyErrors.get(dataKey) || keyHasData(dataKey, keyStrens.get(dataKey) ?? 0)) continue;
      const seedMeta = readSeedMeta(seedCfg, keyMetaValues, keyMetaErrors, now);
      if (!seedMeta.hasMeta || seedMeta.seedError || seedMeta.seedStale !== false) continue;
      const meta = unwrapEnvelope(parseRedisValue(keyMetaValues.get(seedCfg.key))).data;
      if (!writerKeyVersionBehind(dataKey, meta?.sourceVersion)) continue;
      candidates.push({ name, dataKey, durationMs: keyVersionRolloutDurationMs(seedCfg) });
    }
  }
  return candidates;
}

// Production only, SET NX without expiry: the same reasons as
// fredRatesRolloutCommands. The deadline key names the data key version, so the
// next bump opens its own window.
function keyVersionRolloutCommands(candidates, now, vercelEnv = process.env.VERCEL_ENV) {
  if (vercelEnv !== 'production') return [];
  return candidates.flatMap(({ dataKey, durationMs }) => {
    const deadlineKey = `${KEY_VERSION_ROLLOUT_DEADLINE_PREFIX}${dataKey}`;
    return [
      ['SET', deadlineKey, String(now + durationMs), 'NX'],
      ['GET', deadlineKey],
    ];
  });
}

function staleContentGraceEvidence(contentAge, contentFreshness, now) {
  if (!contentAge && !contentFreshness) return null;

  let observedAt;
  let budgetMinutes;
  if (contentAge?.contentStale) {
    observedAt = contentAge.newestItemAt;
    budgetMinutes = contentAge.maxContentAgeMin;
  } else if (contentFreshness?.usable && contentFreshness.contentStale) {
    observedAt = contentFreshness.criticalOldestObservedAt;
    budgetMinutes = contentFreshness.budgetMinutes;
  } else {
    // An unusable required block is COVERAGE_DEGRADED, not proof that content
    // recovered. Preserve any earlier state until a usable fresh check exists.
    if (contentFreshness && !contentFreshness.usable) return null;
    return { contentStale: false, graceEligible: false, boundaryMs: null };
  }

  if (observedAt === null) {
    return { contentStale: true, graceEligible: true, boundaryMs: null };
  }
  if (!Number.isFinite(observedAt) || observedAt > now) {
    return { contentStale: true, graceEligible: false, boundaryMs: null };
  }

  const boundaryMs = observedAt + budgetMinutes * 60_000;
  if (!Number.isSafeInteger(boundaryMs)) {
    return { contentStale: true, graceEligible: false, boundaryMs: null };
  }
  // `boundaryMs` is reported whether or not it has already passed. A per-entity
  // count can go stale BEFORE its oldest timestamp reaches the age boundary; the
  // deadline math below picks the right anchor for either case.
  return { contentStale: true, graceEligible: true, boundaryMs };
}

// The candidate deadline for a source's FIRST stale-content observation.
//
// A past boundary is the honest start of the incident, so grace runs from
// there — that keeps a source that has already been stale for hours from
// buying a full fresh window. Anything else (no usable timestamp, or a
// per-entity count that tripped before its time boundary) has no provable
// start, so the observation itself is the clock.
//
// This value is only ever a CANDIDATE: `HSETNX` pins the first one and every
// later sweep reads that back, which is what makes the window one-shot.
function staleContentGraceCandidateUntil(evidence, now) {
  return evidence.boundaryMs !== null && evidence.boundaryMs <= now
    ? evidence.boundaryMs + STALE_CONTENT_GRACE_MS
    : now + STALE_CONTENT_GRACE_MS;
}

/**
 * Builds the Redis work for one sweep, split by urgency.
 *
 * `claimCommands` must be awaited: their HGET replies decide what deadline (if
 * any) this response publishes. `cleanupCommands` only reap state for sources
 * that have recovered, so nothing in this response depends on them and they are
 * dispatched in the background; the refresh lease is released only after they
 * settle, so their token-fenced writes still see this owner's lease.
 *
 * Claims are gated on the CLASSIFIED status, not on content evidence alone.
 * Several classifier branches (REDIS_PARTIAL, EMPTY, SEED_ERROR, STALE_SEED,
 * coverage failures) outrank STALE_CONTENT, and a key taking one of those still
 * has stale content evidence. Claiming there would burn the source's single
 * anchor during an incident that publishes no grace at all, so it would arrive
 * at its real STALE_CONTENT moment with a partly-elapsed window.
 */
function staleContentGraceStatePlan(graceEvidenceByName, checks, now, stateKey = STALE_CONTENT_GRACE_STATE_KEY) {
  const claimCommands = [];
  const cleanupCommands = [];
  const stateBackedNames = [];
  const recoveredNames = [];

  for (const [name, evidence] of graceEvidenceByName) {
    if (!evidence) continue;
    if (
      evidence.contentStale
      && evidence.graceEligible
      && checks?.[name]?.status === 'STALE_CONTENT'
    ) {
      claimCommands.push(
        ['HSETNX', stateKey, name, String(staleContentGraceCandidateUntil(evidence, now))],
        ['HGET', stateKey, name],
      );
      stateBackedNames.push(name);
    } else if (!evidence.contentStale) {
      recoveredNames.push(name);
    }
  }

  // Refresh the whole hash's lifetime whenever any live claim exists, so a hash
  // holding only leftovers from retired registry names reaps itself. The window
  // is far shorter than the sweep cadence, so an ACTIVE incident's field can
  // never expire underneath it. Appended AFTER the pairs so the reply indices
  // `parseStaleContentGraceUntil` walks stay aligned.
  if (claimCommands.length > 0) {
    claimCommands.push(['PEXPIRE', stateKey, String(STALE_CONTENT_GRACE_MS * 2)]);
  }
  if (recoveredNames.length > 0) cleanupCommands.push(['HDEL', stateKey, ...recoveredNames]);
  return { claimCommands, cleanupCommands, stateBackedNames };
}

function parseStaleContentGraceUntil(results, stateBackedNames) {
  const deadlines = new Map();
  if (!Array.isArray(results)) return deadlines;

  for (let i = 0; i < stateBackedNames.length; i++) {
    const setResult = results[i * 2];
    const getResult = results[i * 2 + 1];
    const claimed = Number(setResult?.result);
    const until = Number(getResult?.result);
    if (
      setResult?.error
      || getResult?.error
      || (claimed !== 0 && claimed !== 1)
      || !Number.isSafeInteger(until)
      || until <= 0
    ) continue;
    deadlines.set(stateBackedNames[i], until);
  }
  return deadlines;
}

/**
 * The stored anchor is the ONLY source of a published deadline. Deriving it
 * again here would let it move whenever the underlying observation moved, which
 * is exactly how a "finite" window turns into a standing budget extension.
 *
 * The upper bound is defence in depth against a corrupt or tampered hash value,
 * mirroring `MAX_STALE_CONTENT_GRACE_MS` in the scheduled monitor: no honest
 * anchor can sit more than one full window ahead of now.
 */
function staleContentGraceUntilMs(evidence, stateBackedUntil, now) {
  if (!evidence?.contentStale || !evidence.graceEligible) return null;
  if (!Number.isSafeInteger(stateBackedUntil)) return null;
  return stateBackedUntil > now && stateBackedUntil <= now + STALE_CONTENT_GRACE_MS
    ? stateBackedUntil
    : null;
}

// Publishes `staleContentGraceUntil` on the entries that earned it. Runs after
// classification so the claim above and this projection agree on which keys are
// actually STALE_CONTENT.
function applyStaleContentGrace(checks, graceEvidenceByName, deadlines, now) {
  for (const [name, entry] of Object.entries(checks)) {
    if (entry?.status !== 'STALE_CONTENT') continue;
    const until = staleContentGraceUntilMs(graceEvidenceByName.get(name), deadlines.get(name), now);
    if (until !== null) entry.staleContentGraceUntil = new Date(until).toISOString();
  }
}

const EMPTY_DATA_OK_KEYS = new Set([
  'notamClosures', 'faaDelays', 'intlDelays', 'gpsjam', 'positiveGeoEvents', 'weatherAlerts', 'imdCycloneMarine', 'canadaRoads', 'albertaRoads', 'manitobaRoads', 'torontoRoads', 'bcOpen511', 'canadaAlerts', 'canadaAlertsAbSource', 'canadaAlertsBcSource', 'canadaAlertsSkSource', 'ukraineAlerts',
  'earningsCalendar', 'econCalendar', 'cotPositioning',
  'usniFleet', // usniFleetStale covers the fallback; relay outages → WARN not CRIT
  'newsThreatSummary', // a quiet classify cycle writes `byCountry: {}` (0 records); MISSING_DATA_IS_FAILURE_KEYS makes a payload missing beside fresh seed-meta critical (expiry after the 2h TTL reads STALE_SEED, since seed-meta is stale by then)
  'recoveryFiscalSpace',
  'ddosAttacks', 'trafficAnomalies', // zero events during quiet periods is valid, not critical
  'resilienceStaticFao', // empty aggregate = no IPC Phase 3+ countries this year (possible in theory); the key must exist but count=0 is fine
  'cableHealth', // `cables: {}` = no active subsea cable disruptions per NGA NAVAREA warnings — all cables implicitly healthy. Also covers NGA-upstream-down windows where get-cable-health writes back the fallback response (empty cables); without this, those would alarm EMPTY_DATA.
  'forecastBets', // #5233 shadow bet-engine stream; absent before the cron ships it and empty on weeks the energy feed yields no bet — tolerate as STALE_SEED (warn), not EMPTY (crit).
  'forecastFunnel', // #5233 funnel guardrail is a new afterPublish side-write; before the first seed-forecasts run ships it the key is absent — tolerate as STALE_SEED (warn), not EMPTY (crit). Its producer never writes status:'error': a collapsed funnel is informational (#8990), so only freshness can degrade this check.
  'forecastCalibrationMap', // #7070 map; absent until the daily resolver first writes it, and seed-forecasts publishes raw while it is absent. A dead resolver still alarms through forecastResolutions/forecastScorecard.
  'intelligenceFindings', // #11687: a tick with no finding publishes an empty list.
  'marketAlertLedger', 'marketAlertScorecard', // #8867: an empty ledger means no market alert has fired yet, and the scorecard then carries four zero rows; a dead seeder still alarms through the 30-minute seed-meta gate.
  'viarailLive', // unofficial optional VIA Rail live JSON (#6615); unconfigured / 404 is STALE_SEED then NOT_CONFIGURED, never EMPTY/crit
  // Venues closed or not yet reporting: the relay advances seed-meta only when
  // BestTime answers every venue cleanly with no usable live reading, for up to 24h
  // after the last live one. Provider errors, a dead loop, or a longer silence
  // stop the heartbeat, so an absent payload then reads STALE_SEED.
  'pizzint',
  // Compact projections stay STALE_SEED before their first producer tick or
  // after metadata turns stale. Fresh metadata plus a missing payload is
  // deliberately strict: MISSING_DATA_IS_FAILURE_KEYS reports EMPTY (crit).
  'thermalEscalationBootstrap',
  'ucdpEventsBootstrap',
  'forecastsBootstrap',
  'wildfiresBootstrap',
  'crossStraitActivityBootstrap',
]);

// These compact projections must leave a payload on every successful publish.
// This is deliberately narrower than EMPTY_DATA_OK_KEYS: weather refreshes
// only its seed metadata during quiet periods, so an absent payload is valid
// for that source. Every entry here must also be in
// EMPTY_DATA_OK_KEYS so a pre-first-publish absence remains STALE_SEED rather
// than a false-critical EMPTY; tests/health-empty-data-ok.test.mjs enforces it.
const MISSING_DATA_IS_FAILURE_KEYS = new Set([
  // These sparse feeds publish an explicit canonical payload on every
  // successful cycle, including valid zero-record cycles. Fresh metadata
  // therefore cannot excuse a vanished data key.
  'cableHealth',
  'ddosAttacks',
  'trafficAnomalies',
  'notamClosures',
  'thermalEscalationBootstrap',
  'ucdpEventsBootstrap',
  'wildfiresBootstrap',
  'forecastsBootstrap',
  'positiveGeoEvents',
  'crossStraitActivityBootstrap',
  // The Canada road seeders publish an explicit {records: []} envelope on every
  // successful tick (zeroIsValid -> contractState OK_ZERO -> canonical written),
  // so they never refresh metadata alone. Without this, an expired or evicted
  // canonical key alongside a still-refreshing seed-meta classified OK: the map
  // layer goes blank and nothing pages. Same reasoning as `outages`.
  // albertaRoads and manitobaRoads are written by the same seeder on the same
  // publish path; torontoRoads is a different seeder under the same publish contract.
  'canadaRoads',
  'albertaRoads',
  'manitobaRoads',
  'torontoRoads',
  'bcOpen511',
  // Same contract, and the highest-stakes member of it: the provincial union
  // writes {alerts: []} when all configured sources are quiet. Reading
  // OK while an EMERGENCY ALERT payload has vanished is the worst failure in this set.
  'canadaAlerts',
  'canadaAlertsAbSource',
  'canadaAlertsBcSource',
  'canadaAlertsSkSource',
  'ukraineAlerts',
  // The relay classify loop writes the summary on every cycle that reached a
  // digest (`byCountry: {}` when quiet) and advances seed-meta only after that
  // write lands, so fresh metadata beside a missing payload is an expiry or a
  // lost write. That gap zeroes every country's CII news score.
  'newsThreatSummary',
]);

// Keys where a present payload with meta recordCount=0 is valid, but the data
// key itself must still exist. Do not use this set in the missing-key branch.
const ZERO_RECORD_DATA_OK_KEYS = new Set([
  'mediaFraming',
  'fuelShortages',
  'ukmtoIncidents',
  'publicSafetyIncidents',
  // A week with no reported attack publishes {incidents: []} (zeroIsValid).
  'cyberIncidents',
  'euPublicSafetyReports',
  ...EMPTY_DATA_OK_KEYS,
  'sanctionsChanges',
  'forecastArchive',
  'naturalEvents',
  // A 72h window with no corroborated strike is a quiet theater, not a failed
  // publish: the relay writes {events: []} every healthy tick, so a MISSING
  // canonical key still reads EMPTY.
  'iranEvents',
  // Thirty quiet days leave an empty tally ({days: {}}), still written every tick.
  'strikePressure',
  'strikePressureV2',
  // A current List query can validly return no Posts. The relay still writes
  // the canonical snapshot, so a missing xFeed key remains a hard failure.
  'xFeed',
  // Zero active webhook subscribers is a valid state; the status key is still
  // written every tick, so a missing key stays a hard failure.
  'shippingWebhookWorker',
  // Both Toronto CAD sources publish an explicit {records:[]} envelope on a
  // quiet tick. Keep zero valid without softening a missing payload after each
  // activation marker exists.
  'torontoTfs',
  'torontoTps',
  // seed-investigations runs with zeroIsValid and writes the index every tick.
  // Shadow-only investigations are filtered out of the public index, so it is
  // legitimately empty until one is promoted. A missing key still reads EMPTY,
  // and a run with nothing scored inside the SLA still reads COVERAGE_DEGRADED.
  'investigationsIndex',
  // The relay publishes the dark-ship envelope with zeroOk — zero dark ships
  // is a legitimate peaceful state, not a failed publish. A MISSING key still
  // reads EMPTY (absence is not peaceful).
  'aisGaps',
  'globalTendersSam', 'globalTendersTed', 'globalTendersContractsFinder', 'globalTendersCanadaBuys', 'globalTendersGets', 'globalTendersWorldBank',
  'globalTendersColombiaSecop', 'globalTendersKenyaPpip', 'globalTendersSouthAfricaEtenders',
  'globalTendersChileMercadoPublico', 'globalTendersBrazilPncp', 'globalTendersUkraineProzorro',
  'globalTendersBulgariaEop', 'globalTendersLatviaIub', 'globalTendersPolandBzp', 'globalTendersPakistanPpra',
  'globalTendersPakistanEpads', 'globalTendersGeorgiaSpa', 'globalTendersArmeniaArmeps',
  'globalTendersAlbaniaApp', 'globalTendersDominicanRepublicDgcp', 'globalTendersMalaysiaMyprocurement',
  // retailer-spread is SUPPRESSED to an explicit 0 when a market's retailers
  // share < MIN_SPREAD_ITEMS (4) common basket items —
  // computeRetailerSpread in consumer-prices-core/src/basket-observations.ts
  // returns spreadPct 0, and with no shared item the snapshot lists no
  // retailers. That is a valid data-coverage state, not a pipeline
  // outage: the AE basket's cross-retailer overlap shrank 2/4 → 1/4 → 0/4 over
  // late-May 2026 while the seeder kept running fresh (seedAgeMin well inside
  // maxStaleMin) and the sibling keys (overview/categories/movers/basket-series)
  // published normally. Treat 0 records as OK while fresh; STALE_SEED still
  // fires if the publish job itself stops.
  'consumerPricesSpread',
  // CF Radar curated outage annotations (seed-internet-outages, zeroIsValid)
  // are sparse — most 28d windows publish an empty {outages:[]} envelope with
  // recordCount=0 (hasData=true). NARROW set, not EMPTY_DATA_OK_KEYS: the
  // seeder always publishes the array, so a MISSING canonical key is a real
  // publish failure → still EMPTY (crit). ddosAttacks and trafficAnomalies use
  // the same present-payload contract. Their EMPTY_DATA_OK_KEYS membership only
  // preserves pre-first-publish grace.
  'outages',
  // Official disclosure categories are sparse. The canonical snapshot always
  // exists after a successful query, but a quiet 90-day window can validly
  // contain zero owned-category events.
  'chinaCorporateDisclosures',
  'no2Activity',
  // #5736 ingest-health records. `recordCount` is the volume the relay accepted
  // on the last successful append, and zero is legitimate — a run whose records
  // were all deduped, or one with no noteworthy records at all. The record key
  // itself must still exist, so this is the NARROW set: a vanished record is a
  // real gap, not a quiet period.
  'intelHistoryIngestConflictAcled',
  'intelHistoryIngestMilitaryCrossStrait',
  'intelHistoryIngestEnergyIntelligence',
  'intelHistoryIngestConflictUcdp',
  'intelHistoryIngestUnrestEvents',
  'intelHistoryIngestCyberThreats',
  'intelHistoryIngestMaritimePortwatch',
  'intelHistoryIngestNaturalEarthquakes',
  'intelHistoryIngestNaturalEvents',
  'intelHistoryIngestAviationIntl',
  // A completed surge calculation can legitimately contain no surge events;
  // the canonical snapshot must still exist and remain fresh.
  'militarySurges',
  // TTC GTFS-RT service alerts: a quiet window can validly contain zero
  // disruptions. The seeder always publishes {alerts:[]}, so a missing
  // canonical key is still EMPTY (crit).
  'ttcAlerts',
  // seed-correlation runs with zeroIsValid when every domain had complete fresh
  // upstream inputs and still scored zero cards (calm state), while incomplete
  // zero-card runs still fail validation. A missing key stays EMPTY (crit).
  'correlationCards',
]);

// Cascade groups: if any key in the group has data, all empty siblings are OK.
// Theater posture uses live → stale → backup fallback chain.
const CASCADE_GROUPS = {
  theaterPosture:       ['theaterPosture', 'theaterPostureLive', 'theaterPostureBackup'],
  theaterPostureLive:   ['theaterPosture', 'theaterPostureLive', 'theaterPostureBackup'],
  theaterPostureBackup: ['theaterPosture', 'theaterPostureLive', 'theaterPostureBackup'],
  militaryFlights:      ['militaryFlights', 'militaryFlightsStale'],
  militaryFlightsStale: ['militaryFlights', 'militaryFlightsStale'],
  // Displacement key embeds UTC year — on Jan 1 the new-year key may be empty
  // for hours until the seed runs. Cascade onto the previous-year snapshot.
  displacement:         ['displacement', 'displacementPrev'],
  displacementPrev:     ['displacement', 'displacementPrev'],
};


const NEG_SENTINEL = '__WM_NEG__';


function parseRedisValue(raw) {
  if (!raw || raw === NEG_SENTINEL) return null;
  try { return JSON.parse(raw); } catch { return raw; }
}

// Real data is always >0 bytes. The negative-cache sentinel is exactly
// NEG_SENTINEL.length bytes (10), so any strlen > 0 that is NOT exactly that
// length counts as data. The previous `> 10` heuristic misclassified
// legitimately small payloads (`{}`, `[]`, `0`) as missing.
function strlenIsData(strlen) {
  return strlen > 0 && strlen !== NEG_SENTINEL.length;
}

// Data keys whose Redis value is a LIST rather than a string. STRLEN against a
// list returns WRONGTYPE, which lands in keyErrors and pins the key at
// REDIS_PARTIAL forever even though its seeder is healthy — measure these with
// LLEN instead. Presence is then simply `len > 0`: the NEG_SENTINEL
// byte-length rule above is a STRING concept, and applying it to a list would
// declare a 10-ELEMENT history empty.
const LIST_DATA_KEYS = new Set([
  STANDALONE_KEYS.forecastBets, // LPUSH/LTRIM — scripts/seed-forecast-bets.mjs
]);

function dataLenCommand(redisKey) {
  return [LIST_DATA_KEYS.has(redisKey) ? 'LLEN' : 'STRLEN', redisKey];
}

function keyHasData(redisKey, len) {
  return LIST_DATA_KEYS.has(redisKey) ? len > 0 : strlenIsData(len);
}

function applyCanadaAlertsDataPresenceFallback(keyStrens, keyErrors) {
  const primaryKey = BOOTSTRAP_KEYS.canadaAlerts;
  if (keyErrors.has(primaryKey) || keyHasData(primaryKey, keyStrens.get(primaryKey) ?? 0)) {
    return false;
  }
  for (const fallbackKey of CANADA_ALERTS_CUTOVER_FALLBACK_KEYS) {
    if (keyErrors.has(fallbackKey)) continue;
    const fallbackLength = keyStrens.get(fallbackKey) ?? 0;
    if (keyHasData(fallbackKey, fallbackLength)) {
      keyStrens.set(primaryKey, fallbackLength);
      return true;
    }
  }
  return false;
}

function applyCanadaAlertsSeedMetaFallback(keyMetaValues, keyMetaErrors, usedFallback) {
  if (!usedFallback) return;
  const unionMetaKey = SEED_META.canadaAlerts.key;
  const albertaMetaKey = SEED_META.canadaAlertsAbSource.key;
  if (keyMetaErrors.has(albertaMetaKey)) return;
  const albertaMeta = keyMetaValues.get(albertaMetaKey);
  if (albertaMeta != null) keyMetaValues.set(unionMetaKey, albertaMeta);
}

const TRADE_FLOW_DOMINANT_FAILURE_MODES = new Set([
  'run-failed', 'upstream', 'empty', 'incomplete-years', 'mixed', 'none',
]);

const COMPANY_MONITORING_WORKER_STATUSES = new Set(['ok', 'error']);
const COMPANY_MONITORING_CLAIM_FAILURE_KINDS = new Set([
  'timeout', 'network', 'http_transient', 'http_error', 'invalid_response', 'unknown',
]);
const COMPANY_MONITORING_SCAN_OUTCOMES = new Set([
  'starting', 'disabled', 'idle', 'completed', 'non_reassuring', 'fenced',
  'replayed', 'claim_error', 'finalize_error',
]);
const COMPANY_MONITORING_ADMISSION_OUTCOMES = new Set([
  'disabled', 'idle', 'admission_recorded', 'admission_replayed',
  'admission_transport_failure', 'admission_claim_error', 'admission_finalize_error',
]);
const COMPANY_MONITORING_WORKER_OUTCOMES = new Set([
  ...COMPANY_MONITORING_SCAN_OUTCOMES,
  ...COMPANY_MONITORING_ADMISSION_OUTCOMES,
]);
const COMPANY_MONITORING_WORKER_COUNTERS = Object.freeze([
  'loops', 'claims', 'completed', 'nonReassuring', 'fenced', 'replayed',
  'executorErrors', 'claimErrors', 'finalizeErrors',
  'admissionClaims', 'admissionRecorded', 'admissionReplayed',
  'admissionTransportFailures', 'admissionClaimErrors', 'admissionFinalizeErrors',
]);

function projectCompanyMonitoringWorkerSubsystem(raw, outcomes) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)
    || !COMPANY_MONITORING_WORKER_STATUSES.has(raw.status)
    || !outcomes.has(raw.outcome)) return null;
  return { status: raw.status, outcome: raw.outcome };
}

function projectCompanyMonitoringWorkerControl(meta, enabled, now) {
  if (!enabled || !COMPANY_MONITORING_WORKER_STATUSES.has(meta?.status)
    || !COMPANY_MONITORING_WORKER_OUTCOMES.has(meta?.outcome)) return null;
  let subsystems;
  if (meta.subsystems !== undefined) {
    if (!meta.subsystems || typeof meta.subsystems !== 'object'
      || Array.isArray(meta.subsystems)) return null;
    const scan = projectCompanyMonitoringWorkerSubsystem(
      meta.subsystems.scan,
      COMPANY_MONITORING_SCAN_OUTCOMES,
    );
    const admission = projectCompanyMonitoringWorkerSubsystem(
      meta.subsystems.admission,
      COMPANY_MONITORING_ADMISSION_OUTCOMES,
    );
    if (!scan || !admission) return null;
    const failure = meta.subsystems.scan.claimFailure;
    if (scan.outcome === 'claim_error' && COMPANY_MONITORING_CLAIM_FAILURE_KINDS.has(failure?.kind)
      && (failure.httpStatus === null
        || (Number.isInteger(failure.httpStatus) && failure.httpStatus >= 400 && failure.httpStatus <= 599))) {
      scan.claimFailure = {
        kind: failure.kind,
        httpStatus: failure.httpStatus,
        consecutiveFailures: Number.isSafeInteger(failure.consecutiveFailures) && failure.consecutiveFailures > 0
          ? Math.min(failure.consecutiveFailures, 9_999_999_999) : null,
        lastHealthyAt: Number.isSafeInteger(failure.lastHealthyAt) && failure.lastHealthyAt > 0
          && Number.isSafeInteger(meta.observedAt) && meta.observedAt === meta.fetchedAt
          && failure.lastHealthyAt <= meta.observedAt && meta.observedAt <= now
          ? failure.lastHealthyAt : null,
      };
    }
    subsystems = { scan, admission };
  }
  const counters = {};
  for (const name of COMPANY_MONITORING_WORKER_COUNTERS) {
    const value = meta?.counters?.[name];
    counters[name] = Number.isSafeInteger(value) && value >= 0
      ? Math.min(value, 9_999_999_999)
      : 0;
  }
  return {
    status: meta.status,
    outcome: meta.outcome,
    ...(subsystems ? { subsystems } : {}),
    counters,
  };
}

// A JODI producer's China record, projected for the wire. Opt-in per key via
// the SEED_META entry declaring `chinaRow: true` so no other seed-meta reader
// changes. Deliberately NOT named `chinaCoverage`: that is the top-level check
// projecting the hourly China coverage summary, and one country's row inside
// one source is a different, smaller claim.
//
// Purely informational — it never moves a status. China's rows going unusable
// is an upstream fact the operator can neither clear nor retry (the China
// coverage manifest already carries JODI as `blocked` for the same reason), so
// grading it would be an eternal warn. What it must not be is invisible: since
// #6395 the dataset publishes without China, and this block is what says which
// country dropped out and how long ago.
//
// `reason` is a closed vocabulary — health would otherwise relay arbitrary
// producer free-text onto a public endpoint.
const JODI_CHINA_ROW_REASONS = new Set([
  'china-missing',
  'china-invalid-month',
  'china-stale',
  'china-no-measurements',
]);

function projectJodiChinaRow(meta, enabled) {
  if (!enabled) return null;
  const raw = meta?.chinaRow;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;

  const ok = raw.ok === true;
  // Read the raw types rather than coercing: `Number(null)` is 0, which would
  // publish "China's data is 0 months old" for a China record that is absent
  // and has no data month at all.
  const ageMonths = typeof raw.ageMonths === 'number' ? raw.ageMonths : NaN;
  const unavailableSince = typeof raw.unavailableSince === 'number' ? raw.unavailableSince : NaN;
  return {
    ok,
    reason: !ok && typeof raw.reason === 'string' && JODI_CHINA_ROW_REASONS.has(raw.reason)
      ? raw.reason
      : null,
    dataMonth: typeof raw.dataMonth === 'string' && /^\d{4}-\d{2}$/.test(raw.dataMonth)
      ? raw.dataMonth
      : null,
    ageMonths: Number.isSafeInteger(ageMonths) && ageMonths >= 0 ? ageMonths : null,
    unavailableSince: !ok && Number.isFinite(unavailableSince) && unavailableSince > 0
      ? unavailableSince
      : null,
  };
}

function parseFiniteRecordCount(raw) {
  if (typeof raw === 'number') return Number.isFinite(raw) && raw >= 0 ? raw : null;
  if (typeof raw === 'string' && raw.trim() !== '') {
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
  }
  return null;
}

function projectSourceFailure(meta, policy, now, maxStaleMin) {
  if (Array.isArray(policy)) policy = policy.find(candidate => candidate.failureCodePattern.test(meta?.errorCode));
  if (!policy || meta?.sourceState !== 'degraded') return null;
  let retainedUntil = Infinity;
  let sourceHealth;
  if (policy.sources) {
    const failed = meta.failedSources;
    const states = Array.isArray(failed) && failed.length > 0 && failed.length < policy.sources.length
      && new Set(failed).size === failed.length && failed.every((source) => policy.sources.includes(source))
      ? failed.map((source) => meta.sourceHealth?.[source]) : [];
    if (states.length > 0) {
      sourceHealth = Object.fromEntries(failed.map((source, index) => {
        const state = states[index];
        const evidence = {};
        for (const field of ['lastSuccessAt', 'firstFailureAt', 'retainedUntil', 'retainedRecordCount']) {
          const value = state?.[field];
          evidence[field] = Number.isSafeInteger(value) && value >= (field === 'retainedRecordCount' ? 0 : 1)
            ? value : null;
        }
        return [source, evidence];
      }));
    }
    const valid = states.length > 0 && states.every((state) =>
      Number.isSafeInteger(state?.consecutiveFailures) && state.consecutiveFailures >= 1
      && [state.lastSuccessAt, state.firstFailureAt, state.retainedUntil].every((value) => Number.isSafeInteger(value) && value > 0)
      && state.lastSuccessAt <= state.firstFailureAt && state.firstFailureAt <= meta.lastSourceAttemptAt);
    retainedUntil = valid ? Math.min(...states.map((state) => state.retainedUntil)) : NaN;
    meta = {
      ...meta,
      consecutiveSourceFailures: valid ? Math.max(...states.map((state) => state.consecutiveFailures)) : null,
      firstSourceFailureAt: valid ? Math.min(...states.map((state) => state.firstFailureAt)) : null,
      lastSourceSuccessAt: valid ? Math.min(...states.map((state) => state.lastSuccessAt)) : null,
      lastSourceFailureCode: meta.errorCode,
    };
  }
  const errorCode = typeof meta?.errorCode === 'string'
    && policy.failureCodePattern.test(meta.errorCode)
    ? meta.errorCode
    : null;
  if (!errorCode) return null;
  const lastSourceFailureCode = typeof meta?.lastSourceFailureCode === 'string'
    && policy.failureCodePattern.test(meta.lastSourceFailureCode)
    ? meta.lastSourceFailureCode
    : null;
  const consecutiveSourceFailures = Number.isInteger(meta?.consecutiveSourceFailures)
    && meta.consecutiveSourceFailures >= 1
    ? Math.min(meta.consecutiveSourceFailures, 100)
    : null;
  let pending = lastSourceFailureCode === errorCode
    && consecutiveSourceFailures !== null
    && consecutiveSourceFailures < policy.warnAfterConsecutive;
  let pendingUntil = null;
  if (policy.maxPendingMin != null) {
    const first = meta.firstSourceFailureAt;
    const attempt = meta.lastSourceAttemptAt;
    // A mixed-source publication may be new while one retained provider is older.
    const success = meta[policy.successAtField || 'fetchedAt'];
    const validEpisode = [first, attempt, success].every((value) => Number.isSafeInteger(value) && value > 0)
      && success <= first && first <= attempt && attempt <= now;
    const retentionBound = policy.sources && policy.minRemainingRetentionMin != null
      ? retainedUntil - policy.minRemainingRetentionMin * 60_000
      : Math.min(success + maxStaleMin * 60_000, retainedUntil);
    const deadline = validEpisode
      ? Math.min(first + policy.maxPendingMin * 60_000, retentionBound)
      : NaN;
    pending = pending && parseFiniteRecordCount(meta.count ?? meta.recordCount) > 0
      && Number.isFinite(deadline) && now < deadline;
    if (pending) pendingUntil = new Date(deadline).toISOString();
  } else if (policy.sources) {
    // An untimed hold still ends when the failed source's retained data expires.
    const retentionBound = retainedUntil - (policy.minRemainingRetentionMin ?? 0) * 60_000;
    pending = pending && Number.isFinite(retentionBound) && now < retentionBound;
    if (pending) pendingUntil = new Date(retentionBound).toISOString();
  }
  return {
    errorCode,
    consecutiveSourceFailures,
    lastSourceFailureCode,
    pending,
    pendingUntil,
    sourceHealth,
  };
}

function readSeedMeta(seedCfg, keyMetaValues, keyMetaErrors, now) {
  if (!seedCfg) {
    return { hasMeta: false, seedAge: null, seedStale: null, seedError: false, sourceUnavailable: false, sourceBlocked: false, metaReadFailed: false, metaCount: null, contentAge: null, coverage: null, sourceFailure: null, synthesisFailure: null, dominantFailureMode: null, chinaRow: null, workerControl: null, resilienceCacheState: null };
  }
  // Per-command Redis errors on the GET seed-meta half of the pipeline must
  // not silently fall through to STALE_SEED — promote to REDIS_PARTIAL.
  if (keyMetaErrors.get(seedCfg.key)) {
    return { hasMeta: false, seedAge: null, seedStale: null, seedError: false, sourceUnavailable: false, sourceBlocked: false, metaReadFailed: true, metaCount: null, contentAge: null, coverage: null, sourceFailure: null, synthesisFailure: null, dominantFailureMode: null, chinaRow: null, workerControl: null, resilienceCacheState: null };
  }
  // Unwrap through the envelope helper. Legacy seed-meta is a bare
  // `{ fetchedAt, recordCount, sourceVersion, status? }` object with no `_seed`
  // wrapper, so `unwrapEnvelope` returns it as `.data` unchanged. PR 2 wires
  // true envelope reads at the canonical-key layer; this import establishes
  // the dependency so behavior stays byte-identical in PR 1.
  const meta = unwrapEnvelope(parseRedisValue(keyMetaValues.get(seedCfg.key))).data;
  const metaCount = parseFiniteRecordCount(meta?.count ?? meta?.recordCount ?? null);
  const failedDatasets = [];
  const seenFailedDatasets = new Set();
  if (seedCfg.projectFailedDatasets && Array.isArray(meta?.failedDatasets)) {
    for (const entry of meta.failedDatasets) {
      if (typeof entry !== 'string' || entry.length === 0 || entry.length > 100 || seenFailedDatasets.has(entry)) continue;
      seenFailedDatasets.add(entry);
      failedDatasets.push(entry);
      if (failedDatasets.length === 50) break;
    }
  }
  const metaRankableCount = parseRankableRecordCount(meta);
  const redistributionPolicyVersion = Number.isInteger(meta?.redistributionPolicyVersion)
    ? meta.redistributionPolicyVersion
    : null;
  const poolCounts = parsePoolCounts(meta?.poolCounts, seedCfg.minPoolCounts);
  // Opt-in per probe: only keys that declare `poolCountMargin` report headroom.
  // Null whenever the counts are unusable, so a malformed cohort reads as
  // "unknown margin" rather than a comfortable one.
  const poolMargins = seedCfg.poolCountMargin != null
    ? poolCoverageMargins(poolCounts, seedCfg.minPoolCounts, seedCfg.poolCountMargin)
    : null;
  const errorCode = typeof meta?.errorCode === 'string'
    && /^[A-Z0-9_]{1,64}$/.test(meta.errorCode)
    ? meta.errorCode
    : null;
  const workerControl = projectCompanyMonitoringWorkerControl(meta, seedCfg.workerControl, now);
  const resilienceCacheState = seedCfg.requireResilienceCacheState
    ? assessResilienceCacheState(meta)
    : null;
  if (meta?.status === 'error') {
    return {
      hasMeta: true,
      seedAge: null,
      seedStale: true,
      seedError: true,
      sourceUnavailable: false,
      sourceBlocked: false,
      metaReadFailed: false,
      metaCount,
      metaRankableCount,
      redistributionPolicyVersion,
      poolCounts,
      poolMargins,
      contentAge: null,
      contentFreshness: null,
      decisionGroups: null,
      coverage: null,
      errorCode,
      sourceFailure: null,
      synthesisFailure: null,
      dominantFailureMode: null,
      // A producer that reported `status: 'error'` never got far enough to
      // assess China this run; relaying the previous run's verdict here would
      // read as current.
      chinaRow: null,
      workerControl,
      resilienceCacheState,
      failedDatasets,
    };
  }
  let seedAge = null;
  let seedStale = true;
  const fetchedAt = Number(meta?.fetchedAt);
  if (Number.isFinite(fetchedAt) && fetchedAt > 0) {
    seedAge = Math.round((now - fetchedAt) / 60_000);
    seedStale = seedAge > seedCfg.maxStaleMin;
  }
  if (resilienceCacheState?.ok === false) seedStale = true;
  // `unavailable` is the one sourceState that means "this deployment never opted
  // into the adapter" (the producer had no credential to try with), as opposed to
  // "the adapter was tried and is broken" (`stale`/`error`). Grading the two the
  // same makes an optional, deliberately-unconfigured source an eternal warn that
  // no amount of operator work can clear — so it is classified separately below.
  const sourceUnavailable = meta?.sourceState === 'unavailable'
    && !(seedCfg.sourceStateExpires === true && seedStale === true);
  // A current, bounded upstream classification can prove that every admitted
  // transport path is externally blocked. Keep that state visible without
  // treating it as a broken producer that can be repaired by another retry.
  const sourceBlocked = meta?.sourceState === 'blocked';
  const sourceFailure = projectSourceFailure(meta, seedCfg.sourceFailure, now, seedCfg.maxStaleMin);
  // Source-specific producers can preserve usable last-good records while a
  // current upstream attempt is degraded. Surface that state immediately as a
  // warning without discarding the retained record count from health output.
  const inputFreshUntil = Number(meta?.inputFreshUntil);
  const inputFreshnessExpired = seedCfg.enforceInputFreshUntil === true
    && meta?.sourceState === 'ok'
    && (!Number.isFinite(inputFreshUntil) || inputFreshUntil <= now);
  const sourceDegraded = inputFreshnessExpired || (typeof meta?.sourceState === 'string'
    && meta.sourceState !== 'ok'
    && !(seedCfg.sourceStateExpires === true && seedStale === true)
    && !sourceUnavailable
    && !sourceBlocked
    && sourceFailure?.pending !== true
    && !(seedCfg.sourceFailureWithinBudgetOk === true && seedStale === false
      && ((meta.sourceState === 'stale' && meta.recordCount > 0)
        || (meta.sourceState === 'error' && meta.confirmedEmpty === true))));
  // Content-age trio (2026-05-04 health-readiness plan). Presence of
  // maxContentAgeMin is the opt-in signal — legacy seeders without it
  // get contentAge: null and skip the STALE_CONTENT branch in classifyKey.
  // newestItemAt may be explicit null when seeder's contentMeta returned null
  // (no usable item timestamps); classifier reads that as STALE_CONTENT.
  // Shared assessor (api/_content-age.js) owns the rule so this endpoint and
  // MCP's evaluateFreshness cannot drift on parsing, the future-dated rule, or
  // re-aging — the same reason buildContentFreshnessAssessment is shared below.
  const assessedContentAge = assessContentAge(meta, now);
  // `contentAgeInformational` keeps the age on the wire but never grades it.
  // Health reports whether a producer runs and reads its inputs; content age
  // that measures curation quality rather than a broken feed must not set a
  // status or open a stale-content grace window (#12183).
  const contentAge = assessedContentAge && seedCfg.contentAgeInformational === true
    ? { ...assessedContentAge, contentStale: false, preWarning: null, informational: true }
    : assessedContentAge;
  // The shared assessment owns validation, fail-closed activation semantics,
  // and exact millisecond re-aging. This endpoint keeps only its status and
  // response-shaping concerns local.
  const contentFreshness = buildContentFreshnessAssessment(
    meta,
    seedCfg.requireContentFreshness,
    now,
  );
  const decisionDiagnostics = seedCfg.decisionGroups
    ? projectChinaDecisionGroupDiagnostics(meta, {
      groupIds: seedCfg.decisionGroups,
      allowedStates: CHINA_DECISION_SIGNAL_STATES,
      healthyQuietCause: CHINA_DECISION_HEALTHY_QUIET_CAUSE,
    })
    : null;
  const decisionGroups = decisionDiagnostics
    ? {
      ...decisionDiagnostics.groupCounts,
      groupStates: decisionDiagnostics.groupStates,
      quietGroups: decisionDiagnostics.quietGroups,
      partialGroups: decisionDiagnostics.partialGroups,
      staleGroups: decisionDiagnostics.staleGroups,
      unavailableGroups: decisionDiagnostics.unavailableGroups,
      ...(decisionDiagnostics.coverageLastSuccessAt
        ? { coverageLastSuccessAt: decisionDiagnostics.coverageLastSuccessAt }
        : {}),
      ...(decisionDiagnostics.coverageFailureInvalidReason
        ? { coverageFailureInvalidReason: decisionDiagnostics.coverageFailureInvalidReason }
        : {}),
    }
    : seedCfg.decisionGroups
      ? { coverageFailureInvalidReason: 'GROUP_DIAGNOSTICS_INVALID' }
      : null;
  // Per-market coverage: optional { status, completedPages, failedPages, completionRatio, rejectedCount, failureReasons, retailers }
  // written by consumer-prices publish.ts and other seeders that track partial completion.
  // null when the seeder didn't write coverage fields.
  const coverageRetailers = Array.isArray(meta?.coverage?.retailers)
    ? meta.coverage.retailers.slice(0, 100).map((retailer) => ({
        slug: typeof retailer?.slug === 'string' ? retailer.slug.slice(0, 80) : null,
        name: typeof retailer?.name === 'string' ? retailer.name.slice(0, 120) : null,
        coverageStatus: typeof retailer?.coverageStatus === 'string' ? retailer.coverageStatus : 'unknown',
        pagesAttempted: Number(retailer?.pagesAttempted) || 0,
        pagesSucceeded: Number(retailer?.pagesSucceeded) || 0,
        failedPages: Number(retailer?.failedPages) || 0,
        rejectedCount: Number(retailer?.rejectedCount) || 0,
        completionRatio: retailer?.completionRatio == null ? null : Number(retailer.completionRatio) || 0,
        failureReasons: sanitizeCoverageFailureReasons(retailer?.failureReasons),
      }))
    : null;
  const finiteCoverageField = (field) => {
    const value = meta?.coverage?.[field];
    return Number.isFinite(value) ? { [field]: value } : {};
  };
  // Only well-formed ISO2 codes count; the status branch reads this projection
  // so the verdict and the published list cannot disagree.
  const sourceAbsentCoverageField = (value) => {
    const codes = Array.isArray(value)
      ? value.filter((iso2) => typeof iso2 === 'string' && /^[A-Z]{2}$/.test(iso2)).slice(0, 60)
      : [];
    return codes.length > 0 ? { sourceAbsentCountries: codes } : {};
  };
  const failedStagesCoverageField = (value) => {
    const stages = Array.isArray(value)
      ? value.filter((stage) => typeof stage === 'string' && /^[a-z][a-z0-9_-]{0,31}$/.test(stage)).slice(0, 20)
      : [];
    return stages.length > 0 ? { failedStages: stages } : {};
  };
  const coverage = meta?.coverage && typeof meta.coverage === 'object'
    ? {
        status: typeof meta.coverage.status === 'string' ? meta.coverage.status : null,
        completedPages: Number(meta.coverage.completedPages) || 0,
        failedPages: Number(meta.coverage.failedPages) || 0,
        completionRatio: meta.coverage.completionRatio == null ? null : Number(meta.coverage.completionRatio) || 0,
        rejectedCount: Number(meta.coverage.rejectedCount) || 0,
        ...finiteCoverageField('countrySpecificImportCountryCount'),
        ...finiteCoverageField('globalProductionCommodityCount'),
        ...finiteCoverageField('completeCountryCount'),
        ...finiteCoverageField('currentCountryCount'),
        ...finiteCoverageField('retainedCountryCount'),
        ...finiteCoverageField('oldestCountryCacheWrittenAt'),
        ...finiteCoverageField('rankableCountryCount'),
        ...finiteCoverageField('rankableRecordCount'),
        ...finiteCoverageField('freshRankableRecordCount'),
        ...finiteCoverageField('reviewedCommodityCount'),
        ...finiteCoverageField('reviewedHs4Count'),
        ...finiteCoverageField('reviewedHs2Count'),
        failureReasons: sanitizeCoverageFailureReasons(meta.coverage.failureReasons),
        retailers: coverageRetailers,
        ...sourceAbsentCoverageField(meta.coverage.sourceAbsentCountries),
        ...failedStagesCoverageField(meta.coverage.failedStages),
      }
    : null;
  const coverageCompletionRatioUsable = Number.isFinite(meta?.coverage?.completionRatio)
    && meta.coverage.completionRatio >= 0
    && meta.coverage.completionRatio <= 1;

  let synthesisFailure = null;
  if (seedCfg.synthesisFailure) {
    const consecutiveFailures = Number.isInteger(meta?.consecutiveFailures)
      && meta.consecutiveFailures >= 0
      ? Math.min(meta.consecutiveFailures, 100)
      : 0;
    const lastAttemptAt = Number.isFinite(Number(meta?.lastAttemptAt)) && Number(meta.lastAttemptAt) > 0
      ? Number(meta.lastAttemptAt)
      : null;
    const lastSuccessAt = Number.isFinite(Number(meta?.lastSuccessAt)) && Number(meta.lastSuccessAt) > 0
      ? Number(meta.lastSuccessAt)
      : null;
    const synthesisFailureAgeMin = lastAttemptAt == null
      ? null
      : Math.round((now - lastAttemptAt) / 60_000);
    // The code vocabulary is per-producer and closed: health echoes this value
    // back to operators, so anything outside the owning key's pattern is
    // dropped rather than relayed.
    const failureCodePattern = seedCfg.synthesisFailure.failureCodePattern
      ?? /^INSIGHTS_SYNTHESIS_(PARSE|GATE|MISSING_CLUSTER|PROVIDER)$/;
    const lastSynthesisFailureCode = typeof meta?.lastSynthesisFailureCode === 'string'
      && failureCodePattern.test(meta.lastSynthesisFailureCode)
      ? meta.lastSynthesisFailureCode
      : null;
    const servedGeneratedAt = typeof meta?.servedGeneratedAt === 'string'
      && meta.servedGeneratedAt.length <= 64
      ? meta.servedGeneratedAt
      : null;
    const warning = consecutiveFailures > 0 && (
      consecutiveFailures >= seedCfg.synthesisFailure.warnAfterConsecutive
      || (synthesisFailureAgeMin != null
        && synthesisFailureAgeMin >= seedCfg.synthesisFailure.warnAfterAgeMin)
      || (seedCfg.synthesisFailure.warnWithoutSuccess && lastSuccessAt == null)
    );
    synthesisFailure = {
      consecutiveFailures,
      lastAttemptAt,
      lastSuccessAt,
      servedGeneratedAt,
      synthesisFailureAgeMin,
      lastSynthesisFailureCode,
      warning,
    };
  }
  // Coarse trade-flows run diagnostic (#6323). Only the seed-supply-chain-trade
  // seeder writes this today; parsing is opt-in per-key via SEED_META entry
  // declaring `dominantFailureMode: true` so no other seed-meta reader changes.
  // The vocabulary is a closed set (health would otherwise relay arbitrary
  // producer free-text into a public endpoint):
  //   run-failed | upstream | empty | incomplete-years | mixed | none
  let dominantFailureMode = null;
  if (seedCfg?.dominantFailureMode && typeof meta?.dominantFailureMode === 'string'
    && TRADE_FLOW_DOMINANT_FAILURE_MODES.has(meta.dominantFailureMode)) {
    dominantFailureMode = meta.dominantFailureMode;
  }
  const chinaRow = projectJodiChinaRow(meta, seedCfg?.chinaRow);
  return {
    hasMeta: meta != null,
    seedFetchedAt: fetchedAt,
    targetLocationsDegraded: meta?.targetLocationsDegraded === true,
    seedAge,
    seedStale,
    seedError: sourceDegraded || failedDatasets.length > 0,
    sourceUnavailable,
    sourceBlocked,
    metaReadFailed: false,
    metaCount,
    metaRankableCount,
    redistributionPolicyVersion,
    poolCounts,
    poolMargins,
    contentAge,
    contentFreshness,
    decisionGroups,
    coverage,
    coverageCompletionRatioUsable,
    errorCode,
    sourceFailure,
    synthesisFailure,
    dominantFailureMode,
    chinaRow,
    workerControl,
    resilienceCacheState,
    failedDatasets,
  };
}

function isCascadeCovered(name, hasData, keyStrens, keyErrors) {
  const siblings = CASCADE_GROUPS[name];
  if (!siblings || hasData) return false;
  for (const sibling of siblings) {
    if (sibling === name) continue;
    const sibKey = STANDALONE_KEYS[sibling] ?? BOOTSTRAP_KEYS[sibling];
    if (!sibKey) continue;
    if (keyErrors.get(sibKey)) continue;
    if (keyHasData(sibKey, keyStrens.get(sibKey) ?? 0)) return true;
  }
  return false;
}

// Closed map of upstream failure codes whose remedy is an operator action, not
// a retry: the upstream account refused the credential/billing state itself.
const X_CREDITS_ACTION = 'Top up the X API plan at console.x.com; polling resumes automatically';
const X_TOKEN_ACTION = 'Check X_BEARER_TOKEN on Railway and replace it if X revoked it';
const OPERATOR_ACTION_CODES = new Map([
  ['X_CREDITS_EXHAUSTED', X_CREDITS_ACTION],
  ['JMOD_X_HTTP_402', X_CREDITS_ACTION],
  ['X_AUTH_FAILED', X_TOKEN_ACTION],
  ['JMOD_X_AUTH_MISSING', X_TOKEN_ACTION],
  ['JMOD_X_HTTP_401', X_TOKEN_ACTION],
  ['JMOD_X_HTTP_403', X_TOKEN_ACTION],
  ['X_MEMBERSHIP_DRIFT', 'Run scripts/verify-x-accounts.mjs and repair the X List'],
]);

function classifyKey(name, redisKey, opts, ctx) {
  const { keyStrens, keyErrors, keyMetaValues, keyMetaErrors, now } = ctx;
  let seedCfg = SEED_META[name];
  // API and worker releases can arrive in either order. Keep the old limit
  // until this fleet's successful publish proves retention beyond the new
  // budget. Retain this fallback while an eight-hour worker can still run.
  if (seedCfg?.legacyMaxStaleMin != null) {
    const published = unwrapEnvelope(parseRedisValue(keyMetaValues.get(seedCfg.key))).data;
    const payloadTtlSeconds = published?.payloadTtlSeconds;
    if (!Number.isFinite(payloadTtlSeconds) || payloadTtlSeconds <= seedCfg.maxStaleMin * 60) {
      seedCfg = { ...seedCfg, maxStaleMin: seedCfg.legacyMaxStaleMin };
    }
  }
  ctx.containmentEvidenceByName?.delete(name);
  // #6095 audited this grace and DELIBERATELY kept it soft when the marker read
  // failed, unlike the content-freshness grace below. What it gates is why:
  //   1. It downgrades exactly the two "no records" verdicts — EMPTY (key
  //      absent) and EMPTY_DATA (key present, zero records), both crit — to
  //      EMPTY_ON_DEMAND. Resolving unknown to "activated" would manufacture a
  //      crit for a key that may genuinely never have run, which is the
  //      deployment-order noise ON_DEMAND_KEYS exists to remove.
  //   2. It never softens a fault that has DATA behind it. Every fault branch is
  //      decided above these two, so an on-demand key that HAS data and goes
  //      stale or errors still falls through to STALE_SEED/SEED_ERROR (see the
  //      ON_DEMAND_KEYS policy block).
  //   3. It is not free, and the cost is bounded rather than absent. For a key
  //      whose marker is ALREADY present, an unreadable marker re-enters the
  //      softening and downgrades EMPTY (crit — #4927's "ran once and died"
  //      alarm) to EMPTY_ON_DEMAND, which health does not alert on. That lasts only as long as the marker is unreadable, and
  //      `entry.activationUnknown` marks every entry softened on unknown state
  //      so the window is visible instead of silent.
  // The content-freshness grace below has none of those bounds, which is why it
  // takes the opposite policy on the same unknown state.
  let isOnDemand = seedCfg?.firstPublicationMaxWaitMin == null
    && !!opts.allowOnDemand && ON_DEMAND_KEYS.has(name)
    && ctx.activationStates?.get(name) !== true;
  // Unlike ON_DEMAND, runtime rollout windows need no per-registry opt-in
  // (`allowOnDemand`): each window is bounded by a deployment-relative deadline
  // supplied through ctx.rolloutPendingUntilMs and revoked by a durable marker.
  // Soft on an unreadable marker for the same reasons as ON_DEMAND above, plus
  // the deadline: an unknown state can delay strictness only until
  // `rolloutPendingUntil`, so it can never grant a grace that never expires.
  const rolloutPendingUntil = ctx.rolloutPendingUntilMs?.get(name);
  const isRolloutPending = rolloutPendingUntil != null
    && now < rolloutPendingUntil
    && ctx.activationStates?.get(name) !== true;
  // #6095 review: without this the verdict produced from an UNREADABLE marker is
  // byte-identical to the one produced from evidence, so an operator cannot tell
  // "the EXISTS command failed" from "the producer genuinely never published" —
  // two different remediations. This file already treats a failed read as
  // information ops needs (a data/meta read error becomes REDIS_PARTIAL rather
  // than "key missing"); the marker commands are the one read with no status of
  // their own, so they get a flag instead. Emitted for every status, like
  // `onDemand`, and covers BOTH markers a check can consult: its own, and the
  // separate content-freshness marker its seed config names.
  const activationUnknown = Boolean(ctx.activationStates) && [
    ACTIVATION_MARKERS[name] ? name : null,
    seedCfg?.contentFreshnessActivation ?? null,
  ].some((markerName) => markerName !== null && !ctx.activationStates.has(markerName));

  const meta = readSeedMeta(seedCfg, keyMetaValues, keyMetaErrors, now);
  if (name === 'no2Activity' && meta.hasMeta) isOnDemand = false;

  // Per-command Redis errors (data STRLEN or seed-meta GET) propagate as their
  // own bucket — don't conflate with "key missing", since ops needs to know if
  // the read itself failed.
  if (
    keyErrors.get(redisKey) ||
    meta.metaReadFailed ||
    (name === 'educationAttainment' && ctx.educationPayloadReadFailed)
  ) {
    const entry = { status: 'REDIS_PARTIAL', records: null };
    if (seedCfg) entry.maxStaleMin = seedCfg.maxStaleMin;
    return entry;
  }

  const strlen = keyStrens.get(redisKey) ?? 0;
  const hasData = keyHasData(redisKey, strlen);
  const {
    hasMeta,
    seedAge,
    seedStale,
    seedError,
    sourceUnavailable,
    sourceBlocked,
    metaCount,
    metaRankableCount,
    redistributionPolicyVersion,
    poolCounts,
    poolMargins,
    contentAge,
    contentFreshness,
    decisionGroups,
    coverage,
    coverageCompletionRatioUsable,
    errorCode,
    sourceFailure,
    synthesisFailure,
    dominantFailureMode,
    chinaRow,
    workerControl,
    resilienceCacheState,
    failedDatasets,
  } = meta;
  // A missing marker can result from a swallowed marker write or Redis
  // restore, so it is not enough to establish pre-activation by itself. Grant
  // the on-demand grace only when the marker was read absent and neither the
  // current payload nor readable seed metadata shows a prior publication.
  const isPreActivationOnDemand = isOnDemand
    && !hasData
    && !hasMeta
    && ctx.activationStates?.get(name) === false;
  const rankableRecordCount = name === 'educationAttainment' && Object.hasOwn(ctx, 'educationPayloadRankableCount')
    ? ctx.educationPayloadRankableCount
    : metaRankableCount;

  // Pending activation: the producer has never published a contentFreshness
  // block, so this deployment simply predates the feature. Softened only for
  // ABSENCE — a block that is present is always evaluated, and once the marker
  // exists a disappearing block is a regression that fails closed.
  //
  // Grace requires POSITIVE proof (#6095): the marker was READ and came back
  // absent. An unreadable marker is unknown state, not evidence of a producer
  // that never ran, and earns nothing — the same rule api/mcp/freshness.ts and
  // api/seed-health.js apply, so the three surfaces cannot answer differently
  // for one input class. The opposite policy from the ON_DEMAND grace above,
  // and for a reason: this one suppresses an alarm on a key that HAS data and
  // IS running, and its strict verdict is COVERAGE_DEGRADED — "cannot prove
  // content freshness", which an unread marker makes literally true. A grace
  // granted on the absence of evidence never expires, so an UNREADABLE marker
  // would otherwise disable the alarm for good.
  //
  // The clean-absent arm is separately bounded by CONTENT_FRESHNESS_ROLLOUT.
  // A marker that was evicted, renamed, or restored into an empty Redis can
  // therefore delay strictness only until the compiled deadline (#6111).
  const contentFreshnessActivationWindow = seedCfg?.requireContentFreshness
    && contentFreshness
    && !contentFreshness.fieldPresent
    && seedCfg.contentFreshnessActivation
    ? getActiveContentFreshnessActivationWindow(
      ACTIVATION_MARKERS[seedCfg.contentFreshnessActivation],
      ctx.activationStates?.get(seedCfg.contentFreshnessActivation),
      now,
    )
    : null;
  const contentFreshnessPending = contentFreshnessActivationWindow !== null;

  const chokepointMeta = name === 'chokepoints' && hasData && metaCount != null
    ? unwrapEnvelope(parseRedisValue(keyMetaValues.get(seedCfg.key))).data : null;
  const usableCount = chokepointMeta?.usableCount;
  const hasChokepointCoverage = Number.isInteger(usableCount)
    && usableCount >= metaCount && usableCount <= seedCfg.minRecordCount;
  // When the data key is gone the meta count is meaningless; force records=0
  // so we never display the contradictory "EMPTY records=N>0" pair (item 1).
  const records = hasData ? (metaCount ?? 1) : 0;
  const cascadeCovered = isCascadeCovered(name, hasData, keyStrens, keyErrors);

  // Producer-fault candidates, in precedence order among themselves. Each says
  // WHY the producer (or its upstream) is unhappy; none of them says whether
  // anything is actually being SERVED. Resolved up front rather than as if/else
  // arms so the missing-data branch below can weigh them against the absence
  // verdict instead of being pre-empted by them (#6263).
  //
  // Skipped entirely for an unconfigured adapter, which by the NOT_CONFIGURED
  // rule below has nothing to be degraded ABOUT — so it also publishes no cause.
  const notConfigured = sourceUnavailable;
  let fault = null;
  if (!notConfigured) {
    if (sourceBlocked && name !== 'crossStraitActivityJapanMod') {
      // Keep the fleet-wide escape hatch narrow: only the Japan MOD adapter has
      // a reviewed-data contract and explicit two-path proof for this state.
      fault = 'SEED_ERROR';
    }
    else if (sourceBlocked && hasData && records > 0 && seedStale !== true) fault = 'SOURCE_BLOCKED';
    // A producer-failure warning describes degraded-BUT-SERVING — the LKG is
    // still on the page while generation retries.
    else if (synthesisFailure?.warning) fault = 'SEED_ERROR';
    else if (seedError || (sourceFailure?.pendingUntil && !hasData)) fault = 'SEED_ERROR';
  }

  let status;
  // Precedes every fault branch: an adapter this deployment never configured has
  // nothing to be stale, empty, or degraded ABOUT. The producer still writes the
  // key each run (recordCount 0) so operators can see the adapter is dormant, and
  // the moment the credential lands the next run reports sourceState 'ok' and this
  // flips to OK on its own — no health-config change needed.
  if (notConfigured) status = 'NOT_CONFIGURED';
  else if (!hasData) {
    // The absence verdict, decided on its own merits and independently of any
    // fault above. Note the two live SIDE BY SIDE here: seed-meta outlives its
    // data key (7 days vs. hours), so a producer that failed once and then
    // stopped is simultaneously "faulting" and "serving nothing".
    let absent;
    if (cascadeCovered) absent = 'OK_CASCADE';
    // `seedStale !== true` buys the pre-first-publish grace: before the
    // producer's first run the payload is absent through no fault, and every
    // key in this set is also in EMPTY_DATA_OK_KEYS, so the fallthrough reports
    // STALE_SEED (warn) instead of a false-critical EMPTY.
    //
    // A REPORTED FAULT revokes that grace, because it is proof the producer did
    // run. Without the `|| fault` clause this arm reads a fault as aging and
    // hands the key to the EMPTY_DATA_OK arm, whose STALE_SEED merely TIES the
    // fault — so the tie-break returns SEED_ERROR and the key reports warn.
    // That is #6263's own headline case surviving the fix: readSeedMeta
    // SYNTHESIZES `seedStale: true` on the `status:'error'` return as a fault
    // marker rather than measuring it, so all eight of these keys kept the old
    // warn on that path while the sibling `sourceState` path (where staleness
    // IS measured) correctly reported EMPTY. One physical state, two verdicts.
    // Inside a rollout window the absence is explained (fresh metadata from a
    // writer still on the previous key version), so it reads ROLLOUT_PENDING.
    // Assigned here, not by falling through: every key in this set is also in
    // EMPTY_DATA_OK_KEYS, whose arm would read OK.
    else if (MISSING_DATA_IS_FAILURE_KEYS.has(name) && hasMeta && (seedStale !== true || fault)) {
      absent = isRolloutPending ? 'ROLLOUT_PENDING' : 'EMPTY';
    }
    // Ahead of EMPTY_DATA_OK_KEYS only when no readable publication evidence
    // exists. Marker absence alone never overrides normal data/meta semantics.
    else if (isPreActivationOnDemand) absent = 'EMPTY_ON_DEMAND';
    else if (EMPTY_DATA_OK_KEYS.has(name)) absent = seedStale === true ? 'STALE_SEED' : 'OK';
    else if (isOnDemand) absent = 'EMPTY_ON_DEMAND';
    // Deliberately the ONLY branch rollout softening touches: an absent data
    // key is the one state that "the producer has not run since this schema
    // deployed" actually explains. Once the key exists the producer HAS run,
    // and every downstream verdict (EMPTY_DATA, COVERAGE_DEGRADED,
    // COVERAGE_PARTIAL, STALE_SEED) describes what it produced — softening any
    // of those would hide a real first-run failure behind the rollout window.
    else if (isRolloutPending) absent = 'ROLLOUT_PENDING';
    else absent = 'EMPTY';

    // The stronger of the two verdicts wins; ties go to the fault, which is the
    // only one of the pair that carries a cause (`errorCode`,
    // `lastSynthesisFailureCode`).
    //
    // Both directions matter, which is why this is NOT the one-word `&& hasData`
    // guard the fault arms invite:
    //   - absence is CRIT (plain EMPTY): a warn must never mask a blank panel.
    //     A producer that errored once and then stopped otherwise reports warn
    //     for the seed-meta's full 7-day life.
    //   - absence is SOFTER (OK_CASCADE / OK / STALE_SEED / EMPTY_ON_DEMAND /
    //     ROLLOUT_PENDING): the fault holds. Four key classes land here, and a
    //     bare guard would silence or generify every one of them — most sharply
    //     EMPTY_DATA_OK_KEYS, whose absence resolves to plain OK whenever the
    //     fault arrived via `sourceState` (which leaves seedStale false).
    status = fault && statusSeverityRank(absent) <= statusSeverityRank(fault)
      ? fault
      : absent;
  } else if (fault) status = fault;
  else if (records === 0 && !(hasChokepointCoverage && usableCount > 0)) {
    // hasData is true in this branch, so cascade can never apply (isCascadeCovered
    // short-circuits when hasData=true). Cascade only shields wholly absent keys.
    if (ZERO_RECORD_DATA_OK_KEYS.has(name)) status = seedStale === true ? 'STALE_SEED' : 'OK';
    else if (isOnDemand) status = 'EMPTY_ON_DEMAND';
    else status = 'EMPTY_DATA';
  } else if (seedStale === true) status = 'STALE_SEED';
  else if (
    seedCfg?.requiredRedistributionPolicyVersion != null
    && redistributionPolicyVersion !== seedCfg.requiredRedistributionPolicyVersion
  ) status = 'POLICY_INCOMPATIBLE';
  else if (
    decisionGroups?.coverageFailureInvalidReason
    || decisionGroups?.staleGroups?.length > 0
  ) status = 'COVERAGE_PARTIAL';
  // Coverage threshold: producers that know their canonical shape size can
  // declare minRecordCount. When the writer reports a count below threshold
  // (e.g., 10/13 chokepoints because portwatch dropped some), this degrades
  // to COVERAGE_PARTIAL (warn) instead of reporting OK. Producer must write
  // seed-meta.recordCount using the *covered* count, not the shape size.
  else if (
    seedCfg?.minRecordCount != null &&
    (metaCount == null || metaCount < seedCfg.minRecordCount)
  ) status = 'COVERAGE_PARTIAL';
  else if (
    seedCfg?.minRankableRecordCount != null &&
    (rankableRecordCount == null || rankableRecordCount < seedCfg.minRankableRecordCount)
  ) status = 'COVERAGE_PARTIAL';
  else if (
    seedCfg?.requireVulnerabilityCoverage
    && (!coverage || Object.entries(seedCfg.requireVulnerabilityCoverage)
      .some(([field, floor]) => (
        !Number.isFinite(coverage[field]) || coverage[field] < floor
      )))
  ) status = 'COVERAGE_PARTIAL';
  // Per-pool coverage is independent of aggregate volume. Missing/malformed
  // diagnostics fail closed: without all configured counts health cannot prove
  // that every category consumer has data.
  else if (hasPoolCoverageShortfall(poolCounts, seedCfg?.minPoolCounts)) status = 'COVERAGE_PARTIAL';
  // Success-rate threshold: when the producer writes coverage.completionRatio
  // (consumer-prices publish.ts etc.), flag COVERAGE_DEGRADED if the ratio
  // falls below minSuccessRate. Fires after COVERAGE_PARTIAL so record-count
  // shortfalls take precedence.
  else if (seedCfg?.requireCoverage && !coverage) status = 'COVERAGE_DEGRADED';
  // Per-entity content freshness (#6060). Fails closed BEFORE the staleness
  // verdict is read: a check that declares requireContentFreshness but whose
  // producer wrote no usable block cannot prove anything about its content,
  // and "cannot prove" must never resolve to OK — that is exactly the
  // fresh-transport/complete-cardinality mask this branch exists to remove.
  else if (seedCfg?.requireContentFreshness && !contentFreshness?.usable && !contentFreshnessPending) status = 'COVERAGE_DEGRADED';
  else if (
    seedCfg?.minSuccessRate != null
    && coverage
    && (coverage.completionRatio < seedCfg.minSuccessRate || coverage.status === 'degraded')
  ) status = 'COVERAGE_DEGRADED';
  else if (
    coverage
    // The producer owns the market completion floor. A failed retailer can be
    // a bounded part of an otherwise healthy market; its diagnostics remain on
    // the wire without overriding that aggregate verdict.
    && coverage.status === 'partial'
  ) status = 'COVERAGE_PARTIAL';
  // Content-age check (opt-in via runSeed contentMeta + maxContentAgeMin).
  // Fires AFTER all earlier failure paths so STALE_SEED, COVERAGE_PARTIAL,
  // EMPTY_*, etc. take precedence — STALE_CONTENT is "the seeder is healthy
  // and the data set is sized correctly, but the content itself is older than
  // the seeder's content-age budget".
  // The opt-in signal is contentAge being non-null in seed-meta (presence of
  // meta.maxContentAgeMin); legacy seeders without it skip this branch.
  // 2026-05-04 health-readiness plan, Sprint 1.
  else if (contentAge && contentAge.contentStale) status = 'STALE_CONTENT';
  // Shares STALE_CONTENT with the newestItemAt branch above: both mean "the
  // producer is healthy and correctly sized, but the data itself is older than
  // its content budget". Here the stale unit is a country rather than the
  // whole corpus, and the named entities are on the wire so an operator sees
  // the stale source family instead of a generic warning.
  else if (contentFreshness?.contentStale) status = 'STALE_CONTENT';
  // A producer that excluded entities proven absent from its source (PortWatch)
  // is partial by definition, even when the remaining count still clears
  // minRecordCount because the reference universe is larger than the floor.
  // Placed after the freshness verdicts so an absence that can last for weeks
  // never masks a degraded block or stale critical content; still above the
  // informational pre-warning and margin statuses.
  else if (coverage?.sourceAbsentCountries?.length > 0) status = 'COVERAGE_PARTIAL';
  // Pre-breach lead time (reader policy, see CONTENT_AGE_PREWARNING_RATIO in
  // api/_content-age.js). Fires only after every hard fault declined and
  // before COVERAGE_MARGIN_LOW, which is informational: an approaching time
  // breach outranks a thin-but-passing cohort. Rides the compact pending lane
  // via the STATUS_COUNTS/healthStatusBucket pattern — visible, non-blocking.
  else if (contentAge && contentAge.preWarning) status = 'CONTENT_AGE_PREWARNING';
  // Last in the chain, and only reachable when every fault branch above
  // declined: this says "nothing is wrong, but a pool is close to its floor".
  // Placing it here is what keeps it from masking a real verdict — a stale or
  // shortfalling cohort must never be reported as merely thin.
  else if (poolMargins && Object.values(poolMargins).some((pool) => pool.low)) status = 'COVERAGE_MARGIN_LOW';
  else status = 'OK';

  const entry = { status, records };
  if (hasChokepointCoverage) {
    entry.usableCount = usableCount;
    entry.fullyCoveredCount = metaCount;
    if (Array.isArray(chokepointMeta.missingInputs)) {
      entry.missingInputs = ['navigationalWarnings', 'aisSnapshot', 'transit']
        .filter(input => chokepointMeta.missingInputs.includes(input));
    }
  }
  // Target locations are optional; expose their failure without changing status.
  if (name === 'ddosAttacks' && meta.targetLocationsDegraded) entry.targetLocationsDegraded = true;
  // Source-level on-demand marker: "this key is RPC-populated or awaiting its
  // first producer run", NOT "any failure here is acceptable". The status suffix
  // (`EMPTY_ON_DEMAND`) cannot carry that, because it only covers the
  // absent/zero-record branches — an on-demand key that HAS data and goes stale
  // falls through to plain STALE_SEED. Emitted for every status so a consumer
  // can combine source and status. The marker excuses nothing by itself: only
  // EMPTY_ON_DEMAND is left out of the data-problem set, because softening
  // SEED_ERROR/STALE_SEED is the marketImplications blind spot the
  // ON_DEMAND_KEYS policy block above exists to prevent.
  if (isOnDemand) entry.onDemand = true;
  // See the activationUnknown derivation above. Never softens or hardens
  // anything by itself — it only says which evidence the verdict rests on.
  if (activationUnknown) entry.activationUnknown = true;
  // Publish the deadline with the state so the softening is auditable from the
  // payload alone — an operator can see exactly when this key stops being excused without reading api/health.js.
  if (status === 'ROLLOUT_PENDING') entry.rolloutPendingUntil = new Date(rolloutPendingUntil).toISOString();
  if (contentFreshnessActivationWindow) {
    entry.contentFreshnessPendingUntil = new Date(contentFreshnessActivationWindow.untilMs).toISOString();
  }
  // Activation is emitted for EVERY status on a rollout-registered key, not just
  // the pending one — `rolloutPendingUntil` exists precisely when the market has
  // NOT activated, so on its own it can never answer "which markets have gone
  // live?". Without this, auditing rollout progress (or telling
  // "activated-then-broke" apart from "never ran") means EXISTS-probing Redis by
  // hand. ctx.activationStates already holds the answer at classify time.
  // Reported as "read AND present", so an unreadable marker publishes `false` —
  // the same soft-on-unknown reading `isRolloutPending` takes above, kept
  // aligned so this flag can never contradict the status it accompanies.
  if (rolloutPendingUntil != null) {
    entry.activated = ctx.activationStates?.get(name) === true;
  }
  if (seedAge !== null) entry.seedAgeMin = seedAge;
  if (seedCfg) entry.maxStaleMin = seedCfg.maxStaleMin;
  if (seedCfg?.minRecordCount != null) entry.minRecordCount = seedCfg.minRecordCount;
  if (seedCfg?.minRankableRecordCount != null) {
    entry.rankableRecordCount = rankableRecordCount;
    entry.minRankableRecordCount = seedCfg.minRankableRecordCount;
  }
  if (seedCfg?.minPoolCounts) entry.minPoolCounts = seedCfg.minPoolCounts;
  if (seedCfg?.requiredRedistributionPolicyVersion != null) {
    entry.redistributionPolicyVersion = redistributionPolicyVersion;
    entry.requiredRedistributionPolicyVersion = seedCfg.requiredRedistributionPolicyVersion;
  }
  if (seedCfg?.requireVulnerabilityCoverage) {
    entry.requiredVulnerabilityCoverage = seedCfg.requireVulnerabilityCoverage;
  }
  if (poolCounts) entry.poolCounts = poolCounts;
  // Emitted for every status, not just COVERAGE_MARGIN_LOW: the headroom on a
  // healthy cohort is the whole point, and a consumer trending it needs the
  // comfortable readings too, not only the thin ones.
  if (poolMargins) entry.poolCoverageMargin = poolMargins;
  if (seedCfg?.poolCountMargin != null) entry.poolCountMargin = seedCfg.poolCountMargin;
  if (coverage || seedCfg?.requireCoverage) entry.coverage = coverage;
  // Emitted whenever the producer recorded a cause, not only when the fault
  // verdict WON. When a missing data key outranks the fault (#6263) the status
  // becomes EMPTY, and gating the code on SEED_ERROR would trade the operator's
  // "why" for the severity bump — leaving a bare crit whose explanation is
  // sitting unread in seed-meta.
  if ((fault === 'SEED_ERROR' || sourceFailure) && errorCode) entry.errorCode = errorCode;
  // An exhausted upstream account is not a transient outage: retrying cannot
  // clear it and only the operator can act (top up the plan / rotate a token).
  // Publish that as its own action field so monitoring does not bury it in the
  // ordinary warning census.
  if (errorCode && OPERATOR_ACTION_CODES.has(errorCode)) {
    entry.operatorAction = OPERATOR_ACTION_CODES.get(errorCode);
  }
  if (sourceFailure) {
    if (sourceFailure.sourceHealth) entry.sourceHealth = sourceFailure.sourceHealth;
    if (sourceFailure.consecutiveSourceFailures !== null) {
      entry.consecutiveSourceFailures = sourceFailure.consecutiveSourceFailures;
    }
    if (sourceFailure.lastSourceFailureCode) {
      entry.lastSourceFailureCode = sourceFailure.lastSourceFailureCode;
    }
    if (sourceFailure.pendingUntil) {
      if (status === 'OK' && hasData && records > 0 && metaCount > 0 && seedStale === false) {
        entry.status = 'SEED_ERROR';
        entry.sourceFailurePendingUntil = sourceFailure.pendingUntil;
      }
    } else if (sourceFailure.pending) entry.sourceFailurePending = true;
  }
  // Coarse producer-run diagnostic, relayed whenever the producer recorded it —
  // the whole point of #6323 is that a coverage shortfall's dominant cause is
  // visible on /api/health without Railway logs or a raw index read, so gating
  // it on the fault verdict would hide exactly the "healthy-looking partial"
  // case. Mirrors the ungated synthesisFailure emission below.
  if (dominantFailureMode) entry.dominantFailureMode = dominantFailureMode;
  // Ungated for the same reason as dominantFailureMode: the point of #6395 is
  // that "China dropped out of JODI" is legible from /api/health on a dataset
  // that is otherwise publishing normally. Gating it on a fault verdict would
  // hide exactly the healthy-looking-partial case it exists to describe.
  if (chinaRow) entry.chinaRow = chinaRow;
  // Closed, bounded projection from the worker's seed-meta. It contains only
  // control-loop state and counters, never work or customer identifiers.
  if (workerControl) entry.workerControl = workerControl;
  const claimFailure = workerControl?.subsystems?.scan?.claimFailure;
  if (entry.status === 'SEED_ERROR' && hasData && records > 0
    && workerControl?.status === 'error' && workerControl.outcome === 'claim_error'
    && workerControl.subsystems.scan.status === 'error'
    && workerControl.subsystems.admission.status === 'ok'
    && ['disabled', 'idle', 'admission_recorded', 'admission_replayed'].includes(workerControl.subsystems.admission.outcome)
    && claimFailure?.consecutiveFailures >= 1 && claimFailure.consecutiveFailures < 3
    && ((['timeout', 'network'].includes(claimFailure.kind) && claimFailure.httpStatus === null)
      || (claimFailure.kind === 'http_transient' && [408, 429, 500, 502, 503, 504].includes(claimFailure.httpStatus)))
    && claimFailure.lastHealthyAt !== null && claimFailure.lastHealthyAt <= now) {
    const deadline = claimFailure.lastHealthyAt + seedCfg.maxStaleMin * 60_000;
    if (now < deadline) entry.workerControlPendingUntil = new Date(deadline).toISOString();
  }
  if (resilienceCacheState) entry.cacheState = resilienceCacheState;
  if (failedDatasets?.length > 0) entry.failedDatasets = failedDatasets;
  // Surface content-age fields when seeder opted in (presence of
  // meta.maxContentAgeMin). Operators can distinguish "stale content" from
  // "stale seeder run" at a glance.
  if (contentAge) {
    entry.contentAgeMin = contentAge.contentAgeMin;          // null when contentMeta returned null
    entry.maxContentAgeMin = contentAge.maxContentAgeMin;
    if (contentAge.informational) entry.contentAgeInformational = true;
    if (status === 'CONTENT_AGE_PREWARNING' && contentAge.preWarning) {
      entry.warnAtContentAgeMin = contentAge.preWarning.warnAtContentAgeMin;
      entry.contentAgeRemainingMin = contentAge.preWarning.remainingContentAgeMin;
      if (contentAge.preWarning.breachAt) entry.contentAgeBreachAt = contentAge.preWarning.breachAt;
    }
  }
  // Publish the per-entity block whenever the check requires it — including
  // the unusable case, so "the producer stopped writing this" is diagnosable
  // from the health response rather than only from a bare COVERAGE_DEGRADED.
  if (contentFreshness && !contentFreshnessPending) {
    entry.contentFreshness = projectContentFreshnessForWire(contentFreshness);
  }
  if (decisionGroups) entry.decisionGroups = decisionGroups;
  if (synthesisFailure) {
    entry.consecutiveFailures = synthesisFailure.consecutiveFailures;
    if (synthesisFailure.lastAttemptAt != null) entry.lastAttemptAt = synthesisFailure.lastAttemptAt;
    if (synthesisFailure.lastSuccessAt != null || synthesisFailure.consecutiveFailures > 0) {
      entry.lastSuccessAt = synthesisFailure.lastSuccessAt;
    }
    if (synthesisFailure.servedGeneratedAt != null) entry.servedGeneratedAt = synthesisFailure.servedGeneratedAt;
    if (synthesisFailure.synthesisFailureAgeMin != null && synthesisFailure.consecutiveFailures > 0) {
      entry.synthesisFailureAgeMin = synthesisFailure.synthesisFailureAgeMin;
    }
    // Ungated, unlike `errorCode` above: this one rides with the rest of the
    // synthesis diagnostics, which are all published whenever the producer
    // recorded them regardless of the verdict. Gating only the code while
    // `consecutiveFailures` and `lastAttemptAt` publish freely would be the
    // odd one out — and the whole point of those fields is to describe the run
    // even when the status describes a healthy served payload.
    if (synthesisFailure.lastSynthesisFailureCode) {
      entry.lastSynthesisFailureCode = synthesisFailure.lastSynthesisFailureCode;
    }
  }
  // Diagnostic precedence must not skip a reader requirement: every required
  // proof is checked here, even when an earlier stale/error verdict won. This
  // proves that the current request found a real served payload; freshness is
  // deliberately left to the unchanged diagnostic status.
  if (name === 'humanitarianSummary' && ctx.humanitarianRetention?.until > now) {
    entry.containmentUntil = new Date(ctx.humanitarianRetention.until).toISOString();
  }
  if (name === 'humanitarianSummary') {
    const sourceMeta = unwrapEnvelope(parseRedisValue(keyMetaValues.get(seedCfg.key))).data;
    for (const field of ['lastSourceAttemptAt', 'lastSuccessAt', 'retryAt']) {
      if (Number.isSafeInteger(sourceMeta?.[field]) && sourceMeta[field] > 0) entry[field] = sourceMeta[field];
    }
  }
  ctx.containmentEvidenceByName?.set(name, {
    status,
    records: hasData ? metaCount : null,
    usable: Number.isFinite(seedAge) && seedAge >= 0
      && Number.isFinite(meta.seedFetchedAt) && meta.seedFetchedAt > 0 && meta.seedFetchedAt <= now
      && (!synthesisFailure?.servedGeneratedAt || Date.parse(synthesisFailure.servedGeneratedAt) <= now)
      && (seedCfg?.requiredRedistributionPolicyVersion == null
        || redistributionPolicyVersion === seedCfg.requiredRedistributionPolicyVersion)
      && !decisionGroups?.coverageFailureInvalidReason
      && (seedCfg?.minRankableRecordCount == null || rankableRecordCount != null)
      && (!seedCfg?.requireVulnerabilityCoverage || (coverage
        && Object.keys(seedCfg.requireVulnerabilityCoverage)
          .every((field) => Number.isFinite(coverage[field]))))
      && (!seedCfg?.minPoolCounts || poolCounts !== null)
      && (!seedCfg?.requireCoverage || coverage !== null)
      && (!coverage || seedCfg?.minSuccessRate == null || coverageCompletionRatioUsable)
      && (!seedCfg?.requireContentFreshness || contentFreshness?.usable || contentFreshnessPending)
      && (!contentAge || (Number.isFinite(contentAge.newestItemAt) && contentAge.newestItemAt <= now
        && Number.isFinite(contentAge.contentAgeMin) && contentAge.contentAgeMin >= 0))
      && resilienceCacheState?.ok !== false
      && (name !== 'humanitarianSummary' || (ctx.humanitarianRetention?.until > now
        && ctx.humanitarianRetention.records === metaCount))
      // These records include missing/stale input placeholders. A positive
      // count alone cannot prove that the reader serves a usable index.
      && !seedCfg?.enforceInputFreshUntil
      // These records count the producer's own checks; no reader is served them.
      && !seedCfg?.recordsAreDiagnostics
      // Live siren feeds are fail-closed in the RPC once >10m stale or unavailable;
      // a stale seed cannot be contained as usable.
      && name !== 'ukraineAlerts',
  });
  return entry;
}

const STATUS_COUNTS = {
  OK: 'ok',
  OK_CASCADE: 'ok',
  // An optional source adapter this deployment never supplied a credential for
  // (producer wrote sourceState:'unavailable'). Buckets to `ok` because there is
  // no fault and no operator action that would clear it other than opting in.
  // Must stay registered here: the summary does `STATUS_COUNTS[status] ?? 'warn'`,
  // so an unlisted status would silently re-become the warn this exists to stop.
  NOT_CONFIGURED: 'ok',
  // The producer ran and classified an external transport refusal with a
  // documented reason. Retained reviewed data remains usable, and retrying the
  // same bounded paths cannot clear it, so this is informational rather than a
  // fleet-health warning.
  SOURCE_BLOCKED: 'ok',
  // Every configured pool is ABOVE its floor, but at least one is within
  // `poolCountMargin` of it. Buckets to `ok` on purpose: for probes whose
  // health minimums equal the producer's publication floors, a passing cohort
  // sitting a few records above the line is the normal steady state, so warning
  // on it would flip fleet health to WARNING indefinitely and train operators
  // to ignore it. The margin is carried as data on the entry
  // (`poolCoverageMargin`) for dashboards and trend queries; an actual breach
  // is still COVERAGE_PARTIAL (warn), and a producer that stops publishing
  // still goes STALE_SEED (warn). Registered here rather than left out because
  // the summary does `STATUS_COUNTS[status] ?? 'warn'` — omitting it would
  // silently produce exactly the warn this status exists to avoid.
  COVERAGE_MARGIN_LOW: 'ok',
  STALE_SEED: 'warn',
  SEED_ERROR: 'warn',
  EMPTY_ON_DEMAND: 'warn',
  REDIS_PARTIAL: 'warn',
  COVERAGE_PARTIAL: 'warn',
  COVERAGE_DEGRADED: 'warn',
  // The stored cohort is present but every current reader rejects it. Treat
  // this like an unavailable schema, not reduced-but-serving coverage.
  POLICY_INCOMPATIBLE: 'crit',
  // Content-age signal — seeder is healthy but upstream stopped publishing.
  // Operator can't fix upstream cadence, so de-rank vs. STALE_SEED in alerting
  // (both bucket to 'warn' — overall status is `degraded`, not `critical`).
  // 2026-05-04 health-readiness plan, Sprint 1.
  STALE_CONTENT: 'warn',
  // Registered as warn (required: unlisted statuses re-become warn) and
  // bucketed ok below, so the pre-warning rides the compact pending lane
  // without flipping fleet health or paging. Same pattern as the bounded
  // STALE_CONTENT grace and relay transport grace.
  CONTENT_AGE_PREWARNING: 'warn',
  // Bounded deploy-before-cron window (#6059): the schema is live but its
  // producer has not reached its first scheduled run yet. Warn — NOT ok — so
  // the interim state is visible and flips `overall` to WARNING; and NOT
  // subtracted from realWarnCount the way EMPTY_ON_DEMAND is, because unlike
  // an unrequested RPC cache this one is on a clock and must be watched.
  ROLLOUT_PENDING: 'warn',
  CHINA_DEGRADED: 'warn',
  CHINA_UNAVAILABLE: 'crit',
  EMPTY: 'crit',
  EMPTY_DATA: 'crit',
  // Tenant-relay gateway gate (probeRelayGatewayGate). Both crit statuses mean
  // checkout / customer-portal / notification-channels are dead right now:
  // MISCONFIGURED is the Vercel half of #8208 (the build cannot see the
  // secret), REJECTED is the Convex half (the deployed gate does not admit
  // it). UNREACHABLE is a transport verdict, not a credential one, and stays
  // a warning so a single Convex blip inside one 60 s snapshot does not page.
  RELAY_GATE_MISCONFIGURED: 'crit',
  RELAY_GATE_REJECTED: 'crit',
  RELAY_GATE_UNREACHABLE: 'warn',
};

function healthStatusBucket(entry, now) {
  // Content-age pre-warning is advisory lead time, not a fault: pending and
  // visible, but the aggregate verdict stays healthy until the content is
  // actually stale. Must never read or claim stale-content grace state; the
  // post-breach grace belongs to STALE_CONTENT only.
  if (entry?.status === 'CONTENT_AGE_PREWARNING') return 'ok';
  if (['COVERAGE_PARTIAL', 'CHINA_DEGRADED'].includes(entry?.status)
    && typeof entry.chinaCoveragePendingUntil === 'string'
    && !isExpiredDeadline(entry.chinaCoveragePendingUntil, now)) return 'ok';
  if (entry?.status === 'SEED_ERROR'
    && [entry.sourceFailurePendingUntil, entry.workerControlPendingUntil]
      .some(deadline => typeof deadline === 'string' && !isExpiredDeadline(deadline, now))) return 'ok';
  if (
    entry?.status === 'STALE_CONTENT'
    && Object.prototype.hasOwnProperty.call(entry, 'staleContentGraceUntil')
    && !isExpiredDeadline(entry.staleContentGraceUntil, now)
  ) return 'ok';
  // A relay transport blip is pending, not a problem, until its bounded
  // grace passes (RELAY_GATEWAY_GATE_TRANSPORT_GRACE_MS).
  if (
    entry?.status === 'RELAY_GATE_UNREACHABLE'
    && typeof entry.transportGraceUntil === 'string'
    && !isExpiredDeadline(entry.transportGraceUntil, now)
  ) return 'ok';
  return STATUS_COUNTS[entry?.status] ?? 'warn';
}

const CONTAINMENT_ELIGIBLE_STATUSES = new Set([
  'STALE_SEED',
  'SEED_ERROR',
  'STALE_CONTENT',
  'COVERAGE_PARTIAL',
  'COVERAGE_DEGRADED',
  'CHINA_DEGRADED',
]);

function isContainedHealthWarning(entry, evidence, now = Date.now()) {
  return healthStatusBucket(entry, now) === 'warn'
    && CONTAINMENT_ELIGIBLE_STATUSES.has(entry?.status)
    && Number.isFinite(entry?.records)
    && (entry.records > 0 || (entry.records === 0 && evidence?.confirmedEmpty === true))
    && evidence?.status === entry.status
    && evidence.records === entry.records
    && evidence.usable === true
    && (entry.containmentUntil === undefined || !isExpiredDeadline(entry.containmentUntil, now))
    && entry.readModelReady !== false;
}

function isUsableTender(tender) {
  if (!tender || typeof tender !== 'object' || Array.isArray(tender)) return false;
  const stringArray = (values) => Array.isArray(values) && values.every((value) => typeof value === 'string');
  const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
  return [tender.id, tender.title, tender.source, tender.sourceNoticeId, tender.officialUrl,
    tender.status, tender.participationMode].every((value) => typeof value === 'string' && value.trim())
    && [tender.countryCode, tender.region, tender.buyer, tender.description, tender.noticeType,
      tender.publishedAt, tender.updatedAt, tender.deadline]
      .every((value) => value === undefined || typeof value === 'string')
    && [tender.categoryCodes, tender.sectors, tender.eligibilityRequirements, tender.submissionUrls].every(stringArray)
    && (tender.money === undefined || (object(tender.money)
      && (tender.money.amount === undefined || Number.isFinite(tender.money.amount))
      && (tender.money.currency === undefined || typeof tender.money.currency === 'string')))
    && (tender.automationFit === undefined || (object(tender.automationFit)
      && typeof tender.automationFit.level === 'string'
      && Number.isFinite(tender.automationFit.score)
      && typeof tender.automationFit.classificationVersion === 'string'
      && stringArray(tender.automationFit.matchReasons)
      && stringArray(tender.automationFit.evidence)));
}

// A first Contracts Finder failure stays contained until the next scheduled
// attempt can retry it: one daily Global-Tenders run plus the relay-backup
// bundle's 30-minute tick.
const CONTRACTS_FINDER_RETRY_CONTAINMENT_MIN = 1440 + 30;

function composeContractsFinderHealth(entry, meta, snapshot, readFailed, now) {
  // Source-status bytes prove a diagnostic exists, not that its tender rows
  // still exist. Replace the generic containment proof with the served data.
  const evidence = { status: entry.status, records: entry.records, usable: false };
  const source = Array.isArray(snapshot?.sourceStatuses)
    ? snapshot.sourceStatuses.find((status) => status?.source === 'contracts-finder') : null;
  const error = meta?.error ?? source?.error;
  const lastAttemptAt = meta?.lastAttemptAt ?? source?.fetchedAt;
  const lastSuccessAt = meta?.lastSuccessfulAt ?? source?.lastSuccessfulAt;
  entry = { ...entry };
  if (typeof meta?.sourceState === 'string') entry.sourceState = meta.sourceState;
  if (typeof error === 'string') entry.error = error.slice(0, 200);
  if (typeof lastAttemptAt === 'string') entry.lastAttemptAt = lastAttemptAt;
  if (typeof lastSuccessAt === 'string') entry.lastSuccessAt = lastSuccessAt;
  if (typeof meta?.firstFailureAt === 'string') entry.firstFailureAt = meta.firstFailureAt;
  if (Number.isSafeInteger(meta?.consecutiveFailures) && meta.consecutiveFailures >= 0) {
    entry.consecutiveSourceFailures = meta.consecutiveFailures;
  }
  if (readFailed) return { entry: { ...entry, status: 'REDIS_PARTIAL' }, evidence };
  if (snapshot === null) return { entry: { ...entry, status: 'EMPTY', records: 0 }, evidence };
  if (meta?.sourceState === 'ok') return { entry, evidence };
  if (['OK', 'NOT_CONFIGURED'].includes(entry.status)) entry.status = 'SEED_ERROR';
  if (snapshot.dataAvailable !== true || !Array.isArray(snapshot.tenders) || !Array.isArray(snapshot.sourceStatuses)) {
    return { entry: { ...entry, status: 'EMPTY_DATA', records: 0 }, evidence };
  }
  const sourceRows = snapshot.tenders.filter((tender) => tender?.source === 'contracts-finder');
  const records = sourceRows.filter((tender) => {
    if (typeof tender.id !== 'string' || !tender.id.trim()
      || typeof tender.title !== 'string' || !tender.title.trim()
      || ![tender.categoryCodes, tender.sectors].every((values) => Array.isArray(values) && values.every((value) => typeof value === 'string'))
      || !['active', 'open'].includes(tender.status) || !(Date.parse(tender.deadline) > now)) return false;
    try {
      const url = new URL(tender.officialUrl);
      return url.protocol === 'https:' && !url.username && !url.password
        && (url.hostname === 'contractsfinder.service.gov.uk' || url.hostname.endsWith('.contractsfinder.service.gov.uk'));
    } catch { return false; }
  });
  // Count only the currently usable rows; expiry or corruption must not be
  // hidden by the count written at the previous scheduled attempt.
  entry.records = records.length;
  const success = Date.parse(meta?.lastSuccessfulAt || '');
  const first = Date.parse(meta?.firstFailureAt || '');
  const attempt = Date.parse(meta?.lastAttemptAt || '');
  const validEpisode = success > 0 && success <= first && first <= attempt && attempt <= now
    && meta.fetchedAt === success && meta.consecutiveFailures === 1;
  const aggregateFresh = Number.isFinite(snapshot.fetchedAt) && snapshot.fetchedAt > 0
    && snapshot.fetchedAt <= now && now < snapshot.fetchedAt + SEED_META.globalTenders.maxStaleMin * 60_000;
  const confirmedEmpty = source?.confirmedEmpty === true && meta?.confirmedEmpty === true
    && sourceRows.length === 0 && source.recordCount === 0 && meta.recordCount === 0
    && snapshot.sourceStatuses.filter((status) => status?.source === 'contracts-finder').length === 1
    && snapshot.sourceStatuses.every((status) => status && typeof status.source === 'string' && typeof status.state === 'string')
    && ['available', 'partial', 'empty'].includes(snapshot.availability)
    && aggregateFresh && snapshot.tenders.every(isUsableTender);
  const aligned = (confirmedEmpty ? source.state === 'error' && meta.sourceState === 'error'
    : source?.state === 'stale' && meta?.sourceState === 'stale')
    && source.lastSuccessfulAt === meta.lastSuccessfulAt && source.fetchedAt === meta.lastAttemptAt
    && source.firstFailureAt === meta.firstFailureAt && source.consecutiveFailures === meta.consecutiveFailures
    && source.recordCount === records.length && meta.recordCount === records.length
    && sourceRows.length === records.length && new Set(records.map((tender) => tender.id)).size === records.length;
  const deadline = validEpisode && (records.length > 0 || confirmedEmpty)
    ? Math.min(first + CONTRACTS_FINDER_RETRY_CONTAINMENT_MIN * 60_000, success + SEED_META.globalTendersContractsFinder.maxStaleMin * 60_000,
      ...(confirmedEmpty ? [snapshot.fetchedAt + SEED_META.globalTenders.maxStaleMin * 60_000] : []),
      ...records.map((tender) => Date.parse(tender.deadline))) : NaN;
  if (entry.status === 'SEED_ERROR' && aligned && now < deadline) {
    entry.containmentUntil = new Date(deadline).toISOString();
    evidence.usable = true;
    if (confirmedEmpty) evidence.confirmedEmpty = true;
  }
  evidence.status = entry.status;
  evidence.records = entry.records;
  return { entry, evidence };
}

// Orders the buckets above so classifyKey can compare two candidate verdicts
// rather than hard-coding which statuses outrank which. Reading severity from
// STATUS_COUNTS keeps the two in step: a status registered there becomes
// comparable here for free.
const STATUS_SEVERITY_RANK = { ok: 0, warn: 1, crit: 2 };

// Unregistered statuses fall back to 'warn', exactly as the summary does with
// `STATUS_COUNTS[status] ?? 'warn'`. Without the fallback an unregistered
// status would rank `undefined`, which compares false against every other rank
// — so it would silently LOSE every comparison rather than fail closed.
function statusSeverityRank(status) {
  return STATUS_SEVERITY_RANK[STATUS_COUNTS[status] ?? 'warn'];
}

function isValidChinaCoverageSummary(candidate) {
  if (
    !candidate
    || typeof candidate !== 'object'
    || candidate.schemaVersion !== 1
    || candidate.countryCode !== 'CN'
    || !['healthy', 'degraded', 'unavailable'].includes(candidate.status)
    || typeof candidate.evaluatedAt !== 'string'
    || !Number.isFinite(Date.parse(candidate.evaluatedAt))
    || !Array.isArray(candidate.entries)
    || candidate.entries.length === 0
    || candidate.entries.length > 100
    || !candidate.counts
    || typeof candidate.counts !== 'object'
  ) {
    return false;
  }

  const ids = new Set();
  const actual = {
    total: candidate.entries.length,
    launched: 0,
    planned: 0,
    blocked: 0,
    healthy: 0,
    degraded: 0,
    unavailable: 0,
  };
  for (const entry of candidate.entries) {
    if (
      !entry
      || typeof entry !== 'object'
      || typeof entry.id !== 'string'
      || entry.id.length === 0
      || entry.id.length > 100
      || ids.has(entry.id)
      || !['launched', 'planned', 'blocked'].includes(entry.launchStatus)
      || !Array.isArray(entry.reasonCodes)
      || entry.reasonCodes.length > 16
      || entry.reasonCodes.some((reason) => typeof reason !== 'string' || reason.length > 64)
    ) {
      return false;
    }
    ids.add(entry.id);
    actual[entry.launchStatus]++;
    if (entry.launchStatus === 'launched') {
      if (!['healthy', 'degraded', 'unavailable'].includes(entry.status)) return false;
      actual[entry.status]++;
    } else if (entry.status !== entry.launchStatus) {
      return false;
    }
  }

  if (actual.launched === 0) return false;
  for (const [name, value] of Object.entries(actual)) {
    if (candidate.counts[name] !== value) return false;
  }
  const expectedStatus = actual.unavailable === actual.launched
    ? 'unavailable'
    : actual.degraded > 0 || actual.unavailable > 0
      ? 'degraded'
      : 'healthy';
  return candidate.status === expectedStatus;
}

function projectChinaCoverageStatus(raw, readError = false, now = Date.now()) {
  if (readError) {
    return { status: 'REDIS_PARTIAL', chinaStatus: null, reason: 'SUMMARY_READ_FAILED' };
  }
  const candidate = typeof raw === 'string'
    ? unwrapEnvelope(parseRedisValue(raw)).data
    : unwrapEnvelope(raw).data;
  if (!isValidChinaCoverageSummary(candidate)) {
    return { status: 'CHINA_UNAVAILABLE', chinaStatus: 'unavailable', reason: 'SUMMARY_INVALID' };
  }

  const status = {
    healthy: 'OK',
    degraded: 'CHINA_DEGRADED',
    unavailable: 'CHINA_UNAVAILABLE',
  }[candidate.status] ?? 'CHINA_UNAVAILABLE';
  // Hold DEGRADED only while the last proven healthy evaluation remains valid.
  // Failed evaluations never advance that clock. UNAVAILABLE and missing or
  // malformed timing evidence remain immediate.
  const evaluatedAt = Date.parse(candidate.evaluatedAt ?? '');
  const validLastHealthy = status === 'CHINA_DEGRADED'
    && Number.isSafeInteger(candidate.lastHealthyAt)
    && candidate.lastHealthyAt > 0
    && candidate.lastHealthyAt <= evaluatedAt
    && evaluatedAt <= now;
  const pendingUntil = validLastHealthy
    ? candidate.lastHealthyAt + CHINA_DECISION_SIGNALS_PENDING_MS
    : null;
  const problems = Array.isArray(candidate.entries)
    ? candidate.entries
      .filter((entry) => entry?.launchStatus === 'launched' && entry?.status !== 'healthy')
      .map((entry) => {
        const missingValues = Array.isArray(entry.content?.missingValues)
          ? entry.content.missingValues
            .filter((value) => typeof value === 'string' && value.length > 0)
            .map((value) => value.slice(0, 80))
            .slice(0, 20)
          : [];
        return {
          id: entry.id,
          status: entry.status,
          reasonCodes: entry.reasonCodes ?? [],
          ...(missingValues.length > 0 ? { missingValues } : {}),
        };
      })
    : [];
  const transientCoverageOnly = problems.length > 0 && problems.every((problem) => (
    problem.status === 'degraded'
    && problem.reasonCodes.length > 0
    && problem.reasonCodes.every((reason) => CHINA_TRANSIENT_COVERAGE_REASONS.has(reason))
  ));
  return {
    status,
    chinaStatus: candidate.status,
    evaluatedAt: candidate.evaluatedAt ?? null,
    counts: candidate.counts ?? null,
    // Published even while debounced: a held verdict must stay visible, or the
    // debounce becomes indistinguishable from health.
    ...(Number.isInteger(candidate.degradedStreak)
      ? { degradedStreak: candidate.degradedStreak }
      : {}),
    ...(typeof candidate.degradedProblemKey === 'string'
      ? { degradedProblemKey: candidate.degradedProblemKey }
      : {}),
    ...(Number.isSafeInteger(candidate.lastHealthyAt)
      ? { lastHealthyAt: candidate.lastHealthyAt }
      : {}),
    ...(transientCoverageOnly && pendingUntil !== null && now < pendingUntil
      ? { chinaCoveragePendingUntil: new Date(pendingUntil).toISOString() }
      : {}),
    ...(problems.length > 0 ? { problems } : {}),
  };
}

function composeChinaCoverageStatus(entry, raw, readError = false, now = Date.now()) {
  if (!entry || !['OK', 'STALE_SEED', 'SEED_ERROR'].includes(entry.status)) return entry;

  const seedStatus = entry.status;
  const projected = projectChinaCoverageStatus(raw, readError, now);
  if (seedStatus === 'OK') return { ...entry, ...projected };

  // Preserve writer-health failures when the last summary was healthy, but do
  // not let a stale/error seed downgrade a known China content outage from
  // critical to warning. For degraded/unavailable summaries, surface the
  // content verdict and retain the independent writer signal as seedStatus.
  if (projected.status === 'OK') {
    return { ...entry, ...projected, status: seedStatus, seedStatus };
  }
  return { ...entry, ...projected, seedStatus };
}

function composeChinaDecisionSignalsStatus(entry, _chinaCoverageEntry, now) {
  if (entry?.status !== 'COVERAGE_PARTIAL') return entry;

  const decisionProblems = Array.isArray(entry.decisionGroups?.unavailableGroups)
    ? entry.decisionGroups.unavailableGroups
    : [];
  const lastSuccessAt = entry.decisionGroups?.coverageLastSuccessAt;
  const requiredDecisionGroups = SEED_META.chinaDecisionSignals.minRecordCount;
  const validCoverageShortfall = decisionProblems.length > 0
    && !entry.decisionGroups?.coverageFailureInvalidReason
    && !entry.decisionGroups?.staleGroups?.length
    && entry.minRecordCount === requiredDecisionGroups
    && entry.records === entry.decisionGroups?.operationallyCovered
    && entry.records > 0
    && entry.records < requiredDecisionGroups;
  if (validCoverageShortfall) {
    const pendingUntil = lastSuccessAt + CHINA_DECISION_SIGNALS_PENDING_MS;
    if (Number.isSafeInteger(lastSuccessAt) && now < pendingUntil) {
      return {
        ...entry,
        chinaCoveragePendingUntil: new Date(pendingUntil).toISOString(),
      };
    }
  }

  return entry;
}

// The CII reads ~20 inputs, and the riskScores seed-meta count (realtime
// signal density) stayed OK for months while ACLED fed nothing, because the
// annual UCDP floor kept the conflict family "covered". This grades the
// producer's per-input report (api/_cii-input-health.js) against the sibling
// checks that own each input's staleness budget. It only raises an OK or
// COVERAGE_PARTIAL verdict; a stale or missing seed-meta keeps its own status,
// with the input detail attached for diagnosis. A dead input is never
// contained: containment means the served payload is merely old, while scores
// built without a signal are wrong.
// The straits AISStream's receivers reach (2026-10-31 probe). Named, not
// counted: a lit Taiwan must not stand in for a dark Gibraltar.
const AIS_MEASURABLE_TRANSIT_IDS = Object.freeze(['dover_strait', 'gibraltar', 'cape_of_good_hope']);

function composeChokepointTransitsCoverage(entry, rawMeta) {
  if (!entry || entry.status !== 'OK') return entry;
  const missing = unwrapEnvelope(parseRedisValue(rawMeta)).data?.transitCoverage?.missing;
  const missingMeasurable = Array.isArray(missing)
    ? AIS_MEASURABLE_TRANSIT_IDS.filter((id) => missing.includes(id))
    : [...AIS_MEASURABLE_TRANSIT_IDS];
  if (missingMeasurable.length === 0) return entry;
  return { ...entry, status: 'COVERAGE_PARTIAL', missingMeasurable };
}

function composeCiiEconomicStressHealth(entry, raw, readError = false, now = Date.now(), containmentEvidenceByName) {
  if (!entry) return entry;
  if (readError) {
    containmentEvidenceByName?.delete('ciiEconomicStress');
    return { ...entry, status: 'REDIS_PARTIAL' };
  }
  const payload = unwrapEnvelope(parseRedisValue(raw)).data;
  const required = CII_COVERAGE_BASELINE.scoredCountries;
  const countries = payload?.countries;
  let valid = payload?.schemaVersion === 1 && countries && typeof countries === 'object'
    && !Array.isArray(countries) && required.every(code => Object.hasOwn(countries, code));
  const measuredCountries = [], unmeasuredCountries = [];
  for (const code of required) {
    const row = countries?.[code];
    if (typeof row?.measured !== 'boolean' || !row?.members || typeof row.members !== 'object' || Array.isArray(row.members)) valid = false;
    const fresh = Object.entries(row?.members ?? {}).some(([id, member]) => ['currency', 'inflation', 'yield'].includes(id)
      && member?.status === 'fresh' && Number.isFinite(member.value)
      && Number.isFinite(member.expiresAt) && member.expiresAt >= now
      && Number.isFinite(Date.parse(member.observedAt)) && Date.parse(member.observedAt) <= now);
    (fresh ? measuredCountries : unmeasuredCountries).push(code);
  }
  const missingExpectedCountries = SEED_META.ciiEconomicStress.expectedCountries.filter(code => !measuredCountries.includes(code));
  const shortfall = !valid || missingExpectedCountries.length > 0;
  if (shortfall) containmentEvidenceByName?.delete('ciiEconomicStress');
  return { ...entry, ...(entry.status === 'OK' && shortfall ? { status: 'COVERAGE_PARTIAL' } : {}),
    measuredCount: measuredCountries.length, unmeasuredCountries, missingExpectedCountries, validCoverage: Boolean(valid) };
}

function composeCiiStructuralPriorHealth(entry, raw, readError = false, containmentEvidenceByName) {
  if (!entry) return entry;
  if (readError) {
    containmentEvidenceByName?.delete('ciiStructuralPrior');
    return { ...entry, status: 'REDIS_PARTIAL' };
  }
  const payload = unwrapEnvelope(parseRedisValue(raw)).data;
  const cfg = SEED_META.ciiStructuralPrior;
  const valid = payload?.indicator === 'GOV_WGI_PV.EST' && payload?.year === cfg.year;
  const missingCountries = cfg.requiredCountries.filter((code) => {
    const row = payload?.countries?.[code];
    return !valid || !Number.isFinite(row?.pv) || row.year !== cfg.year || typeof row.source !== 'string' || !row.source.startsWith('https://');
  });
  if (missingCountries.length) containmentEvidenceByName?.delete('ciiStructuralPrior');
  return {
    ...entry,
    ...(entry.status === 'OK' && missingCountries.length ? { status: 'COVERAGE_PARTIAL' } : {}),
    missingCountries,
  };
}

function composeRiskScoresInputHealth(entry, rawMeta, checks, now, containmentEvidenceByName) {
  if (!entry) return entry;
  const meta = unwrapEnvelope(parseRedisValue(rawMeta)).data;
  const sourceStatuses = {};
  for (const [id, cfg] of Object.entries(CII_INPUT_POLICY.inputs)) {
    if (cfg.sourceCheck && checks?.[cfg.sourceCheck]) sourceStatuses[id] = checks[cfg.sourceCheck].status;
  }
  const ciiInputs = assessCiiInputs(meta, now, sourceStatuses);
  const unfed = !ciiInputs.valid || ciiInputs.unfedFamilies.length > 0;
  if (!unfed && ciiInputs.dead.length === 0) return { ...entry, ciiInputs };
  const nextStatus = entry.status === 'OK' || entry.status === 'COVERAGE_PARTIAL'
    ? (unfed ? 'COVERAGE_DEGRADED' : 'COVERAGE_PARTIAL')
    : entry.status;
  // A missing, unusable, unreported, or over-quiet input means the served
  // scores lack that signal, so it is never contained. Checking the producer's
  // own report without sourceStatuses prevents a contained stale sourceCheck
  // from masking an expired or invalid quietSince clock. When every family is
  // still fed, every producer input is healthy on its own, and every dead entry
  // is only a stale-but-contained sibling source check (the scorer still read
  // and scored its retained last-good payload), riskScores inherits containment
  // from those source checks while keeping COVERAGE_PARTIAL visible in problems
  // and dataStatus.
  const existingEvidence = containmentEvidenceByName?.get('riskScores');
  const staleOnlyContained = !unfed
    && ciiInputs.dead.length > 0
    && CONTAINMENT_ELIGIBLE_STATUSES.has(nextStatus)
    && existingEvidence?.usable === true
    && Number.isFinite(existingEvidence.records)
    && existingEvidence.records > 0
    && assessCiiInputs(meta, now).dead.length === 0
    && ciiInputs.dead.every((item) => (
      item.state === 'stale'
      && typeof item.sourceCheck === 'string'
      && isContainedHealthWarning(checks?.[item.sourceCheck], containmentEvidenceByName?.get(item.sourceCheck), now)
    ));
  if (staleOnlyContained) {
    containmentEvidenceByName.set('riskScores', { ...existingEvidence, status: nextStatus });
    let earliestUntilMs = typeof entry.containmentUntil === 'string' ? Date.parse(entry.containmentUntil) : NaN;
    for (const item of ciiInputs.dead) {
      const sourceUntil = checks?.[item.sourceCheck]?.containmentUntil;
      if (typeof sourceUntil !== 'string') continue;
      const ms = Date.parse(sourceUntil);
      if (Number.isFinite(ms) && (!Number.isFinite(earliestUntilMs) || ms < earliestUntilMs)) {
        earliestUntilMs = ms;
      }
    }
    const nextEntry = {
      ...entry,
      status: nextStatus,
      ...(Number.isFinite(earliestUntilMs) ? { containmentUntil: new Date(earliestUntilMs).toISOString() } : {}),
      ciiInputs,
    };
    return nextEntry;
  }
  // Also on a stale verdict: otherwise it becomes a contained HEALTHY as the
  // seed-meta ages, while the served scores still lack the input.
  containmentEvidenceByName?.delete('riskScores');
  if (entry.status !== 'OK' && entry.status !== 'COVERAGE_PARTIAL') return { ...entry, ciiInputs };
  return { ...entry, status: nextStatus, ciiInputs };
}

function composeScorecardReadModelStatus(entry, raw, readError = false) {
  if (!entry) return entry;
  if (readError) {
    return { ...entry, status: 'REDIS_PARTIAL', readModelReady: false };
  }
  const readModelReady = Number(raw) === 1;
  if (readModelReady) return { ...entry, readModelReady: true };
  if (STATUS_COUNTS[entry.status] === 'crit' || entry.status === 'SEED_ERROR') {
    return { ...entry, readModelReady: false };
  }
  return {
    ...entry,
    status: 'COVERAGE_PARTIAL',
    seedStatus: entry.status,
    readModelReady: false,
  };
}

function composeInvestigationsIndexHealth(entry, rawMeta) {
  if (!entry) return entry;
  const meta = unwrapEnvelope(parseRedisValue(rawMeta)).data;
  if (!meta || meta.noScoredWithinSla !== true) return entry;
  if (entry.status !== 'OK' && entry.status !== 'COVERAGE_PARTIAL') return entry;
  return {
    ...entry,
    status: 'COVERAGE_DEGRADED',
    errorCode: 'no_scored_within_sla',
  };
}

function parseHealthVerdictSnapshot(raw, now, { requireChecks = true, maxAgeMs = HEALTH_VERDICT_SNAPSHOT_TTL_MS } = {}) {
  if (typeof raw !== 'string') return null;
  const snapshot = parseRedisValue(raw);
  if (!snapshot || typeof snapshot !== 'object') return null;
  if (typeof snapshot.status !== 'string' || typeof snapshot.checkedAt !== 'string') return null;
  if (!snapshot.summary || typeof snapshot.summary !== 'object') return null;
  // The compact snapshot deliberately has no `checks` map — that omission IS the
  // 20 KB saving. Only the full snapshot must carry one.
  if (requireChecks && (!snapshot.checks || typeof snapshot.checks !== 'object')) return null;

  const checkedAtMs = Date.parse(snapshot.checkedAt);
  const ageMs = now - checkedAtMs;
  // Redis expiry is the primary bound; this is a defensive guard against a
  // malformed/manual snapshot write or a future TTL regression.
  if (!Number.isFinite(checkedAtMs) || ageMs < 0 || ageMs > maxAgeMs) return null;
  return snapshot;
}

async function releaseHealthVerdictRefreshLock(lockToken) {
  if (!lockToken) return;
  // The lock key is already deployment-prefixed via healthVerdictRedisKey —
  // send the command verbatim (#7674).
  await redisPipeline([[
    'EVAL',
    HEALTH_VERDICT_RELEASE_LOCK_SCRIPT,
    '1',
    HEALTH_VERDICT_REFRESH_LOCK_KEY,
    lockToken,
  ]], 4_000, true).catch(() => null);
}

// Single source of truth for "is this check a problem?", shared by the compact
// `problems` map and the failure log. Derived from STATUS_COUNTS rather than a
// hardcoded status list: any status that buckets to `ok` is by definition not a
// problem, so adding a new ok-bucket status (NOT_CONFIGURED) can never again
// leave one problem surface silently reporting it. An unregistered status is
// treated as a problem, matching the summary's `STATUS_COUNTS[s] ?? 'warn'`.
function isProblemStatus(status) {
  return STATUS_COUNTS[status] !== 'ok';
}

function isPendingHealthEntry(entry, now) {
  return isProblemStatus(entry?.status) && healthStatusBucket(entry, now) === 'ok';
}

/**
 * True when a cached verdict still carries a health softening whose published
 * deadline has passed. Reads both snapshot shapes:
 * the full one keyed by `checks`, the compact one by `problems` and `pending`.
 */
function isExpiredDeadline(raw, now) {
  const until = Date.parse(typeof raw === 'string' ? raw : '');
  // An unparseable deadline is treated as expired: a pending entry that
  // cannot prove it is still inside its window must not be served warm.
  return !Number.isFinite(until) || now >= until;
}

// Every per-entry softening deadline a snapshot can carry, in one place. Both
// readers below walk this table instead of repeating a `hasOwnProperty` +
// `isExpiredDeadline` block per field, so adding another softening is one
// entry here rather than more near-identical branches that can drift apart.
//
// `kind` decides which `hasExpiredActivationGrace` toggle governs the field.
// `status` pins a field to one status where the field alone is not proof:
// `rolloutPendingUntil` only softens a ROLLOUT_PENDING entry, whereas the two
// content deadlines are emitted precisely when they apply.
const ENTRY_SOFTENING_DEADLINES = [
  { field: 'rolloutPendingUntil', kind: 'rollout', status: 'ROLLOUT_PENDING' },
  { field: 'contentFreshnessPendingUntil', kind: 'content', status: null },
  { field: 'staleContentGraceUntil', kind: 'content', status: null },
  { field: 'sourceFailurePendingUntil', kind: 'source', status: 'SEED_ERROR' },
  { field: 'workerControlPendingUntil', kind: 'source', status: 'SEED_ERROR' },
  { field: 'chinaCoveragePendingUntil', kind: 'source', status: null },
  { field: 'containmentUntil', kind: 'source', status: null },
  { field: 'transportGraceUntil', kind: 'source', status: 'RELAY_GATE_UNREACHABLE' },
];

function entryDeadlineRaw(entry, { field, status }) {
  if (status !== null) return entry?.status === status ? entry[field] : undefined;
  return Object.prototype.hasOwnProperty.call(entry ?? {}, field) ? entry[field] : undefined;
}

function snapshotCheckEntries(snapshot) {
  return [snapshot?.checks ?? snapshot?.problems, snapshot?.pending]
    .filter((entries) => entries && typeof entries === 'object')
    .flatMap((entries) => Object.values(entries));
}

function hasExpiredActivationGrace(snapshot, now, { includeRollout = true, includeContent = true } = {}) {
  const included = { rollout: includeRollout, content: includeContent, source: true };
  for (const entry of snapshotCheckEntries(snapshot)) {
    for (const spec of ENTRY_SOFTENING_DEADLINES) {
      if (!included[spec.kind]) continue;
      const raw = entryDeadlineRaw(entry, spec);
      if (raw !== undefined && isExpiredDeadline(raw, now)) return true;
    }
  }
  if (includeContent) {
    const summaryDeadlines = snapshot?.summary?.contentFreshnessPendingUntil;
    if (summaryDeadlines && typeof summaryDeadlines === 'object') {
      for (const deadline of Object.values(summaryDeadlines)) {
        if (isExpiredDeadline(deadline, now)) return true;
      }
    }
  }
  return false;
}

/**
 * The earliest activation deadline this snapshot promises, or Infinity when it
 * promises none. A malformed deadline resolves to `now` — the same fail-closed
 * reading isExpiredDeadline applies — so a corrupt value shortens the TTL
 * instead of pinning a snapshot no reader will accept.
 */
function nearestActivationDeadlineMs(snapshot, now) {
  let nearest = Infinity;
  const consider = (raw) => {
    const parsed = Date.parse(typeof raw === 'string' ? raw : '');
    const deadline = Number.isFinite(parsed) ? parsed : now;
    if (deadline < nearest) nearest = deadline;
  };
  for (const entry of snapshotCheckEntries(snapshot)) {
    for (const spec of ENTRY_SOFTENING_DEADLINES) {
      const raw = entryDeadlineRaw(entry, spec);
      if (raw !== undefined) consider(raw);
    }
  }
  const summaryDeadlines = snapshot?.summary?.contentFreshnessPendingUntil;
  if (summaryDeadlines && typeof summaryDeadlines === 'object') {
    for (const deadline of Object.values(summaryDeadlines)) consider(deadline);
  }
  return nearest;
}

/**
 * Cache lifetime for a verdict snapshot: the normal 60s, SHORTENED so the entry
 * cannot outlive any softening deadline it publishes.
 *
 * Expire at the deadline instead of retaining a softened verdict that every
 * reader must reject through hasExpiredActivationGrace. The next request
 * elects a refresher; concurrent waiters use its result or the retained last-known verdict.
 *
 * Floor, never ceil: the entry must die at or before the deadline, not after.
 * Redis EX has a 1s granularity, so a sub-second overhang remains possible —
 * which is why hasExpiredActivationGrace stays as the read-side backstop rather
 * than being replaced by this.
 */
function snapshotTtlSeconds(snapshot, now) {
  const nearest = nearestActivationDeadlineMs(snapshot, now);
  if (nearest === Infinity) return HEALTH_VERDICT_SNAPSHOT_TTL_SECONDS;
  const secondsUntilDeadline = Math.floor((nearest - now) / 1_000);
  return Math.min(HEALTH_VERDICT_SNAPSHOT_TTL_SECONDS, Math.max(1, secondsUntilDeadline));
}

/**
 * Bucket counts -> the endpoint's overall verdict.
 *
 * Extracted from the handler so it is reachable from tests. It used to be inline
 * arithmetic that only a replica in the test file asserted, which meant the
 * load-bearing severity claims — that EMPTY_ON_DEMAND is excused and that
 * ROLLOUT_PENDING is NOT — were pinned against a copy rather than against this
 * code. Subtracting a new bucket here would have kept every test green.
 *
 * `realWarnCount` preserves the diagnostic warning census by subtracting only
 * on-demand misses. Availability then subtracts the explicit contained subset;
 * those defects stay actionable in `summary.warn` and `problems`.
 * ROLLOUT_PENDING is never contained (#6059): it stays availability-affecting
 * until its deadline promotes a missing payload to critical.
 */
// ── Tenant-relay gateway gate probe (#8208 / #8217) ──────────────────────
//
// #8208 took checkout, the customer portal and notification channels down for
// nine hours while every credential existed in the right store: the Vercel
// build predated CONVEX_TENANT_RELAY_SECRET, so `create-checkout` answered its
// env-missing 503 before reaching Convex, and the Convex deploy predated it
// too, so every `/relay/*` route answered 401. Presence in a store proves
// nothing; only the deployed gate admitting the deployed secret does.
//
// So the sweep sends ONE credentialed, body-less POST to the gateway-role
// route. The relay's own contract makes that safe and decisive
// (convex/http.ts `authorizeTenantRelay` → `parseJsonObjectBody`): a wrong or
// missing bearer is `401 UNAUTHORIZED`; an admitted bearer with `{}` is
// `400 MISSING_FIELDS`, returned before any Convex mutation runs. Anything
// else — network error, timeout, 5xx, an unexpected 200 — is a transport
// verdict (`RELAY_GATE_UNREACHABLE`, warn), never a credential one, so a
// Convex stall cannot read as "credential fine" and a credential fault cannot
// hide behind a stall.
//
// Cost: the probe lives inside the verdict recompute, which the snapshot TTL
// and refresh lock already bound to one run per 60 s regardless of poll
// volume (~115k `?compact=1` reads/day), and it is skipped entirely when the
// gateway env is absent outside production (previews, local, the existing
// test suites). On a production build a missing var is itself the fault.
//
// Counted in `summary.total` whenever it applies, so the endpoint's partition
// invariant (`ok + warn + onDemandWarn + crit == total`) holds; the published
// examples stay pinned to the registry size by the docs-stats gate and the
// docs state that a production build reports one more. Its verdict lands in
// compact `problems`, the same set `dataStatus` and source incidents use
// (collectFailureLogProblems).
const RELAY_GATEWAY_GATE_CHECK_NAME = 'relayGatewayGate';
const RELAY_GATEWAY_GATE_ROUTE = '/relay/create-checkout';
const RELAY_GATEWAY_GATE_TIMEOUT_MS = 4_000;
const RELAY_GATEWAY_GATE_USER_AGENT = 'worldmonitor-health-relay-gate/1.0';
const RELAY_GATEWAY_GATE_ENV = ['CONVEX_SITE_URL', 'CONVEX_TENANT_RELAY_SECRET'];

// The same resolution the gateways use (api/create-checkout.ts,
// api/customer-portal.ts, api/notification-channels.ts): CONVEX_SITE_URL, or
// the `.convex.site` twin of CONVEX_URL. A deployment configured through
// CONVEX_URL alone is a supported shape and must not read as misconfigured.
function resolveRelayGatewaySiteUrl() {
  return process.env.CONVEX_SITE_URL
    ?? (process.env.CONVEX_URL ?? '').replace('.convex.cloud', '.convex.site');
}

/** Names of the gateway inputs this deployment lacks, in RELAY_GATEWAY_GATE_ENV terms. */
function relayGatewayGateMissingEnv() {
  const missing = [];
  if (!resolveRelayGatewaySiteUrl()) missing.push('CONVEX_SITE_URL');
  if (!process.env.CONVEX_TENANT_RELAY_SECRET) missing.push('CONVEX_TENANT_RELAY_SECRET');
  return missing;
}
// Last probe verdict, shared by every concurrent sweep. TTL equals the verdict
// snapshot TTL so the gate is re-asked exactly as often as the verdict itself.
// Scoped per deployment exactly like the verdict snapshot keys: preview and
// production share one Upstash, so a preview's verdict or lease must never be
// reused by production, nor a production verdict read by a preview.
// `healthVerdictRedisKey` folds VERCEL_ENV and the commit SHA in, and these
// keys are sent verbatim (no `sweepKey` prefixing), the same as the snapshot.
const RELAY_GATEWAY_GATE_PROBE_KEY = healthVerdictRedisKey(
  'health:relay-gate:v1',
  process.env.VERCEL_ENV,
  process.env.VERCEL_GIT_COMMIT_SHA,
);
const RELAY_GATEWAY_GATE_PROBE_TTL_SECONDS = HEALTH_VERDICT_SNAPSHOT_TTL_SECONDS;
// Transport grace. A single timeout or 5xx from the relay is not yet evidence
// of anything: the first RELAY_GATE_UNREACHABLE verdict carries a
// `transportGraceUntil` deadline during which it buckets as `ok` (compact
// `pending`), and only a stall that is still there when the deadline passes
// becomes an operational problem. Three verdict windows is enough for one
// blip to clear and short enough that a real outage still pages inside the
// monitor's 15-minute cadence. The verdict is kept in Redis for the grace
// PLUS the freshness window (freshness is judged on `evaluatedAt`, not the
// Redis TTL) so the streak survives between windows.
const RELAY_GATEWAY_GATE_TRANSPORT_GRACE_MS = 3 * 60 * 1_000;
// The streak must survive the slowest external health poll with NO other
// traffic. 15 minutes bounds the uptime monitors' cadence; if the previous
// verdict had already expired by the next poll, every poll would see a
// "first sighting", mint a fresh grace and park a dead relay in `pending`
// forever. Retention = freshness window + grace + one poll interval + slack;
// freshness itself is still judged on `evaluatedAt`.
const HEALTH_POLL_INTERVAL_MS = 15 * 60 * 1_000;
const RELAY_GATEWAY_GATE_PROBE_RETENTION_SECONDS =
  RELAY_GATEWAY_GATE_PROBE_TTL_SECONDS
  + (RELAY_GATEWAY_GATE_TRANSPORT_GRACE_MS + HEALTH_POLL_INTERVAL_MS + 60_000) / 1_000;

/** The previous verdict regardless of freshness, for streak continuity. */
function parsePreviousRelayGatewayGate(raw) {
  if (typeof raw !== 'string' || raw.length === 0) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && typeof parsed.status === 'string' ? parsed : null;
  } catch {
    return null;
  }
}

function withTransportGrace(fresh, previous, now) {
  if (fresh.status !== 'RELAY_GATE_UNREACHABLE') return fresh;
  // The streak anchor survives its own deadline: after the grace lapses it
  // rides in `transportGraceExpiredAt`, so an unbroken run of unreachable
  // verdicts reads as one continuous outage for as long as the predecessor is
  // retained (RELAY_GATEWAY_GATE_PROBE_RETENTION_SECONDS); a gap longer than
  // that evicts it and the next sighting is a first one.
  // Only an unreachable predecessor is carried — any other verdict in between
  // (including OK) clears the anchor, and the next failure is a first
  // sighting that earns a fresh grace.
  const carried = previous?.status === 'RELAY_GATE_UNREACHABLE'
    ? [previous.transportGraceUntil, previous.transportGraceExpiredAt]
      .find((raw) => typeof raw === 'string' && Number.isFinite(Date.parse(raw))) ?? null
    : null;
  const deadline = carried ?? new Date(now + RELAY_GATEWAY_GATE_TRANSPORT_GRACE_MS).toISOString();
  // Publish it as a softening deadline ONLY while it is still in force.
  // `transportGraceUntil` is registered in ENTRY_SOFTENING_DEADLINES, so an
  // expired one makes hasExpiredActivationGrace reject every snapshot that
  // carries it and snapshotTtlSeconds clip the TTL to a second — turning a
  // persistent relay outage into a full Redis sweep on every single health
  // poll instead of one warm read (#8282 review). The relay itself is not
  // re-probed at that rate: readOrProbeRelayGatewayGate reuses a cached
  // verdict inside its own freshness window before it ever takes the lease.
  // That holds whenever a reusable verdict is in the cache — so not when the
  // stored record is an unprobed follower fallback, and not when a probe's
  // own publish failed. Both leave the next sweep to probe again.
  return isExpiredDeadline(deadline, now)
    ? { ...fresh, transportGraceExpiredAt: deadline }
    : { ...fresh, transportGraceUntil: deadline };
}

function parseCachedRelayGatewayGate(raw, now) {
  if (typeof raw !== 'string' || raw.length === 0) return null;
  let parsed;
  try { parsed = JSON.parse(raw); } catch { return null; }
  if (!parsed || typeof parsed !== 'object' || typeof parsed.status !== 'string') return null;
  // A persisted follower fallback is a predecessor for the grace streak,
  // never a verdict to serve warm: nobody probed, so the next sweep must.
  if (parsed.probed === false) return null;
  const evaluatedAt = Date.parse(parsed.evaluatedAt ?? '');
  if (!Number.isFinite(evaluatedAt) || evaluatedAt > now) return null;
  if (now - evaluatedAt >= RELAY_GATEWAY_GATE_PROBE_TTL_SECONDS * 1_000) return null;
  return parsed;
}

// The owner's publish is guarded by its lease token (KEYS[1] = lease,
// KEYS[2] = verdict): an owner paused past its 10 s lease resumes to find a
// successor that already probed and published, and an unconditional SET here
// would let its OLDER verdict overwrite the newer one — an old OK masking a
// new rejection, or an old failure replacing a recovery. Losing the lease
// means losing the right to publish; the sweep still reports what it saw.
const RELAY_GATEWAY_GATE_OWNER_PUBLISH_SCRIPT = [
  "if redis.call('get', KEYS[1]) == ARGV[1] then",
  "  return redis.call('set', KEYS[2], ARGV[2], 'EX', ARGV[3])",
  'end',
  'return 0',
].join('\n');

// Compare-and-set for the follower fallback: publish only if the key still
// holds what the follower last read (ARGV[1], '' for absent), so a verdict
// the owner landed between the last poll and this write is never clobbered.
const RELAY_GATEWAY_GATE_FALLBACK_PUBLISH_SCRIPT = [
  "local current = redis.call('get', KEYS[1])",
  "if current == false then current = '' end",
  'if current == ARGV[1] then',
  "  return redis.call('set', KEYS[1], ARGV[2], 'EX', ARGV[3])",
  'end',
  'return 0',
].join('\n');

// Single-flight population. When no verdict is cached, exactly one sweep may
// probe: it takes a short `SET NX` lease, probes, publishes the verdict and
// releases. Every other sweep that finds the lease taken polls for the
// published verdict for as long as the probe itself may run; if none appears
// in that budget it reports the gate as unclassified (`RELAY_GATE_UNREACHABLE`,
// warn) rather than either probing itself or vouching for a credential it
// never checked. The lease outlives the probe budget so a crashed owner
// cannot wedge the gate for longer than one snapshot.
const RELAY_GATEWAY_GATE_LEASE_KEY = `${RELAY_GATEWAY_GATE_PROBE_KEY}:lease`;
const RELAY_GATEWAY_GATE_LEASE_TTL_SECONDS = 10;
const RELAY_GATEWAY_GATE_FOLLOWER_POLL_MS = 250;
// Redis budget for the cache read, the lease and the verdict publish.
const RELAY_GATEWAY_GATE_REDIS_TIMEOUT_MS = 2_000;
// A follower must outwait the owner's WHOLE critical path — the relay probe,
// then the verdict publish (its own Redis timeout), plus polling slack —
// otherwise a follower that happens to be the 15-minute monitor request
// gives up a moment before the verdict lands and pages a false
// RELAY_GATE_UNREACHABLE. The lease TTL below stays longer than this wait.
const RELAY_GATEWAY_GATE_FOLLOWER_WAIT_MS =
  RELAY_GATEWAY_GATE_TIMEOUT_MS + RELAY_GATEWAY_GATE_REDIS_TIMEOUT_MS + 1_000;

async function readOrProbeRelayGatewayGate({
  now,
  // Cache validation reads the live clock, not the sweep's fixed `now`: a
  // follower polls for a verdict the lease owner publishes AFTER this sweep
  // began, and that verdict's `evaluatedAt` is later than `now`. Validating
  // against `now` would reject it as future-dated and persist a false
  // RELAY_GATE_UNREACHABLE in both snapshots. `now` still stamps any verdict
  // this sweep creates itself.
  clock = Date.now,
  key,
  leaseKey,
  ctx,
  fetchImpl,
  followerWaitMs = RELAY_GATEWAY_GATE_FOLLOWER_WAIT_MS,
  followerPollMs = RELAY_GATEWAY_GATE_FOLLOWER_POLL_MS,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  // The caller's per-request budget (createHealthRequestBudget). Every Redis
  // call and the probe time out at min(own timeout, remaining budget); when
  // it runs out this throws HealthBudgetExhaustedError rather than publish an
  // observation the deadline, not the gate, produced.
  budget = null,
} = {}) {
  // A deployment that would not report the gate at all (no gateway env
  // outside a production build) touches neither the cache nor the lease.
  if (!probeRelayGatewayGateApplies()) return null;
  const timeoutMs = (ms) => (budget ? budget.clamp(ms) : ms);
  const checkBudget = () => {
    if (budget?.exhausted()) throw new HealthBudgetExhaustedError();
  };
  let lastRaw = null;
  const readCached = async () => {
    checkBudget();
    const cached = await redisPipeline([['GET', key]], timeoutMs(RELAY_GATEWAY_GATE_REDIS_TIMEOUT_MS), true).catch(() => null);
    lastRaw = cached?.[0]?.result ?? null;
    return parseCachedRelayGatewayGate(lastRaw, clock());
  };
  const reused = await readCached();
  if (reused) return reused;
  // Whatever was cached, fresh or not, is the previous verdict for the
  // transport-grace streak (see withTransportGrace).
  const previous = parsePreviousRelayGatewayGate(lastRaw);

  // The lease carries a per-sweep token and is released with the same
  // compare-and-delete script as the verdict refresh lock: if the TTL lapses
  // mid-probe and another sweep takes the lease, an unconditional DEL here
  // would free the successor's lease and let a third sweep overlap it.
  const leaseToken = `${now}:${crypto.randomUUID()}`;
  checkBudget();
  const lease = await redisPipeline(
    [['SET', leaseKey, leaseToken, 'EX', String(RELAY_GATEWAY_GATE_LEASE_TTL_SECONDS), 'NX']],
    timeoutMs(RELAY_GATEWAY_GATE_REDIS_TIMEOUT_MS),
    true,
  ).catch(() => null);
  const ownsLease = lease?.[0]?.result === 'OK';

  // The follower path: wait for whoever holds the lease to publish, then
  // adopt that verdict; if none lands in the probe budget, report the gate
  // unclassified with transport grace. Taken by a sweep that lost the lease
  // race AND by an owner that lost its lease mid-probe (below).
  // `own` is set by an owner whose publish result was indeterminate: it did
  // probe, so if no newer verdict appears its own observation stands rather
  // than an unclassified fallback it would have to invent.
  const follow = async (own = null) => {
    const deadline = Math.min(Date.now() + followerWaitMs, budget ? budget.workDeadline : Infinity);
    while (Date.now() < deadline) {
      await sleep(followerPollMs);
      const published = await readCached();
      if (published) return published;
    }
    // A wait the request deadline cut short proves nothing about the owner.
    checkBudget();
    if (own) return own;
    if (!probeRelayGatewayGateApplies()) return null;
    // Same grace as a directly probed unreachable verdict: one slow or crashed
    // owner is a single observation, not yet a problem. `lastRaw` is the last
    // cached verdict the polls saw, so a carried deadline still carries.
    const fallback = withTransportGrace({
      role: 'gateway',
      route: RELAY_GATEWAY_GATE_ROUTE,
      evaluatedAt: new Date(now).toISOString(),
      status: 'RELAY_GATE_UNREACHABLE',
      error: 'another sweep holds the probe lease and published no verdict within the probe budget',
      hint: 'This sweep did not probe the gate itself (single-flight). Persistent across sweeps = the probing sweep keeps timing out against Convex.',
    }, parsePreviousRelayGatewayGate(lastRaw), now);
    // Persist the deadline, not just the snapshot: if the owner died without
    // publishing and nothing else sweeps, the next monitor run (one interval
    // later, after the snapshot expired) would otherwise find no predecessor
    // and mint a fresh grace — one more interval before a dead relay pages.
    // `probed: false` keeps it a predecessor only (see parseCachedRelayGatewayGate).
    const published = await redisPipeline([[
      'EVAL',
      RELAY_GATEWAY_GATE_FALLBACK_PUBLISH_SCRIPT,
      '1',
      key,
      typeof lastRaw === 'string' ? lastRaw : '',
      JSON.stringify({ ...fallback, probed: false }),
      String(RELAY_GATEWAY_GATE_PROBE_RETENTION_SECONDS),
    ]], timeoutMs(RELAY_GATEWAY_GATE_REDIS_TIMEOUT_MS), true).catch(() => null);
    // Anything but an explicit 'OK' means a verdict may have landed between
    // this sweep's last poll and the CAS. Returning the fabricated fallback
    // then lets handleHealth write it over the owner's real answer, hiding a
    // fresh rejection as pending for a whole monitor run (#8282 review).
    if (published?.[0]?.result !== 'OK') {
      const winner = await readCached();
      if (winner) return winner;
    }
    return fallback;
  };

  if (!ownsLease) return follow();

  try {
    checkBudget();
    const probed = await probeRelayGatewayGate({ now, fetchImpl, timeoutMs: timeoutMs(RELAY_GATEWAY_GATE_TIMEOUT_MS) });
    // A probe the deadline cut short is not a verdict on the gate. Nothing is
    // published; the finally releases the lease for the next sweep.
    checkBudget();
    if (!probed) return null;
    const fresh = withTransportGrace(probed, previous, now);
    // Publish before releasing so a follower never sees a free lease and an
    // empty cache in the same instant, and only while the lease still holds
    // this sweep's token (see RELAY_GATEWAY_GATE_OWNER_PUBLISH_SCRIPT).
    // Retained past the freshness window so the next sweep can still see
    // this verdict as its predecessor.
    const published = await redisPipeline([[
      'EVAL',
      RELAY_GATEWAY_GATE_OWNER_PUBLISH_SCRIPT,
      '2',
      leaseKey,
      key,
      leaseToken,
      JSON.stringify(fresh),
      String(RELAY_GATEWAY_GATE_PROBE_RETENTION_SECONDS),
    ]], timeoutMs(RELAY_GATEWAY_GATE_REDIS_TIMEOUT_MS), true).catch(() => null);
    // Only an explicit 'OK' proves this verdict landed while the lease was
    // still ours. A refusal (0) means the lease lapsed mid-probe and a
    // successor owns the gate; an indeterminate result (timeout, error,
    // malformed reply) may hide the same thing. Either way this sweep's
    // verdict may be the older one, and handleHealth would write it into the
    // health snapshot for the snapshot TTL — so follow the current owner. On
    // an indeterminate result the own verdict stands if nothing newer lands.
    const result = published?.[0]?.result;
    if (result === 'OK') return fresh;
    return follow(result === 0 ? null : fresh);
  } finally {
    const release = redisPipeline([[
      'EVAL',
      HEALTH_VERDICT_RELEASE_LOCK_SCRIPT,
      '1',
      leaseKey,
      leaseToken,
    ]], RELAY_GATEWAY_GATE_REDIS_TIMEOUT_MS, true).catch(() => {});
    if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(release);
    else await release;
  }
}

/** True when this deployment would report the gate at all (see probeRelayGatewayGate's omit rule). */
function probeRelayGatewayGateApplies() {
  const configured = relayGatewayGateMissingEnv().length === 0;
  const isProductionBuild = process.env.VERCEL === '1' && process.env.VERCEL_ENV === 'production';
  return configured || isProductionBuild;
}

// The default forwards through a wrapper rather than capturing `globalThis.fetch`
// itself: on Edge runtimes the native implementation requires its global
// receiver, and a detached call throws — which would have read here as
// RELAY_GATE_UNREACHABLE on every sweep. AGENTS.md bans `fetch.bind` for the
// stale-reference reason; the arrow keeps both the receiver and the current
// (possibly wrapped) global.
async function probeRelayGatewayGate({
  now = Date.now(),
  fetchImpl = (...args) => globalThis.fetch(...args),
  timeoutMs = RELAY_GATEWAY_GATE_TIMEOUT_MS,
} = {}) {
  const missing = relayGatewayGateMissingEnv();
  const base = {
    role: 'gateway',
    route: RELAY_GATEWAY_GATE_ROUTE,
    evaluatedAt: new Date(now).toISOString(),
  };
  if (missing.length > 0) {
    // "Production build" means a build Vercel is actually running (`VERCEL=1`
    // is the platform's own system variable, present at runtime), in the
    // production environment. Suites that set VERCEL_ENV=production on a
    // laptop to model rollout semantics carry no tenant secret and must keep
    // reading as they did; a missing var only becomes the fault on the build
    // that serves paying customers.
    const isProductionBuild = process.env.VERCEL === '1' && process.env.VERCEL_ENV === 'production';
    if (!isProductionBuild) return null;
    return {
      ...base,
      status: 'RELAY_GATE_MISCONFIGURED',
      missing,
      hint: `This production build cannot see ${missing.map((name) => (name === 'CONVEX_SITE_URL' ? 'CONVEX_SITE_URL (or CONVEX_URL)' : name)).join(', ')}; the gateways answer 503 before reaching Convex. Set the value, then redeploy production; scripts/vercel-ignore.sh builds a same-commit redeploy on main (#8216).`,
    };
  }
  // The bearer is the tenant secret, so it never leaves over anything but
  // TLS: a malformed or `http:` CONVEX_SITE_URL is a misconfiguration, not a
  // transport failure, and is reported without a request being made.
  // The target is built exactly as the gateways build theirs — the configured
  // string with the route appended (api/create-checkout.ts:172) — so a value
  // carrying a path or a trailing slash is probed at the same endpoint the
  // paying path would hit, not at a normalised origin that may be healthy
  // while the real one is not. Parsing is for the https check only.
  let target;
  try {
    const configured = resolveRelayGatewaySiteUrl();
    const site = new URL(configured);
    if (site.protocol !== 'https:') throw new Error(`protocol ${site.protocol}`);
    target = `${configured}${RELAY_GATEWAY_GATE_ROUTE}`;
  } catch (error) {
    const isProductionBuild = process.env.VERCEL === '1' && process.env.VERCEL_ENV === 'production';
    if (!isProductionBuild) return null;
    return {
      ...base,
      status: 'RELAY_GATE_MISCONFIGURED',
      invalid: ['CONVEX_SITE_URL'],
      error: String(error?.message ?? error),
      hint: 'CONVEX_SITE_URL must be an https: origin; the gateway credential is never sent over plaintext, so no probe was made.',
    };
  }
  const startedAt = Date.now();
  let response;
  try {
    response = await fetchImpl(target, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${process.env.CONVEX_TENANT_RELAY_SECRET}`,
        'User-Agent': RELAY_GATEWAY_GATE_USER_AGENT,
      },
      body: '{}',
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    return {
      ...base,
      status: 'RELAY_GATE_UNREACHABLE',
      latencyMs: Date.now() - startedAt,
      error: String(error?.message ?? error),
      hint: 'The Convex relay did not answer the gate probe; a credential verdict needs a reachable gate. Persistent over several sweeps = Convex outage or a wrong CONVEX_SITE_URL.',
    };
  }
  const latencyMs = Date.now() - startedAt;
  let body = null;
  try { body = await response.json(); } catch { /* non-JSON is classified by status alone */ }
  if (response.status === 401) {
    return {
      ...base,
      status: 'RELAY_GATE_REJECTED',
      httpStatus: 401,
      latencyMs,
      hint: 'The deployed Convex gate does not admit this build\'s CONVEX_TENANT_RELAY_SECRET. Either side can be stale: a value written after the last `convex deploy` reads as undefined inside deployed functions until the next push (#8217). Redeploy Convex, then confirm this check returns OK.',
    };
  }
  if (response.status === 400 && body?.error === 'MISSING_FIELDS') {
    return { ...base, status: 'OK', httpStatus: 400, latencyMs };
  }
  return {
    ...base,
    status: 'RELAY_GATE_UNREACHABLE',
    httpStatus: response.status,
    latencyMs,
    error: typeof body?.error === 'string' ? body.error : `unexpected HTTP ${response.status}`,
    hint: 'The gate answered something other than 401 or 400 MISSING_FIELDS, so this sweep cannot classify the credential. Persistent over several sweeps = relay contract drift or a Convex fault.',
  };
}

function computeOverallStatus(counts, totalChecks) {
  const realWarnCount = counts.warn - counts.onDemandWarn;
  const containedWarnCount = Number.isInteger(counts.containedWarn)
    && counts.containedWarn >= 0
    && counts.containedWarn <= realWarnCount
    ? counts.containedWarn
    : 0;
  const availabilityWarnCount = realWarnCount - containedWarnCount;
  const critCount = counts.crit;

  if (critCount > 0) {
    // Critical severity is shared by both verdicts. The threshold scales with
    // registry size so adding keys does not silently raise the page-out bar.
    const overall = critCount / totalChecks <= 0.03 ? 'DEGRADED' : 'UNHEALTHY';
    return {
      overall,
      diagnosticOverall: overall,
      realWarnCount,
      critCount,
    };
  }

  const diagnosticOverall = realWarnCount > 0 ? 'WARNING' : 'HEALTHY';
  const overall = availabilityWarnCount === 0
    && containedWarnCount / totalChecks <= 0.03
    ? 'HEALTHY'
    : 'WARNING';

  return {
    overall,
    diagnosticOverall,
    realWarnCount,
    critCount,
  };
}

// Failure-log / ?history=1 problem set. Distinct from the compact `problems` map
// because EMPTY_ON_DEMAND, active stale-content grace and an in-window rollout
// are not active faults. All remain visible in diagnostics without polluting
// the incident signature. ROLLOUT_PENDING keeps its warn bucket for
// availability (#6059); only its incident is deferred, because a producer that
// never publishes reads EMPTY once `rolloutPendingUntil` passes and alerts then.
function collectFailureLogProblems(checks, now = Date.now()) {
  const entries = Object.entries(checks)
    .filter(([, c]) => (
      isProblemStatus(c.status)
      && healthStatusBucket(c, now) !== 'ok'
      && c.status !== 'EMPTY_ON_DEMAND'
      && !(c.status === 'ROLLOUT_PENDING' && !isExpiredDeadline(c.rolloutPendingUntil, now))
    ));
  return {
    problemKeys: entries.map(([k, c]) => `${k}:${c.status}${c.seedAgeMin != null ? `(${c.seedAgeMin}min)` : ''}`),
    // The dedupe signature uses only key:status (no age) so a long STALE_SEED
    // window doesn't produce a new log entry on every poll.
    sigKeys: entries.map(([k, c]) => `${k}:${c.status}`).sort(),
  };
}

function buildFailureLogPersistencePlan({
  verdict,
  diagnostics,
  containedWarnCount,
  previousSignature,
  now,
}) {
  const {
    overall: availabilityOverall,
    diagnosticOverall,
    critCount,
    realWarnCount: warnCount,
  } = verdict;
  const { problemKeys, sigKeys } = diagnostics;

  if (problemKeys.length === 0) {
    // A later recurrence of the same problem set is a new incident only after
    // a diagnostic recovery, independent of the public availability verdict.
    return {
      action: 'clear',
      commands: [['DEL', 'health:failure-log-sig']],
    };
  }

  const entry = {
    at: new Date(now).toISOString(),
    status: diagnosticOverall,
    ...(diagnosticOverall !== availabilityOverall
      ? { availabilityStatus: availabilityOverall, containedWarnCount }
      : {}),
    critCount,
    warnCount,
    problems: problemKeys,
  };
  const signature = `${diagnosticOverall}|${sigKeys.join(',')}`;
  const appendIncident = signature !== previousSignature;
  const commands = [
    ['SET', 'health:last-failure', JSON.stringify(entry), 'EX', 86400],
  ];

  if (appendIncident) {
    commands.push(
      ['LPUSH', 'health:failure-log', JSON.stringify(entry)],
      ['LTRIM', 'health:failure-log', 0, 49],
    );
  }

  // Refresh history and its signature together while an incident is active:
  // neither duplicate it after 24h nor lose its only history entry after 7d.
  commands.push(
    ['EXPIRE', 'health:failure-log', 86400 * 7],
    ['SET', 'health:failure-log-sig', signature, 'EX', 86400],
  );

  return {
    action: 'persist',
    appendIncident,
    entry,
    signature,
    commands,
  };
}

// Health is the only source of truth for ingestion incidents. Each
// `source:status` in the actionable problem set (collectFailureLogProblems)
// opens, or regresses, one Sentry issue grouped by source and status.
// HEALTH_INCIDENT_ALERTS_KEY records only incidents Sentry ACCEPTED, separately
// from the failure-log signature, so a failed delivery stays pending and is
// retried by the next sweep instead of being suppressed as already reported.
// A source that recovers leaves the record, so a recurrence alerts again.
const HEALTH_INCIDENT_ALERTS_KEY = 'health:incident-alerts';
const HEALTH_INCIDENT_ALERTS_TTL_SECONDS = 86400 * 7;

// null (no record yet) is an empty record; anything else that is not an array
// of strings is unreadable and returns null, so a corrupt record can neither
// re-alert accepted incidents nor be overwritten.
function parseAlertedIncidents(raw) {
  if (raw === null || raw === undefined) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) && parsed.every((key) => typeof key === 'string') ? parsed : null;
  } catch {
    return null;
  }
}

// The name an incident is recorded under once Sentry accepted it. A failure
// that only the operator can clear carries its cause, so an earlier warning
// with the same status cannot hide it.
function incidentRecordKey(key, checks) {
  const check = checks[key.slice(0, key.lastIndexOf(':'))];
  return check?.operatorAction ? `${key}:${check.errorCode}` : key;
}

function pendingIncidentKeys(alertedRaw, sigKeys) {
  const alerted = new Set(parseAlertedIncidents(alertedRaw) ?? []);
  return sigKeys.filter((key) => !alerted.has(key));
}

/**
 * Whether a `<source>:<status>` incident should go to Sentry now. A late
 * government release is held back until its content is more than
 * GOVERNMENT_RELEASE_INCIDENT_GRACE_MIN past its limit. Without a readable
 * content age, or with a future-dated one, nothing is held back: both point
 * at our parser or bad upstream data, not a late publisher.
 */
function isReportableIncident(key, checks) {
  const separator = key.lastIndexOf(':');
  const name = key.slice(0, separator);
  if (key.slice(separator + 1) !== 'STALE_CONTENT' || !GOVERNMENT_RELEASE_KEYS.has(name)) return true;
  const { contentAgeMin, maxContentAgeMin } = checks[name] ?? {};
  if (!Number.isFinite(contentAgeMin) || !Number.isFinite(maxContentAgeMin)) return true;
  // A future-dated item (negative age) is bad data, not a late publisher.
  if (contentAgeMin < 0) return true;
  return contentAgeMin > maxContentAgeMin + GOVERNMENT_RELEASE_INCIDENT_GRACE_MIN;
}

// A held-back incident is never recorded as alerted, so each sweep re-checks
// it and it reports on the first sweep after its grace runs out.
function reportableIncidentKeys(keys, checks) {
  return keys.filter((key) => isReportableIncident(key, checks));
}

// The next record: still-active incidents already accepted, plus the ones
// accepted this sweep. Recovered and undelivered incidents are left out.
function nextAlertedIncidents(alertedRaw, sigKeys, delivered) {
  const active = new Set(sigKeys);
  const kept = (parseAlertedIncidents(alertedRaw) ?? []).filter((key) => active.has(key));
  return [...new Set([...kept, ...delivered])].sort();
}

// Fields that say why a non-freshness status fired. COVERAGE_PARTIAL has
// several causes and CHINA_DEGRADED names its failing entries only in
// `problems`; without these an incident carries no cause (WORLDMONITOR-1D6).
const SOURCE_INCIDENT_DIAGNOSTIC_FIELDS = [
  'minRecordCount', 'rankableRecordCount', 'minRankableRecordCount', 'operatorAction',
  'poolCounts', 'minPoolCounts', 'coverage', 'decisionGroups', 'failedDatasets',
  'dominantFailureMode', 'lastSourceFailureCode', 'consecutiveSourceFailures',
  'sourceHealth',
  'chinaStatus', 'seedStatus', 'counts', 'problems', 'degradedStreak', 'degradedProblemKey', 'reason',
  // Set by the composers after classification: chokepoint transits missing
  // their measurable inputs, the CII input audit, the read-model gate, and the
  // vulnerability floors a COVERAGE_PARTIAL compares against.
  'usableCount', 'fullyCoveredCount', 'missingInputs',
  'missingMeasurable', 'missingCountries', 'ciiInputs', 'readModelReady', 'requiredVulnerabilityCoverage',
];
// Per-field cap on the serialized value: a coverage block can list every
// country, and Sentry rejects oversized events whole.
const SOURCE_INCIDENT_FIELD_MAX_CHARS = 4_000;

/**
 * A check field as it goes into a Sentry incident: unchanged when small, else
 * its first SOURCE_INCIDENT_FIELD_MAX_CHARS characters (JSON for objects) and
 * a truncation mark. Strings are capped too: `degradedProblemKey` is a
 * serialized copy of the China problems.
 */
function boundedIncidentValue(value) {
  if (value === null || (typeof value !== 'object' && typeof value !== 'string')) return value;
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return text.length <= SOURCE_INCIDENT_FIELD_MAX_CHARS
    ? value
    : `${text.slice(0, SOURCE_INCIDENT_FIELD_MAX_CHARS)}…[truncated]`;
}

/**
 * Whether this sweep should open Sentry source incidents.
 *
 * Preview/development Vercel deployments share Sentry with production but
 * read deployment-prefixed Redis keys that no seeder fills (#12567).
 * `isProductionBuild` (`VERCEL=1` && `VERCEL_ENV=production`) is the hosted
 * production deployment. Non-Vercel runtimes (self-hosted, Railway) have no
 * prefix and must keep reporting: `RELAY_GATE_MISCONFIGURED` omits off that
 * build because it is a Vercel tenant-secret fault, not a source incident.
 */
function shouldReportSourceIncidents() {
  const isProductionBuild = process.env.VERCEL === '1' && process.env.VERCEL_ENV === 'production';
  return process.env.VERCEL !== '1' || isProductionBuild;
}

/**
 * Report one `<source>:<status>` incident to Sentry with the check fields that
 * say how stale it is and why it fired. Resolves true when Sentry accepted it.
 */
async function reportSourceIncident(key, checks, ctx, capture = captureSilentError) {
  const separator = key.lastIndexOf(':');
  const name = key.slice(0, separator);
  const status = key.slice(separator + 1);
  const check = checks[name] ?? {};
  const extra = {};
  for (const field of ['records', 'seedAgeMin', 'maxStaleMin', 'contentAgeMin', 'maxContentAgeMin', 'errorCode']) {
    if (check[field] !== undefined) extra[field] = check[field];
  }
  for (const field of SOURCE_INCIDENT_DIAGNOSTIC_FIELDS) {
    if (check[field] !== undefined && check[field] !== null) extra[field] = boundedIncidentValue(check[field]);
  }
  // Only the operator can clear an exhausted upstream account, so it pages as
  // an action, separately from ordinary source warnings.
  const operatorAction = typeof check.operatorAction === 'string' && check.operatorAction
    ? check.operatorAction : null;
  return await capture(new Error(`Health source incident: ${name} ${status}`), {
    level: operatorAction ? 'error' : 'warning',
    fingerprint: operatorAction
      ? ['health-source-incident', name, status, 'action-required', String(check.errorCode)]
      : ['health-source-incident', name, status],
    tags: {
      health_source: name,
      health_status: status,
      ...(operatorAction ? { health_action_required: 'true' } : {}),
    },
    extra,
    ctx,
  }) === true;
}

// `status` is platform availability, the verdict uptime monitors keyword-match;
// a contained source warning leaves it HEALTHY (#7939). `dataStatus` is the
// strict ingestion verdict over the same summary, so no source defect is ever
// invisible at the top level. Its values never contain the word HEALTHY.
function dataStatusFromSummary(summary) {
  if (summary?.crit > 0) return 'CRITICAL';
  if (summary?.warn > 0) return 'DEGRADED';
  return 'OK';
}

function operatorActionsFromChecks(checks) {
  const actions = [];
  for (const [name, check] of Object.entries(checks ?? {})) {
    if (typeof check?.operatorAction !== 'string' || !check.operatorAction) continue;
    actions.push({
      source: name,
      action: check.operatorAction,
      errorCode: check.errorCode ?? null,
    });
  }
  return actions;
}

function healthResponseBody(snapshot, compact) {
  const actions = operatorActionsFromChecks(snapshot.checks ?? snapshot.problems);
  const body = {
    status: snapshot.status,
    dataStatus: dataStatusFromSummary(snapshot.summary),
    summary: snapshot.summary,
    ...(actions.length > 0 ? { operatorActions: actions } : {}),
    checkedAt: snapshot.checkedAt,
  };

  if (!compact) {
    body.checks = snapshot.checks;
    return body;
  }

  const entries = snapshot.checks
    ? Object.entries(snapshot.checks).filter(
      ([name, check]) => (
        isProblemStatus(check.status)
        || (
          name === 'chinaCoverage'
          && typeof check.chinaStatus === 'string'
          && check.chinaStatus !== 'healthy'
        )
      ),
    )
    : Object.entries({ ...(snapshot.pending ?? {}), ...(snapshot.problems ?? {}) });
  const evaluatedAt = Date.parse(snapshot.checkedAt);
  const problems = Object.fromEntries(entries.filter(([, check]) => !isPendingHealthEntry(check, evaluatedAt)));
  const pending = Object.fromEntries(entries.filter(([, check]) => isPendingHealthEntry(check, evaluatedAt)));
  // Older compact snapshots may predate the operator-only China health
  // projection. Reduce it to the public verdict again at the response boundary
  // so a cached value cannot leak source freshness details to anonymous status
  // readers while its warning still reconciles with summary.warn.
  // Same rule, applied per field rather than per check (#6060): a check's
  // STATUS is public, but its named entities are operator-only. `staleCountries`
  // and the decision-group breakdown identify WHICH source is degraded, which
  // is exactly what the per-entry chinaDecisionSignals projection below exists to
  // withhold. `chinaRow` (#6395) names a country and says which part of a JODI
  // source is unusable, so it falls under the same rule. Runs on both shapes so
  // a cached compact snapshot written before this rule is scrubbed on the way
  // out too.
  for (const collection of [problems, pending]) {
    for (const [name, check] of Object.entries(collection)) {
      if (name === 'chinaDecisionSignals') {
        collection[name] = { status: check?.status };
        for (const { field } of ENTRY_SOFTENING_DEADLINES) {
          if (Object.prototype.hasOwnProperty.call(check ?? {}, field)) {
            collection[name][field] = check[field];
          }
        }
        continue;
      }
      if (check?.contentFreshness === undefined
        && check?.decisionGroups === undefined
        && check?.chinaRow === undefined
        && check?.ciiInputs === undefined
        && check?.unmeasuredCountries === undefined
        && check?.missingExpectedCountries === undefined) continue;
      // `ciiInputs` names which CII sources are unconfigured or dead.
      const {
        contentFreshness: _detail,
        unmeasuredCountries: _unmeasuredCountries,
        missingExpectedCountries: _missingExpectedCountries,
        decisionGroups: _groups,
        chinaRow: _chinaRow,
        ciiInputs: _ciiInputs,
        ...publicFields
      } = check;
      collection[name] = publicFields;
    }
  }
  if (Object.keys(problems).length > 0) body.problems = problems;
  if (Object.keys(pending).length > 0) body.pending = pending;
  return body;
}

/**
 * The compact snapshot stored in Redis is byte-for-byte the body a `?compact=1`
 * request returns. Deriving it from the same function that renders the response
 * means the cached form can never drift from the live form.
 */
function buildCompactVerdictSnapshot(snapshot) {
  return healthResponseBody(snapshot, true);
}

function healthResponse(snapshot, compact, headers, { stale = false } = {}) {
  let responseHeaders = headers;
  if (compact) {
    const { 'CF-Cache-Status': _bypassMarker, ...base } = headers;
    responseHeaders = {
      ...base,
      'Cache-Control': 'no-store, max-age=0',
      'CDN-Cache-Control': 'no-store',
    };
  }

  const body = healthResponseBody(snapshot, compact);
  // `status` stays the verdict so keyword monitors keep matching; `stale`
  // tells a reader that `checkedAt` predates this response's refresh window.
  if (stale) Object.assign(body, { stale: true, staleReason: 'REFRESH_PENDING' });
  return new Response(JSON.stringify(body, null, compact ? 0 : 2), {
    status: 200,
    headers: responseHeaders,
  });
}

function healthRefreshPendingResponse(headers) {
  return jsonResponse({
    status: 'REFRESH_PENDING',
    error: 'Health refresh is pending. Retry shortly.',
    retryAfterSeconds: 3,
  }, 503, { ...headers, 'Retry-After': '3' });
}

// A request that does not own the refresh lease never sweeps. It serves the
// last published verdict as stale; only without one does it answer 503. A
// last-known verdict past an activation deadline is refused for the same
// reason a fresh snapshot is (hasExpiredActivationGrace).
async function lastKnownOrRefreshPendingResponse(compact, headers, snapshotNow, timeoutMs = HEALTH_VERDICT_LAST_KNOWN_READ_TIMEOUT_MS) {
  if (timeoutMs < HEALTH_VERDICT_MIN_REDIS_TIMEOUT_MS) return healthRefreshPendingResponse(headers);
  const key = compact ? HEALTH_VERDICT_COMPACT_LAST_KNOWN_KEY : HEALTH_VERDICT_LAST_KNOWN_KEY;
  const result = await redisPipeline([['GET', key]], timeoutMs, true).catch(() => null);
  const snapshot = result?.[0]?.error ? null : parseHealthVerdictSnapshot(result?.[0]?.result, snapshotNow(), {
    requireChecks: !compact,
    maxAgeMs: HEALTH_VERDICT_LAST_KNOWN_TTL_SECONDS * 1_000,
  });
  if (!snapshot || hasExpiredActivationGrace(snapshot, snapshotNow())) return healthRefreshPendingResponse(headers);
  return healthResponse(snapshot, compact, headers, { stale: true });
}

export async function handleHealth(req, ctx, options = {}) {
  // `workBudgetMs` is a test seam, like `now`: lease-fencing suites model an
  // owner paused past its 30 s lease, which the default budget would cut short.
  const budget = createHealthRequestBudget(Date.now(), options.workBudgetMs);
  const hasInjectedClock = Object.prototype.hasOwnProperty.call(options, 'now');
  const now = hasInjectedClock ? options.now : Date.now();
  // The explicit clock is a deterministic test seam. Production callers keep
  // sampling wall time after Redis I/O so a snapshot that expires in flight is
  // not served as fresh merely because the request started before its TTL.
  const snapshotNow = () => (hasInjectedClock ? now : Date.now());
  if (isDisallowedOrigin(req)) {
    return new Response('Forbidden', { status: 403 });
  }

  const cors = getCorsHeaders(req, 'GET, OPTIONS');
  const headers = {
    'Content-Type': 'application/json',
    'Cache-Control': 'private, no-store, max-age=0',
    'CDN-Cache-Control': 'no-store',
    'CF-Cache-Status': 'BYPASS',
    ...cors,
  };

  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers });
  }

  const url = new URL(req.url);
  const compact = url.searchParams.get('compact') === '1';
  const wantsHistory = url.searchParams.get('history') === '1';
  // The owner ran out of request budget: serve the last published verdict as
  // stale rather than hang past the edge first-byte limit. The refresh lease
  // is left to lapse on its TTL (every write this owner may still have in
  // flight is token-fenced), which also keeps a degraded Redis from being hit
  // by back-to-back full sweeps.
  const deadlineFallback = () => {
    console.warn('[health] request deadline exhausted; serving the last-known verdict');
    return lastKnownOrRefreshPendingResponse(compact, headers, snapshotNow, budget.fallbackTimeout());
  };

  if (!compact || wantsHistory) {
    const keyCheck = await validateApiKey(req, { forceKey: true });
    if (keyCheck.required && !keyCheck.valid) {
      const error = keyCheck.error === USER_API_KEY_GATEWAY_VALIDATION_ERROR
        ? 'Invalid API key'
        : keyCheck.error;
      // RFC 7235 §3.1 requires WWW-Authenticate on every 401. The challenge
      // must reflect what this gate actually accepts: validateApiKey reads the
      // X-WorldMonitor-Key / X-Api-Key headers (or tester cookies) — never
      // Authorization: Bearer — so advertising a Bearer/OAuth challenge here
      // sent agents down a flow that cannot succeed (post-#4867 review). The
      // hint exists because this URL is what old copies of the api-catalog
      // linkset advertised as the public status endpoint (#4856) — a keyless
      // caller landing here should learn the public form, not dead-end.
      return jsonResponse(
        {
          error,
          hint: 'Detailed health requires an operator/enterprise API key. Public status: /api/health?compact=1',
        },
        401,
        {
          ...headers,
          'WWW-Authenticate': 'ApiKey realm="worldmonitor-health", header="X-WorldMonitor-Key"',
        }
      );
    }
  }

  // ?history=1 — fast read of the failure-log persisted by previous /api/health
  // probes. Skips the full freshness check (which is expensive — fetches every
  // bootstrap key) and returns only the last-failure snapshot + the deduped
  // incident log. Use to answer "what's been flipping?" without needing
  // Upstash creds. The classifier writes these keys on every non-OK probe:
  //   health:last-failure   — single most recent unhealthy snapshot (24h TTL)
  //   health:failure-log    — last 50 deduped incidents (7-day TTL)
  // See WM 2026-05-10 — added after a night of UptimeRobot flips that needed
  // direct Upstash inspection to diagnose.
  if (wantsHistory) {
    // App-owned incident log (#7674): health.js is the only writer of these
    // keys, so the read below and the persist/clear pipelines after the sweep
    // all ride the deployment-prefixed helper default — a preview
    // deployment's failure history stays inside its own namespace, and
    // production keeps the bare historical shape.
    const results = await redisPipeline(
      [
        ['GET', 'health:last-failure'],
        ['LRANGE', 'health:failure-log', '0', '-1'],
      ],
      4_000,
    );
    const parseJson = (raw) => {
      if (typeof raw !== 'string') return null;
      try { return JSON.parse(raw); } catch { return null; }
    };
    const lastFailureRaw = results?.[0]?.result;
    const failureLogRaw = results?.[1]?.result;
    const body = {
      lastFailure: parseJson(lastFailureRaw),
      failureLog: Array.isArray(failureLogRaw)
        ? failureLogRaw.map(parseJson).filter((e) => e !== null)
        : [],
      checkedAt: new Date().toISOString(),
    };
    return new Response(JSON.stringify(body, null, 2), { status: 200, headers });
  }

  // A snapshot hit is one Redis command instead of the ~390-command registry
  // sweep below. A failed snapshot read is a real Redis outage, not a cache
  // miss: returning 503 preserves UptimeRobot's hard-down signal.
  let refreshLockToken = null;
  let ownsSnapshotRefreshLock = false;
  let refreshLeaseStartedAt = 0;
  try {
    if (!getRedisCredentials()) throw new Error('Redis not configured');
    // Read the snapshot this request will actually render. `?compact=1` — the
    // browser poll, ~115k/day — reads the ~1 KB compact key instead of dragging the
    // full ~20 KB check map out of Redis to show a tenth of it (#5300).
    const snapshotKey = compact ? HEALTH_VERDICT_COMPACT_SNAPSHOT_KEY : HEALTH_VERDICT_SNAPSHOT_KEY;
    // Snapshot/lock keys are already deployment-prefixed via
    // healthVerdictRedisKey — read and write them verbatim (#7674).
    const snapshotResult = await redisPipeline([['GET', snapshotKey]], budget.clamp(4_000), true);
    if (!snapshotResult) throw new Error('Redis request failed');
    if (snapshotResult[0]?.error) throw new Error('Redis snapshot read failed');
    const cachedSnapshot = parseHealthVerdictSnapshot(snapshotResult[0]?.result, snapshotNow(), { requireChecks: !compact });
    // Activation deadlines are exact to the second, so the 60s verdict cache
    // must not outlive either rollout grace. A snapshot written just before a
    // deadline would otherwise keep serving a softened verdict for up to a
    // minute after strictness was supposed to begin. Sweep fresh instead.
    if (cachedSnapshot && !hasExpiredActivationGrace(cachedSnapshot, snapshotNow())) {
      return healthResponse(cachedSnapshot, compact, headers);
    }

    refreshLockToken = `${now}:${crypto.randomUUID()}`;
    refreshLeaseStartedAt = Date.now();
    if (budget.exhausted()) throw new HealthBudgetExhaustedError();
    let lockResult = await redisPipeline([[
      'SET',
      HEALTH_VERDICT_REFRESH_LOCK_KEY,
      refreshLockToken,
      'EX',
      String(HEALTH_VERDICT_REFRESH_LOCK_TTL_SECONDS),
      'NX',
    ]], budget.clamp(4_000), true);
    if (!lockResult || lockResult.length !== 1 || lockResult[0]?.error
      || !['OK', null].includes(lockResult[0]?.result)) throw new Error('Redis snapshot lock failed');
    ownsSnapshotRefreshLock = lockResult[0]?.result === 'OK';

    if (!ownsSnapshotRefreshLock) {
      // Another edge invocation is already refreshing. Wait briefly for its
      // snapshot instead of multiplying the ~390-command sweep during a cold
      // burst. If the holder dies, retry SET NX until its lease expires; only
      // a lock owner may proceed to the sweep.
      const waitDeadline = Date.now() + HEALTH_VERDICT_REFRESH_WAIT_MS;
      for (
        let attempt = 0;
        attempt < HEALTH_VERDICT_REFRESH_WAIT_ATTEMPTS && Date.now() < waitDeadline;
        attempt++
      ) {
        const backoffMs = Math.min(100 * (2 ** attempt), 1_000);
        const jitterMs = Math.floor(Math.random() * 50);
        const sleepMs = Math.min(backoffMs + jitterMs, Math.max(0, waitDeadline - Date.now()));
        await new Promise((resolve) => setTimeout(resolve, sleepMs));
        const remainingMs = waitDeadline - Date.now();
        if (remainingMs < HEALTH_VERDICT_MIN_REDIS_TIMEOUT_MS || budget.exhausted()) break;
        const redisTimeoutMs = budget.clamp(Math.min(4_000, remainingMs));
        const refreshedResult = await redisPipeline([['GET', snapshotKey]], redisTimeoutMs, true);
        if (!refreshedResult || refreshedResult[0]?.error) throw new Error('Redis snapshot wait failed');
        const refreshedSnapshot = parseHealthVerdictSnapshot(refreshedResult[0]?.result, snapshotNow(), { requireChecks: !compact });
        if (
          refreshedSnapshot
          && !hasExpiredActivationGrace(refreshedSnapshot, snapshotNow())
        ) {
          return healthResponse(refreshedSnapshot, compact, headers);
        }

        const retryRemainingMs = waitDeadline - Date.now();
        if (retryRemainingMs < HEALTH_VERDICT_MIN_REDIS_TIMEOUT_MS || budget.exhausted()) break;
        refreshLeaseStartedAt = Date.now();
        lockResult = await redisPipeline([[
          'SET',
          HEALTH_VERDICT_REFRESH_LOCK_KEY,
          refreshLockToken,
          'EX',
          String(HEALTH_VERDICT_REFRESH_LOCK_TTL_SECONDS),
          'NX',
        ]], budget.clamp(Math.min(4_000, retryRemainingMs)), true);
        if (!lockResult || lockResult.length !== 1 || lockResult[0]?.error
          || !['OK', null].includes(lockResult[0]?.result)) throw new Error('Redis snapshot lock retry failed');
        ownsSnapshotRefreshLock = lockResult[0]?.result === 'OK';
        if (ownsSnapshotRefreshLock) break;
      }
      if (!ownsSnapshotRefreshLock) {
        return await lastKnownOrRefreshPendingResponse(compact, headers, snapshotNow, budget.fallbackTimeout());
      }
    }
  } catch (err) {
    // A read cut short by the request deadline is not a Redis outage.
    if (budget.exhausted()) return deadlineFallback();
    if (ownsSnapshotRefreshLock) await releaseHealthVerdictRefreshLock(refreshLockToken);
    // sentry-coverage-ok Redis read failures return HTTP 503 for health monitors.
    console.error('[health] Redis read failed:', err?.message ?? err);
    return jsonResponse({
      status: 'REDIS_DOWN',
      error: 'Redis unavailable',
      checkedAt: new Date(now).toISOString(),
    }, 503, headers);
  }

  // Count from before SET, so network delay cannot extend our local lease.
  if (Date.now() - refreshLeaseStartedAt >= HEALTH_VERDICT_REFRESH_LOCK_TTL_SECONDS * 1_000) {
    await releaseHealthVerdictRefreshLock(refreshLockToken);
    return lastKnownOrRefreshPendingResponse(compact, headers, snapshotNow, budget.fallbackTimeout());
  }

  const allDataKeys = [
    ...Object.values(BOOTSTRAP_KEYS),
    ...Object.values(STANDALONE_KEYS),
  ];
  for (const key of CANADA_ALERTS_CUTOVER_FALLBACK_KEYS) {
    if (!allDataKeys.includes(key)) allDataKeys.push(key);
  }
  if (!allDataKeys.includes(CONTRACTS_FINDER_CANONICAL_KEY)) allDataKeys.push(CONTRACTS_FINDER_CANONICAL_KEY);
  const allMetaKeys = [...new Set(Object.values(SEED_META).map(s => s.key))];
  const activationEntries = Object.entries(ACTIVATION_MARKERS);
  const fredRolloutCommands = fredRatesRolloutCommands(now, refreshLockToken);
  const regionalRolloutCommands = regionalEnergyRolloutCommands(now, refreshLockToken);

  // STRLEN for data keys avoids loading large blobs into memory (OOM prevention).
  // NEG_SENTINEL ('__WM_NEG__') is 10 bytes — strlenIsData() rejects exactly
  // that length while accepting any other non-zero strlen as data. List-typed
  // keys (LIST_DATA_KEYS) take LLEN instead; STRLEN would WRONGTYPE on them.
  // Mixed-ownership sweep (#7674): registry data keys, seed-meta, and
  // activation markers are written by the Railway seeder fleet and are read
  // RAW (the fleet does not know the deployment prefix scheme). The two
  // route-owned temporal keys are stamped by the prefix-aware
  // list-temporal-anomalies route, so they must be read from this
  // deployment's own namespace — otherwise preview health classifies the
  // producer against the production stamp. Each key is finalized here and
  // the pipeline below is sent verbatim.
  const sweepKey = (key) => (isAppOwnedRedisKey(key) ? applyRedisKeyPrefix(key) : key);
  let results;
  try {
    const commands = [
      ...allDataKeys.map((k) => dataLenCommand(sweepKey(k))),
      ...allMetaKeys.map(k => ['GET', sweepKey(k)]),
      ...activationEntries.map(([, marker]) => ['EXISTS', sweepKey(marker)]),
      ['GET', sweepKey(CHINA_COVERAGE_SUMMARY_KEY)],
      ['GET', sweepKey(STANDALONE_KEYS.educationAttainment)],
      ['HEXISTS', sweepKey(FIVE_FACTOR_SCORECARD_READ_MODEL_KEY), 'metadata'],
      ...fredRolloutCommands,
      ...regionalRolloutCommands,
      ['GET', sweepKey(STANDALONE_KEYS.ciiStructuralPrior)],
      ['GET', sweepKey(STANDALONE_KEYS.ciiEconomicStress)],
    ];
    if (!getRedisCredentials()) throw new Error('Redis not configured');
    if (budget.exhausted()) return deadlineFallback();
    results = await redisPipeline(fenceHealthMutations(commands, refreshLockToken), budget.clamp(8_000), true);
    if (!results) throw new Error('Redis request failed');
  } catch (err) {
    if (budget.exhausted()) return deadlineFallback();
    if (ownsSnapshotRefreshLock) await releaseHealthVerdictRefreshLock(refreshLockToken);
    // REDIS_DOWN is a failed health read (distinct from REFRESH_PENDING): with Redis
    // unreachable the endpoint can assess nothing, so a plain HTTP-status
    // monitor (UptimeRobot, k8s probe, LB) must see a failure. DEGRADED/
    // UNHEALTHY/WARNING stay 200 (verdict in body) so warn-level seed jitter
    // doesn't flap HTTP monitors — see #2699 and the always-200 main response.
    // sentry-coverage-ok Redis read failures return HTTP 503 for health monitors.
    console.error('[health] Redis read failed:', err?.message ?? err);
    return jsonResponse({
      status: 'REDIS_DOWN',
      error: 'Redis unavailable',
      checkedAt: new Date(now).toISOString(),
    }, 503, headers);
  }

  // Content-age deadlines are evaluated against the clock at which the full
  // sweep finished, so a request that spends time awaiting Redis cannot keep a
  // grace it has already outlived. Injected clocks stay fixed so unit tests
  // remain deterministic.
  // Only a failed Contracts Finder refresh needs a row-level proof. Keep
  // ordinary sweeps on STRLEN; a failure reads this one canonical snapshot.
  const contractsFinderMetaResult = results[allDataKeys.length + allMetaKeys.indexOf(SEED_META.globalTendersContractsFinder.key)];
  const contractsFinderMeta = unwrapEnvelope(parseRedisValue(contractsFinderMetaResult?.result)).data;
  const contractsFinderDataResult = results[allDataKeys.indexOf(CONTRACTS_FINDER_CANONICAL_KEY)];
  const contractsFinderHasData = keyHasData(CONTRACTS_FINDER_CANONICAL_KEY, contractsFinderDataResult?.result ?? 0);
  let contractsFinderSnapshot = contractsFinderHasData ? undefined : null;
  let contractsFinderReadFailed = Boolean(contractsFinderMetaResult?.error || contractsFinderDataResult?.error);
  if (!contractsFinderReadFailed && contractsFinderHasData && contractsFinderMeta?.sourceState !== 'ok') {
    if (budget.exhausted()) return deadlineFallback();
    const payload = await redisPipeline([['GET', CONTRACTS_FINDER_CANONICAL_KEY]], budget.clamp(4_000), true).catch(() => null);
    contractsFinderReadFailed = !payload || Boolean(payload[0]?.error);
    if (contractsFinderReadFailed && budget.exhausted()) return deadlineFallback();
    contractsFinderSnapshot = unwrapEnvelope(parseRedisValue(payload?.[0]?.result)).data;
  }
  const humanitarianMetaResult = results[allDataKeys.length + allMetaKeys.indexOf(SEED_META.humanitarianSummary.key)];
  const humanitarianMeta = unwrapEnvelope(parseRedisValue(humanitarianMetaResult?.result)).data;
  const humanitarianNeedsProof = humanitarianMeta?.sourceState === 'degraded'
    || (snapshotNow() - humanitarianMeta?.fetchedAt > SEED_META.humanitarianSummary.maxStaleMin * 60_000);
  let humanitarianRetention = null;
  if (!humanitarianMetaResult?.error && humanitarianNeedsProof) {
    if (budget.exhausted()) return deadlineFallback();
    humanitarianRetention = await readHumanitarianRetention(
      humanitarianMeta, SEED_META.humanitarianSummary.minRecordCount, snapshotNow(),
      (commands, timeoutMs, raw) => redisPipeline(commands, budget.clamp(timeoutMs), raw),
    );
    // A proof read cut short by the deadline is not evidence either way.
    if (budget.exhausted()) return deadlineFallback();
  }
  const evaluationNow = snapshotNow();

  // keyStrens: byte length per data key (0 = missing/empty/sentinel)
  // keyErrors: per-command Redis errors so we can surface REDIS_PARTIAL
  const keyStrens = new Map();
  const keyErrors = new Map();
  for (let i = 0; i < allDataKeys.length; i++) {
    const r = results[i];
    if (r?.error) keyErrors.set(allDataKeys[i], r.error);
    keyStrens.set(allDataKeys[i], r?.result ?? 0);
  }
  const usedCanadaAlertsFallback = applyCanadaAlertsDataPresenceFallback(keyStrens, keyErrors);
  // keyMetaValues: parsed seed-meta objects (GET, small payloads)
  // keyMetaErrors: per-command errors so a single GET failure surfaces as
  // REDIS_PARTIAL instead of silently degrading to STALE_SEED.
  const keyMetaValues = new Map();
  const keyMetaErrors = new Map();
  for (let i = 0; i < allMetaKeys.length; i++) {
    const r = results[allDataKeys.length + i];
    if (r?.error) keyMetaErrors.set(allMetaKeys[i], r.error);
    keyMetaValues.set(allMetaKeys[i], r?.result ?? null);
  }
  applyCanadaAlertsSeedMetaFallback(keyMetaValues, keyMetaErrors, usedCanadaAlertsFallback);
  // Stale-content evidence for every registered source, read once off the same
  // seed-meta the classifier will use. The Redis claim that turns this into a
  // published deadline happens AFTER classification (see below), so it can be
  // gated on the status a key actually ended up with.
  const graceEvidenceByName = new Map();
  for (const [name, seedCfg] of Object.entries(SEED_META)) {
    const seedMeta = readSeedMeta(seedCfg, keyMetaValues, keyMetaErrors, evaluationNow);
    graceEvidenceByName.set(name, staleContentGraceEvidence(
      seedMeta.contentAge,
      seedMeta.contentFreshness,
      evaluationNow,
    ));
  }
  // activationStates: health name -> whether its durable activation marker
  // exists. `readExistsFlags` is the one shared three-valued parser for all
  // three consumers (#6115): only an entry with an explicit result of 0 or 1
  // enters the map. Missing, malformed, null-result, and errored entries stay
  // unknown, so no surface can turn an absent response slot into proof of
  // pre-activation.
  const activationOffset = allDataKeys.length + allMetaKeys.length;
  const activationStates = readExistsFlags(
    results.slice(activationOffset, activationOffset + activationEntries.length),
    activationEntries.map(([name]) => name),
  );
  const chinaCoverageResult = results[allDataKeys.length + allMetaKeys.length + activationEntries.length];
  const chinaCoverageRaw = chinaCoverageResult?.error ? null : chinaCoverageResult?.result;
  const educationPayloadResult = results[allDataKeys.length + allMetaKeys.length + activationEntries.length + 1];
  const educationPayload = unwrapEnvelope(parseRedisValue(educationPayloadResult?.result)).data;
  const educationPayloadRankableCount = parseEducationPayloadRankableRecordCount(educationPayload);
  const scorecardReadModelResult = results[allDataKeys.length + allMetaKeys.length + activationEntries.length + 2];
  const fredRolloutOffset = allDataKeys.length + allMetaKeys.length + activationEntries.length + 3;
  const fredRatesRolloutUntil = fredRolloutCommands.length ? parseRolloutUntil(results[fredRolloutOffset]) : null;
  const rolloutPendingUntilMs = new Map();
  if (fredRatesRolloutUntil !== null) {
    rolloutPendingUntilMs.set('fredRatesSeeder', fredRatesRolloutUntil);
  }
  const regionalRolloutOffset = fredRolloutOffset + fredRolloutCommands.length;
  if (regionalRolloutCommands.length > 0) {
    REGIONAL_ENERGY_ROLLOUT_NAMES.forEach((name, index) => {
      const until = parseRolloutUntil(results[regionalRolloutOffset + index]);
      if (until !== null) rolloutPendingUntilMs.set(name, until);
    });
  }
  // Rare second round trip: only while a writer lags a key-version bump.
  const keyVersionRollouts = keyVersionRolloutCandidates(
    [BOOTSTRAP_KEYS, STANDALONE_KEYS], keyStrens, keyErrors, keyMetaValues, keyMetaErrors, evaluationNow,
  );
  const keyVersionCommands = keyVersionRolloutCommands(keyVersionRollouts, evaluationNow);
  if (keyVersionCommands.length > 0) {
    if (budget.exhausted()) return deadlineFallback();
    const deadlineResults = await redisPipeline(
      fenceHealthMutations(keyVersionCommands, refreshLockToken), budget.clamp(4_000), true,
    ).catch(() => null);
    if (budget.exhausted()) return deadlineFallback();
    // A failed claim or read grants no window: the key keeps its strict verdict.
    keyVersionRollouts.forEach(({ name }, index) => {
      const until = parseKeyVersionRolloutUntil(deadlineResults?.slice(index * 2, index * 2 + 2));
      if (until !== null) rolloutPendingUntilMs.set(name, until);
    });
  }

  const containmentEvidenceByName = new Map();
  const classifyCtx = {
    containmentEvidenceByName,
    keyStrens,
    keyErrors,
    keyMetaValues,
    keyMetaErrors,
    activationStates,
    rolloutPendingUntilMs,
    educationPayloadReadFailed: Boolean(educationPayloadResult?.error),
    educationPayloadRankableCount,
    humanitarianRetention,
    now: evaluationNow,
  };
  const checks = {};
  const contentFreshnessPendingUntil = {};
  const counts = {
    ok: 0,
    warn: 0,
    containedWarn: 0,
    onDemandWarn: 0,
    staleContent: 0,
    rolloutPending: 0,
    pending: 0,
    crit: 0,
  };
  let totalChecks = 0;

  const sources = [
    [BOOTSTRAP_KEYS, { allowOnDemand: false }],
    [STANDALONE_KEYS, { allowOnDemand: true }],
  ];
  for (const [registry, opts] of sources) {
    for (const [name, redisKey] of Object.entries(registry)) {
      totalChecks++;
      let entry = classifyKey(name, redisKey, opts, classifyCtx);
      if (name === 'globalTendersContractsFinder') {
        const composed = composeContractsFinderHealth(entry, contractsFinderMeta, contractsFinderSnapshot, contractsFinderReadFailed, evaluationNow);
        entry = composed.entry;
        containmentEvidenceByName.set(name, composed.evidence);
      }
      if (name === 'chinaCoverage') {
        entry = composeChinaCoverageStatus(
          entry,
          chinaCoverageRaw,
          Boolean(chinaCoverageResult?.error),
          evaluationNow,
        );
        const evidence = containmentEvidenceByName.get(name);
        const evaluatedAt = Date.parse(entry.evaluatedAt ?? '');
        if (evidence && evidence.records === entry.records
          && Number.isFinite(evaluatedAt) && evaluatedAt <= evaluationNow
          && !entry.problems?.some((problem) => problem.status === 'unavailable')) {
          evidence.status = entry.status;
        }
      }
      if (name === 'scorecardFiveFactor') {
        entry = composeScorecardReadModelStatus(
          entry,
          scorecardReadModelResult?.result,
          Boolean(scorecardReadModelResult?.error),
        );
      }
      checks[name] = entry;
      if (typeof entry.contentFreshnessPendingUntil === 'string') {
        contentFreshnessPendingUntil[name] = entry.contentFreshnessPendingUntil;
      }
    }
  }

  checks.chinaDecisionSignals = composeChinaDecisionSignalsStatus(
    checks.chinaDecisionSignals,
    checks.chinaCoverage,
    evaluationNow,
  );
  checks.chokepointTransits = composeChokepointTransitsCoverage(
    checks.chokepointTransits,
    keyMetaValues.get(SEED_META.chokepointTransits.key),
  );
  checks.riskScores = composeRiskScoresInputHealth(
    checks.riskScores,
    keyMetaValues.get(SEED_META.riskScores.key),
    checks,
    evaluationNow,
    containmentEvidenceByName,
  );
  const priorResult = results.at(-2);
  checks.ciiStructuralPrior = composeCiiStructuralPriorHealth(
    checks.ciiStructuralPrior, priorResult?.result, Boolean(priorResult?.error),
    containmentEvidenceByName,
  );

  const economicResult = results.at(-1);
  checks.ciiEconomicStress = composeCiiEconomicStressHealth(
    checks.ciiEconomicStress, economicResult?.result, Boolean(economicResult?.error), evaluationNow, containmentEvidenceByName,
  );
  checks.investigationsIndex = composeInvestigationsIndexHealth(
    checks.investigationsIndex,
    keyMetaValues.get(SEED_META.investigationsIndex.key),
  );

  // Now that every key has a status, claim (or read back) the one durable
  // deadline per STALE_CONTENT source and publish it. Only the claim half is
  // used to classify this response. Cleanup and the failure log run in the
  // background (nothing in this response depends on them); the lease is
  // released only after they settle, and a token check at each mutation
  // rejects an expired owner.
  const ownedBackgroundWrites = [];
  const graceStatePlan = staleContentGraceStatePlan(graceEvidenceByName, checks, evaluationNow);
  if (graceStatePlan.claimCommands.length > 0) {
    // `redisPipeline` resolves null rather than throwing on every failure shape
    // (missing creds, non-2xx, timeout, length mismatch), and
    // `parseStaleContentGraceUntil` returns an empty map for anything that is
    // not a well-formed reply array. Both roads lead to "no grace, keep the
    // warning", which is the fail-closed direction.
    // The grace state hash key is deployment-prefixed via
    // healthVerdictRedisKey — send the plan verbatim (#7674).
    if (budget.exhausted()) return deadlineFallback();
    const graceResults = await redisPipeline(fenceHealthMutations(graceStatePlan.claimCommands, refreshLockToken), budget.clamp(4_000), true).catch(() => null);
    if (!graceResults && budget.exhausted()) return deadlineFallback();
    applyStaleContentGrace(
      checks,
      graceEvidenceByName,
      parseStaleContentGraceUntil(graceResults, graceStatePlan.stateBackedNames),
      evaluationNow,
    );
  }
  if (graceStatePlan.cleanupCommands.length > 0) {
    ownedBackgroundWrites.push(
      redisPipeline(fenceHealthMutations(graceStatePlan.cleanupCommands, refreshLockToken), 4_000, true).catch(() => {}),
    );
  }

  // Liveness of the paying path's credential, not a data key: see
  // probeRelayGatewayGate. Added after the registry loop and counted in
  // `totalChecks` when it applies, so `ok + warn + onDemandWarn + crit` still
  // partitions `summary.total` (the invariant scripts/docs-stats.mjs pins on
  // the published examples). On a production build `total` is therefore the
  // registry size plus one; the docs say so.
  //
  // "One probe per 60 s" is enforced here, not inferred from the snapshot
  // lock: a caller that loses the lock waits HEALTH_VERDICT_REFRESH_WAIT_MS
  // (3 s) and then runs its own sweep, and the probe's own budget is longer
  // than that wait, so a cold burst during the very outage this check exists
  // for could otherwise fan out one relay call per caller. The last verdict
  // is kept in Redis for the snapshot TTL and every sweep inside that window
  // reuses it; only a sweep that finds it missing or expired touches Convex.
  let relayGatewayGate;
  try {
    relayGatewayGate = await readOrProbeRelayGatewayGate({
      now: evaluationNow,
      key: RELAY_GATEWAY_GATE_PROBE_KEY,
      leaseKey: RELAY_GATEWAY_GATE_LEASE_KEY,
      ctx,
      budget,
    });
  } catch (err) {
    if (err instanceof HealthBudgetExhaustedError) return deadlineFallback();
    throw err;
  }
  if (relayGatewayGate) {
    checks[RELAY_GATEWAY_GATE_CHECK_NAME] = relayGatewayGate;
    totalChecks++;
  }

  for (const [name, entry] of Object.entries(checks)) {
    const bucket = healthStatusBucket(entry, evaluationNow);
    counts[bucket]++;
    const evidence = containmentEvidenceByName.get(name);
    if (isContainedHealthWarning(entry, evidence, evaluationNow)) {
      counts.containedWarn++;
    }
    if (isPendingHealthEntry(entry, evaluationNow)) counts.pending++;
    if (entry.status === 'EMPTY_ON_DEMAND') counts.onDemandWarn++;
    // STALE_CONTENT = "seeder is fresh but the upstream DATA stopped advancing"
    // (a frozen feed — see issue #3845). This sub-count stays a plain census of
    // that diagnosis, including entries whose severity bucket is temporarily
    // `ok` under a bounded grace, so a frozen feed is never invisible here.
    if (entry.status === 'STALE_CONTENT') counts.staleContent++;
    // Also a SUBSET of `warn` (it stays inside realWarnCount). Surfaced so an
    // operator can tell "eight keys awaiting their first producer tick" from
    // eight independently broken seeders without walking every check entry.
    if (entry.status === 'ROLLOUT_PENDING') counts.rolloutPending++;
  }

  const {
    overall,
    diagnosticOverall,
    realWarnCount,
    critCount,
  } = computeOverallStatus(counts, totalChecks);

  // Incident history follows actionable diagnostics, not the public
  // availability verdict. A contained defect may intentionally leave uptime
  // HEALTHY, but it must remain visible to operators and strict monitors.
  const diagnostics = collectFailureLogProblems(checks, evaluationNow);
  const { problemKeys } = diagnostics;
  if (problemKeys.length > 0) {
    console.log('[health] %s problems=[%s]', diagnosticOverall, problemKeys.join(', '));
  }
  const persistFailureLog = async () => {
    let previousSignature = '';
    const alertCommands = [];
    if (problemKeys.length > 0) {
      const result = await redisPipeline([
        ['GET', 'health:failure-log-sig'],
        ['GET', HEALTH_INCIDENT_ALERTS_KEY],
      ], 4_000).catch(() => null);
      previousSignature = result?.[0]?.error ? '' : (result?.[0]?.result ?? '');
      // An unreadable alert record cannot tell a new incident from one already
      // reported, so this sweep opens none and leaves the record for the next.
      if (shouldReportSourceIncidents()
        && Array.isArray(result) && result[1] && !result[1].error
        && parseAlertedIncidents(result[1].result) !== null) {
        const alertedRaw = result[1].result ?? null;
        const recordKey = (key) => incidentRecordKey(key, checks);
        const recordKeys = diagnostics.sigKeys.map(recordKey);
        const unreported = new Set(pendingIncidentKeys(alertedRaw, recordKeys));
        const pending = reportableIncidentKeys(
          diagnostics.sigKeys.filter((key) => unreported.has(recordKey(key))), checks,
        );
        const outcomes = await Promise.all(pending.map((key) => (
          reportSourceIncident(key, checks, ctx, options.captureIncident).catch(() => false)
        )));
        const delivered = pending.filter((_, index) => outcomes[index]).map(recordKey);
        alertCommands.push(['SET', HEALTH_INCIDENT_ALERTS_KEY,
          JSON.stringify(nextAlertedIncidents(alertedRaw, recordKeys, delivered)),
          'EX', HEALTH_INCIDENT_ALERTS_TTL_SECONDS]);
      }
    } else {
      alertCommands.push(['DEL', HEALTH_INCIDENT_ALERTS_KEY]);
    }
    const persistencePlan = buildFailureLogPersistencePlan({
      verdict: { overall, diagnosticOverall, realWarnCount, critCount },
      diagnostics,
      containedWarnCount: counts.containedWarn,
      previousSignature,
      now: evaluationNow,
    });
    const commands = [...persistencePlan.commands, ...alertCommands]
      .map(([op, key, ...args]) => [op, applyRedisKeyPrefix(key), ...args]);
    await redisPipeline(fenceHealthMutations(commands, refreshLockToken), 4_000, true).catch(() => {});
  };
  ownedBackgroundWrites.push(persistFailureLog().catch(() => {}));

  const verdictSnapshot = {
    status: overall,
    summary: {
      total: totalChecks,
      ok: counts.ok,
      // `warn` excludes on-demand-empty (cosmetic warns); `onDemandWarn` is
      // surfaced separately so readers can reconcile against `overall`.
      warn: realWarnCount,
      // Subset of `warn`: actionable source defects that still prove a usable
      // metadata-backed payload. These remain in `problems` even when the
      // small-cohort availability verdict stays HEALTHY.
      containedWarn: counts.containedWarn,
      onDemandWarn: counts.onDemandWarn,
      // `staleContent` counts every STALE_CONTENT diagnosis (fresh seeder,
      // frozen upstream data — issue #3845), so a frozen feed is visible
      // without walking every check entry. It is NOT a subset of `warn`: an
      // entry inside its bounded `staleContentGraceUntil` window is counted
      // here while its severity bucket is `ok`, so this can exceed `warn`.
      staleContent: counts.staleContent,
      ...(counts.pending > 0 ? { pending: counts.pending } : {}),
      // `rolloutPending` is a SUBSET of `warn` (#6059) — a newly deployed
      // schema whose producer has not reached its first scheduled run yet.
      // Bounded: each entry carries a `rolloutPendingUntil` deadline, after
      // which it becomes EMPTY (crit).
      rolloutPending: counts.rolloutPending,
      ...(Object.keys(contentFreshnessPendingUntil).length > 0
        ? { contentFreshnessPendingUntil }
        : {}),
      crit: critCount,
    },
    checkedAt: new Date(evaluationNow).toISOString(),
    checks,
  };

  // Await the write so the next request cannot race an unstarted background
  // SET and repeat the full sweep. A write failure does not invalidate the
  // live verdict just computed; the next request will retry by sweeping.
  // Both snapshots are written by the SAME sweep, in one atomic script, so the compact
  // form can never disagree with the full one or outlive it.
  // Both keys share one TTL for the same reason they share one sweep: they
  // carry the same deadlines, so they must stop being servable together.
  const snapshotTtl = String(snapshotTtlSeconds(verdictSnapshot, snapshotNow()));
  // Both snapshot keys are deployment-prefixed via healthVerdictRedisKey —
  // write them verbatim (#7674).
  // The verdict is complete: serve it even when no budget is left to publish
  // it (the next request re-sweeps, exactly as after a failed write).
  const snapshotWriteResult = budget.exhausted() ? null : await redisPipeline([[
    'EVAL',
    HEALTH_VERDICT_WRITE_SNAPSHOT_SCRIPT,
    '5',
    HEALTH_VERDICT_REFRESH_LOCK_KEY,
    HEALTH_VERDICT_SNAPSHOT_KEY,
    HEALTH_VERDICT_COMPACT_SNAPSHOT_KEY,
    HEALTH_VERDICT_LAST_KNOWN_KEY,
    HEALTH_VERDICT_COMPACT_LAST_KNOWN_KEY,
    refreshLockToken,
    JSON.stringify(verdictSnapshot),
    JSON.stringify(buildCompactVerdictSnapshot(verdictSnapshot)),
    snapshotTtl,
    String(HEALTH_VERDICT_LAST_KNOWN_TTL_SECONDS),
  ]], budget.clamp(4_000), true).catch(() => null);
  const snapshotWriteFailed = !snapshotWriteResult
    || snapshotWriteResult.length !== 1
    || snapshotWriteResult[0]?.error
    || snapshotWriteResult[0]?.result !== 'OK';
  // A failed cache write does not invalidate the live verdict. Releasing only
  // this request's token lets the next caller retry without ever deleting a
  // successor's lock after a slow sweep outlives its lease. Release waits for
  // the background writes so their fences still match this owner's token.
  const releaseAfterBackgroundWrites = Promise.allSettled(ownedBackgroundWrites)
    .then(() => releaseHealthVerdictRefreshLock(refreshLockToken));
  if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(releaseAfterBackgroundWrites);
  else await releaseAfterBackgroundWrites;
  if (snapshotWriteFailed) console.warn('[health] verdict snapshot write failed');

  // Compact is the public keyless form polled by external uptime MONITORS, so it
  // must NEVER be edge-cached: the prior `s-maxage=60` (#4907, to collapse
  // dashboard-tab polling) let a shared CDN entry pin a stale WARNING that kept
  // UptimeRobot reading "down" long AFTER the seed recovered (2026-07-07 — the
  // literal `?cb=*cachebuster*` was a constant, so it never busted the entry).
  // no-store guarantees that Redis reachability is checked on every request;
  // only the verdict payload is reused, for at most 60 seconds. All other
  // responses already carry the no-store defaults from `headers` (a cached
  // 401 pins an auth failure; a cached 503 masks outage or refresh recovery).
  // Persistence can cross a retention deadline after classification. The cached
  // snapshot is already rejected at that deadline; recheck the cold response too.
  for (const name of ['globalTendersContractsFinder', 'humanitarianSummary', 'riskScores']) {
    const entry = checks[name];
    if (entry?.containmentUntil
      && isContainedHealthWarning(entry, containmentEvidenceByName.get(name), evaluationNow)
      && isExpiredDeadline(entry.containmentUntil, snapshotNow())) {
      verdictSnapshot.summary.containedWarn--;
      verdictSnapshot.status = computeOverallStatus({ ...counts, containedWarn: verdictSnapshot.summary.containedWarn }, totalChecks).overall;
    }
  }
  return healthResponse(verdictSnapshot, compact, headers);
}

export default async function handler(req, ctx) {
  return handleHealth(req, ctx);
}

// Test-only exports. Not part of the public edge handler surface — Vercel's
// runtime invokes only `default export`. These let scoped unit tests exercise
// the classifier without standing up the full bootstrap-keys + Redis pipeline.
// 2026-05-04 health-readiness plan, Sprint 1 test plan (Codex round 2 P1).
export const __testing__ = {
  reportSourceIncident,
  composeContractsFinderHealth,
  composeChokepointTransitsCoverage,
  composeRiskScoresInputHealth,
  composeCiiStructuralPriorHealth,
  composeCiiEconomicStressHealth,
  readSeedMeta,
  classifyKey,
  healthResponseBody,
  collectFailureLogProblems,
  pendingIncidentKeys,
  isReportableIncident,
  reportableIncidentKeys,
  GOVERNMENT_RELEASE_KEYS,
  GOVERNMENT_RELEASE_INCIDENT_GRACE_MIN,
  nextAlertedIncidents,
  HEALTH_INCIDENT_ALERTS_KEY,
  dataStatusFromSummary,
  buildFailureLogPersistencePlan,
  ACTIVATION_MARKERS,
  CONTENT_FRESHNESS_ROLLOUT_UNTIL_MS,
  RUNTIME_ROLLOUT_PENDING_POLICIES,
  FRED_RATES_ROLLOUT_DEADLINE_KEY,
  FRED_RATES_ROLLOUT_DURATION_MS,
  KEY_VERSION_ROLLOUT_DEADLINE_PREFIX,
  KEY_VERSION_ROLLOUT_MAX_MS,
  keyVersionRolloutDurationMs,
  writerKeyVersionBehind,
  keyVersionRolloutCommands,
  fredRatesRolloutCommands,
  regionalEnergyRolloutCommands,
  parseRolloutUntil,
  HEALTH_ROLLOUT_DEADLINE_SCRIPT,
  STALE_CONTENT_GRACE_MS,
  STALE_CONTENT_GRACE_STATE_KEY,
  staleContentGraceEvidence,
  staleContentGraceCandidateUntil,
  staleContentGraceStatePlan,
  parseStaleContentGraceUntil,
  staleContentGraceUntilMs,
  applyStaleContentGrace,
  healthStatusBucket,
  isContainedHealthWarning,
  computeOverallStatus,
  hasExpiredActivationGrace,
  snapshotTtlSeconds,
  CONSUMER_PRICE_HEALTH_MARKETS,
  consumerPriceCoverageHealthName,
  STATUS_COUNTS,
  // List-typed data keys + the command builder that measures them with LLEN
  // instead of STRLEN (tests/health-list-data-keys.test.mjs).
  LIST_DATA_KEYS,
  dataLenCommand,
  HEALTH_VERDICT_SNAPSHOT_KEY,
  HEALTH_VERDICT_COMPACT_SNAPSHOT_KEY,
  RELAY_GATEWAY_GATE_CHECK_NAME,
  RELAY_GATEWAY_GATE_ROUTE,
  RELAY_GATEWAY_GATE_TIMEOUT_MS,
  RELAY_GATEWAY_GATE_PROBE_KEY,
  RELAY_GATEWAY_GATE_PROBE_TTL_SECONDS,
  RELAY_GATEWAY_GATE_LEASE_KEY,
  RELAY_GATEWAY_GATE_LEASE_TTL_SECONDS,
  RELAY_GATEWAY_GATE_REDIS_TIMEOUT_MS,
  RELAY_GATEWAY_GATE_FOLLOWER_WAIT_MS,
  RELAY_GATEWAY_GATE_TRANSPORT_GRACE_MS,
  RELAY_GATEWAY_GATE_PROBE_RETENTION_SECONDS,
  HEALTH_POLL_INTERVAL_MS,
  withTransportGrace,
  probeRelayGatewayGate,
  parseCachedRelayGatewayGate,
  readOrProbeRelayGatewayGate,
  buildCompactVerdictSnapshot,
  HEALTH_VERDICT_SNAPSHOT_TTL_SECONDS,
  HEALTH_VERDICT_REFRESH_LOCK_KEY,
  HEALTH_VERDICT_REFRESH_LOCK_TTL_SECONDS,
  HEALTH_VERDICT_REFRESH_WAIT_MS,
  HEALTH_VERDICT_LAST_KNOWN_READ_TIMEOUT_MS,
  HEALTH_REQUEST_DEADLINE_MS,
  HEALTH_REQUEST_WORK_BUDGET_MS,
  HealthBudgetExhaustedError,
  createHealthRequestBudget,
  HEALTH_VERDICT_WRITE_SNAPSHOT_SCRIPT,
  HEALTH_VERDICT_LAST_KNOWN_KEY,
  HEALTH_VERDICT_COMPACT_LAST_KNOWN_KEY,
  HEALTH_VERDICT_LAST_KNOWN_TTL_SECONDS,
  HEALTH_VERDICT_MUTATION_SCRIPT,
  HEALTH_VERDICT_RELEASE_LOCK_SCRIPT,
  fenceHealthMutations,
  CHINA_COVERAGE_SUMMARY_KEY,
  CHINA_DECISION_SIGNALS_PENDING_MS,
  projectChinaCoverageStatus,
  composeChinaCoverageStatus,
  composeChinaDecisionSignalsStatus,
  composeScorecardReadModelStatus,
  composeInvestigationsIndexHealth,
  healthVerdictRedisKey,
  parseHealthVerdictSnapshot,
  // U7 (Tier 3 parity test): exposed for tests/mcp-bootstrap-parity.test.mjs
  // to walk the canonical seeded-data inventory. Both consts are unexported
  // at module scope by design — this is the test-only escape hatch.
  BOOTSTRAP_KEYS,
  STANDALONE_KEYS,
  CANADA_ALERTS_CUTOVER_FALLBACK_KEYS,
  applyCanadaAlertsDataPresenceFallback,
  applyCanadaAlertsSeedMetaFallback,
  SEED_META,
  EMPTY_DATA_OK_KEYS,
  MISSING_DATA_IS_FAILURE_KEYS,
  ZERO_RECORD_DATA_OK_KEYS,
  // Exposed so a registration test can prove a key's deployment-order softening
  // is actually wired — membership here is what keeps a not-yet-published key
  // out of CRIT, and nothing could assert it before (#5736).
  ON_DEMAND_KEYS,
};

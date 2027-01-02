import { getCorsHeaders, isDisallowedOrigin } from './_cors.js';
import { validateApiKey } from './_api-key.js';
import { jsonResponse } from './_json-response.js';
import {
  hasPoolCoverageShortfall,
  parsePoolCounts,
  PREDICTION_MARKET_MIN_POOL_COUNTS,
} from './_pool-coverage.js';
import {
  EDUCATION_MIN_RANKABLE_RECORD_COUNT,
  SUPPLY_VULNERABILITY_MIN_RANKABLE_RECORD_COUNT,
  parseEducationPayloadRankableRecordCount,
  parseRankableRecordCount,
} from './_rankable-coverage.js';
import { unwrapEnvelope } from './_seed-envelope.js';
import { projectChinaDecisionGroupDiagnostics } from './_china-decision-health.js';
import { assessCiiInputs } from './_cii-input-health.js';
import {
  buildContentFreshnessAssessment,
  getActiveContentFreshnessActivationWindow,
  PORTWATCH_CONTENT_FRESHNESS_ACTIVATION_KEY,
  projectContentFreshnessForWire,
} from './_content-freshness.js';
// @ts-expect-error — JS module, no declaration file
import { applyRedisKeyPrefix, readExistsFlags, redisPipeline } from './_upstash-json.js';
import { isAppOwnedRedisKey } from './_redis-key-ownership.js';

export const config = { runtime: 'edge' };

// Keep these literals in sync with scripts/_resilience-intervals.mjs. Edge
// functions cannot import from scripts/, so tests enforce this mirror.
const RESILIENCE_INTERVAL_KEY_PREFIX = 'resilience:intervals:v13:';
const RESILIENCE_INTERVAL_MIN_RECORD_COUNT = 180;
const RESILIENCE_INTERVAL_METHODOLOGY = 'weight-perturbation-sensitivity-v3';
const RESILIENCE_INTERVAL_SOURCE_VERSION = `resilience-intervals:${RESILIENCE_INTERVAL_KEY_PREFIX}${RESILIENCE_INTERVAL_METHODOLOGY}`;
const RESILIENCE_INTERVAL_PROBE_KEY = `${RESILIENCE_INTERVAL_KEY_PREFIX}US`;
const RESILIENCE_INTERVAL_SCORE_MIN = 0;
const RESILIENCE_INTERVAL_SCORE_MAX = 100;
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
// #6060: the one unavailable cause that is operational coverage rather than a
// source failure. Mirrors CHINA_DECISION_SIGNAL_COVERED_UNAVAILABLE_CAUSE in
// scripts/seed-china-decision-signals.mjs.
const CHINA_DECISION_HEALTHY_QUIET_CAUSE = 'healthy_quiet_window';
const SEED_DOMAINS = {
  'maritime:ukmto-incidents': { key: 'seed-meta:maritime:ukmto-incidents', intervalMin: 37.5, activationKey: 'seed-activated:maritime:ukmto-incidents' }, // 2x matches the 75-minute reader and health budget
  'health:china-coverage':    { key: 'seed-meta:health:china-coverage',    intervalMin: 60, activationKey: 'seed-activated:health:china-coverage' },
  // Phase 1 — Snapshot endpoints
  'seismology:earthquakes':   { key: 'seed-meta:seismology:earthquakes',   intervalMin: 15 },
  'wildfire:fires':           { key: 'seed-meta:wildfire:fires',           intervalMin: 60 },
  'infra:outages':            { key: 'seed-meta:infra:outages',            intervalMin: 15 },
  'climate:anomalies':        { key: 'seed-meta:climate:anomalies',        intervalMin: 120 },
  'climate:disasters':        { key: 'seed-meta:climate:disasters',        intervalMin: 360 },
  'climate:zone-normals':     { key: 'seed-meta:climate:zone-normals',     intervalMin: 44640 },
  'climate:co2-monitoring':   { key: 'seed-meta:climate:co2-monitoring',   intervalMin: 1440 }, // daily cron; health.js maxStaleMin:4320 (3x) is intentionally higher — it's an alarm threshold, not the cron cadence
  'climate:ocean-ice':        { key: 'seed-meta:climate:ocean-ice',        intervalMin: 1440 }, // daily cron; health.js maxStaleMin:2880 (2x) tolerates one missed run
  'climate:news-intelligence': { key: 'seed-meta:climate:news-intelligence', intervalMin: 30 },
  // Daily bundle member; health.js maxStaleMin:4320 (3x). The activation marker keeps the row
  // pending (not degraded) until the first publication; minRecordCount matches api/health.js.
  'climate:reservoir-levels': { key: 'seed-meta:climate:reservoir-levels', intervalMin: 1440, minRecordCount: 50, activationKey: 'seed-activated:climate:reservoir-levels' },
  // Climate bundle member every 3h; health.js maxStaleMin:540. Pending until the first publication.
  'orbital:catalog': { key: 'seed-meta:orbital:catalog', intervalMin: 180, minRecordCount: 250, activationKey: 'seed-activated:orbital:catalog' },
  // Climate bundle member every 12h. intervalMin expresses health.js maxStaleMin:4320 as
  // intervalMin * 2, and minRecordCount matches api/health.js (below one run's count, so a cold
  // start's first run is not partial). Pending until the first publication.
  'orbital:sites': { key: 'seed-meta:orbital:sites', intervalMin: 2160, minRecordCount: 150, activationKey: 'seed-activated:orbital:sites' },
  // #4920 completeness measurement — both run in the daily feed-validation
  // GitHub Actions workflow (00:00 UTC), not Railway. 1440-min cadence;
  // classifier stales at intervalMin*2 = one fully missed day.
  // activationKey (#4927 review P1 + re-review): published from GH Actions
  // only when the operator has added the UPSTASH secrets. 'missing' reads
  // as pending-activation (healthy) ONLY while the durable activation
  // marker is absent — publishers SET it with no TTL on first success, so
  // "has ever published" survives the 7d seed-meta TTL and a dead
  // publisher alarms as missing/stale instead of reverting to pending.
  'news:feed-health':         { key: 'seed-meta:news:feed-health',         intervalMin: 1440, activationKey: 'seed-activated:news:feed-health' },
  'news:recall-benchmark':    { key: 'seed-meta:news:recall-benchmark',    intervalMin: 1440, activationKey: 'seed-activated:news:recall-benchmark' },
  'open-data:chokepoints':    { key: 'seed-meta:open-data:chokepoints:v2', intervalMin: 1440, activationKey: 'seed-activated:open-data:chokepoints:v2' },
  // Phase 2 — Parameterized endpoints
  'unrest:events':            { key: 'seed-meta:unrest:events',            intervalMin: 15 },
  'cyber:threats':            { key: 'seed-meta:cyber:threats',            intervalMin: 240 },
  'market:crypto':            { key: 'seed-meta:market:crypto',            intervalMin: 15 },
  'market:hyperliquid-flow':  { key: 'seed-meta:market:hyperliquid-flow',  intervalMin: 5 }, // Railway cron 5min via seed-bundle-market-backup
  // 5min member; intervalMin*2 = api/health.js maxStaleMin 30. minRecordCount = the two
  // markets (BTC, ETH): a rejected all-unavailable publish writes recordCount 0, which
  // must read coverage_partial instead of ok before the activation marker exists.
  'market:gmx-open-interest': { key: 'seed-meta:market:gmx-open-interest', intervalMin: 15, minRecordCount: 2, activationKey: 'seed-activated:market:gmx-open-interest' },
  'market:etf-flows':         { key: 'seed-meta:market:etf-flows',         intervalMin: 30 },
  // The bundle polls every 30min, but seed-health classifies at intervalMin*2.
  // Use half of /api/health's 180min alarm budget so both operator surfaces agree.
  'market:china-corporate-disclosures': { key: 'seed-meta:market:china-corporate-disclosures', intervalMin: 90 },
  // Same halving rule against /api/health's 180min budget; the bundle polls
  // this member hourly, so 90min still tolerates one missed run.
  'market:china-stock-connect': { key: 'seed-meta:market:china-stock-connect', intervalMin: 90 },
  'market:gulf-quotes':       { key: 'seed-meta:market:gulf-quotes',       intervalMin: 15 },
  'market:stablecoins':       { key: 'seed-meta:market:stablecoins',       intervalMin: 30 },
  'shared:fx-rates':          { key: 'seed-meta:shared:fx-rates',          intervalMin: 1800 }, // 60h staleness budget in api/health.js
  // Phase 3 — Hybrid endpoints
  'natural:events':           { key: 'seed-meta:natural:events',           intervalMin: 270 },
  'weather:hko-warnings':     { key: 'seed-meta:weather:hko-warnings',     intervalMin: 270 },
  'displacement:summary':     { key: 'seed-meta:displacement:summary',     intervalMin: 360 },
  'displacement:border-uk': { key: 'seed-meta:displacement:border-uk', intervalMin: 1440, activationKey: 'seed-activated:displacement:border-uk' },
  'displacement:border-cbp': { key: 'seed-meta:displacement:border-cbp', intervalMin: 1440, activationKey: 'seed-activated:displacement:border-cbp' },
  'displacement:border-frontex': { key: 'seed-meta:displacement:border-frontex', intervalMin: 1440, activationKey: 'seed-activated:displacement:border-frontex' },
  'displacement:border-panama': { key: 'seed-meta:displacement:border-panama', intervalMin: 1440, activationKey: 'seed-activated:displacement:border-panama' },
  'economic:energy-prices':   { key: 'seed-meta:economic:energy-prices',   intervalMin: 75 },
  // Independent hourly producer from scripts/seed-fred-rates.mjs. This
  // operator-only endpoint stays strict; api/health.js owns the bounded
  // deploy-before-provisioning window for public health.
  'economic:fred-rates':      { key: 'seed-meta:economic:fred-rates',      intervalMin: 60, minRecordCount: 24 },
  // Aligned with health.js SEED_META (intervalMin = maxStaleMin / 2)
  'market:stocks':            { key: 'seed-meta:market:stocks',            intervalMin: 15 },
  'market:commodities':       { key: 'seed-meta:market:commodities',       intervalMin: 15 },
  // Daily SGE prints; intervalMin*2 matches api/health.js's 72h run budget.
  'market:physical-premium':  {
    key: 'seed-meta:market:physical-premium',
    intervalMin: 2160,
    minRecordCount: 2,
    activationKey: 'seed-activated:market:physical-premium',
  },
  'market:physical-divergence': {
    key: 'seed-meta:market:physical-divergence',
    intervalMin: 2160,
    minRecordCount: 2,
    activationKey: 'seed-activated:market:physical-divergence',
    enforceInputFreshUntil: true,
  },
  'market:gold-extended':     { key: 'seed-meta:market:gold-extended',     intervalMin: 15 },
  'market:gold-etf-flows':    { key: 'seed-meta:market:gold-etf-flows',    intervalMin: 1440 },
  // maxStaleMin in health.js is 44640 (~31 days; IMF IFS is monthly w/ 2-3mo lag).
  // This endpoint flags stale at intervalMin*2, so keep intervalMin = 22320 to match.
  'market:gold-cb-reserves':  { key: 'seed-meta:market:gold-cb-reserves',  intervalMin: 22320 },
  'market:sectors':           { key: 'seed-meta:market:sectors',           intervalMin: 15 },
  'aviation:faa':             { key: 'seed-meta:aviation:faa',             intervalMin: 45 },
  'news:insights':            { key: 'seed-meta:news:insights',            intervalMin: 15 },
  // #6263: the sibling of news:insights above, and registered on the same
  // terms. Hourly tail LLM stage in seed-forecasts; intervalMin*2 = 120min,
  // the api/health.js marketImplications budget. Both keys also carry a
  // `synthesisFailure` contract in api/health.js that escalates on consecutive
  // misses — this endpoint models neither key's streak, so within the 120min
  // window it reports `ok` where /api/health may already report SEED_ERROR.
  // That is the same coarse-vs-detailed split news:insights has always had,
  // not a new divergence: the producer holds `fetchedAt` at the vintage it is
  // still serving, so a stage that stops entirely still ages into `stale` here
  // on exactly the budget above.
  'intelligence:market-implications': { key: 'seed-meta:intelligence:market-implications', intervalMin: 60 },
  'positive-events:geo':      { key: 'seed-meta:positive-events:geo',      intervalMin: 30 },
  'intelligence:risk-scores': { key: 'seed-meta:intelligence:risk-scores', intervalMin: 15, ciiInputs: true }, // CII warm-ping every 8min; intervalMin*2 = 30min, aligned with api/health.js riskScores. ciiInputs grades the per-input report with the same policy (api/_cii-input-health.js).
  'conflict:iran-events':     { key: 'seed-meta:conflict:iran-events',     intervalMin: 22 }, // ais-relay Middle East strike loop every 10min; intervalMin*2 = 44min, aligned with api/health.js iranEvents (45).
  'conflict:strike-pressure:v2': { key: 'seed-meta:conflict:strike-pressure:v2', intervalMin: 22, activationKey: 'seed-activated:conflict:strike-pressure:v2' }, // the relay's v2 shadow loop (CII v15 B3), same cadence; aligned with api/health.js strikePressureV2 (45).
  'conflict:strike-pressure': { key: 'seed-meta:conflict:strike-pressure', intervalMin: 22, activationKey: 'seed-activated:conflict:strike-pressure' }, // same relay loop adds each healthy window to the 30-day CII strike tally; aligned with api/health.js strikePressure (45).
  'conflict:ucdp-events':     { key: 'seed-meta:conflict:ucdp-events',     intervalMin: 210 },
  'conflict:acled-intel':     { key: 'seed-meta:conflict:acled-intel',     intervalMin: 19 },
  'weather:alerts':           { key: 'seed-meta:weather:alerts',           intervalMin: 15 },
  'weather:imd-cyclone-marine': { key: 'seed-meta:weather:imd-cyclone-marine', intervalMin: 15 },
  // Hyphen: runSeed('transit', 'ttc-alerts') writes seed-meta:transit:ttc-alerts.
  'transit:ttc:alerts':       { key: 'seed-meta:transit:ttc-alerts',       intervalMin: 15 },
  'economic:spending':        { key: 'seed-meta:economic:spending',        intervalMin: 60 },
  'intelligence:gpsjam':      { key: 'seed-meta:intelligence:gpsjam',      intervalMin: 720 }, // 720 × 2 = 1440min (24h) staleness; matches api/health.js gpsjam.maxStaleMin. Widened from 360 (12h) on 2026-04-29 alongside Wingbits API quota incident — see PR #3494 + the seeder graceful-failure path at scripts/fetch-gpsjam.mjs:258-262.
  'intelligence:satellites':  { key: 'seed-meta:intelligence:satellites',  intervalMin: 90 },
  'military:flights':         { key: 'seed-meta:military:flights',         intervalMin: 8 },
  // #6845 item 3: staleness was invisible — this endpoint had no entry for the
  // bases corpus at all, and /api/health checked only the presence of
  // military:bases:active. The seeder runs on Military-Bases' 30-day cadence
  // (seed-bundle-static-ref-HEAVY since #6806 moved the three expensive members
  // off leftover), so intervalMin = one cadence and stale fires at
  // 2x = one fully missed cycle. activationKey is the active-version pointer
  // itself: atomicSwitch writes it atomically with seed-meta, so a deployment
  // that has never published reads as pending-activation rather than missing,
  // while the #6806 missing-marker case (pointer present, seed-meta absent)
  // still alarms and forces the repair path to matter. minRecordCount floors
  // the corpus near the published 125,380 — the integrity half of the item: a
  // degenerate partial seed must not read as a healthy quiet cycle.
  'military:bases':           { key: 'seed-meta:military:bases',           intervalMin: 43200, activationKey: 'military:bases:active', minRecordCount: 100_000 },
  'military:cross-strait-activity': { key: 'seed-meta:military:cross-strait-activity', intervalMin: 180 },
  'military:cross-strait-activity-bootstrap': { key: 'seed-meta:military:cross-strait-activity-bootstrap', intervalMin: 180 },
  'military:cross-strait-activity:complete': { key: 'seed-meta:military:cross-strait-activity:complete', intervalMin: 180 },
  'military:cross-strait-activity:taiwan-mnd': { key: 'seed-meta:military:cross-strait-activity:taiwan-mnd', intervalMin: 180 },
  'military:cross-strait-activity:japan-mod': { key: 'seed-meta:military:cross-strait-activity:japan-mod', intervalMin: 180 },
  'military:defense-patents': { key: 'seed-meta:military:defense-patents', intervalMin: 12600 },
  'military-forecast-inputs': { key: 'seed-meta:military-forecast-inputs', intervalMin: 8 },
  'military-surges':         { key: 'seed-meta:military-surges',         intervalMin: 8 },
  'infra:service-statuses':   { key: 'seed-meta:infra:service-statuses',   intervalMin: 60 },
  'supply_chain:shipping':    { key: 'seed-meta:supply_chain:shipping',    intervalMin: 120 },
  'supply_chain:chokepoints': { key: 'seed-meta:supply_chain:chokepoints', intervalMin: 30 },
  // 60d static-ref bundle (intervalMin*2 = 120d, matching api/health.js maxStaleMin).
  // minRecordCount tracks minStagedCommodities() in scripts/seed-mineral-production.mjs
  // (ceil(14 * 0.7)); api/ cannot import from scripts/, so bump both together when
  // scripts/shared/mineral-commodities.json gains or loses a commodity.
  'supply-chain:mineral-production': { key: 'seed-meta:supply-chain:mineral-production', intervalMin: 86400, minRecordCount: 10 },
  'cable-health':             { key: 'seed-meta:cable-health',             intervalMin: 30 },
  'infrastructure:submarine-cables': { key: 'seed-meta:infrastructure:submarine-cables', intervalMin: 12600 },
  'prediction:markets': {
    key: 'seed-meta:prediction:markets',
    intervalMin: 8,
    minRecordCount: 20,
    // Mirrors api/health.js (#5875). A one-market floor detects an empty pool
    // without asserting that a naturally quiet category must sustain volume.
    minPoolCounts: PREDICTION_MARKET_MIN_POOL_COUNTS,
  },
  'aviation:intl':            { key: 'seed-meta:aviation:intl',            intervalMin: 45 }, // intervalMin*2 = 90min staleness. seed-aviation's freshness gate (AVIATIONSTACK_MIN_REFRESH_MIN, default 55) lets fetchedAt age to ~55+cron between paid fetches; 90min matches the aviation:faa sibling + api/health.js intlDelays maxStaleMin:90. Was 15 (30min) and false-WARNed every cycle once the gate landed.
  'theater-posture':          { key: 'seed-meta:theater-posture',          intervalMin: 8 },
  'economic:worldbank-techreadiness': { key: 'seed-meta:economic:worldbank-techreadiness:v1', intervalMin: 5040 },
  'economic:worldbank-progress':      { key: 'seed-meta:economic:worldbank-progress:v1',     intervalMin: 5040 },
  'economic:worldbank-renewable':     { key: 'seed-meta:economic:worldbank-renewable:v1',    intervalMin: 5040 },
  'economic:bis-extended':    { key: 'seed-meta:economic:bis-extended',    intervalMin: 720 }, // 12h Railway cron; "seeder ran" aggregate — per-dataset freshness lives below
  'economic:china-macro':     { key: 'seed-meta:economic:china-macro-transport', intervalMin: 2160 },
  'economic:china-release-calendar': { key: 'seed-meta:economic:china-release-calendar', intervalMin: 2160 },
  'china:policy-events':      { key: 'seed-meta:china:policy-events',      intervalMin: 360 },
  // The producer still runs every 15min. seed-health stales at intervalMin*2,
  // so 90 mirrors the three-hour operational-coverage budget in api/health.js.
  'intelligence:china-decision-signals': { key: 'seed-meta:intelligence:china-decision-signals', intervalMin: 90, minRecordCount: 6 },
  'economic:bis-dsr':                  { key: 'seed-meta:economic:bis-dsr',                  intervalMin: 720 }, // 12h cron; only written when DSR slice fetched fresh entries
  'economic:bis-property-residential': { key: 'seed-meta:economic:bis-property-residential', intervalMin: 720 }, // 12h cron; only written when SPP slice fetched fresh entries
  'economic:bis-property-commercial':  { key: 'seed-meta:economic:bis-property-commercial',  intervalMin: 720 }, // 12h cron; only written when CPP slice fetched fresh entries
  'economic:cbr-rates':                { key: 'seed-meta:economic:cbr-rates',                intervalMin: 1440, minRecordCount: 31 }, // daily cron (seed-bundle-macro); api/health.js maxStaleMin 4320 = 3x. minRecordCount mirrors MIN_RATE_COUNT (30) + the key rate.
  'economic:boc-valet':                { key: 'seed-meta:economic:boc-valet',                intervalMin: 1440, minRecordCount: 19 }, // daily cron (seed-bundle-macro); api/health.js maxStaleMin 4320 = 3x. minRecordCount = 15 FX + policy + 3 yields.
  'economic:statcan-wds':              { key: 'seed-meta:economic:statcan-wds',              intervalMin: 1440, minRecordCount: 2 }, // daily cron; floor is CPI YoY + LFS unemployment. Empty change-list is valid quiet.
  'research:tech-events':    { key: 'seed-meta:research:tech-events',     intervalMin: 240 },
  // Seeder-owned meta for the research:tech-events:v1 mirror (scripts/
  // seed-research.mjs). MUST stay distinct from the relay-owned
  // seed-meta:research:tech-events above: the relay defers its boot seed while
  // the shared key is fresh, so a second writer there starves the bootstrap
  // payload (incident 2026-09-23). This entry gives the hourly mirror its own
  // heartbeat instead of riding the relay's.
  'research:tech-events-seeder': { key: 'seed-meta:research:tech-events:seeder', intervalMin: 90 },
  'research:arxiv-hn-trending': { key: 'seed-meta:research:arxiv-hn-trending', intervalMin: 75 },
  'intelligence:gdelt-intel': { key: 'seed-meta:intelligence:gdelt-intel', intervalMin: 23 }, // 15min materializer cron (#5863); intervalMin = maxStaleMin / 2 (45 / 2), matching api/health.js — was 210 against the retired 4h DOC cron.
  'gdelt:bulk:country-articles': { key: 'seed-meta:gdelt:bulk:country-articles', intervalMin: 23 }, // same materializer tick; standalone health key for the per-country index (#7748).
  'correlation:cards':        { key: 'seed-meta:correlation:cards',        intervalMin: 5 },
  'infra:grid-disruption-clock': {
    key: 'seed-meta:infra:grid-disruption-clock', intervalMin: 10,
    activationKey: 'seed-activated:infra:grid-disruption-clock',
  },
  'correlation:market-alerts': { key: 'seed-meta:correlation:market-alerts', intervalMin: 5, activationKey: 'seed-activated:correlation:market-alerts' }, // #8867 ledger tick in seed-bundle-derived-signals; its scorecard shares the run and the marker
  'correlation:market-alerts-scorecard': { key: 'seed-meta:correlation:market-alerts-scorecard', intervalMin: 5, activationKey: 'seed-activated:correlation:market-alerts' },
  'intelligence:advisories':  { key: 'seed-meta:intelligence:advisories',  intervalMin: 60 },
  // Corporate intelligence (#5695): intervalMin = maxStaleMin / 2 (api/health.js: 2880 / 120).
  'intelligence:sec-cik-map': { key: 'seed-meta:intelligence:sec-cik-map', intervalMin: 1440, minRecordCount: 5000 },
  'intelligence:sec-8k-stream': { key: 'seed-meta:intelligence:sec-8k-stream', intervalMin: 60, minRecordCount: 50 },
  'intelligence:social-reddit': { key: 'seed-meta:intelligence:social-reddit', intervalMin: 270 }, // 180min relay loop (3h; dropped from 60min now that ScrapeCreators handles Reddit); intervalMin = maxStaleMin / 2 (540 / 2), matching api/health.js
  'intelligence:wsb-tickers': { key: 'seed-meta:intelligence:wsb-tickers', intervalMin: 270 }, // 180min relay loop (3h); intervalMin = maxStaleMin / 2 (540 / 2), matching api/health.js
  'trade:customs-revenue':    { key: 'seed-meta:trade:customs-revenue',    intervalMin: 720 },
  'trade:us-hts:catalog':     { key: 'seed-meta:trade:us-hts:catalog',     intervalMin: 720, minRecordCount: 100, activationKey: 'seed-activated:trade:us-hts' }, // intervalMin = maxStaleMin / 2, matching api/health.js
  'comtrade:bilateral-hs4-ext': { key: 'seed-meta:comtrade:bilateral-hs4-ext', intervalMin: 25200, minRecordCount: 110 }, // monthly extended-headings seed on the 15th; same budget and floor as the core run
  'comtrade:bilateral-hs4':   { key: 'seed-meta:comtrade:bilateral-hs4',   intervalMin: 25200, minRecordCount: 110 }, // intervalMin*2 = health.js 35d budget for the monthly Railway seed; minRecordCount matches api/health.js + MIN_COUNTRY_COVERAGE
  'supply-chain:vulnerability': {
    key: 'seed-meta:supply-chain:vulnerability',
    intervalMin: 1440,
    minRecordCount: 110,
    minRankableRecordCount: SUPPLY_VULNERABILITY_MIN_RANKABLE_RECORD_COUNT, // matches api/health.js and the producer floor MIN_COUNTRY_COVERAGE * MIN_SCORED_COMMODITIES_PER_RANKABLE_COUNTRY
    requiredRedistributionPolicyVersion: 1,
    activationKey: 'seed-activated:supply-chain:vulnerability',
  },
  'supply-chain:chokepoint-dependencies': {
    key: 'seed-meta:supply-chain:chokepoint-dependencies',
    intervalMin: 1440,
    minRecordCount: 7,
    requiredRedistributionPolicyVersion: 1,
    activationKey: 'seed-activated:supply-chain:vulnerability',
  },
  'thermal:escalation':       { key: 'seed-meta:thermal:escalation',       intervalMin: 180 },
  'radiation:observations':   { key: 'seed-meta:radiation:observations',   intervalMin: 22.5 }, // 15-min cron; intervalMin*2 matches health.js maxStaleMin:45
  'sanctions:pressure':       { key: 'seed-meta:sanctions:pressure',       intervalMin: 360 },
  'sanctions:entities':       { key: 'seed-meta:sanctions:entities',       intervalMin: 360 },
  'health:air-quality':       { key: 'seed-meta:health:air-quality',       intervalMin: 60 },  // hourly cron (shared seeder writes health + climate keys)
  'economic:grocery-basket':  { key: 'seed-meta:economic:grocery-basket',  intervalMin: 5040 }, // weekly seed; intervalMin = maxStaleMin / 2
  'economic:bigmac':          { key: 'seed-meta:economic:bigmac',          intervalMin: 5040 }, // weekly seed; intervalMin = maxStaleMin / 2
  'resilience:static':        { key: 'seed-meta:resilience:static',        intervalMin: 288000 }, // annual October snapshot; intervalMin = health.js maxStaleMin / 2 (400d alert threshold)
  'resilience:food-stocks':   { key: 'seed-meta:resilience:food-stocks',   intervalMin: 43200 }, // monthly WASDE; intervalMin = health.js maxStaleMin / 2 (86400 / 2)
  'demographics:capability':  { key: 'seed-meta:demographics:capability', intervalMin: 18000, minRecordCount: 150 }, // static-ref every 20d; 25d /api/health budget expressed as intervalMin * 2.
  'resilience:education-attainment': {
    key: 'seed-meta:resilience:education-attainment',
    intervalMin: 5760, // 11520min /api/health budget expressed as intervalMin * 2.
    minRankableRecordCount: EDUCATION_MIN_RANKABLE_RECORD_COUNT,
    dataProbe: {
      key: 'resilience:education-attainment:v1',
      kind: 'education_coverage',
      minRankableRecordCount: EDUCATION_MIN_RANKABLE_RECORD_COUNT,
    },
  },
  'resilience:intervals':     {
    key: 'seed-meta:resilience:intervals',
    intervalMin: 420, // Same 840min freshness budget as api/health.js, expressed as intervalMin * 2.
    minRecordCount: RESILIENCE_INTERVAL_MIN_RECORD_COUNT,
    dataProbe: {
      key: RESILIENCE_INTERVAL_PROBE_KEY,
      kind: 'resilience_interval',
      methodology: RESILIENCE_INTERVAL_METHODOLOGY,
      formula: currentResilienceCacheFormula(),
      educationState: currentResilienceEducationState(),
      sourceVersion: RESILIENCE_INTERVAL_SOURCE_VERSION,
    },
  },
  'regulatory:actions':       { key: 'seed-meta:regulatory:actions',       intervalMin: 120 }, // 2h cron; intervalMin = maxStaleMin / 3
  'economic:owid-energy-mix': { key: 'seed-meta:economic:owid-energy-mix', intervalMin: 25200 }, // monthly cron on 1st; intervalMin = health.js maxStaleMin / 2 (50400 / 2)
  'economic:fao-ffpi':        { key: 'seed-meta:economic:fao-ffpi',        intervalMin: 43200 }, // monthly seed; intervalMin = health.js maxStaleMin / 2 (86400 / 2)
  'economic:imf-growth':      { key: 'seed-meta:economic:imf-growth',      intervalMin: 50400 }, // monthly WEO seed; intervalMin = health.js maxStaleMin / 2 (100800 / 2)
  'economic:imf-labor':       { key: 'seed-meta:economic:imf-labor',       intervalMin: 50400 }, // monthly WEO seed; intervalMin = health.js maxStaleMin / 2 (100800 / 2)
  'economic:imf-external':    { key: 'seed-meta:economic:imf-external',    intervalMin: 50400 }, // monthly WEO seed; intervalMin = health.js maxStaleMin / 2 (100800 / 2)
  // plan 2026-04-25-004 Phase 2: financialSystemExposure component seeders.
  // intervalMin = health.js maxStaleMin / 2 (mirrors the IMF-pattern). Bundle: scripts/seed-bundle-macro.mjs.
  'economic:wb-external-debt': { key: 'seed-meta:economic:wb-external-debt', intervalMin: 50400 }, // annual WB IDS publication; intervalMin = health.js maxStaleMin / 2 (100800 / 2)
  'economic:capital-flows':    { key: 'seed-meta:economic:capital-flows',    intervalMin: 7200 },  // weekly; intervalMin = health.js maxStaleMin / 2 (14400 / 2)
  'economic:bis-lbs':          { key: 'seed-meta:economic:bis-lbs',          intervalMin: 7200 },  // BIS LBS quarterly; intervalMin = health.js maxStaleMin / 2 (14400 / 2)
  'economic:fatf-listing':     { key: 'seed-meta:economic:fatf-listing',     intervalMin: 30240 }, // FATF plenary 3×/year; intervalMin = health.js maxStaleMin / 2 (60480 / 2)
  'product-catalog':          { key: 'seed-meta:product-catalog',          intervalMin: 360 }, // relay loop every 6h; intervalMin = health.js maxStaleMin / 3 (1080 / 3)
  'portwatch:chokepoints-ref': { key: 'seed-meta:portwatch:chokepoints-ref', intervalMin: 10080 },
  'portwatch:disruptions':    { key: 'seed-meta:portwatch:disruptions',    intervalMin: 75 }, // active disruptions seed; intervalMin*2 = 150min matches api/health.js
  // #6060: mirror /api/health's decision-critical content contract. The
  // heartbeat and 174-country cardinality can both be green while CN/HK's
  // cached observations are older than the corridor adapter's 144h budget.
  'supply_chain:portwatch-ports': {
    key: 'seed-meta:supply_chain:portwatch-ports',
    intervalMin: 720,
    minRecordCount: 174,
    requireContentFreshness: { countries: ['CN', 'HK'], budgetMinutes: 10 * 24 * 60 },
    contentFreshnessActivationKey: PORTWATCH_CONTENT_FRESHNESS_ACTIVATION_KEY,
  }, // 12h cron (0 */12 * * *); intervalMin = maxStaleMin / 3 (2160 / 3); #3613 requires 174-country coverage before OK.
  'energy:chokepoint-flows': { key: 'seed-meta:energy:chokepoint-flows', intervalMin: 360 }, // 6h relay loop; intervalMin = maxStaleMin / 2 (720 / 2)
  'energy:eia-petroleum':   { key: 'seed-meta:energy:eia-petroleum',   intervalMin: 1440 }, // daily bundle cron; intervalMin*3 = health.js maxStaleMin (4320)
  'energy:spine':                 { key: 'seed-meta:energy:spine',                 intervalMin: 1440 }, // daily cron (0 6 * * *); intervalMin = maxStaleMin / 2 (2880 / 2)
  'energy:ember': { key: 'seed-meta:energy:ember', intervalMin: 1440 }, // daily cron (0 8 * * *); intervalMin = maxStaleMin / 2 (2880 / 2)
  'energy:spr-policies': { key: 'seed-meta:energy:spr-policies', intervalMin: 288000 }, // annual static registry; intervalMin = health.js maxStaleMin / 2 (576000 / 2)
  'energy:pipelines-gas': { key: 'seed-meta:energy:pipelines-gas', intervalMin: 10080 }, // weekly cron (7d); intervalMin = health.js maxStaleMin / 2 (20160 / 2)
  'energy:pipelines-oil': { key: 'seed-meta:energy:pipelines-oil', intervalMin: 10080 }, // weekly cron; same seeder writes both keys
  'energy:storage-facilities': { key: 'seed-meta:energy:storage-facilities', intervalMin: 10080 }, // weekly cron (7d); intervalMin = health.js maxStaleMin / 2 (20160 / 2)
  'energy:fuel-shortages': { key: 'seed-meta:energy:fuel-shortages', intervalMin: 1440 }, // daily cron; intervalMin = health.js maxStaleMin / 2 (2880 / 2)
  'energy:disruptions': { key: 'seed-meta:energy:disruptions', intervalMin: 10080 }, // weekly cron; intervalMin = health.js maxStaleMin / 2 (20160 / 2)
  'market:aaii-sentiment': { key: 'seed-meta:market:aaii-sentiment', intervalMin: 10080 }, // weekly cron; intervalMin = maxStaleMin / 2 (20160 / 2)
  'intelligence:regional-briefs': { key: 'seed-meta:intelligence:regional-briefs', intervalMin: 10080 }, // weekly cron; intervalMin = health.js maxStaleMin / 2 (20160 / 2)
  'economic:eurostat-house-prices': { key: 'seed-meta:economic:eurostat-house-prices', intervalMin: 36000 }, // weekly cron, annual data; intervalMin = health.js maxStaleMin / 2 (72000 / 2)
  'economic:eurostat-gov-debt-q':   { key: 'seed-meta:economic:eurostat-gov-debt-q',   intervalMin: 10080 }, // 2d cron, quarterly data; intervalMin = health.js maxStaleMin / 2 (20160 / 2)
  'economic:eurostat-industrial-production': { key: 'seed-meta:economic:eurostat-industrial-production', intervalMin: 3600 }, // daily cron, monthly data; intervalMin = health.js maxStaleMin / 2 (7200 / 2)
  'resilience:recovery:reexport-share':   { key: 'seed-meta:resilience:recovery:reexport-share',   intervalMin: 43200 }, // monthly bundle cron (30d); intervalMin*2 = 60d matches health.js maxStaleMin
  'resilience:recovery:sovereign-wealth': { key: 'seed-meta:resilience:recovery:sovereign-wealth', intervalMin: 43200 }, // monthly bundle cron (30d); intervalMin*2 = 60d matches health.js maxStaleMin
  // #5736 — historical-intelligence ingest health. Distinct from each
  // collector's own seed key above: scripts/_seed-history.mjs appends to the
  // Convex intel-history store fail-open, so a permanently broken relay leg
  // used to leave the collector green and the store empty. `fetchedAt` on these
  // keys is the last HEALTHY append, so a prolonged rejection reads `stale`
  // here while the collector stays `ok`; `sourceState: 'unavailable'` reports
  // an un-provisioned relay as `not_configured` rather than an eternal warn.
  // activationKey: the record only exists after the collector's next Railway
  // tick, so absence before the first report is pending-activation, not a
  // degraded 503. intervalMin*2 mirrors api/health.js maxStaleMin.
  'intel-history:conflict:acled-intel': {
    key: 'seed-meta:intel-history:conflict:acled-intel',
    intervalMin: 19,
    activationKey: 'seed-activated:intel-history:conflict:acled-intel',
  },
  'intel-history:military:cross-strait-activity': {
    key: 'seed-meta:intel-history:military:cross-strait-activity',
    intervalMin: 360,
    activationKey: 'seed-activated:intel-history:military:cross-strait-activity',
  },
  'intel-history:energy:intelligence': {
    key: 'seed-meta:intel-history:energy:intelligence',
    intervalMin: 360,
    activationKey: 'seed-activated:intel-history:energy:intelligence',
  },
  // #11245 collectors (scripts/_intel-history-collectors.mjs).
  'intel-history:conflict:ucdp-events': {
    key: 'seed-meta:intel-history:conflict:ucdp-events',
    intervalMin: 360,
    activationKey: 'seed-activated:intel-history:conflict:ucdp-events',
  },
  'intel-history:unrest:events': {
    key: 'seed-meta:intel-history:unrest:events',
    intervalMin: 60,
    activationKey: 'seed-activated:intel-history:unrest:events',
  },
  'intel-history:cyber:threats': {
    key: 'seed-meta:intel-history:cyber:threats',
    intervalMin: 120,
    activationKey: 'seed-activated:intel-history:cyber:threats',
  },
  'intel-history:maritime:portwatch-disruptions': {
    key: 'seed-meta:intel-history:maritime:portwatch-disruptions',
    intervalMin: 75,
    activationKey: 'seed-activated:intel-history:maritime:portwatch-disruptions',
  },
  'intel-history:natural:earthquakes': {
    key: 'seed-meta:intel-history:natural:earthquakes',
    intervalMin: 15,
    activationKey: 'seed-activated:intel-history:natural:earthquakes',
  },
  'intel-history:natural:events': {
    key: 'seed-meta:intel-history:natural:events',
    intervalMin: 60,
    activationKey: 'seed-activated:intel-history:natural:events',
  },
  'intel-history:aviation:intl': {
    key: 'seed-meta:intel-history:aviation:intl',
    intervalMin: 45,
    activationKey: 'seed-activated:intel-history:aviation:intl',
  },
  'transit:viarail-live': { key: 'seed-meta:transit:viarail-live', intervalMin: 15 }, // 15min cron; intervalMin*3 = health.js maxStaleMin 45
};

// Middle East strike feed (conflict:iran-events:v1); mirrors api/health.js.
// Default OFF: the relay loop does not run, so drop the key from staleness
// classification. IRAN_EVENTS_ENABLED=true turns on producer and probe together.
if ((process.env.IRAN_EVENTS_ENABLED ?? 'false').toLowerCase() !== 'true') {
  delete SEED_DOMAINS['conflict:iran-events'];
  delete SEED_DOMAINS['conflict:strike-pressure'];
  delete SEED_DOMAINS['conflict:strike-pressure:v2'];
}

function parseJsonValue(raw) {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function parseFiniteRecordCount(raw) {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  if (typeof raw === 'string' && raw.trim() !== '') {
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function isEnabledEnv(name, defaultValue) {
  return String(process.env[name] ?? defaultValue).toLowerCase() === 'true';
}

function isResiliencePillarCombineEnabled() {
  return process.env.RESILIENCE_PILLAR_COMBINE_ENABLED?.trim().toLowerCase() !== 'false';
}

function currentResilienceCacheFormula() {
  // Mirrors server/worldmonitor/resilience/v1/_shared.ts currentCacheFormula().
  // Edge functions cannot import the server module, so this is intentionally
  // duplicated and guarded by tests.
  return isResiliencePillarCombineEnabled() &&
    isEnabledEnv('RESILIENCE_SCHEMA_V2_ENABLED', 'true')
    ? 'pc'
    : 'd6';
}

function currentResilienceEducationState() {
  return isEnabledEnv('RESILIENCE_EDUCATION_ENABLED', 'true')
    ? 'education-on'
    : 'education-off';
}

function isValidResilienceIntervalPayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false;
  if (typeof payload.p05 !== 'number' || !Number.isFinite(payload.p05)) return false;
  if (typeof payload.p95 !== 'number' || !Number.isFinite(payload.p95)) return false;
  return (
    payload.p05 >= RESILIENCE_INTERVAL_SCORE_MIN &&
    payload.p05 <= RESILIENCE_INTERVAL_SCORE_MAX &&
    payload.p95 >= RESILIENCE_INTERVAL_SCORE_MIN &&
    payload.p95 <= RESILIENCE_INTERVAL_SCORE_MAX &&
    payload.p05 <= payload.p95
  );
}

function evaluateDataProbe(cfg, raw) {
  if (!cfg) return null;
  const requiredFormula = cfg.kind === 'resilience_interval'
    ? currentResilienceCacheFormula()
    : cfg.formula ?? null;
  const requiredEducationState = cfg.kind === 'resilience_interval'
    ? currentResilienceEducationState()
    : cfg.educationState ?? null;
  if (!raw) {
    return {
      ok: false,
      status: 'data_missing',
      key: cfg.key,
      requiredMethodology: cfg.methodology ?? null,
      requiredSourceVersion: cfg.sourceVersion ?? null,
      requiredFormula,
      requiredEducationState,
    };
  }

  const parsed = unwrapEnvelope(parseJsonValue(raw)).data;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      ok: false,
      status: 'data_invalid',
      key: cfg.key,
      requiredMethodology: cfg.methodology ?? null,
      requiredSourceVersion: cfg.sourceVersion ?? null,
      requiredFormula,
      requiredEducationState,
    };
  }

  const methodology = typeof parsed.methodology === 'string' ? parsed.methodology : null;
  const formula = typeof parsed._formula === 'string' ? parsed._formula : null;
  const educationState = typeof parsed._educationState === 'string' ? parsed._educationState : null;
  if (cfg.kind === 'education_coverage') {
    const rankableRecordCount = parseEducationPayloadRankableRecordCount(parsed);
    const ok = rankableRecordCount != null && rankableRecordCount >= cfg.minRankableRecordCount;
    return {
      ok,
      status: ok ? 'ok' : 'coverage_partial',
      key: cfg.key,
      rankableRecordCount,
      minRankableRecordCount: cfg.minRankableRecordCount,
    };
  }
  if (cfg.methodology && methodology !== cfg.methodology) {
    return {
      ok: false,
      status: 'methodology_mismatch',
      key: cfg.key,
      methodology,
      formula,
      requiredMethodology: cfg.methodology,
      requiredSourceVersion: cfg.sourceVersion ?? null,
      requiredFormula,
      educationState,
      requiredEducationState,
    };
  }

  if (requiredFormula && formula !== requiredFormula) {
    return {
      ok: false,
      status: 'formula_mismatch',
      key: cfg.key,
      formula,
      requiredFormula,
      educationState,
      requiredEducationState,
      methodology,
      requiredMethodology: cfg.methodology ?? null,
      requiredSourceVersion: cfg.sourceVersion ?? null,
    };
  }

  const educationStateMatches = educationState === requiredEducationState;
  if (requiredEducationState && !educationStateMatches) {
    return {
      ok: false,
      status: 'construct_mismatch',
      key: cfg.key,
      formula,
      requiredFormula,
      educationState,
      requiredEducationState,
      methodology,
      requiredMethodology: cfg.methodology ?? null,
      requiredSourceVersion: cfg.sourceVersion ?? null,
    };
  }

  if (cfg.kind === 'resilience_interval' && !isValidResilienceIntervalPayload(parsed)) {
    return {
      ok: false,
      status: 'data_invalid',
      key: cfg.key,
      formula,
      requiredFormula,
      educationState,
      requiredEducationState,
      methodology,
      requiredMethodology: cfg.methodology ?? null,
      requiredSourceVersion: cfg.sourceVersion ?? null,
      p05: typeof parsed.p05 === 'number' && Number.isFinite(parsed.p05) ? parsed.p05 : null,
      p95: typeof parsed.p95 === 'number' && Number.isFinite(parsed.p95) ? parsed.p95 : null,
    };
  }

  return {
    ok: true,
    status: 'ok',
    key: cfg.key,
    methodology,
    requiredMethodology: cfg.methodology ?? null,
    requiredSourceVersion: cfg.sourceVersion ?? null,
    formula,
    requiredFormula,
    educationState,
    requiredEducationState,
    computedAt: typeof parsed.computedAt === 'string' ? parsed.computedAt : null,
  };
}

async function getSeedBatch(entries) {
  const commands = [];
  const metaSlots = [];
  const probeSlots = [];
  const activationSlots = [];
  const contentFreshnessActivationSlots = [];
  const batchKey = (key) => (isAppOwnedRedisKey(key) ? applyRedisKeyPrefix(key) : key);
  for (const [domain, cfg] of entries) {
    metaSlots.push({ domain, key: cfg.key, index: commands.length });
    commands.push(['GET', batchKey(cfg.key)]);
    if (cfg.dataProbe?.key) {
      probeSlots.push({ domain, index: commands.length });
      commands.push(['GET', batchKey(cfg.dataProbe.key)]);
    }
    if (cfg.activationKey) {
      activationSlots.push({ domain, index: commands.length });
      commands.push(['EXISTS', batchKey(cfg.activationKey)]);
    }
    if (cfg.contentFreshnessActivationKey) {
      contentFreshnessActivationSlots.push({ domain, index: commands.length });
      commands.push(['EXISTS', batchKey(cfg.contentFreshnessActivationKey)]);
    }
  }

  // Most rows are written by the Railway seeder fleet and stay raw. The small
  // route-owned set is finalized above into this deployment's namespace. Send
  // the mixed pipeline verbatim so the Redis helper cannot prefix every key
  // as one ownership class (#7674).
  const data = await redisPipeline(commands, 3000, true);
  if (!data) throw new Error('Redis not configured');

  const metaMap = new Map();
  const probeMap = new Map();
  for (const slot of metaSlots) {
    const raw = data[slot.index]?.result;
    if (raw) {
      const parsed = parseJsonValue(raw);
      if (parsed) metaMap.set(slot.key, parsed);
    }
  }
  for (const slot of probeSlots) {
    probeMap.set(slot.domain, data[slot.index]?.result ?? null);
  }
  // Both maps are THREE-valued (#6095, matching api/health.js and
  // api/mcp/freshness.ts): `readExistsFlags` adds a domain only when the
  // EXISTS entry has an explicit result of 0 or 1. Per-command errors,
  // `{}`, null results, and missing slots remain unknown, so a malformed
  // pipeline body can never be interpreted as clean absence (#6115).
  const activatedMap = readExistsFlags(
    activationSlots.map((slot) => data[slot.index]),
    activationSlots.map((slot) => slot.domain),
  );
  const contentFreshnessActivatedMap = readExistsFlags(
    contentFreshnessActivationSlots.map((slot) => data[slot.index]),
    contentFreshnessActivationSlots.map((slot) => slot.domain),
  );
  return { metaMap, probeMap, activatedMap, contentFreshnessActivatedMap };
}

// Per-country states the bilateral HS4 seeder records when it could not
// observe a reporter this run (see scripts/seed-comtrade-bilateral-hs4.mjs).
const BILATERAL_FAILURE_STATES = new Set(['unavailable', 'malformed', 'incomplete', 'not_attempted']);

export async function handleSeedHealth(req, options = {}) {
  const hasInjectedClock = Object.hasOwn(options, 'now');
  const now = hasInjectedClock ? options.now : Date.now();
  if (isDisallowedOrigin(req))
    return new Response('Forbidden', { status: 403 });

  const cors = getCorsHeaders(req);
  if (req.method === 'OPTIONS')
    return new Response(null, { status: 204, headers: cors });

  const apiKeyResult = await validateApiKey(req, { forceKey: true });
  if (!apiKeyResult.valid || apiKeyResult.kind !== 'enterprise')
    return jsonResponse({ error: 'Operator API key required' }, 401, cors);

  const entries = Object.entries(SEED_DOMAINS);

  let metaMap;
  let activatedMap = new Map();
  let contentFreshnessActivatedMap = new Map();
  let probeMap;
  try {
    ({ metaMap, probeMap, activatedMap, contentFreshnessActivatedMap } = await getSeedBatch(entries));
  } catch {
    return jsonResponse({ error: 'Redis unavailable' }, 503, cors);
  }

  // Content-freshness activation deadlines are evaluated against the clock at
  // which the Redis batch finished. A production request that crosses the
  // deadline while awaiting Redis must not preserve its request-start grace;
  // injected clocks stay fixed so unit tests remain deterministic.
  const evaluationNow = hasInjectedClock ? now : Date.now();

  const seeds = {};
  let staleCount = 0;
  let missingCount = 0;
  let criticalCount = 0;

  for (const [domain, cfg] of entries) {
    const meta = metaMap.get(cfg.key);
    const maxStalenessMs = cfg.intervalMin * 2 * 60 * 1000;
    // #6095 review: mirrors api/health.js's `activationUnknown`. A verdict
    // reached from an UNREADABLE marker is otherwise byte-identical to one
    // reached from evidence, so an operator cannot tell "the EXISTS command
    // failed" from "the producer genuinely never published" — different
    // remediations. Reports which evidence the verdict rests on; softens and
    // hardens nothing on its own.
    const activationUnknown = (cfg.activationKey && !activatedMap.has(domain))
      || (cfg.contentFreshnessActivationKey && !contentFreshnessActivatedMap.has(domain));

    if (!meta) {
      if (cfg.activationKey && activatedMap.get(domain) !== true) {
        // Never seeded (durable marker absent) AND operator-activation-
        // gated: healthy pending state, not an alarm (#4927 review P1).
        // Once the marker exists, missing meta falls through to
        // 'missing' — a publisher that ran once and died must alarm
        // (#4927 re-review P1).
        // #6095 audited this grace and kept it soft on an UNREADABLE marker,
        // unlike the content-freshness grace below, and mirrors the same call
        // api/health.js makes for ON_DEMAND: the strict verdict here is
        // 'missing' (which drives `overall: degraded` and HTTP 503), so
        // resolving unknown to "activated" would turn a marker blip into a
        // hard-down page for a domain that may genuinely never have run.
        // There is no meta to be wrong about — absence is the whole input.
        seeds[domain] = { status: 'pending-activation', fetchedAt: null, recordCount: null, stale: false };
        if (activationUnknown) seeds[domain].activationUnknown = true;
        continue;
      }
      seeds[domain] = { status: 'missing', fetchedAt: null, recordCount: null, stale: true };
      if (cfg.minRecordCount != null) seeds[domain].minRecordCount = cfg.minRecordCount;
      if (cfg.minRankableRecordCount != null) seeds[domain].minRankableRecordCount = cfg.minRankableRecordCount;
      if (cfg.minPoolCounts) seeds[domain].minPoolCounts = cfg.minPoolCounts;
      missingCount++;
      continue;
    }

    const ageMs = evaluationNow - (meta.fetchedAt || 0);
    const recordCount = parseFiniteRecordCount(meta.recordCount);
    const rankableRecordCount = parseRankableRecordCount(meta);
    const chinaDecisionDiagnostics = domain === 'intelligence:china-decision-signals'
      ? projectChinaDecisionGroupDiagnostics(meta, {
          groupIds: CHINA_DECISION_SIGNAL_GROUP_IDS,
          allowedStates: CHINA_DECISION_SIGNAL_STATES,
          healthyQuietCause: CHINA_DECISION_HEALTHY_QUIET_CAUSE,
        })
      : null;
    const chinaDecisionDiagnosticsInvalid = domain === 'intelligence:china-decision-signals'
      && chinaDecisionDiagnostics === null;
    const chinaDecisionFailureEvidenceInvalid = Boolean(
      chinaDecisionDiagnostics?.coverageFailureInvalidReason,
    );
    const redistributionPolicyVersion = Number.isInteger(meta.redistributionPolicyVersion)
      ? meta.redistributionPolicyVersion
      : null;
    const poolCounts = parsePoolCounts(meta.poolCounts, cfg.minPoolCounts);
    const recordCoveragePartial = cfg.minRecordCount != null
      && (recordCount == null || recordCount < cfg.minRecordCount);
    const rankableCoveragePartial = cfg.minRankableRecordCount != null
      && (rankableRecordCount == null || rankableRecordCount < cfg.minRankableRecordCount);
    const poolCoveragePartial = hasPoolCoverageShortfall(poolCounts, cfg.minPoolCounts);
    const redistributionPolicyPartial = cfg.requiredRedistributionPolicyVersion != null
      && redistributionPolicyVersion !== cfg.requiredRedistributionPolicyVersion;
    const bilateralGaps = domain === 'comtrade:bilateral-hs4' ? {
      preservedCountries: Object.keys(meta.preserveStreaks ?? {}).filter(iso => /^[A-Z]{2}$/.test(iso)),
      countryCoverage: Object.fromEntries(Object.entries(meta.countryCoverage ?? {}).filter(([iso]) => /^[A-Z]{2}$/.test(iso))),
      productCoverageKnown: Boolean(meta.countryCoverage),
      // The run's two reserved world-export requests (R10). Null on a snapshot
      // written before the field existed, which is absence of evidence, not a
      // failure — reporting it as one would flag every legacy run.
      worldExports: meta.worldExports ?? null,
      // The run's three Hormuz LNG origin requests, read by the energy shock
      // model. Null on a snapshot written before the field existed.
      lngOrigin: meta.lngOrigin ?? null,
    } : null;
    // Only failures are a coverage gap. A reporter with no positive rows
    // (no_records) and an observed importer that does not trade every reviewed
    // heading are valid observations; flagging them would keep the domain
    // partial on every healthy run. Both stay visible in bilateralCoverage.
    //
    // World exports and the LNG origin snapshot are run-level fetches, so
    // anything but 'observed' — an unrecognised state included — is a gap their
    // readers (the brief's supplier scale, the gas shock model) inherit.
    const bilateralPartial = bilateralGaps && (bilateralGaps.preservedCountries.length > 0
      || Object.values(bilateralGaps.countryCoverage).some(c => BILATERAL_FAILURE_STATES.has(c?.state))
      || (bilateralGaps.worldExports != null && bilateralGaps.worldExports.state !== 'observed')
      || (bilateralGaps.lngOrigin != null && bilateralGaps.lngOrigin.state !== 'observed'));
    // Same policy as api/health.js riskScores, without the sibling staleness
    // checks this endpoint does not compute.
    const ciiInputs = cfg.ciiInputs ? assessCiiInputs(meta, evaluationNow) : null;
    const ciiInputsPartial = Boolean(ciiInputs && (
      !ciiInputs.valid || ciiInputs.dead.length > 0 || ciiInputs.unfedFamilies.length > 0
    ));
    const coveragePartial = Boolean(bilateralPartial) || recordCoveragePartial
      || ciiInputsPartial
      || rankableCoveragePartial
      || poolCoveragePartial
      || chinaDecisionDiagnosticsInvalid
      || chinaDecisionFailureEvidenceInvalid
      || (chinaDecisionDiagnostics?.staleGroups.length ?? 0) > 0;
    // Source-specific seed projections retain their last-good records while
    // reporting a current upstream failure through sourceState. Treat that as
    // an immediate operator error instead of waiting for the freshness window.
    // `unavailable` means an optional adapter was never configured, matching
    // api/health.js's NOT_CONFIGURED treatment rather than a broken source.
    const sourceUnavailable = meta.sourceState === 'unavailable';
    const sourceBlocked = domain === 'military:cross-strait-activity:japan-mod'
      && meta.sourceState === 'blocked'
      && recordCount != null
      && recordCount > 0;
    const inputFreshUntil = Number(meta.inputFreshUntil);
    const inputFreshnessExpired = cfg.enforceInputFreshUntil === true
      && meta.sourceState === 'ok'
      && (!Number.isFinite(inputFreshUntil) || inputFreshUntil <= evaluationNow);
    const sourceError = inputFreshnessExpired || (typeof meta.sourceState === 'string'
      && meta.sourceState !== 'ok'
      && !sourceUnavailable
      && !sourceBlocked);
    const isError = meta.status === 'error' || sourceError;
    const probe = evaluateDataProbe(cfg.dataProbe, probeMap.get(domain));
    const sourceMismatch = Boolean(
      cfg.dataProbe?.sourceVersion &&
      typeof meta.sourceVersion === 'string' &&
      meta.sourceVersion !== '' &&
      meta.sourceVersion !== cfg.dataProbe.sourceVersion
    );
    const contentFreshness = buildContentFreshnessAssessment(
      meta,
      cfg.requireContentFreshness,
      evaluationNow,
    );
    // Grace requires POSITIVE proof (#6095): the marker was READ and came back
    // absent. An unreadable marker is unknown state, not evidence of a producer
    // that never ran — the same rule api/health.js and api/mcp/freshness.ts
    // apply, so the three surfaces cannot answer differently for one input
    // class. The clean-absent arm is also bounded by the shared rollout window
    // (#6111), so marker eviction or an empty Redis restore cannot excuse the
    // missing block forever.
    const contentFreshnessActivationWindow = contentFreshness
      && !contentFreshness.fieldPresent
      && cfg.contentFreshnessActivationKey
      ? getActiveContentFreshnessActivationWindow(
        cfg.contentFreshnessActivationKey,
        contentFreshnessActivatedMap.get(domain),
        evaluationNow,
      )
      : null;
    const contentFreshnessPending = contentFreshnessActivationWindow !== null;
    const contentFreshnessInvalid = Boolean(
      cfg.requireContentFreshness
      && contentFreshness
      && !contentFreshness.usable
      && !contentFreshnessPending,
    );
    const contentFreshnessStale = Boolean(
      contentFreshness
      && contentFreshness.usable
      && contentFreshness.contentStale
      && !contentFreshnessPending,
    );
    // Keep the new pool-coverage verdict distinct from freshness. The legacy
    // scalar minRecordCount path still contributes to `stale` for wire
    // compatibility, but an empty pool is fresh data with partial coverage.
    const freshnessStale = ageMs > maxStalenessMs;
    const stale = freshnessStale
      || recordCoveragePartial
      || rankableCoveragePartial
      || redistributionPolicyPartial
      || isError
      || sourceMismatch
      || probe?.ok === false
      || contentFreshnessInvalid
      || contentFreshnessStale;
    if (stale || coveragePartial) staleCount++;
    // A policy mismatch is an operator error only once the producer has
    // actually activated. Before the first publish the field is legitimately
    // absent, so escalating then would drive `overall: degraded` (HTTP 503) for
    // the WHOLE endpoint on any ordinary API-before-seeder deploy — and, because
    // the check keys off every configured domain rather than the offending one,
    // it takes every unrelated seed down with it. The domain still reports
    // `policy_incompatible` and still counts toward `stale`/warning either way.
    const policyEnforced = !cfg.activationKey || activatedMap.get(domain) === true;
    if (redistributionPolicyPartial && policyEnforced) criticalCount++;

    seeds[domain] = {
      status: redistributionPolicyPartial
        ? 'policy_incompatible'
        : sourceUnavailable
        ? 'not_configured'
        : isError
        ? 'error'
        : sourceMismatch
          ? 'source_version_mismatch'
          : probe?.ok === false
            ? probe.status
            : freshnessStale
              ? 'stale'
              : coveragePartial
                ? 'coverage_partial'
                : contentFreshnessInvalid
                  ? 'coverage_degraded'
                  : contentFreshnessStale
                    ? 'stale_content'
                    : sourceBlocked
                      ? 'source_blocked'
                      : 'ok',
      fetchedAt: meta.fetchedAt,
      recordCount: recordCount ?? meta.recordCount ?? null,
      sourceVersion: meta.sourceVersion || null,
      ageMinutes: Math.round(ageMs / 60000),
      stale,
    };
    if (bilateralGaps) seeds[domain].bilateralCoverage = bilateralGaps;
    if (ciiInputs) seeds[domain].ciiInputs = ciiInputs;
    if (cfg.minRecordCount != null) seeds[domain].minRecordCount = cfg.minRecordCount;
    if (cfg.minRankableRecordCount != null) {
      seeds[domain].rankableRecordCount = rankableRecordCount;
      seeds[domain].minRankableRecordCount = cfg.minRankableRecordCount;
    }
    if (cfg.minPoolCounts) seeds[domain].minPoolCounts = cfg.minPoolCounts;
    if (cfg.requiredRedistributionPolicyVersion != null) {
      seeds[domain].redistributionPolicyVersion = redistributionPolicyVersion;
      seeds[domain].requiredRedistributionPolicyVersion = cfg.requiredRedistributionPolicyVersion;
    }
    if (activationUnknown) seeds[domain].activationUnknown = true;
    if (poolCounts) seeds[domain].poolCounts = poolCounts;
    if (contentFreshnessActivationWindow) {
      seeds[domain].contentFreshnessPendingUntil = new Date(
        contentFreshnessActivationWindow.untilMs,
      ).toISOString();
    }
    if (contentFreshness && !contentFreshnessPending) {
      seeds[domain].contentFreshness = projectContentFreshnessForWire(contentFreshness);
    }
    // Explicit coverage flag so consumers that only inspect `stale` still see
    // pool/aggregate shortfalls (pool shortfall keeps stale:false by design).
    if (coveragePartial) seeds[domain].coveragePartial = true;
    if (probe) seeds[domain].dataProbe = probe;
    // #5736: without this, `status: "error"` names no cause and an operator has
    // to read raw Redis to learn WHY — which is the log-diving the issue exists
    // to end. Bounded, producer-controlled vocabulary only (`http_401`,
    // `budget_exhausted`, `config_removed`, a clamped error-class name); the
    // free-text `lastErrorReason` carries a relay-controlled body snippet and
    // is deliberately NOT echoed. Emitted only when present, so every existing
    // seed entry keeps its exact shape.
    if (typeof meta.lastErrorCode === 'string' && meta.lastErrorCode) {
      seeds[domain].lastErrorCode = meta.lastErrorCode;
    }
    if (domain === 'intelligence:china-decision-signals') {
      if (chinaDecisionDiagnostics) Object.assign(seeds[domain], chinaDecisionDiagnostics);
      else seeds[domain].coverageFailureInvalidReason = 'GROUP_DIAGNOSTICS_INVALID';
    }
  }

  const overall = missingCount > 0 || criticalCount > 0
    ? 'degraded'
    : staleCount > 0
      ? 'warning'
      : 'healthy';

  const httpStatus = overall === 'healthy' ? 200 : overall === 'warning' ? 200 : 503;

  return jsonResponse({ overall, seeds, checkedAt: evaluationNow }, httpStatus, {
    ...cors,
    'Cache-Control': 'no-cache',
  });
}

export default async function handler(req) {
  return handleSeedHealth(req);
}

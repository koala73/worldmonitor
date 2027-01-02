#!/usr/bin/env node
/**
 * Inject generated request/response examples into the OpenAPI specs.
 *
 * protoc-gen-openapiv3 currently emits only shapes. Until the upstream plugin
 * grows proto message-level example support, this post-generation step derives
 * deterministic, schema-valid examples from the generated OpenAPI contract and
 * writes them into the generated artifacts. See umbrella issue #4599 and
 * workstream #4610.
 *
 * Artifacts:
 *   1. docs/api/<Service>.openapi.json - full examples, reserialized with the
 *      same sorted, Go-escaped JSON strategy used by openapi-inject-security.
 *   2. docs/api/<Service>.openapi.yaml - surgical example insertions so the
 *      Mintlify per-service docs carry request/response examples without
 *      reformatting the whole generated YAML file.
 *   3. docs/api/worldmonitor.openapi.yaml - same surgical insertion for the
 *      unified bundle copied to /openapi.yaml at build time.
 */

import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sortRec, serialize, eq, normalizeKey } from './lib/openapi-codegen.mjs';
import { EMERGENCY_CODES } from '../shared/aircraft-emergencies.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const apiDir = resolve(root, 'docs/api');
const bundlePath = resolve(apiDir, 'worldmonitor.openapi.yaml');
const CHECK = process.argv.includes('--check');

const JSON_MEDIA = 'application/json';
const HTTP_METHODS = new Set(['get', 'post', 'put', 'delete', 'patch', 'options', 'head']);
const MAX_OBJECT_DEPTH = 6;
const MAX_OPTIONAL_PROPERTIES = 5;

// Object keys whose boolean members are rollout gates, not status fields. Their example
// value must be `false` (the shipped default), never the generic `true`.
const FLAG_CONTAINER_KEYS = new Set(['featureflags', 'rolloutflags']);
const CHINA_CORRIDOR_PATH = '/api/supply-chain/v1/get-china-corridor-control-towers';
const CHINA_DECISION_SIGNALS_PATH = '/api/intelligence/v1/get-china-decision-signals';
const DISPLACEMENT_EXAMPLE_YEAR = 2025;
// Individual ship positions appear only in the World Monitor apps (#11665): the
// API reply withholds them, so its example must not show a ship's MMSI.
const VESSEL_SNAPSHOT_PATH = '/api/maritime/v1/get-vessel-snapshot';

// ── Curated per-parameter example overrides ───────────────────────────────
// The field-name heuristic in stringExample() picks structurally-valid but
// semantically WRONG string examples for a handful of parameters whose accepted
// values the handlers enforce against server-side allowlists (chokepoint
// registry, scenario templates) or external providers (FRED series, Mode-S
// addresses). Those examples make the published request samples un-runnable —
// the handlers reject them. This map pins each to a real accepted value and
// takes precedence over the heuristic.
//
// Values are sourced from the same constants the handlers use wherever a
// machine-readable one exists, so the examples can't silently drift; only the
// two with no importable allowlist (a FRED series id, a sample Mode-S address)
// are literals. This script runs under plain `node` in the `make generate`
// codegen context, so it can't import the TypeScript modules — it reads the
// committed source/JSON directly. Every lookup falls back to a documented
// literal so codegen never breaks on a refactor.
function readRepoText(rel) {
  try {
    return readFileSync(resolve(root, rel), 'utf8');
  } catch {
    return '';
  }
}

const GIVING_PUBLISHED_ESTIMATE_CLAIMS = JSON.parse(
  readRepoText('scripts/shared/giving-published-estimate-claims.json'),
);

// chokepointId / chokepointIds: get-bypass-options & siblings (SupplyChain) and
// register-webhook (ShippingV2) validate against the chokepoint registry
// (VALID_CHOKEPOINT_IDS = CHOKEPOINT_REGISTRY ids). `intelligenceChokepointIds`
// in the shared filter contract is a machine-readable subset that always
// carries the canonical 'suez' id — use it as the drift-anchored source.
const CHOKEPOINT_EXAMPLE_ID = (() => {
  try {
    const contract = JSON.parse(readRepoText('shared/openapi-filter-param-contracts.json'));
    const ids = Array.isArray(contract.intelligenceChokepointIds) ? contract.intelligenceChokepointIds : [];
    return ids.includes('suez') ? 'suez' : (ids[0] ?? 'suez');
  } catch {
    return 'suez';
  }
})();

// scenarioId: run-scenario only accepts a registered SCENARIO_TEMPLATES id.
// scenario-templates.ts is a .ts module (uncompilable under plain node), so
// extract its ids from source text. The `id: '...'` shape only appears on the
// template literals (the interface uses `id: string;`, no quotes).
const SCENARIO_EXAMPLE_ID = (() => {
  const src = readRepoText('server/worldmonitor/supply-chain/v1/scenario-templates.ts');
  const ids = [...src.matchAll(/\bid:\s*['"`]([a-z0-9-]+)['"`]/g)].map((m) => m[1]);
  return ids.includes('hormuz-tanker-blockade') ? 'hormuz-tanker-blockade' : (ids[0] ?? 'hormuz-tanker-blockade');
})();

const SCENARIO_RESULT_AFFECTED_CHOKEPOINT_IDS = (() => {
  const src = readRepoText('server/worldmonitor/supply-chain/v1/scenario-templates.ts');
  const idMatch = src.match(new RegExp(`\\bid:\\s*['"\`]${SCENARIO_EXAMPLE_ID}['"\`]`));
  const start = idMatch ? src.lastIndexOf('{', idMatch.index) : -1;
  const end = start >= 0 ? src.indexOf('\n  },', start) : -1;
  const block = start >= 0 && end > start ? src.slice(start, end) : '';
  const affected = block.match(/affectedChokepointIds:\s*\[([^\]]*)\]/)?.[1] ?? '';
  const ids = [...affected.matchAll(/['"`]([^'"`]+)['"`]/g)].map((m) => m[1]);
  return ids;
})();

const SCENARIO_RESULT_TEMPLATE_NAME =
  SCENARIO_RESULT_AFFECTED_CHOKEPOINT_IDS.length > 0
    ? SCENARIO_RESULT_AFFECTED_CHOKEPOINT_IDS.join('+')
    : 'tariff_shock';

// FRED series id: get-fred-series reads a seeded series by id; the OpenAPI
// description lists GDP/UNRATE/CPIAUCSL. No importable allowlist (series live in
// the seed cache) — pin a real, well-known series. BLS get-bls-series carries a
// schema enum, so its series_id resolves upstream and never reaches this map.
const FRED_SERIES_EXAMPLE_ID = 'GDP';

// icao24 / icao24s: a 24-bit Mode-S address as lowercase 6-hex;
// get-wingbits-live-flight enforces /^[0-9a-f]{6}$/ and the aircraft-detail
// handlers lowercase it. No allowlist — pin a realistic sample address.
const ICAO24_EXAMPLE = 'a835af';

// baseline `type`: record-baseline-snapshot's BaselineUpdate.type is a bare
// string (no schema enum), so stringExample()'s endsWith('type') heuristic emits
// the literal 'all' — which record-baseline-snapshot.ts rejects (VALID_BASELINE_TYPES
// has no 'all'), silently skipping the update. Pin the first real accepted type,
// drift-anchored to the same contract the handler reads and matching the sibling
// GetTemporalBaseline enum example.
const BASELINE_TYPE_EXAMPLE_ID = (() => {
  try {
    const contract = JSON.parse(readRepoText('shared/openapi-filter-param-contracts.json'));
    const ids = Array.isArray(contract.infrastructureTemporalBaselineTypes) ? contract.infrastructureTemporalBaselineTypes : [];
    return ids.includes('military_flights') ? 'military_flights' : (ids[0] ?? 'military_flights');
  } catch {
    return 'military_flights';
  }
})();

const CONSUMER_PRICE_BASKET_EXAMPLE_ID = (() => {
  const src = readRepoText('server/worldmonitor/consumer-prices/v1/get-consumer-price-basket-series.ts');
  const match = src.match(/\bDEFAULT_BASKET\s*=\s*['"`]([^'"`]+)['"`]/);
  return match?.[1] ?? 'essentials-ae';
})();

const CONSUMER_PRICE_RANGE_EXAMPLE_ID = (() => {
  const src = readRepoText('server/worldmonitor/consumer-prices/v1/get-consumer-price-basket-series.ts');
  const match = src.match(/VALID_RANGES\s*=\s*new Set\(\[([^\]]+)\]\)/);
  const ranges = match ? [...match[1].matchAll(/['"`]([^'"`]+)['"`]/g)].map((m) => m[1]) : [];
  return ranges.includes('7d') ? '7d' : (ranges[0] ?? '7d');
})();

const REGIONAL_INTELLIGENCE_EXAMPLE_ID = (() => {
  const src = readRepoText('scripts/shared/geography.js');
  const match = src.match(/\bREGION_IDS\s*=\s*\[([\s\S]*?)\]/);
  const ids = match ? [...match[1].matchAll(/['"`]([a-z0-9-]+)['"`]/g)].map((m) => m[1]) : [];
  return ids.includes('mena') ? 'mena' : (ids.find((id) => id !== 'global') ?? 'mena');
})();

const GDELT_TOPIC_EXAMPLE_ID = (() => {
  // Sourced from the ACTIVE producer (#5864): scripts/seed-gdelt-intel.mjs no
  // longer runs on any Railway service after the #5843 materializer cutover,
  // so reading its topic ids would silently drift from what is published.
  const src = readRepoText('scripts/_gdelt-bulk-materializer.mjs');
  const ids = [...src.matchAll(/\bid:\s*['"`]([a-z0-9-]+)['"`]/g)].map((m) => m[1]);
  return ids.includes('military') ? 'military' : (ids[0] ?? 'military');
})();

// key = normalizeKey(paramName); context carries { operationId, path, method }.
// Returns a curated example that overrides the field-name heuristic, or
// undefined to fall through. `series_id` / `series_ids` is shared by FRED (no
// enum, needs an override) and BLS (enum-resolved upstream) — disambiguate by
// operation.
// Real, documented fields a specific operation's example should not FEATURE.
//
// Distinct from honeypots (security decoys that must never be advertised):
// these are legitimate response fields whose only truthful value in the state
// the example depicts is the enum zero value — which
// tests/openapi-examples-contract.test.mjs rightly bans from examples, since a
// sample showing `_UNSPECIFIED` teaches nothing. Emitting any other member
// instead would contradict the rest of the payload, so the honest option is to
// leave the field out and let the schema below document it.
//
// Dropping it here also frees a MAX_OPTIONAL_PROPERTIES slot for a field that
// IS informative in that state.
function isCuratedOmission(key, context = {}) {
  const where = `${context.operationId ?? ''} ${context.path ?? ''}`.toLowerCase();
  // RegisterWebhook: the request example depicts the default
  // chokepoint.disruption subscription, and the handler rejects `countries` on
  // that event, so the field would make the sample un-runnable.
  if (key === 'countries' && where.includes('registerwebhook')) return true;
  // Same for `scope`: it belongs to occurrence events only, and the handler
  // rejects any scope on a chokepoint.disruption subscription.
  if (key === 'scope' && where.includes('registerwebhook')) return true;
  // ListNewsPool: the example cell is a French feed-row read, which has no
  // build time or replay age, so those fields stay out and `state` gets a slot.
  if ((where.includes('listnewspool') || where.includes('list-news-pool')) && context.name === 'cells'
    && (key === 'generatedAt' || key === 'staleAgeSeconds')) return true;
  // GetTradeFlows / GetTariffTrends: a 200 carrying rows always has
  // unavailableReason at the UNSPECIFIED zero value. The generic enum picker
  // skips the zero value and so paired rows with INVALID_REQUEST — a response
  // the handler cannot produce. See #6309 / #6316.
  if (key === 'unavailableReason'
    && (where.includes('gettradeflows') || where.includes('get-trade-flows')
      || where.includes('gettarifftrends') || where.includes('get-tariff-trends'))) {
    return true;
  }
  // GetCountryProducts: none of its objects has a `required` list, so the
  // optional-slot cap keeps the alphabetically first fields, and bookkeeping
  // that sorts early pushes out the fields each object exists for. Each list
  // below is dropped so those slots go to the trade evidence.
  if (!where.includes('getcountryproducts') && !where.includes('get-country-products')) return false;
  // The array's item object carries the array's own key as its `name`.
  // CountryProduct: the recovery/threshold fields pushed out topExporters and totalValue.
  if (context.name === 'products') return ['fetchedAt', 'omittedPartnerCount', 'omittedPartnerShare', 'partnerBasis'].includes(key);
  // ProductExporter: the volume and scale fields pushed out share and value.
  if (context.name === 'topExporters') return ['netWeightEstimated', 'quantity', 'quantityUnitCode', 'scale'].includes(key);
  // CountryProductEvidence: the recovery and world-export fields pushed out source.
  if (context.name === 'evidence') return ['recoveredHs4s', 'worldExportsFetchedAt'].includes(key);
  return false;
}

function overrideStringExample(key, context = {}) {
  const where = `${context.operationId ?? ''} ${context.path ?? ''}`.toLowerCase();
  if (key === 'jmespath') return 'keys(@)';
  // LookupSanctionEntity: authority is validated against US/EU/UK/UN/CA; the
  // generic "example" placeholder returns zero matches.
  if (key === 'authority' && (where.includes('lookupsanctionentity') || where.includes('lookup-sanction-entity'))) {
    return 'US';
  }
  // Shipping v2 webhooks: eventType is a registry key (shared/event-triggers.json)
  // and countries holds monitored ISO2 codes; the heuristic's "all" / "example"
  // are rejected by registerWebhook.
  if (where.includes('registerwebhook') || where.includes('listwebhooks') || where.includes('/api/v2/shipping/webhooks')) {
    if (key === 'eventtype') return 'chokepoint.disruption';
    if (key === 'countries') return 'US';
  }
  // IOM DTM keys countries by ISO3; the generic ISO2 'US' fails the pattern.
  if (key === 'countrycode' && (where.includes('getinternaldisplacement') || where.includes('get-internal-displacement'))) {
    return 'SDN';
  }
  // ListFeedDigest: category is a digest bucket name; the heuristic's arXiv
  // "cs.AI" has a dot, which the handler rejects with 400.
  if (key === 'category' && (where.includes('listfeeddigest') || where.includes('list-feed-digest'))) return 'politics';
  if (where.includes('getpricehistory') || where.includes('get-price-history')) {
    if (key === 'symbols') return 'GC=F,SI=F';
    if (key === 'range') return '3mo';
  }
  // UsInterestRateSeries.id is a closed wire-id set. The generic `example-id`
  // is not one of the published ids, so the documented 200 sample is un-runnable.
  if (key === 'id' && (where.includes('getusinterestrates') || where.includes('get-us-interest-rates'))) {
    return 'fed_funds_effective';
  }
  // GetMonthlySitcTrade covers Malaysia only and validates sections against
  // "0"-"9" | "overall"; the heuristic's "US" / "example" would not run.
  if (where.includes('getmonthlysitctrade') || where.includes('get-monthly-sitc-trade')) {
    if (key === 'country') return 'MY';
    if (key === 'sections') return '0';
  }
  // ListMediaPerspective validates codes, audiences and region slugs; the
  // heuristic's "example" values are rejected with HTTP 400.
  if (where.includes('listmediaperspective') || where.includes('list-media-perspective')) {
    if (key === 'subjectcountry') return 'SA';
    if (key === 'outletcountries') return 'US';
    if (key === 'audience') return 'domestic';
    if (key === 'outletregions') return 'northern-europe';
  }
  // ListNewsPool validates languages, editions and categories against the
  // catalog layout, so the heuristic's "example" values are rejected with 400.
  // French in full: Radio-Canada, placed under `us`.
  if (where.includes('listnewspool') || where.includes('list-news-pool')) {
    if (key === 'languages') return 'fr';
    if (key === 'editions') return 'full';
    if (key === 'category') return 'us';
  }
  if (where.includes('listnewspool') || where.includes('list-news-pool') || where.includes('newspoolcell')) {
    if (key === 'edition') return 'full';
    if (key === 'language') return 'fr';
    if (key === 'state') return 'complete';
  }
  // ListSourceItems: editions, category and sources must name catalog
  // placements, or the example request is answered `unplaced`.
  if (where.includes('listsourceitems') || where.includes('list-source-items') || where.includes('sourceitemsstate')) {
    if (key === 'editions' || key === 'edition') return 'full';
    if (key === 'category') return 'europe';
    if (key === 'sources' || key === 'source') return 'France 24';
    if (key === 'state') return 'found';
  }
  // SearchHeadlines / SearchHeadlineArchive validate the edition, and the
  // heuristic's "example" is rejected with HTTP 400. The response sample is
  // one real-looking match so publisher, title and state read as they are served.
  if (where.includes('searchheadline') || where.includes('search-headline')) {
    if (key === 'query') return 'hormuz tanker';
    if (key === 'variant') return 'full';
    if (key === 'state') return 'complete';
    if (key === 'source') return 'Reuters World';
    if (key === 'title') return 'Strait of Hormuz tanker seized by patrol boats';
  }
  if (where.includes('listvulnerabilityrankings') || where.includes('list-vulnerability-rankings')) {
    if (key === 'commodityid') return 'crude_oil';
    if (key === 'band') return 'high';
    if (key === 'state') return 'ok';
  }
  // RunScenario's async-job envelope (202 Accepted, see
  // openapi-inject-async-jobs.mjs): status is ALWAYS "pending" at enqueue
  // time, and statusUrl is the server-computed GetScenarioStatus poll URL —
  // the heuristic defaults ('example' / a generic https URL) contradict the
  // fields' own descriptions. The statusUrl value must mirror the Location
  // header example in openapi-inject-async-jobs.mjs (contract-tested).
  if (key === 'status' || key === 'statusurl') {
    if (where.includes('runscenario') || where.includes('run-scenario')) {
      return key === 'status'
        ? 'pending'
        : '/api/scenario/v1/get-scenario-status?jobId=scenario%3A1717200000000%3Aabcd1234';
    }
  }
  // GetTradeFlows' 200 example must depict a SERVED response. The field-name
  // heuristic otherwise picks "156" for partnerCountry (China — a partner the
  // WTO indicators behind this RPC cannot answer at all, so it could never
  // appear on a served row) and the first enum member other than the zero value
  // for unavailableReason, producing rows and INVALID_REQUEST together: a state
  // the handler cannot emit. See #6309.
  if (where.includes('gettradeflows') || where.includes('get-trade-flows')) {
    if (key === 'partnercountry') return '000';
    if (key === 'reportingcountry') return '840';
    if (key === 'unavailablereason') return 'TRADE_FLOW_UNAVAILABLE_REASON_UNSPECIFIED';
    if (key === 'productsector') return 'Total merchandise';
  }
  // GetTariffTrends' 200 example must depict a SERVED response. productSector
  // on a served row is the All-products aggregate label; partnerCountry on the
  // datapoint is "World" (TP_A_0010 has no partner dimension). Request
  // parameters stay inside their buf.validate patterns — constrainedString
  // maps empty string to the literal "example", so use non-empty valid values.
  // See #6316.
  if (where.includes('gettarifftrends') || where.includes('get-tariff-trends')) {
    if (key === 'reportingcountry') return '840';
    if (key === 'unavailablereason') return 'TARIFF_TREND_UNAVAILABLE_REASON_UNSPECIFIED';
    const isParam = context.exampleSurface === 'parameter' || context.exampleSurface === 'request';
    if (key === 'partnercountry') return isParam ? '156' : 'World';
    if (key === 'productsector') return isParam ? 'all' : 'All products';
  }
  // GetBilateralTariff request codes must stay inside their buf.validate
  // patterns; the generic heuristic published "US" and "example", which the
  // gateway rejects with 400. The response example is curated below.
  if (where.includes('getbilateraltariff') || where.includes('get-bilateral-tariff')) {
    if (key === 'reportingcountry') return '840';
    if (key === 'partnercountry') return '484';
    if (key === 'hscode') return '870323';
  }
  // GetUsImportDuty request codes must stay inside their buf.validate
  // patterns. The response example is curated below.
  if (where.includes('getusimportduty') || where.includes('get-us-import-duty')) {
    if (key === 'hscode') return '870380';
    if (key === 'partnercountry') return '156';
  }
  // GetFoodStocks' commodity is a closed slug set enforced by
  // normalizeFoodStocksCommodity; the heuristic's empty-string -> "example"
  // fallback published a value the handler rejects with 400, so anyone running
  // the documented example got a validation error. countryCode already resolves
  // to a real ISO-2 via the country heuristic.
  if (where.includes('getfoodstocks') || where.includes('get-food-stocks')) {
    if (key === 'commodity') return 'corn';
  }
  if (key === 'period' && where.includes('getsectorsummary')) return '1d';
  if (key === 'timespan' && where.includes('searchgdeltdocuments')) return '15min';
  if (key === 'measuretype' && where.includes('gettradebarriers')) return 'SPS';
  if (key === 'mode' && where.includes('getpopulationexposure')) return 'countries';
  if (key === 'theater' && where.includes('gettheaterposture')) return 'indo-pacific';
  if (key.includes('hs2')) return '27';
  if (key === 'provider') {
    if (where.includes('summarizearticle') || where.includes('summarize-article')) return 'openrouter';
  }
  if (key === 'topic') {
    if (where.includes('getgdelttopictimeline') || where.includes('get-gdelt-topic-timeline')) return GDELT_TOPIC_EXAMPLE_ID;
  }
  if (where.includes('getconsumerpricebasketseries') || where.includes('get-consumer-price-basket-series')) {
    if (key === 'marketcode') return 'ae';
    if (key === 'currencycode') return 'AED';
  }
  if (key === 'basketslug') return CONSUMER_PRICE_BASKET_EXAMPLE_ID;
  if (key === 'range') {
    if (where.includes('consumerprice') || where.includes('consumer-prices')) return CONSUMER_PRICE_RANGE_EXAMPLE_ID;
  }
  if (key === 'region' && (where.includes('getinteltimeline') || where.includes('get-intel-timeline'))) return 'southern-africa';
  if (key === 'regionid' && (where.includes('getno2activity') || where.includes('get-no2-activity'))) return 'yangtze-river-delta';
  if (key === 'regionid') return REGIONAL_INTELLIGENCE_EXAMPLE_ID;
  if (key === 'airlines') return 'BA';
  if (key === 'departurewindow') return '6-20';
  if (key.includes('chokepointid')) {
    if (where.includes('computeenergyshockscenario') || where.includes('compute-energy-shock')) return 'hormuz_strait';
    return CHOKEPOINT_EXAMPLE_ID;
  }
  if (key.includes('scenarioid')) return SCENARIO_EXAMPLE_ID;
  if (key.includes('icao24')) return ICAO24_EXAMPLE;
  // BatchOperation.path: the heuristic emits the literal 'example', which the
  // execute-batch handler rejects (paths must match a documented GET RPC).
  // Pin a parameterless GET so the published sample is runnable verbatim.
  if (key === 'path') {
    if (where.includes('executebatch') || where.includes('batch/v1/execute')) {
      return '/api/market/v1/get-fear-greed-index';
    }
  }
  if (key === 'type') {
    if (where.includes('baseline')) return BASELINE_TYPE_EXAMPLE_ID;
  }
  if (key === 'seriesid' || key === 'seriesids') {
    if (where.includes('fred')) return FRED_SERIES_EXAMPLE_ID;
  }
  // ListCommodityQuotes only accepts supported commodity symbols (see #6307);
  // the generic `symbol`/`symbols` heuristic emits `AAPL` which the handler
  // now rejects with HTTP 400. Pin a supported commodity futures symbol for
  // both the query param (`symbols`) and response quote fields (`symbol`).
  if ((key === 'symbols' || key === 'symbol')
      && (where.includes('listcommodityquotes') || where.includes('list-commodity-quotes'))) {
    return 'BZ=F';
  }
  // IncidentsService enforces closed allowlists for time_field, severity,
  // confidence, lifecycle statuses, categories, and change types; the generic
  // heuristics emit values ("2026-01-15T12:00:00Z", "watch", "example", "all")
  // that handlers reject with HTTP 400.
  if (where.includes('/api/incidents/v1/') || where.includes('listincidents')
      || where.includes('listincidentchanges') || where.includes('getincidentcoverage')) {
    if (key === 'timefield') return 'occurred_at';
    if (key === 'minseverity' || key === 'severity') return 'medium';
    if (key === 'minconfidence' || key === 'confidence') return 'corroborated';
    if (key === 'statuses' || key === 'lifecycle') return 'new';
    if (key === 'categories' || key === 'incidentclass') return 'transport_disruption';
    if (key === 'changetypes' || key === 'changetype') return 'upsert';
  }
  return undefined;
}

function normalizeDescriptionValue(value) {
  return String(value)
    .trim()
    .replace(/^["'`]+|["'`]+$/g, '')
    .replace(/\s*\([^)]*\)/g, '')
    .replace(/\s*\[[^\]]*\]/g, '')
    .replace(/[),.;:]+$/g, '')
    .trim();
}

function candidateLooksLikeClosedValue(value) {
  return /^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(value);
}

function firstClosedValue(candidates) {
  for (const raw of candidates) {
    const value = normalizeDescriptionValue(raw);
    if (/\bdefault\b/i.test(String(raw)) && value.toLowerCase() !== 'default' && candidateLooksLikeClosedValue(value)) return value;
  }
  for (const raw of candidates) {
    const value = normalizeDescriptionValue(raw);
    if (!value || value.toLowerCase() === 'default') continue;
    if (candidateLooksLikeClosedValue(value)) return value;
  }
  return undefined;
}

function extractDelimitedValues(text) {
  return [...text.matchAll(/"([^"]*)"/g)].map((m) => m[1]);
}

function splitValueList(text) {
  return text
    .replace(/\bor\b/g, ',')
    .replace(/\band\b/g, ',')
    .split(',')
    .map((part) => normalizeDescriptionValue(part))
    .filter(Boolean);
}

function closedValueFromSegment(segment) {
  const quoted = extractDelimitedValues(segment);
  return firstClosedValue(quoted.length > 0 ? quoted : splitValueList(segment));
}

function descriptionClosedValueExample(description) {
  const text = String(description ?? '').replace(/\s+/g, ' ').trim();
  if (!text) return undefined;

  const closedListMatch = text.match(
    /\b(?:one of|supported values?|valid values?|allowed values?|accepted values?)\b(?:\s*(?:are|is|:))?\s*([^.;]+)/i,
  );
  if (closedListMatch) {
    return closedValueFromSegment(closedListMatch[1] ?? '');
  }

  const labeledSetMatch = text.match(
    /\b(?:cabin class|stop filter|sort order|sort mode|summarization mode|fuel mode|policy category|status)\s*:\s*([^.;]+)/i,
  );
  if (labeledSetMatch) {
    return closedValueFromSegment(labeledSetMatch[1] ?? '');
  }

  const topicMatch = text.match(/\bTopic ID\s*\(([^)]+)\)/i);
  if (topicMatch) return firstClosedValue(splitValueList(topicMatch[1] ?? ''));

  return undefined;
}

function shouldUseDescriptionClosedValue(context = {}) {
  return context.exampleSurface === 'parameter' || context.exampleSurface === 'request';
}

function getScenarioStatusExample() {
  return {
    result: {
      affectedChokepointIds: SCENARIO_RESULT_AFFECTED_CHOKEPOINT_IDS,
      template: {
        name: SCENARIO_RESULT_TEMPLATE_NAME,
        disruptionPct: 100,
        durationDays: 14,
        costShockMultiplier: 2.1,
      },
      topImpactCountries: [
        {
          iso2: 'US',
          totalImpact: 42.5,
          impactPct: 100,
        },
      ],
    },
    status: 'done',
  };
}

function getGivingSummaryExample() {
  const generatedAt = '2026-07-24T12:00:00.000Z';
  const annualizedPlatformValueUsd = (claim) => {
    if (
      !claim.platform
      || !claim.includedInHighlightedAggregate
      || claim.status !== 'verified'
      || claim.reportedUnit !== 'USD'
      || !Number.isFinite(claim.reportedValue)
      || claim.reportedValue <= 0
    ) {
      return 0;
    }
    if (claim.denominator === 'year') return claim.reportedValue;
    if (claim.denominator === 'week') return claim.reportedValue * 52;
    return 0;
  };
  const platforms = [
    ['GoFundMe', 'annual'],
    ['GlobalGiving', 'annual'],
    ['JustGiving', 'cumulative'],
  ].map(([platform, dataFreshness]) => {
    const platformClaims = GIVING_PUBLISHED_ESTIMATE_CLAIMS
      .filter((claim) => claim.platform === platform);
    const annualizedUsd = platformClaims
      .reduce((total, claim) => total + annualizedPlatformValueUsd(claim), 0);
    const lastUpdated = platformClaims.find((claim) =>
      claim.status === 'verified' && claim.sourcePublishedAt?.trim())?.sourcePublishedAt ?? '';
    return {
      platform,
      dailyVolumeUsd: annualizedUsd / 365,
      dataFreshness,
      lastUpdated,
    };
  });
  const verifiedContextValue = (metric) => {
    const claim = GIVING_PUBLISHED_ESTIMATE_CLAIMS.find((entry) =>
      entry.contextMetric === metric && entry.status === 'verified');
    return claim?.reportedValue ?? 0;
  };
  const publicProvenance = GIVING_PUBLISHED_ESTIMATE_CLAIMS.map((claim) =>
    Object.fromEntries(
      Object.entries(claim).filter(([key]) => key !== 'platform' && key !== 'contextMetric'),
    ));
  const oecdOdaAnnualUsdBn = verifiedContextValue('oecd_oda_usd_bn');
  const dataMode = GIVING_PUBLISHED_ESTIMATE_CLAIMS.some((claim) =>
    claim.status === 'unverified' || claim.status === 'partially_verified')
    ? 'partial_estimate'
    : 'published_estimate';
  const categories = [
    'Medical & Health',
    'Disaster Relief',
    'Education',
    'Community',
    'Memorials',
    'Animals & Pets',
    'Environment',
    'Hunger & Food',
    'Other',
  ].map((category) => ({
    category,
    share: 0,
    change24h: 0,
    activeCampaigns: 0,
    trending: false,
  }));

  return {
    summary: {
      generatedAt,
      activityIndex: 0,
      trend: 'stable',
      estimatedDailyFlowUsd: platforms.reduce(
        (total, platform) => total + platform.dailyVolumeUsd,
        0,
      ),
      platforms,
      categories,
      crypto: {
        dailyInflowUsd: 0,
        trackedWallets: 0,
        transactions24h: 0,
        topReceivers: [],
        pctOfTotal: 0,
      },
      institutional: {
        oecdOdaAnnualUsdBn,
        oecdDataYear: oecdOdaAnnualUsdBn > 0 ? 2023 : 0,
        cafWorldGivingIndex: 0,
        cafDataYear: 0,
        candidGrantsTracked: verifiedContextValue('candid_grants'),
        dataLag: 'Annual published context',
      },
      dataMode,
      trendAvailable: false,
      provenance: publicProvenance,
      activityIndexAvailable: false,
    },
    fetchedAt: Date.parse(generatedAt),
    dataAvailable: true,
  };
}

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function refName(ref) {
  if (!ref || !ref.startsWith('#/components/schemas/')) return null;
  return decodeURIComponent(ref.slice('#/components/schemas/'.length));
}

function resolveRef(schema, spec) {
  const name = refName(schema?.$ref);
  if (!name) return schema;
  const resolved = spec.components?.schemas?.[name];
  if (!resolved) throw new Error(`missing schema ref ${schema.$ref}`);
  return resolved;
}

// Honeypot fields are hidden anti-bot inputs: the handlers silently discard any
// non-empty value (server/worldmonitor/leads/v1/{register-interest,submit-contact}.ts),
// so a populated example is a fake-success trap — a developer copying the sample
// gets a 200 but nothing is registered/emailed, and the value contradicts the
// field's own "real submissions leave it empty" description. They're detected by
// the schema-description marker (general — auto-covers any future honeypot) and
// DROPPED from the generated example object entirely. An empty-string override is
// insufficient: constrainedString('') coerces '' back to the 'example' placeholder.
function isHoneypotField(propSchema, spec) {
  if (!propSchema || typeof propSchema !== 'object') return false;
  const resolved = propSchema.$ref ? resolveRef(propSchema, spec) : propSchema;
  const description = String(resolved?.description ?? propSchema.description ?? '').toLowerCase();
  return description.includes('honeypot');
}

function schemaType(schema) {
  if (!schema || typeof schema !== 'object') return undefined;
  const t = Array.isArray(schema.type) ? schema.type.find((v) => v !== 'null') : schema.type;
  if (t) return t;
  if (schema.properties || schema.additionalProperties) return 'object';
  if (schema.items) return 'array';
  return undefined;
}


function constrainedString(value, schema) {
  const min = Number.isFinite(schema?.minLength) ? schema.minLength : 0;
  const max = Number.isFinite(schema?.maxLength) ? schema.maxLength : Infinity;
  let out = String(value);
  if (out.length < min) out = out + 'x'.repeat(min - out.length);
  if (out.length > max) out = out.slice(0, max);
  return out || 'example';
}

function patternString(pattern, key) {
  if (!pattern) return null;
  if (pattern.startsWith('^cmc1\\.')) {
    return `cmc1.${'a'.repeat(32)}.${'b'.repeat(43)}`;
  }
  if (pattern.includes('(?:www\\.)?') && pattern.includes('[A-Za-z0-9-]')) {
    return 'example.com';
  }
  const simpleAlternation = pattern.match(/^\^\(([^)]+)\)\$/);
  if (simpleAlternation) return simpleAlternation[1].split('|')[0];
  const companyMonitoringLogicalId = pattern.match(
    /^\^(cm_(?:company|claim|event|evidence|impact)_)\[0-9A-HJKMNP-TV-Z\]\{26\}\$$/,
  );
  if (companyMonitoringLogicalId) {
    return `${companyMonitoringLogicalId[1]}01ARZ3NDEKTSV4RRFFQ69G5FAV`;
  }
  if (/scenario:\[0-9\]\{13\}:\[a-z0-9\]\{8\}/.test(pattern) || pattern.includes('scenario:')) {
    return 'scenario:1717200000000:abcd1234';
  }
  if (pattern.includes('summary:v\\d+:')) return 'summary:v1:example-cache';
  if (/^\^?\[A-Z\]\{3\}\$?$/.test(pattern)) return 'USA';
  if (/^\^?\[A-Z\]\{2\}\$?$/.test(pattern)) return 'US';
  if (pattern.includes('[0-9]{13}')) return '1717200000000';
  if (pattern.includes('[a-z0-9]')) return 'example1';
  if (key.includes('email')) return 'analyst@example.com';
  return null;
}

function stringExample(name, schema = {}, context = {}) {
  const key = normalizeKey(name || context.name || context.operationId);
  const parent = normalizeKey(context.parent || '');
  const description = String(schema.description ?? context.description ?? '').toLowerCase();
  const where = `${context.operationId ?? ''} ${context.path ?? ''}`.toLowerCase();
  // The ODP Patent File Wrapper source cannot populate this compatibility
  // field. Keep the generated response example truthful instead of emitting
  // the generic non-empty string placeholder.
  if (key === 'abstract' && (where.includes('listdefensepatents') || where.includes('list-defense-patents'))) return '';
  // Intel-history scope: `domain` collides with web-domain params on other
  // ops, so anchor on the exact accepted-values pattern instead of the name.
  // If the contract's pattern ever changes this falls through to the generic
  // heuristic and the schema-validity check reds — the correct failure mode.
  if (schema.pattern === '^(conflict|military|energy|unrest|cyber|maritime|natural|aviation)?$') return 'conflict';
  if (schema.pattern === '^(?:|USMCA|EU27|BRICS|GCC|ASEAN|NATO)$') return 'NATO';
  if (key === 'unavailablereason') return '';
  if (key === 'countrycode' && parent === 'inputs') return '';
  if (key === 'quality') return 'observed';
  if (schema.pattern === '^(?:food|energy|demographics|technology|defense)$') return 'food';
  if (schema.pattern === '^(?:|severe-deficit|material-deficit|mixed-capability|strong-capability|high-capability)$') return 'mixed-capability';
  if (schema.pattern === '^(?:country-weighted-components|aggregate-physical-inputs|population-weighted-continuous-score)$') return 'country-weighted-components';
  if (schema.pattern?.includes('source-unavailable|country-unavailable|invalid-value')) return 'source-unavailable';
  if (schema.pattern === '^(?:|observed|retained|derived)$') return 'observed';
  if (schema.pattern === '^[A-Z]{2}$') return 'US';
  if (schema.pattern === '^(?:|[A-Z]{2})$') return 'US';
  if (key === 'reason' && where.includes('getphysicaldivergenceindex')) return '';
  // get-similar-events `situation` enforces min_len 10; the generic
  // placeholder is shorter and produces an un-runnable request sample.
  if (key === 'situation') return constrainedString('chokepoint closure with an energy price spike', schema);
  const override = overrideStringExample(key, context);
  if (override !== undefined) return constrainedString(override, schema);
  if (shouldUseDescriptionClosedValue(context)) {
    const closed = descriptionClosedValueExample(schema.description ?? context.description);
    if (closed !== undefined) return constrainedString(closed, schema);
  }
  if (schema.format === 'int64' || schema.format === 'uint64') return constrainedString('1717200000000', schema);
  if (key === 'lastupdated' || description.includes('iso-8601 datetime')) return constrainedString('2026-01-15T12:00:00.000Z', schema);
  if (schema.format === 'date-time') return constrainedString('2026-01-15T12:00:00Z', schema);
  if (schema.format === 'date') return constrainedString('2026-01-15', schema);
  const pattern = patternString(schema.pattern, key);
  if (pattern) return constrainedString(pattern, schema);
  if (key.includes('email')) return constrainedString('analyst@example.com', schema);
  if (key.includes('callbackurl')) return constrainedString('https://example.com/worldmonitor-webhook', schema);
  if (key.includes('url') || key.includes('link')) return constrainedString('https://example.com/worldmonitor', schema);
  if (key.includes('jobid')) return constrainedString('scenario:1717200000000:abcd1234', schema);
  if (key.includes('pipelineid')) return constrainedString('transmed-pipeline', schema);
  if (key.includes('facilityid')) return constrainedString('rough-storage', schema);
  if (key.includes('assetid')) return constrainedString('asset-example-1', schema);
  if (key.includes('vessel') || key.includes('mmsi')) return constrainedString('123456789', schema);
  if (key.includes('ticker') || key.includes('symbol')) return constrainedString('AAPL', schema);
  if (key.includes('fullname')) return constrainedString('koala73/worldmonitor', schema);
  if (key.includes('provider')) return constrainedString('worldmonitor', schema);
  if (description.includes('iata')) return constrainedString(key.includes('destination') || key.includes('arrival') ? 'LHR' : 'JFK', schema);
  if (description.includes('iso 4217') || key.includes('currency')) return constrainedString('USD', schema);
  if (description.includes('iso 639') || key === 'lang' || key.includes('locale')) return constrainedString('en', schema);
  // A partner country must differ from the primary country example (US), or
  // the sample request describes a self-pair that returns no pair.
  if (key === 'counterpart' && description.includes('iso 3166')) return constrainedString('DE', schema);
  if (description.includes('iso 3166') || key.includes('marketcode')) return constrainedString('US', schema);
  if (description.includes('wto member code')) return constrainedString(key.includes('partner') ? '156' : '840', schema);
  if (description.includes('world bank indicator code')) return constrainedString('NY.GDP.MKTP.CD', schema);
  if (description.includes('cpc category')) return constrainedString('H04B', schema);
  if (description.includes('un comtrade reporter code')) return constrainedString('842', schema);
  if (description.includes('hs commodity code') || key.includes('cmdcode')) return constrainedString('2709', schema);
  if (key.includes('fromiso')) return constrainedString('CN', schema);
  if (key.includes('toiso')) return constrainedString('US', schema);
  if (key.includes('iso3')) return constrainedString('USA', schema);
  if (key.includes('iso2') || key.includes('country') || key.includes('countrycode')) return constrainedString('US', schema);
  if (key === 'members' || key === 'includedmembers') return constrainedString('US', schema);
  if (key.includes('bbox')) return constrainedString('-74.10,40.60,-73.70,40.90', schema);
  // Word-shaped, as in the numeric picker: `latestPeriod` is not a latitude.
  if (key === 'lat' || key.endsWith('lat') || key.includes('latitude')) return constrainedString('40.7128', schema);
  if (key.includes('lng') || key.includes('lon')) return constrainedString('-74.0060', schema);
  if (key.includes('date') || key.endsWith('day')) return constrainedString('2026-01-15', schema);
  if (key.includes('time') || key.endsWith('at')) return constrainedString('2026-01-15T12:00:00Z', schema);
  if (key.includes('cursor')) return constrainedString('next-page-token', schema);
  if (key.includes('query') || key.includes('search')) return constrainedString('supply chain risk', schema);
  if (key.includes('language')) return constrainedString('typescript', schema);
  if (key.includes('category')) return constrainedString('cs.AI', schema);
  if (key.includes('feedtype')) return constrainedString('top', schema);
  // GetCapitalFlows: periods, episode bounds and source quarters are YYYY-Qn.
  if ((where.includes('getcapitalflows') || where.includes('get-capital-flows'))
    && (key.includes('period') || key.includes('quarter') || key === 'start' || key === 'end')) {
    return constrainedString('2026-Q1', schema);
  }
  if (key.includes('period')) return constrainedString('daily', schema);
  if (key.includes('cargotype')) return constrainedString('container', schema);
  if (key.includes('commoditytype')) return constrainedString('oil', schema);
  if (key.includes('facilitytype')) return constrainedString('ugs', schema);
  if (key.includes('assettype')) return constrainedString('pipeline', schema);
  if (key.includes('product')) return constrainedString('diesel', schema);
  if (key.includes('severity')) return constrainedString('watch', schema);
  if (key === 'type' || key.endsWith('type')) {
    if (description.includes('conference')) return constrainedString('conference', schema);
    if (description.includes('pipeline')) return constrainedString('pipeline', schema);
    return constrainedString('all', schema);
  }
  if (key.includes('name')) return constrainedString('WorldMonitor Analyst', schema);
  if (key.includes('message') || key.includes('summary') || key.includes('description')) {
    return constrainedString('Example WorldMonitor observation.', schema);
  }
  if (key === 'id' || key.endsWith('id') || key.includes('identifier')) return constrainedString('example-id', schema);
  return constrainedString('example', schema);
}

function numberExample(name, schema = {}, integer = false) {
  const key = normalizeKey(name);
  let value = integer ? 1 : 1.5;
  // A zero-based position must example as 0. The generic `1` published an import-batch
  // example whose single row had ordinal 1, which the batch contract rejects outright
  // ("batch ordinals must be contiguous from 0") — a copy-pasteable 400.
  // Deliberately `ordinal` only, NOT `index`: in this repo `index` is a price index
  // (base = 100) on ConsumerPricesService, where 0 is a nonsense example value.
  if (key === 'ordinal') value = 0;
  else if (key === 'score' && schema.minimum === 0 && schema.maximum === 5) value = 3;
  else if (key.includes('page') || key.includes('limit')) value = 25;
  else if (key.includes('days')) value = 7;
  else if (key.includes('closuredays')) value = 30;
  else if (key === 'lat' || key.endsWith('lat') || key.includes('latitude')) value = 40.7128;
  else if (key === 'lng' || key === 'lon' || key.endsWith('lng') || key.endsWith('lon') || key.includes('longitude')) value = -74.006;
  else if (key.includes('time') || key.endsWith('at')) value = 1717200000000;
  // Epoch-ms calendar fields (UsInterestRateObservation.date, UsCpiMonth.month,
  // UsTreasuryParYieldCurve.date, UCDP dateStart/dateEnd). Match date as a
  // token, not a substring — `includes('date')` would hit consolidatedCount
  // and lastUpdated because those keys contain the letters "date".
  else if (integer && (key === 'date' || key === 'month' || key.startsWith('date') || key.endsWith('date'))) {
    value = 1717200000000;
  }
  else if (key.includes('percent') || key.includes('ratio') || key.includes('score')) value = 42.5;
  else if (key.includes('confidence')) value = 0.82;
  else if (key.includes('probability')) value = 0.62;
  else if (key.includes('price') || key.includes('cost') || key.includes('rate')) value = 75.25;
  else if (key.includes('count') || key.includes('total')) value = 1;

  if (Number.isFinite(schema.minimum) && value < schema.minimum) value = schema.minimum;
  if (Number.isFinite(schema.maximum) && value > schema.maximum) value = schema.maximum;
  // A closed numeric set: use its first non-zero member (zero is usually the
  // "default" sentinel), never a value outside the set.
  if (Array.isArray(schema.enum) && schema.enum.length > 0 && !schema.enum.includes(value)) {
    return schema.enum.find((member) => member !== 0) ?? schema.enum[0];
  }
  if (integer) value = Math.trunc(value);
  if (integer && Number.isFinite(schema.minimum) && value < schema.minimum) value = Math.ceil(schema.minimum);
  if (integer && Number.isFinite(schema.maximum) && value > schema.maximum) value = Math.floor(schema.maximum);
  return value;
}

function mergeObjects(a, b) {
  return a && b && typeof a === 'object' && typeof b === 'object' && !Array.isArray(a) && !Array.isArray(b)
    ? { ...a, ...b }
    : b;
}

function getCompanyEnrichmentExample() {
  return {
    company: {
      name: 'Apple Inc.',
      domain: 'apple.com',
      description: 'Electronic Computers',
      location: 'Cupertino, CA',
      website: 'https://www.apple.com',
      founded: 0,
      cik: '0000320193',
      ticker: 'AAPL',
    },
    // Deprecated compatibility collections are intentionally empty. `github`
    // is omitted because the handler serializes its undefined value away.
    techStack: [],
    secFilings: {
      totalFilings: 120,
      recentFilings: [{
        form: '8-K',
        fileDate: '2026-07-24',
        description: 'Results of Operations and Financial Condition',
        url: 'https://www.sec.gov/Archives/edgar/data/320193/000032019326000070/0000320193-26-000070-index.htm',
        items: ['2.02'],
      }],
    },
    hackerNewsMentions: [],
    enrichedAtMs: 1784908800000,
    sources: ['sec_edgar', 'finnhub', 'news'],
    market: {
      exchange: 'NASDAQ NMS - GLOBAL MARKET',
      industry: 'Technology',
      marketCapMusd: 3200000,
      ipoDate: '1980-12-12',
      logoUrl: 'https://static2.finnhub.io/file/publicdatany/finnhubimage/stock_logo/AAPL.png',
      country: 'US',
      currency: 'USD',
    },
    earningsSurprises: [{
      period: '2026-06-30',
      actualEps: 1.57,
      estimateEps: 1.43,
      surprise: 0.14,
      surprisePercent: 9.79,
      year: 2026,
      quarter: 3,
    }],
    newsMentions: [{
      title: 'Apple reports quarterly results',
      url: 'https://example.com/apple-results',
      source: 'example.com',
      publishedAtMs: 1784905200000,
    }],
    unavailable: false,
  };
}

// ListReservoirLevels: ReservoirLevel has 26 properties and none are `required`, so the
// generic builder kept the alphabetically first five and dropped id/lat/lon, which the
// handler requires (the record would be filtered out), and the product heuristic named the
// ATL13 source "diesel". Real Lake Mead values from scripts/data/reservoir-levels-baseline.json,
// trimmed to the decision fields to stay inside the public OpenAPI scanner budget.
function getListReservoirLevelsExample() {
  return {
    reservoirs: [{
      id: 'mead',
      name: 'Lake Mead',
      lat: 36.13,
      lon: -114.45,
      latest: { date: '2026-09-06', levelM: 316.757, ageDays: 24 },
      change90dM: -2.893,
      status: 'record_low',
    }],
    fetchedAt: 1790812800000,
    dataAvailable: true,
    source: { name: 'NASA ICESat-2 ATL13', product: 'ATL13 v007' },
  };
}

// ShippingIndex has 12 properties and none are `required`, so the generic
// builder's MAX_OPTIONAL_PROPERTIES cap keeps only the 5 alphabetically-first —
// dropping the four decision-grade period-change fields (#6078) along with
// previousValue/unit/spikeAlert. Curate it so the published example shows what
// the endpoint actually returns, including the fail-closed shape where the
// exchange published no comparable prior.
function getPriceHistoryExample() {
  const days = [1785542400000, 1785628800000, 1785715200000];
  return {
    range: '3mo',
    series: [
      { symbol: 'GC=F', name: 'Gold', currency: 'USD', timestamps: days, closes: [4176.4, 4183.1, 4192.0] },
      { symbol: 'SI=F', name: 'Silver', currency: 'USD', timestamps: days, closes: [60.84, 61.02, 61.25] },
    ],
    unavailable: [],
  };
}

function getGoldIntelligenceExample() {
  return {
    goldPrice: 3200,
    goldChangePct: 0,
    goldSparkline: [],
    silverPrice: 0,
    platinumPrice: 0,
    palladiumPrice: 0,
    crossCurrencyPrices: [],
    drivers: [],
    updatedAt: '2026-09-30T00:00:00Z',
    unavailable: false,
    cbReserves: {
      asOfMonth: '2026-09',
      indicator: 'IRFCLDT1_IRFCL56_USD',
      valueIsOunces: false,
      totalTonnes: 0,
      topHolders: [{ iso3: 'USA', name: 'United States', tonnes: 0, pctOfReserves: 50 }],
      topBuyers12m: [],
      topSellers12m: [],
    },
  };
}

// GMX open interest by side: side totals are decimal integer strings and the
// long share is their long/(long+short) fraction in 0-1. The generic string
// heuristic emits numbers like "-74.0060" and a share above one, values the
// handler cannot produce.
function getGmxOpenInterestExample() {
  return {
    ts: 1798824362223,
    fetchedAt: new Date(1798824362223).toISOString(),
    network: 'arbitrum',
    unavailable: false,
    markets: [
      {
        symbol: 'BTC',
        display: 'BTC',
        address: '0x47c031236e19d024b42f8ae6780e44a573170703',
        longInterest: '6259841754507497084211082570680378050',
        shortInterest: '6022868877696855888109554573081412505',
        longShare: 0.509646,
        updatedAt: 1798824359792,
        stale: false,
        unavailable: false,
      },
      {
        symbol: 'ETH',
        display: 'ETH',
        address: '0x70d95587d40a2caf56bd97485ab3eec10bee6336',
        longInterest: '2869141545638634788100552781257789783',
        shortInterest: '4155830677023954612320232609276858461',
        longShare: 0.40842,
        updatedAt: 1798824359792,
        stale: false,
        unavailable: false,
      },
    ],
  };
}

// One real DTM operation, trimmed to one region and one route.
function getInternalDisplacementExample() {
  const kassala = { latitude: 15.66, longitude: 35.87 };
  return {
    operations: [{
      countryCode: 'SDN',
      countryName: 'Sudan',
      operation: 'Armed Clashes in Sudan (Overview)',
      reportingDate: '2026-07-31',
      roundNumber: 38,
      totalIdps: 8622801,
      reasons: [{ reason: 'Conflict', idps: 8622801 }],
      regions: [{ pcode: 'SD11', name: 'Kassala', idps: 13596, location: kassala }],
      flows: [{
        originPcode: 'SD15',
        originName: 'Aj Jazirah',
        destinationPcode: 'SD11',
        destinationName: 'Kassala',
        idps: 13596,
        originLocation: { latitude: 14.4, longitude: 33.5 },
        destinationLocation: kassala,
      }],
    }],
    // After the 2026-07-31 round: a snapshot cannot predate its newest round.
    fetchedAt: 1785542400000,
    dataAvailable: true,
  };
}

// One US register row, valid for both the news list and registerLevels: the
// generic filler put level "example" and no issuer in either.
function getListSecurityAdvisoriesExample() {
  const row = {
    title: 'Mexico - Level 2',
    link: 'https://travel.state.gov/',
    pubDate: '2026-01-15',
    source: 'US State Dept',
    sourceCountry: 'US',
    level: 'caution',
    country: 'MX',
  };
  return { advisories: [row], byCountry: { MX: 'caution' }, registerLevels: [row], fetchedAt: 1768478400000 };
}

function getShippingRatesExample() {
  return {
    indices: [
      {
        indexId: 'CCFI',
        name: 'CCFI - China Container Freight',
        currentValue: 1072.16,
        previousValue: 1054.38,
        changePct: 1.69,
        unit: 'index',
        history: [{ date: '2026-01-15', value: 1072.16 }],
        spikeAlert: false,
        periodChangePct: 1.69,
        periodChangeBasis: 'publisher_reported',
        priorPeriodValue: 1054.38,
        priorPeriodDate: '2026-01-08',
      },
      {
        // Fail-closed shape: the exchange published a level with no comparable
        // prior, so the decision-grade fields are ABSENT (not 0, not null) while
        // the legacy display fields still carry their fabricated fallback.
        indexId: 'BDI',
        name: 'BDI - Baltic Dry Index',
        currentValue: 1972,
        previousValue: 1972,
        changePct: 0,
        unit: 'index',
        history: [{ date: '2026-01-15', value: 1972 }],
        spikeAlert: false,
      },
    ],
    fetchedAt: '2026-01-15T12:00:00Z',
    upstreamUnavailable: false,
  };
}

// GetYoutubeLiveStreamInfo names a video through oEmbed; channel live detection is
// retired, so a success never reports a live stream or a manifest URL. The generic
// builder would publish isLive: true, a sample hlsUrl and error: "example" (and
// constrainedString turns an empty string back into "example"), so curate it.
function getYoutubeLiveStreamInfoExample() {
  return {
    videoId: 'LuKwFajn37U',
    isLive: false,
    channelExists: true,
    channelName: 'DW News',
    hlsUrl: '',
    title: 'DW News livestream',
    error: '',
  };
}

// SearchClaimHeadlines returns one of three states; the generic builder would
// publish state "example". The headline is synthetic.
function getSearchClaimHeadlinesExample() {
  return {
    headlines: [{
      source: 'Example Feed',
      title: 'Synthetic example headline sharing the claim\'s words',
      link: 'https://example.com/news/synthetic-example',
      publishedAt: 1768478400000,
    }],
    searchedHeadlines: 4140,
    searchedFeeds: 216,
    feedTotal: 241,
    feedCached: 241,
    state: 'complete',
    readAt: '2026-01-15T12:00:00.000Z',
  };
}

function getVerifyClaimPhysicalExample() {
  return {
    physicalState: 'sensor-corroborated',
    observations: [
      {
        modality: 'orbital',
        state: 'blind',
        summary: '1 imaging satellite pass(es) occurred in window, with no published STAC acquisition yet.',
        sourceKey: 'orbital:point-passes:v1',
        evidenceIds: [],
        reasonCode: 'orbital_no_published_acquisition',
      },
      {
        modality: 'thermal',
        state: 'corroborated',
        summary: 'Thermal anomaly matched (1 FIRMS detection, 0 escalation clusters within 50 km).',
        observedAtMs: 1774999940000,
        distanceKm: 1.2,
        sourceKey: 'wildfire:fires:v1',
        evidenceIds: ['firms:synthetic-1'],
        reasonCode: 'thermal_anomaly_matched',
      },
    ],
    mediaOrigins: [],
    verdictTrace: {
      claim: 'Synthetic refinery fire claim',
      claimCategory: 'fire_industrial',
      resolvedSpacetime: {
        lat: 40.7128,
        lon: -74.006,
        radiusKm: 35,
        windowStartMs: 1774913600000,
        windowEndMs: 1775021600000,
        source: 'explicit',
        locationConfidence: 1.0,
        placeLabel: '',
      },
      locationAbstained: false,
      sensorsQueried: ['orbital', 'thermal'],
      evidenceIds: ['firms:synthetic-1'],
      rulesEvaluated: [
        'rule:sensor_aggregation',
        'rule:location_confidence_gate',
        'rule:media_only_fallback',
        'rule:recycled_media_override',
      ],
      overrides: [],
      finalState: 'sensor-corroborated',
    },
    degraded: false,
    // server/__tests__/verify-claim-physical.test.ts holds this caveat to PHYSICAL_VERDICT_CAVEAT.
    caveat: 'Sensor observability, not a truth ruling: corroborated means a physical feed recorded an anomaly in the claimed window; blind or unavailable means the sensor could not observe it.',
    generatedAtMs: 1775000000000,
  };
}

// SearchFactChecks (#9094) returns a fixed caveat and one of three states; the
// generic builder published a timestamp caveat and state "example". The
// fact-check is synthetic: no real fact-checker, rating or article is cited.
// tests/fact-checks.test.mts holds the caveat to FACT_CHECK_CAVEAT.
function getSearchFactChecksExample() {
  return {
    factChecks: [{
      publisher: 'Example Fact-Checker (synthetic)',
      site: 'example.com',
      rating: 'Example rating',
      reviewedAt: '2026-01-15T12:00:00.000Z',
      url: 'https://example.com/fact-check/synthetic-example',
      title: 'Synthetic example fact-check',
      claimReviewed: 'A synthetic example claim, similar to the claim checked',
    }],
    state: 'ok',
    caveat: 'Ratings are the fact-checkers\' own, quoted with attribution from IFCN-verified signatories. WorldMonitor does not rate claims, and a rating never changes the coverage result above.',
  };
}

// A synthetic story moving from one publisher to two, with counts whose parts
// add up to the total (the reader drops counts that do not). The generic
// builder filled state and field with "example" and gave counts that summed
// to 77 stories under stories: 1.
function getListLabelChangesExample() {
  return {
    changes: [{
      storyId: 'a'.repeat(64),
      field: 'corroboration',
      previous: 'single-publisher',
      next: 'corroborated',
      previousPublishers: 1,
      nextPublishers: 2,
      at: 1767182400000,
      trigger: 'digest',
      reason: '2 publisher families now carry this story (was 1).',
      sources: [
        { name: 'Example Wire (synthetic)', tier: 1 },
        { name: 'Example Daily (synthetic)', tier: 2 },
      ],
      title: 'Synthetic example story',
      link: 'https://example.com/news/synthetic-example',
      credibilityScore: 72,
    }],
    state: 'ok',
    retentionDays: 7,
    counts: {
      at: 1767182400000,
      stories: 120,
      corroborated: 64,
      singlePublisher: 51,
      tier4Only: 3,
      unknown: 2,
    },
  };
}

// The served US <- Mexico passenger-car answer captured from WITS
// (tests/fixtures/wits-trains/), trimmed to one group preference. The served
// UNSPECIFIED unavailableReason is left out, as for GetTariffTrends: the
// examples contract rejects enum sentinels in success examples. The generic
// builder priced every rate at 75.25 with a specific-duty line, which reads as
// a 75% tariff.
function getBilateralTariffExample() {
  const zero = { rate: 0, minRate: 0, maxRate: 0, tariffLines: 1, nonAdValoremLines: 0 };
  return {
    reportingCountry: '840',
    partnerCountry: '484',
    hsCode: '870323',
    filingReporter: '840',
    year: 2021,
    nomenclature: 'H5',
    basis: 'APPLIED_TARIFF_BASIS_PREFERENTIAL',
    appliedRate: zero,
    mfnRate: { rate: 2.5, minRate: 2.5, maxRate: 2.5, tariffLines: 1, nonAdValoremLines: 0 },
    preferentialRate: zero,
    groupPreferences: [{ groupCode: 'P22', groupName: 'North American Free Trade Agreement (NAFTA)', rate: zero }],
    source: 'UNCTAD TRAINS via World Bank WITS',
    sourceUrl: 'https://wits.worldbank.org/API/V1/SDMX/V21/datasource/TRN/reporter/840/partner/all/product/870323/year/2021/datatype/reported',
    upstreamUnavailable: false,
  };
}

// The served China -> US electric-vehicle answer against HTS 2026 Rev 21
// (tests/fixtures/us-hts/), trimmed to two of its three duties. Enum
// sentinels are left out, as above.
function getUsImportDutyExample() {
  return {
    hsCode: '870380',
    partnerCountry: '156',
    htsRelease: '2026HTSRev21',
    lines: [{
      htsCode: '8703.80.00',
      description: 'Other vehicles, with only electric motors for propulsion',
      generalRate: '2.5%',
      specialRate: 'Free (A+,AU,B,BH,CL,CO,D,E,IL,JO,KR,MA,OM,P,PA,PE,S,SG)',
      column2Rate: '10%',
      basis: 'US_DUTY_BASIS_MFN',
      baseRate: '2.5%',
      baseAdValorem: 2.5,
      baseNonAdValorem: false,
      preferenceProgram: '',
      unresolvedPrograms: ['D', 'E'],
      additionalDuties: [
        { heading: '9903.91.03', authority: 'US_DUTY_AUTHORITY_SECTION_301', program: 'China four-year review', addedRate: 100, topUpTo: 0, status: 'US_ADDITIONAL_DUTY_STATUS_APPLIES', condition: '', legalNote: 'U.S. note 31(d)', effectiveFrom: '2024-09-27' },
        { heading: '9903.94.01', authority: 'US_DUTY_AUTHORITY_SECTION_232', program: 'Passenger vehicles and light trucks', addedRate: 25, topUpTo: 0, status: 'US_ADDITIONAL_DUTY_STATUS_CONDITIONAL', condition: 'Section 232 rates vary by origin deal and, for some derivatives, apply to metal content only.', legalNote: 'U.S. note 33(b)', effectiveFrom: '' },
      ],
      estimatedRate: 102.5,
      estimateComplete: false,
    }],
    additionalDutiesLoaded: true,
    source: 'USITC Harmonized Tariff Schedule',
    sourceUrl: 'https://hts.usitc.gov/search?query=8703.80',
    upstreamUnavailable: false,
  };
}

function exampleForSchema(schema, spec, context = {}, depth = 0, seen = new Set()) {
  if (!schema || typeof schema !== 'object') return 'example';
  const original = schema;
  schema = resolveRef(schema, spec);
  if (depth === 0 && context.operationId === 'ListCommodityQuotes'
    && context.exampleSurface === 'response') {
    return {
      quotes: [{
        symbol: 'BZ=F', name: 'Brent Crude Oil', display: 'Brent',
        price: 91.60, change: -1.05, sparkline: [93, 92, 91.60],
        sparklineIntervalSeconds: 300, sparklineStartAt: 1794290700000,
        priceBasis: 'futures', priceSource: 'Yahoo Finance', priceAt: 1794291360000,
      }],
    };
  }
  // GetMonthlySitcTrade: the generic builder keeps only the alphabetically
  // first optional fields, which leaves out `series` and the availability
  // flags. Show the response to the documented request (MY, section 0, one
  // month) with DOSM fixture values; indices lag trade, so September has none.
  if (depth === 0 && context.operationId === 'GetMonthlySitcTrade'
    && context.exampleSurface === 'response') {
    return {
      country: 'MY',
      currency: 'MYR',
      source: 'DOSM Monthly Trade by SITC Section',
      sourceUrl: 'https://open.dosm.gov.my/data-catalogue/trade_sitc_1d',
      indexBase: '2010=100',
      latestMonth: '2026-09',
      latestIndexMonth: '2026-08',
      fetchedAt: 1794902400000,
      series: [{
        section: '0',
        label: 'Food',
        months: [{ month: '2026-09', exports: 4834780427, imports: 7086989476 }],
      }],
      // A served response leaves unavailableReason at its zero value, which
      // examples never show (see GetTradeFlows above).
      upstreamUnavailable: false,
    };
  }
  if (depth === 0 && context.operationId === 'GetWebcamImage'
    && context.exampleSurface === 'response') {
    return {
      thumbnailUrl: 'https://example.com/cam.jpg',
      playerUrl: '',
      title: 'Port camera',
      windyUrl: 'https://www.windy.com/webcams/123',
      lastUpdated: '2026-01-15T12:00:00.000Z',
      resolvedAt: 1768478460000,
      mediaType: 'snapshot',
      error: '',
    };
  }
  if (depth === 0 && context.operationId === 'GetCountrySignalObservations'
    && context.exampleSurface === 'response') {
    return {
      countryCode: 'US', family: 'COUNTRY_SIGNAL_FAMILY_OUTAGES', windowIndex: 0,
      outcomeJson: JSON.stringify({ countryCode: 'US', family: 'outages', state: 'unavailable', observations: [],
        snapshotAt: null, retrievedAt: '2026-10-18T12:00:00.000Z', computedAt: null,
        observationWindow: null, scope: 'Country-qualified observations', attribution: 'Cloudflare Radar',
        partial: true, sampleBeforeCountryFilter: false, reason: 'Synthetic unavailable-source example.',
        matchedRows: null, sampledRows: null, omittedRows: null }),
    };
  }
  // ListMediaPerspective has no framing labels until the background labeller
  // ships: every headline is counted as unlabeled and the label fields are empty.
  if (depth === 0 && context.operationId === 'ListMediaPerspective'
    && String(context.name ?? '').endsWith('Response')) {
    return {
      subjectCountry: 'SA', windowHours: 72, state: 'complete', feedTotal: 812, feedCached: 812,
      unattributedCount: 0, noCoverageCountries: [], readAt: '2026-10-27T12:00:00.000Z',
      groups: [{
        homeCountry: 'GB', audience: 'international', outletCount: 1, headlineCount: 1,
        framing: { favorable: 0, neutral: 0, critical: 0, hostile: 0, unlabeled: 1, method: '', model: '', promptVersion: '' },
        headlines: [{
          title: 'Saudi Arabia hosts ceasefire talks', englishTitle: 'Saudi Arabia hosts ceasefire talks', titleLanguage: 'en',
          outlet: 'BBC World', publisherFamily: 'bbc', tier: 1, ownershipClass: 'public-service', stateAffiliated: '',
          propagandaRisk: 'low', framing: '', publishedAt: 1717200000000, link: 'https://www.bbc.co.uk/news/articles/example',
        }],
      }],
    };
  }
  if (depth === 0 && context.operationId === 'ListAircraftEmergencies'
    && String(context.name ?? '').endsWith('Response')) {
    return {
      feeds: EMERGENCY_CODES.map(squawk => ({
        source: 'adsb.lol', squawk, status: 'available', fetchedAt: 1717200000000, message: 'Synthetic example.',
      })),
      observations: [{ address: 'a00001', squawk: '7500', source: 'adsb.lol', observedAt: 0,
        callsign: 'SYNTHETIC', militaryFlag: 'unknown', description: 'Synthetic example. No observed incident.' }],
    };
  }
  if (
    depth === 0
    && String(context.operationId ?? '').toLowerCase() === 'getgivingsummary'
    && String(context.name ?? '').toLowerCase().endsWith('response')
  ) {
    return getGivingSummaryExample();
  }
  if (
    depth === 0
    && String(context.operationId ?? '').toLowerCase() === 'getscenariostatus'
    && String(context.name ?? '').toLowerCase().endsWith('response')
  ) {
    return getScenarioStatusExample();
  }
  if (
    depth === 0
    && String(context.operationId ?? '').toLowerCase() === 'getcompanyenrichment'
    && String(context.name ?? '').toLowerCase().endsWith('response')
  ) {
    return getCompanyEnrichmentExample();
  }
  if (
    depth === 0
    && String(context.operationId ?? '').toLowerCase() === 'getbilateraltariff'
    && String(context.name ?? '').toLowerCase().endsWith('response')
  ) {
    return getBilateralTariffExample();
  }
  if (
    depth === 0
    && String(context.operationId ?? '').toLowerCase() === 'getusimportduty'
    && String(context.name ?? '').toLowerCase().endsWith('response')
  ) {
    return getUsImportDutyExample();
  }
  if (
    depth === 0
    && String(context.operationId ?? '').toLowerCase() === 'getinternaldisplacement'
    && String(context.name ?? '').toLowerCase().endsWith('response')
  ) {
    return getInternalDisplacementExample();
  }
  if (
    depth === 0
    && String(context.operationId ?? '').toLowerCase() === 'listreservoirlevels'
    && String(context.name ?? '').toLowerCase().endsWith('response')
  ) {
    return getListReservoirLevelsExample();
  }
  if (
    depth === 0
    && String(context.operationId ?? '').toLowerCase() === 'getpricehistory'
    && String(context.name ?? '').toLowerCase().endsWith('response')
  ) {
    return getPriceHistoryExample();
  }
  if (
    depth === 0
    && String(context.operationId ?? '').toLowerCase() === 'getgoldintelligence'
    && String(context.name ?? '').toLowerCase().endsWith('response')
  ) {
    return getGoldIntelligenceExample();
  }
  if (
    depth === 0
    && String(context.operationId ?? '').toLowerCase() === 'getgmxopeninterest'
    && String(context.name ?? '').toLowerCase().endsWith('response')
  ) {
    return getGmxOpenInterestExample();
  }
  if (
    depth === 0
    && String(context.operationId ?? '').toLowerCase() === 'getshippingrates'
    && String(context.name ?? '').toLowerCase().endsWith('response')
  ) {
    return getShippingRatesExample();
  }
  if (
    depth === 0
    && String(context.operationId ?? '').toLowerCase() === 'listsecurityadvisories'
    && String(context.name ?? '').toLowerCase().endsWith('response')
  ) {
    return getListSecurityAdvisoriesExample();
  }
  if (
    depth === 0
    && String(context.operationId ?? '').toLowerCase() === 'getyoutubelivestreaminfo'
    && String(context.name ?? '').toLowerCase().endsWith('response')
  ) {
    return getYoutubeLiveStreamInfoExample();
  }
  if (
    depth === 0
    && String(context.operationId ?? '').toLowerCase() === 'verifyclaimphysical'
    && (context.exampleSurface === 'response' || String(context.name ?? '').toLowerCase().endsWith('response'))
  ) {
    return getVerifyClaimPhysicalExample();
  }
  if (
    depth === 0
    && String(context.operationId ?? '').toLowerCase() === 'searchfactchecks'
    && String(context.name ?? '').toLowerCase().endsWith('response')
  ) {
    return getSearchFactChecksExample();
  }
  if (
    depth === 0
    && String(context.operationId ?? '').toLowerCase() === 'searchclaimheadlines'
    && String(context.name ?? '').toLowerCase().endsWith('response')
  ) {
    return getSearchClaimHeadlinesExample();
  }
  if (
    depth === 0
    && String(context.operationId ?? '').toLowerCase() === 'listlabelchanges'
    && String(context.name ?? '').toLowerCase().endsWith('response')
  ) {
    return getListLabelChangesExample();
  }
  const ref = original.$ref;
  if (ref) {
    if (seen.has(ref)) return {};
    seen = new Set([...seen, ref]);
    const resolvedName = refName(ref);
    if (resolvedName === 'ScorecardObservation') {
      return {
        name: 'internetUsePercent',
        value: 92.4,
        year: 2025,
        unit: 'percent',
        source: 'World Bank',
        indicatorCode: 'IT.NET.USER.ZS',
      };
    }
    if (resolvedName === 'CapabilityObservation') {
      const field = context.name ?? '';
      return {
        available: true,
        value: 1.5,
        year: 2024,
        source: 'Example dataset',
        unit: field.endsWith('Years') ? 'years' : field.endsWith('People') ? 'people'
          : field === 'researchersPerMillion' ? 'people per million' : 'percent',
      };
    }
    if (resolvedName === 'GetFiveFactorScorecardResponse' || resolvedName === 'GetBlocScorecardResponse') {
      return {
        scorecard: exampleForSchema(schema.properties.scorecard, spec, { ...context, name: 'scorecard' }, depth + 1, seen),
        unavailable: false,
        unavailableReason: '',
      };
    }
    if (resolvedName === 'ListFiveFactorScorecardsResponse') {
      return {
        methodologyVersion: '1.0.0',
        computedAt: '2026-01-15T12:00:00Z',
        scorecards: exampleForSchema(schema.properties.scorecards, spec, { ...context, name: 'scorecards' }, depth + 1, seen),
        unavailable: false,
        unavailableReason: '',
      };
    }
    if (resolvedName === 'GetDisplacementSummaryResponse') {
      const summary = exampleForSchema(
        schema.properties.summary,
        spec,
        { ...context, name: 'summary' },
        depth + 1,
        seen,
      );
      // A generic integer example is 1, but a served displacement snapshot
      // always carries a real UNHCR data year.
      summary.year = DISPLACEMENT_EXAMPLE_YEAR;
      return {
        dataAvailable: true,
        fetchedAt: 1717200000000,
        summary,
      };
    }
  }

  if (context.operationId === 'GetDisplacementSummary' && context.name === 'year'
    && (context.exampleSurface === 'parameter' || context.exampleSurface === 'request')) return 0;
  if (schema.example !== undefined) return clone(schema.example);
  if (schema.default !== undefined) return clone(schema.default);
  if (schema.const !== undefined) return clone(schema.const);
  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    const value = schema.enum.find((item) => !(typeof item === 'string' && item.endsWith('_UNSPECIFIED')));
    return clone(value ?? schema.enum[0]);
  }
  if (Array.isArray(schema.allOf) && schema.allOf.length > 0) {
    return schema.allOf.reduce(
      (acc, part) => mergeObjects(acc, exampleForSchema(part, spec, context, depth + 1, seen)),
      {},
    );
  }
  const union = schema.oneOf ?? schema.anyOf;
  if (Array.isArray(union) && union.length > 0) {
    return exampleForSchema(union[0], spec, context, depth + 1, seen);
  }

  const type = schemaType(schema);
  const name = context.name ?? '';
  if (depth > MAX_OBJECT_DEPTH && (type === 'object' || type === 'array')) return type === 'array' ? [] : {};

  if (type === 'array') {
    const where = `${context.operationId ?? ''} ${context.path ?? ''}`.toLowerCase();
    const key = normalizeKey(name);
    if (where.includes('/api/incidents/v1/') || where.includes('listincidents')
        || where.includes('listincidentchanges') || where.includes('getincidentcoverage')) {
      if (key === 'statuses') return ['new', 'developing'];
      if (key === 'categories') return ['transport_disruption'];
      if (key === 'changetypes') return ['upsert'];
    }
    return [exampleForSchema(schema.items ?? {}, spec, { ...context, name }, depth + 1, seen)];
  }
  if (type === 'object') {
    const props = schema.properties ?? {};
    // Drop honeypot fields before slot selection so they never appear in the
    // example and never consume a MAX_OPTIONAL_PROPERTIES slot from a real field.
    const isHoneypot = (key) => isHoneypotField(props[key], spec);
    // Curated omissions join honeypots in being dropped BEFORE slot selection,
    // so the freed slot goes to a field that actually informs the example.
    const isDropped = (key) => isHoneypot(key) || isCuratedOmission(key, context);
    const required = new Set((Array.isArray(schema.required) ? schema.required : []).filter((key) => !isDropped(key)));
    const optional = Object.keys(props)
      .filter((key) => !required.has(key) && !isDropped(key))
      .slice(0, MAX_OPTIONAL_PROPERTIES);
    const keys = [...required, ...optional];
    if (keys.length === 0) {
      if (schema.additionalProperties && typeof schema.additionalProperties === 'object') {
        return {
          exampleKey: exampleForSchema(schema.additionalProperties, spec, { ...context, name: 'exampleKey' }, depth + 1, seen),
        };
      }
      return {};
    }
    const out = {};
    for (const key of keys) {
      // Carry the container's own key so a leaf can tell what block it belongs to
      // (a feature-flag boolean must not inherit the generic `true` default).
      out[key] = exampleForSchema(props[key], spec, { ...context, name: key, parent: name }, depth + 1, seen);
    }
    return out;
  }
  // TP_A_0010 carries no bound rate, so the seeder writes boundRate 0 and the
  // contract documents it as reserved. The generic `rate` heuristic published
  // 75.25, an example the API cannot return.
  // GetBilateralTariff's year is a calendar year; the generic integer `1`
  // asks TRAINS for a year it does not hold. 2021 matches the curated
  // response example.
  if (type === 'integer' && String(name ?? '').toLowerCase() === 'year') {
    const where = `${context.operationId ?? ''} ${context.path ?? ''}`.toLowerCase();
    if (where.includes('getbilateraltariff') || where.includes('get-bilateral-tariff')) return 2021;
  }
  // SearchHeadlines answers for a fixed window: 24 hours, or 168 on the Pro
  // archive route. The generic integer `1` documents a window neither serves.
  if (type === 'integer' && String(name ?? '').toLowerCase() === 'windowhours') {
    const where = `${context.operationId ?? ''} ${context.path ?? ''}`.toLowerCase();
    if (where.includes('searchheadlinearchive') || where.includes('search-headline-archive')) return 168;
    if (where.includes('searchheadlines') || where.includes('search-headlines')) return 24;
  }
  if (type === 'number' && String(name ?? '').toLowerCase() === 'boundrate') {
    const where = `${context.operationId ?? ''} ${context.path ?? ''}`.toLowerCase();
    if (where.includes('gettarifftrends') || where.includes('get-tariff-trends')) return 0;
  }
  if (type === 'integer') return numberExample(name, schema, true);
  if (type === 'number') return numberExample(name, schema, false);
  if (type === 'boolean') {
    // Success-path examples must not teach outage envelopes. `unavailable` on
    // corporate-intel (and similar) RPCs means the upstream seed/registry was
    // unreadable — a 200 example with unavailable:true is a contract footgun.
    const key = normalizeKey(name || context.name || '');
    if (key === 'unavailable' || key.endsWith('unavailable')) return false;
    // A coverage gap withholds the AIS fields the same example shows as observed.
    if (key === 'aiscoveragegap') return false;
    // Rollout/feature flags default OFF. The generic `true` default is wrong for a
    // block whose whole design is "every gate starts false and flips one at a time":
    // it published an example showing Company Monitoring mostly-enabled next to
    // accessState DISABLED — a state the product cannot actually be in, and the exact
    // opposite of the invariant the flags exist to hold.
    if (FLAG_CONTAINER_KEYS.has(normalizeKey(context.parent || ''))) return false;
    return true;
  }
  return stringExample(name, schema, context);
}

function setExample(holder, example) {
  let changed = false;
  if (!eq(holder.example, example)) {
    holder.example = example;
    changed = true;
  }
  if (holder.examples !== undefined) {
    delete holder.examples;
    changed = true;
  }
  return changed;
}

function successResponses(op) {
  return Object.entries(op.responses ?? {}).filter(([code, response]) =>
    /^2\d\d$/.test(code) && response?.content?.[JSON_MEDIA]?.schema,
  );
}

function injectDisplacementYearContract(spec) {
  const year = spec.components?.schemas?.GetDisplacementSummaryRequest?.properties?.year;
  if (!year) return false;

  // Buf validates the non-zero range but its OpenAPI generator cannot express
  // IGNORE_IF_ZERO_VALUE. Publish the actual union accepted by the route so
  // schema-driven clients can use the documented latest-snapshot sentinel.
  // The upper bound is the current UTC year, which the description states and
  // the handler enforces. A number here would go stale in the committed spec
  // every Jan 1 (#13237).
  const desired = {
    description: year.description,
    oneOf: [
      // `const` alone is valid JSON Schema but does not establish the value
      // type for generic OpenAPI consumers. Keep the integer declaration so
      // the sentinel is self-describing as well as exact.
      { const: 0, type: 'integer' },
      { type: 'integer', format: 'int32', minimum: 1951 },
    ],
  };
  let changed = false;
  if (!eq(year, desired)) {
    changed = true;
  }
  // Assign the canonical insertion order even when the JSON serializer has
  // alphabetized an equivalent prior artifact. The YAML artifact preserves
  // object insertion order, and make generate must be idempotent.
  spec.components.schemas.GetDisplacementSummaryRequest.properties.year = desired;

  // REST clients consume the Parameter Object schema rather than the request
  // component, so keep the public query contract equally precise.
  const parameter = spec.paths?.['/api/displacement/v1/get-displacement-summary']?.get?.parameters
    ?.find((item) => item?.in === 'query' && item.name === 'year');
  const parameterSchema = { oneOf: clone(desired.oneOf) };
  if (parameter && !eq(parameter.schema, parameterSchema)) {
    changed = true;
  }
  if (parameter) parameter.schema = parameterSchema;
  return changed;
}

// buf.validate can only bound windowHours to 0..96 (the runtime validator has
// no int32.in), but ListMediaPerspective accepts exactly these values. Publish
// the closed set on the request schema and on the REST query parameter.
const MEDIA_PERSPECTIVE_WINDOW_HOURS = [0, 24, 48, 72, 96];
function injectMediaPerspectiveWindowContract(spec) {
  const properties = spec.components?.schemas?.ListMediaPerspectiveRequest?.properties;
  if (!properties?.windowHours) return false;
  const desired = {
    type: 'integer',
    format: 'int32',
    description: properties.windowHours.description,
    enum: MEDIA_PERSPECTIVE_WINDOW_HOURS,
  };
  if (desired.description === undefined) delete desired.description;
  let changed = !eq(properties.windowHours, desired);
  properties.windowHours = desired;
  const parameter = spec.paths?.['/api/news/v1/list-media-perspective']?.get?.parameters
    ?.find((item) => item?.in === 'query' && item.name === 'window_hours');
  if (parameter) {
    const schema = { type: 'integer', format: 'int32', enum: MEDIA_PERSPECTIVE_WINDOW_HOURS };
    if (!eq(parameter.schema, schema)) changed = true;
    parameter.schema = schema;
  }
  return changed;
}

function injectSpecExamples(spec) {
  let changed = injectDisplacementYearContract(spec);
  changed = injectMediaPerspectiveWindowContract(spec) || changed;
  const countrySignals = spec.paths?.['/api/intelligence/v1/get-country-signal-observations']?.get;
  const countrySignalFields = spec.components?.schemas?.GetCountrySignalObservationsRequest?.properties;
  for (const parameter of countrySignals?.parameters ?? []) {
    const property = { country_code: 'countryCode', window_index: 'windowIndex', cursor: 'cursor' }[parameter.name];
    if (property && countrySignalFields?.[property]) {
      const schema = clone(countrySignalFields[property]);
      delete schema.description;
      delete schema.example;
      delete schema.examples;
      if (!eq(parameter.schema, schema)) changed = true;
      parameter.schema = schema;
    }
  }
  const runId = spec.components?.schemas?.GetSimulationOutcomeRequest?.properties?.runId;
  const runIdParameter = spec.paths?.['/api/forecast/v1/get-simulation-outcome']?.get?.parameters
    ?.find((item) => item?.in === 'query' && item.name === 'runId');
  if (runId && runIdParameter) {
    const schema = { type: 'string', maxLength: runId.maxLength, pattern: runId.pattern, example: runId.example ?? runId.examples?.[0] };
    if (!eq(runIdParameter.schema, schema)) changed = true;
    runIdParameter.schema = schema;
  }
  let operations = 0;
  let requestBearingOperations = 0;
  let responseOperations = 0;

  for (const [path, ops] of Object.entries(spec.paths ?? {})) {
    for (const [method, op] of Object.entries(ops ?? {})) {
      if (!HTTP_METHODS.has(method) || !op || typeof op !== 'object') continue;
      operations++;
      const context = { operationId: op.operationId, path, method };
      let hasRequestExample = false;

      if (Array.isArray(op.parameters) && op.parameters.length > 0) {
        hasRequestExample = true;
        for (const param of op.parameters) {
          if (!param || typeof param !== 'object' || !param.schema) continue;
          // Header params (e.g. Idempotency-Key, injected by
          // openapi-inject-idempotency.mjs) carry their own curated example;
          // a name-heuristic value is meaningless for an opaque client token,
          // and clobbering it would fight that injector. That injector owns
          // header-param examples.
          if (param.in === 'header') continue;
          const example = context.operationId === 'GetCountrySignalObservations' && param.name === 'window_index' ? 0
            : context.operationId === 'GetCountrySignalObservations' && param.name === 'cursor' ? ''
            : exampleForSchema(param.schema, spec, {
            ...context,
            name: param.name,
            description: param.description,
            exampleSurface: 'parameter',
          });
          changed = setExample(param, example) || changed;
        }
      }

      const requestMedia = op.requestBody?.content?.[JSON_MEDIA];
      if (requestMedia?.schema) {
        hasRequestExample = true;
        const example = exampleForSchema(requestMedia.schema, spec, {
          ...context,
          name: `${op.operationId ?? 'operation'}Request`,
          exampleSurface: 'request',
        });
        changed = setExample(requestMedia, example) || changed;
      }

      if (hasRequestExample) requestBearingOperations++;

      const responses = successResponses(op);
      if (responses.length > 0) responseOperations++;
      for (const [, response] of responses) {
        const media = response.content[JSON_MEDIA];
        // This response carries a canonical JSON document inside payloadJson.
        // Its dedicated injector owns a representative decoded example; keep
        // that curated example stable when the generic examples pass is
        // re-run or checked after code generation.
        if ((path === CHINA_CORRIDOR_PATH || path === CHINA_DECISION_SIGNALS_PATH) && media.example !== undefined) continue;
        const example = exampleForSchema(media.schema, spec, {
          ...context,
          name: `${op.operationId ?? 'operation'}Response`,
          exampleSurface: 'response',
        });
        if (path === VESSEL_SNAPSHOT_PATH && example?.snapshot && typeof example.snapshot === 'object') {
          example.snapshot.candidateReports = [];
          if ('tankerReports' in example.snapshot) example.snapshot.tankerReports = [];
          example.positionsWithheld = true;
        }
        changed = setExample(media, example) || changed;
      }
    }
  }

  return { changed, operations, requestBearingOperations, responseOperations };
}

function countIndent(line) {
  return line.match(/^ */)?.[0].length ?? 0;
}

function blockEnd(lines, start, indent) {
  let end = start + 1;
  while (end < lines.length) {
    const line = lines[end];
    if (line.trim() && countIndent(line) <= indent) break;
    end++;
  }
  return end;
}

function unquoteYamlScalar(value) {
  const trimmed = value.trim();
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function findOperation(lines, path, method, label) {
  for (let i = 0; i < lines.length; i++) {
    if (countIndent(lines[i]) !== 4 || lines[i].trim() !== `${path}:`) continue;
    const pathEnd = blockEnd(lines, i, 4);
    for (let j = i + 1; j < pathEnd; j++) {
      if (countIndent(lines[j]) === 8 && lines[j].trim() === `${method}:`) {
        return { start: j, end: blockEnd(lines, j, 8) };
      }
    }
  }
  throw new Error(`${label}: could not locate ${method.toUpperCase()} ${path} in YAML artifact`);
}

function isScalar(value) {
  return value === null || typeof value !== 'object';
}

function yamlScalar(value) {
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '0';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (value === null) return 'null';
  return JSON.stringify(value);
}

function yamlKey(key) {
  return JSON.stringify(String(key));
}

function renderYamlNode(value, indent) {
  const prefix = ' '.repeat(indent);
  if (isScalar(value)) return [`${prefix}${yamlScalar(value)}`];
  if (Array.isArray(value)) {
    if (value.length === 0) return [`${prefix}[]`];
    const lines = [];
    for (const item of value) {
      if (isScalar(item)) {
        lines.push(`${prefix}- ${yamlScalar(item)}`);
      } else if (Array.isArray(item)) {
        if (item.length === 0) {
          lines.push(`${prefix}- []`);
        } else {
          lines.push(`${prefix}-`);
          lines.push(...renderYamlNode(item, indent + 4));
        }
      } else {
        const keys = Object.keys(item);
        if (keys.length === 0) {
          lines.push(`${prefix}- {}`);
          continue;
        }
        keys.forEach((key, index) => {
          const child = item[key];
          const propPrefix = index === 0 ? `${prefix}- ` : `${prefix}  `;
          if (isScalar(child)) {
            lines.push(`${propPrefix}${yamlKey(key)}: ${yamlScalar(child)}`);
          } else {
            lines.push(`${propPrefix}${yamlKey(key)}:`);
            lines.push(...renderYamlNode(child, indent + (index === 0 ? 4 : 6)));
          }
        });
      }
    }
    return lines;
  }

  const keys = Object.keys(value);
  if (keys.length === 0) return [`${prefix}{}`];
  const lines = [];
  for (const key of keys) {
    const child = value[key];
    if (isScalar(child)) {
      lines.push(`${prefix}${yamlKey(key)}: ${yamlScalar(child)}`);
    } else {
      lines.push(`${prefix}${yamlKey(key)}:`);
      lines.push(...renderYamlNode(child, indent + 4));
    }
  }
  return lines;
}

function renderExampleBlock(example, indent) {
  const prefix = ' '.repeat(indent);
  if (example === null || typeof example !== 'object') {
    return [`${prefix}example: ${JSON.stringify(example)}`];
  }
  return [`${prefix}example:`, ...renderYamlNode(sortRec(example), indent + 4)];
}

function removeSiblingBlocks(lines, start, end, indent) {
  let i = start;
  while (i < end) {
    const trimmed = lines[i].trim();
    if (countIndent(lines[i]) === indent && (trimmed === 'example:' || trimmed.startsWith('example: ') || trimmed === 'examples:' || trimmed.startsWith('examples: '))) {
      const rmEnd = blockEnd(lines, i, indent);
      lines.splice(i, rmEnd - i);
      end -= rmEnd - i;
      continue;
    }
    i++;
  }
  return end;
}

function replaceParamExample(lines, opStart, opEnd, name, example) {
  for (let i = opStart + 1; i < opEnd; i++) {
    const match = lines[i].match(/^(\s*)-\s+name:\s+(.+)$/);
    if (!match || countIndent(lines[i]) !== 16) continue;
    if (unquoteYamlScalar(match[2]) !== name) continue;
    const propIndent = 18;
    let end = blockEnd(lines, i, 16);
    end = removeSiblingBlocks(lines, i + 1, end, propIndent);
    const insertAt = (() => {
      for (let j = i + 1; j < end; j++) {
        if (countIndent(lines[j]) === propIndent && lines[j].trim() === 'schema:') return j;
      }
      return end;
    })();
    lines.splice(insertAt, 0, ...renderExampleBlock(example, propIndent));
    return;
  }
  throw new Error(`could not locate YAML parameter ${name}`);
}

function replaceParamSchema(lines, opStart, opEnd, name, schema) {
  for (let i = opStart + 1; i < opEnd; i++) {
    const match = lines[i].match(/^(\s*)-\s+name:\s+(.+)$/);
    if (!match || countIndent(lines[i]) !== 16) continue;
    if (unquoteYamlScalar(match[2]) !== name) continue;
    const propIndent = 18;
    const end = blockEnd(lines, i, 16);
    const schemaStart = lines.findIndex((line, index) =>
      index > i
      && index < end
      && countIndent(line) === propIndent
      && (line.trim() === 'schema:' || line.trim() === '"schema":'),
    );
    if (schemaStart === -1) throw new Error(`could not locate YAML parameter schema ${name}`);
    const schemaEnd = blockEnd(lines, schemaStart, propIndent);
    lines.splice(schemaStart, schemaEnd - schemaStart, ...renderYamlNode({ schema }, propIndent));
    return;
  }
  throw new Error(`could not locate YAML parameter ${name}`);
}

function findChildLine(lines, start, end, indent, text) {
  for (let i = start + 1; i < end; i++) {
    if (countIndent(lines[i]) === indent && lines[i].trim() === text) return i;
  }
  return -1;
}

function replaceMediaExample(lines, mediaStart, example) {
  const mediaIndent = countIndent(lines[mediaStart]);
  const childIndent = mediaIndent + 4;
  let end = blockEnd(lines, mediaStart, mediaIndent);
  end = removeSiblingBlocks(lines, mediaStart + 1, end, childIndent);
  let insertAt = end;
  for (let i = mediaStart + 1; i < end; i++) {
    if (countIndent(lines[i]) === childIndent && lines[i].trim() === 'schema:') {
      insertAt = i;
      break;
    }
  }
  lines.splice(insertAt, 0, ...renderExampleBlock(example, childIndent));
}

function replaceRequestBodyExample(lines, opStart, opEnd, example) {
  const requestStart = findChildLine(lines, opStart, opEnd, 12, 'requestBody:');
  if (requestStart === -1) return;
  const requestEnd = blockEnd(lines, requestStart, 12);
  let mediaStart = -1;
  for (let i = requestStart + 1; i < requestEnd; i++) {
    if (lines[i].trim() === JSON_MEDIA + ':') {
      mediaStart = i;
      break;
    }
  }
  if (mediaStart === -1) throw new Error('requestBody missing application/json in YAML artifact');
  replaceMediaExample(lines, mediaStart, example);
}

function replaceResponseExample(lines, opStart, opEnd, code, example) {
  const responsesStart = findChildLine(lines, opStart, opEnd, 12, 'responses:');
  if (responsesStart === -1) return;
  const responsesEnd = blockEnd(lines, responsesStart, 12);
  let codeStart = -1;
  for (let i = responsesStart + 1; i < responsesEnd; i++) {
    if (countIndent(lines[i]) !== 16) continue;
    const trimmed = lines[i].trim();
    if (trimmed === `${code}:` || trimmed === `"${code}":`) {
      codeStart = i;
      break;
    }
  }
  if (codeStart === -1) return;
  const codeEnd = blockEnd(lines, codeStart, 16);
  const mediaStart = findChildLine(lines, codeStart, codeEnd, 24, `${JSON_MEDIA}:`);
  if (mediaStart === -1) return;
  replaceMediaExample(lines, mediaStart, example);
}

function patchYamlRequestPropertySchema(lines, requestName, property, schema) {
  const requestStart = lines.findIndex((line) => line.trim().endsWith(`${requestName}:`));
  if (requestStart === -1) return;
  const requestIndent = countIndent(lines[requestStart]);
  const requestEnd = blockEnd(lines, requestStart, requestIndent);
  const propertyStart = lines.findIndex((line, index) =>
    index > requestStart
    && index < requestEnd
    && countIndent(line) === requestIndent + 8
    && (line.trim() === `${property}:` || line.trim() === `"${property}":`),
  );
  if (propertyStart === -1) throw new Error(`could not locate ${requestName}.${property} in YAML artifact`);
  const propertyIndent = countIndent(lines[propertyStart]);
  const propertyEnd = blockEnd(lines, propertyStart, propertyIndent);
  lines.splice(propertyStart, propertyEnd - propertyStart, ...renderYamlNode({ [property]: schema }, propertyIndent));
}

function patchYamlExamples(raw, spec, label) {
  const lines = raw.split('\n');
  const displacementYear = spec.components?.schemas?.GetDisplacementSummaryRequest?.properties?.year;
  if (displacementYear) patchYamlRequestPropertySchema(lines, 'GetDisplacementSummaryRequest', 'year', displacementYear);
  const mediaWindow = spec.components?.schemas?.ListMediaPerspectiveRequest?.properties?.windowHours;
  if (mediaWindow) patchYamlRequestPropertySchema(lines, 'ListMediaPerspectiveRequest', 'windowHours', mediaWindow);
  const mediaPath = '/api/news/v1/list-media-perspective';
  const mediaWindowParameter = spec.paths?.[mediaPath]?.get?.parameters
    ?.find((item) => item?.in === 'query' && item.name === 'window_hours');
  if (mediaWindowParameter?.schema) {
    const loc = findOperation(lines, mediaPath, 'get', label);
    replaceParamSchema(lines, loc.start, loc.end, 'window_hours', mediaWindowParameter.schema);
  }
  const displacementParameter = spec.paths?.['/api/displacement/v1/get-displacement-summary']?.get?.parameters
    ?.find((item) => item?.in === 'query' && item.name === 'year');
  if (displacementParameter?.schema) {
    const loc = findOperation(lines, '/api/displacement/v1/get-displacement-summary', 'get', label);
    replaceParamSchema(lines, loc.start, loc.end, 'year', displacementParameter.schema);
  }
  const runIdPath = '/api/forecast/v1/get-simulation-outcome';
  const runIdParameter = spec.paths?.[runIdPath]?.get?.parameters?.find((item) => item?.in === 'query' && item.name === 'runId');
  if (runIdParameter) {
    const loc = findOperation(lines, runIdPath, 'get', label);
    replaceParamSchema(lines, loc.start, loc.end, 'runId', runIdParameter.schema);
  }
  const countrySignalsPath = '/api/intelligence/v1/get-country-signal-observations';
  for (const parameter of spec.paths?.[countrySignalsPath]?.get?.parameters ?? []) {
    if (!['country_code', 'window_index', 'cursor'].includes(parameter.name)) continue;
    const loc = findOperation(lines, countrySignalsPath, 'get', label);
    replaceParamSchema(lines, loc.start, loc.end, parameter.name, parameter.schema);
  }
  for (const [path, ops] of Object.entries(spec.paths ?? {})) {
    for (const [method, op] of Object.entries(ops ?? {})) {
      if (!HTTP_METHODS.has(method) || !op || typeof op !== 'object') continue;

      for (const param of op.parameters ?? []) {
        if (param?.example === undefined) continue;
        // Header-param examples are owned by openapi-inject-idempotency.mjs
        // (see the JSON pass above); leave them untouched here too.
        if (param.in === 'header') continue;
        const loc = findOperation(lines, path, method, label);
        replaceParamExample(lines, loc.start, loc.end, param.name, param.example);
      }

      const requestExample = op.requestBody?.content?.[JSON_MEDIA]?.example;
      if (requestExample !== undefined) {
        const loc = findOperation(lines, path, method, label);
        replaceRequestBodyExample(lines, loc.start, loc.end, requestExample);
      }

      for (const [code, response] of successResponses(op)) {
        const example = response.content?.[JSON_MEDIA]?.example;
        if (example === undefined) continue;
        const loc = findOperation(lines, path, method, label);
        replaceResponseExample(lines, loc.start, loc.end, code, example);
      }
    }
  }
  return lines.join('\n');
}

function processServiceSpec(file) {
  const jsonPath = resolve(apiDir, file);
  const spec = sortRec(JSON.parse(readFileSync(jsonPath, 'utf8')));
  const stats = injectSpecExamples(spec);
  const serialized = serialize(spec);
  const jsonChanged = readFileSync(jsonPath, 'utf8') !== serialized;
  if (jsonChanged && !CHECK) writeFileSync(jsonPath, serialized);

  const yamlFile = file.replace(/\.json$/, '.yaml');
  const yamlPath = resolve(apiDir, yamlFile);
  const yamlRaw = readFileSync(yamlPath, 'utf8');
  const yamlText = patchYamlExamples(yamlRaw, spec, yamlFile);
  const yamlChanged = yamlRaw !== yamlText;
  if (yamlChanged && !CHECK) writeFileSync(yamlPath, yamlText);

  return { ...stats, changed: jsonChanged || yamlChanged, jsonChanged, yamlChanged, spec };
}

function processBundle(serviceSpecs) {
  let text = readFileSync(bundlePath, 'utf8');
  const raw = text;
  for (const spec of serviceSpecs) {
    text = patchYamlExamples(text, spec, 'worldmonitor.openapi.yaml');
  }
  const changed = raw !== text;
  if (changed && !CHECK) writeFileSync(bundlePath, text);
  return { changed };
}

const specFiles = readdirSync(apiDir).filter((f) => /Service\.openapi\.json$/.test(f)).sort();
let operations = 0;
let requestBearingOperations = 0;
let responseOperations = 0;

function processAllSpecs(countStats = false) {
  let touched = 0;
  let bundleChanged = false;
  const serviceSpecs = [];
  for (const file of specFiles) {
    const result = processServiceSpec(file);
    serviceSpecs.push(result.spec);
    if (result.changed) touched++;
    if (countStats) {
      operations += result.operations;
      requestBearingOperations += result.requestBearingOperations;
      responseOperations += result.responseOperations;
    }
  }
  const bundleResult = processBundle(serviceSpecs);
  if (bundleResult.changed) {
    touched++;
    bundleChanged = true;
  }
  return { touched, bundleChanged };
}

const firstPass = processAllSpecs(true);
const bundleChanged = firstPass.bundleChanged;
const touched = firstPass.touched;

if (CHECK) {
  if (touched > 0) {
    console.error(`x ${touched} OpenAPI artifact set(s) missing generated examples`);
    console.error('  Run: npm run gen:openapi:examples');
    process.exit(1);
  }
  console.log(`ok ${specFiles.length} specs + bundle carry generated examples (${operations} operations)`);
} else {
  console.log(
    `openapi-inject-examples: updated ${touched} artifact set(s) - ${specFiles.length} specs, ${operations} operations, ${requestBearingOperations} request operation(s), ${responseOperations} response example target(s), bundle ${bundleChanged ? 'updated' : 'unchanged'}`,
  );
}

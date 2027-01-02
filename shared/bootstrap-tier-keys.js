/**
 * Canonical bootstrap cache-key registry.
 *
 * This module is the authored source for the server, the bootstrap-tier
 * publisher, and the generated Edge-safe mirror in api/. Keep the object in
 * response insertion order: the publisher and /api/bootstrap must assemble
 * byte-equivalent payloads for identical Redis contents.
 */

export const BOOTSTRAP_CACHE_KEYS = Object.freeze({
  ukmtoIncidents: 'maritime:ukmto-incidents:v1',
  earthquakes: 'seismology:earthquakes:v1',
  outages: 'infra:outages:v1',
  gridDisruptionClock: 'infra:grid-disruption-clock:v1',
  serviceStatuses: 'infra:service-statuses:v1',
  ddosAttacks: 'cf:radar:ddos:v1',
  trafficAnomalies: 'cf:radar:traffic-anomalies:v1',
  marketQuotes: 'market:stocks-bootstrap:v1',
  commodityQuotes: 'market:commodities-bootstrap:v1',
  sectors: 'market:sectors:v2',
  etfFlows: 'market:etf-flows:v1',
  macroSignals: 'economic:macro-signals:v1',
  bisPolicy: 'economic:bis:policy:v1',
  bisExchange: 'economic:bis:eer:v1',
  bisCredit: 'economic:bis:credit:v1',
  bisDsr: 'economic:bis:dsr:v1',
  bisPropertyResidential: 'economic:bis:property-residential:v1',
  bisPropertyCommercial: 'economic:bis:property-commercial:v1',
  imfMacro: 'economic:imf:macro:v2',
  imfGrowth: 'economic:imf:growth:v1',
  imfLabor: 'economic:imf:labor:v1',
  imfExternal: 'economic:imf:external:v1',
  chinaMacro: 'economic:china:macro:v2',
  chinaReleaseCalendar: 'economic:china:release-calendar:v1',
  chinaCorporateDisclosures: 'market:china:corporate-disclosures:v1',
  chinaPolicyEvents: 'china:policy-events:v1',
  chinaDecisionSignals: 'intelligence:china-decision-signals:v1',
  shippingRates: 'supply_chain:shipping:v2',
  chokepoints: 'supply_chain:chokepoints:v4',
  minerals: 'supply_chain:minerals:v2',
  giving: 'giving:summary:v2',
  climateAnomalies: 'climate:anomalies:v2',
  climateDisasters: 'climate:disasters:v1',
  co2Monitoring: 'climate:co2-monitoring:v1',
  oceanIce: 'climate:ocean-ice:v1',
  climateNews: 'climate:news-intelligence:v1',
  radiationWatch: 'radiation:observations:v1',
  thermalEscalation: 'thermal:escalation-bootstrap:v1',
  crossSourceSignals: 'intelligence:cross-source-signals:v1',
  wildfires: 'wildfire:fires-bootstrap:v1',
  cyberThreats: 'cyber:threats-bootstrap:v2',
  cyberIncidents: 'cyber:incidents:v1',
  techReadiness: 'economic:worldbank-techreadiness:v1',
  progressData: 'economic:worldbank-progress:v1',
  renewableEnergy: 'economic:worldbank-renewable:v1',
  positiveGeoEvents: 'positive_events:geo-bootstrap:v1',
  theaterPosture: 'theater_posture:sebuf:stale:v1',
  riskScores: 'risk:scores:sebuf:stale:v14',
  naturalEvents: 'natural:events:v1',
  flightDelays: 'aviation:delays-bootstrap:v2',
  insights: 'news:insights:v1',
  predictions: 'prediction:markets-bootstrap:v1',
  cryptoQuotes: 'market:crypto:v1',
  cryptoSectors: 'market:crypto-sectors:v1',
  defiTokens: 'market:defi-tokens:v1',
  aiTokens: 'market:ai-tokens:v1',
  otherTokens: 'market:other-tokens:v1',
  gulfQuotes: 'market:gulf-quotes:v1',
  stablecoinMarkets: 'market:stablecoins:v1',
  unrestEvents: 'unrest:events:v1',
  iranEvents: 'conflict:iran-events:v1',
  ucdpEvents: 'conflict:ucdp-events-bootstrap:v1',
  temporalAnomalies: 'temporal:anomalies:v1',
  weatherAlerts: 'weather:alerts:v1',
  imdCycloneMarine: 'weather:imd-cyclone-marine:v1',
  notamAirspace: 'aviation:notam:airspace:v1',
  liveVideoResolved: 'live-video:resolved:v1',
  crossBorderArrivals: 'displacement:cross-border:v1',
  idmcIduDisplacement: 'displacement:idmc-idu:v1',
  canadaRoads: 'infra:ontario-511:v1',
  albertaRoads: 'infra:alberta-511:v1',
  manitobaRoads: 'infra:manitoba-511:v1',
  torontoRoads: 'infra:toronto-roads:v1',
  bcOpen511: 'infra:bc-open511:v1',
  canadaAlerts: 'alerts:canada:v1',
  spending: 'economic:spending:v1',
  techEvents: 'research:tech-events-bootstrap:v1',
  gdeltIntel: 'intelligence:gdelt-intel:v1',
  correlationCards: 'correlation:cards-bootstrap:v1',
  crossStraitActivity: 'military:cross-strait-activity-bootstrap:v1',
  forecasts: 'forecast:predictions-bootstrap:v1',
  securityAdvisories: 'intelligence:advisories-bootstrap:v1',
  customsRevenue: 'trade:customs-revenue:v1',
  sanctionsPressure: 'sanctions:pressure:v1',
  consumerPricesOverview: 'consumer-prices:overview:ae',
  consumerPricesCategories: 'consumer-prices:categories:ae:30d',
  consumerPricesMovers: 'consumer-prices:movers:ae:30d',
  consumerPricesSpread: 'consumer-prices:retailer-spread:ae:essentials-ae',
  groceryBasket: 'economic:grocery-basket:v1',
  bigmac: 'economic:bigmac:v1',
  fuelPrices: 'economic:fuel-prices:v1',
  faoFoodPriceIndex: 'economic:fao-ffpi:v1',
  nationalDebt: 'economic:national-debt:v1',
  euGasStorage: 'economic:eu-gas-storage:v1',
  eurostatCountryData: 'economic:eurostat-country-data:v1',
  eurostatHousePrices: 'economic:eurostat:house-prices:v1',
  eurostatGovDebtQ: 'economic:eurostat:gov-debt-q:v1',
  eurostatIndProd: 'economic:eurostat:industrial-production:v1',
  fearGreedIndex: 'market:fear-greed:v1',
  hyperliquidFlow: 'market:hyperliquid:flow:v1',
  gmxOpenInterest: 'market:gmx-open-interest:v1',
  crudeInventories: 'economic:crude-inventories:v1',
  natGasStorage: 'economic:nat-gas-storage:v1',
  ecbFxRates: 'economic:ecb-fx-rates:v1',
  cbrRates: 'economic:cbr-rates:v1',
  fxYoy: 'economic:fx:yoy:v1',
  sharedFxRates: 'shared:fx-rates:v1',
  euFsi: 'economic:fsi-eu:v1',
  shippingStress: 'supply_chain:shipping_stress:v1',
  socialVelocity: 'intelligence:social:reddit:v1',
  pizzint: 'intelligence:pizzint:seed:v1',
  diseaseOutbreaks: 'health:disease-outbreaks:v1',
  economicStress: 'economic:stress-index:v1',
  electricityPrices: 'energy:electricity:v1:index',
  jodiOil: 'energy:jodi-oil:v1:_countries',
  chokepointBaselines: 'energy:chokepoint-baselines:v1',
  portwatchChokepointsRef: 'portwatch:chokepoints:ref:v1',
  portwatchPortActivity: 'supply_chain:portwatch-ports:v1:_countries',
  oilStocksAnalysis: 'energy:oil-stocks-analysis:v1',
  lngVulnerability: 'energy:lng-vulnerability:v1',
  sprPolicies: 'energy:spr-policies:v1',
  pipelinesGas: 'energy:pipelines:gas:v1',
  pipelinesOil: 'energy:pipelines:oil:v1',
  storageFacilities: 'energy:storage-facilities:v1',
  fuelShortages: 'energy:fuel-shortages:v1',
  energyDisruptions: 'energy:disruptions:v1',
  energyCrisisPolicies: 'energy:crisis-policies:v1',
  aaiiSentiment: 'market:aaii-sentiment:v1',
  breadthHistory: 'market:breadth-history:v1',
  marketCorrelationSeries: 'market:correlation-series:v1',
});

const SLOW_KEY_NAMES = new Set([
  'chinaCorporateDisclosures', 'minerals',
  'sectors', 'etfFlows', 'wildfires', 'climateAnomalies', 'climateDisasters', 'co2Monitoring', 'oceanIce',
  'radiationWatch', 'thermalEscalation', 'crossSourceSignals',
  'crossStraitActivity',
  'naturalEvents',
  'cryptoQuotes', 'cryptoSectors', 'defiTokens', 'aiTokens', 'otherTokens',
  'gulfQuotes', 'stablecoinMarkets', 'unrestEvents', 'ucdpEvents',
  'techEvents',
  'securityAdvisories',
  'sanctionsPressure',
  'euGasStorage',
  'fearGreedIndex',
  'crudeInventories',
  'natGasStorage',
  'ecbFxRates',
  'diseaseOutbreaks',
  'economicStress',
  'pizzint',
  'oilStocksAnalysis',
  'lngVulnerability',
  'fuelShortages',
  'breadthHistory',
]);

const FAST_KEY_NAMES = new Set([
  'earthquakes', 'outages', 'serviceStatuses', 'ddosAttacks', 'trafficAnomalies', 'macroSignals', 'chokepoints',
  'marketQuotes', 'commodityQuotes', 'positiveGeoEvents', 'riskScores', 'insights', 'predictions',
  'iranEvents', 'temporalAnomalies', 'weatherAlerts', 'spending', 'theaterPosture', 'gdeltIntel', 'canadaAlerts',
  'shippingRates', 'shippingStress', 'socialVelocity',
]);

const ON_DEMAND_KEY_NAMES = new Set([
  'gridDisruptionClock',
  'ukmtoIncidents',
  'cyberThreats',
  // Read only when the Cyber Incidents layer is on; it is off by default everywhere.
  'cyberIncidents',
  // Panel-only GMX open-interest rows; the 24/7 Positioning panel fetches it per key.
  'gmxOpenInterest',
  'chinaPolicyEvents', 'chinaDecisionSignals',
  'bisDsr', 'bisPropertyResidential', 'bisPropertyCommercial',
  // One row of this feeds the Central Banks tab's policy-rate list, which BIS
  // cannot supply for Russia. On-demand rather than tiered: the tab fetches it
  // through the credential-less per-key URL when it renders, so the ~8KB never
  // rides a payload every visitor downloads.
  'cbrRates',
  'imfMacro', 'imfGrowth', 'imfLabor', 'imfExternal',
  'eurostatHousePrices', 'eurostatGovDebtQ', 'eurostatIndProd',
  'electricityPrices', 'jodiOil', 'chokepointBaselines',
  'portwatchChokepointsRef', 'portwatchPortActivity', 'sprPolicies',
  'energyDisruptions',
  // Oil/gas pipeline and storage registries. Previously slow-tier freight:
  // every visitor downloaded ~528 KB decoded even when the map layers were
  // off (full/happy defaults) and the panels were below the fold. Demand
  // comes from an enabled layer or a near-viewport energy panel (#7046).
  'pipelinesGas',
  'pipelinesOil',
  'storageFacilities',
  // Flights layer ships disabled on every variant, so this never rendered
  // from the fast payload for a default visitor.
  'flightDelays',
  // The minimum further FAST demotion needed by #7046. Both consumers are
  // demand-gated and read the credential-less per-key URL. Putting them in
  // SLOW would erase the energy-registry reduction; moving additional FAST
  // keys would add default-startup requests after the 20% target is met.
  'forecasts',
  'correlationCards',
  // Both back the opt-in FX panel (#6199). On-demand rather than tiered
  // because that panel ships disabled by default: neither payload should ride
  // a tier every visitor downloads to render a surface almost nobody has on.
  // NOTE: no apostrophes in this block. scripts/docs-stats.mjs scans these
  // Sets with a bare quote matcher, so one apostrophe in prose opens a phantom
  // string and gets registered as a duplicate key.
  'fxYoy', 'sharedFxRates',
  'marketCorrelationSeries',
  // Toronto's live road-restrictions snapshot is about 2 MB. Keep it off the
  // global FAST payload and fetch it only when the Canada-roads layer renders.
  'torontoRoads',
  // DriveBC is also too large for every visitor's startup payload.
  'bcOpen511',
  // The other two feeds behind the same map layer, moved off FAST in #6763.
  // Together they were 507,639 of the fast tier's 1,343,003 bytes — 37.8%, more
  // than marketQuotes — and a tier is not layer-gated, so every visitor on every
  // variant downloaded them, mobile included, where this layer ships disabled
  // and nothing ever rendered a byte of it.
  //
  // All five road sources are on-demand now, which is what lets the layer stay
  // off by default: with none of them tiered, a visitor who never enables
  // Canada roads pays nothing at all for them.
  'canadaRoads',
  'albertaRoads',
  'manitobaRoads',
  // IMD cyclone/port/coastal/marine products (#7005). On-demand: the weather
  // and natural layers fetch this key only when those layers are on, so it
  // never rides a payload every visitor downloads.
  'imdCycloneMarine',
  // FAA NMS airspace restrictions (TFRs, restricted/danger/prohibited areas),
  // ~1.5 MB. On-demand: fetched only when the NOTAM airspace layer is on.
  'notamAirspace',
  // The video each catalog YouTube channel has live now (#8545), fetched by the
  // live video players at play intent and only for slots that list a channel.
  // The get-bootstrap-data RPC also serves any registered key by name, so the
  // payload stays minimal: channel id to video id and timestamps, no titles,
  // enforced by validateResolvedPayload in scripts/seed-live-video-resolved.mjs.
  'liveVideoResolved',
  // Legacy ODP bootstrap/widget contract. The dashboard uses the source-dated
  // movement RPC; retain this on-demand key until legacy clients migrate.
  'crossBorderArrivals',
  // IDMC internal displacement events (#9014), about 2.5 MB, read by the
  // displacement panel and map layer only when they are open.
  'idmcIduDisplacement',
]);

// On-demand keys that rode the slow tier until they moved out of the payload
// every visitor downloads. Every reader is a panel that ships disabled on the
// full variant, so a default full visitor rendered none of these yet downloaded
// about 580 KB decoded of them, close to half the slow tier. Each panel fetches
// its key through the public per-key URL when it renders. None is read by the
// published CLI, which loads only the two tiers. Being slow-tier sized, they
// still combine with tiered keys in one multi-key read (isMultiKeyReadableKey).
const SLOW_SIZED_ON_DEMAND_KEY_NAMES = new Set([
  'bisPolicy', 'bisExchange', 'bisCredit',
  'chinaMacro', 'chinaReleaseCalendar',
  'giving',
  'climateNews',
  'techReadiness', 'progressData', 'renewableEnergy',
  'customsRevenue',
  'consumerPricesOverview', 'consumerPricesCategories', 'consumerPricesMovers', 'consumerPricesSpread',
  'groceryBasket', 'bigmac', 'fuelPrices', 'faoFoodPriceIndex',
  'nationalDebt', 'eurostatCountryData',
  'hyperliquidFlow',
  'euFsi',
  'energyCrisisPolicies',
  'aaiiSentiment',
]);

/**
 * The one tiered key that ALSO has its own credential-less public URL,
 * `?keys=weatherAlerts&public=1` (#5386).
 *
 * Every other single-key public URL is drawn from the on-demand tier, so
 * `bootstrapTierKeyNames('on-demand')` is the shared allowlist. weatherAlerts is
 * the exception: it rides the fast tier, but the map embed fetches it directly
 * (src/services/weather.ts) and that read needs a CDN entry of its own so the
 * BARE `?keys=weatherAlerts` URL — which credentialed callers also use — can
 * stay no-store. Exported so the handler's allowlist (api/bootstrap.js) and the
 * client's credential-less-read guard (src/services/wm-session.ts) name the same
 * key instead of hardcoding it twice.
 */
export const PUBLIC_WEATHER_BOOTSTRAP_KEY = 'weatherAlerts';

/**
 * The slow-tier UCDP dashboard projection key that ALSO has its own
 * credential-less public URL, `?keys=ucdpEvents&public=1` (#12508).
 *
 * `ucdpEvents` stays in the slow tier so initial boot and the published CLI
 * receive it in `?tier=slow&public=1`. Giving it a single-key public URL lets
 * dashboard refreshes re-read the compact projection (`conflict:ucdp-events-bootstrap:v1`)
 * behind the 2h slow CDN shield after `getHydratedData('ucdpEvents')` drains,
 * instead of falling back to the uncached 1.5 MB `list-ucdp-events` RPC every
 * 15 minutes when the `ucdpEvents` map layer is off.
 */
export const PUBLIC_UCDP_BOOTSTRAP_KEY = 'ucdpEvents';

function tierForKey(name) {
  if (FAST_KEY_NAMES.has(name)) return 'fast';
  if (SLOW_KEY_NAMES.has(name)) return 'slow';
  if (ON_DEMAND_KEY_NAMES.has(name) || SLOW_SIZED_ON_DEMAND_KEY_NAMES.has(name)) return 'on-demand';
  throw new Error(`Bootstrap cache key "${name}" has no tier assignment`);
}

export const BOOTSTRAP_TIERS = Object.freeze(Object.fromEntries(
  Object.keys(BOOTSTRAP_CACHE_KEYS).map((name) => [name, tierForKey(name)]),
));

/**
 * Whether a key may share one multi-key read with others. A combined read must
 * cost at most the fast and slow tiers together: tiered keys and the on-demand
 * keys that moved out of the slow tier qualify; the other on-demand keys run to
 * megabytes each and go alone.
 */
export function isMultiKeyReadableKey(name) {
  const tier = BOOTSTRAP_TIERS[name];
  return tier === 'fast' || tier === 'slow' || SLOW_SIZED_ON_DEMAND_KEY_NAMES.has(name);
}

/** Return registered logical names in canonical response insertion order. */
export function bootstrapTierKeyNames(tier, { iranEventsEnabled = true } = {}) {
  if (tier !== 'fast' && tier !== 'slow' && tier !== 'on-demand') {
    throw new TypeError(`Unknown bootstrap tier: ${tier}`);
  }
  return Object.keys(BOOTSTRAP_CACHE_KEYS).filter((name) => (
    BOOTSTRAP_TIERS[name] === tier && (iranEventsEnabled || name !== 'iranEvents')
  ));
}

/** Return a mutable runtime registry with the Iran sunset gate applied. */
export function resolveBootstrapRegistry({ iranEventsEnabled = true } = {}) {
  const cacheKeys = { ...BOOTSTRAP_CACHE_KEYS };
  const tiers = { ...BOOTSTRAP_TIERS };
  if (!iranEventsEnabled) {
    delete cacheKeys.iranEvents;
    delete tiers.iranEvents;
  }
  return { cacheKeys, tiers };
}

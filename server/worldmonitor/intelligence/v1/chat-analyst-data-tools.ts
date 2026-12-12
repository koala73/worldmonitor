/**
 * The World Monitor data tools WM Analyst's data router can pick (#12102).
 *
 * The phrase lists in chat-analyst-datasets.ts reached 35 of 75 questions the
 * dashboard can answer. A model that reads one line per tool reached 67. This
 * module is that list: one entry per tool, under the name the MCP server gives
 * it, with the line the router reads and the blocks a pick loads.
 *
 * A pick names a tool and, where the tool holds several datasets, which of
 * them. It carries nothing else. The MCP tools' own filter arguments (country,
 * symbols, limit) emptied whole answers when a model chose them, so each
 * renderer reads the full payload and picks its rows from the question: the
 * places it names first, then its other words.
 *
 * The blocks read the same seeded Redis keys the MCP tools read, through the
 * dataset loader, so a failed read gets the loader's "did not load" notice.
 * `api/mcp/dispatch.ts` is not imported: with it the chat-analyst edge bundle
 * passes the 1 MiB ceiling. tests/chat-analyst-data-router.test.mts checks each
 * key against the MCP registry and the health registry instead.
 *
 * Every string that reaches a block goes through `clean`
 * (`sanitizeForPromptLine`): each payload carries third-party text.
 */
import {
  DATASET_BY_ID,
  isRow,
  type AnalystDatasetId,
  type DatasetBlockDefinition,
} from './chat-analyst-datasets';
import {
  buildAirQuality,
  buildCapitalFlows,
  buildClimateAnomalies,
  buildCycloneBulletins,
  buildFearGreed,
  buildFreightRates,
  buildPolicyRates,
  buildReservoirLevels,
  buildWeatherAlerts,
  fitRows,
} from './chat-analyst-data-tool-builders';
import {
  buildCountryMacro,
  buildCrossBorderArrivals,
  buildGovernmentDebt,
  buildRadiation,
  buildRedditPosts,
  buildTechEvents,
  buildTemporalAnomalies,
} from './chat-analyst-data-tool-builders-more';
import {
  CHOKEPOINT_DEPENDENCIES,
  CONSUMER_PRICES,
  ENERGY_SHOCK,
  FOOD_STOCKS,
  GOLD_MARKET,
  GOOD_NEWS,
  HOTSPOT_ESCALATION,
  KEYWORD_SPIKES,
  MINERAL_PRODUCTION,
  OIL_TRADE,
  TARIFFS,
  buildChokepointDependencies,
  buildConsumerPrices,
  buildEnergyShock,
  buildFoodStocks,
  buildGoldMarket,
  buildGoodNews,
  buildHotspotEscalation,
  buildKeywordSpikes,
  buildMineralProduction,
  buildOilTrade,
  buildTariffs,
  computeEnergyShock,
  computeKeywordSpikes,
} from './chat-analyst-data-tool-builders-rpc';
import {
  CO2_MONITORING,
  FUEL_PRICES,
  HORMUZ_MONITOR,
  OCEAN_ICE,
  SUPPLY_CHAIN_PRESSURE,
  buildCo2Monitoring,
  buildFuelPrices,
  buildHormuzMonitor,
  buildOceanIce,
  buildSupplyChainPressure,
} from './chat-analyst-data-tool-builders-seeded';

export {
  buildAirQuality,
  buildCapitalFlows,
  buildClimateAnomalies,
  buildCountryMacro,
  buildCrossBorderArrivals,
  buildCycloneBulletins,
  buildFearGreed,
  buildFreightRates,
  buildGovernmentDebt,
  buildPolicyRates,
  buildRadiation,
  buildRedditPosts,
  buildReservoirLevels,
  buildTechEvents,
  buildTemporalAnomalies,
  buildWeatherAlerts,
  fitRows,
  buildChokepointDependencies,
  buildConsumerPrices,
  buildEnergyShock,
  buildFoodStocks,
  buildGoldMarket,
  buildGoodNews,
  buildHotspotEscalation,
  buildKeywordSpikes,
  buildMineralProduction,
  buildOilTrade,
  buildTariffs,
  computeEnergyShock,
  computeKeywordSpikes,
  buildCo2Monitoring,
  buildFuelPrices,
  buildHormuzMonitor,
  buildOceanIce,
  buildSupplyChainPressure,
};

// ── Blocks only the router loads ─────────────────────────────────────────────

const WEATHER_ALERTS: DatasetBlockDefinition = {
  id: 'weatherAlerts',
  label: 'WeatherAlerts',
  title: 'Weather Alerts',
  panels: [],
  layers: ['weather'],
  keys: () => ['weather:alerts:v1'],
  build: ([data], input) => buildWeatherAlerts(data, input),
};

const CLIMATE_ANOMALIES: DatasetBlockDefinition = {
  id: 'climateAnomalies',
  label: 'Climate',
  title: 'Climate Anomalies',
  panels: ['climate'],
  layers: ['climate'],
  keys: () => ['climate:anomalies:v2'],
  build: ([data], input) => buildClimateAnomalies(data, input),
};

const AIR_QUALITY: DatasetBlockDefinition = {
  id: 'airQuality',
  label: 'AirQuality',
  title: 'Air Quality',
  panels: [],
  layers: [],
  keys: () => ['health:air-quality:v1'],
  build: ([data], input) => buildAirQuality(data, input),
};

const RESERVOIR_LEVELS: DatasetBlockDefinition = {
  id: 'reservoirLevels',
  label: 'Reservoirs',
  title: 'Reservoir Levels',
  panels: ['reservoir-levels'],
  layers: ['reservoirLevels'],
  keys: () => ['climate:reservoir-levels:v1'],
  build: ([data], input) => buildReservoirLevels(data, input),
};

const CYCLONE_BULLETINS: DatasetBlockDefinition = {
  id: 'cycloneBulletins',
  label: 'MarineBulletins',
  title: 'India Cyclone and Marine Bulletins',
  panels: [],
  layers: ['weather'],
  keys: () => ['weather:imd-cyclone-marine:v1'],
  build: ([data], input) => buildCycloneBulletins(data, input),
};

const FREIGHT_RATES: DatasetBlockDefinition = {
  id: 'freightRates',
  label: 'Freight',
  title: 'Freight Rates',
  panels: ['supply-chain'],
  layers: [],
  keys: () => ['supply_chain:shipping:v2', 'supply_chain:shipping_stress:v1'],
  parts: ['freight-rate indices', 'listed shipping equities'],
  build: ([rates, stress], input) => buildFreightRates(rates, stress, input),
};

const CAPITAL_FLOWS: DatasetBlockDefinition = {
  id: 'capitalFlows',
  label: 'CapitalFlows',
  title: 'Capital Flows',
  panels: [],
  layers: [],
  keys: () => ['economic:capital-flows:v1'],
  build: ([data], input) => buildCapitalFlows(data, input),
};

const POLICY_RATES: DatasetBlockDefinition = {
  id: 'policyRates',
  label: 'PolicyRates',
  title: 'Central Bank Policy Rates',
  panels: ['centralbanks'],
  layers: [],
  keys: () => ['economic:bis:policy:v1'],
  build: ([data], input) => buildPolicyRates(data, input),
};

const FEAR_GREED: DatasetBlockDefinition = {
  id: 'fearGreed',
  label: 'FearGreed',
  title: 'Fear & Greed',
  panels: ['fear-greed'],
  layers: [],
  keys: () => ['market:fear-greed:v1'],
  build: ([data], input) => buildFearGreed(data, input),
};

const GOVERNMENT_DEBT: DatasetBlockDefinition = {
  id: 'governmentDebt',
  label: 'GovernmentDebt',
  title: 'Government Debt',
  panels: ['national-debt'],
  layers: [],
  keys: () => ['economic:national-debt:v1'],
  build: ([data], input) => buildGovernmentDebt(data, input),
};

const COUNTRY_MACRO: DatasetBlockDefinition = {
  id: 'countryMacro',
  label: 'CountryMacro',
  title: 'Country Macro Indicators',
  panels: [],
  layers: [],
  keys: () => ['economic:imf:macro:v2', 'economic:imf:growth:v1', 'economic:imf:labor:v1'],
  parts: ['inflation and current account', 'GDP growth', 'unemployment'],
  build: ([macro, growth, labor], input) => buildCountryMacro(macro, growth, labor, input),
};

const REDDIT_POSTS: DatasetBlockDefinition = {
  id: 'redditPosts',
  label: 'Reddit',
  title: 'Reddit Top Posts',
  panels: ['social-velocity'],
  layers: [],
  keys: () => ['intelligence:social:reddit:v1'],
  build: ([data], input) => buildRedditPosts(data, input),
};

const TECH_EVENTS: DatasetBlockDefinition = {
  id: 'techEvents',
  label: 'TechEvents',
  title: 'Tech Events',
  panels: ['events'],
  layers: ['techEvents'],
  keys: () => ['research:tech-events-bootstrap:v1'],
  build: ([data], input) => buildTechEvents(data, input),
};

const CROSS_BORDER_ARRIVALS: DatasetBlockDefinition = {
  id: 'crossBorderArrivals',
  label: 'BorderCrossings',
  title: 'Cross-Border Displacement',
  panels: ['displacement'],
  layers: ['displacement'],
  keys: () => ['displacement:cross-border:v1'],
  build: ([data], input) => buildCrossBorderArrivals(data, input),
};

const RADIATION: DatasetBlockDefinition = {
  id: 'radiation',
  label: 'Radiation',
  title: 'Radiation Readings',
  panels: ['radiation-watch'],
  layers: ['radiationWatch'],
  keys: () => ['radiation:observations:v1'],
  build: ([data], input) => buildRadiation(data, input),
};

const TEMPORAL_ANOMALIES: DatasetBlockDefinition = {
  id: 'temporalAnomalies',
  label: 'Anomalies',
  title: 'Activity Anomalies',
  panels: [],
  layers: [],
  keys: () => ['temporal:anomalies:v1'],
  build: ([data], input) => buildTemporalAnomalies(data, input),
};

// ── The tool table ───────────────────────────────────────────────────────────

export interface AnalystDataTool {
  /** The MCP tool that serves this data: the name the router, the battery and the registry share. */
  tool: string;
  /** One line written for the router. The MCP description is written for a different reader. */
  catalog: string;
  /**
   * The blocks a pick can load, by the dataset name the router passes. A tool
   * with one entry has no choice to make; a pick that names none loads them all.
   */
  datasets: Readonly<Record<string, DatasetBlockDefinition>>;
}

/** A hand-built builder from chat-analyst-datasets.ts: the router reuses it as it is. */
function existing(id: AnalystDatasetId): DatasetBlockDefinition {
  return DATASET_BY_ID.get(id)!;
}

export const ANALYST_DATA_TOOLS: readonly AnalystDataTool[] = [
  {
    tool: 'get_natural_disasters',
    catalog: 'Earthquakes of magnitude 4.5+ in the past week, satellite fire detections and wildfires, and open natural events: tropical storms, cyclones, typhoons, volcanoes, floods, droughts',
    datasets: { earthquakes: existing('earthquakes'), wildfires: existing('wildfires'), events: existing('naturalEvents') },
  },
  {
    tool: 'get_climate_data',
    catalog: 'Weather alerts in force (US National Weather Service, Canada, other national services: storm, flood, wind, heat, snow warnings), weekly temperature and rainfall anomalies by region, atmospheric CO2, methane and nitrous oxide levels, and Arctic sea ice, global sea level, ocean heat and sea surface temperature',
    datasets: { weather_alerts: WEATHER_ALERTS, temperature_anomalies: CLIMATE_ANOMALIES, 'co2-monitoring': CO2_MONITORING, 'ocean-ice': OCEAN_ICE },
  },
  {
    tool: 'get_imd_cyclone_marine',
    catalog: 'India Meteorological Department sea and coastal bulletins: depression and cyclone warnings, wind, sea state and port signals for the Bay of Bengal, the Arabian Sea and India\'s coasts',
    datasets: { bulletins: CYCLONE_BULLETINS },
  },
  {
    tool: 'get_reservoir_levels',
    catalog: 'Water levels of about 50 strategic reservoirs and dams (Nile, Tigris-Euphrates, Mekong, Colorado and others) from satellite altimetry: low, falling or record levels',
    datasets: { levels: RESERVOIR_LEVELS },
  },
  {
    tool: 'get_health_signals',
    catalog: 'Disease outbreak reports (cholera, Ebola, mpox, measles and others) and air quality: PM2.5 and AQI readings by monitoring station and country',
    datasets: { outbreaks: existing('diseaseOutbreaks'), air_quality: AIR_QUALITY },
  },
  {
    tool: 'get_military_posture',
    catalog: 'Military aircraft and naval vessels seen per watched theater (Iran, Taiwan Strait, Baltic, Black Sea, Korea, South China Sea, Eastern Mediterranean, Israel/Gaza, Red Sea), posture level, surges, and aircraft types such as tankers and AWACS',
    datasets: { posture: existing('militaryPosture') },
  },
  {
    tool: 'get_chokepoint_status',
    catalog: 'Daily vessel transit counts against baseline, oil flow and disruption status for shipping chokepoints: Suez, Red Sea/Bab el-Mandeb, Hormuz, Panama, Malacca, Bosphorus and others. Not ships crossing dark or sanctioned ships',
    datasets: { transits: existing('chokepoints') },
  },
  {
    tool: 'get_supply_chain_data',
    catalog: 'Strait of Hormuz ship monitor: ships crossing in the last 24 hours, ships crossing dark with AIS off, sanctioned ships, oil leaving the Gulf through the strait and the Fujairah bypass. Shipping freight rates: Baltic Dry Index (BDI) and its ship-size indices, Shanghai container freight indices (SCFI, CCFI), US freight indices, and listed shipping equities. The New York Fed Global Supply Chain Pressure Index',
    datasets: { freight_rates: FREIGHT_RATES, gscpi: SUPPLY_CHAIN_PRESSURE, hormuz_monitor: HORMUZ_MONITOR },
  },
  {
    tool: 'get_cyber_threats',
    catalog: 'Cyber threat indicators: malware families, command-and-control servers, phishing and malicious hosts, by severity, type and hosting country',
    datasets: { threats: existing('cyberThreats') },
  },
  {
    tool: 'get_infrastructure_status',
    catalog: 'Internet outages and shutdowns by country, traffic anomalies, and DDoS attack activity',
    datasets: { outages: existing('internetOutages') },
  },
  {
    tool: 'get_sanctions_data',
    catalog: 'Sanctions: countries under the most designations, and new OFAC and other list additions and removals',
    datasets: { sanctions: existing('sanctions') },
  },
  {
    tool: 'get_displacement_data',
    catalog: 'Refugees, asylum seekers and internally displaced people by country of origin and host country',
    datasets: { displacement: existing('displacement') },
  },
  {
    tool: 'get_aviation_status',
    catalog: 'Airport delays, ground stops and closures at about 85 major airports worldwide, by airport code and severity',
    datasets: { delays: existing('aviationDelays') },
  },
  {
    tool: 'get_focal_points',
    catalog: 'Focal points and hotspots to watch: places where news, military, protest and other signals converge right now',
    datasets: { focal_points: existing('focalPoints') },
  },
  {
    tool: 'get_fred_series',
    catalog: 'United States macro series only: CPI inflation, unemployment rate, Fed funds rate, 10-year Treasury yield, yield curve, GDP',
    datasets: { us_macro: existing('macroSeries') },
  },
  {
    tool: 'get_economic_data',
    catalog: 'Central-bank policy interest rates and whether a bank changed its rate: Federal Reserve, ECB, Bank of England, Bank of Japan, People\'s Bank of China, Reserve Bank of India, Bank of Korea, Bank of Canada, Swiss National Bank, Australia, Brazil; and retail petrol and diesel pump prices by country',
    datasets: { policy_rates: POLICY_RATES, 'fuel-prices': FUEL_PRICES },
  },
  {
    tool: 'get_capital_flows',
    catalog: 'Cross-border capital flows by country: foreign inflows, residents\' outflows, capital flight, sudden stops and surges, foreign holdings of a country\'s securities',
    datasets: { flows: CAPITAL_FLOWS },
  },
  {
    tool: 'get_market_data',
    catalog: 'The Fear & Greed index and the market sentiment readings behind it: VIX, market breadth, credit spreads, the AAII investor survey. No stock, index, commodity, currency or crypto prices',
    datasets: { fear_greed: FEAR_GREED },
  },
  {
    tool: 'get_price_and_debt_indicators',
    catalog: 'Government debt by country: debt as a share of GDP, the debt total, and which countries are most indebted',
    datasets: { government_debt: GOVERNMENT_DEBT },
  },
  {
    tool: 'get_country_macro',
    catalog: 'Annual macro indicators for any country from the IMF: inflation, real GDP growth, unemployment, current account, GDP per person. Use it for every country except United States monthly series',
    datasets: { indicators: COUNTRY_MACRO },
  },
  {
    tool: 'get_cross_border_arrivals',
    catalog: 'People crossing borders in refugee situations (Sudan, South Sudan, DR Congo, Myanmar, Syria, Afghanistan, Sahel, Mediterranean routes): how many have arrived in each host country and recent changes',
    datasets: { situations: CROSS_BORDER_ARRIVALS },
  },
  {
    tool: 'get_social_velocity',
    catalog: 'What is trending on Reddit: the top rising posts on r/worldnews and r/geopolitics',
    datasets: { reddit: REDDIT_POSTS },
  },
  {
    tool: 'get_research_signals',
    catalog: 'Upcoming technology conferences and company earnings dates',
    datasets: { tech_events: TECH_EVENTS },
  },
  {
    tool: 'get_radiation_data',
    catalog: 'Radiation dose-rate readings at monitoring sites, against each site\'s baseline',
    datasets: { readings: RADIATION },
  },
  {
    tool: 'get_food_stocks',
    catalog: 'World grain and oilseed stocks from USDA estimates: ending stocks, stocks-to-use, production and consumption of wheat, corn, rice, soybeans, barley and palm oil. World totals only',
    datasets: { world_balance: FOOD_STOCKS },
  },
  {
    tool: 'get_mineral_production',
    catalog: 'Which countries mine and refine critical minerals, with output and world share: cobalt, lithium, nickel, copper, rare earths, graphite, tungsten, gallium, helium, aluminum, bauxite, alumina',
    datasets: { producers: MINERAL_PRODUCTION },
  },
  {
    tool: 'get_gold_intelligence',
    catalog: 'Gold market figures only: the gold price and its change, central-bank gold reserves and buying, the largest gold fund\'s holdings, and futures positioning. Not why gold behaves as it does',
    datasets: { gold: GOLD_MARKET },
  },
  {
    tool: 'get_consumer_prices',
    catalog: 'Food and grocery prices: supermarket shelf prices and a basket index for the United Arab Emirates, and the FAO world food price index (cereals, vegetable oils, meat, dairy, sugar). Use it for any question about food prices, in any country',
    datasets: { food_prices: CONSUMER_PRICES },
  },
  {
    tool: 'get_tariff_averages',
    catalog: 'Import tariff rates: the average tariff a country applies to imports, by year, for about 165 countries, and the effective United States tariff rate. Use it for any question about a tariff rate',
    datasets: { tariffs: TARIFFS },
  },
  {
    tool: 'get_oil_trade_series',
    catalog: 'Oil trade volumes by country in barrels a day: how much crude a country imports, exports, produces and refines, its fuel demand, and which exporters supply it. No inventories, stockpiles or strategic reserves, and no prices',
    datasets: { oil_trade: OIL_TRADE },
  },
  {
    tool: 'get_chokepoint_dependencies',
    catalog: 'Which countries depend on a named chokepoint for their imports, and for which commodities (Malacca, Hormuz, Suez, Bab el-Mandeb, Panama, Bosphorus, Gibraltar, Taiwan Strait, Cape of Good Hope). Not live ship traffic',
    datasets: { dependencies: CHOKEPOINT_DEPENDENCIES },
  },
  {
    tool: 'get_conflict_events',
    catalog: 'Armed conflict deaths and events recorded by the Uppsala Conflict Data Program: how many were killed, events per month, which countries are at war, the newest recorded clashes',
    datasets: { events: existing('conflictEvents') },
  },
  {
    tool: 'get_positive_events',
    catalog: 'Good news: positive, uplifting, science and nature headlines from good-news publishers',
    datasets: { good_news: GOOD_NEWS },
  },
  {
    tool: 'get_hotspot_escalation',
    catalog: 'Escalation level, 1 to 5, of 29 watched geopolitical hotspots such as Tehran, Taipei, Kyiv and the Sahel: which are most escalated and what drives each level',
    datasets: { levels: HOTSPOT_ESCALATION },
  },
  {
    tool: 'get_keyword_spikes',
    catalog: 'Which words and names are spiking in news headlines right now: terms in far more stories in the last 2 hours than usual',
    datasets: { spikes: KEYWORD_SPIKES },
  },
  {
    tool: 'compute_energy_shock',
    catalog: 'What-if scenario: how a closure of Hormuz, Malacca, Suez or Bab el-Mandeb would hit one named country\'s oil, fuel and gas supply, and how long its stocks would last',
    datasets: { scenario: ENERGY_SHOCK },
  },
  // Kept last. With twelve tools listed after it, the routing model added it to "Are there more US tankers and AWACS
  // in the air than usual?" in 8 of 8 runs and once picked it alone, and its worldwide flight count was then given as
  // the answer. Listed last, as it was before those twelve, that question picks military posture alone.
  {
    tool: 'get_temporal_anomalies',
    catalog: 'Whether worldwide activity is unusual against its normal baseline right now: news volume, military flights, vessel counts, vessel tracking gaps, fire detections',
    datasets: { anomalies: TEMPORAL_ANOMALIES },
  },
];

const TOOL_BY_NAME = new Map(ANALYST_DATA_TOOLS.map((t) => [t.tool, t]));

/** One router pick: a tool and the datasets of it the question needs. */
export interface DataToolPick {
  tool: string;
  datasets: readonly string[];
}

/** A router may pick this many tools. */
export const MAX_DATA_TOOL_PICKS = 3;

/**
 * The picks in a router reply, or null when the reply is not the JSON object
 * asked for. A tool or dataset that is not in the table is dropped: the reply
 * is model output, and only names from the table may choose a block.
 */
export function parseDataToolPicks(reply: unknown): DataToolPick[] | null {
  let parsed = reply;
  if (typeof reply === 'string') {
    const start = reply.indexOf('{');
    const end = reply.lastIndexOf('}');
    if (start < 0 || end <= start) return null;
    try {
      parsed = JSON.parse(reply.slice(start, end + 1));
    } catch {
      return null;
    }
  }
  if (!isRow(parsed) || !Array.isArray(parsed.tools)) return null;
  // A tool maps to the datasets named for it, or to null for all of them.
  const picks = new Map<string, Set<string> | null>();
  for (const item of parsed.tools) {
    const tool = isRow(item) && typeof item.name === 'string' ? TOOL_BY_NAME.get(item.name.trim()) : undefined;
    if (!tool) continue;
    const named = isRow(item) && Array.isArray(item.datasets) ? item.datasets : [];
    const valid = named.flatMap((name) => (typeof name === 'string' && Object.prototype.hasOwnProperty.call(tool.datasets, name.trim()) ? [name.trim()] : []));
    // Names were given and none is this tool's: load nothing for it, not every dataset it has.
    if (named.length > 0 && valid.length === 0 && Object.keys(tool.datasets).length > 1) continue;
    const earlier = picks.get(tool.tool);
    // A pick of every dataset stays one when the reply names the tool again with a single dataset.
    if (valid.length === 0 || earlier === null) {
      picks.set(tool.tool, null);
      continue;
    }
    const datasets = earlier ?? new Set<string>();
    for (const name of valid) datasets.add(name);
    picks.set(tool.tool, datasets);
  }
  return [...picks.entries()].slice(0, MAX_DATA_TOOL_PICKS).map(([tool, datasets]) => ({ tool, datasets: datasets ? [...datasets] : [] }));
}

/**
 * The blocks the picks load, each once: the first block of every pick, in pick
 * order, then the second of every pick, and so on. The router keeps only the
 * first few, and a tool picked with no dataset named loads all of its
 * datasets: in pick order alone, a four-dataset tool took every slot from the
 * tools picked after it.
 */
export function pickedBlockDefinitions(picks: readonly DataToolPick[]): DatasetBlockDefinition[] {
  const perPick = picks.flatMap((pick) => {
    const tool = TOOL_BY_NAME.get(pick.tool);
    if (!tool) return [];
    const names = pick.datasets.length ? pick.datasets : Object.keys(tool.datasets);
    return [names.flatMap((name) => (Object.prototype.hasOwnProperty.call(tool.datasets, name) ? [tool.datasets[name]!] : []))];
  });
  const defs = new Map<string, DatasetBlockDefinition>();
  for (let round = 0; perPick.some((list) => round < list.length); round += 1) {
    for (const list of perPick) {
      const def = list[round];
      if (def && !defs.has(def.id)) defs.set(def.id, def);
    }
  }
  return [...defs.values()];
}

/** The tool list the router reads: one line per tool, with its dataset names when it has a choice. */
export function dataToolCatalog(): string {
  return ANALYST_DATA_TOOLS.map((t) => {
    const names = Object.keys(t.datasets);
    return `${t.tool}: ${t.catalog}${names.length > 1 ? ` | datasets: ${names.join(', ')}` : ''}`;
  }).join('\n');
}

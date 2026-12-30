import type { PanelConfig, MapLayers, DataSourceId } from '@/types';
import type { PanelCategoryKey } from './panel-category-keys';
import { SITE_VARIANT } from './variant';
// boundary-ignore: isDesktopRuntime is a pure env probe with no service dependencies
import { isDesktopRuntime } from '@/services/runtime';
// boundary-ignore: getSecretState is a pure env/keychain probe with no service dependencies
import { getSecretState } from '@/services/runtime-config';
// boundary-ignore: isEntitled is a pure state check with no side effects
import { isEntitled } from '@/services/entitlements';

const _desktop = isDesktopRuntime();

// Iran-events domain sunset (war ended 2026-07). Default OFF: iranAttacks is
// disabled in every variant default so DEFAULT_MAP_LAYERS agrees with the gated
// layer registry (getAllowedLayerKeys strips it). Guarded so node:test — where
// import.meta.env is undefined — resolves it OFF at module load. See
// map-layer-definitions.ts and tests/browser-bundle-secret-guard (allowlist).
const IRAN_ATTACKS_ENABLED = typeof window !== 'undefined' && import.meta.env.VITE_ENABLE_IRAN_ATTACKS === 'true';

// Live News and Live Webcams embed YouTube and third-party HLS streams. A
// self-hosted build sets VITE_LIVE_MEDIA_PANELS_ENABLED=false to ship them off
// by default (#11477); visitors can still turn them on in Settings.
const LIVE_MEDIA_PANELS_ENABLED = typeof import.meta.env === 'undefined'
  || import.meta.env.VITE_LIVE_MEDIA_PANELS_ENABLED !== 'false';

// ============================================
// FULL VARIANT (Geopolitical)
// ============================================
// Panel order matters! First panels appear at top of grid.
// First-visit starter layout (#11543): readable news, AI insights, country risk,
// markets, and commodities lead above the fold; live video is demoted below
// headlines; specialist trackers and correlation panels are opt-in (one click
// away via "+ Add panels" / Settings and enabled by Mission presets).
const FULL_PANELS: Record<string, PanelConfig> = {
  map: { name: 'Global Map', enabled: true, priority: 1 },
  // Starter Row 1-2: core news, AI synthesis, country risk, markets
  politics: { name: 'World News', enabled: true, priority: 1 },
  insights: { name: 'AI Insights', enabled: true, priority: 1 },
  cii: { name: 'Country Instability', enabled: true, priority: 1, ...(_desktop && { premium: 'enhanced' as const }) },
  markets: { name: 'Markets', enabled: true, priority: 1 },
  // Core regional feeds, commodities/energy, risk, and supply chain
  us: { name: 'United States', enabled: true, priority: 1 },
  europe: { name: 'Europe', enabled: true, priority: 1 },
  middleeast: { name: 'Middle East', enabled: true, priority: 1 },
  asia: { name: 'Asia-Pacific', enabled: true, priority: 1 },
  commodities: { name: 'Metals & Materials', enabled: true, priority: 1 },
  'energy-complex': { name: 'Energy Complex', enabled: true, priority: 1 },
  'strategic-risk': { name: 'Strategic Risk Overview', enabled: true, priority: 1, ...(_desktop && { premium: 'enhanced' as const }) },
  'supply-chain': { name: 'Supply Chain', enabled: true, priority: 1, ...(_desktop && { premium: 'enhanced' as const }) },
  polymarket: { name: 'Predictions', enabled: true, priority: 1 },
  // Live video demoted below readable headlines and core market/risk panels
  'live-news': { name: 'Live News', enabled: LIVE_MEDIA_PANELS_ENABLED, priority: 1 },
  // Selective Pro-locked teasers (2 slots instead of 15 scattered across the grid)
  'latest-brief': { name: 'Latest Brief', enabled: true, priority: 1, premium: 'locked' as const },
  'stock-analysis': { name: 'Stock Analysis', enabled: true, priority: 1, premium: 'locked' as const },
  // Opt-in panels: available in "+ Add panels" / Settings and Mission presets
  'live-webcams': { name: 'Live Webcams', enabled: false, priority: 1 },
  'windy-webcams': { name: 'Windy Live Webcam', enabled: false, priority: 2 },
  'threat-timeline': { name: 'Threat Timeline', enabled: false, priority: 1 },
  'strategic-posture': { name: 'AI Strategic Posture', enabled: false, priority: 1 },
  forecast: { name: 'AI Forecasts', enabled: false, priority: 1, ...(_desktop && { premium: 'locked' as const }) }, // trial: unlocked on web, locked on desktop
  'investigation-war-room': { name: 'Investigation War Room', enabled: false, priority: 2 },
  intel: { name: 'Intel Feed', enabled: false, priority: 1 },
  'gdelt-intel': { name: 'Live Intelligence', enabled: false, priority: 1, ...(_desktop && { premium: 'enhanced' as const }) },
  cascade: { name: 'Infrastructure Cascade', enabled: false, priority: 1 },
  'military-correlation': { name: 'Force Posture', enabled: false, priority: 2 },
  'escalation-correlation': { name: 'Escalation Monitor', enabled: false, priority: 2 },
  'economic-correlation': { name: 'Economic Warfare', enabled: false, priority: 2 },
  'disaster-correlation': { name: 'Disaster Cascade', enabled: false, priority: 2 },
  africa: { name: 'Africa', enabled: false, priority: 1 },
  latam: { name: 'Latin America', enabled: false, priority: 1 },
  energy: { name: 'Energy & Resources', enabled: false, priority: 1 },
  gov: { name: 'Government', enabled: false, priority: 1 },
  thinktanks: { name: 'Think Tanks', enabled: false, priority: 1 },
  'oil-inventories': { name: 'Oil Inventories', enabled: false, priority: 60 },
  'stock-backtest': { name: 'Backtesting', enabled: false, priority: 1, premium: 'locked' as const },
  'daily-market-brief': { name: 'Daily Market Brief', enabled: false, priority: 1, premium: 'locked' as const },
  'chat-analyst': { name: 'WM Analyst', enabled: false, priority: 1, premium: 'locked' as const },
  economic: { name: 'Macro Stress', enabled: false, priority: 1 },
  'global-procurement': { name: 'Global Procurement', enabled: false, priority: 1, premium: 'locked' as const },
  'trade-policy': { name: 'Trade Policy', enabled: false, priority: 1, premium: 'locked' as const },
  'china-corridors': { name: 'China Logistics Corridors', enabled: false, priority: 1 },
  'china-activity-nowcast': { name: 'China Activity Nowcast', enabled: false, priority: 1 },
  finance: { name: 'Financial', enabled: false, priority: 1 },
  tech: { name: 'Technology', enabled: false, priority: 2 },
  crypto: { name: 'Crypto', enabled: false, priority: 2 },
  heatmap: { name: 'Sector Heatmap', enabled: false, priority: 2 },
  ai: { name: 'AI/ML', enabled: false, priority: 2 },
  layoffs: { name: 'Layoffs Tracker', enabled: false, priority: 2 },
  // Opt-in news panel (2026-10-17 audit); its feeds also widen /verify claim search.
  science: { name: 'Science', enabled: false, priority: 2 },
  monitors: { name: 'My Monitors', enabled: false, priority: 2 },
  'satellite-fires': { name: 'Fires', enabled: false, priority: 2 },
  'macro-signals': { name: 'Market Regime', enabled: false, priority: 2 },
  'fear-greed': { name: 'Fear & Greed', enabled: false, priority: 2 },
  'aaii-sentiment': { name: 'AAII Sentiment', enabled: false, priority: 2 },
  'market-breadth': { name: 'Market Breadth', enabled: false, priority: 2 },
  'news-market-correlation': { name: 'News ↔ Markets', enabled: false, priority: 1 },
  'macro-tiles': { name: 'Macro Indicators', enabled: false, priority: 2 },
  'fsi': { name: 'Financial Stress', enabled: false, priority: 2 },
  'yield-curve': { name: 'Yield Curve', enabled: false, priority: 2 },
  'earnings-calendar': { name: 'Earnings Calendar', enabled: false, priority: 2 },
  'material-events': { name: 'SEC Material Events', enabled: false, priority: 2 },
  'economic-calendar': { name: 'Economic Calendar', enabled: false, priority: 2 },
  'cot-positioning': { name: 'COT Positioning', enabled: false, priority: 2 },
  'liquidity-shifts': { name: 'Liquidity Shifts', enabled: false, priority: 2 },
  'positioning-247': { name: '24/7 Positioning', enabled: false, priority: 2 },
  'gold-intelligence': { name: 'Gold Intelligence', enabled: false, priority: 60 },
  'hormuz-tracker': { name: 'Hormuz Trade Tracker', enabled: false, priority: 2 },
  'energy-crisis': { name: 'Energy Crisis Tracker', enabled: false, priority: 2 },
  'pipeline-status': { name: 'Oil & Gas Pipeline Status', enabled: false, priority: 2 },
  'storage-facility-map': { name: 'Strategic Storage Atlas', enabled: false, priority: 2 },
  'fuel-shortages': { name: 'Global Fuel Shortage Registry', enabled: false, priority: 2 },
  'energy-disruptions': { name: 'Energy Disruptions Log', enabled: false, priority: 2 },
  'energy-risk-overview': { name: 'Global Energy Risk Overview', enabled: false, priority: 2 },
  'grid-disruption-clock': { name: 'US States Grid Disruption Clock', enabled: false, priority: 2 },
  'gulf-economies': { name: 'Gulf Economies', enabled: false, priority: 2 },
  'consumer-prices': { name: 'Consumer Prices', enabled: false, priority: 2 },
  'grocery-basket': { name: 'Grocery Index', enabled: false, priority: 2 },
  'bigmac': { name: 'Big Mac Index', enabled: false, priority: 2 },
  // Distinct from the `forex` key, which is an RSS news feed, not a rate
  // surface. Opt-in per #6199; being per-variant, it can go default-on in
  // FINANCE_PANELS later without changing any other variant.
  fx: { name: 'FX Rates', enabled: false, priority: 2 },
  'fuel-prices': { name: 'Fuel Prices', enabled: false, priority: 2 },
  'fao-food-price-index': { name: 'FAO Food Price Index', enabled: false, priority: 2 },
  'etf-flows': { name: 'BTC ETF Tracker', enabled: false, priority: 2 },
  stablecoins: { name: 'Stablecoins', enabled: false, priority: 2 },
  'ucdp-events': { name: 'UCDP Conflict Events', enabled: false, priority: 2 },
  'disease-outbreaks': { name: 'Disease Outbreaks', enabled: false, priority: 2 },
  'social-velocity': { name: 'Social Velocity', enabled: false, priority: 2 },
  'wsb-ticker-scanner': { name: 'WSB Ticker Scanner', enabled: false, priority: 75, premium: 'locked' as const },
  giving: { name: 'Global Giving', enabled: false, priority: 2 },
  displacement: { name: 'UNHCR Displacement', enabled: false, priority: 2 },
  'ukmto-incidents': { name: 'UKMTO Incidents', enabled: false, priority: 2 },
  climate: { name: 'Climate Anomalies', enabled: false, priority: 2 },
  'reservoir-levels': { name: 'Strategic Water Levels', enabled: false, priority: 2 },
  'climate-news': { name: 'Climate News', enabled: false, priority: 2 },
  'population-exposure': { name: 'Population Exposure', enabled: false, priority: 2 },
  'security-advisories': { name: 'Security Advisories', enabled: false, priority: 2 },
  'sanctions-pressure': { name: 'Sanctions Pressure', enabled: false, priority: 2 },
  'defense-patents': { name: 'R&D Signal', enabled: false, priority: 2 },
  'toronto-safety': { name: 'Toronto Safety', enabled: false, priority: 2 },
  'radiation-watch': { name: 'Radiation Watch', enabled: false, priority: 2 },
  'thermal-escalation': { name: 'Thermal Escalation', enabled: false, priority: 2 },
  'oref-sirens': { name: 'Israel Sirens', enabled: false, priority: 2, ...(_desktop && { premium: 'locked' as const }) },
  'ukraine-sirens': { name: 'Ukraine Sirens', enabled: false, priority: 2, ...(_desktop && { premium: 'locked' as const }) },
  'telegram-intel': { name: 'Telegram Intel', enabled: false, priority: 2, ...(_desktop && { premium: 'locked' as const }) },
  'x-intel': { name: 'X News Accounts', enabled: false, priority: 2, ...(_desktop && { premium: 'locked' as const }) },
  'airline-intel': { name: 'Airline Intelligence', enabled: false, priority: 2 },
  'tech-readiness': { name: 'Tech Readiness Index', enabled: false, priority: 2 },
  'world-clock': { name: 'World Clock', enabled: false, priority: 2 },
  'national-debt': { name: 'National Debt Clock', enabled: false, priority: 2 },
  'cross-source-signals': { name: 'Cross-Source Signals', enabled: false, priority: 2 },
  'market-implications': { name: 'AI Market Implications', enabled: false, priority: 1, premium: 'locked' as const },
  'regional-intelligence': { name: 'Regional Intelligence', enabled: false, priority: 1, premium: 'locked' as const },
  'deduction': { name: 'Deduct Situation', enabled: false, priority: 1, premium: 'locked' as const },
  'media-perspective': { name: 'Media Perspective', enabled: false, priority: 2 },
  'geo-hubs': { name: 'Geopolitical Hubs', enabled: false, priority: 2 },
  'tech-hubs': { name: 'Hot Tech Hubs', enabled: false, priority: 2 },
};

const FULL_MAP_LAYERS: MapLayers = {
  aircraftEmergencies: false,
  iranAttacks: IRAN_ATTACKS_ENABLED && !_desktop,
  gpsJamming: false,
  satellites: false,


  conflicts: true,
  bases: false,
  cables: false,
  pipelines: false,
  storageFacilities: false,
  fuelShortages: false,
  hotspots: true,
  ais: false,
  nuclear: false,
  irradiators: false,
  radiationWatch: false,
  sanctions: true,
  weather: true,
  canadaRoads: false,
  canadaAlerts: false,
  economic: false,
  waterways: false,
  outages: false,
  cyberThreats: false,
  cyberIncidents: false,
  datacenters: false,
  protests: false,
  flights: false,
  military: false,
  natural: true,
  spaceports: false,
  minerals: false,
  fires: false,
  // Data source layers
  ucdpEvents: false,
  displacement: false,
  climate: false,
  reservoirLevels: false,
  no2Activity: false,
  // Tech layers (disabled in full variant)
  startupHubs: false,
  cloudRegions: false,
  accelerators: false,
  techHQs: false,
  techEvents: false,
  aiLabs: false,
  // Finance layers (disabled in full variant)
  stockExchanges: false,
  financialCenters: false,
  centralBanks: false,
  commodityHubs: false,
  gulfInvestments: false,
  // Happy variant layers
  positiveEvents: false,
  kindness: false,
  happiness: false,
  speciesRecovery: false,
  renewableInstallations: false,
  tradeRoutes: false,
  ciiChoropleth: false,
  resilienceScore: false,
  dayNight: false,
  // Commodity layers (disabled in full variant)
  miningSites: false,
  processingPlants: false,
  commodityPorts: false,
  webcams: false,
  diseaseOutbreaks: false,
};

const FULL_MOBILE_MAP_LAYERS: MapLayers = {
  aircraftEmergencies: false,
  iranAttacks: IRAN_ATTACKS_ENABLED,
  gpsJamming: false,
  satellites: false,


  conflicts: true,
  bases: false,
  cables: false,
  pipelines: false,
  storageFacilities: false,
  fuelShortages: false,
  hotspots: true,
  ais: false,
  nuclear: false,
  irradiators: false,
  radiationWatch: false,
  sanctions: true,
  weather: true,
  canadaRoads: false,
  canadaAlerts: false,
  economic: false,
  waterways: false,
  outages: false,
  cyberThreats: false,
  cyberIncidents: false,
  datacenters: false,
  protests: false,
  flights: false,
  military: false,
  natural: true,
  spaceports: false,
  minerals: false,
  fires: false,
  // Data source layers
  ucdpEvents: false,
  displacement: false,
  climate: false,
  reservoirLevels: false,
  no2Activity: false,
  // Tech layers (disabled in full variant)
  startupHubs: false,
  cloudRegions: false,
  accelerators: false,
  techHQs: false,
  techEvents: false,
  aiLabs: false,
  // Finance layers (disabled in full variant)
  stockExchanges: false,
  financialCenters: false,
  centralBanks: false,
  commodityHubs: false,
  gulfInvestments: false,
  // Happy variant layers
  positiveEvents: false,
  kindness: false,
  happiness: false,
  speciesRecovery: false,
  renewableInstallations: false,
  tradeRoutes: false,
  ciiChoropleth: false,
  resilienceScore: false,
  dayNight: false,
  // Commodity layers (disabled in full variant)
  miningSites: false,
  processingPlants: false,
  commodityPorts: false,
  webcams: false,
  diseaseOutbreaks: false,
};

// ============================================
// TECH VARIANT (Tech/AI/Startups)
// ============================================
const TECH_PANELS: Record<string, PanelConfig> = {
  map: { name: 'Global Tech Map', enabled: true, priority: 1 },
  'live-news': { name: 'Tech Headlines', enabled: LIVE_MEDIA_PANELS_ENABLED, priority: 1 },
  'live-webcams': { name: 'Live Webcams', enabled: LIVE_MEDIA_PANELS_ENABLED, priority: 2 },
  'windy-webcams': { name: 'Windy Live Webcam', enabled: false, priority: 2 },
  insights: { name: 'AI Insights', enabled: true, priority: 1 },
  ai: { name: 'AI/ML News', enabled: true, priority: 1 },
  tech: { name: 'Technology', enabled: true, priority: 1 },
  startups: { name: 'Startups & VC', enabled: true, priority: 1 },
  vcblogs: { name: 'VC Insights & Essays', enabled: true, priority: 1 },
  'investigation-war-room': { name: 'Investigation War Room', enabled: false, priority: 2 },
  regionalStartups: { name: 'Global Startup News', enabled: true, priority: 1 },
  unicorns: { name: 'Unicorn Tracker', enabled: true, priority: 1 },
  accelerators: { name: 'Accelerators & Demo Days', enabled: true, priority: 1 },
  security: { name: 'Cybersecurity', enabled: true, priority: 1 },
  policy: { name: 'AI Policy & Regulation', enabled: true, priority: 1 },
  layoffs: { name: 'Layoffs Tracker', enabled: true, priority: 1 },
  markets: { name: 'Tech Stocks', enabled: true, priority: 2 },
  finance: { name: 'Financial News', enabled: true, priority: 2 },
  crypto: { name: 'Crypto', enabled: true, priority: 2 },
  hardware: { name: 'Semiconductors & Hardware', enabled: true, priority: 2 },
  cloud: { name: 'Cloud & Infrastructure', enabled: true, priority: 2 },
  dev: { name: 'Developer Community', enabled: true, priority: 2 },
  github: { name: 'GitHub Trending', enabled: true, priority: 1 },
  ipo: { name: 'IPO & SPAC', enabled: true, priority: 2 },
  polymarket: { name: 'Tech Predictions', enabled: true, priority: 2 },
  funding: { name: 'Funding & VC', enabled: true, priority: 1 },
  producthunt: { name: 'Product Hunt', enabled: true, priority: 1 },
  events: { name: 'Tech Events', enabled: true, priority: 1 },
  'internet-disruptions': { name: 'Internet Disruptions', enabled: true, priority: 2 },
  'service-status': { name: 'Service Status', enabled: true, priority: 2 },
  economic: { name: 'Macro Stress', enabled: true, priority: 2 },
  'global-procurement': { name: 'Global Procurement', enabled: true, priority: 1, premium: 'locked' as const },
  'tech-readiness': { name: 'Tech Readiness Index', enabled: true, priority: 1 },
  'macro-signals': { name: 'Market Regime', enabled: true, priority: 2 },
  'etf-flows': { name: 'BTC ETF Tracker', enabled: true, priority: 2 },
  stablecoins: { name: 'Stablecoins', enabled: true, priority: 2 },
  'airline-intel': { name: 'Airline Intelligence', enabled: true, priority: 2 },
  'world-clock': { name: 'World Clock', enabled: true, priority: 2 },
  monitors: { name: 'My Monitors', enabled: true, priority: 2 },
  'latest-brief': { name: 'Latest Brief', enabled: true, priority: 1, premium: 'locked' as const },
  'tech-hubs': { name: 'Hot Tech Hubs', enabled: false, priority: 2 },
  'ai-regulation': { name: 'AI Regulation Dashboard', enabled: false, priority: 2 },
};

const TECH_MAP_LAYERS: MapLayers = {
  gpsJamming: false,
  satellites: false,


  conflicts: false,
  bases: false,
  cables: true,
  pipelines: false,
  hotspots: false,
  ais: false,
  nuclear: false,
  irradiators: false,
  sanctions: false,
  weather: false,
  canadaRoads: false,
  canadaAlerts: false,
  economic: false,
  waterways: false,
  outages: true,
  cyberThreats: false,
  cyberIncidents: false,
  datacenters: true,
  protests: false,
  flights: false,
  military: false,
  natural: true,
  spaceports: false,
  minerals: false,
  fires: false,
  // Data source layers
  ucdpEvents: false,
  displacement: false,
  climate: false,
  // Tech layers (enabled in tech variant)
  startupHubs: true,
  cloudRegions: true,
  accelerators: false,
  techHQs: true,
  techEvents: true,
  aiLabs: false,
  // Finance layers (disabled in tech variant)
  stockExchanges: false,
  financialCenters: false,
  centralBanks: false,
  commodityHubs: false,
  gulfInvestments: false,
  // Happy variant layers
  positiveEvents: false,
  kindness: false,
  happiness: false,
  speciesRecovery: false,
  renewableInstallations: false,
  tradeRoutes: false,
  iranAttacks: false,
  ciiChoropleth: false,
  resilienceScore: false,
  dayNight: false,
  // Commodity layers (disabled in tech variant)
  miningSites: false,
  processingPlants: false,
  commodityPorts: false,
  webcams: false,
  diseaseOutbreaks: false,
};

const TECH_MOBILE_MAP_LAYERS: MapLayers = {
  gpsJamming: false,
  satellites: false,


  conflicts: false,
  bases: false,
  cables: false,
  pipelines: false,
  hotspots: false,
  ais: false,
  nuclear: false,
  irradiators: false,
  sanctions: false,
  weather: false,
  canadaRoads: false,
  canadaAlerts: false,
  economic: false,
  waterways: false,
  outages: true,
  cyberThreats: false,
  cyberIncidents: false,
  datacenters: true,
  protests: false,
  flights: false,
  military: false,
  natural: true,
  spaceports: false,
  minerals: false,
  fires: false,
  // Data source layers
  ucdpEvents: false,
  displacement: false,
  climate: false,
  // Tech layers (limited on mobile)
  startupHubs: true,
  cloudRegions: false,
  accelerators: false,
  techHQs: false,
  techEvents: true,
  aiLabs: false,
  // Finance layers (disabled in tech variant)
  stockExchanges: false,
  financialCenters: false,
  centralBanks: false,
  commodityHubs: false,
  gulfInvestments: false,
  // Happy variant layers
  positiveEvents: false,
  kindness: false,
  happiness: false,
  speciesRecovery: false,
  renewableInstallations: false,
  tradeRoutes: false,
  iranAttacks: false,
  ciiChoropleth: false,
  resilienceScore: false,
  dayNight: false,
  // Commodity layers (disabled in tech variant)
  miningSites: false,
  processingPlants: false,
  commodityPorts: false,
  webcams: false,
  diseaseOutbreaks: false,
};

// ============================================
// FINANCE VARIANT (Markets/Trading)
// ============================================
const FINANCE_PANELS: Record<string, PanelConfig> = {
  map: { name: 'Global Markets Map', enabled: true, priority: 1 },
  'live-news': { name: 'Market Headlines', enabled: LIVE_MEDIA_PANELS_ENABLED, priority: 1 },
  'live-webcams': { name: 'Live Webcams', enabled: LIVE_MEDIA_PANELS_ENABLED, priority: 2 },
  'windy-webcams': { name: 'Windy Live Webcam', enabled: false, priority: 2 },
  insights: { name: 'AI Market Insights', enabled: true, priority: 1 },
  markets: { name: 'Live Markets', enabled: true, priority: 1 },
  'stock-analysis': { name: 'Premium Stock Analysis', enabled: true, priority: 1, premium: 'locked' },
  'stock-backtest': { name: 'Premium Backtesting', enabled: true, priority: 1, premium: 'locked' },
  'daily-market-brief': { name: 'Daily Market Brief', enabled: true, priority: 1, premium: 'locked' },
  'investigation-war-room': { name: 'Investigation War Room', enabled: false, priority: 2 },
  'markets-news': { name: 'Markets News', enabled: true, priority: 2 },
  forex: { name: 'Forex & Currencies', enabled: true, priority: 1 },
  fx: { name: 'FX Rates', enabled: false, priority: 2 },
  bonds: { name: 'Fixed Income', enabled: true, priority: 1 },
  commodities: { name: 'Metals & Materials', enabled: true, priority: 1 },
  'energy-complex': { name: 'Energy Complex', enabled: true, priority: 1 },
  // Required for finance variant's pipeline-click path. FINANCE_MAP_LAYERS
  // has `pipelines: true`, and PR #3366 unified all variants on
  // createEnergyPipelinesLayer which dispatches energy:open-pipeline-detail
  // on click. The listener lives in PipelineStatusPanel — if the key is
  // absent from this panel set, panel-layout never instantiates it and
  // the click is a silent no-op. Default disabled so the panel slot
  // doesn't auto-open; users invoke it by clicking a pipeline on the map
  // (or via CMD+K). Codex P1.
  'pipeline-status': { name: 'Oil & Gas Pipeline Status', enabled: false, priority: 2 },
  'commodities-news': { name: 'Commodities News', enabled: true, priority: 2 },
  crypto: { name: 'Crypto & Digital Assets', enabled: true, priority: 1 },
  'crypto-news': { name: 'Crypto News', enabled: true, priority: 2 },
  'crypto-heatmap': { name: 'Crypto Sectors', enabled: true, priority: 1 },
  'defi-tokens': { name: 'DeFi Tokens', enabled: true, priority: 2 },
  'ai-tokens': { name: 'AI Tokens', enabled: true, priority: 2 },
  'other-tokens': { name: 'Alt Tokens', enabled: true, priority: 2 },
  centralbanks: { name: 'Central Bank Watch', enabled: true, priority: 1 },
  economic: { name: 'Macro Stress', enabled: true, priority: 1 },
  'global-procurement': { name: 'Global Procurement', enabled: true, priority: 1, premium: 'locked' as const },
  'trade-policy': { name: 'Trade Policy', enabled: true, priority: 1, premium: 'locked' as const },
  'sanctions-pressure': { name: 'Sanctions Pressure', enabled: true, priority: 1 },
  'supply-chain': { name: 'Supply Chain', enabled: true, priority: 1 },
  'china-corridors': { name: 'China Logistics Corridors', enabled: false, priority: 2 },
  'china-activity-nowcast': { name: 'China Activity Nowcast', enabled: false, priority: 2 },
  'economic-news': { name: 'Economic News', enabled: true, priority: 2 },
  ipo: { name: 'IPOs, Earnings & M&A', enabled: true, priority: 1 },
  heatmap: { name: 'Sector Heatmap', enabled: true, priority: 1 },
  'macro-signals': { name: 'Market Regime', enabled: true, priority: 1 },
  'macro-tiles': { name: 'Macro Indicators', enabled: true, priority: 1 },
  'fear-greed': { name: 'Fear & Greed', enabled: true, priority: 1 },
  'aaii-sentiment': { name: 'AAII Sentiment', enabled: true, priority: 2 },
  'market-breadth': { name: 'Market Breadth', enabled: true, priority: 1 },
  'news-market-correlation': { name: 'News ↔ Markets', enabled: true, priority: 1 },
  'fsi': { name: 'Financial Stress', enabled: true, priority: 1 },
  'yield-curve': { name: 'Yield Curve', enabled: true, priority: 1 },
  'earnings-calendar': { name: 'Earnings Calendar', enabled: true, priority: 1 },
  'material-events': { name: 'SEC Material Events', enabled: false, priority: 2 },
  'economic-calendar': { name: 'Economic Calendar', enabled: true, priority: 1 },
  'cot-positioning': { name: 'COT Positioning', enabled: true, priority: 2 },
  'liquidity-shifts': { name: 'Liquidity Shifts', enabled: true, priority: 1 },
  'positioning-247': { name: '24/7 Positioning', enabled: true, priority: 1 },
  'gold-intelligence': { name: 'Gold Intelligence', enabled: true, priority: 60 },
  derivatives: { name: 'Derivatives & Options', enabled: true, priority: 2 },
  fintech: { name: 'Fintech & Trading Tech', enabled: true, priority: 2 },
  'fin-regulation': { name: 'Financial Regulation', enabled: true, priority: 2 },
  institutional: { name: 'Hedge Funds & PE', enabled: true, priority: 2 },
  analysis: { name: 'Market Analysis', enabled: true, priority: 2 },
  'etf-flows': { name: 'BTC ETF Tracker', enabled: true, priority: 2 },
  stablecoins: { name: 'Stablecoins', enabled: true, priority: 2 },
  'gcc-investments': { name: 'GCC Investments', enabled: true, priority: 2 },
  gccNews: { name: 'GCC Business News', enabled: true, priority: 2 },
  'gulf-economies': { name: 'Gulf Economies', enabled: true, priority: 1 },
  'consumer-prices': { name: 'Consumer Prices', enabled: true, priority: 1 },
  polymarket: { name: 'Predictions', enabled: true, priority: 2 },
  'wsb-ticker-scanner': { name: 'WSB Ticker Scanner', enabled: true, priority: 75, premium: 'locked' },
  'airline-intel': { name: 'Airline Intelligence', enabled: true, priority: 2 },
  'world-clock': { name: 'World Clock', enabled: true, priority: 2 },
  monitors: { name: 'My Monitors', enabled: true, priority: 2 },
  'latest-brief': { name: 'Latest Brief', enabled: true, priority: 1, premium: 'locked' as const },
  'nq-pulse': { name: 'NQ Pulse', enabled: false, priority: 1 },
  'nq-catalysts': { name: 'NQ Catalysts', enabled: false, priority: 1 },
  'nq-news': { name: 'NQ News', enabled: false, priority: 2 },
};

const FINANCE_MAP_LAYERS: MapLayers = {
  gpsJamming: false,
  satellites: false,


  conflicts: false,
  bases: false,
  cables: true,
  pipelines: true,
  hotspots: false,
  ais: false,
  nuclear: false,
  irradiators: false,
  sanctions: true,
  weather: true,
  canadaRoads: false,
  canadaAlerts: false,
  economic: true,
  waterways: true,
  outages: true,
  cyberThreats: false,
  cyberIncidents: false,
  datacenters: false,
  protests: false,
  flights: false,
  military: false,
  natural: true,
  spaceports: false,
  minerals: false,
  fires: false,
  // Data source layers
  ucdpEvents: false,
  displacement: false,
  climate: false,
  // Tech layers (disabled in finance variant)
  startupHubs: false,
  cloudRegions: false,
  accelerators: false,
  techHQs: false,
  techEvents: false,
  aiLabs: false,
  // Finance layers (enabled in finance variant)
  stockExchanges: true,
  financialCenters: true,
  centralBanks: true,
  commodityHubs: false,
  gulfInvestments: false,
  // Happy variant layers
  positiveEvents: false,
  kindness: false,
  happiness: false,
  speciesRecovery: false,
  renewableInstallations: false,
  tradeRoutes: true,
  iranAttacks: false,
  ciiChoropleth: false,
  resilienceScore: false,
  dayNight: false,
  // Commodity layers (disabled in finance variant)
  miningSites: false,
  processingPlants: false,
  commodityPorts: false,
  webcams: false,
  diseaseOutbreaks: false,
};

const FINANCE_MOBILE_MAP_LAYERS: MapLayers = {
  gpsJamming: false,
  satellites: false,


  conflicts: false,
  bases: false,
  cables: false,
  pipelines: false,
  hotspots: false,
  ais: false,
  nuclear: false,
  irradiators: false,
  sanctions: false,
  weather: false,
  canadaRoads: false,
  canadaAlerts: false,
  economic: true,
  waterways: false,
  outages: true,
  cyberThreats: false,
  cyberIncidents: false,
  datacenters: false,
  protests: false,
  flights: false,
  military: false,
  natural: true,
  spaceports: false,
  minerals: false,
  fires: false,
  // Data source layers
  ucdpEvents: false,
  displacement: false,
  climate: false,
  // Tech layers (disabled)
  startupHubs: false,
  cloudRegions: false,
  accelerators: false,
  techHQs: false,
  techEvents: false,
  aiLabs: false,
  // Finance layers (limited on mobile)
  stockExchanges: true,
  financialCenters: false,
  centralBanks: true,
  commodityHubs: false,
  gulfInvestments: false,
  // Happy variant layers
  positiveEvents: false,
  kindness: false,
  happiness: false,
  speciesRecovery: false,
  renewableInstallations: false,
  tradeRoutes: false,
  iranAttacks: false,
  ciiChoropleth: false,
  resilienceScore: false,
  dayNight: false,
  // Commodity layers (disabled in finance variant)
  miningSites: false,
  processingPlants: false,
  commodityPorts: false,
  webcams: false,
  diseaseOutbreaks: false,
};

// ============================================
// HAPPY VARIANT (Good News & Progress)
// ============================================
const HAPPY_PANELS: Record<string, PanelConfig> = {
  map: { name: 'Good News Map', enabled: true, priority: 1 },
  'positive-feed': { name: 'Good News Feed', enabled: true, priority: 1 },
  progress: { name: 'Human Progress', enabled: true, priority: 1 },
  counters: { name: 'Live Counters', enabled: true, priority: 1 },
  spotlight: { name: "Today's Hero", enabled: true, priority: 1 },
  breakthroughs: { name: 'Breakthroughs', enabled: true, priority: 1 },
  digest: { name: '5 Good Things', enabled: true, priority: 1 },
  species: { name: 'Conservation Wins', enabled: true, priority: 1 },
  renewable: { name: 'Renewable Energy', enabled: true, priority: 1 },
  'investigation-war-room': { name: 'Investigation War Room', enabled: false, priority: 2 },
  giving: { name: 'Global Giving', enabled: true, priority: 1 },
};

const HAPPY_MAP_LAYERS: MapLayers = {
  gpsJamming: false,
  satellites: false,


  conflicts: false,
  bases: false,
  cables: false,
  pipelines: false,
  hotspots: false,
  ais: false,
  nuclear: false,
  irradiators: false,
  sanctions: false,
  weather: false,
  canadaRoads: false,
  canadaAlerts: false,
  economic: false,
  waterways: false,
  outages: false,
  cyberThreats: false,
  cyberIncidents: false,
  datacenters: false,
  protests: false,
  flights: false,
  military: false,
  natural: false,
  spaceports: false,
  minerals: false,
  fires: false,
  // Data source layers
  ucdpEvents: false,
  displacement: false,
  climate: false,
  // Tech layers (disabled)
  startupHubs: false,
  cloudRegions: false,
  accelerators: false,
  techHQs: false,
  techEvents: false,
  aiLabs: false,
  // Finance layers (disabled)
  stockExchanges: false,
  financialCenters: false,
  centralBanks: false,
  commodityHubs: false,
  gulfInvestments: false,
  // Happy variant layers
  positiveEvents: true,
  kindness: true,
  happiness: true,
  speciesRecovery: true,
  renewableInstallations: true,
  tradeRoutes: false,
  iranAttacks: false,
  ciiChoropleth: false,
  resilienceScore: false,
  dayNight: false,
  // Commodity layers (disabled)
  miningSites: false,
  processingPlants: false,
  commodityPorts: false,
  webcams: false,
  diseaseOutbreaks: false,
};

const HAPPY_MOBILE_MAP_LAYERS: MapLayers = {
  gpsJamming: false,
  satellites: false,


  conflicts: false,
  bases: false,
  cables: false,
  pipelines: false,
  hotspots: false,
  ais: false,
  nuclear: false,
  irradiators: false,
  sanctions: false,
  weather: false,
  canadaRoads: false,
  canadaAlerts: false,
  economic: false,
  waterways: false,
  outages: false,
  cyberThreats: false,
  cyberIncidents: false,
  datacenters: false,
  protests: false,
  flights: false,
  military: false,
  natural: false,
  spaceports: false,
  minerals: false,
  fires: false,
  // Data source layers
  ucdpEvents: false,
  displacement: false,
  climate: false,
  // Tech layers (disabled)
  startupHubs: false,
  cloudRegions: false,
  accelerators: false,
  techHQs: false,
  techEvents: false,
  aiLabs: false,
  // Finance layers (disabled)
  stockExchanges: false,
  financialCenters: false,
  centralBanks: false,
  commodityHubs: false,
  gulfInvestments: false,
  // Happy variant layers
  positiveEvents: true,
  kindness: true,
  happiness: true,
  speciesRecovery: true,
  renewableInstallations: true,
  tradeRoutes: false,
  iranAttacks: false,
  ciiChoropleth: false,
  resilienceScore: false,
  dayNight: false,
  // Commodity layers (disabled)
  miningSites: false,
  processingPlants: false,
  commodityPorts: false,
  webcams: false,
  diseaseOutbreaks: false,
};

// ============================================
// COMMODITY VARIANT (Mining, Metals, Energy)
// ============================================
const COMMODITY_PANELS: Record<string, PanelConfig> = {
  map: { name: 'Commodity Map', enabled: true, priority: 1 },
  'live-news': { name: 'Commodity Headlines', enabled: LIVE_MEDIA_PANELS_ENABLED, priority: 1 },
  insights: { name: 'AI Commodity Insights', enabled: true, priority: 1 },
  'commodity-news': { name: 'Commodity News', enabled: true, priority: 1 },
  'liquidity-shifts': { name: 'Liquidity Shifts', enabled: true, priority: 1 },
  'news-market-correlation': { name: 'News ↔ Markets', enabled: true, priority: 1 },
  'positioning-247': { name: '24/7 Positioning', enabled: true, priority: 1 },
  'gold-silver': { name: 'Gold & Silver', enabled: true, priority: 1 },
  energy: { name: 'Energy Markets', enabled: true, priority: 1 },
  'investigation-war-room': { name: 'Investigation War Room', enabled: false, priority: 2 },
  'mining-news': { name: 'Mining News', enabled: true, priority: 1 },
  'critical-minerals': { name: 'Critical Minerals', enabled: true, priority: 1 },
  'base-metals': { name: 'Base Metals', enabled: true, priority: 1 },
  'mining-companies': { name: 'Mining Companies', enabled: true, priority: 1 },
  'supply-chain': { name: 'Supply Chain & Logistics', enabled: true, priority: 1 },
  'china-corridors': { name: 'China Logistics Corridors', enabled: false, priority: 2 },
  'china-activity-nowcast': { name: 'China Activity Nowcast', enabled: false, priority: 2 },
  'commodity-regulation': { name: 'Regulation & Policy', enabled: true, priority: 1 },
  markets: { name: 'Commodity Markets', enabled: true, priority: 1 },
  commodities: { name: 'Live Metals & Materials', enabled: true, priority: 1 },
  'energy-complex': { name: 'Energy Complex', enabled: true, priority: 1 },
  // Required for commodity variant's pipeline-click path — see FINANCE_PANELS
  // for the same rationale: `pipelines: true` + unified Redis-backed layer +
  // energy:open-pipeline-detail dispatch means the listener must be present
  // for the click to do anything. Codex P1.
  'pipeline-status': { name: 'Oil & Gas Pipeline Status', enabled: false, priority: 2 },
  'oil-inventories': { name: 'Oil Inventories', enabled: true, priority: 60 },
  'gold-intelligence': { name: 'Gold Intelligence', enabled: true, priority: 60 },
  heatmap: { name: 'Sector Heatmap', enabled: true, priority: 1 },
  'macro-signals': { name: 'Market Regime', enabled: true, priority: 1 },
  'trade-policy': { name: 'Trade Policy', enabled: true, priority: 1, premium: 'locked' as const },
  'sanctions-pressure': { name: 'Sanctions Pressure', enabled: true, priority: 1 },
  economic: { name: 'Macro Stress', enabled: true, priority: 1 },
  'gulf-economies': { name: 'Gulf & OPEC Economies', enabled: true, priority: 1 },
  'gcc-investments': { name: 'GCC Resource Investments', enabled: true, priority: 2 },
  'consumer-prices': { name: 'Consumer Prices', enabled: true, priority: 2 },
  'airline-intel': { name: 'Airline Intelligence', enabled: true, priority: 2 },
  polymarket: { name: 'Commodity Predictions', enabled: true, priority: 2 },
  'world-clock': { name: 'World Clock', enabled: true, priority: 2 },
  monitors: { name: 'My Monitors', enabled: true, priority: 2 },
  'latest-brief': { name: 'Latest Brief', enabled: true, priority: 1, premium: 'locked' as const },
};

const COMMODITY_MAP_LAYERS: MapLayers = {
  gpsJamming: false,
  satellites: false,


  conflicts: false,
  bases: false,
  cables: false,
  pipelines: true,
  hotspots: false,
  ais: true,
  nuclear: false,
  irradiators: false,
  sanctions: true,
  weather: true,
  canadaRoads: false,
  canadaAlerts: false,
  economic: true,
  waterways: true,
  outages: true,
  cyberThreats: false,
  cyberIncidents: false,
  datacenters: false,
  protests: false,
  flights: false,
  military: false,
  natural: true,
  spaceports: false,
  minerals: true,
  fires: true,
  // Data source layers
  ucdpEvents: false,
  displacement: false,
  climate: true,         // Climate events disrupt supply chains
  // Tech layers (disabled)
  startupHubs: false,
  cloudRegions: false,
  accelerators: false,
  techHQs: false,
  techEvents: false,
  aiLabs: false,
  // Finance layers (enabled for commodity hubs)
  stockExchanges: false,
  financialCenters: false,
  centralBanks: false,
  commodityHubs: true,
  gulfInvestments: false,
  // Happy variant layers (disabled)
  positiveEvents: false,
  kindness: false,
  happiness: false,
  speciesRecovery: false,
  renewableInstallations: false,
  tradeRoutes: true,
  iranAttacks: false,
  ciiChoropleth: false,
  resilienceScore: false,
  dayNight: false,
  // Commodity layers (enabled)
  miningSites: true,
  processingPlants: true,
  commodityPorts: true,
  webcams: false,
  diseaseOutbreaks: false,
};

const COMMODITY_MOBILE_MAP_LAYERS: MapLayers = {
  gpsJamming: false,
  satellites: false,


  conflicts: false,
  bases: false,
  cables: false,
  pipelines: false,
  hotspots: false,
  ais: false,
  nuclear: false,
  irradiators: false,
  sanctions: false,
  weather: false,
  canadaRoads: false,
  canadaAlerts: false,
  economic: true,
  waterways: false,
  outages: true,
  cyberThreats: false,
  cyberIncidents: false,
  datacenters: false,
  protests: false,
  flights: false,
  military: false,
  natural: true,
  spaceports: false,
  minerals: true,
  fires: false,
  // Data source layers
  ucdpEvents: false,
  displacement: false,
  climate: false,
  // Tech layers (disabled)
  startupHubs: false,
  cloudRegions: false,
  accelerators: false,
  techHQs: false,
  techEvents: false,
  aiLabs: false,
  // Finance layers (limited on mobile)
  stockExchanges: false,
  financialCenters: false,
  centralBanks: false,
  commodityHubs: true,
  gulfInvestments: false,
  // Happy variant layers (disabled)
  positiveEvents: false,
  kindness: false,
  happiness: false,
  speciesRecovery: false,
  renewableInstallations: false,
  tradeRoutes: false,
  iranAttacks: false,
  ciiChoropleth: false,
  resilienceScore: false,
  dayNight: false,
  // Commodity layers (limited on mobile)
  miningSites: true,
  processingPlants: false,
  commodityPorts: true,
  webcams: false,
  diseaseOutbreaks: false,
};

// ============================================
// ENERGY variant — energy.worldmonitor.app
// Pipelines, storage, chokepoints, fuel shortages, disruption timeline.
// See docs/internal/global-energy-flow-parity-and-surpass.md (not committed).
// ============================================
const ENERGY_PANELS: Record<string, PanelConfig> = {
  map: { name: 'Energy Atlas Map', enabled: true, priority: 1 },
  'energy-risk-overview': { name: 'Global Energy Risk Overview', enabled: true, priority: 1 },
  'grid-disruption-clock': { name: 'US States Grid Disruption Clock', enabled: false, priority: 2 },
  'chokepoint-strip': { name: 'Chokepoint Status', enabled: true, priority: 1 },
  'pipeline-status': { name: 'Oil & Gas Pipeline Status', enabled: true, priority: 1 },
  'storage-facility-map': { name: 'Strategic Storage Atlas', enabled: true, priority: 1 },
  'fuel-shortages': { name: 'Global Fuel Shortage Registry', enabled: true, priority: 1 },
  'energy-disruptions': { name: 'Energy Disruptions Log', enabled: true, priority: 1 },
  'investigation-war-room': { name: 'Investigation War Room', enabled: false, priority: 2 },
  'live-news': { name: 'Energy Headlines', enabled: LIVE_MEDIA_PANELS_ENABLED, priority: 1 },
  insights: { name: 'AI Energy Insights', enabled: true, priority: 1 },
  // Energy complex — existing panels reused at launch
  'energy-complex': { name: 'Energy Complex', enabled: true, priority: 1 },
  'oil-inventories': { name: 'Oil & Gas Inventories', enabled: true, priority: 1 },
  'hormuz-tracker': { name: 'Strait of Hormuz Tracker', enabled: true, priority: 1 },
  'energy-crisis': { name: 'Energy Crisis Policy Tracker', enabled: true, priority: 1 },
  'fuel-prices': { name: 'Retail Fuel Prices', enabled: true, priority: 1 },
  renewable: { name: 'Renewable Energy', enabled: true, priority: 2 },
  // Markets relevant to energy
  commodities: { name: 'Metals & Materials', enabled: true, priority: 1 },
  energy: { name: 'Energy Markets News', enabled: true, priority: 1 },
  'macro-signals': { name: 'Market Regime', enabled: true, priority: 2 },
  // Supply-chain & chokepoint context
  'supply-chain': { name: 'Chokepoints & Routes', enabled: true, priority: 1 },
  'china-corridors': { name: 'China Logistics Corridors', enabled: false, priority: 2 },
  'china-activity-nowcast': { name: 'China Activity Nowcast', enabled: false, priority: 2 },
  'sanctions-pressure': { name: 'Sanctions Pressure', enabled: true, priority: 2 },
  // Gulf / OPEC
  'gulf-economies': { name: 'Gulf & OPEC Economies', enabled: true, priority: 2 },
  'gcc-investments': { name: 'GCC Energy Investments', enabled: true, priority: 2 },
  // Climate — demand driver (HDD / CDD future use)
  climate: { name: 'Climate & Weather Impact', enabled: true, priority: 2 },
  // Hydropower reservoirs and transboundary water (ICESat-2 levels)
  'reservoir-levels': { name: 'Strategic Water Levels', enabled: true, priority: 2 },
  // Tracking
  monitors: { name: 'My Monitors', enabled: true, priority: 3 },
  'world-clock': { name: 'World Clock', enabled: true, priority: 3 },
  'latest-brief': { name: 'Latest Brief', enabled: true, priority: 1, premium: 'locked' as const },
};

const ENERGY_MAP_LAYERS: MapLayers = {
  gpsJamming: false,
  satellites: false,
  conflicts: false,
  bases: false,
  cables: false,
  pipelines: true,        // First-class energy asset (Week 2 registry lands here)
  hotspots: false,
  ais: true,              // Tanker positions at chokepoints
  nuclear: false,
  irradiators: false,
  sanctions: true,        // Energy sanctions flows
  weather: true,
  canadaRoads: false,
  canadaAlerts: false,
  economic: false,
  waterways: true,        // Strategic chokepoints (Hormuz, Suez, Bab el-Mandeb, etc.)
  outages: true,          // Power / energy system status
  cyberThreats: false,
  cyberIncidents: false,
  datacenters: false,
  protests: false,
  flights: false,
  military: false,
  natural: true,          // Earthquakes near energy infrastructure
  spaceports: false,
  minerals: true,         // Critical-minerals + energy-transition overlap
  fires: true,            // Fires near energy infrastructure / oilfields
  // Data source layers
  ucdpEvents: false,
  displacement: false,
  climate: true,
  // Tech layers (disabled)
  startupHubs: false,
  cloudRegions: false,
  accelerators: false,
  techHQs: false,
  techEvents: false,
  aiLabs: false,
  // Finance layers (energy hubs = commodity hubs for our purposes)
  stockExchanges: false,
  financialCenters: false,
  centralBanks: false,
  commodityHubs: true,
  gulfInvestments: false,
  // Happy variant layers (disabled)
  positiveEvents: false,
  kindness: false,
  happiness: false,
  speciesRecovery: false,
  renewableInstallations: false,
  tradeRoutes: true,
  iranAttacks: false,
  ciiChoropleth: false,
  resilienceScore: false,
  dayNight: false,
  // Commodity layers — selected (energy-relevant subset)
  miningSites: false,
  processingPlants: false,
  commodityPorts: true,   // LNG import/export + crude terminals
  webcams: false,
  diseaseOutbreaks: false,
  storageFacilities: true, // UGS / SPR / LNG / crude hubs (Day 9-10 registry)
  fuelShortages: true,     // Global fuel shortage alerts (Day 11-12 registry)
  liveTankers: true,       // AIS ship type 80-89 inside chokepoint bboxes (parity-push PR 3)
  hormuzBypass: true,      // Fujairah bypass calls & Gulf of Oman STS transfers (#11725)
  reservoirLevels: false,
};

const ENERGY_MOBILE_MAP_LAYERS: MapLayers = {
  gpsJamming: false,
  satellites: false,
  conflicts: false,
  bases: false,
  cables: false,
  pipelines: true,
  hotspots: false,
  ais: false,
  nuclear: false,
  irradiators: false,
  sanctions: false,
  weather: false,
  canadaRoads: false,
  canadaAlerts: false,
  economic: false,
  waterways: true,
  outages: false,
  cyberThreats: false,
  cyberIncidents: false,
  datacenters: false,
  protests: false,
  flights: false,
  military: false,
  natural: true,
  spaceports: false,
  minerals: false,
  fires: false,
  ucdpEvents: false,
  displacement: false,
  climate: false,
  startupHubs: false,
  cloudRegions: false,
  accelerators: false,
  techHQs: false,
  techEvents: false,
  aiLabs: false,
  stockExchanges: false,
  financialCenters: false,
  centralBanks: false,
  commodityHubs: false,
  gulfInvestments: false,
  positiveEvents: false,
  kindness: false,
  happiness: false,
  speciesRecovery: false,
  renewableInstallations: false,
  tradeRoutes: false,
  iranAttacks: false,
  ciiChoropleth: false,
  resilienceScore: false,
  dayNight: false,
  miningSites: false,
  processingPlants: false,
  commodityPorts: true,
  webcams: false,
  diseaseOutbreaks: false,
  storageFacilities: true,
  fuelShortages: true,
  liveTankers: true,
  hormuzBypass: true,
  reservoirLevels: false,
};

// ============================================
// UNIFIED PANEL REGISTRY
// ============================================

type PanelVariant = 'full' | 'tech' | 'finance' | 'commodity' | 'energy' | 'happy';

const VARIANT_PANEL_CONFIGS: Record<PanelVariant, Record<string, PanelConfig>> = {
  full: FULL_PANELS,
  tech: TECH_PANELS,
  finance: FINANCE_PANELS,
  commodity: COMMODITY_PANELS,
  energy: ENERGY_PANELS,
  happy: HAPPY_PANELS,
};

function getVariantPanelConfigs(variant: string): Record<string, PanelConfig> | undefined {
  return Object.prototype.hasOwnProperty.call(VARIANT_PANEL_CONFIGS, variant)
    ? VARIANT_PANEL_CONFIGS[variant as PanelVariant]
    : undefined;
}

/** True when `panelId` is in the selected monitor's native catalog, not merely in ALL_PANELS. */
export function isPanelNativeToVariant(panelId: string, variant: string): boolean {
  const configs = getVariantPanelConfigs(variant);
  return Boolean(configs && Object.prototype.hasOwnProperty.call(configs, panelId));
}

/** All panels from all variants — canonical cross-variant registry. */
export const ALL_PANELS: Record<string, PanelConfig> = {
  ...HAPPY_PANELS,
  ...COMMODITY_PANELS,
  ...ENERGY_PANELS,
  ...TECH_PANELS,
  ...FINANCE_PANELS,
  ...FULL_PANELS,
};

/** Per-variant canonical panel order (keys = which panels are enabled by default). */
export const VARIANT_DEFAULTS: Record<string, string[]> = {
  full:      Object.keys(VARIANT_PANEL_CONFIGS.full),
  tech:      Object.keys(VARIANT_PANEL_CONFIGS.tech),
  finance:   Object.keys(VARIANT_PANEL_CONFIGS.finance),
  commodity: Object.keys(VARIANT_PANEL_CONFIGS.commodity),
  energy:    Object.keys(VARIANT_PANEL_CONFIGS.energy),
  happy:     Object.keys(VARIANT_PANEL_CONFIGS.happy),
};

/**
 * Variant-specific label overrides for panels shared across variants.
 * Applied at render time, not just at seed time. Each `name` is translated
 * as `panelVariants.<variant>.<camelCaseKey>` in src/locales.
 */
export const VARIANT_PANEL_OVERRIDES: Partial<Record<string, Partial<Record<string, Partial<PanelConfig>>>>> = {
  finance: {
    map:         { name: 'Global Markets Map' },
    'live-news': { name: 'Market Headlines' },
    insights:    { name: 'AI Market Insights' },
  },
  tech: {
    map:         { name: 'Global Tech Map' },
    'live-news': { name: 'Tech Headlines' },
  },
  commodity: {
    map:         { name: 'Commodity Map' },
    'live-news': { name: 'Commodity Headlines' },
    insights:    { name: 'AI Commodity Insights' },
  },
  energy: {
    map:         { name: 'Energy Atlas Map' },
    'live-news': { name: 'Energy Headlines' },
    insights:    { name: 'AI Energy Insights' },
  },
  happy: {
    map:         { name: 'Good News Map' },
  },
};

/**
 * Returns the effective panel config for a given key and variant,
 * applying variant-specific display overrides (name, premium, etc.).
 */
/**
 * The name a panel shows for a variant, in the language of `translate`. A
 * variant rename in VARIANT_PANEL_OVERRIDES wins over the generic
 * `panels.<key>` string.
 */
export function resolvePanelDisplayName(
  panelKey: string,
  variant: string,
  translate: (key: string) => string,
  fallback: string = panelKey,
): string {
  const translated = (lookup: string): string | null => {
    const value = translate(lookup);
    return value === lookup ? null : value;
  };
  const camelKey = panelKey.replace(/-([a-z])/g, (_match, group: string) => group.toUpperCase());
  const overrideName = VARIANT_PANEL_OVERRIDES[variant]?.[panelKey]?.name;
  if (overrideName) return translated(`panelVariants.${variant}.${camelKey}`) ?? overrideName;
  return translated(`panels.${camelKey}`) ?? fallback;
}

export function getEffectivePanelConfig(key: string, variant: string): PanelConfig {
  const base = getVariantPanelConfigs(variant)?.[key] ?? ALL_PANELS[key];
  if (!base) return { name: key, enabled: false, priority: 2 };
  const override = VARIANT_PANEL_OVERRIDES[variant]?.[key] ?? {};
  return { ...base, ...override };
}

/**
 * Build the same canonical panel-settings seed App uses on a first visit:
 * every panel is addressable, while only the selected variant's enabled
 * defaults are active. Keeping this pure also gives non-DOM integrations a
 * variant-realistic state without duplicating App's merge formula.
 */
export function getInitialPanelSettingsForVariant(variant: string): Record<string, PanelConfig> {
  const variantDefaults = new Set(VARIANT_DEFAULTS[variant] ?? VARIANT_DEFAULTS.full ?? []);
  return Object.fromEntries(
    Object.keys(ALL_PANELS).map((key) => {
      const config = getEffectivePanelConfig(key, variant);
      return [key, { ...config, enabled: variantDefaults.has(key) && config.enabled }];
    }),
  );
}

/**
 * Returns true if `key` is in the current variant's default panel set.
 *
 * App.ts:577-583 merges ALL_PANELS into panelSettings on every variant so
 * users can cross-enable panels, which makes `shouldCreatePanel(key)`
 * (which just checks `key in panelSettings`) true everywhere. Auto-refresh
 * paths that fan out a fetch must instead gate on the variant defaults —
 * otherwise variants whose backend doesn't seed the panel's bootstrap key
 * (e.g. tech-readiness on commodity/finance/energy) blow their 5s fetch
 * budget on a key that will never populate.
 */
const SITE_VARIANT_DEFAULTS = new Set(VARIANT_DEFAULTS[SITE_VARIANT] ?? []);

export function isPanelInVariantDefaults(key: string): boolean {
  return SITE_VARIANT_DEFAULTS.has(key);
}

export const FREE_MAX_PANELS = 40;
export const FREE_MAX_SOURCES = 80;

export function isFreePanelCapCounted(
  key: string,
  config?: Pick<PanelConfig, 'premium'>,
  variant: string = SITE_VARIANT,
): boolean {
  if (key === 'map' || key === 'investigation-war-room' || key.startsWith('cw-')) return false;
  const effectiveConfig = Object.prototype.hasOwnProperty.call(ALL_PANELS, key)
    ? getEffectivePanelConfig(key, variant)
    : config;
  return effectiveConfig?.premium !== 'locked';
}

export function countFreePanelCapUsage(
  panelSettings: Record<string, PanelConfig>,
  variant: string = SITE_VARIANT,
): number {
  return Object.entries(panelSettings).filter(([key, panel]) =>
    panel.enabled && isFreePanelCapCounted(key, panel, variant)
  ).length;
}

export function restoreFreeMapPanelAccess(
  panelSettings: Record<string, PanelConfig>,
  variant: string = SITE_VARIANT,
): Record<string, PanelConfig> {
  const next: Record<string, PanelConfig> = {};
  for (const [key, config] of Object.entries(panelSettings)) {
    next[key] = { ...config };
  }

  if (next.map?.enabled === false && countFreePanelCapUsage(next, variant) > FREE_MAX_PANELS) {
    next.map = { ...next.map, enabled: true };
  }

  return next;
}

/**
 * Returns true if the current user is entitled to enable/view this panel.
 * Mirrors the entitlement checks in panel-layout.ts (single source of truth).
 */
export function isPanelEntitled(key: string, config: PanelConfig, isPro = false): boolean {
  if (!config.premium) return true;
  // Dodo entitlements unlock all premium panels
  if (isEntitled()) return true;
  const apiKeyPanels = ['stock-analysis', 'stock-backtest', 'daily-market-brief', 'market-implications', 'regional-intelligence', 'deduction', 'chat-analyst', 'wsb-ticker-scanner', 'trade-policy', 'global-procurement'];
  if (apiKeyPanels.includes(key)) {
    return getSecretState('WORLDMONITOR_API_KEY').present || isPro;
  }
  if (config.premium === 'locked') {
    return isDesktopRuntime();
  }
  return true;
}

/**
 * Clamp a panel-settings map to the free-tier panel cap. Single source of
 * truth for the count limit so App boot, the settings/search add paths, and
 * the dashboard-tab add/switch/load paths all enforce the SAME ceiling.
 *
 * Returns a NEW map; the input is never mutated. For free users: cw-*
 * custom-widget panels are a pro
 * feature and are always disabled. The map is free baseline infrastructure
 * and never consumes a capped panel slot. Locked Pro teaser panels
 * (`premium: 'locked'`) are also excluded from the count cap and left
 * untouched so Free users keep 40 usable panels plus locked teasers. Among
 * the remaining enabled panels
 * the lowest-priority ones past FREE_MAX_PANELS are disabled (priority asc,
 * key tiebreak — identical ordering to App.enforceFreeTierLimits).
 *
 * Pro users get the same panel eligibility, plus the inverse of the cw-* gate:
 * widgets this helper previously hid are restored (see restoreProGatedPanels).
 *
 * `isPro` is passed in (rather than read here) to keep this a pure config
 * helper with no service-state dependency, matching isPanelEntitled above.
 */
export function enforceFreePanelLimit(
  panelSettings: Record<string, PanelConfig>,
  isPro: boolean,
  variant: string = SITE_VARIANT,
): Record<string, PanelConfig> {
  if (isPro) return restoreProGatedPanels(panelSettings);

  const next: Record<string, PanelConfig> = {};
  for (const [key, config] of Object.entries(panelSettings)) {
    next[key] = { ...config };
  }

  // cw-* custom widgets are pro-only — never enabled on the free tier.
  // Stamp `proGated` so restoreProGatedPanels can tell this apart from a
  // widget the user hid themselves and put it back when they go Pro.
  for (const key of Object.keys(next)) {
    if (key.startsWith('cw-') && next[key]?.enabled) {
      next[key] = { ...next[key]!, enabled: false, proGated: true };
    }
  }

  const enabledKeys = Object.entries(next)
    .filter(([k, v]) => v.enabled && isFreePanelCapCounted(k, v, variant))
    .sort(([ka, a], [kb, b]) => (a.priority ?? 99) - (b.priority ?? 99) || ka.localeCompare(kb))
    .map(([k]) => k);

  // Stamp `proGated` for the same reason the cw-* gate above does: this is the
  // GATE disabling the panel, not the user. Without the marker the count cap
  // was a one-way door — App.enforceFreeTierLimits persists this map into
  // STORAGE_KEYS.panels, and restoreProGatedPanels only re-enables what is
  // marked, so a panel clamped during any window where the tier read as free
  // stayed `enabled: false` forever. Going Pro never brought it back: the panel
  // kept appearing in Cmd+K and as a checked box in settings while being absent
  // from the dashboard.
  for (const key of enabledKeys.slice(FREE_MAX_PANELS)) {
    next[key] = { ...next[key]!, enabled: false, proGated: true };
  }

  return next;
}

/**
 * Apply a USER-initiated enable/disable to a panel config.
 *
 * Every user toggle path must go through this. `proGated` means "the GATE owns
 * this disable"; the moment the user takes a position on the panel themselves,
 * the gate no longer owns it and the marker must go — otherwise a panel the
 * gate once clamped keeps the marker through a user re-enable, and a LATER
 * deliberate hide is indistinguishable from gate damage, so the next Pro
 * reconcile resurrects a panel the user chose to hide (and cloud-syncs that to
 * every device).
 *
 * Mutates in place: every call site already owns a live entry in the
 * panelSettings map it is about to persist.
 */
export function userSetPanelEnabled(config: PanelConfig, enabled: boolean): void {
  config.enabled = enabled;
  delete config.proGated;
}

/**
 * Inverse of `enforceFreePanelLimit`: re-enable panels the free-tier gate hid
 * (custom widgets or count-cap overflow), and clear the marker.
 *
 * Without this the gate is a one-way door. `enforceFreePanelLimit` writes
 * straight into STORAGE_KEYS.panels, so once a widget is disabled nothing
 * ever turns it back on — a user who upgrades to Pro (or whose Pro session
 * simply resolved late, see App.enforceFreeTierLimits) would find their
 * widgets permanently missing from the dashboard even though the specs are
 * still in wm-custom-widgets.
 *
 * Only panels carrying `proGated` are touched, so a panel the user hid
 * deliberately via settings stays hidden.
 */
export function restoreProGatedPanels(
  panelSettings: Record<string, PanelConfig>,
): Record<string, PanelConfig> {
  const next: Record<string, PanelConfig> = {};
  for (const [key, config] of Object.entries(panelSettings)) {
    if (config.proGated) {
      const { proGated: _proGated, ...rest } = config;
      next[key] = { ...rest, enabled: true };
    } else {
      next[key] = { ...config };
    }
  }
  return next;
}

/**
 * True while the session's tier is still unknowable, so the persisted
 * free-tier clamp must not run yet. Two windows qualify:
 *
 * - Clerk hasn't settled (`authPending`) — a signed-in Pro user is
 *   indistinguishable from an anonymous one.
 * - Clerk settled on a signed-in user but the Convex entitlement snapshot
 *   hasn't arrived (`hasUser && !entitlementLoaded`) — isEntitled() is
 *   deterministically false until the snapshot lands, so a Convex-only Pro
 *   subscriber would be clamped as free.
 *
 * `deadlineExceeded` is the AUTH_SETTLE_GRACE_MS backstop: once the grace
 * timer fires, enforcement proceeds with whatever tier signals exist, so a
 * snapshot that never arrives cannot defer the caps forever.
 *
 * Pure on plain booleans (no service imports) to keep this a config helper,
 * matching isPanelEntitled above.
 */
export function shouldDeferFreeTierEnforcement(
  authPending: boolean,
  hasUser: boolean,
  entitlementLoaded: boolean,
  deadlineExceeded: boolean,
): boolean {
  if (deadlineExceeded) return false;
  return authPending || (hasUser && !entitlementLoaded);
}

// ============================================
// VARIANT-AWARE EXPORTS
// ============================================
export const DEFAULT_PANELS: Record<string, PanelConfig> = Object.fromEntries(
  (VARIANT_DEFAULTS[SITE_VARIANT] ?? VARIANT_DEFAULTS['full'] ?? []).map(key =>
    [key, getEffectivePanelConfig(key, SITE_VARIANT)]
  )
);

export const DEFAULT_MAP_LAYERS = SITE_VARIANT === 'happy'
  ? HAPPY_MAP_LAYERS
  : SITE_VARIANT === 'tech'
    ? TECH_MAP_LAYERS
    : SITE_VARIANT === 'finance'
      ? FINANCE_MAP_LAYERS
      : SITE_VARIANT === 'commodity'
        ? COMMODITY_MAP_LAYERS
        : SITE_VARIANT === 'energy'
          ? ENERGY_MAP_LAYERS
          : FULL_MAP_LAYERS;

export const MOBILE_DEFAULT_MAP_LAYERS = SITE_VARIANT === 'happy'
  ? HAPPY_MOBILE_MAP_LAYERS
  : SITE_VARIANT === 'tech'
    ? TECH_MOBILE_MAP_LAYERS
    : SITE_VARIANT === 'finance'
      ? FINANCE_MOBILE_MAP_LAYERS
      : SITE_VARIANT === 'commodity'
        ? COMMODITY_MOBILE_MAP_LAYERS
        : SITE_VARIANT === 'energy'
          ? ENERGY_MOBILE_MAP_LAYERS
          : FULL_MOBILE_MAP_LAYERS;

/** Maps map-layer toggle keys to their data-freshness source IDs (single source of truth). */
export const LAYER_TO_SOURCE: Partial<Record<keyof MapLayers, DataSourceId[]>> = {
  military: ['opensky', 'wingbits'],
  ais: ['ais'],
  natural: ['usgs'],
  weather: ['weather'],
  canadaRoads: ['ontario_511', 'alberta_511', 'manitoba_511', 'toronto_roads', 'bc_open511'],
  outages: ['outages'],
  cyberThreats: ['cyber_threats'],
  protests: ['acled', 'gdelt_doc'],
  ucdpEvents: ['ucdp_events'],
  displacement: ['unhcr'],
  climate: ['climate'],
  sanctions: ['sanctions_pressure'],
  radiationWatch: ['radiation'],
};

// ============================================
// PANEL CATEGORY MAP
// ============================================
// Maps category keys to panel keys. Only categories with at least one
// matching panel in the user's active panel settings are shown.
const PANEL_CATEGORY_MAP_DEF = {
  // All variants — essential panels
  core: {
    labelKey: 'header.panelCatCore',
    panelKeys: ['map', 'live-news', 'live-webcams', 'windy-webcams', 'insights', 'strategic-posture', 'latest-brief'],
  },

  // Full (geopolitical) variant — marketsFinance/topical/dataTracking are
  // shared with the energy variant, which has no dedicated category block.
  intelligence: {
    labelKey: 'header.panelCatIntelligence',
    panelKeys: ['cii', 'strategic-risk', 'threat-timeline', 'intel', 'gdelt-intel', 'cascade', 'telegram-intel', 'x-intel', 'forecast', 'investigation-war-room', 'cross-source-signals', 'regional-intelligence', 'deduction', 'media-perspective', 'chat-analyst', 'thermal-escalation', 'social-velocity', 'geo-hubs'],
    variants: ['full'],
  },
  correlation: {
    labelKey: 'header.panelCatCorrelation',
    panelKeys: ['military-correlation', 'escalation-correlation', 'economic-correlation', 'disaster-correlation'],
    variants: ['full'],
  },
  regionalNews: {
    labelKey: 'header.panelCatRegionalNews',
    panelKeys: ['politics', 'us', 'europe', 'middleeast', 'africa', 'latam', 'asia'],
    variants: ['full'],
  },
  marketsFinance: {
    labelKey: 'header.panelCatMarketsFinance',
    panelKeys: ['commodities', 'energy-complex', 'energy-risk-overview', 'pipeline-status', 'storage-facility-map', 'oil-inventories', 'fuel-prices', 'chokepoint-strip', 'fuel-shortages', 'energy-disruptions', 'hormuz-tracker', 'energy-crisis', 'markets', 'economic', 'global-procurement', 'trade-policy', 'sanctions-pressure', 'supply-chain', 'china-corridors', 'china-activity-nowcast', 'finance', 'polymarket', 'macro-signals', 'gulf-economies', 'etf-flows', 'stablecoins', 'crypto', 'heatmap', 'aaii-sentiment', 'cot-positioning', 'earnings-calendar', 'material-events', 'economic-calendar', 'fear-greed', 'fsi', 'macro-tiles', 'market-breadth', 'news-market-correlation', 'liquidity-shifts', 'national-debt', 'positioning-247', 'wsb-ticker-scanner', 'yield-curve', 'gold-intelligence', 'bigmac', 'fx', 'market-implications'],
    variants: ['full', 'energy'],
  },
  topical: {
    labelKey: 'header.panelCatTopical',
    panelKeys: ['energy', 'gov', 'thinktanks', 'tech', 'ai', 'layoffs', 'science'],
    variants: ['full', 'energy'],
  },
  dataTracking: {
    labelKey: 'header.panelCatDataTracking',
    panelKeys: ['monitors', 'ukmto-incidents', 'satellite-fires', 'ucdp-events', 'displacement', 'climate', 'reservoir-levels', 'climate-news', 'population-exposure', 'security-advisories', 'toronto-safety', 'radiation-watch', 'grid-disruption-clock', 'oref-sirens', 'ukraine-sirens', 'world-clock', 'tech-readiness', 'disease-outbreaks', 'fao-food-price-index', 'grocery-basket', 'defense-patents'],
    variants: ['full', 'energy'],
  },

  // Tech variant
  techAi: {
    labelKey: 'header.panelCatTechAi',
    panelKeys: ['ai', 'tech', 'hardware', 'cloud', 'dev', 'github', 'producthunt', 'events', 'service-status', 'tech-readiness', 'internet-disruptions', 'tech-hubs'],
    variants: ['tech'],
  },
  startupsVc: {
    labelKey: 'header.panelCatStartupsVc',
    panelKeys: ['startups', 'vcblogs', 'regionalStartups', 'unicorns', 'accelerators', 'funding', 'ipo'],
    variants: ['tech'],
  },
  securityPolicy: {
    labelKey: 'header.panelCatSecurityPolicy',
    panelKeys: ['security', 'policy', 'ai-regulation'],
    variants: ['tech'],
  },
  techMarkets: {
    labelKey: 'header.panelCatMarkets',
    panelKeys: ['markets', 'finance', 'crypto', 'economic', 'global-procurement', 'sanctions-pressure', 'polymarket', 'macro-signals', 'etf-flows', 'stablecoins', 'layoffs', 'monitors', 'world-clock'],
    variants: ['tech'],
  },

  // Finance variant
  finMarkets: {
    labelKey: 'header.panelCatMarkets',
    panelKeys: ['markets', 'stock-analysis', 'stock-backtest', 'daily-market-brief', 'markets-news', 'heatmap', 'macro-signals', 'analysis', 'polymarket', 'nq-pulse', 'nq-catalysts', 'nq-news'],
    variants: ['finance'],
  },
  fixedIncomeFx: {
    labelKey: 'header.panelCatFixedIncomeFx',
    panelKeys: ['forex', 'fx', 'bonds'],
    variants: ['finance'],
  },
  finCommodities: {
    labelKey: 'header.panelCatCommodities',
    panelKeys: ['commodities', 'energy-complex', 'commodities-news'],
    variants: ['finance'],
  },
  cryptoDigital: {
    labelKey: 'header.panelCatCryptoDigital',
    panelKeys: ['crypto', 'crypto-heatmap', 'defi-tokens', 'ai-tokens', 'other-tokens', 'crypto-news', 'etf-flows', 'stablecoins', 'fintech'],
    variants: ['finance'],
  },
  centralBanksEcon: {
    labelKey: 'header.panelCatCentralBanks',
    panelKeys: ['centralbanks', 'economic', 'global-procurement', 'energy-complex', 'trade-policy', 'sanctions-pressure', 'supply-chain', 'china-corridors', 'china-activity-nowcast', 'economic-news'],
    variants: ['finance'],
  },
  dealsInstitutional: {
    labelKey: 'header.panelCatDeals',
    panelKeys: ['ipo', 'derivatives', 'institutional', 'fin-regulation'],
    variants: ['finance'],
  },
  gulfMena: {
    labelKey: 'header.panelCatGulfMena',
    panelKeys: ['gulf-economies', 'gcc-investments', 'gccNews', 'consumer-prices', 'monitors', 'world-clock'],
    variants: ['finance'],
  },

  // Commodity variant
  commodityPrices: {
    labelKey: 'header.panelCatCommodityPrices',
    panelKeys: ['commodities', 'energy-complex', 'gold-silver', 'energy', 'base-metals', 'critical-minerals', 'markets', 'heatmap', 'macro-signals'],
    variants: ['commodity'],
  },
  miningIndustry: {
    labelKey: 'header.panelCatMining',
    panelKeys: ['commodity-news', 'mining-news', 'mining-companies', 'supply-chain', 'china-corridors', 'china-activity-nowcast', 'commodity-regulation'],
    variants: ['commodity'],
  },
  commodityEcon: {
    labelKey: 'header.panelCatCommodityEcon',
    panelKeys: ['trade-policy', 'sanctions-pressure', 'economic', 'gulf-economies', 'gcc-investments', 'consumer-prices', 'finance', 'polymarket', 'airline-intel', 'world-clock', 'monitors'],
    variants: ['commodity'],
  },

  // Happy variant
  happyNews: {
    labelKey: 'header.panelCatHappyNews',
    panelKeys: ['positive-feed', 'progress', 'counters', 'spotlight', 'breakthroughs', 'digest'],
    variants: ['happy'],
  },
  happyPlanet: {
    labelKey: 'header.panelCatHappyPlanet',
    panelKeys: ['species', 'renewable', 'giving'],
    variants: ['happy'],
  },
} satisfies Record<PanelCategoryKey, { labelKey: string; panelKeys: string[]; variants?: string[] }>;

export const PANEL_CATEGORY_MAP: Record<string, { labelKey: string; panelKeys: string[]; variants?: string[] }> = PANEL_CATEGORY_MAP_DEF;

export interface VariantPanelCategory {
  key: string;
  labelKey: string;
  panelKeys: string[];
}

// Categories applicable to `variant`. By default only categories with at least
// one enabled panel are returned (used by the mobile category nav). Pass
// `{ includeDisabled: true }` in Settings so opt-in categories stay browsable.
export function getVariantPanelCategories(
  panelSettings: Record<string, PanelConfig>,
  variant: string,
  options: { includeDisabled?: boolean } = {},
): VariantPanelCategory[] {
  const includeDisabled = options.includeDisabled ?? false;
  return Object.entries(PANEL_CATEGORY_MAP)
    .filter(([, def]) => !def.variants || def.variants.includes(variant))
    .filter(([, def]) => def.panelKeys.some((pk) => (
      includeDisabled
        ? Object.prototype.hasOwnProperty.call(panelSettings, pk)
        : Boolean(panelSettings[pk]?.enabled)
    )))
    .map(([key, def]) => ({ key, labelKey: def.labelKey, panelKeys: def.panelKeys }));
}

/**
 * Count disabled panels available in the active variant's catalog for the
 * "+ Add panels (N more)" footer bar. Scoped to the active variant so the
 * count stays identical between a brand-new visit and subsequent reloads after
 * cross-variant ALL_PANELS keys are merged into storage.
 */
export function countAvailableHiddenPanels(
  panelSettings: Record<string, PanelConfig>,
  options: { isDesktopApp?: boolean; variant?: string } = {},
): number {
  const isDesktopApp = options.isDesktopApp ?? false;
  const variant = options.variant ?? SITE_VARIANT;
  const variantKeys = new Set(VARIANT_DEFAULTS[variant] ?? VARIANT_DEFAULTS.full ?? []);
  if (isDesktopApp) variantKeys.add('runtime-config');

  let count = 0;
  for (const key of variantKeys) {
    if (key === 'map' || key.startsWith('cw-')) continue;
    const panel = panelSettings[key];
    if (panel ? !panel.enabled : key !== 'runtime-config') {
      count += 1;
    }
  }
  return count;
}

// Enabled panels that carry a premium gate on the current surface — drives
// the mobile nav's PRO chip. getEffectivePanelConfig folds in per-variant
// premium overrides; unknown keys (custom widgets, MCP panels) resolve to a
// premium-less stub and drop out.
export function getProPanelKeys(
  panelSettings: Record<string, PanelConfig>,
  variant: string,
): string[] {
  return Object.keys(panelSettings).filter((key) =>
    panelSettings[key]?.enabled && Boolean(getEffectivePanelConfig(key, variant).premium),
  );
}

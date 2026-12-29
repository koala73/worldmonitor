import 'maplibre-gl/dist/maplibre-gl.css';
import '../styles/main.css';
import type { Map as MapLibreMap } from 'maplibre-gl';
import { DeckGLMap } from '../components/DeckGLMap';
import { MILITARY_BASES } from '@/config/military-bases';
import {
  SITE_VARIANT,
  INTEL_HOTSPOTS,
  CONFLICT_ZONES,
  GAMMA_IRRADIATORS,
  PIPELINES,
  STRATEGIC_WATERWAYS,
  PORTS,
  APT_GROUPS,
  STOCK_EXCHANGES,
  FINANCIAL_CENTERS,
  CENTRAL_BANKS,
  COMMODITY_HUBS,
  MINING_SITES,
  PROCESSING_PLANTS,
  COMMODITY_PORTS,
} from '../config';
// Tech-geo + ai-datacenters + geo-map tables imported directly so they stay off the eager @/config barrel (#4404).
import { STARTUP_HUBS, ACCELERATORS, TECH_HQS, CLOUD_REGIONS } from '../config/tech-geo';
import { AI_DATA_CENTERS } from '../config/ai-datacenters';
import { AI_RESEARCH_LABS } from '../config/ai-research-labs';
import { UNDERSEA_CABLES, NUCLEAR_FACILITIES, ECONOMIC_CENTERS, SPACEPORTS, CRITICAL_MINERALS } from '../config/geo-map';
import type { PositiveGeoEvent } from '../services/positive-events-geo';
import type { KindnessPoint } from '../services/kindness-data';
import type { PassTrack, TrackPoint } from '../services/orbital/track-geometry';
import type { SpeciesRecovery } from '../services/conservation-data';
import type { RenewableInstallation } from '../services/renewable-installations';
import type {
  AisDensityZone,
  AisDisruptionEvent,
  CableAdvisory,
  CyberThreat,
  InternetOutage,
  MapLayers,
  MilitaryBaseEnriched,
  MilitaryFlight,
  MilitaryFlightCluster,
  MilitaryVessel,
  MilitaryVesselCluster,
  NaturalEvent,
  NewsItem,
  RepairShip,
  SocialUnrestEvent,
} from '../types';
import type { AirportDelayAlert } from '../services/aviation';
import type { ClimateAnomaly } from '../services/climate';
import type { Earthquake } from '../services/earthquakes';
import type { DiseaseOutbreakItem } from '../services/disease-outbreaks';
import { I18N_RESOURCES_LOADED_EVENT, initI18n, t } from '../services/i18n';
import { setCachedFuelShortageRegistry } from '../shared/fuel-shortage-registry-store';
import { setCachedPipelineRegistries } from '../shared/pipeline-registry-store';
import { setCachedStorageFacilityRegistry } from '../shared/storage-facility-registry-store';
import type { WeatherAlert } from '../services/weather';
import { CHINA_LOGISTICS_CORRIDORS } from '../../shared/china-logistics-corridors';

type Scenario = 'alpha' | 'beta';
type HarnessVariant = 'full' | 'tech' | 'finance' | 'commodity' | 'energy' | 'happy';
type HarnessLayerKey = keyof MapLayers;
type PulseProtestScenario =
  | 'none'
  | 'recent-acled-riot'
  | 'recent-gdelt-riot'
  | 'recent-protest';
type NewsPulseScenario = 'none' | 'recent' | 'stale';

type LayerSnapshot = {
  id: string;
  dataCount: number;
};

type OverlaySnapshot = {
  protestMarkers: number;
  datacenterMarkers: number;
  techEventMarkers: number;
  techHQMarkers: number;
  hotspotMarkers: number;
};

type CameraState = {
  lon: number;
  lat: number;
  zoom: number;
};

type LiveTankerFixture = {
  mmsi: string;
  lat: number;
  lon: number;
  speed: number;
  shipType: number;
  name: string;
};

type VisualScenario = {
  id: string;
  variant: 'both' | HarnessVariant;
  enabledLayers: HarnessLayerKey[];
  camera: CameraState;
  expectedDeckLayers: string[];
  expectedSelectors: string[];
  includeNewsLocation?: boolean;
  /** Minimum data count per layer before the frame is ready, for data that loads after the first draw. */
  minDeckLayerCounts?: Record<string, number>;
};

type VisualScenarioSummary = {
  id: string;
  variant: 'both' | HarnessVariant;
};

type TradeAnimationProfileOptions = {
  displayFrames?: number;
  warmupFrames?: number;
  zoom?: number;
  enabledLayers?: HarnessLayerKey[];
  includeNews?: boolean;
};

type TradeAnimationProfileSample = {
  totalMs: number;
  jsBuildMs: number;
  updateLayersMs: number;
  deckCommitMs: number;
  layerCount: number;
  nuclearIdentityChanged: boolean;
  tripsIdentityChanged: boolean;
};

type TradeAnimationProfileResult = {
  displayFrames: number;
  warmupFrames: number;
  zoom: number;
  enabledLayers: HarnessLayerKey[];
  buildCount: number;
  hintCallCount: number;
  hintScanCount: number;
  samples: TradeAnimationProfileSample[];
  rafIntervalsMs: number[];
  longTasks: Array<{ name: string; duration: number; startTime: number }>;
  fixture: {
    nuclearCount: number;
    datacenterCount: number;
    routeSegments: number;
    trips: number;
    chokepoints: number;
    newsMarkers: number;
    layerIds: string[];
  };
  glRenderer: string | null;
};

type DeckLayerManager = {
  updateLayers: () => void;
};

type MapInternal = {
  updateLayers: (deferred?: boolean) => void;
  buildLayers: (deferHeavy?: boolean) => Array<{ id: string }>;
  updateZoomHints: () => void;
  container: HTMLElement;
  state: { layers: MapLayers };
  maplibreMap?: MapLibreMap;
  deckOverlay?: {
    setProps: (props: { layers?: unknown }) => void;
    _deck?: { layerManager?: DeckLayerManager };
  };
  tradeTrips: unknown[];
  tradeRouteSegments: unknown[];
  zoomHintGuard?: {
    shouldScan: (inputs: { zoom: number; layers: MapLayers }, toggleList: Element) => boolean;
  };
  stopPulseAnimation?: () => void;
  stopTradeAnimation: () => void;
};

type MapHarness = {
  ready: boolean;
  variant: HarnessVariant;
  seedAllDynamicData: () => void;
  setProtestsScenario: (scenario: Scenario) => void;
  setPulseProtestsScenario: (scenario: PulseProtestScenario) => void;
  setNewsPulseScenario: (scenario: NewsPulseScenario) => void;
  setHotspotActivityScenario: (scenario: 'none' | 'breaking') => void;
  forcePulseStartupElapsed: () => void;
  resetPulseStartupTime: () => void;
  isPulseAnimationRunning: () => boolean;
  setZoom: (zoom: number) => void;
  setLayersForSnapshot: (enabledLayers: HarnessLayerKey[]) => void;
  setCamera: (camera: CameraState) => void;
  enableDeterministicVisualMode: () => void;
  getVisualScenarios: () => VisualScenarioSummary[];
  prepareVisualScenario: (scenarioId: string) => boolean;
  isVisualScenarioReady: (scenarioId: string) => boolean;
  getDeckLayerSnapshot: () => LayerSnapshot[];
  getLayerDataCount: (layerId: string) => number;
  getLayerFirstScreenTransform: (layerId: string) => string | null;
  getFirstProtestTitle: () => string | null;
  getProtestClusterCount: () => number;
  getOverlaySnapshot: () => OverlaySnapshot;
  getCyberTooltipHtml: (indicator: string) => string;
  setOrbitalTrack: (track: PassTrack | null, marker?: TrackPoint | null) => void;
  setOrbitalTarget: (point: { lat: number; lon: number; lines?: string[] } | null) => void;
  moveOrbitalMarkerCountingRenders: (points: TrackPoint[]) => Promise<{ renders: number; marker: unknown }>;
  showChinaCorridor: (index?: number) => void;
  runTradeAnimationProfile: (
    options?: TradeAnimationProfileOptions,
  ) => Promise<TradeAnimationProfileResult>;
  destroy: () => void;
};

const isEnergyHarnessVariant = SITE_VARIANT === 'energy';

declare global {
  interface Window {
    __mapHarness?: MapHarness;
  }
}

const englishResourcesReady = new Promise<void>((resolve) => {
  window.addEventListener(I18N_RESOURCES_LOADED_EVENT, () => resolve(), { once: true });
});
await initI18n({ waitForFullTranslation: true });
if (t('components.deckgl.layerWarningTitle').startsWith('components.')) {
  await englishResourcesReady;
}

const app = document.getElementById('app');
if (!app) {
  throw new Error('Missing #app container for map harness');
}

app.style.width = '1280px';
app.style.height = '720px';
app.style.position = 'relative';
app.style.margin = '0 auto';

const allLayersEnabled: MapLayers = {
  gpsJamming: true,
  satellites: false,


  conflicts: true,
  bases: true,
  cables: true,
  pipelines: true,
  hotspots: true,
  ais: true,
  nuclear: true,
  irradiators: true,
  sanctions: true,
  weather: true,
  canadaRoads: true,
  canadaAlerts: true,
  economic: true,
  waterways: true,
  outages: true,
  cyberThreats: true,
  datacenters: true,
  protests: true,
  flights: true,
  military: true,
  natural: true,
  spaceports: true,
  minerals: true,
  fires: true,
  ucdpEvents: true,
  displacement: true,
  climate: true,
  startupHubs: true,
  cloudRegions: true,
  accelerators: true,
  techHQs: true,
  techEvents: true,
  aiLabs: true,
  stockExchanges: true,
  financialCenters: true,
  centralBanks: true,
  commodityHubs: true,
  gulfInvestments: true,
  positiveEvents: true,
  kindness: true,
  happiness: false,
  speciesRecovery: false,
  renewableInstallations: false,
  tradeRoutes: true,
  iranAttacks: false,
  ciiChoropleth: false,
  resilienceScore: false,
  dayNight: true,
  miningSites: false,
  processingPlants: false,
  commodityPorts: false,
  webcams: false,
  diseaseOutbreaks: true,
  storageFacilities: false,
  fuelShortages: false,
  liveTankers: false,
};

const allLayersDisabled: MapLayers = {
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
  datacenters: false,
  protests: false,
  flights: false,
  military: false,
  natural: false,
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
  commodityPorts: false,
  webcams: false,
  diseaseOutbreaks: false,
  storageFacilities: false,
  fuelShortages: false,
  liveTankers: false,
};

const SEEDED_NEWS_LOCATIONS: Array<{
  lat: number;
  lon: number;
  title: string;
  threatLevel: string;
}> = [
  {
    lat: 48.85,
    lon: 2.35,
    title: 'Harness News Item',
    threatLevel: 'high',
  },
];

const SEEDED_LIVE_TANKERS: LiveTankerFixture[] = [
  {
    mmsi: '111000111',
    lat: 26.45,
    lon: 56.22,
    speed: 0.2,
    shipType: 80,
    name: 'Harness VLCC Alpha',
  },
  {
    mmsi: '222000222',
    lat: 12.72,
    lon: 43.5,
    speed: 12.4,
    shipType: 82,
    name: 'Harness Aframax Beta',
  },
];

const SEEDED_POSITIVE_EVENTS: PositiveGeoEvent[] = [
  {
    lat: 37.77,
    lon: -122.42,
    name: 'Harness breakthrough expands clean water access',
    category: 'humanity-kindness',
    count: 12,
    timestamp: Date.now(),
  },
];

const SEEDED_KINDNESS_POINTS: KindnessPoint[] = [
  {
    lat: 51.5,
    lon: -0.12,
    name: 'Harness community aid network',
    description: 'Local volunteers coordinated emergency support.',
    intensity: 0.9,
    type: 'real',
    timestamp: Date.now(),
  },
];

const SEEDED_SPECIES_RECOVERY: SpeciesRecovery[] = [
  {
    id: 'e2e-species-recovery',
    commonName: 'Harness Falcon',
    scientificName: 'Falco harnessus',
    photoUrl: 'https://example.com/falcon.jpg',
    iucnCategory: 'Least Concern',
    populationTrend: 'increasing',
    recoveryStatus: 'recovering',
    populationData: [
      { year: 2015, value: 120 },
      { year: 2025, value: 420 },
    ],
    summaryText: 'Harness conservation recovery fixture.',
    source: 'e2e',
    region: 'Harness Reserve',
    lastUpdated: '2026-02-01',
    recoveryZone: {
      name: 'Harness Reserve',
      lat: -1.29,
      lon: 36.82,
    },
  },
];

const SEEDED_RENEWABLE_INSTALLATIONS: RenewableInstallation[] = [
  {
    id: 'e2e-renewable-installation',
    name: 'Harness Solar Park',
    type: 'solar',
    capacityMW: 500,
    country: 'US',
    lat: 34.05,
    lon: -117.2,
    status: 'operational',
    year: 2026,
  },
];

const SEEDED_DISEASE_OUTBREAKS: DiseaseOutbreakItem[] = [
  {
    id: 'e2e-disease-outbreak',
    disease: 'Harness Fever',
    location: 'Harness Province',
    countryCode: 'KE',
    alertLevel: 'warning',
    summary: 'Deterministic outbreak fixture for map smoke coverage.',
    sourceUrl: 'https://example.com/outbreak',
    publishedAt: Date.parse('2026-02-01T12:00:00.000Z'),
    sourceName: 'E2E Health Desk',
    lat: -1.29,
    lng: 36.82,
    cases: 37,
  },
];

const SEEDED_MILITARY_BASES: MilitaryBaseEnriched[] = (MILITARY_BASES as MilitaryBaseEnriched[])
  .map((base) => ({ ...base }));

const commodityAllLayersEnabled: MapLayers = {
  ...allLayersEnabled,
  miningSites: true,
  processingPlants: true,
  commodityPorts: true,
};

const energyAllLayersEnabled: MapLayers = {
  ...allLayersEnabled,
  // commodityPorts is base-false in allLayersEnabled post-#3925 isolation
  // refactor (was true in an earlier snapshot Greptile reviewed) — energy
  // explicitly enables it because the energy harness ships seeded port
  // fixtures; e2e/map-harness.spec.ts (npm run test:e2e:energy) expects
  // the Atlas deck layers these flags enable.
  commodityPorts: true,
  storageFacilities: true,
  fuelShortages: true,
  liveTankers: true,
};

const happyAllLayersEnabled: MapLayers = {
  ...allLayersEnabled,
  speciesRecovery: true,
  renewableInstallations: true,
};

const seededAllLayers: MapLayers = isEnergyHarnessVariant
  ? energyAllLayersEnabled
  : SITE_VARIANT === 'commodity'
  ? commodityAllLayersEnabled
  : SITE_VARIANT === 'happy'
  ? happyAllLayersEnabled
  : allLayersEnabled;

const initialLayers: MapLayers = {
  ...seededAllLayers,
  liveTankers: false,
};

const map = new DeckGLMap(app, {
  zoom: 5,
  pan: { x: 0, y: 0 },
  view: 'global',
  layers: initialLayers,
  // Keep harness deterministic regardless of wall-clock date.
  timeRange: 'all',
});

const DETERMINISTIC_BODY_CLASS = 'e2e-deterministic';

const internals = map as unknown as {
  buildLayers?: () => Array<{ id: string; props?: { data?: unknown } }>;
  maplibreMap?: MapLibreMap;
  getTooltip?: (info: { object?: unknown; layer?: { id?: string } }) => { html?: string } | null;
  newsLocationFirstSeen?: Map<string, number>;
  newsPulseIntervalId?: ReturnType<typeof setInterval> | null;
  startupTime?: number;
  stopPulseAnimation?: () => void;
  liveTankers?: LiveTankerFixture[];
  loadLiveTankers?: () => Promise<void>;
  serverBases?: MilitaryBaseEnriched[];
  serverBaseClusters?: unknown[];
  serverBasesLoaded?: boolean;
  fetchServerBases?: () => void;
  aptGroups?: typeof APT_GROUPS;
  aptGroupsLoaded?: boolean;
};

internals.loadLiveTankers = async (): Promise<void> => {
  internals.liveTankers = SEEDED_LIVE_TANKERS.map((tanker) => ({ ...tanker }));
};

const seedHarnessBases = (): void => {
  internals.serverBases = SEEDED_MILITARY_BASES.map((base) => ({ ...base }));
  internals.serverBaseClusters = [];
  internals.serverBasesLoaded = true;
};

const seedHarnessAptGroups = (): void => {
  internals.aptGroups = APT_GROUPS;
  internals.aptGroupsLoaded = true;
};

// Keep the harness deterministic: the live RPC path can legitimately return an
// empty viewport payload in local/dev runs, which would wipe the shared
// `bases-layer` snapshot even though the harness is meant to exercise the
// renderer with seeded fixture data.
if (new URLSearchParams(window.location.search).get('serverBases') !== '1') {
  internals.fetchServerBases = (): void => {
    seedHarnessBases();
  };
  seedHarnessBases();
}
seedHarnessAptGroups();

const buildLayerState = (enabledLayers: HarnessLayerKey[]): MapLayers => {
  const next: MapLayers = { ...allLayersDisabled };
  for (const key of enabledLayers) {
    next[key] = true;
  }
  return next;
};

const setLayersForSnapshot = (enabledLayers: HarnessLayerKey[]): void => {
  map.setLayers(buildLayerState(enabledLayers));
};

const setCamera = (camera: CameraState): void => {
  const maplibreMap = internals.maplibreMap;
  if (!maplibreMap) return;
  maplibreMap.jumpTo({
    center: [camera.lon, camera.lat],
    zoom: camera.zoom,
  });
  map.render();
};

const getDataCount = (data: unknown): number => {
  if (Array.isArray(data)) return data.length;
  if (
    data &&
    typeof data === 'object' &&
    'type' in data &&
    (data as { type?: string }).type === 'FeatureCollection' &&
    'features' in data &&
    Array.isArray((data as { features?: unknown[] }).features)
  ) {
    return (data as { features: unknown[] }).features.length;
  }
  if (
    data &&
    typeof data === 'object' &&
    'length' in data &&
    typeof (data as { length?: unknown }).length === 'number'
  ) {
    return Number((data as { length: number }).length);
  }
  return data ? 1 : 0;
};

const normalizeLayerSnapshotId = (layerId: string): string =>
  layerId === 'conflict-zones-layer-country-geometry'
    ? 'conflict-zones-layer'
    : layerId;

const getDeckLayerSnapshot = (): LayerSnapshot[] => {
  const layers = internals.buildLayers?.() ?? [];
  const counts = new Map<string, number>();

  for (const layer of layers) {
    const layerId = normalizeLayerSnapshotId(layer.id);
    const dataCount = getDataCount(layer.props?.data);
    const previous = counts.get(layerId) ?? 0;
    if (dataCount > previous) {
      counts.set(layerId, dataCount);
    }
  }

  return [...counts.entries()].map(([id, dataCount]) => ({ id, dataCount }));
};

const getLayerDataCount = (layerId: string): number => {
  return getDeckLayerSnapshot().find((layer) => layer.id === layerId)?.dataCount ?? 0;
};

const waitAnimationFrames = (count: number, onFrame?: (now: number) => void): Promise<void> => {
  return new Promise((resolve) => {
    let seen = 0;
    const tick = (now: number) => {
      onFrame?.(now);
      seen += 1;
      if (seen >= count) {
        resolve();
        return;
      }
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
};

const readGlRenderer = (): string | null => {
  const canvas = document.querySelector('#deckgl-basemap canvas') as HTMLCanvasElement | null;
  const gl = canvas?.getContext('webgl2') ?? canvas?.getContext('webgl');
  if (!gl) return null;
  const ext = gl.getExtension('WEBGL_debug_renderer_info');
  if (!ext) return gl.getParameter(gl.RENDERER);
  return gl.getParameter(ext.UNMASKED_RENDERER_WEBGL);
};

const TRADE_ANIMATION_PROFILE_LAYERS: HarnessLayerKey[] = ['nuclear', 'datacenters', 'tradeRoutes'];

const runTradeAnimationProfile = async (
  options: TradeAnimationProfileOptions = {},
): Promise<TradeAnimationProfileResult> => {
  const displayFrames = options.displayFrames ?? 61;
  const warmupFrames = options.warmupFrames ?? 20;
  const zoom = options.zoom ?? 5;
  const enabledLayers = options.enabledLayers ?? TRADE_ANIMATION_PROFILE_LAYERS;
  const includeNews = options.includeNews ?? true;

  const mapInternal = map as unknown as MapInternal;
  mapInternal.stopPulseAnimation?.();
  map.setProtests([]);
  map.updateHotspotActivity([]);
  setLayersForSnapshot(enabledLayers);
  map.setNewsLocations(includeNews ? SEEDED_NEWS_LOCATIONS : []);
  if (includeNews) makeNewsLocationsNonRecent();
  else internals.newsLocationFirstSeen?.clear();
  mapInternal.stopPulseAnimation?.();
  // Europe/Mediterranean keeps facilities, a news marker and trade routes in view.
  setCamera({ lon: 15, lat: 42, zoom });
  map.setRenderPaused(false);
  map.render();

  const origUpdate = mapInternal.updateLayers;
  const origBuild = mapInternal.buildLayers;
  const origHints = mapInternal.updateZoomHints;
  const overlay = mapInternal.deckOverlay;
  const layerManager = overlay?._deck?.layerManager;
  const origLayerUpdate = layerManager?.updateLayers;
  if (!layerManager || !origLayerUpdate) throw new Error('deck.gl layer manager unavailable: profile is not valid');
  const layerManagerPrototype = Object.getPrototypeOf(layerManager) as DeckLayerManager;
  const hintGuard = mapInternal.zoomHintGuard;
  const origShouldScan = hintGuard?.shouldScan;
  if (!hintGuard || !origShouldScan) throw new Error('Zoom hint guard unavailable: profile is not valid');

  let inUpdate = false;
  let lastJsBuild = 0;
  let lastDeckCommit = 0;
  let lastLayerCount = 0;
  let lastNuclear: { id: string } | null = null;
  let lastTrips: { id: string } | null = null;
  let buildCount = 0;
  let hintCallCount = 0;
  let hintScanCount = 0;
  const samples: TradeAnimationProfileSample[] = [];
  const rafIntervalsMs: number[] = [];
  const longTasks: Array<{ name: string; duration: number; startTime: number }> = [];

  let observer: PerformanceObserver | null = null;
  try {
    observer = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        longTasks.push({
          name: entry.name,
          duration: entry.duration,
          startTime: entry.startTime,
        });
      }
    });
    observer.observe({ type: 'longtask', buffered: true });
  } catch {
    observer = null;
  }

  mapInternal.buildLayers = function wrappedBuildLayers(deferHeavy?: boolean) {
    const started = performance.now();
    const layers = origBuild.call(this, deferHeavy);
    if (inUpdate) {
      lastJsBuild = performance.now() - started;
      lastLayerCount = layers.length;
      buildCount += 1;
      const nuclear = layers.find((layer) => layer.id === 'nuclear-layer') ?? null;
      const trips = layers.find((layer) => layer.id === 'trade-route-trips-layer') ?? null;
      lastNuclear = nuclear;
      lastTrips = trips;
    }
    return layers;
  };

  const applyDeckCommit = (elapsed: number): void => {
    const last = samples[samples.length - 1];
    if (last) {
      last.deckCommitMs += elapsed;
      last.totalMs = last.updateLayersMs + last.deckCommitMs;
      return;
    }
    lastDeckCommit += elapsed;
  };

  if (layerManager && origLayerUpdate) {
    // deck.gl queues layers in setProps; matching, lifecycle, and attribute
    // rebuilds run later in LayerManager.updateLayers during the map render.
    layerManagerPrototype.updateLayers = function wrappedLayerManagerUpdate() {
      if (this !== layerManager) return origLayerUpdate.call(this);
      const started = performance.now();
      origLayerUpdate.call(layerManager);
      applyDeckCommit(performance.now() - started);
    };
  }

  hintGuard.shouldScan = function wrappedShouldScan(inputs, toggleList) {
    const shouldScan = origShouldScan.call(this, inputs, toggleList);
    if (shouldScan) hintScanCount += 1;
    return shouldScan;
  };
  mapInternal.updateZoomHints = function wrappedUpdateZoomHints() {
    hintCallCount += 1;
    origHints.call(this);
  };

  mapInternal.updateLayers = function wrappedUpdateLayers(deferred?: boolean) {
    inUpdate = true;
    const previousNuclear = lastNuclear;
    const previousTrips = lastTrips;
    lastJsBuild = 0;
    lastLayerCount = 0;
    const sample: TradeAnimationProfileSample = {
      totalMs: 0,
      jsBuildMs: 0,
      updateLayersMs: 0,
      deckCommitMs: lastDeckCommit,
      layerCount: 0,
      nuclearIdentityChanged: false,
      tripsIdentityChanged: false,
    };
    lastDeckCommit = 0;
    samples.push(sample);
    const updateStarted = performance.now();
    try {
      origUpdate.call(this, deferred);
    } finally {
      inUpdate = false;
    }
    sample.updateLayersMs = performance.now() - updateStarted;
    sample.jsBuildMs = lastJsBuild;
    sample.layerCount = lastLayerCount;
    sample.nuclearIdentityChanged = Boolean(lastNuclear) && lastNuclear !== previousNuclear;
    sample.tripsIdentityChanged = Boolean(lastTrips) && lastTrips !== previousTrips;
    sample.totalMs = sample.updateLayersMs + sample.deckCommitMs;
  };

  try {
    await waitAnimationFrames(warmupFrames);
    buildCount = 0;
    hintCallCount = 0;
    hintScanCount = 0;
    samples.length = 0;
    longTasks.length = 0;
    lastDeckCommit = 0;
    lastJsBuild = 0;
    lastNuclear = null;
    lastTrips = null;

    let previousRaf = 0;
    await waitAnimationFrames(displayFrames, (now) => {
      if (previousRaf > 0) rafIntervalsMs.push(now - previousRaf);
      previousRaf = now;
    });
    mapInternal.stopTradeAnimation();
    // Flush a deferred LayerManager.updateLayers that is still queued after
    // the last animation-driven setProps.
    await waitAnimationFrames(2);

    const snapshot = getDeckLayerSnapshot();
    return {
      displayFrames,
      warmupFrames,
      zoom,
      enabledLayers,
      buildCount,
      hintCallCount,
      hintScanCount,
      samples,
      rafIntervalsMs,
      longTasks,
      fixture: {
        nuclearCount: getLayerDataCount('nuclear-layer'),
        datacenterCount: getLayerDataCount('datacenters-layer'),
        routeSegments: enabledLayers.includes('tradeRoutes') ? mapInternal.tradeRouteSegments.length : 0,
        trips: enabledLayers.includes('tradeRoutes') ? mapInternal.tradeTrips.length : 0,
        chokepoints: getLayerDataCount('trade-chokepoints-layer'),
        newsMarkers: getLayerDataCount('news-locations-layer'),
        layerIds: snapshot.map((layer) => layer.id),
      },
      glRenderer: readGlRenderer(),
    };
  } finally {
    observer?.disconnect();
    mapInternal.updateLayers = origUpdate;
    mapInternal.buildLayers = origBuild;
    mapInternal.updateZoomHints = origHints;
    hintGuard.shouldScan = origShouldScan;
    layerManagerPrototype.updateLayers = origLayerUpdate;
  }
};

const getLayerFirstScreenTransform = (layerId: string): string | null => {
  const maplibreMap = internals.maplibreMap;
  if (!maplibreMap) return null;

  const layers = internals.buildLayers?.() ?? [];
  const target = layers.find((layer) => normalizeLayerSnapshotId(layer.id) === layerId);
  const data = target?.props?.data;
  if (!Array.isArray(data) || data.length === 0) return null;

  const first = data[0] as {
    lon?: number;
    lng?: number;
    longitude?: number;
    lat?: number;
    latitude?: number;
  };

  const lon = first.lon ?? first.lng ?? first.longitude;
  const lat = first.lat ?? first.latitude;
  if (!Number.isFinite(lon) || !Number.isFinite(lat)) return null;

  const point = maplibreMap.project([lon as number, lat as number]);
  return `translate(${point.x.toFixed(2)}px, ${point.y.toFixed(2)}px)`;
};

const getFirstProtestTitle = (): string | null => {
  const layers = internals.buildLayers?.() ?? [];
  const protestLayer = layers.find((layer) => layer.id === 'protest-clusters-layer');
  const data = protestLayer?.props?.data;
  if (!Array.isArray(data) || data.length === 0) return null;

  const first = data[0] as { items?: Array<{ title?: string }> };
  const title = first.items?.[0]?.title;
  return typeof title === 'string' ? title : null;
};

const getProtestClusterCount = (): number => {
  return getLayerDataCount('protest-clusters-layer');
};

const getOverlaySnapshot = (): OverlaySnapshot => ({
  protestMarkers: document.querySelectorAll('.protest-marker').length,
  datacenterMarkers: document.querySelectorAll('.datacenter-marker').length,
  techEventMarkers: document.querySelectorAll('.tech-event-marker').length,
  techHQMarkers: document.querySelectorAll('.tech-hq-marker').length,
  hotspotMarkers: document.querySelectorAll('.hotspot').length,
});

const toCamera = (lon: number, lat: number, zoom: number): CameraState => ({
  lon,
  lat,
  zoom,
});

const firstLatLon = <T extends { lat: number; lon: number }>(
  items: T[],
  fallback: [number, number]
): [number, number] => {
  const first = items[0];
  if (!first) return fallback;
  return [first.lon, first.lat];
};

const firstPathPoint = <T extends { points: [number, number][] }>(
  items: T[],
  fallback: [number, number]
): [number, number] => {
  const firstPoint = items[0]?.points?.[0];
  if (!firstPoint || firstPoint.length < 2) return fallback;
  return [firstPoint[0], firstPoint[1]];
};

const firstConflictPoint = (fallback: [number, number]): [number, number] => {
  const coords = CONFLICT_ZONES[0]?.coords?.[0];
  if (!coords || coords.length < 2) return fallback;
  return [coords[0], coords[1]];
};

const seededCameras = {
  ais: toCamera(55.0, 25.0, 5.2),
  weather: toCamera(-80.2, 25.7, 5.2),
  outages: toCamera(-0.1, 51.5, 5.2),
  cyber: toCamera(-0.12, 51.5, 5.2),
  protests: toCamera(0.2, 20.1, 5.2),
  flights: toCamera(-73.9, 40.4, 5.2),
  military: toCamera(56.3, 26.1, 5.2),
  natural: toCamera(-118.2, 34.1, 4.8),
  fires: toCamera(-60.1, -5.4, 5.0),
  techEvents: toCamera(-122.42, 37.77, 5.2),
  news: toCamera(2.35, 48.85, 5.0),
  positiveEvents: toCamera(-122.42, 37.77, 5.2),
  kindness: toCamera(-0.12, 51.5, 5.2),
  speciesRecovery: toCamera(36.82, -1.29, 5.2),
  renewableInstallations: toCamera(-117.2, 34.05, 5.2),
  diseaseOutbreaks: toCamera(36.82, -1.29, 5.2),
};

const [conflictLon, conflictLat] = firstConflictPoint([36.0, 35.0]);
const [baseLon, baseLat] = firstLatLon(MILITARY_BASES, [44.0, 33.0]);
const [cableLon, cableLat] = firstPathPoint(UNDERSEA_CABLES, [38.0, 20.0]);
const [pipelineLon, pipelineLat] = firstPathPoint(PIPELINES, [45.0, 30.0]);
const [hotspotLon, hotspotLat] = firstLatLon(INTEL_HOTSPOTS, [0.0, 20.0]);
const [nuclearLon, nuclearLat] = firstLatLon(NUCLEAR_FACILITIES, [14.0, 50.0]);
const [irradiatorLon, irradiatorLat] = firstLatLon(GAMMA_IRRADIATORS, [12.0, 50.0]);
const [waterwayLon, waterwayLat] = firstLatLon(STRATEGIC_WATERWAYS, [32.0, 30.0]);
const [economicLon, economicLat] = firstLatLon(ECONOMIC_CENTERS, [-74.0, 40.7]);
const [datacenterLon, datacenterLat] = firstLatLon(AI_DATA_CENTERS, [-121.9, 37.3]);
const [spaceportLon, spaceportLat] = firstLatLon(SPACEPORTS, [-80.6, 28.6]);
const [mineralLon, mineralLat] = firstLatLon(CRITICAL_MINERALS, [135.0, -27.0]);
const [startupLon, startupLat] = firstLatLon(STARTUP_HUBS, [-122.08, 37.38]);
const [acceleratorLon, acceleratorLat] = firstLatLon(ACCELERATORS, [-122.41, 37.77]);
const [techHQLon, techHQLat] = firstLatLon(TECH_HQS, [-122.0, 37.3]);
const [cloudRegionLon, cloudRegionLat] = firstLatLon(CLOUD_REGIONS, [-122.3, 37.6]);
const [aiLabLon, aiLabLat] = firstLatLon(AI_RESEARCH_LABS, [-122.4, 37.8]);
const [aptLon, aptLat] = firstLatLon(APT_GROUPS, [116.4, 39.9]);
const [portLon, portLat] = firstLatLon(PORTS, [32.5, 29.9]);
const [exchangeLon, exchangeLat] = firstLatLon(STOCK_EXCHANGES, [-74.0, 40.7]);
const [financialCenterLon, financialCenterLat] = firstLatLon(FINANCIAL_CENTERS, [-74.0, 40.7]);
const [centralBankLon, centralBankLat] = firstLatLon(CENTRAL_BANKS, [-77.0, 38.9]);
const [commodityHubLon, commodityHubLat] = firstLatLon(COMMODITY_HUBS, [-87.6, 41.8]);
const [miningSiteLon, miningSiteLat] = firstLatLon(MINING_SITES, [-116.12, 40.73]);
const [processingPlantLon, processingPlantLat] = firstLatLon(PROCESSING_PLANTS, [121.5, -30.7]);
const [commodityPortLon, commodityPortLat] = firstLatLon(COMMODITY_PORTS, [32.5, 29.9]);

const VISUAL_SCENARIOS: VisualScenario[] = [
  {
    id: 'conflicts-z4',
    variant: 'both',
    enabledLayers: ['conflicts'],
    camera: toCamera(conflictLon, conflictLat, 4.0),
    expectedDeckLayers: ['conflict-zones-layer'],
    expectedSelectors: [],
  },
  {
    id: 'bases-z5',
    variant: 'both',
    enabledLayers: ['bases'],
    camera: toCamera(baseLon, baseLat, 5.2),
    expectedDeckLayers: ['bases-layer'],
    expectedSelectors: [],
  },
  {
    id: 'cables-z4',
    variant: 'both',
    enabledLayers: ['cables'],
    camera: toCamera(cableLon, cableLat, 4.2),
    expectedDeckLayers: ['cables-layer', 'cable-advisories-layer', 'repair-ships-layer'],
    expectedSelectors: [],
  },
  {
    id: 'pipelines-z4',
    variant: 'both',
    enabledLayers: ['pipelines'],
    camera: toCamera(pipelineLon, pipelineLat, 4.2),
    expectedDeckLayers: ['pipelines-layer'],
    expectedSelectors: [],
  },
  {
    id: 'hotspots-z4',
    variant: 'both',
    enabledLayers: ['hotspots'],
    camera: toCamera(hotspotLon, hotspotLat, 4.2),
    expectedDeckLayers: ['hotspots-layer'],
    expectedSelectors: [],
  },
  {
    id: 'ais-z5',
    variant: 'both',
    enabledLayers: ['ais'],
    camera: seededCameras.ais,
    expectedDeckLayers: ['ais-density-layer', 'ais-disruptions-layer', 'ports-layer'],
    expectedSelectors: [],
  },
  {
    id: 'ports-z5',
    variant: 'both',
    enabledLayers: ['ais'],
    camera: toCamera(portLon, portLat, 5.2),
    expectedDeckLayers: ['ports-layer'],
    expectedSelectors: [],
  },
  {
    id: 'nuclear-z5',
    variant: 'both',
    enabledLayers: ['nuclear'],
    camera: toCamera(nuclearLon, nuclearLat, 5.2),
    expectedDeckLayers: ['nuclear-layer'],
    expectedSelectors: [],
  },
  {
    id: 'irradiators-z5',
    variant: 'both',
    enabledLayers: ['irradiators'],
    camera: toCamera(irradiatorLon, irradiatorLat, 5.2),
    expectedDeckLayers: ['irradiators-layer'],
    expectedSelectors: [],
  },
  {
    id: 'weather-z5',
    variant: 'both',
    enabledLayers: ['weather'],
    camera: seededCameras.weather,
    expectedDeckLayers: ['weather-layer'],
    expectedSelectors: [],
  },
  {
    id: 'economic-z5',
    variant: 'both',
    enabledLayers: ['economic'],
    camera: toCamera(economicLon, economicLat, 5.1),
    expectedDeckLayers: ['economic-centers-layer'],
    expectedSelectors: [],
  },
  {
    id: 'waterways-z5',
    variant: 'both',
    enabledLayers: ['waterways'],
    camera: toCamera(waterwayLon, waterwayLat, 5.1),
    expectedDeckLayers: ['waterways-layer'],
    expectedSelectors: [],
  },
  {
    id: 'outages-z5',
    variant: 'both',
    enabledLayers: ['outages'],
    camera: seededCameras.outages,
    expectedDeckLayers: ['outages-layer'],
    expectedSelectors: [],
  },
  {
    id: 'cyber-z5',
    variant: 'both',
    enabledLayers: ['cyberThreats'],
    camera: seededCameras.cyber,
    expectedDeckLayers: ['cyber-threats-layer'],
    expectedSelectors: [],
  },
  {
    id: 'datacenters-z3',
    variant: 'both',
    enabledLayers: ['datacenters'],
    camera: toCamera(datacenterLon, datacenterLat, 3.0),
    expectedDeckLayers: ['datacenters-layer'],
    expectedSelectors: [],
    // The general sites load at idle after the AI campuses draw; wait for them so the frame is complete.
    minDeckLayerCounts: { 'datacenters-layer': AI_DATA_CENTERS.length + 1 },
  },
  {
    id: 'datacenters-z6',
    variant: 'both',
    enabledLayers: ['datacenters'],
    camera: toCamera(datacenterLon, datacenterLat, 6.0),
    expectedDeckLayers: ['datacenters-layer'],
    expectedSelectors: [],
    // The general sites load at idle after the AI campuses draw; wait for them so the frame is complete.
    minDeckLayerCounts: { 'datacenters-layer': AI_DATA_CENTERS.length + 1 },
  },
  {
    id: 'protests-z5',
    variant: 'both',
    enabledLayers: ['protests'],
    camera: seededCameras.protests,
    expectedDeckLayers: ['protest-clusters-layer'],
    expectedSelectors: [],
  },
  {
    id: 'flights-z5',
    variant: 'both',
    enabledLayers: ['flights'],
    camera: seededCameras.flights,
    expectedDeckLayers: ['flight-delays-layer'],
    expectedSelectors: [],
  },
  {
    id: 'military-z5',
    variant: 'both',
    enabledLayers: ['military'],
    camera: seededCameras.military,
    expectedDeckLayers: [
      'military-vessels-layer',
      'military-vessel-clusters-layer',
      'military-flights-layer',
      'military-flight-clusters-layer',
    ],
    expectedSelectors: [],
  },
  {
    id: 'natural-z5',
    variant: 'both',
    enabledLayers: ['natural'],
    camera: seededCameras.natural,
    expectedDeckLayers: ['earthquakes-layer', 'natural-events-layer'],
    expectedSelectors: [],
  },
  {
    id: 'spaceports-z5',
    variant: 'both',
    enabledLayers: ['spaceports'],
    camera: toCamera(spaceportLon, spaceportLat, 5.1),
    expectedDeckLayers: ['spaceports-layer'],
    expectedSelectors: [],
  },
  {
    id: 'minerals-z5',
    variant: 'both',
    enabledLayers: ['minerals'],
    camera: toCamera(mineralLon, mineralLat, 5.1),
    expectedDeckLayers: ['minerals-layer'],
    expectedSelectors: [],
  },
  {
    id: 'fires-z5',
    variant: 'both',
    enabledLayers: ['fires'],
    camera: seededCameras.fires,
    expectedDeckLayers: ['fires-layer'],
    expectedSelectors: [],
  },
  {
    id: 'news-z5',
    variant: 'both',
    enabledLayers: [],
    camera: seededCameras.news,
    expectedDeckLayers: ['news-locations-layer'],
    expectedSelectors: [],
    includeNewsLocation: true,
  },
  {
    id: 'apt-groups-z5',
    variant: 'full',
    // APT markers are gated on cyberThreats in DeckGLMap (lazy-loaded).
    enabledLayers: ['cyberThreats'],
    camera: toCamera(aptLon, aptLat, 5.1),
    expectedDeckLayers: ['apt-groups-layer'],
    expectedSelectors: [],
  },
  {
    id: 'startup-hubs-z5',
    variant: 'tech',
    enabledLayers: ['startupHubs'],
    camera: toCamera(startupLon, startupLat, 5.2),
    expectedDeckLayers: ['startup-hubs-layer'],
    expectedSelectors: [],
  },
  {
    id: 'accelerators-z5',
    variant: 'tech',
    enabledLayers: ['accelerators'],
    camera: toCamera(acceleratorLon, acceleratorLat, 5.2),
    expectedDeckLayers: ['accelerators-layer'],
    expectedSelectors: [],
  },
  {
    id: 'ai-labs-z5',
    variant: 'tech',
    enabledLayers: ['aiLabs'],
    camera: toCamera(aiLabLon, aiLabLat, 5.2),
    expectedDeckLayers: ['ai-labs-layer'],
    expectedSelectors: [],
  },
  {
    id: 'cloud-regions-z5',
    variant: 'tech',
    enabledLayers: ['cloudRegions'],
    camera: toCamera(cloudRegionLon, cloudRegionLat, 5.2),
    expectedDeckLayers: ['cloud-regions-layer'],
    expectedSelectors: [],
  },
  {
    id: 'tech-hqs-z5',
    variant: 'tech',
    enabledLayers: ['techHQs'],
    camera: toCamera(techHQLon, techHQLat, 5.2),
    expectedDeckLayers: ['tech-hq-clusters-layer'],
    expectedSelectors: [],
  },
  {
    id: 'tech-events-z5',
    variant: 'tech',
    enabledLayers: ['techEvents'],
    camera: seededCameras.techEvents,
    expectedDeckLayers: ['tech-event-clusters-layer'],
    expectedSelectors: [],
  },
  {
    id: 'stock-exchanges-z5',
    variant: 'finance',
    enabledLayers: ['stockExchanges'],
    camera: toCamera(exchangeLon, exchangeLat, 5.2),
    expectedDeckLayers: ['stock-exchanges-layer'],
    expectedSelectors: [],
  },
  {
    id: 'financial-centers-z5',
    variant: 'finance',
    enabledLayers: ['financialCenters'],
    camera: toCamera(financialCenterLon, financialCenterLat, 5.2),
    expectedDeckLayers: ['financial-centers-layer'],
    expectedSelectors: [],
  },
  {
    id: 'central-banks-z5',
    variant: 'finance',
    enabledLayers: ['centralBanks'],
    camera: toCamera(centralBankLon, centralBankLat, 5.2),
    expectedDeckLayers: ['central-banks-layer'],
    expectedSelectors: [],
  },
  {
    id: 'commodity-hubs-z5',
    variant: 'finance',
    enabledLayers: ['commodityHubs'],
    camera: toCamera(commodityHubLon, commodityHubLat, 5.2),
    expectedDeckLayers: ['commodity-hubs-layer'],
    expectedSelectors: [],
  },
  {
    id: 'mining-sites-z5',
    variant: 'commodity',
    enabledLayers: ['miningSites'],
    camera: toCamera(miningSiteLon, miningSiteLat, 5.2),
    expectedDeckLayers: ['mining-sites-layer'],
    expectedSelectors: [],
  },
  {
    id: 'processing-plants-z5',
    variant: 'commodity',
    enabledLayers: ['processingPlants'],
    camera: toCamera(processingPlantLon, processingPlantLat, 5.2),
    expectedDeckLayers: ['processing-plants-layer'],
    expectedSelectors: [],
  },
  {
    id: 'commodity-ports-z5',
    variant: 'commodity',
    enabledLayers: ['commodityPorts'],
    camera: toCamera(commodityPortLon, commodityPortLat, 5.2),
    expectedDeckLayers: ['commodity-ports-layer'],
    expectedSelectors: [],
  },
  {
    id: 'positive-events-z5',
    variant: 'happy',
    enabledLayers: ['positiveEvents'],
    camera: seededCameras.positiveEvents,
    expectedDeckLayers: ['positive-events-layer'],
    expectedSelectors: [],
  },
  {
    id: 'kindness-z5',
    variant: 'happy',
    enabledLayers: ['kindness'],
    camera: seededCameras.kindness,
    expectedDeckLayers: ['kindness-layer'],
    expectedSelectors: [],
  },
  {
    id: 'species-recovery-z5',
    variant: 'happy',
    enabledLayers: ['speciesRecovery'],
    camera: seededCameras.speciesRecovery,
    expectedDeckLayers: ['species-recovery-layer'],
    expectedSelectors: [],
  },
  {
    id: 'renewable-installations-z5',
    variant: 'happy',
    enabledLayers: ['renewableInstallations'],
    camera: seededCameras.renewableInstallations,
    expectedDeckLayers: ['renewable-installations-layer'],
    expectedSelectors: [],
  },
  {
    id: 'disease-outbreaks-z5',
    variant: 'full',
    enabledLayers: ['diseaseOutbreaks'],
    camera: seededCameras.diseaseOutbreaks,
    expectedDeckLayers: ['disease-outbreaks-layer'],
    expectedSelectors: [],
  },
  // Note: `sanctions` has no map renderer in DeckGLMap today; excluded from visual scenarios.
];

const visualScenarioMap = new Map(VISUAL_SCENARIOS.map((scenario) => [scenario.id, scenario]));

const filterScenariosForVariant = (variant: HarnessVariant): VisualScenario[] => {
  return VISUAL_SCENARIOS.filter(
    (scenario) => scenario.variant === 'both' || scenario.variant === variant
  );
};

const currentHarnessVariant: HarnessVariant = SITE_VARIANT === 'tech'
  ? 'tech'
  : SITE_VARIANT === 'energy'
  ? 'energy'
  : SITE_VARIANT === 'finance'
  ? 'finance'
  : SITE_VARIANT === 'commodity'
  ? 'commodity'
  : SITE_VARIANT === 'happy'
  ? 'happy'
  : 'full';

const buildProtests = (scenario: Scenario): SocialUnrestEvent[] => {
  const title =
    scenario === 'alpha' ? 'Scenario Alpha Protest' : 'Scenario Beta Protest';
  const baseTime =
    scenario === 'alpha'
      ? new Date('2026-02-01T12:00:00.000Z')
      : new Date('2026-02-01T13:00:00.000Z');

  return [
    {
      id: `e2e-protest-${scenario}`,
      title,
      summary: `${title} summary`,
      eventType: 'riot',
      city: 'Harness City',
      country: 'Harnessland',
      lat: 20.1,
      lon: 0.2,
      time: baseTime,
      severity: 'high',
      fatalities: scenario === 'alpha' ? 1 : 2,
      sources: ['e2e'],
      sourceType: 'rss',
      tags: ['e2e'],
      actors: ['Harness Group'],
      relatedHotspots: [],
      confidence: 'high',
      validated: true,
    },
  ];
};

const buildPulseProtests = (scenario: PulseProtestScenario): SocialUnrestEvent[] => {
  if (scenario === 'none') return [];

  const now = new Date();
  const isRiot = scenario !== 'recent-protest';
  const sourceType = scenario === 'recent-gdelt-riot' ? 'gdelt' : 'acled';

  return [
    {
      id: `e2e-pulse-protest-${scenario}`,
      title: `Pulse Protest ${scenario}`,
      summary: `Pulse protest fixture: ${scenario}`,
      eventType: isRiot ? 'riot' : 'protest',
      city: 'Harness City',
      country: 'Harnessland',
      lat: 20.1,
      lon: 0.2,
      time: now,
      severity: isRiot ? 'high' : 'medium',
      fatalities: isRiot ? 1 : 0,
      sources: ['e2e'],
      sourceType,
      tags: ['e2e', 'pulse'],
      actors: ['Harness Group'],
      relatedHotspots: [],
      confidence: 'high',
      validated: true,
    },
  ];
};

const buildHotspotActivityNews = (
  scenario: 'none' | 'breaking'
): NewsItem[] => {
  if (scenario === 'none') return [];

  return [
    {
      source: 'e2e-harness',
      title: 'Sahel alert: mali coup activity intensifies',
      link: 'https://example.com/hotspot-breaking',
      pubDate: new Date(),
      isAlert: true,
    },
  ];
};

const seedAllDynamicData = (): void => {
  setCachedPipelineRegistries({
    gas: {
      pipelines: {
        'e2e-gas-pipeline': {
          id: 'e2e-gas-pipeline',
          name: 'Harness Gas Trunkline',
          operator: 'Harness Gas Co.',
          commodityType: 'gas',
          startPoint: { lat: 25.28, lon: 55.3 },
          endPoint: { lat: 26.12, lon: 50.57 },
        },
      },
      classifierVersion: 'e2e-harness-v1',
      updatedAt: '2026-02-01T12:00:00.000Z',
    },
    oil: {
      pipelines: {
        'e2e-oil-pipeline': {
          id: 'e2e-oil-pipeline',
          name: 'Harness Crude Link',
          operator: 'Harness Oil Co.',
          commodityType: 'oil',
          startPoint: { lat: 29.37, lon: 47.98 },
          endPoint: { lat: 25.27, lon: 51.53 },
        },
      },
      classifierVersion: 'e2e-harness-v1',
      updatedAt: '2026-02-01T12:00:00.000Z',
    },
  });

  setCachedStorageFacilityRegistry({
    facilities: {
      'e2e-storage-facility': {
        id: 'e2e-storage-facility',
        name: 'Harness LNG Export Terminal',
        operator: 'Harness LNG',
        facilityType: 'lng_export',
        country: 'QA',
        location: { lat: 25.98, lon: 51.61 },
        capacityMtpa: 32.5,
      },
    },
    classifierVersion: 'e2e-harness-v1',
    updatedAt: '2026-02-01T12:00:00.000Z',
  });

  setCachedFuelShortageRegistry({
    shortages: {
      'e2e-fuel-shortage': {
        id: 'e2e-fuel-shortage',
        country: 'EG',
        product: 'diesel',
        severity: 'confirmed',
        shortDescription: 'Harness shortage alert',
        resolvedAt: null,
      },
    },
    classifierVersion: 'e2e-harness-v1',
    updatedAt: '2026-02-01T12:00:00.000Z',
  });

  const earthquakes: Earthquake[] = [
    {
      id: 'e2e-eq-1',
      place: 'Harness Fault',
      magnitude: 5.8,
      depthKm: 12,
      location: { latitude: 34.1, longitude: -118.2 },
      occurredAt: new Date('2026-02-01T10:00:00.000Z').getTime(),
      sourceUrl: 'https://example.com/eq',
      nearTestSite: false,
      testSiteName: '',
      concernScore: 0,
      concernLevel: '',
      source: 'usgs',
      category: '',
      agencyIds: {},
    },
  ];

  const weather: WeatherAlert[] = [
    {
      id: 'e2e-weather-1',
      event: 'Storm Warning',
      severity: 'Severe',
      headline: 'Harness Weather Alert',
      description: 'Severe storm conditions expected in harness region.',
      areaDesc: 'Harness Region',
      onset: new Date('2026-02-01T09:00:00.000Z'),
      expires: new Date('2026-02-01T18:00:00.000Z'),
      coordinates: [[-80.1, 25.7], [-80.2, 25.8], [-80.3, 25.6]],
      centroid: [-80.2, 25.7],
    },
  ];

  const outages: InternetOutage[] = [
    {
      id: 'e2e-outage-1',
      title: 'Harness Network Degradation',
      link: 'https://example.com/outage',
      description: 'Network disruption for test coverage.',
      pubDate: new Date('2026-02-01T11:00:00.000Z'),
      country: 'Harnessland',
      lat: 51.5,
      lon: -0.1,
      severity: 'major',
      categories: ['connectivity'],
    },
  ];

  const cyberThreats: CyberThreat[] = [
    {
      id: 'e2e-cyber-1',
      type: 'c2_server',
      source: 'feodo',
      indicator: '1.2.3.4',
      indicatorType: 'ip',
      lat: 51.5,
      lon: -0.12,
      country: 'GB',
      severity: 'high',
      malwareFamily: 'QakBot',
      tags: ['botnet', 'c2'],
      firstSeen: '2026-02-01T09:00:00.000Z',
      lastSeen: '2026-02-01T10:00:00.000Z',
    },
  ];

  const aisDisruptions: AisDisruptionEvent[] = [
    {
      id: 'e2e-ais-disruption-1',
      name: 'Harness Chokepoint',
      type: 'chokepoint_congestion',
      lat: 25.0,
      lon: 55.0,
      severity: 'high',
      changePct: 34,
      windowHours: 6,
      vesselCount: 61,
      description: 'High congestion detected for coverage.',
    },
  ];

  const aisDensity: AisDensityZone[] = [
    {
      id: 'e2e-ais-density-1',
      name: 'Harness Density Zone',
      lat: 24.8,
      lon: 54.9,
      intensity: 0.8,
      deltaPct: 22,
      shipsPerDay: 230,
    },
  ];

  const cableAdvisories: CableAdvisory[] = [
    {
      id: 'e2e-cable-adv-1',
      cableId: 'seamewe_5',
      title: 'Harness Cable Fault',
      severity: 'fault',
      description: 'Fiber disruption under investigation.',
      reported: new Date('2026-02-01T08:00:00.000Z'),
      lat: 12.2,
      lon: 45.2,
      impact: 'Regional latency increase',
      repairEta: '24h',
    },
  ];

  const repairShips: RepairShip[] = [
    {
      id: 'e2e-repair-1',
      name: 'Harness Repair Vessel',
      cableId: 'seamewe_5',
      status: 'enroute',
      lat: 12.5,
      lon: 45.1,
      eta: '2026-02-02T00:00:00Z',
      note: 'En route to suspected break location.',
    },
  ];

  const flightDelays: AirportDelayAlert[] = [
    {
      id: 'e2e-flight-1',
      iata: 'HNS',
      icao: 'EHNS',
      name: 'Harness International',
      city: 'Harness City',
      country: 'Harnessland',
      lat: 40.4,
      lon: -73.9,
      region: 'americas',
      delayType: 'ground_delay',
      severity: 'major',
      avgDelayMinutes: 48,
      reason: 'Severe weather',
      source: 'aviationstack',
      updatedAt: new Date('2026-02-01T11:00:00.000Z'),
    },
  ];

  const militaryFlights: MilitaryFlight[] = [
    {
      id: 'e2e-mil-flight-1',
      callsign: 'HARN01',
      hexCode: 'abc123',
      aircraftType: 'fighter',
      operator: 'usaf',
      operatorCountry: 'US',
      lat: 33.9,
      lon: -117.9,
      altitude: 30000,
      heading: 92,
      speed: 430,
      onGround: false,
      lastSeen: new Date('2026-02-01T11:00:00.000Z'),
      confidence: 'high',
    },
  ];

  const militaryFlightClusters: MilitaryFlightCluster[] = [
    {
      id: 'e2e-mil-flight-cluster-1',
      name: 'Harness Air Cluster',
      lat: 34.0,
      lon: -118.0,
      flightCount: 3,
      flights: militaryFlights,
      activityType: 'exercise',
    },
  ];

  const militaryVessels: MilitaryVessel[] = [
    {
      id: 'e2e-mil-vessel-1',
      mmsi: '123456789',
      name: 'Harness Destroyer',
      vesselType: 'destroyer',
      operator: 'usn',
      operatorCountry: 'US',
      lat: 26.2,
      lon: 56.4,
      heading: 145,
      speed: 18,
      lastAisUpdate: new Date('2026-02-01T11:00:00.000Z'),
      confidence: 'high',
    },
  ];

  const militaryVesselClusters: MilitaryVesselCluster[] = [
    {
      id: 'e2e-mil-vessel-cluster-1',
      name: 'Harness Naval Group',
      lat: 26.1,
      lon: 56.3,
      vesselCount: 4,
      vessels: militaryVessels,
      activityType: 'deployment',
    },
  ];

  const naturalEvents: NaturalEvent[] = [
    {
      id: 'e2e-natural-1',
      title: '🔴 Harness Volcano Activity',
      category: 'volcanoes',
      categoryTitle: 'Volcano',
      lat: 14.7,
      lon: -90.9,
      date: new Date('2026-02-01T06:00:00.000Z'),
      closed: false,
    },
  ];

  const climateAnomalies: ClimateAnomaly[] = [
    {
      zone: 'Harness Heat Belt',
      lat: 24.8,
      lon: 54.9,
      tempDelta: 3.2,
      precipDelta: -12,
      severity: 'extreme',
      type: 'warm',
      period: '2026-02',
    },
  ];

  map.setRenderPaused(true);
  map.setLayers(seededAllLayers);
  map.setZoom(5);
  map.setEarthquakes(earthquakes);
  map.setWeatherAlerts(weather);
  map.setOutages(outages);
  map.setCyberThreats(cyberThreats);
  map.setAisData(aisDisruptions, aisDensity);
  map.setCableActivity(cableAdvisories, repairShips);
  map.setProtests(buildProtests('alpha'));
  map.setFlightDelays(flightDelays);
  map.setMilitaryFlights(militaryFlights, militaryFlightClusters);
  map.setMilitaryVessels(militaryVessels, militaryVesselClusters);
  map.setNaturalEvents(naturalEvents);
  map.setClimateAnomalies(climateAnomalies);
  map.setDiseaseOutbreaks(SEEDED_DISEASE_OUTBREAKS);
  map.setPositiveEvents(SEEDED_POSITIVE_EVENTS);
  map.setKindnessData(SEEDED_KINDNESS_POINTS);
  map.setSpeciesRecoveryZones(SEEDED_SPECIES_RECOVERY);
  map.setRenewableInstallations(SEEDED_RENEWABLE_INSTALLATIONS);
  map.setFires([
    {
      lat: -5.4,
      lon: -60.1,
      brightness: 420,
      frp: 180,
      confidence: 0.95,
      region: 'Harness Fire Region',
      acq_date: '2026-02-01',
      daynight: 'D',
    },
  ]);
  map.setTechEvents([
    {
      id: 'e2e-tech-event-1',
      title: 'Harness Summit Alpha',
      location: 'Harness City',
      lat: 37.77,
      lng: -122.42,
      country: 'US',
      startDate: '2026-03-10',
      endDate: '2026-03-12',
      url: 'https://example.com/alpha',
      daysUntil: 20,
    },
    {
      id: 'e2e-tech-event-2',
      title: 'Harness Summit Beta',
      location: 'Harness City',
      lat: 37.77,
      lng: -122.42,
      country: 'US',
      startDate: '2026-04-01',
      endDate: '2026-04-02',
      url: 'https://example.com/beta',
      daysUntil: 42,
    },
  ]);
  map.setNewsLocations(SEEDED_NEWS_LOCATIONS);
  seedHarnessAptGroups();
  map.setRenderPaused(false);
  map.render();
};

const makeNewsLocationsNonRecent = (): void => {
  const now = Date.now();
  if (internals.newsLocationFirstSeen) {
    for (const key of internals.newsLocationFirstSeen.keys()) {
      internals.newsLocationFirstSeen.set(key, now - 120_000);
    }
  }
  internals.stopPulseAnimation?.();
};

const setNewsPulseScenario = (scenario: NewsPulseScenario): void => {
  if (scenario === 'none') {
    internals.newsLocationFirstSeen?.clear();
    map.setNewsLocations([]);
    return;
  }

  if (scenario === 'recent') {
    map.setNewsLocations([
      {
        lat: 48.85,
        lon: 2.35,
        title: `Harness Pulse News ${Date.now()}`,
        threatLevel: 'high',
      },
    ]);
    return;
  }

  map.setNewsLocations(SEEDED_NEWS_LOCATIONS);
  makeNewsLocationsNonRecent();
};

let deterministicVisualModeEnabled = false;
const DETERMINISTIC_STYLE_ID = 'e2e-deterministic-style';

const ensureDeterministicStyles = (): void => {
  if (document.getElementById(DETERMINISTIC_STYLE_ID)) return;

  const style = document.createElement('style');
  style.id = DETERMINISTIC_STYLE_ID;
  style.textContent = `
    body.${DETERMINISTIC_BODY_CLASS} *,
    body.${DETERMINISTIC_BODY_CLASS} *::before,
    body.${DETERMINISTIC_BODY_CLASS} *::after {
      animation: none !important;
      transition: none !important;
    }

    body.${DETERMINISTIC_BODY_CLASS} .map-distance-control,
    body.${DETERMINISTIC_BODY_CLASS} .deckgl-controls,
    body.${DETERMINISTIC_BODY_CLASS} .deckgl-time-slider,
    body.${DETERMINISTIC_BODY_CLASS} .deckgl-layer-toggles,
    body.${DETERMINISTIC_BODY_CLASS} .deckgl-legend,
    body.${DETERMINISTIC_BODY_CLASS} .deckgl-timestamp,
    body.${DETERMINISTIC_BODY_CLASS} .maplibregl-ctrl-bottom-right,
    body.${DETERMINISTIC_BODY_CLASS} .maplibregl-ctrl-bottom-left {
      display: none !important;
    }
  `;
  document.head.appendChild(style);
};

const hideRasterBasemap = (): void => {
  const maplibreMap = internals.maplibreMap;
  if (!maplibreMap) return;

  try {
    if (maplibreMap.getLayer('carto-dark-layer')) {
      maplibreMap.setPaintProperty('carto-dark-layer', 'raster-opacity', 0);
    }
  } catch {
    // No-op for harness stability.
  }
};

const enableDeterministicVisualMode = (): void => {
  document.body.classList.add(DETERMINISTIC_BODY_CLASS);
  ensureDeterministicStyles();
  hideRasterBasemap();
  makeNewsLocationsNonRecent();
  map.render();
  deterministicVisualModeEnabled = true;
};

const prepareVisualScenario = (scenarioId: string): boolean => {
  const scenario = visualScenarioMap.get(scenarioId);
  if (!scenario) return false;

  enableDeterministicVisualMode();

  map.setRenderPaused(true);
  setLayersForSnapshot(scenario.enabledLayers);
  map.setNewsLocations(scenario.includeNewsLocation ? SEEDED_NEWS_LOCATIONS : []);
  if (!scenario.includeNewsLocation) {
    makeNewsLocationsNonRecent();
  }
  setCamera(scenario.camera);
  map.setRenderPaused(false);
  map.render();

  return true;
};

const isVisualScenarioReady = (scenarioId: string): boolean => {
  const scenario = visualScenarioMap.get(scenarioId);
  if (!scenario) return false;

  const layersById = new Map<string, number>(
    getDeckLayerSnapshot().map((layer) => [layer.id, layer.dataCount])
  );

  for (const expectedLayerId of scenario.expectedDeckLayers) {
    if ((layersById.get(expectedLayerId) ?? 0) <= 0) {
      return false;
    }
  }

  for (const [layerId, floor] of Object.entries(scenario.minDeckLayerCounts ?? {})) {
    if ((layersById.get(layerId) ?? 0) < floor) {
      return false;
    }
  }

  for (const selector of scenario.expectedSelectors) {
    if (document.querySelectorAll(selector).length <= 0) {
      return false;
    }
  }

  return true;
};

const getCyberTooltipHtml = (indicator: string): string => {
  const tooltip = internals.getTooltip?.({
    object: {
      country: indicator,
      severity: 'high',
      source: 'feodo',
    },
    layer: { id: 'cyber-threats-layer' },
  });
  return typeof tooltip?.html === 'string' ? tooltip.html : '';
};

seedAllDynamicData();

let ready = false;
const readyStartedAt = Date.now();
const STYLE_READY_FALLBACK_MS = 12_000;
const pollReady = (): void => {
  const hasCanvas = Boolean(document.querySelector('#deckgl-basemap canvas'));
  const maplibreMap = internals.maplibreMap;
  const styleLoaded = Boolean(maplibreMap?.isStyleLoaded());
  const allowStyleFallback =
    hasCanvas &&
    Boolean(maplibreMap) &&
    Date.now() - readyStartedAt >= STYLE_READY_FALLBACK_MS;

  if ((hasCanvas && styleLoaded) || allowStyleFallback) {
    if (!deterministicVisualModeEnabled) {
      enableDeterministicVisualMode();
    }
    ready = true;
    return;
  }

  requestAnimationFrame(pollReady);
};
pollReady();

window.__mapHarness = {
  get ready() {
    return ready;
  },
  variant: currentHarnessVariant,
  seedAllDynamicData,
  setProtestsScenario: (scenario: Scenario): void => {
    map.setProtests(buildProtests(scenario));
  },
  setPulseProtestsScenario: (scenario: PulseProtestScenario): void => {
    map.setProtests(buildPulseProtests(scenario));
  },
  setNewsPulseScenario,
  setHotspotActivityScenario: (scenario: 'none' | 'breaking'): void => {
    map.updateHotspotActivity(buildHotspotActivityNews(scenario));
  },
  forcePulseStartupElapsed: (): void => {
    internals.startupTime = Date.now() - 61_000;
  },
  resetPulseStartupTime: (): void => {
    internals.startupTime = Date.now();
  },
  isPulseAnimationRunning: (): boolean => {
    return internals.newsPulseIntervalId != null;
  },
  setZoom: (zoom: number): void => {
    map.setZoom(zoom);
    map.render();
  },
  setLayersForSnapshot,
  setCamera,
  enableDeterministicVisualMode,
  getVisualScenarios: (): VisualScenarioSummary[] => {
    return filterScenariosForVariant(currentHarnessVariant).map((scenario) => ({
      id: scenario.id,
      variant: scenario.variant,
    }));
  },
  prepareVisualScenario,
  isVisualScenarioReady,
  getDeckLayerSnapshot,
  getLayerDataCount,
  getLayerFirstScreenTransform,
  getFirstProtestTitle,
  getProtestClusterCount,
  getOverlaySnapshot,
  getCyberTooltipHtml,
  runTradeAnimationProfile,
  setOrbitalTrack: (track: PassTrack | null, marker: TrackPoint | null = null): void => {
    map.setOrbitalTrack(track, marker);
  },
  setOrbitalTarget: (point: { lat: number; lon: number; lines?: string[] } | null): void => {
    map.setOrbitalTarget(point ? { lines: [], ...point } : null);
  },
  moveOrbitalMarkerCountingRenders: async (points: TrackPoint[]): Promise<{ renders: number; marker: unknown }> => {
    const target = map as unknown as { render: () => void; renderRafId: number | null; committedLayers?: Array<{ id: string; props?: { data?: unknown } }> | null };
    for (let frame = 0; target.renderRafId !== null && frame < 60; frame += 1) {
      await new Promise((resolve) => requestAnimationFrame(resolve));
    }
    const render = target.render;
    let renders = 0;
    target.render = () => { renders += 1; render.call(target); };
    try {
      for (const point of points) map.setOrbitalTrackMarker(point);
    } finally {
      target.render = render;
    }
    const data = target.committedLayers?.find((layer) => layer.id === 'orbital-track-marker-layer')?.props?.data;
    return { renders, marker: Array.isArray(data) ? data[0] : null };
  },
  showChinaCorridor: (index = 0): void => {
    const definition = CHINA_LOGISTICS_CORRIDORS[index] ?? CHINA_LOGISTICS_CORRIDORS[0]!;
    map.setChinaCorridorSelection({
      ...definition,
      availability: 'partial',
      conditions: [],
    });
  },
  destroy: (): void => {
    map.destroy();
  },
};

import { bindMapControlDisclosure } from './map-control-disclosure';
/**
 * GlobeMap - 3D interactive globe using globe.gl
 *
 * Matches World Monitor's MapContainer API so it can be used as a drop-in
 * replacement within MapContainer when the user enables globe mode.
 *
 * Architecture mirrors Sentinel (sentinel.axonia.us):
 *  - globe.gl v2 (new Globe(element, config))
 *  - Earth texture: /textures/earth-topo-bathy.webp (or /textures/earth-blue-marble.webp)
 *  - Atmosphere: #4466cc glow via built-in Fresnel shader
 *  - All markers via htmlElementsData (single merged array with _kind discriminator)
 *  - Auto-rotate after 60 s of inactivity
 */

import Globe from 'globe.gl';
import { ukmtoIncidentLabel, type UkmtoMapIncident } from '../../shared/ukmto-incidents';
import { isDesktopRuntime } from '@/services/runtime';
import type { NewsLocationMarker as NewsLocationInput } from '@/types';
import type { GlobeInstance, ConfigOptions } from 'globe.gl';
import { INTEL_HOTSPOTS, CONFLICT_ZONES, STRATEGIC_WATERWAYS } from '@/config/geo';
import { conflictFigureSourceLink, conflictFigureSourceText } from '@/components/conflict-figure';
import { getCachedMilitaryBases, preloadMilitaryBases } from '@/services/military-base-config';
import { pickClusterAnchor } from '@/services/military-cluster-anchor';
import { ensurePipelineRoutes, getCachedPipelineRoutes, resolveStaticPipelineRoutes, type PipelineRouteSet } from '@/services/pipeline-routes';
import { NUCLEAR_FACILITIES, SPACEPORTS, ECONOMIC_CENTERS, CRITICAL_MINERALS, UNDERSEA_CABLES, getCableSegments } from '@/config/geo-map';
import { PIPELINES } from '@/config/pipelines';
import { getCurrentLanguageTag, getLocale, I18N_RESOURCES_LOADED_EVENT, initI18n, t } from '@/services/i18n';
import type { ReservoirLevel } from '@/services/climate';
import type { CyberIncident } from '../../shared/cyber-incidents';
import { cyberIncidentCountryName, cyberIncidentCssColor, cyberIncidentKindLabel, cyberIncidentTitle, orderCyberIncidentsForDrawing } from './map/cyber-incident-style';
import { sweptSwath, type OrbitalTarget, type PassTrack, type TrackPoint } from '@/services/orbital/track-geometry';
import { reservoirHeadline, reservoirTone, statusLabel as reservoirStatusLabel } from './reservoir-levels-view';
import { SITE_VARIANT } from '@/config/variant';
import { staticAssetUrl } from '@/config/static-asset-url';
import { getGlobeRenderScale, resolveGlobePixelRatio, resolvePerformanceProfile, subscribeGlobeRenderScaleChange, getGlobeTexture, GLOBE_TEXTURE_URLS, subscribeGlobeTextureChange, getGlobeVisualPreset, subscribeGlobeVisualPresetChange, type GlobeRenderScale, type GlobePerformanceProfile, type GlobeVisualPreset } from '@/services/globe-render-settings';
import {
  getLayerExplanation,
  getLayersForVariant,
  hasCuratedLayerExplanation,
  resolveLayerLabel,
  bindLayerSearch,
  type MapVariant,
} from '@/config/map-layer-definitions';
import { layerExplanationLookup, renderLayerExplanationCard } from '@/utils/layer-explanation-card';
import { guardOrbitControlsPointerTracking } from '@/utils/orbit-controls-pointer-guard';
import { getAuthState } from '@/services/auth-state';
import { resolveTradeRouteSegments, type TradeRouteSegment } from '@/config/trade-routes';
import { GAMMA_IRRADIATORS } from '@/config/irradiators';
import { AI_DATA_CENTERS } from '@/config/ai-datacenters';
import { aiDataCenterDotRadius, aiDataCenterSizingMW } from './map/data-center-dot-style';
import { markerStackOffsets } from './marker-stack-offsets';
import { getCountryMapBbox, getCountriesGeoJson, getCountryAtCoordinates, getCountryNameByCode } from '@/services/country-geometry';
import { escapeHtml } from '@/utils/sanitize';
import { hasPlottableCoords } from '@/utils/plottable-coords';
import { baseTypeLabel, countPhrase, countryLabel, lookupLabel, repairShipStatusLabel, severityLabel, statusLabel } from './map-popup-i18n';
import { trackedSatelliteType } from '@/services/orbital/yaogan-class';
import { installLongPressContextMenu, isMapControlTarget } from '@/utils/long-press';
import { intervalOverlapsTimeRange, outageTimeRangeCutoff, parseTimestamp, timeRangeCutoff } from '@/utils/time-range';
import type { FocusFitBounds } from '@/utils/focus-map';
import { corroborationLabelHtml } from '@/utils/corroboration-flag';
import { showLayerWarning } from '@/utils/layer-warning';
import { getCSSColor, isMobileDevice } from '@/utils';
import { setGlobeMarkerLoad } from '@/bootstrap/globe-marker-probe';
import {
  GLOBE_MARKER_BUDGET_DESKTOP,
  GLOBE_MARKER_BUDGET_MOBILE,
  proximityRank,
  selectGlobeMarkers,
  type GlobeLayerTruncation,
  type GlobeMarkerGroup,
} from '@/utils/globe-marker-budget';
import { renderLayerTruncationBadges, type LayerFeedCap } from '@/utils/layer-truncation-badge';
import type { FeatureCollection, Geometry } from 'geojson';
import type { MapLayers, ConflictFigure, Hotspot, MilitaryFlight, MilitaryVessel, MilitaryVesselCluster, NaturalEvent, InternetOutage, CyberThreat, SocialUnrestEvent, UcdpGeoEvent, MilitaryBase, GammaIrradiator, Spaceport, EconomicCenter, StrategicWaterway, CriticalMineralProject, AIDataCenter, UnderseaCable, Pipeline, CableAdvisory, RepairShip, AisDisruptionEvent, AisDensityZone, AisDisruptionType } from '@/types';
import type { Earthquake } from '@/services/earthquakes';
import type { AirportDelayAlert } from '@/services/aviation';
import { MapPopup, weatherPopupContent } from './MapPopup';
import { formatSceneTime } from './map-popup-imagery';
import { fireDetectionPopupData } from './map-popup-fire';
import type { GetChokepointStatusResponse } from '@/services/supply-chain';
import type { MapContainerState, MapView, TimeRange } from './MapContainer';
import type { CountryClickPayload } from './DeckGLMap';
import {
  createCountryClickGestureTracker,
  finishCountryClickGesture,
  markCountryClickDrag,
  shouldSuppressCountryClick,
  startCountryClickGesture,
  updateCountryClickGestureDrag,
  type CountryClickGestureTracker,
} from './map-interaction-guard';
import { groupWeatherAlertsByPoint, type WeatherAlert } from '@/services/weather';
import { type IranEvent, getIranEventHexColor } from '@/services/conflict';
import type { CrossBorderData, CrossBorderPoint, DisplacementFlow } from '@/services/displacement';
import { createCrossBorderMarker, crossBorderMarkerOffsets, renderCrossBorderDetails } from './cross-border-marker';
import type { ClimateAnomaly } from '@/services/climate';
import type { GpsJamHex } from '@/services/gps-interference';
import type { SatellitePosition } from '@/services/satellites';
import type { ImageryScene } from '@/generated/server/worldmonitor/imagery/v1/service_server';
import { isAllowedPreviewUrl } from '@/utils/imagery-preview';
import { getCategoryStyle } from '@/services/webcams';
import { mountWebcamPinButton } from '@/services/webcams/pinned-store';
import type { WebcamEntry, WebcamCluster } from '@/generated/client/worldmonitor/webcam/v1/service_client';
import type { TrafficAnomaly as ProtoTrafficAnomaly, DdosLocationHit } from '@/generated/client/worldmonitor/infrastructure/v1/service_client';
import { ddosLayerShares, ddosMarkerHex, ddosMarkerLayer, mergeDdosTargetLocations } from './ddos-map-locations';
import type { RadiationObservation } from '@/services/radiation';
import type { ScenarioVisualState } from '@/config/scenario-templates';
import { setTrustedHtml, trustedHtml } from '@/utils/dom-utils';
import { renderPopupSourceLinks } from './map-popup-source-links';
import {
  applyPremiumLayerPresentation,
  getPremiumLayerPresentation,
  PremiumLayerGate,
} from './premium-layer-gate';
import { GLOBE_TEXTURE_MAX_ZOOM, globeAltitudeToMapZoom, mapZoomToGlobeAltitude } from '@/utils/globe-zoom';
import { globeCenterForOffset, isOnVisibleHemisphere, type ScreenOffset } from '@/utils/map-point-offset';
import { headingToCompass } from '@/utils/heading-to-compass';
import { vesselTypeLabel } from '@/utils/vessel-type-label';
import { holdsViewportRequests, onViewportRequestsResumed } from '@/services/orbital/lookup-host';

export interface GlobeMapOptions {
  onInitError?: (error: unknown) => void;
  chrome?: boolean;
}

const SAT_COUNTRY_COLORS: Record<string, string> = { CN: '#ff2020', RU: '#ff8800', US: '#4488ff', EU: '#44cc44', KR: '#aa66ff', IN: '#ff66aa', TR: '#ff4466', OTHER: '#ccccff' };
const SAT_TYPE_LABEL: Record<string, string> = { sar: 'SAR Imaging', optical: 'Optical Imaging', military: 'Military', sigint: 'SIGINT', signals: 'Signals' };
/** Yaogan signals objects relabelled, unidentified Yaogan objects dropped. */
function orbitalLayerSatellites(positions: SatellitePosition[]): SatellitePosition[] {
  const out: SatellitePosition[] = [];
  for (const s of positions) {
    const type = trackedSatelliteType(s.name, s.type);
    if (type === null) continue;
    out.push(type === s.type ? s : { ...s, type });
  }
  return out;
}
const SAT_OPERATOR_NAME: Record<string, string> = { CN: 'China', RU: 'Russia', US: 'United States', EU: 'ESA / EU', KR: 'South Korea', IN: 'India', TR: 'Turkey', OTHER: 'Other' };

function saveWebcamMarkerMode(mode: string): void {
  try {
    localStorage.setItem('wm-webcam-marker-mode', mode);
  } catch {
    // The in-memory marker mode still applies for the current session.
  }
}
// ─── Marker discriminated union ─────────────────────────────────────────────
interface BaseMarker {
  _kind: string;
  _lat: number;
  _lng: number;
  /** Event time in ms, for the time range filter. Unset markers always show. */
  _time?: number | null;
}

interface ConflictMarker extends BaseMarker {
  _kind: 'conflict';
  id: string;
  fatalities: number;
  eventType: string;
  location: string;
}
interface HotspotMarker extends BaseMarker {
  _kind: 'hotspot';
  id: string;
  name: string;
  escalationScore: number;
}
interface FlightMarker extends BaseMarker {
  _kind: 'flight';
  id: string;
  callsign: string;
  type: string;
  heading: number;
}
interface VesselMarker extends BaseMarker {
  _kind: 'vessel';
  id: string;
  name: string;
  type: string;       // raw enum key: 'carrier'|'destroyer' etc — color/icon lookup
  typeLabel: string;  // human-readable: 'Aircraft Carrier' etc — display only
  hullNumber?: string;
  operator?: string;
  operatorCountry?: string;
  isDark?: boolean;
  usniStrikeGroup?: string;
  usniRegion?: string;
  usniDeploymentStatus?: string;
  usniHomePort?: string;
  usniActivityDescription?: string;
  usniArticleDate?: string;
  usniSource?: boolean;
}
interface ClusterMarker extends BaseMarker {
  _kind: 'cluster';
  id: string;
  name: string;
  vesselCount: number;
  activityType?: string;
  region?: string;
}
interface WeatherMarker extends BaseMarker {
  _kind: 'weather';
  /** Every alert at this point, most severe first. */
  alerts: WeatherAlert[];
}
interface NaturalMarker extends BaseMarker {
  _kind: 'natural';
  id: string;
  category: string;
  title: string;
}
interface IranMarker extends BaseMarker {
  _kind: 'iran';
  id: string;
  title: string;
  category: string;
  severity: string;
  location: string;
}
interface OutageMarker extends BaseMarker {
  _kind: 'outage';
  _endTime?: number | null;
  id: string;
  title: string;
  severity: string;
  country: string;
}
interface TrafficAnomalyMarker extends BaseMarker {
  _kind: 'trafficAnomaly';
  _endTime?: number | null;
  id: string;
  type: string;
  locationName: string;
}
interface DdosHitMarker extends BaseMarker {
  _kind: 'ddosHit';
  id: string;
  countryName: string;
  percentage: number;
  layer3Percentage: number | null;
  layer7Percentage: number | null;
}
interface CyberMarker extends BaseMarker {
  _kind: 'cyber';
  id: string;
  indicator: string;
  severity: string;
  type: string;
}
interface FireMarker extends BaseMarker {
  _kind: 'fire';
  id: string;
  region: string;
  brightness: number;
  /** The map fire this marker was made from, for the satellite detection popup. */
  detection: unknown;
}
interface ProtestMarker extends BaseMarker {
  _kind: 'protest';
  id: string;
  title: string;
  eventType: string;
  country: string;
  sourceUrls?: string[];
}
interface UcdpMarker extends BaseMarker {
  _kind: 'ucdp';
  id: string;
  sideA: string;
  sideB: string;
  deaths: number;
  country: string;
}
interface DisplacementMarker extends BaseMarker {
  _kind: 'displacement';
  id: string;
  origin: string;
  asylum: string;
  refugees: number;
}
interface CrossBorderMarker extends BaseMarker {
  _kind: 'crossBorder';
  point: CrossBorderPoint;
  offset: [number, number];
}
interface ClimateMarker extends BaseMarker {
  _kind: 'climate';
  id: string;
  zone: string;
  type: string;
  severity: string;
  tempDelta: number;
}
interface GpsJamMarker extends BaseMarker {
  _kind: 'gpsjam';
  id: string;
  level: string;
  pct: number;
}
interface TechMarker extends BaseMarker {
  _kind: 'tech';
  id: string;
  title: string;
  country: string;
  daysUntil: number;
}
interface ConflictZoneMarker extends BaseMarker {
  _kind: 'conflictZone';
  id: string;
  name: string;
  intensity: string;
  parties: string[];
  casualties?: ConflictFigure;
  center: [number, number];
  startDate?: string;
  peaceAgreements?: string[];
}
interface MilBaseMarker extends BaseMarker {
  _kind: 'milbase';
  id: string;
  name: string;
  type: string;
  country: string;
}
interface NuclearSiteMarker extends BaseMarker {
  _kind: 'nuclearSite';
  id: string;
  name: string;
  type: string;
  status: string;
  operationalSince?: string;
  treaties?: string[];
  iaeaStatus?: string;
  keyEvents?: string[];
}
interface IrradiatorSiteMarker extends BaseMarker {
  _kind: 'irradiator';
  id: string;
  city: string;
  country: string;
}
interface SpaceportSiteMarker extends BaseMarker {
  _kind: 'spaceport';
  id: string;
  name: string;
  country: string;
  operator: string;
  launches: string;
}
interface EarthquakeMarker extends BaseMarker {
  _kind: 'earthquake';
  id: string;
  place: string;
  magnitude: number;
}
interface RadiationMarker extends BaseMarker {
  _kind: 'radiation';
  id: string;
  location: string;
  country: string;
  source: RadiationObservation['source'];
  contributingSources: RadiationObservation['contributingSources'];
  value: number;
  unit: string;
  observedAt: Date;
  freshness: RadiationObservation['freshness'];
  baselineValue: number;
  delta: number;
  zScore: number | null;
  severity: 'normal' | 'elevated' | 'spike';
  confidence: RadiationObservation['confidence'];
  corroborated: boolean;
  conflictingSources: boolean;
  convertedFromCpm: boolean;
  sourceCount: number;
}
interface EconomicMarker extends BaseMarker {
  _kind: 'economic';
  id: string;
  name: string;
  type: string;
  country: string;
  description: string;
}
/** The WebGL map zoom whose Data Centers circle sizes the globe reuses. */
const GLOBE_DATACENTER_SIZE_ZOOM = 2;
interface DatacenterMarker extends BaseMarker {
  _kind: 'datacenter';
  id: string;
  name: string;
  owner: string;
  country: string;
  chipType: string;
  planned: boolean;
  /** Megawatts the circle is sized by (reported, or estimated from GPUs); also sets the draw order. */
  sizingMW: number;
  /** Circle diameter in pixels, from the shared Data Centers power scale. */
  sizePx: number;
  /** Screen offset that fans out rows sharing one site. */
  _offset?: [number, number];
}
interface WaterwayMarker extends BaseMarker {
  _kind: 'waterway';
  id: string;
  name: string;
  description: string;
}
interface MineralMarker extends BaseMarker {
  _kind: 'mineral';
  id: string;
  name: string;
  mineral: string;
  country: string;
  status: string;
}
interface FlightDelayMarker extends BaseMarker {
  _kind: 'flightDelay';
  id: string;
  iata: string;
  name: string;
  city: string;
  country: string;
  severity: string;
  delayType: string;
  avgDelayMinutes: number;
  reason: string;
}
interface NotamRingMarker extends BaseMarker {
  _kind: 'notamRing';
  name: string;
  reason: string;
}
interface NewsLocationMarker extends BaseMarker {
  _kind: 'newsLocation';
  id: string;
  news: NewsLocationInput;
  article?: NewsLocationInput['article'];
  title: string;
  threatLevel: string;
  corroboration?: NewsLocationInput['corroboration'];
}
interface OrbitalTargetMarker extends BaseMarker {
  _kind: 'orbitalTarget';
  lines: string[];
}
interface FlashMarker extends BaseMarker {
  _kind: 'flash';
  id: string;
}
interface CableAdvisoryMarker extends BaseMarker {
  _kind: 'cableAdvisory';
  id: string;
  cableId: string;
  title: string;
  severity: string;
  impact: string;
  repairEta: string;
}
interface RepairShipMarker extends BaseMarker {
  _kind: 'repairShip';
  id: string;
  name: string;
  status: string;
  eta: string;
  operator: string;
}
interface AisDisruptionMarker extends BaseMarker {
  _kind: 'aisDisruption';
  id: string;
  name: string;
  type: AisDisruptionType;
  severity: AisDisruptionEvent['severity'];
  description: string;
}
interface ReservoirMarker extends BaseMarker {
  _kind: 'reservoirLevel';
  id: string;
  reservoir: ReservoirLevel;
}
interface CyberIncidentMarker extends BaseMarker {
  _kind: 'cyberIncident';
  id: string;
  incident: CyberIncident;
}
interface UkmtoMarker extends BaseMarker {
  _kind: 'ukmtoIncident';
  id: string;
  incident: UkmtoMapIncident;
}
interface SatelliteMarker extends BaseMarker {
  _kind: 'satellite';
  id: string;
  name: string;
  country: string;
  type: string;
  alt: number;
  velocity: number;
  inclination: number;
}
interface SatFootprintMarker extends BaseMarker {
  _kind: 'satFootprint';
  country: string;
  noradId: string;
}
interface ImagerySceneMarker extends BaseMarker {
  _kind: 'imageryScene';
  satellite: string;
  datetime: string;
  resolutionM: number;
  mode: string;
  previewUrl: string;
}
interface WebcamMarkerData extends BaseMarker {
  _kind: 'webcam';
  webcamId: string;
  title: string;
  category: string;
  country: string;
}
interface WebcamClusterData extends BaseMarker {
  _kind: 'webcam-cluster';
  count: number;
  categories: string[];
}
interface GlobePath {
  id: string;
  name: string;
  points: number[][];
  pathType: 'cable' | 'oil' | 'gas' | 'products' | 'orbit' | 'stormTrack' | 'stormHistory' | 'orbitalTrack' | 'orbitalEdge' | 'orbitalOutline';
  status: string;
  country?: string;
  windKt?: number;
  /** Pipeline route graded low accuracy by its source; drawn fainter. */
  approximate?: boolean;
  /** Event time in ms, for the time range filter. Unset paths always show. */
  _time?: number | null;
}
interface GlobePolygon {
  coords: number[][][];
  name: string;
  _kind: 'cii' | 'conflict' | 'imageryFootprint' | 'forecastCone' | 'scenario' | 'focusChosen' | 'focusNeighbour' | 'orbitalFootprint' | 'orbitalSwept';
  /** Event time in ms, for the time range filter. Unset polygons always show. */
  _time?: number | null;
  level?: string;
  score?: number;

  intensity?: string;
  parties?: string[];
  casualties?: ConflictFigure;

  satellite?: string;
  datetime?: string;
  resolutionM?: number;
  mode?: string;
  previewUrl?: string;
}
type GlobeMarker =
  | OrbitalTargetMarker
  | UkmtoMarker
  | ReservoirMarker
  | CyberIncidentMarker
  | ConflictMarker | HotspotMarker | FlightMarker | VesselMarker | ClusterMarker
  | WeatherMarker | NaturalMarker | IranMarker | OutageMarker | TrafficAnomalyMarker | DdosHitMarker
  | CyberMarker | FireMarker | ProtestMarker
  | UcdpMarker | DisplacementMarker | CrossBorderMarker | ClimateMarker | GpsJamMarker | TechMarker
  | ConflictZoneMarker | MilBaseMarker | NuclearSiteMarker | IrradiatorSiteMarker | SpaceportSiteMarker
  | EarthquakeMarker | RadiationMarker | EconomicMarker | DatacenterMarker | WaterwayMarker | MineralMarker
  | FlightDelayMarker | NotamRingMarker | CableAdvisoryMarker | RepairShipMarker | AisDisruptionMarker
  | NewsLocationMarker | FlashMarker | SatelliteMarker | SatFootprintMarker | ImagerySceneMarker
  | WebcamMarkerData | WebcamClusterData;

interface GlobeControlsLike {
  autoRotate: boolean;
  autoRotateSpeed: number;
  enablePan: boolean;
  enableZoom: boolean;
  zoomSpeed: number;
  minDistance: number;
  maxDistance: number;
  enableDamping: boolean;
  update(): boolean;
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
}

// Duration (ms) of the globe.gl pointOfView rotation used by programmatic
// viewport moves. Shared so settlement callers and openChokepoint stay in
// lockstep with the animation.
const SET_CENTER_ROTATION_MS = 1200;

/** An Orbital Watch colour token at an alpha, read per call so a theme switch repaints the orbital overlay. */
function orbitalColor(token: '--green' | '--text' | '--text-dim', alpha: number): string {
  const m = /^#([\da-f]{2})([\da-f]{2})([\da-f]{2})$/i.exec(getCSSColor(token));
  return m ? `rgba(${parseInt(m[1]!, 16)},${parseInt(m[2]!, 16)},${parseInt(m[3]!, 16)},${alpha})` : getCSSColor(token);
}

export class GlobeMap {
  private container: HTMLElement;
  private controlDisclosureCleanups: (() => void)[] = [];
  private globe: GlobeInstance | null = null;
  private initPromise: Promise<void> = Promise.resolve();
  private unsubscribeGlobeQuality: (() => void) | null = null;
  private unsubscribeGlobeTexture: (() => void) | null = null;
  private unsubscribeVisualPreset: (() => void) | null = null;
  private stopViewportResume: (() => void) | null = null;
  private premiumLayerGate: PremiumLayerGate | null = null;
  private pendingPremiumLayerChanges = new Set<keyof MapLayers>();
  private savedDefaultMaterial: any = null;
  private controls: GlobeControlsLike | null = null;
  private zoomControlsEl: HTMLElement | null = null;
  private mountedMapControl: HTMLElement | null = null;
  private pendingMarkerGestureCleanup: (() => void) | null = null;
  private renderPaused = false;
  private autoRotateHeld = false;

  private outerGlow: any = null;
  private innerGlow: any = null;
  private starField: any = null;
  private cyanLight: any = null;
  private extrasAnimFrameId: number | null = null;
  private pendingFlushWhilePaused = false;
  private controlsAutoRotateBeforePause: boolean | null = null;
  private controlsDampingBeforePause: boolean | null = null;

  private initialized = false;
  private destroyed = false;
  /** Route set the pipeline entries of globePaths were built from (null: drawn lines only). */
  private globePathsRouteSet: PipelineRouteSet | null = null;
  private unsubscribePipelineRoutes: (() => void) | null = null;
  // A route file arriving (oil and gas load separately) rebuilds only the pipeline paths.
  private readonly onPipelineRoutesLoaded = (): void => {
    if (!this.destroyed && this.refreshPipelinePaths()) this.flushPaths();
  };
  private webglLost = false;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private flushMaxTimer: ReturnType<typeof setTimeout> | null = null;
  private _pulseEnabled = true;
  private reversedRingCache = new Map<string, number[][][]>();

  // Idle rendering: pause globe animation when nothing changes
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private isGlobeAnimating = true;
  private visibilityHandler: (() => void) | null = null;

  // Current data
  private hotspots: HotspotMarker[] = [];
  private flights: FlightMarker[] = [];
  private vessels: VesselMarker[] = [];
  private vesselData: Map<string, MilitaryVessel> = new Map();
  private flightData: Map<string, MilitaryFlight> = new Map();
  private clusterMarkers: ClusterMarker[] = [];
  private clusterData: Map<string, MilitaryVesselCluster> = new Map();
  private popup: MapPopup | null = null;
  // Bumped by every reservoir reveal, marker click and drag start, so a delayed reveal from a
  // panel row cannot replace a popup the user opened after it.
  private reservoirRevealSeq = 0;
  private weatherAlerts: Array<{ alert: WeatherAlert; _time: number | null; _key: string }> = [];
  // Keyed by the content of a point's alerts. The globe tracks markers by identity, so a refresh
  // with unchanged alerts must hand back the same object or it rebuilds the element under a pending click.
  private weatherMarkersByContent = new Map<string, WeatherMarker>();
  private naturalMarkers: NaturalMarker[] = [];
  private iranMarkers: IranMarker[] = [];
  private outageMarkers: OutageMarker[] = [];
  private trafficAnomalyMarkers: TrafficAnomalyMarker[] = [];
  private ddosMarkers: DdosHitMarker[] = [];
  private cyberMarkers: CyberMarker[] = [];
  private fireMarkers: FireMarker[] = [];
  private protestMarkers: ProtestMarker[] = [];
  private ucdpMarkers: UcdpMarker[] = [];
  private displacementMarkers: DisplacementMarker[] = [];
  private crossBorderMarkers: CrossBorderMarker[] = [];
  private climateMarkers: ClimateMarker[] = [];
  private gpsJamMarkers: GpsJamMarker[] = [];
  private techMarkers: TechMarker[] = [];
  private conflictZoneMarkers: ConflictZoneMarker[] = [];
  private milBaseMarkers: MilBaseMarker[] = [];
  private milBaseMarkersLoadPending = false;
  private nuclearSiteMarkers: NuclearSiteMarker[] = [];
  private irradiatorSiteMarkers: IrradiatorSiteMarker[] = [];
  private spaceportSiteMarkers: SpaceportSiteMarker[] = [];
  private earthquakeMarkers: EarthquakeMarker[] = [];
  private radiationMarkers: RadiationMarker[] = [];
  private economicMarkers: EconomicMarker[] = [];
  private datacenterMarkers: DatacenterMarker[] = [];
  private waterwayMarkers: WaterwayMarker[] = [];
  private mineralMarkers: MineralMarker[] = [];
  private flightDelayMarkers: FlightDelayMarker[] = [];
  private notamRingMarkers: NotamRingMarker[] = [];
  private newsLocationMarkers: NewsLocationMarker[] = [];
  private flashMarkers: FlashMarker[] = [];
  private cableAdvisoryMarkers: CableAdvisoryMarker[] = [];
  private repairShipMarkers: RepairShipMarker[] = [];
  private aisMarkers: AisDisruptionMarker[] = [];
  private ukmtoMarkers: UkmtoMarker[] = [];
  private reservoirMarkers: ReservoirMarker[] = [];
  private cyberIncidentMarkers: CyberIncidentMarker[] = [];
  private satelliteMarkers: SatelliteMarker[] = [];
  private satelliteTrailPaths: GlobePath[] = [];
  private stormTrackPaths: GlobePath[] = [];
  private stormConePolygons: GlobePolygon[] = [];
  private orbitalTrackPaths: GlobePath[] = [];
  private orbitalOutlinePaths: GlobePath[] = [];
  private orbitalFootprintPolygons: GlobePolygon[] = [];
  private orbitalTrack: PassTrack | null = null;
  private orbitalTrackMarker: TrackPoint | null = null;
  private orbitalTarget: OrbitalTargetMarker | null = null;
  private orbitalReplayPaths: GlobePath[] = [];
  private orbitalSweptPolygons: GlobePolygon[] = [];
  private orbitalSweepFlushAt = 0;
  private satelliteFootprintMarkers: SatFootprintMarker[] = [];
  private imagerySceneMarkers: ImagerySceneMarker[] = [];
  private webcamMarkers: (WebcamMarkerData | WebcamClusterData)[] = [];
  /** Layers the marker budget is currently withholding markers from (#5368). */
  private markerTruncation: Record<string, GlobeLayerTruncation> = {};
  private layerFeedCaps: Record<string, LayerFeedCap> = {};
  private markerBudgetProfile: 'mobile' | 'desktop' = 'desktop';
  private webcamMarkerMode: string = (() => {
    try {
      return localStorage.getItem('wm-webcam-marker-mode') || 'icon';
    } catch {
      return 'icon';
    }
  })();
  private imageryFootprintPolygons: GlobePolygon[] = [];
  /** Timed paths and polygons the last flushes drew, so ones aging out of the time range get redrawn. */
  private shownTimedPaths = 0;
  private shownTimedPolygons = 0;
  private lastImageryCenter: { lat: number; lon: number } | null = null;
  private imageryFetchTimer: ReturnType<typeof setTimeout> | null = null;
  private imageryFetchVersion = 0;
  private controlsEndHandler: (() => void) | null = null;
  private controlsStartHandler: (() => void) | null = null;
  private satBeamGroup: any = null;
  private tradeRouteSegments: TradeRouteSegment[] = [];
  private globePaths: GlobePath[] = [];
  private cableFaultIds = new Set<string>();
  private cableDegradedIds = new Set<string>();
  private ciiScoresMap: Map<string, { score: number; level: string }> = new Map();
  private countriesGeoData: FeatureCollection<Geometry> | null = null;
  private scenarioPolygons: GlobePolygon[] = [];
  /** Dashboard focus outline (#10453); polygons are built in flushPolygons once countries load. */
  private focusOutline: { chosen: Set<string>; neighbours: Set<string> } | null = null;

  // Current layers state
  private layers: MapLayers;
  private timeRange: TimeRange;
  private currentView: MapView = 'global';

  // Click callbacks
  private onNewsClick?: (item: Pick<NewsLocationInput, 'article' | 'title'>) => void;
  private onHotspotClickCb: ((h: Hotspot) => void) | null = null;
  private onTimeRangeChangeCb: ((r: TimeRange) => void) | null = null;

  // Auto-rotate timer (like Sentinel: resume after 60 s idle)
  private autoRotateTimer: ReturnType<typeof setTimeout> | null = null;

  // Overlay UI elements
  private layerTogglesEl: HTMLElement | null = null;
  private tooltipEl: HTMLElement | null = null;
  private satelliteSitesAbort: AbortController | null = null;
  private satelliteSitesView: {
    relabelSatelliteSites(host: HTMLElement): void;
    satelliteSitesOutdated(host: HTMLElement, noradId: string): boolean;
    advanceSatelliteSites(host: HTMLElement, nowMs: number): 'current' | 'rescan';
  } | null = null;
  private openSatelliteCard: { id: string; name: string; el: HTMLElement } | null = null;
  private satelliteSitesClock: ReturnType<typeof setInterval> | null = null;
  private satelliteSitesScanning = false;
  private satelliteCardI18nListener: (() => void) | null = null;
  private tooltipHideTimer: ReturnType<typeof setTimeout> | null = null;
  private satHoverStyle: HTMLStyleElement | null = null;
  private readonly chrome: boolean;

  // Callbacks
  private onLayerChangeCb: ((layer: keyof MapLayers, enabled: boolean, source: 'user' | 'programmatic') => void) | null = null;
  private onStateChangeCb: ((state: MapContainerState) => void) | null = null;
  private viewportSettleTimer: ReturnType<typeof setTimeout> | null = null;
  private viewportAnimationFrame: number | null = null;
  private viewportSettledPromise: Promise<boolean> = Promise.resolve(true);
  private resolveViewportSettled: ((completed: boolean) => void) | null = null;
  private viewportTarget: { lat: number; lng: number; altitude: number } | null = null;
  private viewportSettleDeadline = 0;
  private viewportAutoRotateBeforeMove: boolean | null = null;
  private viewportMovementGeneration = 0;
  private zoomCap: number | null = null;
  private onCountryClickCb?: (c: CountryClickPayload) => void;
  private readonly countryClickGesture: CountryClickGestureTracker = createCountryClickGestureTracker();
  private removeCountryClick: (() => void) | null = null;
  private onMapContextMenuCb?: (payload: { lat: number; lon: number; screenX: number; screenY: number }) => void;
  private removeLongPress: (() => void) | null = null;
  private readonly handleContextMenu = (e: MouseEvent): void => {
    // The time range, layer list and zoom buttons sit inside the container; holding one is not a map lookup.
    if (isMapControlTarget(e.target)) return;
    e.preventDefault();
    if (!this.onMapContextMenuCb || !this.globe) return;
    const rect = this.container.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    const coords = this.globe.toGlobeCoords(x, y);
    if (!coords) return;
    this.onMapContextMenuCb({ lat: coords.lat, lon: coords.lng, screenX: e.clientX, screenY: e.clientY });
  };

  private installCountryClick(canvas: HTMLCanvasElement): void {
    this.removeCountryClick?.();
    const onPointerDown = (e: PointerEvent) => {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      if (e.isPrimary === false) {
        markCountryClickDrag(this.countryClickGesture);
        return;
      }
      startCountryClickGesture(this.countryClickGesture, { x: e.clientX, y: e.clientY });
    };
    const onPointerMove = (e: PointerEvent) => {
      if (e.isPrimary === false) return;
      updateCountryClickGestureDrag(this.countryClickGesture, { x: e.clientX, y: e.clientY });
    };
    const onPointerEnd = (e: PointerEvent) => {
      if (e.isPrimary === false) return;
      finishCountryClickGesture(this.countryClickGesture);
    };
    const onClick = (e: MouseEvent) => {
      if (e.button !== 0) return;
      if (shouldSuppressCountryClick(this.countryClickGesture)) return;
      if (!this.onCountryClickCb || !this.globe || this.destroyed) return;
      const rect = this.container.getBoundingClientRect();
      const coords = this.globe.toGlobeCoords(e.clientX - rect.left, e.clientY - rect.top);
      if (!coords) return;
      const hit = getCountryAtCoordinates(coords.lat, coords.lng);
      if (!hit) return;
      this.onCountryClickCb({ lat: coords.lat, lon: coords.lng, code: hit.code, name: hit.name });
    };
    canvas.addEventListener('pointerdown', onPointerDown);
    canvas.addEventListener('pointermove', onPointerMove);
    canvas.addEventListener('pointerup', onPointerEnd);
    canvas.addEventListener('pointercancel', onPointerEnd);
    canvas.addEventListener('click', onClick);
    this.removeCountryClick = () => {
      canvas.removeEventListener('pointerdown', onPointerDown);
      canvas.removeEventListener('pointermove', onPointerMove);
      canvas.removeEventListener('pointerup', onPointerEnd);
      canvas.removeEventListener('pointercancel', onPointerEnd);
      canvas.removeEventListener('click', onClick);
    };
  }

  /** Right-click, or a long press on a phone, opens the point lookup. */
  private installContextMenu(): void {
    this.container.addEventListener('contextmenu', this.handleContextMenu);
    this.removeLongPress = installLongPressContextMenu(this.container, { ignore: isMapControlTarget });
  }

  constructor(container: HTMLElement, initialState: MapContainerState, options: GlobeMapOptions = {}) {
    this.container = container;
    this.chrome = options.chrome ?? true;
    this.popup = new MapPopup(this.container);
    this.layers = { ...initialState.layers };
    this.timeRange = initialState.timeRange;
    this.currentView = initialState.view;

    this.container.classList.add('globe-mode');
    this.container.style.cssText = 'width:100%;height:100%;background:#000;position:relative;';

    // An imagery search held while the satellite pass lookup was open runs for where the globe is now.
    this.stopViewportResume = onViewportRequestsResumed(() => {
      if (!this.destroyed && this.layers.satellites) void this.fetchImageryForViewport();
    });

    this.initPromise = this.initGlobe();
    this.initPromise.catch(err => {
      console.error('[GlobeMap] Init failed:', err);
      options.onInitError?.(err);
    });
  }

  // Resolves once initGlobe() has finished (this.globe is set on success). Lets
  // callers defer work that needs the globe — e.g. a replayed chokepoint deep
  // link — instead of dropping it during the async init window.
  public whenReady(): Promise<void> {
    return this.initPromise;
  }

  private async initGlobe(): Promise<void> {
    if (this.destroyed) return;

    const desktop = isDesktopRuntime();
    const initialScale = getGlobeRenderScale();
    const initialPixelRatio = desktop
      ? Math.min(resolveGlobePixelRatio(initialScale), 1.25)
      : resolveGlobePixelRatio(initialScale);
    const config: ConfigOptions = {
      animateIn: false,
      rendererConfig: {
        // Desktop (Tauri/WebView2) can fall back to software rendering on some machines.
        // Keep defaults conservative to avoid 1fps reports (see #930).
        powerPreference: desktop ? 'high-performance' : 'default',
        logarithmicDepthBuffer: !desktop,
        antialias: initialPixelRatio > 1,
      },
    };

    const globe = new Globe(this.container, config) as GlobeInstance;

    if (this.destroyed) {
      globe._destructor();
      return;
    }

    const satStyle = document.createElement('style');
    satStyle.textContent = `.sat-hit:hover .sat-dot { transform: scale(2.5); box-shadow: 0 0 10px 4px currentColor; }`;
    document.head.appendChild(satStyle);
    this.satHoverStyle = satStyle;

    this.unsubscribeGlobeQuality?.();
    this.unsubscribeGlobeQuality = subscribeGlobeRenderScaleChange((scale) => {
      this.applyRenderQuality(scale);
      this.applyPerformanceProfile(resolvePerformanceProfile(scale));
    });

    // Initial sizing: use container dimensions, fall back to window if not yet laid out
    const initW = this.container.clientWidth || window.innerWidth;
    const initH = this.container.clientHeight || window.innerHeight;

    const initialTexture = getGlobeTexture();
    globe
      .globeImageUrl(staticAssetUrl(GLOBE_TEXTURE_URLS[initialTexture]))
      .backgroundImageUrl('')
      .atmosphereColor('#4466cc')
      .atmosphereAltitude(0.18)
      .width(initW)
      .height(initH)
      .pathTransitionDuration(0);

    // Orbit controls — match Sentinel's settings
    const controls = globe.controls() as GlobeControlsLike;
    this.controls = controls;
    // three r183 OrbitControls only position-tracks touch pointers but reads the
    // surviving/second pointer's position in mixed mouse|pen + touch gestures —
    // crashes reading undefined.x on touchscreen laptops (WORLDMONITOR-QD).
    guardOrbitControlsPointerTracking(controls);
    controls.autoRotate = !desktop && !this.autoRotateHeld;
    controls.autoRotateSpeed = 0.3;
    controls.enablePan = false;
    controls.enableZoom = true;
    controls.zoomSpeed = 1.4;
    controls.minDistance = 101;
    controls.maxDistance = 600;
    controls.enableDamping = !desktop;

    this.controlsStartHandler = () => {
      this.reservoirRevealSeq++;
      if (this.viewportTarget) this.settleViewportMovement(false);
    };
    controls.addEventListener('start', this.controlsStartHandler);
    this.controlsEndHandler = () => {
      // Snapshot before publishing state: a synchronous subscriber can start a
      // newer movement, and this old event must never settle that generation.
      const viewportMovementGeneration = this.viewportTarget
        ? this.viewportMovementGeneration
        : null;
      // Truncated layers are ranked by nearness to the camera, so the visible
      // subset is only correct for the POV it was computed at. Re-select when
      // the camera settles — that is what makes "rotate or zoom to bring others
      // in" true rather than a promise the badge cannot keep (#5368).
      this.reselectMarkersForViewport();
      this.onStateChangeCb?.(this.getState());
      if (viewportMovementGeneration !== null) {
        queueMicrotask(() => {
          this.trySettleViewportMovement(true, viewportMovementGeneration);
        });
      }
      if (!this.layers.satellites) return;
      if (this.imageryFetchTimer) clearTimeout(this.imageryFetchTimer);
      this.imageryFetchTimer = setTimeout(() => this.fetchImageryForViewport(), 800);
    };
    controls.addEventListener('end', this.controlsEndHandler);

    // Force the canvas to visually fill the container so it expands with CSS transitions.
    // globe.gl sets explicit width/height attributes; we override the CSS so the canvas
    // always covers the full container even before the next renderer resize fires.
    const glCanvas = this.container.querySelector('canvas');
    if (glCanvas) {
      (glCanvas as HTMLElement).style.cssText =
        'position:absolute;top:0;left:0;width:100% !important;height:100% !important;';
    }

    // Globe attribution (texture + OpenStreetMap data)
    const attribution = document.createElement('div');
    attribution.className = 'map-attribution';
    setTrustedHtml(attribution, trustedHtml('© <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a> © <a href="https://www.naturalearthdata.com" target="_blank" rel="noopener">Natural Earth</a>', "legacy direct innerHTML migration"));
    this.container.appendChild(attribution);

    // Upgrade material to MeshStandardMaterial + add scene enhancements
    // Save default material for classic preset restoration
    this.savedDefaultMaterial = globe.globeMaterial();

    // Apply visual enhancements based on preset
    const initialPreset = getGlobeVisualPreset();
    if (initialPreset === 'enhanced') {
      setTimeout(() => this.applyEnhancedVisuals(), 800);
    }

    this.unsubscribeVisualPreset = subscribeGlobeVisualPresetChange((preset) => {
      this.applyVisualPreset(preset);
    });

    // Subscribe to texture changes (kept as-is)
    this.unsubscribeGlobeTexture = subscribeGlobeTextureChange((texture) => {
      if (this.globe) this.globe.globeImageUrl(staticAssetUrl(GLOBE_TEXTURE_URLS[texture]));
    });

    // Pause auto-rotate on user interaction; resume after 60 s idle (like Sentinel)
    const pauseAutoRotate = () => {
      if (this.renderPaused) return;
      // A user gesture during a tracked camera move owns the post-move state:
      // do not restore the auto-rotation that was active before the tween.
      if (this.viewportAutoRotateBeforeMove !== null) {
        this.viewportAutoRotateBeforeMove = false;
      }
      controls.autoRotate = false;
      if (this.autoRotateTimer) clearTimeout(this.autoRotateTimer);
    };
    const scheduleResumeAutoRotate = () => {
      if (this.renderPaused) return;
      if (this.autoRotateTimer) clearTimeout(this.autoRotateTimer);
      this.autoRotateTimer = setTimeout(() => {
        if (this.renderPaused || this.orbitalTarget || this.autoRotateHeld) return;
        if (this.viewportAutoRotateBeforeMove !== null) {
          this.viewportAutoRotateBeforeMove = !desktop;
        } else {
          controls.autoRotate = !desktop;
        }
      }, 60_000);
    };

    const canvas = this.container.querySelector('canvas');
    if (canvas) {
      // Wake globe on any user interaction (idle rendering optimization)
      const wakeOnInteraction = () => this.wakeGlobe();
      canvas.addEventListener('pointerdown', () => { pauseAutoRotate(); wakeOnInteraction(); });
      canvas.addEventListener('wheel', wakeOnInteraction, { passive: true });
      let lastMoveWake = 0;
      canvas.addEventListener('mousemove', () => {
        const now = performance.now();
        if (now - lastMoveWake > 500) { lastMoveWake = now; wakeOnInteraction(); }
      }, { passive: true });
      canvas.addEventListener('pointerup', scheduleResumeAutoRotate);
      this.installCountryClick(canvas);
      canvas.addEventListener('webglcontextlost', (e) => {
        e.preventDefault();
        this.webglLost = true;
        console.warn('[GlobeMap] WebGL context lost — will restore when browser recovers');
      });
      canvas.addEventListener('webglcontextrestored', () => {
        this.webglLost = false;
        console.info('[GlobeMap] WebGL context restored');
        this.flushMarkers();
      });
    }

    this.installContextMenu();

    // Wire HTML marker layer
    globe
      .htmlElementsData([])
      .htmlLat((d: object) => (d as GlobeMarker)._lat)
      .htmlLng((d: object) => (d as GlobeMarker)._lng)
      .htmlAltitude((d: object) => {
        const m = d as GlobeMarker;
        if (m._kind === 'satFootprint') return 0;
        if (m._kind === 'satellite') return (m as SatelliteMarker).alt / 6371;
        if (m._kind === 'flight' || m._kind === 'vessel' || m._kind === 'cluster') return 0.012;
        if (m._kind === 'hotspot') return 0.005;
        return 0.003;
      })
      .htmlElement((d: object) => this.buildMarkerElement(d as GlobeMarker));

    // Arc accessors — set once, only data changes on flush

    (globe as any)
      .arcStartLat((d: TradeRouteSegment) => d.sourcePosition[1])
      .arcStartLng((d: TradeRouteSegment) => d.sourcePosition[0])
      .arcEndLat((d: TradeRouteSegment) => d.targetPosition[1])
      .arcEndLng((d: TradeRouteSegment) => d.targetPosition[0])
      .arcColor((d: TradeRouteSegment) => {
        if (d.status === 'disrupted') return ['rgba(255,32,32,0.1)', 'rgba(255,32,32,0.8)', 'rgba(255,32,32,0.1)'];
        if (d.status === 'high_risk') return ['rgba(255,180,0,0.1)', 'rgba(255,180,0,0.7)', 'rgba(255,180,0,0.1)'];
        if (d.category === 'energy')    return ['rgba(255,140,0,0.05)', 'rgba(255,140,0,0.6)', 'rgba(255,140,0,0.05)'];
        if (d.category === 'container') return ['rgba(68,136,255,0.05)', 'rgba(68,136,255,0.6)', 'rgba(68,136,255,0.05)'];
        return ['rgba(68,204,136,0.05)', 'rgba(68,204,136,0.6)', 'rgba(68,204,136,0.05)'];
      })
      .arcAltitudeAutoScale(0.3)
      .arcStroke(0.5)
      .arcDashLength(0.9)
      .arcDashGap(4)
      .arcDashAnimateTime(5000)
      .arcLabel((d: TradeRouteSegment) => escapeHtml(`${d.routeName} · ${d.volumeDesc}`));

    // Path accessors — set once
    (globe as any)
      .pathPoints((d: GlobePath) => d?.points ?? [])
      .pathPointLat((p: number[]) => p[1])
      .pathPointLng((p: number[]) => p[0])
      .pathPointAlt((p: number[], _idx: number, path: object) => {
        const pathType = (path as GlobePath)?.pathType;
        if (pathType === 'orbitalTrack') return 0.007;
        if (pathType === 'orbitalEdge') return 0.008;
        if (pathType === 'orbitalOutline') return 0.006;
        return pathType === 'orbit' && p.length > 2 ? (p[2] ?? 0) / 6371 : 0;
      })
      .pathColor((d: GlobePath) => {
        if (!d) return 'rgba(180,160,255,0.6)';
        if (d.pathType === 'orbit') {
          const colors: Record<string, string> = { CN: 'rgba(255,32,32,0.4)', RU: 'rgba(255,136,0,0.4)', US: 'rgba(68,136,255,0.4)', EU: 'rgba(68,204,68,0.4)' };
          return colors[d.country || ''] || 'rgba(200,200,255,0.3)';
        }
        if (d.pathType === 'cable') {
          if (this.cableFaultIds.has(d.id))    return '#ff3030';
          if (this.cableDegradedIds.has(d.id)) return '#ff8800';
          return 'rgba(0,200,255,0.65)';
        }
        if (d.pathType === 'oil')   return d.approximate ? 'rgba(255,140,0,0.33)' : 'rgba(255,140,0,0.6)';
        if (d.pathType === 'gas')   return d.approximate ? 'rgba(80,220,120,0.33)' : 'rgba(80,220,120,0.6)';
        if (d.pathType === 'stormTrack') return 'rgba(255,100,100,0.8)';
        if (d.pathType === 'orbitalTrack') return orbitalColor('--text-dim', 0.9);
        if (d.pathType === 'orbitalEdge') return orbitalColor('--green', 1);
        if (d.pathType === 'orbitalOutline') return orbitalColor('--green', 0.55);
        if (d.pathType === 'stormHistory') {
          const w = d.windKt || 0;
          if (w >= 137) return 'rgba(255,96,96,0.8)';
          if (w >= 96) return 'rgba(255,140,0,0.8)';
          if (w >= 64) return 'rgba(255,231,117,0.8)';
          if (w >= 34) return 'rgba(94,186,255,0.8)';
          return 'rgba(160,160,160,0.6)';
        }
        return 'rgba(180,160,255,0.6)';
      })
      .pathStroke((d: GlobePath) => {
        if (!d) return 0.6;
        if (d.pathType === 'orbit') return 0.3;
        if (d.pathType === 'cable') return 0.3;
        if (d.pathType === 'orbitalEdge') return 2.6;
        if (d.pathType === 'stormTrack' || d.pathType === 'stormHistory' || d.pathType === 'orbitalTrack') return 1.2;
        if (d.pathType === 'orbitalOutline') return 0.8;
        return 0.6;
      })
      .pathDashLength((d: GlobePath) => {
        if (!d) return 0.6;
        if (d.pathType === 'orbit') return 0.4;
        if (d.pathType === 'cable') return 1;
        if (d.pathType === 'stormTrack') return 0.8;
        if (d.pathType === 'stormHistory' || d.pathType === 'orbitalTrack' || d.pathType === 'orbitalEdge' || d.pathType === 'orbitalOutline') return 1;
        return 0.6;
      })
      .pathDashGap((d: GlobePath) => {
        if (!d) return 0.25;
        if (d.pathType === 'orbit') return 0.15;
        if (d.pathType === 'cable') return 0;
        if (d.pathType === 'stormTrack') return 0.4;
        if (d.pathType === 'stormHistory' || d.pathType === 'orbitalTrack' || d.pathType === 'orbitalEdge' || d.pathType === 'orbitalOutline') return 0;
        return 0.25;
      })
      .pathDashAnimateTime((d: GlobePath) => {
        if (!d) return 5000;
        if (d.pathType === 'orbit') return 0;
        if (d.pathType === 'cable') return 0;
        if (d.pathType === 'stormTrack') return 3000;
        if (d.pathType === 'stormHistory' || d.pathType === 'orbitalTrack' || d.pathType === 'orbitalEdge' || d.pathType === 'orbitalOutline') return 0;
        return 5000;
      })
      .pathLabel((d: GlobePath) => escapeHtml(d?.name ?? ''));

    (globe as any)
      .pointsData([])
      .pointLat((d: TrackPoint) => d.lat)
      .pointLng((d: TrackPoint) => d.lon)
      .pointColor(() => orbitalColor('--text', 1))
      .pointAltitude(() => 0.01)
      .pointRadius(() => 0.5);

    // Polygon accessors — set once
    (globe as any)
      .polygonGeoJsonGeometry((d: GlobePolygon) => ({ type: 'Polygon', coordinates: d.coords }))
      .polygonCapColor((d: GlobePolygon) => {
        if (d._kind === 'cii') return GlobeMap.CII_GLOBE_COLORS[d.level!] ?? 'rgba(0,0,0,0)';
        if (d._kind === 'conflict') return GlobeMap.CONFLICT_CAP[d.intensity!] ?? GlobeMap.CONFLICT_CAP.low;
        if (d._kind === 'imageryFootprint') return 'rgba(0,0,0,0)';
        if (d._kind === 'forecastCone') return 'rgba(255,140,60,0.2)';
        if (d._kind === 'orbitalFootprint') return orbitalColor('--green', 0.07);
        if (d._kind === 'orbitalSwept') return orbitalColor('--green', 0.24);
        if (d._kind === 'scenario') return 'rgba(220,60,40,0.3)';
        if (d._kind === 'focusChosen' || d._kind === 'focusNeighbour') return '';
        return 'rgba(255,60,60,0.15)';
      })
      .polygonSideColor((d: GlobePolygon) => {
        if (d._kind === 'cii') return 'rgba(0,0,0,0)';
        if (d._kind === 'conflict') return GlobeMap.CONFLICT_SIDE[d.intensity!] ?? GlobeMap.CONFLICT_SIDE.low;
        if (d._kind === 'imageryFootprint') return 'rgba(0,0,0,0)';
        if (d._kind === 'forecastCone') return 'rgba(255,140,60,0.1)';
        if (d._kind === 'orbitalFootprint' || d._kind === 'orbitalSwept') return 'rgba(0,0,0,0)';
        if (d._kind === 'scenario') return 'rgba(0,0,0,0)';
        if (d._kind === 'focusChosen' || d._kind === 'focusNeighbour') return '';
        return 'rgba(255,60,60,0.08)';
      })
      .polygonStrokeColor((d: GlobePolygon) => {
        if (d._kind === 'cii') return 'rgba(80,80,80,0.3)';
        if (d._kind === 'conflict') return GlobeMap.CONFLICT_STROKE[d.intensity!] ?? GlobeMap.CONFLICT_STROKE.low;
        if (d._kind === 'imageryFootprint') return '#00b4ff';
        if (d._kind === 'forecastCone') return 'rgba(255,140,60,0.5)';
        if (d._kind === 'orbitalFootprint' || d._kind === 'orbitalSwept') return 'rgba(0,0,0,0)';
        if (d._kind === 'scenario') return 'transparent';
        if (d._kind === 'focusChosen') return GlobeMap.FOCUS_CHOSEN_STROKE;
        if (d._kind === 'focusNeighbour') return GlobeMap.FOCUS_NEIGHBOUR_STROKE;
        return '#ff4444';
      })
      .polygonAltitude((d: GlobePolygon) => {
        if (d._kind === 'cii') return 0.002;
        if (d._kind === 'conflict') return GlobeMap.CONFLICT_ALT[d.intensity!] ?? GlobeMap.CONFLICT_ALT.low;
        // Above the highest conflict cap (0.006), chosen above neighbours.
        if (d._kind === 'focusChosen') return 0.008;
        if (d._kind === 'focusNeighbour') return 0.007;
        return 0.005;
      })
      .polygonLabel((d: GlobePolygon) => {
        if (d._kind === 'cii') return `<b>${escapeHtml(d.name)}</b><br/>${t('components.deckgl.layers.ciiChoropleth')}: ${Number.isFinite(Number(d.score)) ? Number(d.score).toLocaleString(getLocale()) : '—'}/${(100).toLocaleString(getLocale())} (${escapeHtml(severityLabel(d.level, { upper: false }))})`;
        if (d._kind === 'conflict') {
          let label = `<b>${escapeHtml(d.name)}</b>`;
          if (d.parties?.length) label += `<br/>${t('components.deckgl.tooltip.parties')}: ${d.parties.map(p => escapeHtml(p)).join(', ')}`;
          if (d.casualties) label += `<br/>${t('components.deckgl.tooltip.casualties')}: ${escapeHtml(d.casualties.value)} (${conflictFigureSourceText(d.casualties)})`;
          return label;
        }
        if (d._kind === 'imageryFootprint') {
          let label = `<span style="color:#00b4ff;font-weight:bold;">&#128752; ${escapeHtml(d.satellite ?? '')}</span>`;
          if (d.datetime) label += `<br><span style="opacity:.7;">${escapeHtml(formatSceneTime(d.datetime))}</span>`;
          if (d.resolutionM != null || d.mode) {
            const parts: string[] = [];
            if (d.resolutionM != null) parts.push(`${Number.isFinite(Number(d.resolutionM)) ? Number(d.resolutionM) : '—'}m`);
            if (d.mode) parts.push(escapeHtml(d.mode));
            label += `<br><span style="opacity:.5;">${t('components.deckgl.tooltip.resolution')}: ${parts.join(' \u00B7 ')}</span>`;
          }
          if (isAllowedPreviewUrl(d.previewUrl)) {
            const safeHref = escapeHtml(new URL(d.previewUrl!).href);
            label += `<br><img src="${safeHref}" referrerpolicy="no-referrer" loading="lazy" decoding="async" style="max-width:180px;max-height:120px;margin-top:4px;border-radius:4px;" class="imagery-preview" alt="">`;
          }
          return label;
        }
        return escapeHtml(d.name);
      });

    this.globe = globe;
    this.initialized = true;

    // Apply initial render quality + performance profile
    this.applyRenderQuality(initialScale);
    this.applyPerformanceProfile(resolvePerformanceProfile(initialScale));

    // Add overlay UI (zoom controls + layer panel)
    if (this.chrome) {
      this.createControls();
      this.createLayerToggles();
      this.createTimeSlider();
    }

    // Load static datasets
    this.setHotspots(INTEL_HOTSPOTS);
    this.initStaticLayers();
    this.setConflictZones();

    // Navigate to initial view
    this.setView(this.currentView);

    this.layers.dayNight = false;
    this.hideLayerToggle('dayNight');

    // Flush any data that arrived before init completed
    this.flushMarkers();
    this.flushArcs();
    this.flushPaths();
    this.flushPolygons();

    // Initial imagery fetch if satellites layer is already enabled
    if (this.layers.satellites) {
      this.fetchImageryForViewport();
    }

    // Idle rendering: pause animation when nothing is happening
    this.setupVisibilityHandler();
    this.scheduleIdlePause();

    // Load countries GeoJSON for CII choropleth
    getCountriesGeoJson().then(geojson => {
      if (geojson && !this.destroyed) {
        this.countriesGeoData = geojson;
        this.reversedRingCache.clear();
        this.flushPolygons();
      }
    }).catch(err => { if (import.meta.env.DEV) console.warn('[GlobeMap] Failed to load countries GeoJSON', err); });
  }

  // ─── Marker element builder ────────────────────────────────────────────────

  private pulseStyle(duration: string): string {
    return this._pulseEnabled ? `animation:globe-pulse ${duration} ease-out infinite;` : 'animation:none;';
  }

  /** Wrap marker content in an invisible 20×20px hit target for easier clicking on the globe. */
  private static wrapHit(inner: string): string {
    return `<div style="width:20px;height:20px;display:flex;align-items:center;justify-content:center">${inner}</div>`;
  }

  private buildMarkerElement(d: GlobeMarker): HTMLElement {
    const el = document.createElement('div');
    el.style.cssText = 'pointer-events:auto;cursor:pointer;user-select:none;touch-action:none;';

    if (d._kind === 'conflict') {
      const size = Math.min(12, 6 + (d.fatalities ?? 0) * 0.4);
      setTrustedHtml(el, trustedHtml(GlobeMap.wrapHit(`
        <div style="position:relative;width:${size}px;height:${size}px;">
          <div style="
            position:absolute;inset:0;border-radius:50%;
            background:rgba(255,50,50,0.85);
            border:1.5px solid rgba(255,120,120,0.9);
            box-shadow:0 0 6px 2px rgba(255,50,50,0.5);
          "></div>
          <div style="
            position:absolute;inset:-4px;border-radius:50%;
            background:rgba(255,50,50,0.2);
            ${this.pulseStyle('2s')}
          "></div>
        </div>`), "legacy direct innerHTML migration"));
      el.title = `${d.location}`;
    } else if (d._kind === 'hotspot') {
      const colors: Record<number, string> = { 5: '#ff2020', 4: '#ff6600', 3: '#ffaa00', 2: '#ffdd00', 1: '#88ff44' };
      const c = colors[d.escalationScore] ?? '#ffaa00';
      setTrustedHtml(el, trustedHtml(GlobeMap.wrapHit(`
        <div style="
          width:10px;height:10px;
          background:${c};
          border:1.5px solid rgba(255,255,255,0.6);
          clip-path:polygon(50% 0%,100% 50%,50% 100%,0% 50%);
          box-shadow:0 0 8px 2px ${c}88;
        "></div>`), "legacy direct innerHTML migration"));
      el.title = d.name;
    } else if (d._kind === 'flight') {
      const heading = d.heading ?? 0;
      const color = GlobeMap.FLIGHT_TYPE_COLORS[d.type] ?? '#cccccc';
      setTrustedHtml(el, trustedHtml(GlobeMap.wrapHit(`
        <div style="transform:rotate(${heading}deg);font-size:calc(11px * var(--wm-panel-effective-scale, 1));color:${color};text-shadow:0 0 4px ${color}88;line-height:1;">
          ✈
        </div>`), "legacy direct innerHTML migration"));
      el.title = `${d.callsign} (${d.type})`;
    } else if (d._kind === 'vessel') {
      const c = GlobeMap.VESSEL_TYPE_COLORS[d.type] ?? '#44aaff';
      const icon = GlobeMap.VESSEL_TYPE_ICONS[d.type] ?? '\u26f4';
      const isCarrier = d.type === 'carrier';
      const sz = isCarrier ? 15 : 10;
      const glow = isCarrier ? `0 0 10px 4px ${c}bb` : `0 0 4px ${c}88`;
      const darkRing = d.isDark
        ? `<div style="position:absolute;inset:-6px;border-radius:50%;border:2px solid #ff444499;${this.pulseStyle('1.5s')}"></div>`
        : '';
      const usniRing = d.usniSource
        ? `<div style="position:absolute;inset:-4px;border-radius:50%;border:2px dashed #ffaa4466;"></div>`
        : '';
      setTrustedHtml(el, trustedHtml(GlobeMap.wrapHit(
        `<div style="position:relative;display:inline-flex;align-items:center;justify-content:center;">` +
        darkRing +
        usniRing +
        `<div style="font-size:${sz}px;color:${c};text-shadow:${glow};line-height:1;${d.usniSource ? 'opacity:0.8;' : ''}">${icon}</div>` +
        `</div>`
      ), "legacy direct innerHTML migration"));
      el.title = `${d.name}${d.hullNumber ? ` (${d.hullNumber})` : ''} \u00b7 ${d.typeLabel} \u00b7 ${d.usniSource ? t('popups.militaryVessel.estPosition') : t('popups.militaryVessel.aisLive')}`;
    } else if (d._kind === 'cluster') {
      const cc = GlobeMap.CLUSTER_ACTIVITY_COLORS[d.activityType ?? 'unknown'] ?? '#6688aa';
      const sz = Math.max(14, Math.min(26, 12 + d.vesselCount * 2));
      setTrustedHtml(el, trustedHtml(GlobeMap.wrapHit(
        `<div style="position:relative;display:inline-flex;align-items:center;justify-content:center;width:${sz}px;height:${sz}px;">` +
        `<div style="position:absolute;inset:0;border-radius:50%;background:${cc}22;border:2px solid ${cc}bb;${this.pulseStyle('2.5s')}"></div>` +
        `<span style="position:relative;font-size:calc(9px * var(--wm-panel-effective-scale, 1));color:${cc};font-weight:bold;line-height:1;">${d.vesselCount}</span>` +
        `</div>`
      ), "legacy direct innerHTML migration"));
      el.title = `${d.name} \u00b7 ${d.vesselCount} ${t('components.deckgl.tooltip.vessels')}`;
    } else if (d._kind === 'weather') {
      const severityColors: Record<string, string> = {
        Extreme: '#ff0044', Severe: '#ff6600', Moderate: '#ffaa00', Minor: '#88aaff',
      };
      const lead = d.alerts[0]!;
      const c = severityColors[lead.severity] ?? '#88aaff';
      setTrustedHtml(el, trustedHtml(GlobeMap.wrapHit(`<div style="font-size:calc(9px * var(--wm-panel-effective-scale, 1));color:${c};text-shadow:0 0 4px ${c}88;font-weight:bold;">⚡</div>`), "legacy direct innerHTML migration"));
      el.title = lead.headline || lead.event;
    } else if (d._kind === 'radiation') {
      const c = d.severity === 'spike' ? '#ff3030' : '#ffaa00';
      const ring = d.severity === 'spike'
        ? `<div style="position:absolute;inset:-5px;border-radius:50%;border:2px solid ${c}66;${this.pulseStyle('1.8s')}"></div>`
        : '';
      const confirmRing = d.corroborated
        ? '<div style="position:absolute;inset:-9px;border-radius:50%;border:1px dashed #7dd3fc88;"></div>'
        : '';
      setTrustedHtml(el, trustedHtml(GlobeMap.wrapHit(
        `<div style="position:relative;display:inline-flex;align-items:center;justify-content:center;">${ring}${confirmRing}<div style="font-size:calc(11px * var(--wm-panel-effective-scale, 1));color:${c};text-shadow:0 0 5px ${c}88;opacity:${d.confidence === 'low' ? 0.75 : 1};">☢</div></div>`
      ), "legacy direct innerHTML migration"));
      el.title = `${d.location} · ${d.severity} · ${d.confidence}`;
    } else if (d._kind === 'natural') {
      const typeIcons: Record<string, string> = {
        earthquakes: '〽', volcanoes: '🌋', severeStorms: '🌀',
        floods: '💧', wildfires: '🔥', drought: '☀',
      };
      const icon = typeIcons[d.category] ?? '⚠';
      setTrustedHtml(el, trustedHtml(GlobeMap.wrapHit(`<div style="font-size:calc(11px * var(--wm-panel-effective-scale, 1));">${icon}</div>`), "legacy direct innerHTML migration"));
      el.title = d.title;
    } else if (d._kind === 'iran') {
      const sc = getIranEventHexColor(d);
      setTrustedHtml(el, trustedHtml(GlobeMap.wrapHit(`
        <div style="position:relative;width:9px;height:9px;">
          <div style="position:absolute;inset:0;border-radius:50%;background:${sc};border:1.5px solid rgba(255,255,255,0.5);box-shadow:0 0 5px 2px ${sc}88;"></div>
          <div style="position:absolute;inset:-4px;border-radius:50%;background:${sc}33;${this.pulseStyle('2s')}"></div>
        </div>`), "legacy direct innerHTML migration"));
      el.title = d.title;
    } else if (d._kind === 'outage') {
      const sc = d.severity === 'total' ? '#ff2020' : d.severity === 'major' ? '#ff8800' : '#ffcc00';
      setTrustedHtml(el, trustedHtml(GlobeMap.wrapHit(`<div style="font-size:calc(12px * var(--wm-panel-effective-scale, 1));color:${sc};text-shadow:0 0 4px ${sc}88;">📡</div>`), "legacy direct innerHTML migration"));
      el.title = `${countryLabel(d.country)}: ${d.title}`;
    } else if (d._kind === 'trafficAnomaly') {
      setTrustedHtml(el, trustedHtml(GlobeMap.wrapHit(`<div style="font-size:calc(10px * var(--wm-panel-effective-scale, 1));color:#ffa000;text-shadow:0 0 4px #ffa00088;font-weight:bold;">⚡</div>`), "legacy direct innerHTML migration"));
      el.title = `${d.type || t('components.deckgl.tooltip.trafficAnomaly')}: ${d.locationName}`;
    } else if (d._kind === 'ddosHit') {
      const color = ddosMarkerHex(d);
      setTrustedHtml(el, trustedHtml(GlobeMap.wrapHit(`<div style="font-size:calc(10px * var(--wm-panel-effective-scale, 1));color:${color};text-shadow:0 0 4px ${color}88;font-weight:bold;">⚔</div>`), "legacy direct innerHTML migration"));
      const parts = ddosLayerShares(d).map(share => `${share.label} ${share.percentage.toLocaleString(getLocale(), { maximumFractionDigits: 1 })}%`);
      const detail = parts.length > 0 ? parts.join(' · ') : `${d.percentage.toLocaleString(getLocale(), { maximumFractionDigits: 1 })}%`;
      el.title = `${t('components.deckgl.tooltip.ddosTarget', { country: countryLabel(d.countryName) })} (${detail})`;
    } else if (d._kind === 'cyber') {
      const sc = d.severity === 'critical' ? '#ff0044' : d.severity === 'high' ? '#ff4400' : d.severity === 'medium' ? '#ffaa00' : '#44aaff';
      setTrustedHtml(el, trustedHtml(GlobeMap.wrapHit(`<div style="font-size:calc(10px * var(--wm-panel-effective-scale, 1));color:${sc};text-shadow:0 0 4px ${sc}88;font-weight:bold;">🛡</div>`), "legacy direct innerHTML migration"));
      el.title = `${d.type}: ${d.indicator}`;
    } else if (d._kind === 'fire') {
      const intensity = d.brightness > 400 ? '#ff2020' : d.brightness > 330 ? '#ff6600' : '#ffaa00';
      setTrustedHtml(el, trustedHtml(GlobeMap.wrapHit(`<div style="font-size:calc(10px * var(--wm-panel-effective-scale, 1));color:${intensity};text-shadow:0 0 4px ${intensity}88;">🔥</div>`), "legacy direct innerHTML migration"));
      el.title = `${t('components.deckgl.tooltip.fire')} — ${d.region}`;
      // A satellite detection opens the fire popup, so it is a button the keyboard can reach too.
      if (fireDetectionPopupData(d.detection)) this.makeMarkerKeyboardButton(el, d);
    } else if (d._kind === 'protest') {
      const typeColors: Record<string, string> = {
        riot: '#ff3030', protest: '#ffaa00', strike: '#44aaff',
        demonstration: '#88ff44', civil_unrest: '#ff6600',
      };
      const c = typeColors[d.eventType] ?? '#ffaa00';
      setTrustedHtml(el, trustedHtml(GlobeMap.wrapHit(`<div style="font-size:calc(11px * var(--wm-panel-effective-scale, 1));color:${c};text-shadow:0 0 4px ${c}88;">📢</div>`), "legacy direct innerHTML migration"));
      el.title = d.title;
    } else if (d._kind === 'ucdp') {
      const size = Math.min(10, 5 + (d.deaths || 0) * 0.3);
      setTrustedHtml(el, trustedHtml(GlobeMap.wrapHit(`
        <div style="position:relative;width:${size}px;height:${size}px;">
          <div style="position:absolute;inset:0;border-radius:50%;background:rgba(255,100,0,0.85);border:1.5px solid rgba(255,160,80,0.9);box-shadow:0 0 5px 2px rgba(255,100,0,0.5);"></div>
        </div>`), "legacy direct innerHTML migration"));
      el.title = t('components.deckgl.tooltip.versus', { a: d.sideA, b: d.sideB });
    } else if (d._kind === 'crossBorder') {
      el.style.translate = `${d.offset[0]}px ${d.offset[1]}px`;
      el.appendChild(createCrossBorderMarker(d.point));
    } else if (d._kind === 'displacement') {
      setTrustedHtml(el, trustedHtml(GlobeMap.wrapHit(`<div style="font-size:calc(11px * var(--wm-panel-effective-scale, 1));color:#88bbff;text-shadow:0 0 4px #88bbff88;">👥</div>`), "legacy direct innerHTML migration"));
      el.title = `${countryLabel(d.origin)} → ${countryLabel(d.asylum)}`;
    } else if (d._kind === 'climate') {
      const typeColors: Record<string, string> = { warm: '#ff4400', cold: '#44aaff', wet: '#00ccff', dry: '#ff8800', mixed: '#88ff88' };
      const c = typeColors[d.type] ?? '#88ff88';
      setTrustedHtml(el, trustedHtml(GlobeMap.wrapHit(`<div style="font-size:calc(10px * var(--wm-panel-effective-scale, 1));color:${c};text-shadow:0 0 4px ${c}88;">🌡</div>`), "legacy direct innerHTML migration"));
      el.title = `${d.zone} (${d.type})`;
    } else if (d._kind === 'gpsjam') {
      const c = d.level === 'high' ? '#ff2020' : '#ff8800';
      setTrustedHtml(el, trustedHtml(GlobeMap.wrapHit(`<div style="font-size:calc(10px * var(--wm-panel-effective-scale, 1));color:${c};text-shadow:0 0 4px ${c}88;">📡</div>`), "legacy direct innerHTML migration"));
      el.title = `${t('components.deckgl.tooltip.gpsJamming')} (${severityLabel(d.level, { upper: false })})`;
    } else if (d._kind === 'tech') {
      setTrustedHtml(el, trustedHtml(GlobeMap.wrapHit(`<div style="font-size:calc(10px * var(--wm-panel-effective-scale, 1));color:#44aaff;text-shadow:0 0 4px #44aaff88;">💻</div>`), "legacy direct innerHTML migration"));
      el.title = d.title;
    } else if (d._kind === 'conflictZone') {
      const intColor = d.intensity === 'high' ? '#ff2020' : d.intensity === 'medium' ? '#ff8800' : '#ffcc00';
      setTrustedHtml(el, trustedHtml(`
        <div style="position:relative;width:20px;height:20px;">
          <div style="
            position:absolute;inset:0;border-radius:50%;
            background:${intColor}33;
            border:1.5px solid ${intColor}99;
            box-shadow:0 0 6px 2px ${intColor}44;
          "></div>
          <div style="
            position:absolute;top:50%;left:50%;transform:translate(-50%,-50%);
            font-size:calc(9px * var(--wm-panel-effective-scale, 1));line-height:1;color:${intColor};
          ">⚔</div>
        </div>`, "legacy direct innerHTML migration"));
      el.title = d.name;
    } else if (d._kind === 'milbase') {
      const typeColors: Record<string, string> = {
        'us-nato': '#4488ff', uk: '#4488ff', france: '#4488ff',
        russia: '#ff4444', china: '#ff8844', india: '#ff8844',
        other: '#aaaaaa',
      };
      const c = typeColors[d.type] ?? '#aaaaaa';
      setTrustedHtml(el, trustedHtml(GlobeMap.wrapHit(`
        <div style="
          width:0;height:0;
          border-left:5px solid transparent;
          border-right:5px solid transparent;
          border-bottom:9px solid ${c};
          filter:drop-shadow(0 0 3px ${c}88);
        "></div>`), "legacy direct innerHTML migration"));
      el.title = `${d.name}${d.country ? ' · ' + countryLabel(d.country) : ''}`;
    } else if (d._kind === 'nuclearSite') {
      setTrustedHtml(el, trustedHtml(GlobeMap.wrapHit(`<div style="font-size:calc(11px * var(--wm-panel-effective-scale, 1));color:#ffd700;text-shadow:0 0 4px #ffd70088;">☢</div>`), "legacy direct innerHTML migration"));
      el.title = `${d.name} (${d.type})`;
    } else if (d._kind === 'irradiator') {
      setTrustedHtml(el, trustedHtml(GlobeMap.wrapHit(`<div style="font-size:calc(10px * var(--wm-panel-effective-scale, 1));color:#ff8800;text-shadow:0 0 3px #ff880088;">⚠</div>`), "legacy direct innerHTML migration"));
      el.title = `${d.city}, ${countryLabel(d.country)}`;
    } else if (d._kind === 'spaceport') {
      setTrustedHtml(el, trustedHtml(GlobeMap.wrapHit(`<div style="font-size:calc(11px * var(--wm-panel-effective-scale, 1));color:#88ddff;text-shadow:0 0 4px #88ddff88;">🚀</div>`), "legacy direct innerHTML migration"));
      el.title = `${d.name} (${d.operator})`;
    } else if (d._kind === 'earthquake') {
      const mc = d.magnitude >= 6 ? '#ff2020' : d.magnitude >= 4 ? '#ff8800' : '#ffcc00';
      const sz = Math.max(8, Math.min(18, Math.round(d.magnitude * 2.5)));
      setTrustedHtml(el, trustedHtml(GlobeMap.wrapHit(`<div style="width:${sz}px;height:${sz}px;border-radius:50%;background:${mc}44;border:2px solid ${mc};box-shadow:0 0 6px 2px ${mc}55;"></div>`), "legacy direct innerHTML migration"));
      el.title = `M${d.magnitude.toFixed(1)} — ${d.place}`;
    } else if (d._kind === 'economic') {
      const ec = d.type === 'exchange' ? '#ffd700' : d.type === 'central-bank' ? '#4488ff' : '#44cc88';
      setTrustedHtml(el, trustedHtml(GlobeMap.wrapHit(`<div style="font-size:calc(11px * var(--wm-panel-effective-scale, 1));color:${ec};text-shadow:0 0 4px ${ec}88;">💰</div>`), "legacy direct innerHTML migration"));
      el.title = `${d.name} · ${countryLabel(d.country)}`;
    } else if (d._kind === 'datacenter') {
      const fill = d.planned ? 'rgba(136,68,255,0.15)' : 'rgba(136,68,255,0.45)';
      setTrustedHtml(el, trustedHtml(GlobeMap.wrapHit(`<div style="width:${d.sizePx}px;height:${d.sizePx}px;flex-shrink:0;box-sizing:border-box;border-radius:50%;background:${fill};border:1.5px ${d.planned ? 'dashed' : 'solid'} #8844ff;"></div>`), "legacy direct innerHTML migration"));
      el.title = `${d.name} (${d.owner})`;
      if (d._offset) el.style.translate = `${d._offset[0]}px ${d._offset[1]}px`;
    } else if (d._kind === 'waterway') {
      setTrustedHtml(el, trustedHtml(GlobeMap.wrapHit(`<div style="font-size:calc(10px * var(--wm-panel-effective-scale, 1));color:#44aadd;text-shadow:0 0 3px #44aadd88;">⚓</div>`), "legacy direct innerHTML migration"));
      el.title = d.name;
    } else if (d._kind === 'mineral') {
      setTrustedHtml(el, trustedHtml(GlobeMap.wrapHit(`<div style="font-size:calc(10px * var(--wm-panel-effective-scale, 1));color:#cc88ff;text-shadow:0 0 3px #cc88ff88;">💎</div>`), "legacy direct innerHTML migration"));
      el.title = `${d.mineral} — ${d.name}`;
    } else if (d._kind === 'flightDelay') {
      // 'unknown' = no telemetry (#3707). Render desaturated grey so users
      // don't conflate "no data" with the green/yellow "minor / normal" tier.
      const sc = d.severity === 'severe' ? '#ff2020'
               : d.severity === 'major' ? '#ff6600'
               : d.severity === 'moderate' ? '#ffaa00'
               : d.severity === 'unknown' ? '#7d7d8a'
               : '#ffee44';
      setTrustedHtml(el, trustedHtml(GlobeMap.wrapHit(`<div style="font-size:calc(11px * var(--wm-panel-effective-scale, 1));color:${sc};text-shadow:0 0 4px ${sc}88;">✈</div>`), "legacy direct innerHTML migration"));
      el.title = `${d.iata} — ${d.severity}`;
    } else if (d._kind === 'notamRing') {
      setTrustedHtml(el, trustedHtml(`<div style="position:relative;width:20px;height:20px;display:flex;align-items:center;justify-content:center;"><div style="position:absolute;inset:-3px;border-radius:50%;border:2px solid #ff282888;${this.pulseStyle('2s')}"></div><div style="font-size:calc(12px * var(--wm-panel-effective-scale, 1));color:#ff2828;text-shadow:0 0 6px #ff282888;">⚠</div></div>`, "legacy direct innerHTML migration"));
      el.title = `NOTAM: ${d.name}`;
    } else if (d._kind === 'cableAdvisory') {
      const sc = d.severity === 'fault' ? '#ff2020' : '#ff8800';
      setTrustedHtml(el, trustedHtml(GlobeMap.wrapHit(`<div style="font-size:calc(11px * var(--wm-panel-effective-scale, 1));color:${sc};text-shadow:0 0 4px ${sc}88;">🔌</div>`), "legacy direct innerHTML migration"));
      el.title = `${d.title} (${d.severity})`;
    } else if (d._kind === 'repairShip') {
      const sc = d.status === 'on-station' ? '#44ff88' : '#44aaff';
      setTrustedHtml(el, trustedHtml(GlobeMap.wrapHit(`<div style="font-size:calc(11px * var(--wm-panel-effective-scale, 1));color:${sc};text-shadow:0 0 4px ${sc}88;">🚢</div>`), "legacy direct innerHTML migration"));
      el.title = d.name;
    } else if (d._kind === 'newsLocation') {
      const tc = d.threatLevel === 'critical' ? '#ff2020'
               : d.threatLevel === 'high'     ? '#ff6600'
               : (d.threatLevel === 'elevated' || d.threatLevel === 'medium') ? '#ffaa00'
               : '#44aaff';
      setTrustedHtml(el, trustedHtml(`
        <div style="position:relative;width:16px;height:16px;">
          <div style="position:absolute;inset:0;border-radius:50%;background:${tc}44;border:1.5px solid ${tc};box-shadow:0 0 5px 2px ${tc}55;"></div>
          <div style="position:absolute;inset:-5px;border-radius:50%;background:${tc}22;${this.pulseStyle('1.8s')}"></div>
        </div>`, "legacy direct innerHTML migration"));
      el.title = d.title;
    } else if (d._kind === 'reservoirLevel') {
      const hit = document.createElement('div');
      hit.style.cssText = 'width:20px;height:20px;display:flex;align-items:center;justify-content:center';
      const dot = document.createElement('div');
      dot.className = `wl-globe-dot wl-tone-${reservoirTone(d.reservoir.status)}`;
      hit.appendChild(dot);
      el.appendChild(hit);
      el.title = `${d.reservoir.name} · ${reservoirStatusLabel(d.reservoir, t)}`;
      el.setAttribute('aria-label', el.title);
    } else if (d._kind === 'cyberIncident') {
      const named = d.incident.victim !== null;
      const color = cyberIncidentCssColor(d.incident.kind);
      const hit = document.createElement('div');
      hit.style.cssText = 'width:20px;height:20px;display:flex;align-items:center;justify-content:center';
      const diamond = document.createElement('div');
      diamond.className = named ? 'cyber-incident-globe-marker' : 'cyber-incident-globe-marker country-level';
      diamond.style.setProperty('--cyber-incident-kind', color);
      hit.appendChild(diamond);
      el.appendChild(hit);
      el.title = `${cyberIncidentTitle(d.incident, getCurrentLanguageTag(), t)} · ${cyberIncidentKindLabel(d.incident.kind, t)}`;
      this.makeMarkerKeyboardButton(el, d);
    } else if (d._kind === 'ukmtoIncident') {
      el.textContent = '⚓';
      el.title = ukmtoIncidentLabel(d.incident);
      el.setAttribute('aria-label', el.title);
    } else if (d._kind === 'aisDisruption') {
      const sc = d.severity === 'high' ? '#ff2020' : d.severity === 'elevated' ? '#ff8800' : '#44aaff';
      setTrustedHtml(el, trustedHtml(GlobeMap.wrapHit(`<div style="font-size:calc(11px * var(--wm-panel-effective-scale, 1));color:${sc};text-shadow:0 0 4px ${sc}88;">⛴</div>`), "legacy direct innerHTML migration"));
      el.title = d.name;
    } else if (d._kind === 'satellite') {
      const c = SAT_COUNTRY_COLORS[(d as SatelliteMarker).country] || '#ccccff';
      setTrustedHtml(el, trustedHtml(`<div class="sat-hit" style="width:16px;height:16px;display:flex;align-items:center;justify-content:center;margin:-8px 0 0 -8px;color:${c}"><div class="sat-dot" style="width:5px;height:5px;border-radius:50%;background:${c};box-shadow:0 0 6px 2px ${c}88;transition:transform .15s,box-shadow .15s;"></div></div>`, "legacy direct innerHTML migration"));
      el.title = `${(d as SatelliteMarker).name}`;
    } else if (d._kind === 'satFootprint') {
      const colors: Record<string, string> = { CN: '#ff2020', RU: '#ff8800', US: '#4488ff', EU: '#44cc44' };
      const c = colors[(d as SatFootprintMarker).country] || '#ccccff';
      setTrustedHtml(el, trustedHtml(`<div style="width:12px;height:12px;border-radius:50%;border:1px solid ${c}66;background:${c}15;margin:-6px 0 0 -6px"></div>`, "legacy direct innerHTML migration"));
      el.style.pointerEvents = 'none';
    } else if (d._kind === 'imageryScene') {
      setTrustedHtml(el, trustedHtml(GlobeMap.wrapHit(`<div style="font-size:calc(11px * var(--wm-panel-effective-scale, 1));color:#00b4ff;text-shadow:0 0 4px #00b4ff88;">&#128752;</div>`), "legacy direct innerHTML migration"));
      el.title = `${d.satellite} ${formatSceneTime(d.datetime)}`;
    } else if (d._kind === 'webcam') {
      const style = getCategoryStyle(d.category);
      const emoji = this.webcamMarkerMode === 'emoji' ? style.emoji : '\u{1F4F7}';
      setTrustedHtml(el, trustedHtml(GlobeMap.wrapHit(`<span style="background:${style.color}33;border:1px solid ${style.color}88;border-radius:10px;padding:1px 5px;font-size:calc(12px * var(--wm-panel-effective-scale, 1));">${emoji}</span>`), "legacy direct innerHTML migration"));
      el.title = d.title;
    } else if (d._kind === 'webcam-cluster') {
      setTrustedHtml(el, trustedHtml(GlobeMap.wrapHit(`<span style="background:#00d4ff33;border:1px solid #00d4ff88;border-radius:12px;padding:2px 7px;font-size:calc(11px * var(--wm-panel-effective-scale, 1));font-weight:bold;color:#00d4ff;">${d.count}</span>`), "legacy direct innerHTML migration"));
      el.title = countPhrase('components.deckgl.tooltip.webcamsCount', d.count);
    } else if (d._kind === 'orbitalTarget') {
      el.style.pointerEvents = 'none';
      el.replaceChildren(GlobeMap.orbitalReticle(d.lines));
    } else if (d._kind === 'flash') {
      el.style.pointerEvents = 'none';
      setTrustedHtml(el, trustedHtml(`
        <div style="position:relative;width:0;height:0;">
          <div style="position:absolute;width:44px;height:44px;border-radius:50%;
            border:2px solid rgba(255,255,255,0.9);background:rgba(255,255,255,0.2);
            left:-22px;top:-22px;
            ${this.pulseStyle('0.7s')}"></div>
        </div>`, "legacy direct innerHTML migration"));
    }

    // HTML markers sit above the canvas that owns OrbitControls. Preserve a
    // press as a click; only capture its pointer on the canvas once it is a drag.
    let dragged = false;
    el.addEventListener('wheel', (event) => {
      const canvas = this.container.querySelector('canvas');
      if (!canvas || this.destroyed) return;
      event.preventDefault();
      event.stopPropagation();
      canvas.dispatchEvent(new WheelEvent('wheel', event));
    }, { passive: false });
    el.addEventListener('pointerdown', (down) => {
      if (!down.isPrimary || down.button !== 0 || this.destroyed) return;
      this.pendingMarkerGestureCleanup?.();
      dragged = false;
      const canvas = this.container.querySelector('canvas');
      if (!canvas) return;
      const doc = el.ownerDocument;
      const cleanup = () => {
        doc.removeEventListener('pointermove', move);
        doc.removeEventListener('pointerup', end);
        doc.removeEventListener('pointercancel', end);
        this.pendingMarkerGestureCleanup = null;
      };
      const end = (event: PointerEvent) => {
        if (event.pointerId === down.pointerId) cleanup();
      };
      const move = (event: PointerEvent) => {
        if (event.pointerId !== down.pointerId) return;
        // A mouse release outside the document may not deliver pointerup here.
        if (event.buttons === 0) { cleanup(); return; }
        if (Math.hypot(event.clientX - down.clientX, event.clientY - down.clientY) < 4) return;
        dragged = true;
        markCountryClickDrag(this.countryClickGesture);
        cleanup();
        // OrbitControls captures the real pointer, then receives subsequent
        // native moves/up, including when the pointer leaves the marker.
        canvas.dispatchEvent(new PointerEvent('pointerdown', down));
        canvas.dispatchEvent(new PointerEvent('pointermove', event));
      };
      doc.addEventListener('pointermove', move);
      doc.addEventListener('pointerup', end);
      doc.addEventListener('pointercancel', end);
      this.pendingMarkerGestureCleanup = cleanup;
    });
    el.addEventListener('click', (e) => {
      e.stopPropagation();
      if (dragged) return;
      this.handleMarkerClick(d, el);
    });

    return el;
  }

  private makeMarkerKeyboardButton(el: HTMLElement, d: GlobeMarker): void {
    el.setAttribute('role', 'button');
    el.tabIndex = 0;
    el.setAttribute('aria-label', el.title);
    el.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      event.preventDefault();
      event.stopPropagation();
      this.handleMarkerClick(d, el);
    });
  }

  private handleMarkerClick(d: GlobeMarker, anchor: HTMLElement): void {
    this.reservoirRevealSeq++;
    if (d._kind === 'datacenter' && this.popup) {
      const dc = AI_DATA_CENTERS.find(center => center.id === d.id);
      if (dc) {
        const rect = anchor.getBoundingClientRect();
        const containerRect = this.container.getBoundingClientRect();
        this.hideTooltip();
        this.popup.show({ type: 'datacenter', data: dc,
          x: rect.left - containerRect.left + rect.width / 2, y: rect.top - containerRect.top });
        return;
      }
    }
    if (d._kind === 'reservoirLevel' && this.popup) {
      const rect = anchor.getBoundingClientRect();
      const containerRect = this.container.getBoundingClientRect();
      this.hideTooltip();
      this.popup.show({ type: 'reservoirLevel', data: d.reservoir,
        x: rect.left - containerRect.left + rect.width / 2, y: rect.top - containerRect.top });
      return;
    }
    if (d._kind === 'cyberIncident' && this.popup) {
      const rect = anchor.getBoundingClientRect();
      const containerRect = this.container.getBoundingClientRect();
      this.hideTooltip();
      this.popup.show({ type: 'cyberIncident', data: d.incident,
        x: rect.left - containerRect.left + rect.width / 2, y: rect.top - containerRect.top });
      return;
    }
    if (d._kind === 'fire' && this.popup) {
      const detection = fireDetectionPopupData(d.detection);
      if (detection) {
        const rect = anchor.getBoundingClientRect();
        const containerRect = this.container.getBoundingClientRect();
        this.hideTooltip();
        this.popup.show({ type: 'fireDetection', data: detection,
          x: rect.left - containerRect.left + rect.width / 2, y: rect.top - containerRect.top });
        return;
      }
    }
    if (d._kind === 'weather' && this.popup) {
      const rect = anchor.getBoundingClientRect();
      const containerRect = this.container.getBoundingClientRect();
      this.hideTooltip();
      this.popup.show({ ...weatherPopupContent(d.alerts),
        x: rect.left - containerRect.left + rect.width / 2, y: rect.top - containerRect.top });
      return;
    }
    if (d._kind === 'crossBorder' && this.popup) {
      const rect = anchor.getBoundingClientRect();
      const containerRect = this.container.getBoundingClientRect();
      this.hideTooltip();
      this.popup.show({ type: 'crossBorder', data: d.point,
        x: rect.left - containerRect.left + rect.width / 2, y: rect.top - containerRect.top });
      return;
    }
    if (d._kind === 'hotspot' && this.onHotspotClickCb) {
      this.onHotspotClickCb({
        id: d.id,
        name: d.name,
        lat: d._lat,
        lon: d._lng,
        keywords: [],
        escalationScore: d.escalationScore as Hotspot['escalationScore'],
      });
    }

    if (d._kind === 'flight' && this.popup) {
      const flight = this.flightData.get(d.id);
      if (flight) {
        const aRect = anchor.getBoundingClientRect();
        const cRect = this.container.getBoundingClientRect();
        const x = aRect.left - cRect.left + aRect.width / 2;
        const y = aRect.top - cRect.top;
        this.hideTooltip();
        this.popup.show({ type: 'militaryFlight', data: flight, x, y });
        this.popup.loadWingbitsLiveFlight(flight.hexCode);
        return;
      }
    }

    if (d._kind === 'vessel' && this.popup) {
      const vessel = this.vesselData.get(d.id);
      if (vessel) {
        const aRect = anchor.getBoundingClientRect();
        const cRect = this.container.getBoundingClientRect();
        const x = aRect.left - cRect.left + aRect.width / 2;
        const y = aRect.top  - cRect.top;
        this.hideTooltip();
        this.popup.show({ type: 'militaryVessel', data: vessel, x, y });
        return;
      }
    }

    if (d._kind === 'cluster' && this.popup) {
      const source = this.clusterData.get(d.id);
      const cluster = source && this.vesselClusterInRange(source, this.timeRangeCutoff());
      if (source && !cluster) {
        // Its vessels aged out of the time range since the marker was drawn.
        this.hideTooltip();
        this.flushMarkers();
        return;
      }
      if (cluster) {
        const aRect = anchor.getBoundingClientRect();
        const cRect = this.container.getBoundingClientRect();
        const x = aRect.left - cRect.left + aRect.width / 2;
        const y = aRect.top  - cRect.top;
        this.hideTooltip();
        this.popup.show({ type: 'militaryVesselCluster', data: cluster, x, y });
        return;
      }
    }

    if (d._kind === 'webcam-cluster' && this.globe) {
      const pov = this.globe.pointOfView();
      // Fly to cluster and zoom in (reduce altitude by 60%)
      this.moveViewport(
        { lat: d._lat, lng: d._lng, altitude: pov.altitude * 0.4 },
        800,
      );
    }
    if (d._kind === 'radiation' && this.popup) {
      const aRect = anchor.getBoundingClientRect();
      const cRect = this.container.getBoundingClientRect();
      const x = aRect.left - cRect.left + aRect.width / 2;
      const y = aRect.top - cRect.top;
      this.hideTooltip();
      this.popup.show({
        type: 'radiation',
        data: {
          id: d.id,
          source: d.source,
          contributingSources: d.contributingSources,
          location: d.location,
          country: d.country,
          lat: d._lat,
          lon: d._lng,
          value: d.value,
          unit: d.unit,
          observedAt: d.observedAt,
          freshness: d.freshness,
          baselineValue: d.baselineValue,
          delta: d.delta,
          zScore: d.zScore,
          severity: d.severity,
          confidence: d.confidence,
          corroborated: d.corroborated,
          conflictingSources: d.conflictingSources,
          convertedFromCpm: d.convertedFromCpm,
          sourceCount: d.sourceCount,
        },
        x,
        y,
      });
      return;
    }
    if (d._kind === 'newsLocation') {
      if (this.popup) {
        const rect = anchor.getBoundingClientRect();
        const containerRect = this.container.getBoundingClientRect();
        this.hideTooltip();
        this.popup.show({
          type: 'news',
          data: d.news,
          x: rect.left - containerRect.left + rect.width / 2,
          y: rect.top - containerRect.top,
        });
      } else {
        this.showMarkerTooltip(d, anchor);
      }
      this.onNewsClick?.(d.news);
      return;
    }
    this.showMarkerTooltip(d, anchor);
  }

  private showMarkerTooltip(d: GlobeMarker, anchor: HTMLElement): void {
    this.hideTooltip();
    const el = document.createElement('div');
    el.style.cssText = [
      'position:absolute',
      'background:rgba(10,12,16,0.95)',
      'border:1px solid rgba(60,120,60,0.6)',
      'padding:8px 12px',
      'border-radius:3px',
      'font-size:calc(11px * var(--wm-panel-effective-scale, 1))',
      'font-family:var(--font-mono)',
      'color:#d4d4d4',
      'max-width:280px',
      'z-index:1000',
      'pointer-events:auto',
      'line-height:1.5',
    ].join(';');

    const closeBtn = `<button style="position:absolute;top:4px;right:4px;background:none;border:none;color:#888;cursor:pointer;font-size:calc(14px * var(--wm-panel-effective-scale, 1));line-height:1;padding:2px 4px;" aria-label="${t('common.close')}">\u00D7</button>`;

    const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const country = (name: string | undefined): string => esc(countryLabel(name));
    const fixed = (value: number, digits: number): string =>
      value.toLocaleString(getLocale(), { minimumFractionDigits: digits, maximumFractionDigits: digits, useGrouping: false });

    let html = '';
    if (d._kind === 'conflict') {
      html = `<span style="color:#ff5050;font-weight:bold;">⚔ ${esc(d.location)}</span>` +
             (d.eventType ? `<br><span style="opacity:.7;">${esc(d.eventType)}</span>` : '') +
             (d.fatalities ? `<br><span style="opacity:.5;">${t('components.deckgl.tooltip.casualties')}: ${d.fatalities.toLocaleString(getLocale())}</span>` : '');
    } else if (d._kind === 'hotspot') {
      const sc = ['', '#88ff44', '#ffdd00', '#ffaa00', '#ff6600', '#ff2020'][d.escalationScore] ?? '#ffaa00';
      html = `<span style="color:${sc};font-weight:bold;">🎯 ${esc(d.name)}</span>` +
             `<br><span style="opacity:.7;">${t('components.deckgl.tooltip.escalation', { score: d.escalationScore })}</span>`;
    } else if (d._kind === 'flight') {
      const compass = headingToCompass(d.heading);
      html = `<span style="font-weight:bold;">✈ ${esc(d.callsign)}</span>` +
             `<br><span style="opacity:.7;">${esc(lookupLabel('popups.militaryFlight.types', d.type) ?? d.type)}</span>` +
             `<br><span style="opacity:.5;">${t('popups.aircraft.heading')}: ${compass} (${Math.round(d.heading ?? 0)}°)</span>`;
    } else if (d._kind === 'vessel') {
      const deployStatus = d.usniDeploymentStatus && d.usniDeploymentStatus !== 'unknown'
        ? ` <span style="opacity:.6;font-size:calc(10px * var(--wm-panel-effective-scale, 1));">[${esc(statusLabel(d.usniDeploymentStatus.replace('-', ' ')))}]</span>`
        : '';
      const darkWarning = d.isDark
        ? `<br><span style="color:#ff4444;font-size:calc(10px * var(--wm-panel-effective-scale, 1));font-weight:bold;">⚠ ${t('popups.militaryVessel.aisDark')}</span>`
        : '';
      const operatorLine = d.operatorCountry || d.operator
        ? `<br><span style="opacity:.6;font-size:calc(10px * var(--wm-panel-effective-scale, 1));">${d.operatorCountry ? country(d.operatorCountry) : esc(d.operator || '')}</span>`
        : '';
      const hullLine = d.hullNumber
        ? ` <span style="opacity:.5;font-size:calc(10px * var(--wm-panel-effective-scale, 1));">(${esc(d.hullNumber)})</span>`
        : '';
      const articleDate = d.usniArticleDate
        ? ` · ${new Date(d.usniArticleDate).toLocaleDateString(getLocale())}`
        : '';
      const inPort = d.usniDeploymentStatus === 'in-port';
      const portLine = inPort && d.usniHomePort
        ? `<br><span style="color:#44aaff;font-size:calc(10px * var(--wm-panel-effective-scale, 1));">🏠 ${esc(d.usniHomePort)}</span>`
        : '';
      html = `<span style="font-weight:bold;">⛴ ${esc(d.name)}${hullLine}${deployStatus}</span>`
        + darkWarning
        + `<br><span style="opacity:.7;">${esc(d.typeLabel)}</span>`
        + operatorLine
        + portLine
        + (!inPort && d.usniStrikeGroup ? `<br><span style="opacity:.85;">⚓ ${esc(d.usniStrikeGroup)}</span>` : '')
        + (d.usniRegion ? `<br><span style="opacity:.6;font-size:calc(10px * var(--wm-panel-effective-scale, 1));">${esc(d.usniRegion)}</span>` : '')
        + (d.usniActivityDescription ? `<br><span style="opacity:.6;font-size:calc(10px * var(--wm-panel-effective-scale, 1));white-space:normal;display:block;max-width:200px;">${esc(d.usniActivityDescription.slice(0, 120))}</span>` : '')
        + (d.usniSource
          ? `<br><span style="color:#ffaa44;font-size:calc(9px * var(--wm-panel-effective-scale, 1));">⚠ ${t('popups.militaryVessel.estPosition')} — ${inPort ? t('components.deckgl.tooltip.usniInPort') : t('components.deckgl.tooltip.usniApprox')}${articleDate}</span>`
          : `<br><span style="color:#44ff88;font-size:calc(9px * var(--wm-panel-effective-scale, 1));">● ${t('popups.militaryVessel.aisLive')}</span>`);
    } else if (d._kind === 'cluster') {
      const cc = GlobeMap.CLUSTER_ACTIVITY_COLORS[d.activityType ?? 'unknown'] ?? '#6688aa';
      const actLabel = d.activityType && d.activityType !== 'unknown'
        ? lookupLabel('popups.militaryCluster.vesselActivity', d.activityType) ?? d.activityType.charAt(0).toUpperCase() + d.activityType.slice(1) : '';
      html = `<span style="color:${cc};font-weight:bold;">⚓ ${esc(d.name)}</span>`
        + `<br><span style="opacity:.7;">${d.vesselCount} ${t('components.deckgl.tooltip.vessels')}</span>`
        + (actLabel ? `<br><span style="opacity:.6;font-size:calc(10px * var(--wm-panel-effective-scale, 1));">${t('components.deckgl.tooltip.activity')}: ${esc(actLabel)}</span>` : '')
        + (d.region ? `<br><span style="opacity:.6;font-size:calc(10px * var(--wm-panel-effective-scale, 1));">${esc(d.region)}</span>` : '');
    } else if (d._kind === 'radiation') {
      const rc = d.severity === 'spike' ? '#ff3030' : '#ffaa00';
      html = `<span style="color:${rc};font-weight:bold;">☢ ${esc(severityLabel(d.severity))}</span>` +
             `<br><span style="opacity:.7;">${esc(d.location)}, ${country(d.country)}</span>` +
             `<br><span style="opacity:.5;">${fixed(d.value, 1)} ${esc(d.unit)} · ${esc(t('components.deckgl.tooltip.vsBaseline', { delta: `${d.delta >= 0 ? '+' : ''}${fixed(d.delta, 1)}` }))}</span>` +
             `<br><span style="opacity:.55;font-size:calc(10px * var(--wm-panel-effective-scale, 1));">${esc(severityLabel(d.confidence))}${d.corroborated ? ` · ${esc(t('popups.mapPopup.radiation.confirmed'))}` : ''}${d.conflictingSources ? ` · ${esc(t('popups.mapPopup.radiation.conflictingSources'))}` : ''}</span>`;
    } else if (d._kind === 'natural') {
      html = `<span style="font-weight:bold;">${esc(d.title.slice(0, 60))}</span>` +
             `<br><span style="opacity:.7;">${esc(d.category)}</span>`;
    } else if (d._kind === 'iran') {
      const sc = getIranEventHexColor(d);
      html = `<span style="color:${sc};font-weight:bold;">🎯 ${esc(d.title.slice(0, 60))}</span>` +
             `<br><span style="opacity:.7;">${esc(d.category)}${d.location ? ' · ' + esc(d.location) : ''}</span>`;
    } else if (d._kind === 'outage') {
      const sc = d.severity === 'total' ? '#ff2020' : d.severity === 'major' ? '#ff8800' : '#ffcc00';
      html = `<span style="color:${sc};font-weight:bold;">📡 ${esc(lookupLabel('popups.outage.levels', d.severity) ?? d.severity.toUpperCase())}</span>` +
             `<br><span style="opacity:.7;">${country(d.country)}</span>` +
             `<br><span style="opacity:.7;white-space:normal;display:block;">${esc(d.title.slice(0, 70))}</span>`;
    } else if (d._kind === 'trafficAnomaly') {
      html = `<span style="color:#ffa000;font-weight:bold;">⚡ ${esc(d.type || t('components.deckgl.tooltip.trafficAnomaly'))}</span>` +
             `<br><span style="opacity:.7;">${esc(d.locationName)}</span>`;
    } else if (d._kind === 'ddosHit') {
      const color = ddosMarkerHex(d);
      const lines = ddosLayerShares(d).map(share =>
        `${share.label}: ${t('components.deckgl.tooltip.attackTrafficShare', { share: `${fixed(share.percentage, 1)}%` })}`);
      if (lines.length === 0) {
        lines.push(t('components.deckgl.tooltip.attackTrafficShare', { share: `${fixed(d.percentage, 1)}%` }));
      }
      html = `<span style="color:${color};font-weight:bold;">⚔ ${esc(t('components.deckgl.tooltip.ddosTarget', { country: countryLabel(d.countryName) }))}</span>` +
             lines.map(line => `<br><span style="opacity:.7;">${esc(line)}</span>`).join('');
    } else if (d._kind === 'cyber') {
      const sc = d.severity === 'critical' ? '#ff0044' : d.severity === 'high' ? '#ff4400' : '#ffaa00';
      html = `<span style="color:${sc};font-weight:bold;">🛡 ${esc(severityLabel(d.severity))}</span>` +
             `<br><span style="opacity:.7;">${esc(statusLabel(d.type, { upper: false }))}</span>` +
             `<br><span style="opacity:.5;font-size:calc(10px * var(--wm-panel-effective-scale, 1));">${esc(d.indicator.slice(0, 40))}</span>`;
    } else if (d._kind === 'fire') {
      html = `<span style="color:#ff6600;font-weight:bold;">🔥 ${t('components.deckgl.tooltip.wildfire')}</span>` +
             `<br><span style="opacity:.7;">${esc(d.region)}</span>` +
             `<br><span style="opacity:.5;">${t('components.deckgl.tooltip.brightness')}: ${fixed(d.brightness, 0)} K</span>`;
    } else if (d._kind === 'protest') {
      const typeColors: Record<string, string> = { riot: '#ff3030', strike: '#44aaff', protest: '#ffaa00' };
      const c = typeColors[d.eventType] ?? '#ffaa00';
      html = `<span style="color:${c};font-weight:bold;">📢 ${esc(statusLabel(d.eventType))}</span>` +
             `<br><span style="opacity:.7;">${country(d.country)}</span>` +
             `<br><span style="opacity:.7;white-space:normal;display:block;">${esc(d.title.slice(0, 70))}</span>` +
             renderPopupSourceLinks(d.sourceUrls, { limit: 1 });
    } else if (d._kind === 'ucdp') {
      html = `<span style="color:#ff6400;font-weight:bold;">⚔ ${country(d.country)}</span>` +
             `<br><span style="opacity:.7;">${esc(t('components.deckgl.tooltip.versus', { a: d.sideA, b: d.sideB }))}</span>` +
             (d.deaths ? `<br><span style="opacity:.5;">${t('popups.displacement.kinds.death')}: ${d.deaths.toLocaleString(getLocale())}</span>` : '');
    } else if (d._kind === 'displacement') {
      html = `<span style="color:#88bbff;font-weight:bold;">👥 ${t('components.deckgl.tooltip.displacement')}</span>` +
             `<br><span style="opacity:.7;">${country(d.origin)} → ${country(d.asylum)}</span>` +
             `<br><span style="opacity:.5;">${t('components.deckgl.tooltip.refugees')}: ${d.refugees.toLocaleString(getLocale())}</span>`;
    } else if (d._kind === 'crossBorder') {
      html = renderCrossBorderDetails(d.point);
    } else if (d._kind === 'climate') {
      const tc = d.type === 'warm' ? '#ff4400' : d.type === 'cold' ? '#44aaff' : '#88ff88';
      html = `<span style="color:${tc};font-weight:bold;">🌡 ${esc((lookupLabel('components.deckgl.tooltip.climateTypes', d.type) ?? d.type).toLocaleUpperCase(getCurrentLanguageTag()))}</span>` +
             `<br><span style="opacity:.7;">${esc(d.zone)}</span>` +
             `<br><span style="opacity:.5;">ΔT: ${d.tempDelta > 0 ? '+' : ''}${fixed(d.tempDelta, 1)}°C · ${esc(severityLabel(d.severity, { upper: false }))}</span>`;
    } else if (d._kind === 'gpsjam') {
      const gc = d.level === 'high' ? '#ff2020' : '#ff8800';
      html = `<span style="color:${gc};font-weight:bold;">📡 ${t('components.deckgl.tooltip.gpsJamming')}</span>` +
             `<br><span style="opacity:.7;">${t('components.deckgl.tooltip.level')}: ${esc(severityLabel(d.level, { upper: false }))}</span>` +
             `<br><span style="opacity:.5;">${t('popups.gpsJamming.navPerformance')}: ${fixed(d.pct, 1)}%</span>`;
    } else if (d._kind === 'tech') {
      html = `<span style="color:#44aaff;font-weight:bold;">💻 ${esc(d.title.slice(0, 50))}</span>` +
             `<br><span style="opacity:.7;">${country(d.country)}</span>` +
             (d.daysUntil >= 0 ? `<br><span style="opacity:.5;">${esc(t('popups.techEvent.days.inDays', { count: d.daysUntil }))}</span>` : '');
    } else if (d._kind === 'conflictZone') {
      const ic = d.intensity === 'high' ? '#ff3030' : d.intensity === 'medium' ? '#ff8800' : '#ffcc00';
      html = `<span style="color:${ic};font-weight:bold;">⚔ ${esc(d.name)}</span>` +
             (d.parties.length ? `<br><span style="opacity:.7;">${d.parties.map(esc).join(', ')}</span>` : '') +
             (d.casualties ? `<br><span style="opacity:.5;">${t('components.deckgl.tooltip.casualties')}: ${esc(d.casualties.value)}</span><br>${conflictFigureSourceLink(d.casualties)}` : '') +
             `<details class="conflict-history-details" style="margin-top:6px;"><summary style="cursor:pointer;font-size:calc(9px * var(--wm-panel-effective-scale, 1));opacity:.6;list-style:none;user-select:none;padding:2px 0;">📜 ${t('popups.mapPopup.historicalProfile')}</summary>` +
             `<div class="conflict-history-content" style="margin-top:4px;"><span style="opacity:.5;font-size:calc(10px * var(--wm-panel-effective-scale, 1));">${t('common.loading')}</span></div></details>`;
    } else if (d._kind === 'milbase') {
      html = `<span style="color:#4488ff;font-weight:bold;">🏛 ${esc(d.name)}</span>` +
             `<br><span style="opacity:.7;">${esc(baseTypeLabel(d.type))}${d.country ? ' · ' + country(d.country) : ''}</span>`;
    } else if (d._kind === 'nuclearSite') {
      const nc = d.status === 'active' ? '#ffd700' : d.status === 'construction' ? '#ff8800' : '#888888';
      html = `<span style="color:${nc};font-weight:bold;">☢ ${esc(d.name)}</span>` +
             `<br><span style="opacity:.7;">${esc(lookupLabel('popups.nuclear.types', d.type) ?? d.type)} · ${esc(statusLabel(d.status, { upper: false }))}</span>`;
      if (d.operationalSince || d.treaties?.length || d.iaeaStatus || d.keyEvents?.length) {
        html += `<details style="margin-top:6px;"><summary style="cursor:pointer;font-size:calc(9px * var(--wm-panel-effective-scale, 1));opacity:.6;list-style:none;user-select:none;padding:2px 0;">📜 ${t('popups.mapPopup.historicalProfile')}</summary>` +
          `<div style="margin-top:4px;">` +
          (d.operationalSince ? `<div style="display:flex;justify-content:space-between;gap:8px;font-size:calc(10px * var(--wm-panel-effective-scale, 1));margin:2px 0;"><span style="opacity:.5;">${t('popups.mapPopup.history.operationalSince')}</span><span>${esc(d.operationalSince)}</span></div>` : '') +
          (d.treaties?.length ? `<div style="display:flex;justify-content:space-between;gap:8px;font-size:calc(10px * var(--wm-panel-effective-scale, 1));margin:2px 0;"><span style="opacity:.5;">${t('popups.mapPopup.history.treaties')}</span><span>${d.treaties.map(esc).join(', ')}</span></div>` : '') +
          (d.iaeaStatus ? `<div style="display:flex;justify-content:space-between;gap:8px;font-size:calc(10px * var(--wm-panel-effective-scale, 1));margin:2px 0;"><span style="opacity:.5;">${t('popups.mapPopup.history.iaeaStatus')}</span><span>${esc(d.iaeaStatus)}</span></div>` : '') +
          (d.keyEvents?.length ? `<div style="font-size:calc(10px * var(--wm-panel-effective-scale, 1));margin:4px 0 2px;"><span style="opacity:.5;display:block;margin-bottom:2px;">${t('popups.mapPopup.history.keyEvents')}</span>${d.keyEvents.map(e => `<div style="opacity:.7;">· ${esc(e)}</div>`).join('')}</div>` : '') +
          `</div></details>`;
      }
    } else if (d._kind === 'irradiator') {
      html = `<span style="color:#ff8800;font-weight:bold;">⚠ ${t('popups.irradiator.subtitle')}</span>` +
             `<br><span style="opacity:.7;">${esc(d.city)}, ${country(d.country)}</span>`;
    } else if (d._kind === 'spaceport') {
      const lc = d.launches === 'High' ? '#88ddff' : d.launches === 'Medium' ? '#44aaff' : '#aaaaaa';
      html = `<span style="color:${lc};font-weight:bold;">🚀 ${esc(d.name)}</span>` +
             `<br><span style="opacity:.7;">${esc(d.operator)} · ${country(d.country)}</span>` +
             `<br><span style="opacity:.5;">${t('components.deckgl.tooltip.launchFrequency')}: ${esc(severityLabel(d.launches, { upper: false }))}</span>`;
    } else if (d._kind === 'earthquake') {
      const mc = d.magnitude >= 6 ? '#ff3030' : d.magnitude >= 4 ? '#ff8800' : '#ffcc00';
      html = `<span style="color:${mc};font-weight:bold;">🌍 M${d.magnitude.toFixed(1)}</span>` +
             `<br><span style="opacity:.7;white-space:normal;display:block;">${esc(d.place.slice(0, 70))}</span>`;
    } else if (d._kind === 'economic') {
      const ec = d.type === 'exchange' ? '#ffd700' : d.type === 'central-bank' ? '#4488ff' : '#44cc88';
      html = `<span style="color:${ec};font-weight:bold;">💰 ${esc(d.name)}</span>` +
             `<br><span style="opacity:.7;">${esc(lookupLabel('popups.economic.types', d.type) ?? d.type)} · ${country(d.country)}</span>` +
             (d.description ? `<br><span style="opacity:.5;white-space:normal;display:block;">${esc(d.description.slice(0, 70))}</span>` : '');
    } else if (d._kind === 'datacenter') {
      html = `<span style="color:#a78bfa;font-weight:bold;">● ${esc(d.name)}</span>` +
             `<br><span style="opacity:.7;">${esc(d.owner)} · ${country(d.country)}</span>` +
             `<br><span style="opacity:.5;">${esc(d.chipType)}</span>`;
    } else if (d._kind === 'waterway') {
      html = `<span style="color:#44aadd;font-weight:bold;">⚓ ${esc(d.name)}</span>` +
             (d.description ? `<br><span style="opacity:.7;white-space:normal;display:block;">${esc(d.description.slice(0, 80))}</span>` : '');
    } else if (d._kind === 'mineral') {
      const mc2 = d.status === 'producing' ? '#cc88ff' : '#8866bb';
      html = `<span style="color:${mc2};font-weight:bold;">💎 ${esc(d.mineral)}</span>` +
             `<br><span style="opacity:.7;">${esc(d.name)} · ${country(d.country)}</span>` +
             `<br><span style="opacity:.5;">${esc(statusLabel(d.status, { upper: false }))}</span>`;
    } else if (d._kind === 'flightDelay') {
      // #3707: 'unknown' = no telemetry. Render desaturated grey (mirrors the
      // marker branch at line 1157) so the tooltip doesn't show yellow for
      // uncovered airports.
      const sc = d.severity === 'severe' ? '#ff3030'
               : d.severity === 'major' ? '#ff6600'
               : d.severity === 'moderate' ? '#ffaa00'
               : d.severity === 'unknown' ? '#7d7d8a'
               : '#ffee44';
      html = `<span style="color:${sc};font-weight:bold;">✈ ${esc(d.iata)} — ${esc(severityLabel(d.severity))}</span>` +
             `<br><span style="opacity:.7;">${esc(d.name)}, ${country(d.country)}</span>` +
             `<br><span style="opacity:.7;">${esc(d.delayType === 'general' ? t('popups.flight.delaysReported') : lookupLabel('popups.flight', d.delayType) ?? d.delayType.replace(/_/g, ' '))}` +
             (d.avgDelayMinutes > 0 ? ` · ${esc(t('components.deckgl.tooltip.avgDelay', { minutes: d.avgDelayMinutes }))}` : '') + `</span>` +
             (d.reason ? `<br><span style="opacity:.5;white-space:normal;display:block;">${esc(d.reason.slice(0, 70))}</span>` : '');
    } else if (d._kind === 'notamRing') {
      html = `<span style="color:#ff2828;font-weight:bold;">⚠ ${t('components.deckgl.tooltip.notamClosure')}</span>` +
             `<br><span style="opacity:.7;">${esc(d.name)}</span>` +
             (d.reason ? `<br><span style="opacity:.5;white-space:normal;display:block;">${esc(d.reason.slice(0, 100))}</span>` : '');
    } else if (d._kind === 'cableAdvisory') {
      const sc = d.severity === 'fault' ? '#ff2020' : '#ff8800';
      html = `<span style="color:${sc};font-weight:bold;">🔌 ${esc(t(d.severity === 'fault' ? 'popups.cable.fault' : 'popups.cable.degraded').toLocaleUpperCase(getCurrentLanguageTag()))} — ${esc(d.title.slice(0, 50))}</span>` +
             (d.impact ? `<br><span style="opacity:.7;white-space:normal;display:block;">${esc(d.impact.slice(0, 70))}</span>` : '') +
             (d.repairEta ? `<br><span style="opacity:.5;">${t('popups.repairEta')}: ${esc(d.repairEta)}</span>` : '');
    } else if (d._kind === 'repairShip') {
      const sc = d.status === 'on-station' ? '#44ff88' : '#44aaff';
      html = `<span style="color:${sc};font-weight:bold;">🚢 ${esc(d.name)}</span>` +
             `<br><span style="opacity:.7;">${esc(repairShipStatusLabel(d.status))}${d.operator ? ' · ' + esc(d.operator) : ''}</span>` +
             (d.eta ? `<br><span style="opacity:.5;">${t('popups.cableAdvisory.eta')}: ${esc(d.eta)}</span>` : '');
    } else if (d._kind === 'aisDisruption') {
      const sc = d.severity === 'high' ? '#ff2020' : d.severity === 'elevated' ? '#ff8800' : '#44aaff';
      const typeLabel = d.type === 'gap_spike' ? t('popups.aisGapSpike') : t('popups.chokepointCongestion');
      html = `<span style="color:${sc};font-weight:bold;">⛴ ${esc(typeLabel)}</span>` +
             `<br><span style="opacity:.7;">${esc(d.name)}</span>` +
             `<br><span style="opacity:.5;">${esc(severityLabel(d.severity, { upper: false }))} · ${esc(d.description.slice(0, 60))}</span>`;
    } else if (d._kind === 'reservoirLevel') {
      const headline = reservoirHeadline(d.reservoir, { t, locale: getLocale(), nowMs: Date.now() });
      html = `<strong>${esc(d.reservoir.name)}</strong><br>${esc(reservoirStatusLabel(d.reservoir, t))} · ${esc(headline)}`;
    } else if (d._kind === 'cyberIncident') {
      const lang = getCurrentLanguageTag();
      const place = d.incident.victim === null ? '' : ` · ${esc(cyberIncidentCountryName(d.incident.country, lang))}`;
      html = `<strong>${esc(cyberIncidentTitle(d.incident, lang, t))}</strong>` +
             `<br><span style="opacity:.7;">${esc(cyberIncidentKindLabel(d.incident.kind, t))}${place} · ${esc(countPhrase('components.deckgl.tooltip.sourcesReporting', d.incident.sources.length))}</span>`;
    } else if (d._kind === 'ukmtoIncident') {
      html = `<strong>${esc(ukmtoIncidentLabel(d.incident))}</strong><br>${esc(d.incident.description)}`;
    } else if (d._kind === 'newsLocation') {
      const tc = d.threatLevel === 'critical' ? '#ff2020' : d.threatLevel === 'high' ? '#ff6600' : (d.threatLevel === 'elevated' || d.threatLevel === 'medium') ? '#ffaa00' : '#44aaff';
      const coverage = corroborationLabelHtml(d.corroboration);
      html = `<span style="color:${tc};font-weight:bold;">📰 ${esc(d.title.slice(0, 60))}</span>` +
             `<br><span style="opacity:.5;">${esc(d.threatLevel)}</span>` +
             (coverage ? `<br>${coverage}` : '');
    } else if (d._kind === 'satellite') {
      el.classList.add('osat-card');
      html = `<div style="min-width:220px;"><div data-osat-card-body>${this.satelliteCardBodyHtml(d)}</div><div data-osat-sites></div></div>`;
    } else if (d._kind === 'imageryScene') {
      html = `<span style="color:#00b4ff;font-weight:bold;">&#128752; ${esc(d.satellite)}</span>` +
             `<br><span style="opacity:.7;">${esc(formatSceneTime(d.datetime))}</span>`;
      if (d.resolutionM != null || d.mode) {
        const rp: string[] = [];
        if (d.resolutionM != null) rp.push(`${d.resolutionM}m`);
        if (d.mode) rp.push(esc(d.mode));
        html += `<br><span style="opacity:.5;">${t('components.deckgl.tooltip.resolution')}: ${rp.join(' \u00B7 ')}</span>`;
      }
      if (isAllowedPreviewUrl(d.previewUrl)) {
        const safeHref = escapeHtml(new URL(d.previewUrl!).href);
        html += `<br><img src="${safeHref}" referrerpolicy="no-referrer" loading="lazy" decoding="async" style="max-width:180px;max-height:120px;margin-top:4px;border-radius:4px;" class="imagery-preview" alt="">`;
      }
    } else if (d._kind === 'webcam') {
      html = '';
    } else if (d._kind === 'webcam-cluster') {
      html = '';
    }
    setTrustedHtml(el, trustedHtml(`<div style="padding-right:16px;position:relative;">${closeBtn}${html}</div>`, "legacy direct innerHTML migration"));
    const wideKinds = new Set(['satellite', 'flightDelay', 'conflictZone', 'cableAdvisory', 'nuclearSite']);
    if (wideKinds.has(d._kind)) el.style.maxWidth = '300px';
    el.querySelector('button')?.addEventListener('click', () => this.hideTooltip());

    if (d._kind === 'conflictZone') {
      const details = el.querySelector<HTMLDetailsElement>('.conflict-history-details');
      const content = el.querySelector('.conflict-history-content');
      if (details && content) {
        let loaded = false;
        details.addEventListener('toggle', async () => {
          if (!details.open || loaded) return;
          loaded = true;
          // Auto-dismiss stays governed by hover: mouseenter already clears the
          // hide timer while the cursor is over the tooltip, so don't permanently
          // cancel it here — doing so left the tooltip stuck open forever.
          try {
            const { fetchUcdpEvents, deriveConflictHistory } = await import('@/services/conflict');
            const resp = await fetchUcdpEvents();
            if (!el.isConnected || !content.isConnected) return;
            const { conflictSince, recordedFatalities } = deriveConflictHistory(d, resp.data);
            const rows = [
              conflictSince ? `<div style="display:flex;justify-content:space-between;gap:8px;font-size:calc(10px * var(--wm-panel-effective-scale, 1));margin:2px 0;"><span style="opacity:.5;">${t('popups.mapPopup.history.conflictSince')}</span><span>${esc(conflictSince)}</span></div>` : '',
              d.peaceAgreements?.length ? `<div style="font-size:calc(10px * var(--wm-panel-effective-scale, 1));margin:2px 0;"><span style="opacity:.5;display:block;margin-bottom:1px;">${t('popups.mapPopup.history.peaceAgreements')}</span>${d.peaceAgreements.map(a => `<div style="opacity:.7;">· ${esc(a)}</div>`).join('')}</div>` : '',
              recordedFatalities > 0
                ? `<div style="display:flex;justify-content:space-between;gap:8px;font-size:calc(10px * var(--wm-panel-effective-scale, 1));margin:2px 0;"><span style="opacity:.5;">${t('popups.mapPopup.history.recordedFatalities')}</span><span>~${recordedFatalities.toLocaleString(getLocale())}</span></div>`
                : '',
            ].filter(Boolean).join('');
            setTrustedHtml(content, trustedHtml(rows || `<span style="opacity:.5;font-size:calc(10px * var(--wm-panel-effective-scale, 1));">${t('components.deckgl.tooltip.noUcdpData')}</span>`, 'legacy direct innerHTML migration'));
          } catch {
            if (el.isConnected && content.isConnected) {
              setTrustedHtml(content, trustedHtml(`<span style="opacity:.5;font-size:calc(10px * var(--wm-panel-effective-scale, 1));">${t('components.deckgl.tooltip.historyLoadFailed')}</span>`, 'legacy direct innerHTML migration'));
            }
          }
        });
      }
    }

    if (d._kind === 'webcam') {
      const wrapper = el.firstElementChild!;
      const titleSpan = document.createElement('span');
      titleSpan.style.cssText = 'color:#00d4ff;font-weight:bold;';
      titleSpan.textContent = `\u{1F4F7} ${d.title.slice(0, 50)}`;
      wrapper.appendChild(titleSpan);

      const metaSpan = document.createElement('span');
      metaSpan.style.cssText = 'display:block;opacity:.7;font-size:calc(11px * var(--wm-panel-effective-scale, 1));';
      metaSpan.textContent = `${countryLabel(d.country)} \u00B7 ${d.category}`;
      wrapper.appendChild(metaSpan);

      const previewDiv = document.createElement('div');
      previewDiv.style.marginTop = '4px';
      const loadingSpan = document.createElement('span');
      loadingSpan.style.cssText = 'opacity:.5;font-size:calc(11px * var(--wm-panel-effective-scale, 1));';
      loadingSpan.textContent = t('components.deckgl.webcam.loadingPreview');
      previewDiv.appendChild(loadingSpan);
      wrapper.appendChild(previewDiv);

      const link = document.createElement('a');
      link.href = `https://www.windy.com/webcams/${encodeURIComponent(d.webcamId)}`;
      link.target = '_blank';
      link.rel = 'noopener';
      link.style.cssText = 'display:block;color:#00d4ff;font-size:calc(11px * var(--wm-panel-effective-scale, 1));text-decoration:none;';
      link.textContent = t('components.deckgl.webcam.openOnWindy');
      wrapper.appendChild(link);

      const attribution = document.createElement('div');
      attribution.style.cssText = 'opacity:.4;font-size:calc(9px * var(--wm-panel-effective-scale, 1));margin-top:4px;';
      attribution.textContent = t('components.deckgl.webcam.poweredByWindy');
      wrapper.appendChild(attribution);

      import('@/services/webcams').then(({ fetchWebcamImage }) => {
        fetchWebcamImage(d.webcamId).then(img => {
          if (!el.isConnected) return;
          previewDiv.replaceChildren();
          if (img.thumbnailUrl) {
            const imgEl = document.createElement('img');
            imgEl.src = img.thumbnailUrl;
            imgEl.style.cssText = 'width:200px;border-radius:4px;margin-bottom:4px;';
            imgEl.loading = 'lazy';
            previewDiv.appendChild(imgEl);
          } else {
            const span = document.createElement('span');
            span.style.cssText = 'opacity:.5;font-size:calc(11px * var(--wm-panel-effective-scale, 1));';
            span.textContent = t('components.deckgl.webcam.previewUnavailable');
            previewDiv.appendChild(span);
          }
          const pinBtn = mountWebcamPinButton(() => ({
            webcamId: d.webcamId,
            title: d.title || img.title || '',
            lat: d._lat,
            lng: d._lng,
            category: d.category || 'other',
            country: d.country || '',
            playerUrl: img.playerUrl || '',
          }));
          pinBtn.style.cssText = 'display:block;margin-top:4px;';
          wrapper.appendChild(pinBtn);
        });
      }).catch(() => { previewDiv.textContent = t('components.deckgl.webcam.previewUnavailable'); });
    } else if (d._kind === 'webcam-cluster') {
      const wrapper = el.firstElementChild!;
      const header = document.createElement('span');
      header.style.cssText = 'color:#00d4ff;font-weight:bold;';
      header.textContent = `\u{1F4F7} ${countPhrase('components.deckgl.tooltip.webcamsCount', d.count)}`;
      wrapper.appendChild(header);
      const loadingSpan = document.createElement('span');
      loadingSpan.style.cssText = 'display:block;opacity:.5;font-size:calc(10px * var(--wm-panel-effective-scale, 1));';
      loadingSpan.dataset.webcamListStatus = '';
      loadingSpan.textContent = t('components.deckgl.webcam.loadingList');
      wrapper.appendChild(loadingSpan);
    }
    el.addEventListener('mouseenter', () => {
      if (this.tooltipHideTimer) { clearTimeout(this.tooltipHideTimer); this.tooltipHideTimer = null; }
    });
    const pinnedCard = d._kind === 'satellite';
    el.addEventListener('mouseleave', () => {
      if (pinnedCard) return;
      this.tooltipHideTimer = setTimeout(() => this.hideTooltip(), 2000);
    });

    this.container.appendChild(el);

    // Position relative to container using measured dimensions
    const ar = anchor.getBoundingClientRect();
    const cr = this.container.getBoundingClientRect();
    const left = Math.max(4, Math.min(
      ar.left - cr.left + (anchor.offsetWidth ?? 14) + 6,
      cr.width - el.offsetWidth - 4
    ));
    const top = Math.max(4, Math.min(
      ar.top - cr.top - 8,
      cr.height - el.offsetHeight - 4
    ));
    el.style.left = left + 'px';
    el.style.top  = top  + 'px';

    this.tooltipEl = el;
    if (this.tooltipHideTimer) clearTimeout(this.tooltipHideTimer);
    const richKinds = new Set(['satellite', 'flightDelay', 'cableAdvisory', 'conflictZone', 'nuclearSite', 'spaceport', 'economic', 'datacenter', 'imageryScene', 'repairShip', 'aisDisruption']);
    const hideDelay = d._kind === 'webcam' ? 8000 : d._kind === 'webcam-cluster' ? 12000 : richKinds.has(d._kind) ? 6000 : 3500;
    if (!pinnedCard) this.tooltipHideTimer = setTimeout(() => this.hideTooltip(), hideDelay);
    if (pinnedCard && d._kind === 'satellite') {
      this.openSatelliteCard = { id: d.id, name: d.name, el };
      // Countdowns move and passed sites drop off while the card stays open.
      this.satelliteSitesClock = setInterval(() => this.advanceSatelliteSites(), 30_000);
      this.satelliteCardI18nListener = () => this.relabelSatelliteCard();
      window.addEventListener(I18N_RESOURCES_LOADED_EVENT, this.satelliteCardI18nListener);
      this.fillSatelliteSites(el, d.id, d.name);
    }

    if (d._kind === 'webcam-cluster') {
      const tooltipEl = el;
      const alt = this.globe?.pointOfView()?.altitude ?? 2.0;
      const approxZoom = alt >= 2.0 ? 2 : alt >= 1.0 ? 4 : alt >= 0.5 ? 6 : 8;
      import('@/services/webcams').then(({ fetchWebcams, getClusterCellSize }) => {
        const margin = Math.max(0.5, getClusterCellSize(approxZoom));
        fetchWebcams(10, {
          w: d._lng - margin, s: d._lat - margin,
          e: d._lng + margin, n: d._lat + margin,
        }).then(result => {
          if (!tooltipEl.isConnected) return;
          const webcams = result.webcams.slice(0, 20);

          const wrapper = document.createElement('div');
          wrapper.style.cssText = 'padding-right:16px;position:relative;';

          const closeBtn2 = document.createElement('button');
          closeBtn2.style.cssText = 'position:absolute;top:4px;right:4px;background:none;border:none;color:#888;cursor:pointer;font-size:calc(14px * var(--wm-panel-effective-scale, 1));line-height:1;padding:2px 4px;';
          closeBtn2.setAttribute('aria-label', t('common.close'));
          closeBtn2.textContent = '\u00D7';
          closeBtn2.addEventListener('click', () => this.hideTooltip());
          wrapper.appendChild(closeBtn2);

          const headerSpan = document.createElement('span');
          headerSpan.style.cssText = 'color:#00d4ff;font-weight:bold;';
          headerSpan.textContent = `\u{1F4F7} ${countPhrase('components.deckgl.tooltip.webcamsCount', webcams.length)}`;
          wrapper.appendChild(headerSpan);

          const listDiv = document.createElement('div');
          listDiv.style.cssText = 'max-height:180px;overflow-y:auto;margin-top:4px;';

          for (const webcam of webcams) {
            const item = document.createElement('div');
            item.style.cssText = 'padding:2px 0;cursor:pointer;color:#aaa;border-bottom:1px solid rgba(255,255,255,0.08);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;';

            const nameSpan = document.createElement('span');
            nameSpan.textContent = webcam.title || webcam.category || t('components.deckgl.tooltip.webcam');
            item.appendChild(nameSpan);

            if (webcam.country) {
              const countrySpan = document.createElement('span');
              countrySpan.style.cssText = 'float:right;opacity:0.4;font-size:calc(10px * var(--wm-panel-effective-scale, 1));margin-left:6px;';
              countrySpan.textContent = countryLabel(webcam.country);
              item.appendChild(countrySpan);
            }

            item.addEventListener('mouseenter', () => { item.style.color = '#00d4ff'; });
            item.addEventListener('mouseleave', () => { item.style.color = '#aaa'; });
            item.addEventListener('click', (e) => {
              e.stopPropagation();
              const cr = this.container.getBoundingClientRect();
              const me = e as MouseEvent;
              const phantom = document.createElement('div');
              phantom.style.cssText = `position:absolute;left:${me.clientX - cr.left}px;top:${me.clientY - cr.top}px;width:1px;height:1px;pointer-events:none;`;
              this.container.appendChild(phantom);
              this.showMarkerTooltip({
                _kind: 'webcam', _lat: webcam.lat, _lng: webcam.lng,
                webcamId: webcam.webcamId, title: webcam.title,
                category: webcam.category, country: webcam.country,
              } as GlobeMarker, phantom);
              phantom.remove();
            });
            listDiv.appendChild(item);
          }

          wrapper.appendChild(listDiv);
          tooltipEl.replaceChildren(wrapper);
        });
      }).catch(() => {
        const status = tooltipEl.querySelector('[data-webcam-list-status]');
        if (status) status.textContent = t('components.deckgl.webcam.listFailed');
      });
    }
  }

  /** The Orbital Watch satellite card's header and detail grid, in the current language. */
  private satelliteCardBodyHtml(d: SatelliteMarker): string {
    const k = 'orbitalWatch.satelliteSites.card';
    const altBand = d.alt < 2000 ? 'LEO' : d.alt < 35786 ? 'MEO' : 'GEO';
    const operatorName = SAT_OPERATOR_NAME[d.country] || getCountryNameByCode(d.country) || d.country;
    const overHit = getCountryAtCoordinates(d._lat, d._lng);
    const typeKey = `${k}.types.${d.type}`;
    const typeLabel = t(typeKey);
    const row = (label: string, value: string) => `<span class="osat-meta">${escapeHtml(label)}</span><span>${escapeHtml(value)}</span>`;
    return `<span class="osat-name" style="font-size:calc(12px * var(--wm-panel-effective-scale, 1));">${escapeHtml(d.name)}</span>` +
      `<div class="osat-meta" style="font-size:calc(10px * var(--wm-panel-effective-scale, 1));margin:2px 0 6px;">${escapeHtml(t(`${k}.norad`, { id: d.id }))}</div>` +
      `<div style="display:grid;grid-template-columns:auto 1fr;gap:2px 8px;font-size:calc(11px * var(--wm-panel-effective-scale, 1));">` +
      row(t(`${k}.type`), typeLabel === typeKey ? (SAT_TYPE_LABEL[d.type] || d.type) : typeLabel) +
      row(t(`${k}.operator`), operatorName) +
      row(t(`${k}.over`), overHit ? countryLabel(overHit.name, overHit.code) : t(`${k}.ocean`)) +
      row(t(`${k}.altBand`), `${altBand} \u00B7 ${Math.round(d.alt)} km`) +
      row(t(`${k}.inclination`), `${d.inclination.toFixed(1)}\u00B0`) +
      row(t(`${k}.velocity`), `${d.velocity.toFixed(1)} km/s`) +
      `</div>`;
  }

  /**
   * Redraws the open Orbital Watch satellite card from the layer's current marker,
   * so its position, labels and language follow data refreshes. Closes the card
   * when the satellite has left the layer.
   */
  private refreshSatelliteCard(): void {
    const open = this.openSatelliteCard;
    if (!open || this.tooltipEl !== open.el) return;
    const marker = this.satelliteMarkers.find((m) => m.id === open.id);
    if (!marker) {
      this.hideTooltip();
      return;
    }
    const body = open.el.querySelector<HTMLElement>('[data-osat-card-body]');
    if (body) setTrustedHtml(body, trustedHtml(this.satelliteCardBodyHtml(marker), 'satellite card fields escaped with escapeHtml'));
    // The layer swapped in a new element set for this satellite: drop the old scan and rescan.
    const host = open.el.querySelector<HTMLElement>('[data-osat-sites]');
    if (host && this.satelliteSitesView?.satelliteSitesOutdated(host, open.id)) this.fillSatelliteSites(open.el, open.id, open.name);
  }

  private advanceSatelliteSites(): void {
    const open = this.openSatelliteCard;
    const host = open?.el.querySelector<HTMLElement>('[data-osat-sites]');
    if (!open || !host || this.tooltipEl !== open.el || !this.satelliteSitesView || this.satelliteSitesScanning) return;
    if (this.satelliteSitesView.advanceSatelliteSites(host, Date.now()) === 'rescan') this.fillSatelliteSites(open.el, open.id, open.name);
  }

  /** The full locale arrived after the card opened: redraw the header and the sites section in it. */
  private relabelSatelliteCard(): void {
    this.refreshSatelliteCard();
    const host = this.openSatelliteCard?.el.querySelector<HTMLElement>('[data-osat-sites]');
    if (!host) return;
    if (host.dataset.osatNote === 'viewFailed') host.firstElementChild!.textContent = t('orbitalWatch.satelliteSites.viewFailed');
    else this.satelliteSitesView?.relabelSatelliteSites(host);
  }

  private fillSatelliteSites(card: HTMLElement, noradId: string, name: string): void {
    const host = card.querySelector<HTMLElement>('[data-osat-sites]');
    if (!host) return;
    this.satelliteSitesAbort?.abort();
    const abort = new AbortController();
    this.satelliteSitesAbort = abort;
    this.satelliteSitesScanning = true;
    void import('./orbital-satellite-sites-view')
      .then((view) => {
        this.satelliteSitesView = view;
        return view.renderSatelliteSites(host, noradId, name, abort.signal);
      })
      .then(() => {
        if (abort.signal.aborted || !card.isConnected) return;
        const cr = this.container.getBoundingClientRect();
        card.style.top = Math.max(4, Math.min(card.offsetTop, cr.height - card.offsetHeight - 4)) + 'px';
      })
      .catch((err) => {
        console.warn('[orbital] satellite sites view failed', err);
        if (abort.signal.aborted || !card.isConnected) return;
        const note = document.createElement('div');
        note.className = 'osat-sites-note';
        note.textContent = t('orbitalWatch.satelliteSites.viewFailed');
        host.dataset.osatNote = 'viewFailed';
        host.replaceChildren(note);
      })
      .finally(() => {
        if (this.satelliteSitesAbort === abort) this.satelliteSitesScanning = false;
      });
  }

  private hideTooltip(): void {
    this.satelliteSitesAbort?.abort();
    this.satelliteSitesAbort = null;
    this.openSatelliteCard = null;
    this.satelliteSitesScanning = false;
    if (this.satelliteSitesClock) {
      clearInterval(this.satelliteSitesClock);
      this.satelliteSitesClock = null;
    }
    if (this.satelliteCardI18nListener) {
      window.removeEventListener(I18N_RESOURCES_LOADED_EVENT, this.satelliteCardI18nListener);
      this.satelliteCardI18nListener = null;
    }
    if (this.tooltipHideTimer) { clearTimeout(this.tooltipHideTimer); this.tooltipHideTimer = null; }
    this.tooltipEl?.remove();
    this.tooltipEl = null;
    this.popup?.hide();
  }

  // ─── Overlay UI: zoom controls & layer panel ─────────────────────────────

  /** Adds a control below the zoom buttons, kept across a late controls build. */
  public mountMapControl(el: HTMLElement): void {
    this.mountedMapControl = el;
    this.zoomControlsEl?.append(el);
  }

  private createControls(): void {
    const el = document.createElement('div');
    el.className = 'map-controls deckgl-controls';
    setTrustedHtml(el, trustedHtml(`
      <span class="globe-beta-badge">BETA</span>
      <div class="zoom-controls">
        <button class="map-btn zoom-in"    title="${t('components.deckgl.zoomIn')}" aria-label="${t('components.deckgl.zoomIn')}">+</button>
        <button class="map-btn zoom-out"   title="${t('components.deckgl.zoomOut')}" aria-label="${t('components.deckgl.zoomOut')}">-</button>
        <button class="map-btn zoom-reset" title="${t('components.deckgl.resetView')}" aria-label="${t('components.deckgl.resetView')}">&#8962;</button>
      </div>`, "legacy direct innerHTML migration"));
    this.container.appendChild(el);
    el.addEventListener('click', (e) => {
      const target = e.target as HTMLElement;
      if      (target.classList.contains('zoom-in'))    this.zoomInGlobe();
      else if (target.classList.contains('zoom-out'))   this.zoomOutGlobe();
      else if (target.classList.contains('zoom-reset')) this.setView(this.currentView);
    });
    this.zoomControlsEl = el.querySelector('.zoom-controls');
    if (this.mountedMapControl) this.zoomControlsEl?.append(this.mountedMapControl);
  }

  private createTimeSlider(): void {
    const ranges: TimeRange[] = ['1h', '6h', '24h', '48h', '7d', 'all'];
    const slider = document.createElement('div');
    slider.className = 'time-slider deckgl-time-slider globe-time-slider';
    setTrustedHtml(slider, trustedHtml(`
      <div class="time-options">
        ${ranges.map(range => `<button class="time-btn ${this.timeRange === range ? 'active' : ''}" data-range="${range}" aria-pressed="${this.timeRange === range}">${range === 'all' ? t('components.deckgl.timeAll') : range}</button>`).join('')}
      </div>`, 'static time range buttons'));
    this.container.appendChild(slider);
    slider.querySelectorAll<HTMLElement>('.time-btn').forEach(btn => {
      btn.addEventListener('click', () => this.setTimeRange(btn.dataset.range as TimeRange));
    });
  }

  private updateTimeSliderButtons(): void {
    this.container.querySelectorAll<HTMLElement>('.globe-time-slider .time-btn').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.range === this.timeRange);
      btn.setAttribute('aria-pressed', String(btn.dataset.range === this.timeRange));
    });
  }

  private zoomInGlobe(): void {
    if (!this.globe) return;
    const pov = this.globe.pointOfView();
    if (!pov) return;
    const alt = Math.max(0.05, (pov.altitude ?? 1.8) * 0.6);
    this.moveViewport({ lat: pov.lat, lng: pov.lng, altitude: alt }, 500);
  }

  private zoomOutGlobe(): void {
    if (!this.globe) return;
    const pov = this.globe.pointOfView();
    if (!pov) return;
    const alt = Math.min(4.0, (pov.altitude ?? 1.8) * 1.6);
    this.moveViewport({ lat: pov.lat, lng: pov.lng, altitude: alt }, 500);
  }

  private createLayerToggles(): void {
    const layerDefs = getLayersForVariant((SITE_VARIANT || 'full') as MapVariant, 'globe');
    const authState = getAuthState();
    const layers = layerDefs.map(def => ({
      key: def.key,
      label: resolveLayerLabel(def, t),
      icon: def.icon,
      premium: def.premium,
      presentation: getPremiumLayerPresentation(def.premium, authState),
    }));

    const el = document.createElement('div');
    el.className = 'layer-toggles deckgl-layer-toggles';
    el.style.bottom = 'auto';
    el.style.top = '10px';
    setTrustedHtml(el, trustedHtml(`
      <div class="toggle-header">
        <span>${t('components.deckgl.layersTitle')}</span>
        <button class="toggle-collapse">&#9660;</button>
      </div>
      <input type="text" class="layer-search" placeholder="${t('components.deckgl.layerSearch')}" autocomplete="off" spellcheck="false" />
      <div class="toggle-list" style="max-height:32vh;overflow-y:auto;scrollbar-width:thin;">
        ${layers.map(({ key, label, icon, presentation }) => {
            const explainLabel = escapeHtml(t('components.deckgl.explainLayer', { layer: label }));
            const hasExplanation = hasCuratedLayerExplanation(key);
            return `
          <div class="layer-toggle-row" data-layer="${key}">
            <label class="layer-toggle" data-layer="${key}">
              <input type="checkbox" ${this.layers[key] ? 'checked' : ''}>
              <span class="toggle-icon">${icon}</span>
              <span class="toggle-label">${label}${presentation.enhanced ? ' <span class="layer-pro-badge">PRO</span>' : ''}</span>
            </label>
            <button type="button" class="layer-explain-btn${hasExplanation ? ' has-layer-explanation' : ''}" data-layer="${key}" aria-label="${explainLabel}" title="${explainLabel}">i</button>
          </div>`;
        }).join('')}
      </div>`, "legacy direct innerHTML migration"));
    this.container.appendChild(el);
    this.layerTogglesEl = el;

    for (const layer of layers) {
      if (!layer.premium) continue;
      const toggle = el.querySelector(`.layer-toggle[data-layer="${layer.key}"]`) as HTMLElement | null;
      if (toggle) applyPremiumLayerPresentation(toggle, layer.presentation);
    }

    el.querySelectorAll('.layer-toggle input').forEach(input => {
      input.addEventListener('change', () => {
        const layer = (input as HTMLInputElement).closest('.layer-toggle')?.getAttribute('data-layer') as keyof MapLayers | null;
        if (layer) {
          const checked = (input as HTMLInputElement).checked;
          this.layers[layer] = checked;
          if (checked) this.ensureStaticDataForLayer(layer);
          this.flushLayerChannels(layer);
          this.onLayerChangeCb?.(layer, checked, 'user');
          this.enforceLayerLimit();
          // Show/hide webcam marker-mode sub-row when webcam layer is toggled
          if (layer === 'webcams') {
            const modeRow = el.querySelector('.webcam-mode-row') as HTMLElement | null;
            if (modeRow) modeRow.style.display = checked ? '' : 'none';
          }
        }
      });
    });

    el.querySelectorAll('.layer-explain-btn').forEach(button => {
      button.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        const layer = (button as HTMLElement).getAttribute('data-layer') as keyof MapLayers | null;
        if (layer) void this.showLayerExplanation(layer);
      });
    });

    const lockedPremiumLayerKeys = new Set(
      layers.filter(layer => layer.premium === 'locked').map(layer => layer.key),
    );
    this.premiumLayerGate?.destroy();
    this.premiumLayerGate = lockedPremiumLayerKeys.size > 0
      ? new PremiumLayerGate(el, lockedPremiumLayerKeys, {
          isLayerEnabled: layer => Boolean(this.layers[layer as keyof MapLayers]),
          onAccessLost: layer => this.handlePremiumLayerAccessLoss(layer as keyof MapLayers),
        })
      : null;

    // ── Webcam marker-mode sub-toggle ────────────────────────────────────────
    const webcamToggleEl = el.querySelector('.layer-toggle[data-layer="webcams"]') as HTMLElement | null;
    if (webcamToggleEl) {
      const modeRow = document.createElement('div');
      modeRow.className = 'webcam-mode-row';
      modeRow.style.cssText = 'display:none;padding:2px 6px 4px 24px;font-size:calc(10px * var(--wm-panel-effective-scale, 1));color:#aaa;';
      const currentMode = (): string => this.webcamMarkerMode;
      const renderModeLabel = (): string => currentMode() === 'emoji'
        ? `&#128247; ${escapeHtml(t('components.deckgl.webcamIconMode'))}`
        : `&#128512; ${escapeHtml(t('components.deckgl.webcamEmojiMode'))}`;
      const modeBtn = document.createElement('button');
      modeBtn.style.cssText = 'background:rgba(0,212,255,0.1);border:1px solid rgba(0,212,255,0.3);color:#00d4ff;font-size:calc(10px * var(--wm-panel-effective-scale, 1));padding:1px 6px;border-radius:3px;cursor:pointer;margin-left:2px;';
      modeBtn.title = t('components.deckgl.webcamModeToggle');
      setTrustedHtml(modeBtn, trustedHtml(renderModeLabel(), "legacy direct innerHTML migration"));
      modeBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        const next = currentMode() === 'icon' ? 'emoji' : 'icon';
        this.webcamMarkerMode = next;
        saveWebcamMarkerMode(next);
        setTrustedHtml(modeBtn, trustedHtml(renderModeLabel(), "legacy direct innerHTML migration"));
        this.flushMarkers();
      });
      const modeLabel = document.createElement('span');
      modeLabel.textContent = `${t('components.deckgl.webcamMarker')}: `;
      modeRow.appendChild(modeLabel);
      modeRow.appendChild(modeBtn);
      webcamToggleEl.insertAdjacentElement('afterend', modeRow);
      // Show immediately if webcam layer is already enabled
      if (this.layers.webcams) modeRow.style.display = '';
    }

    this.enforceLayerLimit();

    bindLayerSearch(el);
    const list = el.querySelector('.toggle-list') as HTMLElement | null;
    this.controlDisclosureCleanups.push(bindMapControlDisclosure(this.container, el, 'layers', t('components.deckgl.layersTitle')));

    // Intercept wheel on layer panel — scroll list, don't zoom globe
    el.addEventListener('wheel', (e) => {
      e.stopPropagation();
      e.preventDefault();
      if (list) list.scrollTop += e.deltaY;
    }, { passive: false });

    // The panel usually mounts after the first flush, so replay what that flush withheld.
    this.updateLayerTruncationLabels();
  }

  private handlePremiumLayerAccessLoss(layer: keyof MapLayers): void {
    const wasEnabled = Boolean(this.layers[layer]);
    this.layers[layer] = false;
    this.flushLayerChannels(layer);
    if (!wasEnabled) return;

    if (this.onLayerChangeCb) {
      this.onLayerChangeCb(layer, false, 'programmatic');
    } else {
      // GlobeMap builds its controls before MapContainer rehydrates the
      // callback. Preserve an initial entitlement clamp for that short window.
      this.pendingPremiumLayerChanges.add(layer);
    }
  }

  private async showLayerExplanation(layer: keyof MapLayers): Promise<void> {
    try {
      await initI18n();
    } catch (error) {
      console.warn('[GlobeMap] Unable to load layer explanation text', error);
      return;
    }
    if (this.destroyed) return;

    const existing = this.container.querySelector('.layer-explanation-popup') as HTMLElement | null;
    if (existing?.dataset.layer === layer) {
      existing.remove();
      this.container.querySelector(`.layer-explain-btn[data-layer="${layer}"]`)?.classList.remove('active');
      return;
    }
    existing?.remove();
    this.container.querySelectorAll('.layer-explain-btn.active').forEach(btn => btn.classList.remove('active'));

    const def = getLayersForVariant((SITE_VARIANT || 'full') as MapVariant, 'globe').find(item => item.key === layer);
    const layerLabel = def ? resolveLayerLabel(def, t) : String(layer);
    const popup = document.createElement('div');
    popup.className = 'layer-explanation-popup';
    popup.dataset.layer = layer;
    setTrustedHtml(popup, trustedHtml(
      renderLayerExplanationCard(layerLabel, getLayerExplanation(layer), layerExplanationLookup(t)),
      "static layer explanation metadata",
    ));

    const closePopup = (): void => {
      popup.remove();
      this.container.querySelector(`.layer-explain-btn[data-layer="${layer}"]`)?.classList.remove('active');
    };

    popup.querySelector('.layer-explanation-close')?.addEventListener('click', closePopup);
    this.container.appendChild(popup);
    this.container.querySelector(`.layer-explain-btn[data-layer="${layer}"]`)?.classList.add('active');
  }

  // ─── Flush all current data to globe ──────────────────────────────────────

  private flushMarkers(): void {
    if (!this.globe || !this.initialized || this.destroyed || this.webglLost) return;
    if (this.renderPaused) { this.pendingFlushWhilePaused = true; return; }

    if (!this.flushMaxTimer) {
      this.flushMaxTimer = setTimeout(() => {
        this.flushMaxTimer = null;
        if (this.flushTimer) { clearTimeout(this.flushTimer); this.flushTimer = null; }
        this.flushMarkersImmediate();
      }, 300);
    }
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      if (this.flushMaxTimer) { clearTimeout(this.flushMaxTimer); this.flushMaxTimer = null; }
      this.flushMarkersImmediate();
    }, 100);
  }

  private flushMarkersImmediate(): void {
    if (!this.globe || !this.initialized || this.destroyed || this.webglLost) return;
    this.wakeGlobe();

    // Grouped rather than concatenated so the budget can trim the feeds that are
    // actually oversized (#5368). Every marker here becomes a DOM node that
    // CSS2DRenderer repositions on every frame, so the total has to be bounded.
    const groups: GlobeMarkerGroup<GlobeMarker>[] = [];
    const cutoff = this.timeRangeCutoff();
    if (this.timedPaths().length !== this.shownTimedPaths) this.flushPaths();
    if (this.timedPolygons().length !== this.shownTimedPolygons) this.flushPolygons();
    const add = (
      layer: string,
      markers: readonly GlobeMarker[],
      // Only the tuning knobs — spreading a full Partial would let a caller
      // silently overwrite the `layer`/`markers` this function just set.
      extra: Pick<Partial<GlobeMarkerGroup<GlobeMarker>>, 'rank' | 'exempt'> = {},
    ): void => {
      const inRange = cutoff == null ? markers : markers.filter(m => m._time == null || m._time >= cutoff);
      if (inRange.length) groups.push({ layer, markers: inRange, ...extra });
    };

    if (this.layers.hotspots) add('hotspots', this.hotspots, { rank: m => (m._kind === 'hotspot' ? m.escalationScore : 0) });
    if (this.layers.conflicts) add('conflicts', this.conflictZoneMarkers);
    if (this.layers.bases) add('bases', this.milBaseMarkers);
    if (this.layers.nuclear) add('nuclear', this.nuclearSiteMarkers);
    if (this.layers.irradiators) add('irradiators', this.irradiatorSiteMarkers);
    if (this.layers.spaceports) add('spaceports', this.spaceportSiteMarkers);
    if (this.layers.military) {
      add('military', this.flights);
      // Carriers first: the AIS feed is the largest on the globe (1,526 markers
      // measured on production) and is the one most likely to be trimmed.
      add('military', this.vessels, { rank: m => (m._kind === 'vessel' && m.type === 'carrier' ? 1 : 0) });
      add('military', this.clusterMarkersInRange(cutoff));
    }
    if (this.layers.weather) add('weather', this.weatherMarkersInRange(cutoff));
    if (this.layers.natural) {
      add('natural', this.naturalMarkers);
      add('natural', this.earthquakeMarkers, { rank: m => (m._kind === 'earthquake' ? m.magnitude : 0) });
    }
    if (this.layers.radiationWatch) add('radiationWatch', this.radiationMarkers);
    if (this.layers.economic) add('economic', this.economicMarkers);
    // Nearness decides which campuses survive the cap (a power rank would hide small ones wherever the user looks);
    // the markers arrive largest first, which the selector keeps, so small circles draw on top.
    if (this.layers.datacenters) add('datacenters', this.datacenterMarkers);
    if (this.layers.waterways) add('waterways', this.waterwayMarkers);
    if (this.layers.minerals) add('minerals', this.mineralMarkers);
    if (this.layers.flights) {
      add('flights', this.flightDelayMarkers);
      add('flights', this.notamRingMarkers);
    }
    if (this.layers.ais) add('ais', this.aisMarkers);
    if (this.layers.ais) {
      add('ais', cutoff == null ? this.ukmtoMarkers : this.ukmtoMarkers.filter(marker => marker.incident.occurredAt >= cutoff));
    }
    if (this.layers.reservoirLevels) add('reservoirLevels', this.reservoirMarkers);
    if (this.layers.iranAttacks) add('iranAttacks', this.iranMarkers);
    if (this.layers.outages) {
      const now = Date.now();
      const outageCutoff = outageTimeRangeCutoff(this.timeRange, now);
      const outagesInRange = outageCutoff == null
        ? this.outageMarkers
        : this.outageMarkers.filter(m => intervalOverlapsTimeRange(m._time, m._endTime, outageCutoff, now));
      if (outagesInRange.length) groups.push({ layer: 'outages', markers: outagesInRange });
      const anomaliesInRange = cutoff == null
        ? this.trafficAnomalyMarkers
        : this.trafficAnomalyMarkers.filter(m => intervalOverlapsTimeRange(m._time, m._endTime, cutoff, now));
      if (anomaliesInRange.length) groups.push({ layer: 'outages', markers: anomaliesInRange });
    }
    const ddosLayer = ddosMarkerLayer(this.layers);
    if (ddosLayer) add(ddosLayer, this.ddosMarkers);
    if (this.layers.cyberThreats) add('cyberThreats', this.cyberMarkers);
    if (this.layers.cyberIncidents) add('cyberIncidents', this.cyberIncidentMarkers);
    if (this.layers.fires) add('fires', this.fireMarkers, { rank: m => (m._kind === 'fire' ? m.brightness : 0) });
    if (this.layers.protests) add('protests', this.protestMarkers);
    if (this.layers.ucdpEvents) add('ucdpEvents', this.ucdpMarkers, { rank: m => (m._kind === 'ucdp' ? m.deaths : 0) });
    if (this.layers.displacement) {
      add('displacement', this.displacementMarkers);
      add('displacement', this.crossBorderMarkers);
    }
    if (this.layers.climate) add('climate', this.climateMarkers);
    if (this.layers.gpsJamming) add('gpsJamming', this.gpsJamMarkers);
    if (this.layers.satellites) {
      add('satellites', this.satelliteMarkers);
      add('satellites', this.satelliteFootprintMarkers);
      add('satellites', this.imagerySceneMarkers);
    }
    if (this.layers.techEvents) add('techEvents', this.techMarkers);
    if (this.layers.cables) {
      add('cables', this.cableAdvisoryMarkers);
      add('cables', this.repairShipMarkers);
    }
    if (this.layers.webcams) add('webcams', this.webcamMarkers);
    // Exempt like flash: `news` has no layer-toggle row, so a truncation here
    // would have nowhere to be disclosed. It was ungated before this change too.
    add('news', this.newsLocationMarkers, { exempt: true });
    // Flash markers are the "jump to this location" affordance — dropping one
    // would break navigation, and there are only ever a handful.
    add('flash', this.flashMarkers, { exempt: true });
    if (this.orbitalTarget) add('orbitalTarget', [this.orbitalTarget], { exempt: true });

    // Layers with no severity signal fall back to "nearest what the camera is
    // looking at" rather than raw feed order — see proximityRank. Without this a
    // capped nuclear layer would drop whichever sites sort last alphabetically.
    const pov = this.globe.pointOfView();
    const nearestFirst = proximityRank<GlobeMarker>(
      { lat: pov?.lat ?? 0, lng: pov?.lng ?? 0 },
      m => ({ lat: m._lat, lng: m._lng }),
    );
    for (const group of groups) {
      if (group.exempt) continue;
      // Unranked layers rank by nearness outright; ranked ones use it to break
      // ties, because a coarse severity rank (carrier-or-not leaves ~1,500
      // vessels on one score) would otherwise fall back to raw feed order.
      if (group.rank) group.tieBreak = nearestFirst;
      else group.rank = nearestFirst;
    }

    const budget = isMobileDevice() ? GLOBE_MARKER_BUDGET_MOBILE : GLOBE_MARKER_BUDGET_DESKTOP;
    const { markers, truncated } = selectGlobeMarkers(groups, budget);
    try {
      this.globe.htmlElementsData(markers);
    } catch (err) {
      // The globe kept its previous markers, so leave the badges and the probe
      // describing what is actually on screen rather than what we intended.
      if (import.meta.env.DEV) console.warn('[GlobeMap] flush error', err);
      return;
    }

    this.markerTruncation = truncated;
    this.markerBudgetProfile = budget === GLOBE_MARKER_BUDGET_MOBILE ? 'mobile' : 'desktop';
    this.updateLayerTruncationLabels();
    setGlobeMarkerLoad({
      rendered: markers.length,
      truncated,
      activeLayerCount: Object.values(this.layers).filter(Boolean).length,
      budgetProfile: this.markerBudgetProfile,
    });
  }

  private flushArcs(): void {
    if (!this.globe || !this.initialized || this.destroyed || this.webglLost) return;
    this.wakeGlobe();
    const segments = this.layers.tradeRoutes ? this.tradeRouteSegments : [];
    (this.globe as any).arcsData(segments);
  }

  private flushPaths(): void {
    if (!this.globe || !this.initialized || this.destroyed || this.webglLost) return;
    this.wakeGlobe();
    const showCables = this.layers.cables;
    const showPipelines = this.layers.pipelines;
    const paths = (showCables && showPipelines)
      ? this.globePaths
      : this.globePaths.filter(p => p.pathType === 'cable' ? showCables : showPipelines);
    const orbitPaths = this.layers.satellites ? this.satelliteTrailPaths : [];
    const stormPaths = this.timedPaths();
    this.shownTimedPaths = stormPaths.length;
    (this.globe as any).pathsData([...paths, ...orbitPaths, ...stormPaths, ...this.orbitalOutlinePaths, ...this.orbitalTrackPaths, ...this.orbitalReplayPaths]);
  }

  private static readonly CII_GLOBE_COLORS: Record<string, string> = {
    low:      'rgba(40, 180, 60, 0.35)',
    normal:   'rgba(220, 200, 50, 0.35)',
    elevated: 'rgba(240, 140, 30, 0.40)',
    high:     'rgba(220, 50, 20, 0.45)',
    critical: 'rgba(140, 10, 0, 0.50)',
  };
  private static readonly CONFLICT_CAP: Record<string, string> = { high: 'rgba(255,40,40,0.25)', medium: 'rgba(255,120,0,0.20)', low: 'rgba(255,200,0,0.15)' };
  private static readonly CONFLICT_SIDE: Record<string, string> = { high: 'rgba(255,40,40,0.12)', medium: 'rgba(255,120,0,0.08)', low: 'rgba(255,200,0,0.06)' };
  private static readonly CONFLICT_STROKE: Record<string, string> = { high: '#ff3030', medium: '#ff8800', low: '#ffcc00' };
  private static readonly CONFLICT_ALT: Record<string, number> = { high: 0.006, medium: 0.004, low: 0.003 };
  // Focus outline (#10453): the focus bar's accent. globe.gl draws polygon
  // strokes one pixel wide, so the two styles differ by opacity. Falsy cap
  // and side colours omit their meshes so focus cannot intercept CII hover.
  private static readonly FOCUS_CHOSEN_STROKE = 'rgba(68,255,136,0.95)';
  private static readonly FOCUS_NEIGHBOUR_STROKE = 'rgba(68,255,136,0.4)';

  private getReversedRing(zoneId: string, countryIso: string, ringIdx: number, ring: number[][][]): number[][][] {
    const key = `${zoneId}:${countryIso}:${ringIdx}`;
    let cached = this.reversedRingCache.get(key);
    if (!cached) {
      cached = ring.map((r: number[][]) => [...r].reverse());
      this.reversedRingCache.set(key, cached);
    }
    return cached;
  }

  private timedPaths(): GlobePath[] {
    return this.layers.natural ? this.inTimeRange(this.stormTrackPaths) : [];
  }

  private timedPolygons(): GlobePolygon[] {
    return [
      ...(this.layers.satellites ? this.inTimeRange(this.imageryFootprintPolygons) : []),
      ...(this.layers.natural ? this.inTimeRange(this.stormConePolygons) : []),
    ];
  }

  private inTimeRange<T extends { _time?: number | null }>(items: T[]): T[] {
    const cutoff = this.timeRangeCutoff();
    return cutoff == null ? items : items.filter(item => item._time == null || item._time >= cutoff);
  }

  /** The cluster with only the vessels seen inside the selected range, anchored on a surviving member, or null when fewer than two are. */
  private vesselClusterInRange(cluster: MilitaryVesselCluster, cutoff: number | null): MilitaryVesselCluster | null {
    if (cutoff == null || !cluster.vessels?.length) return cluster;
    const vessels = cluster.vessels.filter(v => (parseTimestamp(v.lastAisUpdate) ?? Infinity) >= cutoff);
    if (vessels.length === cluster.vessels.length) return cluster;
    // A lone vessel is already drawn as its own marker, and clusters are built from two or more.
    if (vessels.length < 2) return null;
    const anchor = pickClusterAnchor(vessels);
    return {
      ...cluster,
      vessels,
      vesselCount: vessels.length,
      lat: anchor.lat,
      lon: anchor.lon,
    };
  }

  /** One marker per point, so alerts sharing a centroid are not stacked out of reach (#11871). */
  private weatherMarkersInRange(cutoff: number | null): WeatherMarker[] {
    const inRange = this.weatherAlerts.filter(a => cutoff == null || a._time == null || a._time >= cutoff);
    const keys = new Map(inRange.map(a => [a.alert, a._key]));
    const previous = this.weatherMarkersByContent;
    this.weatherMarkersByContent = new Map();
    return groupWeatherAlertsByPoint(inRange.map(a => a.alert)).map(group => {
      const key = group.map(a => keys.get(a)).join('\n');
      const lead = group[0]!;
      const marker = previous.get(key)
        ?? { _kind: 'weather' as const, _lat: lead.centroid![1], _lng: lead.centroid![0], alerts: group }; // centroid is [lon, lat]
      this.weatherMarkersByContent.set(key, marker);
      return marker;
    });
  }

  private clusterMarkersInRange(cutoff: number | null): ClusterMarker[] {
    if (cutoff == null) return this.clusterMarkers;
    return this.clusterMarkers.flatMap(m => {
      const source = this.clusterData.get(m.id);
      if (!source) return [m];
      const cluster = this.vesselClusterInRange(source, cutoff);
      if (!cluster) return [];
      return [cluster === source ? m : { ...m, _lat: cluster.lat, _lng: cluster.lon, vesselCount: cluster.vesselCount }];
    });
  }

  /** Oldest event time the selected range shows, or null for all. */
  private timeRangeCutoff(): number | null {
    return timeRangeCutoff(this.timeRange);
  }

  private flushPolygons(): void {
    if (!this.globe || !this.initialized || this.destroyed || this.webglLost) return;
    this.wakeGlobe();
    const polys: GlobePolygon[] = [];

    if (this.layers.conflicts) {
      const CONFLICT_ISO: Record<string, string[]> = {
        iran: ['IR'], ukraine: ['UA'], gaza: ['PS', 'IL'], sudan: ['SD'], myanmar: ['MM'],
      };
      for (const z of CONFLICT_ZONES) {
        const isoCodes = CONFLICT_ISO[z.id];
        if (isoCodes && this.countriesGeoData) {
          for (const feat of this.countriesGeoData.features) {
            const code = feat.properties?.['ISO3166-1-Alpha-2'] as string | undefined;
            if (!code || !isoCodes.includes(code)) continue;
            const geom = feat.geometry;
            if (!geom) continue;
            const rings = geom.type === 'Polygon' ? [geom.coordinates] : geom.type === 'MultiPolygon' ? geom.coordinates : [];
            for (let ri = 0; ri < rings.length; ri++) {
              polys.push({
                coords: this.getReversedRing(z.id, code, ri, rings[ri] as number[][][]),
                name: z.name,
                _kind: 'conflict',
                intensity: z.intensity ?? 'low',
                parties: z.parties,
                casualties: z.casualties,
              });
            }
          }
        }
      }
    }

    if (this.layers.ciiChoropleth && this.countriesGeoData) {
      for (const feat of this.countriesGeoData.features) {
        const code = feat.properties?.['ISO3166-1-Alpha-2'] as string | undefined;
        const entry = code ? this.ciiScoresMap.get(code) : undefined;
        if (!entry || !code) continue;
        const geom = feat.geometry;
        if (!geom) continue;
        const rings = geom.type === 'Polygon' ? [geom.coordinates] : geom.type === 'MultiPolygon' ? geom.coordinates : [];
        const name = countryLabel((feat.properties?.name as string) ?? code, code);
        for (let ri = 0; ri < rings.length; ri++) {
          polys.push({ coords: this.getReversedRing('cii', code, ri, rings[ri] as number[][][]), name, _kind: 'cii', level: entry.level, score: entry.score });
        }
      }
    }

    const timedPolygons = this.timedPolygons();
    this.shownTimedPolygons = timedPolygons.length;
    polys.push(...timedPolygons);

    if (this.scenarioPolygons.length) {
      polys.push(...this.scenarioPolygons);
    }

    polys.push(...this.buildFocusPolygons());
    polys.push(...this.orbitalFootprintPolygons, ...this.orbitalSweptPolygons);

    (this.globe as any).polygonsData(polys);
  }

  // ─── Public data setters ──────────────────────────────────────────────────

  public setOrbitalTrack(track: PassTrack | null, marker: TrackPoint | null): void {
    this.orbitalTrack = track;
    this.orbitalTrackPaths = track
      ? track.segments.map((segment, i) => ({
        id: `orbital-track-${track.key}-${i}`,
        name: track.name,
        points: segment.map((point) => [point.lon, point.lat, 0]),
        pathType: 'orbitalTrack' as const,
        status: 'active',
      }))
      : [];
    // The fill is split at the antimeridian; the outline follows each band unbroken, so no seam is drawn at 180°.
    this.orbitalFootprintPolygons = track ? track.footprint.map((ring) => GlobeMap.orbitalPolygon(ring, track.name, 'orbitalFootprint')) : [];
    this.orbitalOutlinePaths = track
      ? track.swath.map((side, i) => ({
        id: `orbital-outline-${track.key}-${i}`,
        name: track.name,
        points: [...side.inner, ...[...side.outer].reverse(), side.inner[0]!].map(([lon, lat]) => [lon, lat, 0]),
        pathType: 'orbitalOutline' as const,
        status: 'active',
      }))
      : [];
    this.orbitalTrackMarker = track ? marker : null;
    this.updateOrbitalSweep();
    this.flushPaths();
    this.flushPolygons();
    this.flushOrbitalTrackMarker();
  }

  /** Moves the replay; the swept swath is redrawn at most five times a second, since a globe flush rebuilds every path. */
  public setOrbitalTrackMarker(point: TrackPoint | null): void {
    if (!this.orbitalTrack) return;
    this.orbitalTrackMarker = point;
    this.flushOrbitalTrackMarker();
    const now = performance.now();
    if (now - this.orbitalSweepFlushAt < 200 && point?.timeMs !== this.orbitalTrack.closest.timeMs) return;
    this.orbitalSweepFlushAt = now;
    this.updateOrbitalSweep();
    this.flushPaths();
    this.flushPolygons();
  }

  public setOrbitalTarget(target: OrbitalTarget | null): void {
    this.orbitalTarget = target ? { _kind: 'orbitalTarget', _lat: target.lat, _lng: target.lon, lines: target.lines } : null;
    if (target) this.holdRotation();
    this.flushMarkers();
  }

  /** Stops the idle spin so a looked-up point stays where the camera framed it. */
  private holdRotation(): void {
    if (this.autoRotateTimer) { clearTimeout(this.autoRotateTimer); this.autoRotateTimer = null; }
    if (this.viewportAutoRotateBeforeMove !== null) this.viewportAutoRotateBeforeMove = false;
    if (this.controlsAutoRotateBeforePause !== null) this.controlsAutoRotateBeforePause = false;
    if (this.controls) this.controls.autoRotate = false;
  }

  // The globe fills clockwise rings, like the reversed country rings.
  private static orbitalPolygon(ring: Array<[number, number]>, name: string, kind: 'orbitalFootprint' | 'orbitalSwept'): GlobePolygon {
    return { coords: [[...ring].reverse()], name, _kind: kind };
  }

  private updateOrbitalSweep(): void {
    const track = this.orbitalTrack;
    const marker = this.orbitalTrackMarker;
    const swept = track && marker ? sweptSwath(track, marker.timeMs) : { rings: [], leadingEdge: [] };
    this.orbitalSweptPolygons = swept.rings.map((ring) => GlobeMap.orbitalPolygon(ring, track?.name ?? '', 'orbitalSwept'));
    this.orbitalReplayPaths = swept.leadingEdge.map((line, i) => ({
      id: `orbital-edge-${i}`,
      name: track?.name ?? '',
      points: line.map(([lon, lat]) => [lon, lat, 0]),
      pathType: 'orbitalEdge' as const,
      status: 'active',
    }));
  }

  /** An accent ring with a dot on the point and a mono label beside it. */
  private static orbitalReticle(lines: readonly string[]): HTMLElement {
    const root = document.createElement('div');
    root.className = 'orbital-reticle';
    root.style.cssText = 'position:relative;width:0;height:0;';
    const ring = document.createElement('div');
    ring.style.cssText = 'position:absolute;left:-14px;top:-14px;width:24px;height:24px;border:2px solid var(--green);border-radius:50%;';
    const dot = document.createElement('div');
    dot.style.cssText = 'position:absolute;left:-3px;top:-3px;width:6px;height:6px;background:var(--green);border-radius:50%;';
    const label = document.createElement('div');
    label.style.cssText = 'position:absolute;left:22px;top:0;transform:translateY(-50%);padding:4px 7px;background:color-mix(in srgb,var(--panel-bg) 88%,transparent);color:var(--text);font:500 11px/16px var(--font-mono);letter-spacing:.06em;white-space:nowrap;font-variant-numeric:tabular-nums;';
    for (const line of lines) {
      const row = document.createElement('div');
      row.textContent = line;
      label.append(row);
    }
    root.append(ring, dot, label);
    return root;
  }

  private flushOrbitalTrackMarker(): void {
    if (!this.globe || !this.initialized || this.destroyed || this.webglLost) return;
    this.wakeGlobe();
    (this.globe as any).pointsData(this.orbitalTrackMarker ? [this.orbitalTrackMarker] : []);
  }

  /**
   * Outline the dashboard focus (#10453): chosen countries solid, neighbours
   * lighter. Null removes it. Markers are untouched.
   */
  public setFocusOutline(outline: { chosen: readonly string[]; neighbours: readonly string[] } | null): void {
    this.focusOutline = outline
      ? { chosen: new Set(outline.chosen), neighbours: new Set(outline.neighbours) }
      : null;
    this.flushPolygons();
  }

  private buildFocusPolygons(): GlobePolygon[] {
    const focus = this.focusOutline;
    if (!focus || !this.countriesGeoData) return [];
    const chosen: GlobePolygon[] = [];
    const neighbours: GlobePolygon[] = [];
    for (const feat of this.countriesGeoData.features) {
      const code = feat.properties?.['ISO3166-1-Alpha-2'] as string | undefined;
      if (!code) continue;
      const kind = focus.chosen.has(code) ? 'focusChosen' : focus.neighbours.has(code) ? 'focusNeighbour' : null;
      if (!kind) continue;
      const geom = feat.geometry;
      if (!geom) continue;
      const rings = geom.type === 'Polygon' ? [geom.coordinates] : geom.type === 'MultiPolygon' ? geom.coordinates : [];
      const name = (feat.properties?.name as string) ?? code;
      // Reversed like the conflict-zone rings, the winding globe.gl expects.
      for (let ri = 0; ri < rings.length; ri++) {
        (kind === 'focusChosen' ? chosen : neighbours).push({
          coords: this.getReversedRing('focus', code, ri, rings[ri] as number[][][]),
          name,
          _kind: kind,
        });
      }
    }
    return [...neighbours, ...chosen];
  }

  /** Frame the focus's chosen countries, from the globe's point of view. */
  public fitFocusBounds(fit: FocusFitBounds, altitude: number): void {
    if (!this.globe) return;
    this.moveViewport({ lat: fit.center.lat, lng: fit.center.lon, altitude }, 1200);
  }

  public setScenarioState(state: ScenarioVisualState | null): void {
    this.scenarioPolygons = [];
    if (state?.affectedIso2s?.length && this.countriesGeoData) {
      const affected = new Set(state.affectedIso2s);
      for (const feat of this.countriesGeoData.features) {
        const code = feat.properties?.['ISO3166-1-Alpha-2'] as string | undefined;
        if (!code || !affected.has(code)) continue;
        const geom = feat.geometry;
        if (!geom) continue;
        const rings = geom.type === 'Polygon' ? [geom.coordinates] : geom.type === 'MultiPolygon' ? geom.coordinates : [];
        for (const ring of rings) {
          this.scenarioPolygons.push({ coords: ring as number[][][], name: code, _kind: 'scenario' });
        }
      }
    }
    this.flushPolygons();
  }

  public setCIIScores(scores: Array<{ code: string; score: number; level: string }>): void {
    this.ciiScoresMap = new Map(scores.map(s => [s.code, { score: s.score, level: s.level }]));
    this.flushPolygons();
  }

  public setHotspots(hotspots: Hotspot[]): void {
    this.hotspots = hotspots.map(h => ({
      _kind: 'hotspot' as const,
      _lat: h.lat,
      _lng: h.lon,
      id: h.id,
      name: h.name,
      escalationScore: h.escalationScore ?? 1,
    }));
    this.flushMarkers();
  }

  private setConflictZones(): void {
    this.conflictZoneMarkers = CONFLICT_ZONES.map(z => ({
      _kind: 'conflictZone' as const,
      _lat: z.center[1],
      _lng: z.center[0],
      id: z.id,
      name: z.name,
      intensity: z.intensity ?? 'low',
      parties: z.parties ?? [],
      casualties: z.casualties,
      center: z.center,
      startDate: z.startDate,
      peaceAgreements: z.peaceAgreements,
    }));
    this.flushMarkers();
  }

  private initStaticLayers(): void {
    for (const k of Object.keys(this.layers) as (keyof MapLayers)[]) {
      if (this.layers[k]) this.ensureStaticDataForLayer(k);
    }
  }

  private ensureStaticDataForLayer(layer: keyof MapLayers): void {
    switch (layer) {
      case 'bases':
        if (!this.milBaseMarkers.length) {
          this.setMilitaryBaseMarkers(getCachedMilitaryBases());
          if (!this.milBaseMarkers.length) this.requestMilitaryBaseMarkers();
        }
        break;
      case 'nuclear':
        if (!this.nuclearSiteMarkers.length) {
          this.nuclearSiteMarkers = NUCLEAR_FACILITIES
            .filter(f => f.status !== 'decommissioned')
            .map(f => ({
              _kind: 'nuclearSite' as const,
              _lat: f.lat,
              _lng: f.lon,
              id: f.id,
              name: f.name,
              type: f.type,
              status: f.status,
              operationalSince: f.operationalSince,
              treaties: f.treaties,
              iaeaStatus: f.iaeaStatus,
              keyEvents: f.keyEvents,
            }));
        }
        break;
      case 'irradiators':
        if (!this.irradiatorSiteMarkers.length) {
          this.irradiatorSiteMarkers = (GAMMA_IRRADIATORS as GammaIrradiator[]).map(g => ({
            _kind: 'irradiator' as const,
            _lat: g.lat,
            _lng: g.lon,
            id: g.id,
            city: g.city,
            country: g.country,
          }));
        }
        break;
      case 'spaceports':
        if (!this.spaceportSiteMarkers.length) {
          this.spaceportSiteMarkers = (SPACEPORTS as Spaceport[])
            .filter(s => s.status === 'active')
            .map(s => ({
              _kind: 'spaceport' as const,
              _lat: s.lat,
              _lng: s.lon,
              id: s.id,
              name: s.name,
              country: s.country,
              operator: s.operator,
              launches: s.launches,
            }));
        }
        break;
      case 'economic':
        if (!this.economicMarkers.length) {
          this.economicMarkers = (ECONOMIC_CENTERS as EconomicCenter[]).map(c => ({
            _kind: 'economic' as const,
            _lat: c.lat,
            _lng: c.lon,
            id: c.id,
            name: c.name,
            type: c.type,
            country: c.country,
            description: c.description ?? '',
          }));
        }
        break;
      case 'datacenters':
        if (!this.datacenterMarkers.length) {
          const active = (AI_DATA_CENTERS as AIDataCenter[]).filter(d => d.status !== 'decommissioned');
          const offsets = markerStackOffsets(active, 14);
          this.datacenterMarkers = active
            .map(d => ({
              _kind: 'datacenter' as const,
              _lat: d.lat,
              _lng: d.lon,
              id: d.id,
              name: d.name,
              owner: d.owner,
              country: d.country,
              chipType: d.chipType,
              planned: d.status === 'planned',
              sizingMW: aiDataCenterSizingMW(d) ?? 0,
              sizePx: Math.round(2 * aiDataCenterDotRadius(d, GLOBE_DATACENTER_SIZE_ZOOM)),
              _offset: offsets.get(d.id),
            }))
            // Largest first, so a smaller campus draws on top and stays clickable.
            .sort((a, b) => b.sizingMW - a.sizingMW);
        }
        break;
      case 'waterways':
        if (!this.waterwayMarkers.length) {
          this.waterwayMarkers = (STRATEGIC_WATERWAYS as StrategicWaterway[]).map(w => ({
            _kind: 'waterway' as const,
            _lat: w.lat,
            _lng: w.lon,
            id: w.id,
            name: w.name,
            description: w.description ?? '',
          }));
        }
        break;
      case 'minerals':
        if (!this.mineralMarkers.length) {
          this.mineralMarkers = (CRITICAL_MINERALS as CriticalMineralProject[])
            .filter(m => m.status === 'producing' || m.status === 'development')
            .map(m => ({
              _kind: 'mineral' as const,
              _lat: m.lat,
              _lng: m.lon,
              id: m.id,
              name: m.name,
              mineral: m.mineral,
              country: m.country,
              status: m.status,
            }));
        }
        break;
      case 'tradeRoutes':
        if (!this.tradeRouteSegments.length) {
          this.tradeRouteSegments = resolveTradeRouteSegments();
        }
        break;
      case 'cables':
      case 'pipelines':
        if (!this.globePaths.length) {
          this.globePaths = [
            ...(UNDERSEA_CABLES as UnderseaCable[]).flatMap(c =>
              getCableSegments(c).map(points => ({
                id: c.id,
                name: c.name,
                points,
                pathType: 'cable' as const,
                status: 'ok',
              }))
            ),
            ...this.buildPipelinePaths(),
          ];
        }
        // Route files are fetched only once pipelines are shown; cables alone never need them.
        if (!this.destroyed && this.layers.pipelines) {
          // Paths built while pipelines were off can predate routes another map already loaded;
          // ensurePipelineRoutes() does not notify once every file is in, so rebuild them here.
          this.refreshPipelinePaths();
          this.unsubscribePipelineRoutes?.();
          this.unsubscribePipelineRoutes = ensurePipelineRoutes(this.onPipelineRoutesLoaded);
        }
        break;
    }
  }

  /** Rebuild the pipeline entries of globePaths if they predate the cached route set. Returns whether they changed. */
  private refreshPipelinePaths(): boolean {
    if (!this.globePaths.length || getCachedPipelineRoutes() === this.globePathsRouteSet) return false;
    this.globePaths = [...this.globePaths.filter(p => p.pathType === 'cable'), ...this.buildPipelinePaths()];
    return true;
  }

  /** Catalog pipelines, on their GEM routes where the route files have one. */
  private buildPipelinePaths(): GlobePath[] {
    const routeSet = getCachedPipelineRoutes();
    this.globePathsRouteSet = routeSet;
    return resolveStaticPipelineRoutes(PIPELINES as Pipeline[], routeSet).map(p => ({
      id: p.id,
      name: p.name,
      points: p.points,
      pathType: p.type,
      status: p.status,
      approximate: p.approximate,
    }));
  }

  private setMilitaryBaseMarkers(bases: MilitaryBase[]): void {
    this.milBaseMarkers = bases.map(b => ({
      _kind: 'milbase' as const,
      _lat: b.lat,
      _lng: b.lon,
      id: b.id,
      name: b.name,
      type: b.type,
      country: b.country ?? '',
    }));
  }

  private requestMilitaryBaseMarkers(): void {
    if (this.milBaseMarkersLoadPending) return;
    this.milBaseMarkersLoadPending = true;
    void preloadMilitaryBases()
      .then((bases) => {
        this.milBaseMarkersLoadPending = false;
        if (this.destroyed) return;
        this.setMilitaryBaseMarkers(bases);
        this.flushMarkers();
      })
      .catch((error) => {
        this.milBaseMarkersLoadPending = false;
        console.warn('[GlobeMap] Military base config unavailable:', error);
      });
  }

  public setMilitaryFlights(flights: MilitaryFlight[]): void {
    this.flightData.clear();
    for (const f of flights) this.flightData.set(f.id, f);
    this.flights = flights.map(f => ({
      _kind: 'flight' as const,
      _lat: f.lat,
      _lng: f.lon,
      _time: parseTimestamp(f.lastSeen),
      id: f.id,
      callsign: f.callsign ?? '',
      type: (f as any).aircraftType ?? (f as any).type ?? 'fighter',
      heading: (f as any).heading ?? 0,
    }));
    this.flushMarkers();
  }

  private static readonly FLIGHT_TYPE_COLORS: Record<string, string> = {
    fighter: '#ff4444', bomber: '#ff8800', recon: '#44aaff',
    tanker: '#88ff44', transport: '#aaaaff', helicopter: '#ffff44',
    drone: '#ff44ff', maritime: '#44ffff',
  };

  private static readonly VESSEL_TYPE_COLORS: Record<string, string> = {
    carrier:    '#ff4444',
    destroyer:  '#ff8800',
    frigate:    '#ffcc00',
    submarine:  '#8844ff',
    amphibious: '#44cc88',
    patrol:     '#44aaff',
    auxiliary:  '#aaaaaa',
    research:   '#44ffff',
    icebreaker: '#88ccff',
    special:    '#ff44ff',
    // An AIS-only military contact (#8611) has no hull class. Without this it
    // fell through to patrol's own blue and read as a coast-guard vessel; the
    // icon fallback is already the generic ship glyph, which is correct here.
    unknown:    '#6688aa',
  };

  private static readonly VESSEL_TYPE_ICONS: Record<string, string> = {
    carrier:    '\u26f4',
    destroyer:  '\u25b2',
    frigate:    '\u25b2',
    submarine:  '\u25c6',
    amphibious: '\u2b21',
    patrol:     '\u25b6',
    auxiliary:  '\u25cf',
    research:   '\u25ce',
    icebreaker: '\u2745',
    special:    '\u2605',
  };

  private static readonly CLUSTER_ACTIVITY_COLORS: Record<string, string> = {
    deployment: '#ff4444', exercise: '#ff8800', transit: '#ffcc00', unknown: '#6688aa',
  };

  private static readonly VESSEL_TYPE_LABELS: Record<string, string> = {
    carrier: 'Aircraft Carrier',
    destroyer: 'Destroyer',
    frigate: 'Frigate',
    submarine: 'Submarine',
    amphibious: 'Amphibious',
    patrol: 'Patrol',
    auxiliary: 'Auxiliary',
    research: 'Research',
    icebreaker: 'Icebreaker',
    special: 'Special Mission',
    unknown: 'Unknown',
  };

  public setMilitaryVessels(vessels: MilitaryVessel[], clusters: MilitaryVesselCluster[] = []): void {
    this.vesselData.clear();
    for (const v of vessels) this.vesselData.set(v.id, v);
    this.clusterData.clear();
    for (const c of clusters) this.clusterData.set(c.id, c);

    this.vessels = vessels.map(v => ({
      _kind: 'vessel' as const,
      _lat: v.lat,
      _lng: v.lon,
      _time: parseTimestamp(v.lastAisUpdate),
      id: v.id,
      name: v.name ?? 'vessel',
      type: v.vesselType,                                                    // raw enum — color/icon key
      typeLabel: vesselTypeLabel(v, GlobeMap.VESSEL_TYPE_LABELS),            // display string
      hullNumber: v.hullNumber,
      operator: v.operator !== 'other' ? v.operator : undefined,
      operatorCountry: v.operatorCountry,
      isDark: v.isDark,
      usniStrikeGroup: v.usniStrikeGroup,
      usniRegion: v.usniRegion,
      usniDeploymentStatus: v.usniDeploymentStatus,
      usniHomePort: v.usniHomePort,
      usniActivityDescription: v.usniActivityDescription,
      usniArticleDate: v.usniArticleDate,
      usniSource: v.usniSource,
    }));
    this.clusterMarkers = clusters.map(c => ({
      _kind: 'cluster' as const,
      _lat: c.lat,
      _lng: c.lon,
      id: c.id,
      name: c.name,
      vesselCount: c.vesselCount,
      activityType: c.activityType,
      region: c.region,
    }));
    this.flushMarkers();
  }

  public setWeatherAlerts(alerts: WeatherAlert[]): void {
    this.weatherAlerts = (alerts ?? []).map(a => ({ alert: a, _time: parseTimestamp(a.onset), _key: JSON.stringify(a) }));
    this.flushMarkers();
  }

  public setNaturalEvents(events: NaturalEvent[]): void {
    this.naturalMarkers = (events ?? []).map(e => ({
      _kind: 'natural' as const,
      _lat: e.lat,
      _lng: e.lon,
      _time: parseTimestamp(e.date),
      id: e.id,
      category: e.category ?? '',
      title: e.title ?? '',
    }));

    const trackPaths: GlobePath[] = [];
    const conePolys: GlobePolygon[] = [];

    for (const e of events ?? []) {
      if (e.forecastTrack?.length) {
        trackPaths.push({
          id: `storm-forecast-${e.id}`,
          name: e.stormName || e.title || '',
          points: [
            [e.lon, e.lat, 0],
            ...e.forecastTrack.map(p => [p.lon, p.lat, 0]),
          ],
          pathType: 'stormTrack',
          status: 'active',
          _time: parseTimestamp(e.date),
        });
      }
      if (e.pastTrack?.length) {
        let segIdx = 0;
        for (let i = 0; i < e.pastTrack.length - 1; i++) {
          const a = e.pastTrack[i]!;
          const b = e.pastTrack[i + 1]!;
          trackPaths.push({
            id: `storm-past-${e.id}-${segIdx++}`,
            name: e.stormName || e.title || '',
            points: [[a.lon, a.lat, 0], [b.lon, b.lat, 0]],
            pathType: 'stormHistory',
            status: 'active',
            windKt: b.windKt ?? a.windKt ?? 0,
            _time: parseTimestamp(e.date),
          });
        }
      }
      if (e.conePolygon?.length) {
        for (const ring of e.conePolygon) {
          conePolys.push({
            coords: [ring],
            name: `${e.stormName || e.title || ''} Forecast Cone`,
            _kind: 'forecastCone',
            _time: parseTimestamp(e.date),
          });
        }
      }
    }

    this.stormTrackPaths = trackPaths;
    this.stormConePolygons = conePolys;
    this.flushMarkers();
    this.flushPaths();
    this.flushPolygons();
  }

  // ─── Layer control ────────────────────────────────────────────────────────

  private static readonly LAYER_CHANNELS: Map<string, { markers: boolean; arcs: boolean; paths: boolean; polygons: boolean }> = new Map([
    ['ciiChoropleth', { markers: false, arcs: false, paths: false, polygons: true }],
    ['tradeRoutes',   { markers: false, arcs: true,  paths: false, polygons: false }],
    ['pipelines',     { markers: false, arcs: false, paths: true,  polygons: false }],
    ['conflicts',     { markers: true,  arcs: false, paths: false, polygons: true }],
    ['cables',        { markers: true,  arcs: false, paths: true,  polygons: false }],
    ['satellites',        { markers: true,  arcs: false, paths: true,  polygons: true }],

    ['natural',           { markers: true,  arcs: false, paths: true,  polygons: true }],
    ['webcams',           { markers: true,  arcs: false, paths: false, polygons: false }],
  ]);

  private flushLayerChannels(layer: keyof MapLayers): void {
    const ch = GlobeMap.LAYER_CHANNELS.get(layer);
    if (!ch) { this.flushMarkers(); return; }
    if (ch.markers)  this.flushMarkers();
    if (ch.arcs)     this.flushArcs();
    if (ch.paths)    this.flushPaths();
    if (ch.polygons) this.flushPolygons();
    if (layer === 'satellites') {
      if (this.satBeamGroup) this.satBeamGroup.visible = !!this.layers.satellites;
      if (!this.layers.satellites) this.closeSatelliteCard();
    }
  }

  /** A hidden satellites layer takes its pinned Orbital Watch card with it. */
  private closeSatelliteCard(): void {
    if (this.openSatelliteCard && this.tooltipEl === this.openSatelliteCard.el) this.hideTooltip();
  }

  public setLayers(layers: MapLayers): void {
    const prev = this.layers;
    this.layers = { ...layers, dayNight: false };
    let needMarkers = false, needArcs = false, needPaths = false, needPolygons = false;
    for (const k of Object.keys(layers) as (keyof MapLayers)[]) {
      if (!prev[k] && layers[k]) this.ensureStaticDataForLayer(k);
      if (prev[k] === layers[k]) continue;
      const ch = GlobeMap.LAYER_CHANNELS.get(k);
      if (!ch) { needMarkers = true; continue; }
      if (ch.markers)  needMarkers = true;
      if (ch.arcs)     needArcs = true;
      if (ch.paths)    needPaths = true;
      if (ch.polygons) needPolygons = true;
    }
    if (needMarkers)  this.flushMarkers();
    if (needArcs)     this.flushArcs();
    if (needPaths)    this.flushPaths();
    if (needPolygons) this.flushPolygons();
    if (prev.satellites !== layers.satellites) {
      if (this.satBeamGroup) this.satBeamGroup.visible = !!layers.satellites;
      if (layers.satellites) {
        this.fetchImageryForViewport();
      } else {
        this.closeSatelliteCard();
        if (this.imageryFetchTimer) { clearTimeout(this.imageryFetchTimer); this.imageryFetchTimer = null; }
        this.lastImageryCenter = null;
        this.imageryFetchVersion++;
        this.imagerySceneMarkers = [];
        this.imageryFootprintPolygons = [];
      }
    }
  }

  public enableLayer(layer: keyof MapLayers): void {
    if (layer === 'dayNight') return;
    if (this.layers[layer]) return;
    (this.layers as any)[layer] = true;
    this.ensureStaticDataForLayer(layer);
    const toggle = this.layerTogglesEl?.querySelector(`.layer-toggle[data-layer="${layer}"] input`) as HTMLInputElement | null;
    if (toggle) toggle.checked = true;
    this.flushLayerChannels(layer);
    this.onLayerChangeCb?.(layer, true, 'programmatic');
    this.enforceLayerLimit();
  }

  private layerWarningShown = false;
  // Null until the picker first renders: the layers a visitor starts with are a
  // baseline, not an increase, so they never open the performance notice.
  private lastActiveLayerCount: number | null = null;

  /**
   * Shows "shown/total" beside any layer the marker budget is trimming (#5368).
   * This is a monitoring product: quietly dropping 2,000 conflict events off the
   * globe would misrepresent the data, so the withholding is stated in the panel
   * that controls it.
   */
  private updateLayerTruncationLabels(): void {
    const root = this.layerTogglesEl;
    if (!root) return;
    renderLayerTruncationBadges(root, this.markerTruncation, 'rotate', this.layerFeedCaps);
  }

  /**
   * Re-run marker selection after the camera settles, so proximity-ranked
   * layers follow the view (#5368).
   *
   * Only when something is actually being withheld: with nothing truncated the
   * selection is view-independent and a re-flush would churn DOM for no visible
   * change, on the very path this feature exists to make cheaper.
   */
  private reselectMarkersForViewport(): void {
    if (!Object.keys(this.markerTruncation).length) return;
    this.flushMarkers();
  }

  private enforceLayerLimit(): void {
    if (!this.layerTogglesEl) return;
    const WARN_THRESHOLD = 13;
    const activeCount = Array.from(this.layerTogglesEl.querySelectorAll<HTMLInputElement>('.layer-toggle input'))
      .filter(i => i.checked).length;
    const increasing = this.lastActiveLayerCount !== null && activeCount > this.lastActiveLayerCount;
    this.lastActiveLayerCount = activeCount;
    if (activeCount > WARN_THRESHOLD && increasing && !this.layerWarningShown) {
      this.layerWarningShown = true;
      showLayerWarning(WARN_THRESHOLD);
    } else if (activeCount <= WARN_THRESHOLD) {
      this.layerWarningShown = false;
    }
  }

  // ─── Camera / navigation ──────────────────────────────────────────────────

  private static readonly VIEW_POVS: Record<MapView, { lat: number; lng: number; altitude: number }> = {
    global:   { lat: 20,  lng:  0,   altitude: 1.8 },
    america:  { lat: 20,  lng: -90,  altitude: 1.5 },
    mena:     { lat: 25,  lng:  40,  altitude: 1.2 },
    eu:       { lat: 50,  lng:  10,  altitude: 1.2 },
    asia:     { lat: 35,  lng: 105,  altitude: 1.5 },
    latam:    { lat: -15, lng: -60,  altitude: 1.5 },
    africa:   { lat:  5,  lng:  20,  altitude: 1.5 },
    oceania:  { lat: -25, lng: 140,  altitude: 1.5 },
  };

  private markViewportMoving(
    target: { lat: number; lng: number; altitude: number },
    durationMs: number,
  ): number {
    if (this.viewportAnimationFrame !== null) {
      cancelAnimationFrame(this.viewportAnimationFrame);
      this.viewportAnimationFrame = null;
    }
    // Concrete renderer entry points (buttons, marker clicks and fitCountry)
    // can bypass MapContainer's facade token. Give every one its own promise so
    // a superseding local command resolves the older caller as interrupted.
    this.resolveViewportSettled?.(false);
    this.viewportSettledPromise = new Promise((resolve) => {
      this.resolveViewportSettled = resolve;
    });
    const generation = ++this.viewportMovementGeneration;
    // OrbitControls updates auto-rotation in the same frame loop as globe.gl's
    // camera tween. Preserve its state across the whole tracked movement so it
    // cannot pull the camera away from the exact target before settlement is
    // observed. A superseding movement keeps the original pre-move state.
    if (this.controls && this.viewportAutoRotateBeforeMove === null) {
      this.viewportAutoRotateBeforeMove = this.controls.autoRotate;
      this.controls.autoRotate = false;
    }
    this.viewportTarget = target;
    this.viewportSettleDeadline = Date.now() + 15_000;
    if (this.viewportSettleTimer) clearTimeout(this.viewportSettleTimer);
    this.viewportSettleTimer = setTimeout(
      () => this.trySettleViewportMovement(false, generation),
      durationMs + 50,
    );
    return generation;
  }

  private trySettleViewportMovement(
    finalMovementEvent = false,
    generation = this.viewportMovementGeneration,
  ): void {
    if (generation !== this.viewportMovementGeneration) return;
    if (this.destroyed) {
      this.settleViewportMovement(false, generation);
      return;
    }
    const target = this.viewportTarget;
    const pov = this.globe?.pointOfView();
    const longitudeDelta = target && pov
      ? Math.abs((((pov.lng - target.lng) + 540) % 360) - 180)
      : Number.POSITIVE_INFINITY;
    const atTarget = Boolean(!this.renderPaused && !document.hidden && target && pov
      && Math.abs(pov.lat - target.lat) <= 0.0001
      && longitudeDelta <= 0.0001
      && Math.abs(pov.altitude - target.altitude) <= 0.001);
    if (atTarget) {
      // The settle timer can find the camera inside the tolerance while the
      // tween's last frame is still pending. Settling cancels that frame, so
      // write the target here or the camera stays short of it.
      this.globe!.pointOfView(target!, 0);
      this.settleViewportMovement(true, generation);
      return;
    }
    if (finalMovementEvent) {
      this.settleViewportMovement(false, generation);
      return;
    }
    if (Date.now() >= this.viewportSettleDeadline) {
      this.settleViewportMovement(false, generation);
      return;
    }
    // globe.gl animations are driven by requestAnimationFrame, which can pause
    // in background tabs even as timers run. Keep polling instead of claiming
    // visual completion from elapsed wall-clock time alone.
    this.viewportSettleTimer = setTimeout(
      () => this.trySettleViewportMovement(false, generation),
      100,
    );
  }

  private settleViewportMovement(
    completed: boolean,
    generation = this.viewportMovementGeneration,
  ): void {
    if (generation !== this.viewportMovementGeneration) return;
    if (this.viewportAnimationFrame !== null) {
      cancelAnimationFrame(this.viewportAnimationFrame);
      this.viewportAnimationFrame = null;
    }
    if (this.viewportSettleTimer) {
      clearTimeout(this.viewportSettleTimer);
      this.viewportSettleTimer = null;
    }
    this.viewportTarget = null;
    this.viewportSettleDeadline = 0;
    this.viewportMovementGeneration++;
    const resolve = this.resolveViewportSettled;
    this.resolveViewportSettled = null;
    resolve?.(completed);
    if (!this.destroyed && this.viewportAutoRotateBeforeMove !== null) {
      if (this.renderPaused && this.controlsAutoRotateBeforePause !== null) {
        // Keep the renderer paused now, but let setRenderPaused(false) restore
        // the state that existed before the programmatic movement.
        this.controlsAutoRotateBeforePause = this.viewportAutoRotateBeforeMove;
      } else if (this.controls) {
        this.controls.autoRotate = this.viewportAutoRotateBeforeMove && !this.autoRotateHeld;
      }
    }
    this.viewportAutoRotateBeforeMove = null;
    if (!this.destroyed && this.globe) {
      this.reselectMarkersForViewport();
      this.onStateChangeCb?.(this.getState());
    }
  }

  public whenViewportSettled(): Promise<boolean> {
    return this.viewportSettledPromise;
  }

  private moveViewport(
    target: { lat: number; lng: number; altitude: number },
    durationMs = SET_CENTER_ROTATION_MS,
  ): void {
    if (!this.globe) return;
    target = { ...target, altitude: Math.max(target.altitude, this.capAltitude()) };
    this.wakeGlobe();
    const controls = this.controls;
    if (controls) {
      const autoRotate = controls.autoRotate;
      const enableDamping = controls.enableDamping;
      controls.autoRotate = false;
      controls.enableDamping = false;
      try {
        controls.update();
      } finally {
        controls.autoRotate = autoRotate;
        controls.enableDamping = enableDamping;
      }
    }
    const generation = this.markViewportMoving(target, durationMs);
    const start = this.globe.pointOfView();
    while (start.lng - target.lng > 180) start.lng -= 360;
    while (start.lng - target.lng < -180) start.lng += 360;
    const startedAt = performance.now();
    const animate = () => {
      if (generation !== this.viewportMovementGeneration || this.destroyed || !this.globe) return;
      this.viewportAnimationFrame = null;
      if (!this.renderPaused && !document.hidden) {
        const progress = durationMs <= 0 ? 1 : Math.min(1, (performance.now() - startedAt) / durationMs);
        const eased = progress < 0.5 ? 4 * progress ** 3 : 1 - (-2 * progress + 2) ** 3 / 2;
        this.globe.pointOfView(progress === 1 ? target : {
          lat: start.lat + (target.lat - start.lat) * eased,
          lng: start.lng + (target.lng - start.lng) * eased,
          altitude: Math.max(this.capAltitude(), start.altitude + (target.altitude - start.altitude) * eased),
        }, 0);
        if (progress === 1) {
          this.trySettleViewportMovement(false, generation);
          return;
        }
      }
      this.viewportAnimationFrame = requestAnimationFrame(animate);
    };
    animate();
  }

  public setView(view: MapView, zoom?: number): void {
    this.currentView = view;
    if (!this.globe) return;
    this.wakeGlobe();
    const preset = GlobeMap.VIEW_POVS[view] ?? GlobeMap.VIEW_POVS.global;
    const altitude = zoom === undefined ? preset.altitude : mapZoomToGlobeAltitude(zoom);
    // Programmatic moves emit no controls 'end' event, so publish state and
    // re-select markers once the transition has landed on the new POV.
    this.moveViewport({ lat: preset.lat, lng: preset.lng, altitude });
  }

  public setCenter(lat: number, lon: number, zoom?: number, durationMs = SET_CENTER_ROTATION_MS): void {
    if (!this.globe) return;
    this.wakeGlobe();
    const altitude = zoom === undefined ? 1.2 : mapZoomToGlobeAltitude(zoom);
    this.moveViewport({ lat, lng: lon, altitude }, durationMs);
  }

  /** The point of view that draws (lat, lon) `offset` pixels from the canvas centre at `zoom`. */
  public centerForOffset(lat: number, lon: number, zoom: number, offset: ScreenOffset): { lat: number; lon: number } {
    const camera = this.globe?.camera() as { fov?: number } | undefined;
    return globeCenterForOffset(lat, lon, mapZoomToGlobeAltitude(Math.min(zoom, this.zoomCap ?? Infinity)), camera?.fov ?? 50, this.getDrawingRect()?.height ?? this.container.clientHeight, offset);
  }

  private capAltitude(): number {
    return this.zoomCap == null ? 0 : mapZoomToGlobeAltitude(this.zoomCap);
  }

  /**
   * Caps how far the globe zooms in, or lifts the cap with null. The cap never goes past the zoom the
   * texture holds, and a camera already closer is pulled back to it.
   */
  public setZoomCap(max: number | null): void {
    this.zoomCap = max === null ? null : Math.min(max, GLOBE_TEXTURE_MAX_ZOOM);
    if (!this.globe || !this.controls) return;
    const minAltitude = this.zoomCap === null ? 0.01 : mapZoomToGlobeAltitude(this.zoomCap);
    this.controls.minDistance = 100 * (1 + minAltitude);
    if (this.viewportTarget) this.viewportTarget.altitude = Math.max(this.viewportTarget.altitude, minAltitude);
    const pov = this.globe.pointOfView();
    if (pov && pov.altitude < minAltitude) this.globe.pointOfView({ ...pov, altitude: minAltitude }, 0);
  }

  /** The canvas at the size the globe last drew; its CSS stretches it to a resized container before the renderer catches up. */
  public getDrawingRect(): DOMRect | null {
    if (!this.globe) return null;
    const renderer = this.globe.renderer();
    const canvas = renderer.domElement;
    const ratio = renderer.getPixelRatio() || 1;
    const { left, top } = canvas.getBoundingClientRect();
    return new DOMRect(left, top, canvas.width / ratio, canvas.height / ratio);
  }

  /** Where (lat, lon) is drawn in client coordinates, or null when it faces away from the camera. */
  public projectToClient(lat: number, lon: number): { x: number; y: number } | null {
    if (!this.globe) return null;
    const pov = this.globe.pointOfView();
    if (!isOnVisibleHemisphere(lat, lon, pov.lat, pov.lng, pov.altitude ?? 0)) return null;
    const point = this.globe.getScreenCoords(lat, lon, 0);
    const rect = this.globe.renderer().domElement.getBoundingClientRect();
    return { x: rect.left + point.x, y: rect.top + point.y };
  }

  public getCenter(): { lat: number; lon: number } | null {
    if (!this.globe) return null;
    const pov = this.globe.pointOfView();
    return pov ? { lat: pov.lat, lon: pov.lng } : null;
  }

  public getBbox(): string | null {
    if (!this.globe) return null;
    const pov = this.globe.pointOfView();
    if (!pov) return null;
    const alt = pov.altitude ?? 2.0;
    const R = Math.min(90, Math.max(5, alt * 30));
    const south = Math.max(-90, pov.lat - R);
    const north = Math.min(90, pov.lat + R);
    const west = Math.max(-180, pov.lng - R);
    const east = Math.min(180, pov.lng + R);
    return `${west.toFixed(4)},${south.toFixed(4)},${east.toFixed(4)},${north.toFixed(4)}`;
  }

  // ─── Resize ────────────────────────────────────────────────────────────────

  public resize(): void {
    if (!this.globe || this.destroyed) return;
    this.wakeGlobe();
    this.applyRenderQuality(undefined, this.container.clientWidth, this.container.clientHeight);
  }

  // ─── State API ────────────────────────────────────────────────────────────

  public getState(): MapContainerState {
    const altitude = this.globe?.pointOfView()?.altitude;
    return {
      zoom: globeAltitudeToMapZoom(altitude),
      pan: { x: 0, y: 0 },
      view: this.currentView,
      layers: this.layers,
      timeRange: this.timeRange,
    };
  }

  public setTimeRange(range: TimeRange): void {
    this.timeRange = range;
    this.onTimeRangeChangeCb?.(range);
    this.updateTimeSliderButtons();
    this.flushMarkers();
    if (this.layers.natural) this.flushPaths();
    if (this.layers.satellites || this.layers.natural) this.flushPolygons();
  }

  public getTimeRange(): TimeRange {
    return this.timeRange;
  }

  // ─── Callback setters ─────────────────────────────────────────────────────

  public setOnNewsClick(callback: (item: Pick<NewsLocationInput, 'article' | 'title'>) => void): void {
    this.onNewsClick = callback;
  }

  public setOnHotspotClick(cb: (h: Hotspot) => void): void {
    this.onHotspotClickCb = cb;
  }

  public setOnCountryClick(cb: (c: CountryClickPayload) => void): void {
    this.onCountryClickCb = cb;
  }

  public setOnMapContextMenu(cb: (payload: { lat: number; lon: number; screenX: number; screenY: number }) => void): void {
    this.onMapContextMenuCb = cb;
  }

  // ─── No-op stubs (keep MapContainer happy) ────────────────────────────────
  public render(): void { this.resize(); }
  public setIsResizing(isResizing: boolean): void {
    // After drag-resize or fullscreen transition completes, re-sync dimensions
    if (!isResizing) this.resize();
  }
  public setZoom(zoom: number): void {
    if (!this.globe) return;
    const pov = this.globe.pointOfView();
    if (!pov) return;
    this.moveViewport({
      lat: pov.lat,
      lng: pov.lng,
      altitude: mapZoomToGlobeAltitude(zoom),
    });
  }
  /** Stops the idle spin while a caller keeps a point in view; releasing it resumes the spin. */
  public holdAutoRotate(held: boolean): void {
    if (this.autoRotateHeld === held) return;
    this.autoRotateHeld = held;
    if (!this.controls || this.renderPaused || this.viewportAutoRotateBeforeMove !== null) return;
    this.controls.autoRotate = !held && !isDesktopRuntime();
  }

  public setRenderPaused(paused: boolean): void {
    if (this.renderPaused === paused) return;
    this.renderPaused = paused;

    if (paused) {
      if (this.flushTimer) { clearTimeout(this.flushTimer); this.flushTimer = null; }
      if (this.flushMaxTimer) { clearTimeout(this.flushMaxTimer); this.flushMaxTimer = null; }
      this.pendingFlushWhilePaused = true;
      if (this.autoRotateTimer) {
        clearTimeout(this.autoRotateTimer);
        this.autoRotateTimer = null;
      }
    }

    if (this.controls) {
      if (paused) {
        // A tracked movement temporarily forces autoRotate off. Preserve the
        // state that should exist after that movement, not the forced value,
        // so unpausing later restores the real pre-pause preference.
        this.controlsAutoRotateBeforePause = this.viewportAutoRotateBeforeMove
          ?? this.controls.autoRotate;
        this.controlsDampingBeforePause = this.controls.enableDamping;
        this.controls.autoRotate = false;
        this.controls.enableDamping = false;
      } else {
        if (this.controlsAutoRotateBeforePause !== null) {
          this.controls.autoRotate = this.controlsAutoRotateBeforePause && !this.autoRotateHeld;
        }
        if (this.controlsDampingBeforePause !== null) {
          this.controls.enableDamping = this.controlsDampingBeforePause;
        }
        this.controlsAutoRotateBeforePause = null;
        this.controlsDampingBeforePause = null;
      }
    }

    if (!paused && this.pendingFlushWhilePaused) {
      this.pendingFlushWhilePaused = false;
      this.flushMarkers();
    }
  }
  public updateHotspotActivity(_news: any[]): void {}
  public updateMilitaryForEscalation(_f: any[], _v: any[]): void {}
  public getHotspotDynamicScore(_id: string) { return undefined; }
  public getHotspotLevels() { return {} as Record<string, string>; }
  public setHotspotLevels(_l: Record<string, string>): void {}
  public initEscalationGetters(): void {}
  public highlightAssets(_assets: any): void {}
  public setOnLayerChange(cb: (layer: keyof MapLayers, enabled: boolean, source: 'user' | 'programmatic') => void): void {
    this.onLayerChangeCb = cb;
    if (this.pendingPremiumLayerChanges.size === 0) return;
    const pending = [...this.pendingPremiumLayerChanges];
    this.pendingPremiumLayerChanges.clear();
    for (const layer of pending) cb(layer, false, 'programmatic');
  }
  public setOnTimeRangeChange(_cb: any): void {}
  public hideLayerToggle(layer: keyof MapLayers): void {
    const toggle = this.layerTogglesEl?.querySelector(`.layer-toggle[data-layer="${layer}"]`);
    toggle?.closest('.layer-toggle-row')?.remove();
    toggle?.remove();
  }
  public setLayerLoading(layer: keyof MapLayers, loading: boolean): void {
    this.layerTogglesEl?.querySelector(`.layer-toggle[data-layer="${layer}"]`)?.classList.toggle('loading', loading);
  }
  public setLayerReady(layer: keyof MapLayers, hasData: boolean): void {
    this.layerTogglesEl?.querySelector(`.layer-toggle[data-layer="${layer}"]`)?.classList.toggle('no-data', !hasData);
  }
  public flashAssets(_type: string, _ids: string[]): void {}
  public flashLocation(lat: number, lon: number, durationMs = 2000): void {
    if (!this.globe || !this.initialized) return;
    const id = `flash-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    this.flashMarkers.push({ _kind: 'flash', id, _lat: lat, _lng: lon });
    this.flushMarkers();
    setTimeout(() => {
      this.flashMarkers = this.flashMarkers.filter(m => m.id !== id);
      this.flushMarkers();
    }, durationMs);
  }
  public triggerHotspotClick(_id: string): void {}
  public triggerConflictClick(_id: string): void {}
  public triggerBaseClick(_id: string): void {}
  public triggerPipelineClick(_id: string): void {}
  public triggerCableClick(_id: string): void {}
  public triggerDatacenterClick(_id: string): void {}
  public triggerNuclearClick(_id: string): void {}
  public triggerIrradiatorClick(_id: string): void {}
  // Rotate the globe so the chokepoint/waterway faces front, then open its popup
  // once it has settled at container centre. The wait is tied to setCenter()'s
  // rotation duration via SET_CENTER_ROTATION_MS so the two can't drift apart.
  //
  // MapContainer can replay a queued chokepoint deep-link right after construction,
  // before initGlobe() has built the globe (this.globe is still null then), so
  // defer until whenReady() rather than dropping the pan.
  public openChokepoint(id: string): void {
    const waterway = STRATEGIC_WATERWAYS.find(w => w.id === id || w.chokepointId === id);
    if (!waterway) return;
    const reveal = () => {
      if (this.destroyed || !this.globe) return;
      this.setCenter(waterway.lat, waterway.lon, 5);
      const rect = this.container.getBoundingClientRect();
      const x = rect.width / 2;
      const y = rect.height / 2;
      window.setTimeout(() => {
        if (this.destroyed || !this.popup) return;
        this.popup?.show({ type: 'waterway', data: waterway, x, y });
      }, SET_CENTER_ROTATION_MS);
    };
    if (this.globe) reveal();
    else void this.whenReady().then(reveal).catch(() => {});
  }
  public fitCountry(code: string): void {
    if (!this.globe) return;
    const bbox = getCountryMapBbox(code);
    if (!bbox) return;
    const [minLon, minLat, maxLon, maxLat] = bbox;
    const lat = (minLat + maxLat) / 2;
    const lng = (minLon + maxLon) / 2;
    const span = Math.max(maxLat - minLat, maxLon - minLon);
    // Map geographic span → altitude: large country (Russia ~170°) vs small (Luxembourg ~0.5°)
    const altitude = span > 60 ? 1.0 : span > 20 ? 0.7 : span > 8 ? 0.45 : span > 3 ? 0.25 : 0.12;
    this.moveViewport({ lat, lng, altitude }, 1200);
  }
  public highlightCountry(_code: string): void {}
  public clearCountryHighlight(): void {}
  public setEarthquakes(earthquakes: Earthquake[]): void {
    this.earthquakeMarkers = (earthquakes ?? [])
      .filter(e => e.location != null)
      .map(e => ({
        _kind: 'earthquake' as const,
        _lat: e.location!.latitude,
        _lng: e.location!.longitude,
        _time: parseTimestamp(e.occurredAt),
        id: e.id,
        place: e.place ?? '',
        magnitude: e.magnitude ?? 0,
      }));
    this.flushMarkers();
  }

  public setRadiationObservations(observations: RadiationObservation[]): void {
    this.radiationMarkers = (observations ?? []).map((observation) => ({
      _kind: 'radiation' as const,
      _lat: observation.lat,
      _lng: observation.lon,
      _time: parseTimestamp(observation.observedAt),
      id: observation.id,
      location: observation.location,
      country: observation.country,
      source: observation.source,
      contributingSources: observation.contributingSources,
      value: observation.value,
      unit: observation.unit,
      observedAt: observation.observedAt,
      freshness: observation.freshness,
      baselineValue: observation.baselineValue,
      delta: observation.delta,
      zScore: observation.zScore,
      severity: observation.severity,
      confidence: observation.confidence,
      corroborated: observation.corroborated,
      conflictingSources: observation.conflictingSources,
      convertedFromCpm: observation.convertedFromCpm,
      sourceCount: observation.sourceCount,
    }));
    this.flushMarkers();
  }

  public setImageryScenes(scenes: ImageryScene[]): void {
    // Parse each scene's GeoJSON once — the filter, marker, and polygon
    // passes previously re-parsed the identical string up to 3x per scene.
    const parsed = (scenes ?? []).flatMap(s => {
      try {
        const geom = JSON.parse(s.geometryGeojson) as { type?: string; coordinates?: number[][][] };
        if (geom?.type !== 'Polygon' || !geom.coordinates?.[0]?.[0]) return [];
        return [{ s, geom }];
      } catch { return []; }
    });
    this.imagerySceneMarkers = parsed.map(({ s, geom }) => {
      const coords = geom.coordinates![0] as number[][];
      const lats = coords.map(c => c[1] ?? 0);
      const lons = coords.map(c => c[0] ?? 0);
      const centerLat = (Math.min(...lats) + Math.max(...lats)) / 2;
      const centerLon = (Math.min(...lons) + Math.max(...lons)) / 2;
      return {
        _kind: 'imageryScene' as const,
        _lat: centerLat,
        _lng: centerLon,
        _time: parseTimestamp(s.datetime),
        satellite: s.satellite,
        datetime: s.datetime,
        resolutionM: s.resolutionM,
        mode: s.mode,
        previewUrl: s.previewUrl,
      };
    });
    this.imageryFootprintPolygons = parsed.map(({ s, geom }) => {
      return {
        coords: geom.coordinates as number[][][],
        name: `${s.satellite} ${s.datetime}`,
        _kind: 'imageryFootprint' as const,
        _time: parseTimestamp(s.datetime),
        satellite: s.satellite,
        datetime: s.datetime,
        resolutionM: s.resolutionM,
        mode: s.mode,
        previewUrl: s.previewUrl,
      };
    });
    if (this.layers.satellites) {
      this.flushMarkers();
      this.flushPolygons();
    }
  }

  private async fetchImageryForViewport(): Promise<void> {
    // The satellite pass lookup has the globe on its point; the scenes already drawn stay.
    if (this.destroyed || holdsViewportRequests()) return;
    const center = this.getCenter();
    if (!center) return;
    if (this.lastImageryCenter) {
      const dLat = Math.abs(center.lat - this.lastImageryCenter.lat);
      const dLon = Math.abs(center.lon - this.lastImageryCenter.lon);
      if (dLat < 2 && dLon < 2) return;
    }
    const R = 5;
    const south = Math.max(-90, center.lat - R);
    const north = Math.min(90, center.lat + R);
    const west = Math.max(-180, center.lon - R);
    const east = Math.min(180, center.lon + R);
    const bbox = `${west.toFixed(4)},${south.toFixed(4)},${east.toFixed(4)},${north.toFixed(4)}`;
    const thisVersion = ++this.imageryFetchVersion;
    try {
      const { fetchImageryScenes } = await import('@/services/imagery');
      const scenes = await fetchImageryScenes({ bbox, limit: 20 });
      if (thisVersion !== this.imageryFetchVersion) return;
      this.setImageryScenes(scenes);
      this.lastImageryCenter = { lat: center.lat, lon: center.lon };
    } catch { /* imagery is best-effort */ }
  }

  public setOutages(outages: InternetOutage[]): void {
    this.outageMarkers = (outages ?? []).filter(o => hasPlottableCoords(o.lat, o.lon)).map(o => ({
      _kind: 'outage' as const,
      _lat: o.lat,
      _lng: o.lon,
      _time: parseTimestamp(o.pubDate),
      _endTime: parseTimestamp(o.endDate),
      id: o.id,
      title: o.title ?? '',
      severity: o.severity ?? 'partial',
      country: o.country ?? '',
    }));
    this.flushMarkers();
  }

  public setTrafficAnomalies(anomalies: ProtoTrafficAnomaly[]): void {
    this.trafficAnomalyMarkers = (anomalies ?? [])
      .filter(a => hasPlottableCoords(a.latitude, a.longitude))
      .map(a => ({
        _kind: 'trafficAnomaly' as const,
        _lat: a.latitude,
        _lng: a.longitude,
        _time: parseTimestamp(a.startDate),
        _endTime: a.endDate ? parseTimestamp(a.endDate) : null,
        id: a.uuid || `ta-${a.locationCode}-${a.startDate}`,
        type: a.type || '',
        locationName: a.locationName || '',
      }));
    this.flushMarkers();
  }

  public setDdosLocations(hits: DdosLocationHit[], layer7Hits: DdosLocationHit[] = []): void {
    this.ddosMarkers = mergeDdosTargetLocations(hits, layer7Hits)
      .filter(h => hasPlottableCoords(h.latitude, h.longitude))
      .map(h => ({
        _kind: 'ddosHit' as const,
        _lat: h.latitude,
        _lng: h.longitude,
        id: `ddos-${h.countryCode}`,
        countryName: h.countryName || '',
        percentage: h.percentage || 0,
        layer3Percentage: h.layer3Percentage,
        layer7Percentage: h.layer7Percentage,
      }));
    this.flushMarkers();
  }

  public setAisData(disruptions: AisDisruptionEvent[], _density: AisDensityZone[]): void {
    // AisDensityZone requires a heatmap layer — render disruption events only
    this.aisMarkers = (disruptions ?? [])
      .filter(d => d.lat != null && d.lon != null)
      .map(d => ({
        _kind: 'aisDisruption' as const,
        _lat: d.lat,
        _lng: d.lon,
        id: d.id,
        name: d.name,
        type: d.type,
        severity: d.severity,
        description: d.description ?? '',
      }));
    this.flushMarkers();
  }
  public setReservoirLevels(reservoirs: ReservoirLevel[]): void {
    this.reservoirMarkers = reservoirs.map((reservoir) => ({
      _kind: 'reservoirLevel' as const, _lat: reservoir.lat, _lng: reservoir.lon, id: reservoir.id, reservoir,
    }));
    this.flushMarkers();
  }

  /** Rotate to a reservoir, then open its popup once it has settled at the container centre. */
  public openReservoir(reservoir: ReservoirLevel): void {
    const seq = ++this.reservoirRevealSeq;
    const current = () => seq === this.reservoirRevealSeq;
    const reveal = () => {
      if (this.destroyed || !this.globe || !current()) return;
      // An open marker tooltip's dismissal timer would also hide the popup we open.
      this.hideTooltip();
      this.setCenter(reservoir.lat, reservoir.lon, 5);
      const rect = this.container.getBoundingClientRect();
      const x = rect.width / 2;
      const y = rect.height / 2;
      // Settles false when a drag or a later camera command interrupts the turn.
      void this.whenViewportSettled().then((completed) => {
        if (!completed || this.destroyed || !this.popup || !current()) return;
        this.popup.show({ type: 'reservoirLevel', data: reservoir, x, y });
      });
    };
    if (this.globe) reveal();
    else void this.whenReady().then(reveal).catch(() => {});
  }

  public setUkmtoIncidents(incidents: UkmtoMapIncident[]): void {
    this.ukmtoMarkers = incidents.filter(item => item.location).map(item => ({
      _kind: 'ukmtoIncident', _lat: item.location!.latitude, _lng: item.location!.longitude,
      id: item.id, incident: item,
    }));
    this.flushMarkers();
  }
  public setCableActivity(advisories: CableAdvisory[], repairShips: RepairShip[]): void {
    this.cableAdvisoryMarkers = (advisories ?? [])
      .filter(a => a.lat != null && a.lon != null)
      .map(a => ({
        _kind: 'cableAdvisory' as const,
        _lat: a.lat,
        _lng: a.lon,
        _time: parseTimestamp(a.reported),
        id: a.id,
        cableId: a.cableId,
        title: a.title ?? '',
        severity: a.severity,
        impact: a.impact ?? '',
        repairEta: a.repairEta ?? '',
      }));
    this.repairShipMarkers = (repairShips ?? [])
      .filter(r => r.lat != null && r.lon != null)
      .map(r => ({
        _kind: 'repairShip' as const,
        _lat: r.lat,
        _lng: r.lon,
        id: r.id,
        name: r.name ?? '',
        status: r.status,
        eta: r.eta ?? '',
        operator: r.operator ?? '',
      }));
    this.cableFaultIds    = new Set((advisories ?? []).filter(a => a.severity === 'fault').map(a => a.cableId));
    this.cableDegradedIds = new Set((advisories ?? []).filter(a => a.severity === 'degraded').map(a => a.cableId));
    this.flushMarkers();
    this.flushPaths();
  }
  public setCableHealth(_m: any): void {}
  public setProtests(events: SocialUnrestEvent[]): void {
    this.protestMarkers = (events ?? []).filter(e => e.lat != null && e.lon != null).map(e => ({
      _kind: 'protest' as const,
      _lat: e.lat,
      _lng: e.lon,
      _time: parseTimestamp(e.time),
      id: e.id,
      title: e.title ?? '',
      eventType: e.eventType ?? 'protest',
      country: e.country ?? '',
      sourceUrls: e.sourceUrls,
    }));
    this.flushMarkers();
  }
  public setFlightDelays(delays: AirportDelayAlert[]): void {
    this.flightDelayMarkers = (delays ?? [])
      .filter(d => d.lat != null && d.lon != null && d.severity !== 'normal')
      .map(d => ({
        _kind: 'flightDelay' as const,
        _lat: d.lat,
        _lng: d.lon,
        _time: parseTimestamp(d.updatedAt),
        id: d.id,
        iata: d.iata,
        name: d.name,
        city: d.city,
        country: d.country,
        severity: d.severity,
        delayType: d.delayType,
        avgDelayMinutes: d.avgDelayMinutes,
        reason: d.reason ?? '',
      }));
    this.notamRingMarkers = (delays ?? [])
      .filter(d => d.lat != null && d.lon != null && d.delayType === 'closure')
      .map(d => ({
        _kind: 'notamRing' as const,
        _lat: d.lat,
        _lng: d.lon,
        _time: parseTimestamp(d.updatedAt),
        name: d.name || d.iata,
        reason: d.reason || 'Airspace closure',
      }));
    this.flushMarkers();
  }
  public setNewsLocations(data: NewsLocationInput[]): void {
    this.newsLocationMarkers = (data ?? [])
      .filter(d => d.lat != null && d.lon != null)
      .map((d, i) => ({
        _kind: 'newsLocation' as const,
        _lat: d.lat,
        _lng: d.lon,
        _time: parseTimestamp(d.timestamp),
        id: `news-${i}-${d.title.slice(0, 20)}`,
        news: d,
        article: d.article,
        title: d.title,
        threatLevel: d.threatLevel ?? 'info',
        ...(d.corroboration ? { corroboration: d.corroboration } : {}),
      }));
    this.flushMarkers();
  }
  public setPositiveEvents(_events: any[]): void {}
  public setKindnessData(_points: any[]): void {}
  public setChokepointData(data: GetChokepointStatusResponse | null): void {
    this.popup?.setChokepointData(data);
  }

  public setHappinessScores(_data: any): void {}
  public setSpeciesRecoveryZones(_zones: any[]): void {}
  public setRenewableInstallations(_installations: any[]): void {}
  public setCyberThreats(threats: CyberThreat[]): void {
    this.cyberMarkers = (threats ?? []).filter(t => hasPlottableCoords(t.lat, t.lon)).map(t => ({
      _kind: 'cyber' as const,
      _lat: t.lat!,
      _lng: t.lon!,
      _time: parseTimestamp(t.lastSeen ?? t.firstSeen),
      id: t.id,
      indicator: t.indicator ?? '',
      severity: t.severity ?? 'low',
      type: t.type ?? 'malware_host',
    }));
    this.flushMarkers();
  }
  public setCyberIncidents(incidents: CyberIncident[]): void {
    this.cyberIncidentMarkers = orderCyberIncidentsForDrawing(incidents).map(incident => ({
      _kind: 'cyberIncident' as const, _lat: incident.lat, _lng: incident.lon, _time: incident.lastReportedAt, id: incident.id, incident,
    }));
    this.flushMarkers();
  }
  public setIranEvents(events: IranEvent[]): void {
    this.iranMarkers = (events ?? []).filter(e => e.latitude != null && e.longitude != null).map(e => ({
      _kind: 'iran' as const,
      _lat: e.latitude,
      _lng: e.longitude,
      _time: parseTimestamp(e.timestamp),
      id: e.id,
      title: e.title ?? '',
      category: e.category ?? '',
      severity: e.severity ?? 'moderate',
      location: e.locationName ?? '',
    }));
    this.flushMarkers();
  }
  public setFires(fires: Array<{ lat: number; lon: number; brightness: number; region: string; [key: string]: any }>, feedCap: LayerFeedCap | null = null): void {
    this.layerFeedCaps = feedCap ? { fires: feedCap } : {};
    this.fireMarkers = (fires ?? []).filter(f => f.lat != null && f.lon != null).map(f => ({
      _kind: 'fire' as const,
      _lat: f.lat,
      _lng: f.lon,
      _time: parseTimestamp(f.detected_at ?? f.acq_date),
      id: (f.id as string | undefined) ?? `${f.lat},${f.lon}`,
      region: f.region ?? '',
      brightness: f.brightness ?? 330,
      detection: f,
    }));
    this.flushMarkers();
  }
  public setWebcams(markers: Array<WebcamEntry | WebcamCluster>): void {
    this.webcamMarkers = markers.map(m => {
      if ('count' in m) {
        return { _kind: 'webcam-cluster' as const, _lat: m.lat, _lng: m.lng, count: m.count, categories: m.categories || [] };
      }
      return { _kind: 'webcam' as const, _lat: m.lat, _lng: m.lng, webcamId: m.webcamId, title: m.title, category: m.category || 'other', country: m.country || '' };
    });
    this.flushMarkers();
  }
  public setUcdpEvents(events: UcdpGeoEvent[]): void {
    this.ucdpMarkers = (events ?? []).filter(e => e.latitude != null && e.longitude != null).map(e => ({
      _kind: 'ucdp' as const,
      _lat: e.latitude,
      _lng: e.longitude,
      id: e.id,
      sideA: e.side_a ?? '',
      sideB: e.side_b ?? '',
      deaths: e.deaths_best ?? 0,
      country: e.country ?? '',
    }));
    this.flushMarkers();
  }
  public setDisplacementFlows(flows: DisplacementFlow[]): void {
    this.displacementMarkers = (flows ?? [])
      .filter(f => f.originLat != null && f.originLon != null)
      .map(f => ({
        _kind: 'displacement' as const,
        _lat: f.originLat!,
        _lng: f.originLon!,
        id: `${f.originCode}-${f.asylumCode}`,
        origin: f.originName ?? f.originCode,
        asylum: f.asylumName ?? f.asylumCode,
        refugees: f.refugees ?? 0,
      }));
    this.flushMarkers();
  }
  public setCrossBorderArrivals(data: CrossBorderData): void {
    const points = [...data.points, ...(data.deaths ?? [])];
    const offsets = crossBorderMarkerOffsets(points);
    this.crossBorderMarkers = points.map(point => ({
      _kind: 'crossBorder', _lat: point.lat, _lng: point.lon, point, offset: offsets.get(point)!,
    }));
    this.flushMarkers();
  }
  public setClimateAnomalies(anomalies: ClimateAnomaly[]): void {
    this.climateMarkers = (anomalies ?? []).filter(a => a.lat != null && a.lon != null).map(a => ({
      _kind: 'climate' as const,
      _lat: a.lat,
      _lng: a.lon,
      id: `${a.zone}-${a.period}`,
      zone: a.zone ?? '',
      type: a.type ?? 'mixed',
      severity: a.severity ?? 'normal',
      tempDelta: a.tempDelta ?? 0,
    }));
    this.flushMarkers();
  }
  public setGpsJamming(hexes: GpsJamHex[]): void {
    this.gpsJamMarkers = (hexes ?? []).filter(h => h.lat != null && h.lon != null).map(h => ({
      _kind: 'gpsjam' as const,
      _lat: h.lat,
      _lng: h.lon,
      id: h.h3,
      level: h.level,
      pct: h.pct ?? 0,
    }));
    this.flushMarkers();
  }

  private static latLngAltToVec3(lat: number, lng: number, alt: number, vec3Ctor: any): any {
    const GLOBE_R = 100;
    const r = GLOBE_R * (1 + alt / 6371);
    const phi = (90 - lat) * (Math.PI / 180);
    const theta = (90 - lng) * (Math.PI / 180);
    const sinPhi = Math.sin(phi);
    return new vec3Ctor(
      r * sinPhi * Math.cos(theta),
      r * Math.cos(phi),
      r * sinPhi * Math.sin(theta),
    );
  }

  private async rebuildSatBeams(positions: SatellitePosition[]): Promise<void> {
    if (!this.globe || this.destroyed) return;
    const THREE = await import('three');
    if (!this.globe || this.destroyed) return;
    const scene = this.globe.scene();

    if (this.satBeamGroup) {
      scene.remove(this.satBeamGroup);
      this.satBeamGroup.traverse((child: any) => {
        if (child.geometry) child.geometry.dispose();
        if (child.material) child.material.dispose();
      });
    }
    this.satBeamGroup = new THREE.Group();
    this.satBeamGroup.name = 'satBeams';

    if (!this.layers.satellites || positions.length === 0) return;

    const colorMap: Record<string, number> = {
      CN: 0xff2020, RU: 0xff8800, US: 0x4488ff, EU: 0x44cc44,
      KR: 0xaa66ff, IN: 0xff66aa, TR: 0xff4466, OTHER: 0xccccff,
    };

    const RAY_COUNT = 6;
    const GLOBE_R = 100;
    const BEAM_HEIGHT = 25;
    const GROUND_SPREAD_RAD = 4.0;

    const allRayPositions: number[] = [];
    const allRayColors: number[] = [];
    const allConePositions: number[] = [];
    const allConeColors: number[] = [];

    const tmpColor = new THREE.Color();

    for (const s of positions) {
      const groundCenter = GlobeMap.latLngAltToVec3(s.lat, s.lng, 0, THREE.Vector3);
      const beamTop = new THREE.Vector3().copy(groundCenter).normalize().multiplyScalar(GLOBE_R + BEAM_HEIGHT);

      const hex = colorMap[s.country] ?? 0xccccff;
      tmpColor.setHex(hex);
      const r = tmpColor.r, g = tmpColor.g, b = tmpColor.b;

      const dir = new THREE.Vector3().copy(groundCenter).normalize().negate();
      const up = new THREE.Vector3(0, 1, 0);
      if (Math.abs(dir.dot(up)) > 0.99) up.set(1, 0, 0);
      const right = new THREE.Vector3().crossVectors(dir, up).normalize();
      const forward = new THREE.Vector3().crossVectors(right, dir).normalize();

      const groundPts: InstanceType<typeof THREE.Vector3>[] = [];
      for (let i = 0; i < RAY_COUNT; i++) {
        const angle = (i / RAY_COUNT) * Math.PI * 2;
        const gp = new THREE.Vector3()
          .copy(groundCenter)
          .addScaledVector(right, Math.cos(angle) * GROUND_SPREAD_RAD)
          .addScaledVector(forward, Math.sin(angle) * GROUND_SPREAD_RAD)
          .normalize().multiplyScalar(GLOBE_R);
        groundPts.push(gp);
        allRayPositions.push(beamTop.x, beamTop.y, beamTop.z, gp.x, gp.y, gp.z);
        allRayColors.push(r, g, b, r * 0.3, g * 0.3, b * 0.3);
      }

      for (let i = 0; i < RAY_COUNT; i++) {
        const next = (i + 1) % RAY_COUNT;
        const gi = groundPts[i]!;
        const gn = groundPts[next]!;
        allConePositions.push(
          beamTop.x, beamTop.y, beamTop.z,
          gi.x, gi.y, gi.z,
          gn.x, gn.y, gn.z,
        );
        allConeColors.push(r, g, b, r * 0.2, g * 0.2, b * 0.2, r * 0.2, g * 0.2, b * 0.2);
      }
    }

    if (allRayPositions.length > 0) {
      const rayGeo = new THREE.BufferGeometry();
      rayGeo.setAttribute('position', new THREE.Float32BufferAttribute(allRayPositions, 3));
      rayGeo.setAttribute('color', new THREE.Float32BufferAttribute(allRayColors, 3));
      const rayMat = new THREE.LineBasicMaterial({
        vertexColors: true, transparent: true, opacity: 0.55, depthWrite: false,
      });
      this.satBeamGroup.add(new THREE.LineSegments(rayGeo, rayMat));
    }

    if (allConePositions.length > 0) {
      const coneGeo = new THREE.BufferGeometry();
      coneGeo.setAttribute('position', new THREE.Float32BufferAttribute(allConePositions, 3));
      coneGeo.setAttribute('color', new THREE.Float32BufferAttribute(allConeColors, 3));
      const coneMat = new THREE.MeshBasicMaterial({
        vertexColors: true, transparent: true, opacity: 0.1,
        side: THREE.DoubleSide, depthWrite: false,
      });
      this.satBeamGroup.add(new THREE.Mesh(coneGeo, coneMat));
    }

    this.satBeamGroup.visible = !!this.layers.satellites;
    scene.add(this.satBeamGroup);
  }

  public setSatellites(input: SatellitePosition[]): void {
    const positions = orbitalLayerSatellites(input);
    this.satelliteMarkers = positions.map(s => ({
      _kind: 'satellite' as const,
      _lat: s.lat,
      _lng: s.lng,
      id: s.noradId,
      name: s.name,
      country: s.country,
      type: s.type,
      alt: s.alt,
      velocity: s.velocity,
      inclination: s.inclination,
    }));

    this.satelliteFootprintMarkers = positions.map(s => ({
      _kind: 'satFootprint' as const,
      _lat: s.lat,
      _lng: s.lng,
      country: s.country,
      noradId: s.noradId,
    }));

    this.satelliteTrailPaths = positions
      .filter(s => s.trail && s.trail.length > 1)
      .map(s => ({
        id: `orbit-${s.noradId}`,
        name: s.name,
        points: [[s.lng, s.lat, s.alt], ...s.trail],
        pathType: 'orbit' as const,
        status: 'active',
        country: s.country,
      }));

    void this.rebuildSatBeams(positions)?.catch((err) => {
      console.warn('[GlobeMap] rebuildSatBeams failed', err);
    });
    this.flushMarkers();
    this.flushPaths();
    this.refreshSatelliteCard();
  }
  public setTechEvents(events: Array<{ id: string; title: string; lat: number; lng: number; country: string; daysUntil: number; [key: string]: any }>): void {
    this.techMarkers = (events ?? []).filter(e => e.lat != null && e.lng != null).map(e => ({
      _kind: 'tech' as const,
      _lat: e.lat,
      _lng: e.lng,
      id: e.id,
      title: e.title ?? '',
      country: e.country ?? '',
      daysUntil: e.daysUntil ?? 0,
    }));
    this.flushMarkers();
  }
  public onHotspotClicked(cb: (h: Hotspot) => void): void { this.onHotspotClickCb = cb; }
  public onTimeRangeChanged(cb: (r: TimeRange) => void): void { this.onTimeRangeChangeCb = cb; }
  public onStateChanged(cb: (s: MapContainerState) => void): void { this.onStateChangeCb = cb; }

  private async applyEnhancedVisuals(): Promise<void> {
    if (!this.globe || this.destroyed) return;
    try {
      const THREE = await import('three');
      const scene = this.globe.scene();

      const oldMat = this.globe.globeMaterial();
      if (oldMat) {
        const stdMat = new THREE.MeshStandardMaterial({
          color: 0xffffff, roughness: 0.8, metalness: 0.1,
          emissive: new THREE.Color(0x0a1f2e), emissiveIntensity: 0.3,
        });
        if ((oldMat as any).map) stdMat.map = (oldMat as any).map;
        (this.globe as any).globeMaterial(stdMat);
      }

      this.cyanLight = new THREE.PointLight(0x00d4ff, 0.3);
      this.cyanLight.position.set(-10, -10, -10);
      scene.add(this.cyanLight);

      const outerGeo = new THREE.SphereGeometry(2.15, 24, 24);
      const outerMat = new THREE.MeshBasicMaterial({
        color: 0x00d4ff, side: THREE.BackSide, transparent: true, opacity: 0.15,
      });
      this.outerGlow = new THREE.Mesh(outerGeo, outerMat);
      scene.add(this.outerGlow);

      const innerGeo = new THREE.SphereGeometry(2.08, 24, 24);
      const innerMat = new THREE.MeshBasicMaterial({
        color: 0x00a8cc, side: THREE.BackSide, transparent: true, opacity: 0.1,
      });
      this.innerGlow = new THREE.Mesh(innerGeo, innerMat);
      scene.add(this.innerGlow);

      const starCount = 600;
      const starPositions = new Float32Array(starCount * 3);
      const starColors = new Float32Array(starCount * 3);
      for (let i = 0; i < starCount; i++) {
        const r = 50 + Math.random() * 50;
        const theta = Math.random() * Math.PI * 2;
        const phi = Math.acos(2 * Math.random() - 1);
        starPositions[i * 3] = r * Math.sin(phi) * Math.cos(theta);
        starPositions[i * 3 + 1] = r * Math.sin(phi) * Math.sin(theta);
        starPositions[i * 3 + 2] = r * Math.cos(phi);
        const brightness = 0.5 + Math.random() * 0.5;
        starColors[i * 3] = brightness;
        starColors[i * 3 + 1] = brightness;
        starColors[i * 3 + 2] = brightness;
      }
      const starGeo = new THREE.BufferGeometry();
      starGeo.setAttribute('position', new THREE.BufferAttribute(starPositions, 3));
      starGeo.setAttribute('color', new THREE.BufferAttribute(starColors, 3));
      const starMat = new THREE.PointsMaterial({ size: 0.1, vertexColors: true, transparent: true });
      this.starField = new THREE.Points(starGeo, starMat);
      scene.add(this.starField);

      this.startExtrasLoop();
    } catch { /* cosmetic — ignore */ }
  }

  private startExtrasLoop(): void {
    if (this.extrasAnimFrameId != null) return;
    const animateExtras = () => {
      if (this.destroyed) return;
      if (this.outerGlow) this.outerGlow.rotation.y += 0.0003;
      if (this.starField) this.starField.rotation.y += 0.00005;
      this.extrasAnimFrameId = requestAnimationFrame(animateExtras);
    };
    animateExtras();
  }

  private removeEnhancedVisuals(): void {
    if (!this.globe) return;
    if (this.extrasAnimFrameId != null) {
      cancelAnimationFrame(this.extrasAnimFrameId);
      this.extrasAnimFrameId = null;
    }
    const scene = this.globe.scene();
    for (const obj of [this.outerGlow, this.innerGlow, this.starField, this.cyanLight]) {
      if (!obj) continue;
      scene.remove(obj);
      if (obj.geometry) obj.geometry.dispose();
      if (obj.material) obj.material.dispose();
    }
    const mat = this.globe.globeMaterial();
    if (mat && (mat as any).isMeshStandardMaterial) {
      const texMap = (mat as any).map;
      mat.dispose();
      if (this.savedDefaultMaterial) {
        if (texMap) (this.savedDefaultMaterial as any).map = texMap;
        (this.globe as any).globeMaterial(this.savedDefaultMaterial);
      }
    }
    this.outerGlow = null;
    this.innerGlow = null;
    this.starField = null;
    this.cyanLight = null;
  }

  private applyVisualPreset(preset: GlobeVisualPreset): void {
    if (!this.globe || this.destroyed) return;
    if (preset === 'enhanced') {
      this.removeEnhancedVisuals();
      this.applyEnhancedVisuals();
    } else {
      this.removeEnhancedVisuals();
    }
  }

  // ─── Render quality & performance profile ────────────────────────────────

  private applyRenderQuality(scale?: GlobeRenderScale, width?: number, height?: number): void {
    if (!this.globe) return;
    try {
      const desktop = isDesktopRuntime();
      const pr = desktop
        ? Math.min(resolveGlobePixelRatio(scale ?? getGlobeRenderScale()), 1.25)
        : resolveGlobePixelRatio(scale ?? getGlobeRenderScale());
      const renderer = this.globe.renderer();
      renderer.setPixelRatio(pr);
      const w = (width ?? this.container.clientWidth) || window.innerWidth;
      const h = (height ?? this.container.clientHeight) || window.innerHeight;
      if (w > 0 && h > 0) this.globe.width(w).height(h);
    } catch { /* best-effort */ }
  }

  private applyPerformanceProfile(profile: GlobePerformanceProfile): void {
    if (!this.globe || !this.initialized || this.destroyed || this.webglLost) return;

    const prevPulse = this._pulseEnabled;
    this._pulseEnabled = !profile.disablePulseAnimations;

    if (profile.disableDashAnimations) {
      (this.globe as any).arcDashAnimateTime(0);
      (this.globe as any).pathDashAnimateTime(0);
    } else {
      (this.globe as any).arcDashAnimateTime(5000);
      (this.globe as any).pathDashAnimateTime((d: GlobePath) => {
        if (!d) return 5000;
        if (d.pathType === 'orbit') return 0;
        if (d.pathType === 'cable') return 0;
        return 5000;
      });
    }

    if (profile.disableAtmosphere) {
      this.globe.atmosphereAltitude(0);
      if (this.outerGlow) this.outerGlow.visible = false;
      if (this.innerGlow) this.innerGlow.visible = false;
    } else {
      this.globe.atmosphereAltitude(0.18);
      if (this.outerGlow) this.outerGlow.visible = true;
      if (this.innerGlow) this.innerGlow.visible = true;
    }

    if (prevPulse !== this._pulseEnabled) {
      this.flushMarkers();
    }
  }

  // ─── Idle rendering control ──────────────────────────────────────────────
  // globe.gl runs requestAnimationFrame at 60fps continuously.
  // Pause when idle to save CPU; resume on interaction or data change.

  private wakeGlobe(): void {
    if (this.destroyed || !this.globe) return;
    if (!this.isGlobeAnimating) {
      this.isGlobeAnimating = true;
      try { (this.globe as any).resumeAnimation?.(); } catch { /* best-effort */ }
    }
    this.scheduleIdlePause();
  }

  private scheduleIdlePause(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    // After 3 seconds of no interaction/data change, pause rendering
    this.idleTimer = setTimeout(() => {
      if (this.destroyed || !this.globe || this.renderPaused) return;
      // Don't pause if auto-rotate is active (user expects continuous spin)
      if (this.controls?.autoRotate || this.viewportTarget) return;
      this.isGlobeAnimating = false;
      try { (this.globe as any).pauseAnimation?.(); } catch { /* best-effort */ }
    }, 3000);
  }

  private setupVisibilityHandler(): void {
    this.visibilityHandler = () => {
      if (document.hidden) {
        if (this.isGlobeAnimating && this.globe) {
          this.isGlobeAnimating = false;
          try { (this.globe as any).pauseAnimation?.(); } catch { /* ignore */ }
        }
        if (this.extrasAnimFrameId != null) {
          cancelAnimationFrame(this.extrasAnimFrameId);
          this.extrasAnimFrameId = null;
        }
      } else {
        this.wakeGlobe();
        if (this.outerGlow && this.extrasAnimFrameId == null) {
          this.startExtrasLoop();
        }
      }
    };
    document.addEventListener('visibilitychange', this.visibilityHandler);
  }

  // ─── Destroy ──────────────────────────────────────────────────────────────

  public destroy(): void {
    this.unsubscribePipelineRoutes?.();
    this.unsubscribePipelineRoutes = null;
    this.pendingMarkerGestureCleanup?.();
    this.controlDisclosureCleanups.forEach(cleanup => cleanup());
    this.controlDisclosureCleanups = [];
    this.popup?.hide();
    this.popup = null;
    this.flightData.clear();
    this.vesselData.clear();
    this.clusterData.clear();
    this.container.removeEventListener('contextmenu', this.handleContextMenu);
    this.removeLongPress?.();
    this.removeLongPress = null;
    this.removeCountryClick?.();
    this.removeCountryClick = null;
    this.unsubscribeGlobeQuality?.();
    this.unsubscribeGlobeQuality = null;
    this.unsubscribeGlobeTexture?.();
    this.unsubscribeGlobeTexture = null;
    this.unsubscribeVisualPreset?.();
    this.unsubscribeVisualPreset = null;
    this.stopViewportResume?.();
    this.stopViewportResume = null;
    this.premiumLayerGate?.destroy();
    this.premiumLayerGate = null;
    this.pendingPremiumLayerChanges.clear();
    // Stop attributing INP events to a globe that is no longer mounted (#5368).
    setGlobeMarkerLoad(null);
    if (this.visibilityHandler) {
      document.removeEventListener('visibilitychange', this.visibilityHandler);
      this.visibilityHandler = null;
    }
    if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = null; }
    if (this.imageryFetchTimer) { clearTimeout(this.imageryFetchTimer); this.imageryFetchTimer = null; }
    this.imageryFetchVersion++;
    if (this.controlsStartHandler && this.controls) {
      this.controls.removeEventListener('start', this.controlsStartHandler);
      this.controlsStartHandler = null;
    }
    if (this.controlsEndHandler && this.controls) {
      this.controls.removeEventListener('end', this.controlsEndHandler);
      this.controlsEndHandler = null;
    }
    this.destroyed = true;
    this.settleViewportMovement(false);
    if (this.extrasAnimFrameId != null) {
      cancelAnimationFrame(this.extrasAnimFrameId);
      this.extrasAnimFrameId = null;
    }
    const scene = this.globe?.scene();
    if (this.satBeamGroup && scene) {
      scene.remove(this.satBeamGroup);
      this.satBeamGroup.traverse((child: any) => {
        if (child.geometry) child.geometry.dispose();
        if (child.material) child.material.dispose();
      });
      this.satBeamGroup = null;
    }
    for (const obj of [this.outerGlow, this.innerGlow, this.starField, this.cyanLight]) {
      if (!obj) continue;
      if (scene) scene.remove(obj);
      if (obj.geometry) obj.geometry.dispose();
      if (obj.material) obj.material.dispose();
    }
    if (this.globe) {
      const mat = this.globe.globeMaterial();
      if (mat && (mat as any).isMeshStandardMaterial) mat.dispose();
    }
    this.outerGlow = null;
    this.innerGlow = null;
    this.starField = null;
    this.cyanLight = null;
    if (this.flushTimer) { clearTimeout(this.flushTimer); this.flushTimer = null; }
    if (this.flushMaxTimer) { clearTimeout(this.flushMaxTimer); this.flushMaxTimer = null; }
    if (this.autoRotateTimer) clearTimeout(this.autoRotateTimer);
    this.reversedRingCache.clear();
    this.hideTooltip();
    if (this.satHoverStyle) { this.satHoverStyle.remove(); this.satHoverStyle = null; }
    this.controls = null;
    this.controlsAutoRotateBeforePause = null;
    this.controlsDampingBeforePause = null;
    this.viewportAutoRotateBeforeMove = null;
    this.layerTogglesEl = null;
    if (this.globe) {
      try { this.globe._destructor(); } catch { /* ignore */ }
      this.globe = null;
    }
    setTrustedHtml(this.container, trustedHtml('', "legacy direct innerHTML migration"));
    this.container.classList.remove('globe-mode');
    this.container.style.cssText = '';
  }
}

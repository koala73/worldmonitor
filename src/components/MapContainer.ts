/**
 * MapContainer - lightweight conditional map renderer
 * Paints a stable shell first, then lazy-loads the selected renderer.
 * Renders DeckGLMap (WebGL) on desktop, fallback to D3/SVG MapComponent on mobile.
 * Supports an optional 3D globe mode (globe.gl) selectable from Settings.
 */
import { isMobileDevice } from '@/utils';
import { capEarthquakesForMobile, capIranEventsForMobile } from '@/config/map-density-caps';
import type { UkmtoMapIncident } from '../../shared/ukmto-incidents';
import type { CyberIncident } from '../../shared/cyber-incidents';
import type { ListUkmtoIncidentsResponse } from '@/generated/client/worldmonitor/maritime/v1/service_client';
import './ukmto-incidents.css';
import { fillAisMapNotice, showsAisShips } from './ais-map-notice';
import { getAisSources, onAisSourcesChange } from '@/services/maritime/ais-sources';
import '../styles/reservoir-levels.css';
import type { ReservoirLevel } from '@/services/climate';
import { markLcpDebug } from '@/utils/lcp-debug';
import type { FocusFitBounds } from '@/utils/focus-map';
import { type FrameBounds, type OrbitalTarget, type PassTrack, type TrackPoint } from '@/services/orbital/track-geometry';
import { mercatorCenterForOffset, visibleMapArea, type ScreenOffset } from '@/utils/map-point-offset';
import {
  isLayerToggleAllowed,
  isLayerEntitled,
  sanitizeLockedLayers,
  sanitizeResilienceScoreForRenderer,
  shouldSanitizeLockedLayers,
  type RendererKind,
} from '@/config/map-layer-definitions';
import { isProTierResolved } from '@/services/widget-store';
import { t } from '@/services/i18n';
import type { MapComponent, MapComponentOptions } from './Map';
import type { DeckGLMap, DeckMapView, CountryClickPayload } from './DeckGLMap';
import type { GlobeMap } from './GlobeMap';
import type {
  MapLayers,
  Hotspot,
  NewsItem,
  NewsLocationMarker,
  InternetOutage,
  RelatedAsset,
  AssetType,
  AisDisruptionEvent,
  AisDensityZone,
  CableAdvisory,
  RepairShip,
  SocialUnrestEvent,
  MilitaryFlight,
  MilitaryVessel,
  MilitaryFlightCluster,
  MilitaryVesselCluster,
  NaturalEvent,
  UcdpGeoEvent,
  CyberThreat,
  CableHealthRecord,
} from '@/types';
import type { AirportDelayAlert, PositionSample } from '@/services/aviation';
import type { CrossBorderData, DisplacementEventsData, DisplacementFlow, InternalDisplacementData } from '@/services/displacement';
import type { Earthquake } from '@/services/earthquakes';
import type { ClimateAnomaly } from '@/services/climate';
import type { WeatherAlert } from '@/services/weather';
import type { CanadaRoadRecord } from '@/services/canada-roads';
import type { CanadaAlert } from '@/services/canada-alerts';
import type { PositiveGeoEvent } from '@/services/positive-events-geo';
import type { KindnessPoint } from '@/services/kindness-data';
import type { HappinessData } from '@/services/happiness-data';
import type { SpeciesRecovery } from '@/services/conservation-data';
import type { RenewableInstallation } from '@/services/renewable-installations';
import type { ResilienceRankingItem } from '@/services/resilience';
import type { RadiationObservation } from '@/services/radiation';
import type { GpsJamHex } from '@/services/gps-interference';
import type { SatellitePosition } from '@/services/satellites';
import type { IranEvent } from '@/services/conflict';
import type { ImageryScene } from '@/generated/server/worldmonitor/imagery/v1/service_server';
import type { WebcamEntry, WebcamCluster } from '@/generated/client/worldmonitor/webcam/v1/service_client';
import type { TrafficAnomaly as ProtoTrafficAnomaly, DdosLocationHit } from '@/generated/client/worldmonitor/infrastructure/v1/service_client';
import type { AcledConflictEvent } from '@/generated/client/worldmonitor/conflict/v1/service_client';
import type { DiseaseOutbreakItem } from '@/services/disease-outbreaks';
import type { GetChokepointStatusResponse } from '@/services/supply-chain';
import type { ChinaCorridorControlTower } from '../../shared/china-corridor-control-towers';
import { projectChinaCorridorOverlay } from './map/china-corridor-overlay';
import { AircraftEmergencyLayer } from './AircraftEmergencyLayer';
import { NotamAirspaceLayer } from './NotamAirspaceLayer';
import type { NotamAirspaceRestriction } from '@/services/notam-airspace';
import type { No2ActivitySnapshot } from '@/services/economic/no2-activity';
import type { ScenarioVisualState, ScenarioResult } from '@/config/scenario-templates';
import { getAuthState } from '@/services/auth-state';
import { hasPremiumAccess } from '@/services/panel-gating';
import { trackGateHit } from '@/services/analytics';

export type { ScenarioVisualState, ScenarioResult };

import type { TimeRange } from '@/utils/time-range';
import type { LayerFeedCap } from '@/utils/layer-truncation-badge';
export type { TimeRange } from '@/utils/time-range';
export type MapView = 'global' | 'america' | 'mena' | 'eu' | 'asia' | 'latam' | 'africa' | 'oceania';

type PendingCenter = { lat: number; lon: number; zoom?: number; actionToken?: number };
type PendingViewportAction =
  | { type: 'view'; view: MapView; zoom?: number; actionToken: number }
  | { type: 'zoom'; zoom: number; actionToken: number }
  | { type: 'center'; lat: number; lon: number; zoom?: number; actionToken: number }
  | {
    type: 'focus';
    /** Short arc, for the globe. */
    fit: FocusFitBounds;
    /** Inside [-180, 180], for the one-world flat renderers (DeckGL, SVG). */
    flatFit: FocusFitBounds;
    maxZoom: number;
    altitude: number;
    /** humanViewportInteractionToken when the fit was requested. */
    authority: number;
    actionToken: number;
    /** focusFitSeq when requested: a clear or a newer fit supersedes a queued one. */
    seq: number;
  };

/** Chosen countries (solid outline, fitted) and neighbours (lighter outline). */
export interface MapFocusOutline {
  chosen: readonly string[];
  neighbours: readonly string[];
}

// The bbox table and fit math load on the first focus fit, not with the map.
const loadFocusMap = () => import('@/utils/focus-map');

let mapLibreCssPromise: Promise<unknown> | null = null;

function afterFirstPaint(): Promise<void> {
  if (typeof window === 'undefined' || typeof window.requestAnimationFrame !== 'function') {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    window.requestAnimationFrame(() => {
      window.requestAnimationFrame(() => resolve());
    });
  });
}

function loadMapLibreCss(): Promise<unknown> {
  mapLibreCssPromise ??= import('maplibre-gl/dist/maplibre-gl.css');
  return mapLibreCssPromise;
}

// Protects the dashboard's first paint. The map embed (`chrome: false`) shows
// only the map, so it skips this delay. In a cross-site iframe Chrome also holds
// an idle callback requested after load until its timeout, so waiting there costs
// both.
const DECK_RENDERER_VISIBLE_IDLE_DELAY_MS = 3_500;
const DECK_RENDERER_IDLE_TIMEOUT_MS = 5_000;
const DECK_RENDERER_NO_OBSERVER_DELAY_MS = 4_500;
// Absolute upper bound for the demand gate when an IntersectionObserver is
// available: longer than VISIBLE_IDLE + IDLE_TIMEOUT so the visible-idle path
// wins for on-screen maps, but guarantees an off-screen / partially-visible /
// deferred-mounted map still loads instead of hanging on the shell forever.
const DECK_RENDERER_MAX_WAIT_MS = 12_000;

export interface MapContainerState {
  zoom: number;
  pan: { x: number; y: number };
  view: MapView;
  layers: MapLayers;
  timeRange: TimeRange;
}

export interface MapContainerOptions {
  chrome?: boolean;
  mapLibreWorkerUrl?: string;
  preferDesktopRenderer?: boolean;
  isFreeTierFallbackActive?: () => boolean;
}

export type ViewportTransitionFailureReason =
  | 'viewport_superseded'
  | 'renderer_changed'
  | 'viewport_interrupted';

export interface MapRendererSwitchResult {
  renderer: 'globe' | 'deck' | 'svg';
  mode: 'globe' | 'flat';
  fallback: boolean;
  /** Why the globe did not start, when it fell back. */
  error?: unknown;
}

export class ViewportTransitionError extends Error {
  public constructor(public readonly reason: ViewportTransitionFailureReason) {
    super(reason === 'viewport_superseded'
      ? 'Map viewport transition was superseded.'
      : reason === 'renderer_changed'
        ? 'Map renderer changed during the viewport transition.'
        : 'Map viewport transition was interrupted.');
    this.name = 'ViewportTransitionError';
  }
}

interface TechEventMarker {
  id: string;
  title: string;
  location: string;
  lat: number;
  lng: number;
  country: string;
  startDate: string;
  endDate: string;
  url: string | null;
  daysUntil: number;
}

type FireMarker = { lat: number; lon: number; brightness: number; frp: number; confidence: number; region: string; acq_date: string; daynight: string; detected_at?: number; satellite?: string; source?: string };
type CIIScore = { code: string; score: number; level: string };

/**
 * Unified map interface that delegates to either DeckGLMap or MapComponent
 * based on device capabilities
 */
/** A pass's swath is a few degrees wide, so the flat SVG map frames it at its deepest zoom. */
const SVG_ORBITAL_MAX_ZOOM = 5;

export class MapContainer {
  private container: HTMLElement;
  private isMobile: boolean;
  private readonly preferDesktopRenderer: boolean;
  private deckGLMap: DeckGLMap | null = null;
  private svgMap: MapComponent | null = null;
  private globeMap: GlobeMap | null = null;
  private autoRotateHeld = false;
  private zoomCap: number | null = null;
  private supplyChainPanel: import('@/components/SupplyChainPanel').SupplyChainPanel | null = null;
  private initialState: MapContainerState;
  private useDeckGL: boolean;
  private useGlobe: boolean;
  private readonly chrome: boolean;
  private mapControl: HTMLElement | null = null;
  private readonly mapLibreWorkerUrl: string | undefined;
  private readonly svgLayerToggleGuard: NonNullable<MapComponentOptions['canToggleLayer']>;
  private readonly isFreeTierFallbackActive: (() => boolean) | null;
  private isResizingInternal = false;
  private resizeObserver: ResizeObserver | null = null;
  private rendererDemandCleanup: (() => void) | null = null;
  private globeInitToken = 0;
  private globeInitError: unknown;
  private rendererInitToken = 0;
  private viewportActionToken = 0;
  private humanViewportInteractionToken = 0;
  private mapSurfaceGestureToken = 0;
  private surfacePointerStart: { x: number; y: number } | null = null;
  private readonly invalidateViewportAuthority = (): void => {
    this.markHumanViewportInteraction();
  };
  private readonly trackSurfacePointerDown = (event: PointerEvent): void => {
    this.surfacePointerStart = (event.target as Element | null)?.tagName === 'CANVAS'
      ? { x: event.clientX, y: event.clientY }
      : null;
  };
  private readonly trackSurfacePointerUp = (event: PointerEvent): void => {
    const start = this.surfacePointerStart;
    this.surfacePointerStart = null;
    if (start && Math.hypot(event.clientX - start.x, event.clientY - start.y) > 4) this.mapSurfaceGestureToken += 1;
  };
  private rendererReady = false;
  private rendererInitError: Error | null = null;
  private rendererReadyWaiters = new Set<{
    resolve: () => void;
    reject: (error: Error) => void;
  }>();
  private rendererDemandRequested = false;
  private releaseRendererDemand: (() => void) | null = null;
  private destroyed = false;
  private aisNotice: HTMLDivElement | null = null;
  private stopAisSourcesWatch: (() => void) | null = null;
  private pendingCenter: PendingCenter | null = null;
  private pendingViewportActions: PendingViewportAction[] = [];
  private focusOutline: MapFocusOutline | null = null;
  private orbitalTrack: PassTrack | null = null;
  private orbitalTrackMarker: TrackPoint | null = null;
  private orbitalTarget: OrbitalTarget | null = null;
  /** Bumped by fits, clears and chosen-country changes; stale fits drop themselves. */
  private focusFitSeq = 0;
  private pendingChokepointOpen: string | null = null;
  private pendingReservoirOpen: ReservoirLevel | null = null;
  private hiddenLayerToggles = new Set<keyof MapLayers>();
  private layerLoadingState = new Map<keyof MapLayers, boolean>();
  private layerReadyState = new Map<keyof MapLayers, boolean>();
  private cachedScenarioState: ScenarioVisualState | null | undefined;
  private escalationGettersRequested = false;

  // ─── Callback cache (survives map mode switches) ───────────────────────────
  private cachedOnStateChanged: ((state: MapContainerState) => void) | null = null;
  private cachedOnLayerChange: ((layer: keyof MapLayers, enabled: boolean, source: 'user' | 'programmatic') => void) | null = null;
  private cachedOnTimeRangeChanged: ((range: TimeRange) => void) | null = null;
  private cachedOnNewsClicked: ((item: Pick<NewsLocationMarker, 'article' | 'title'>) => void) | null = null;
  private cachedOnCountryClicked: ((country: CountryClickPayload) => void) | null = null;
  private cachedOnHotspotClicked: ((hotspot: Hotspot) => void) | null = null;
  private cachedOnAircraftPositionsUpdate: ((positions: PositionSample[]) => void) | null = null;
  private cachedOnMapContextMenu: ((payload: { lat: number; lon: number; screenX: number; screenY: number; countryCode?: string; countryName?: string }) => void) | null = null;
  private cachedOnChinaCorridorRendererCapabilityChange: ((supported: boolean) => void) | null = null;

  // ─── Data cache (survives map mode switches) ───────────────────────────────
  private cachedEarthquakes: Earthquake[] | null = null;
  private cachedConflictEvents: AcledConflictEvent[] | null = null;
  private cachedWeatherAlerts: WeatherAlert[] | null = null;
  private cachedCanadaRoads: CanadaRoadRecord[] | null = null;
  private cachedCanadaAlerts: CanadaAlert[] | null = null;
  private cachedOutages: InternetOutage[] | null = null;
  private cachedAisDisruptions: AisDisruptionEvent[] | null = null;
  private cachedUkmtoIncidents: UkmtoMapIncident[] | null = null;
  private cachedUkmtoSnapshot: ListUkmtoIncidentsResponse | null = null;
  private cachedAisDensity: AisDensityZone[] | null = null;
  private cachedCableAdvisories: CableAdvisory[] | null = null;
  private cachedRepairShips: RepairShip[] | null = null;
  private cachedCableHealth: Record<string, CableHealthRecord> | null = null;
  private cachedProtests: SocialUnrestEvent[] | null = null;
  private cachedFlightDelays: AirportDelayAlert[] | null = null;
  private cachedAircraftPositions: PositionSample[] | null = null;
  private cachedMilitaryFlights: MilitaryFlight[] | null = null;
  private cachedMilitaryFlightClusters: MilitaryFlightCluster[] | null = null;
  private cachedMilitaryVessels: MilitaryVessel[] | null = null;
  private cachedMilitaryVesselClusters: MilitaryVesselCluster[] | null = null;
  private cachedNaturalEvents: NaturalEvent[] | null = null;
  private cachedFires: FireMarker[] | null = null;
  private cachedFiresFeed: { sent: number; total: number } | undefined;
  private cachedTechEvents: TechEventMarker[] | null = null;
  private cachedUcdpEvents: UcdpGeoEvent[] | null = null;
  private cachedDisplacementFlows: DisplacementFlow[] | null = null;
  private cachedInternalDisplacement: InternalDisplacementData | null = null;
  private cachedCrossBorderArrivals: CrossBorderData | null = null;
  private cachedDisplacementEvents: DisplacementEventsData | null = null;
  private cachedClimateAnomalies: ClimateAnomaly[] | null = null;
  private cachedRadiationObservations: RadiationObservation[] | null = null;
  private cachedGpsJamming: GpsJamHex[] | null = null;
  private cachedSatellites: SatellitePosition[] | null = null;
  private cachedDiseaseOutbreaks: DiseaseOutbreakItem[] | null = null;
  private cachedCyberThreats: CyberThreat[] | null = null;
  private cachedCyberIncidents: CyberIncident[] | null = null;
  private cachedIranEvents: IranEvent[] | null = null;
  private cachedNewsLocations: NewsLocationMarker[] | null = null;
  private cachedPositiveEvents: PositiveGeoEvent[] | null = null;
  private cachedKindnessData: KindnessPoint[] | null = null;
  private cachedHappinessScores: HappinessData | null = null;
  private cachedCIIScores: CIIScore[] | null = null;
  private cachedResilienceRanking: ResilienceRankingItem[] | null = null;
  private cachedNo2Activity: No2ActivitySnapshot | null = null;
  private cachedReservoirLevels: ReservoirLevel[] | null = null;
  private cachedResilienceGreyedOut: ResilienceRankingItem[] = [];
  private cachedSpeciesRecovery: SpeciesRecovery[] | null = null;
  private cachedRenewableInstallations: RenewableInstallation[] | null = null;
  private cachedHotspotActivity: NewsItem[] | null = null;
  private cachedEscalationFlights: MilitaryFlight[] | null = null;
  private cachedEscalationVessels: MilitaryVessel[] | null = null;
  private cachedImageryScenes: ImageryScene[] | null = null;
  private cachedWebcams: Array<WebcamEntry | WebcamCluster> | null = null;
  private cachedTrafficAnomalies: ProtoTrafficAnomaly[] | null = null;
  private cachedDdosLocations: DdosLocationHit[] | null = null;
  private cachedDdosLayer7Locations: DdosLocationHit[] | null = null;
  private cachedChokepointData: GetChokepointStatusResponse | null | undefined;
  private cachedChinaCorridorSelection: ChinaCorridorControlTower | null = null;
  private emergencyLayer: AircraftEmergencyLayer;
  // DeckGL-only layer: the feed runs only while the DeckGL renderer is active.
  private notamAirspaceLayer: NotamAirspaceLayer;
  private cachedNotamAirspace: NotamAirspaceRestriction[] = [];

  constructor(container: HTMLElement, initialState: MapContainerState, preferGlobe = false, options: MapContainerOptions = {}) {
    this.container = container;
    this.emergencyLayer = new AircraftEmergencyLayer(container, markers => {
      if (this.useDeckGL) this.deckGLMap?.setAircraftEmergencies(markers);
      else this.svgMap?.setAircraftEmergencies(markers);
    });
    this.notamAirspaceLayer = new NotamAirspaceLayer(restrictions => {
      this.cachedNotamAirspace = restrictions;
      if (this.useDeckGL) this.deckGLMap?.setNotamAirspace(restrictions);
    });
    this.initialState = initialState;
    this.chrome = options.chrome ?? true;
    this.mapLibreWorkerUrl = options.mapLibreWorkerUrl;
    this.svgLayerToggleGuard = (layer, currentlyEnabled) => isLayerToggleAllowed(
      layer,
      currentlyEnabled === true,
      hasPremiumAccess(getAuthState()),
    );
    this.isFreeTierFallbackActive = options.isFreeTierFallbackActive ?? null;
    this.isMobile = isMobileDevice();
    this.preferDesktopRenderer = options.preferDesktopRenderer ?? false;
    this.useGlobe = preferGlobe && this.hasGlobeSupport();

    this.useDeckGL = !this.useGlobe && this.shouldUseDeckGL();

    // A WebMCP viewport action can wait for the UI and renderer to become
    // ready. Any direct map interaction during that wait owns the newer user
    // intent and must make the queued agent action stale before it can apply.
    this.container.addEventListener('pointerdown', this.invalidateViewportAuthority, { passive: true });
    this.container.addEventListener('wheel', this.invalidateViewportAuthority, { passive: true });
    this.container.addEventListener('touchstart', this.invalidateViewportAuthority, { passive: true });
    this.container.addEventListener('keydown', this.invalidateViewportAuthority);
    this.container.addEventListener('pointerdown', this.trackSurfacePointerDown, { passive: true });
    this.container.addEventListener('pointerup', this.trackSurfacePointerUp, { passive: true });
    this.container.addEventListener('pointercancel', this.trackSurfacePointerUp, { passive: true });

    if (this.initialState.layers) {
      const layers = sanitizeResilienceScoreForRenderer(this.initialState.layers, this.useDeckGL);
      if (layers !== this.initialState.layers) {
        this.initialState = { ...this.initialState, layers };
      }
    }

    // init() attaches the resize observer synchronously (before its first await),
    // so the constructor does not need to start it separately.
    void this.init();
  }

  private hasWebGLSupport(): boolean {
    try {
      const canvas = document.createElement('canvas');
      // deck.gl + maplibre rely on WebGL2 features in desktop mode.
      // Some Linux WebKitGTK builds expose only WebGL1, which can lead to
      // an empty/black render surface instead of a usable map.
      const gl2 = canvas.getContext('webgl2');
      if (!gl2) return false;
      const debugInfo = gl2.getExtension('WEBGL_debug_renderer_info');
      if (debugInfo) {
        const renderer = String(gl2.getParameter(debugInfo.UNMASKED_RENDERER_WEBGL) ?? '').toLowerCase();
        if (renderer.includes('swiftshader') || renderer.includes('llvmpipe') || renderer.includes('softpipe') || renderer.includes('software rasterizer')) {
          return false;
        }
      }
      return true;
    } catch {
      return false;
    }
  }

  private hasGlobeSupport(): boolean {
    try {
      const canvas = document.createElement('canvas');
      return !!(
        canvas.getContext('webgl2')
        || canvas.getContext('webgl')
        || canvas.getContext('experimental-webgl')
      );
    } catch {
      return false;
    }
  }

  private shouldUseDeckGL(): boolean {
    // Keep the default mobile path on the lightweight SVG renderer. High-end
    // phones can still request globe mode explicitly via the persisted mode,
    // but they should not pull Deck/MapLibre before first paint by default.
    if (this.isMobile && !this.preferDesktopRenderer) return false;
    if (!this.hasWebGLSupport()) return false;
    return true;
  }

  private getPendingRendererKind(): RendererKind {
    if (this.useGlobe) return 'globe';
    if (this.useDeckGL) return 'deck';
    return 'svg';
  }

  private showRendererShell(kind: RendererKind): void {
    markLcpDebug('wm:map:shell-shown', { kind });
    this.container.classList.remove('deckgl-mode', 'globe-mode', 'svg-mode');
    this.container.classList.add('map-renderer-shell');
    this.container.dataset.mapRendererPending = kind;
    this.container.setAttribute('aria-busy', 'true');
    this.container.textContent = '';
    const shell = document.createElement('div');
    shell.className = 'map-renderer-shell-surface';
    shell.setAttribute('aria-hidden', 'true');
    this.container.appendChild(shell);
  }

  private prepareRendererDom(modeClass: 'svg-mode' | 'deckgl-mode' | 'globe-mode'): void {
    this.rendererReady = false;
    this.container.classList.remove('map-renderer-shell', 'deckgl-mode', 'globe-mode', 'svg-mode');
    delete this.container.dataset.mapRendererPending;
    this.container.removeAttribute('aria-busy');
    this.container.textContent = '';
    this.container.classList.add(modeClass);
  }

  private sanitizeNonDeckLayers(): void {
    if (this.initialState.layers) {
      const layers = sanitizeResilienceScoreForRenderer(this.initialState.layers, false);
      if (layers !== this.initialState.layers) {
        this.initialState = { ...this.initialState, layers };
      }
    }
  }

  private isCurrentRendererInit(token: number): boolean {
    return !this.destroyed && token === this.rendererInitToken;
  }

  private hasActiveRenderer(): boolean {
    return Boolean(this.globeMap || this.deckGLMap || this.svgMap);
  }

  /** True while the last renderer initialization ended without any loaded renderer. */
  public hasRendererFailed(): boolean {
    return this.rendererInitError !== null && !this.hasActiveRenderer();
  }

  private isChokepointRendererReady(): boolean {
    return this.rendererReady && this.hasActiveRenderer();
  }

  private isViewportRendererReady(): boolean {
    return this.rendererReady && this.hasActiveRenderer();
  }

  private replayPendingViewportActions(): void {
    const pendingViewportActions = this.pendingViewportActions.splice(0);
    if (this.pendingCenter) {
      pendingViewportActions.push({
        type: 'center',
        ...this.pendingCenter,
        actionToken: this.pendingCenter.actionToken ?? -1,
      });
      this.pendingCenter = null;
    }
    pendingViewportActions.sort((left, right) => left.actionToken - right.actionToken);
    for (const action of pendingViewportActions) {
      if (action.type === 'view') this.applyView(action.view, action.zoom);
      else if (action.type === 'zoom') this.applyZoom(action.zoom);
      else if (action.type === 'focus') {
        // A viewport command queued after the fit supersedes it, as it does
        // before the fit is queued (setFocusScope's token check).
        if (
          action.actionToken === this.viewportActionToken
          && action.authority === this.humanViewportInteractionToken
          && action.seq === this.focusFitSeq
        ) this.applyFocusFit(action);
      } else this.applyCenter(action.lat, action.lon, action.zoom);
    }
  }

  private markRendererReady(token: number): void {
    // Renderer initialization can overlap a runtime mode switch. Only the
    // currently selected generation may publish readiness; otherwise an old
    // async renderer could wake callers that are waiting on its replacement.
    if (!this.isCurrentRendererInit(token)) return;
    this.rendererInitError = null;
    this.rendererReady = true;
    this.rendererDemandRequested = false;
    this.releaseRendererDemand = null;
    // Replay viewport commands before resolving readiness so callers waiting to
    // observe settlement attach to the transition that was actually started.
    this.replayPendingViewportActions();
    this.replayPendingChokepointOpen();
    this.replayPendingReservoirOpen();
    const waiters = Array.from(this.rendererReadyWaiters);
    this.rendererReadyWaiters.clear();
    for (const waiter of waiters) waiter.resolve();
  }

  private replayPendingChokepointOpen(): void {
    if (this.pendingChokepointOpen === null) return;
    const pendingChokepointOpen = this.pendingChokepointOpen;
    this.pendingChokepointOpen = null;
    this.showChokepoint(pendingChokepointOpen);
  }

  private replayPendingReservoirOpen(): void {
    if (this.pendingReservoirOpen === null) return;
    const pendingReservoirOpen = this.pendingReservoirOpen;
    this.pendingReservoirOpen = null;
    this.showReservoir(pendingReservoirOpen);
  }

  private startResizeObserver(): void {
    if (this.resizeObserver || typeof ResizeObserver === 'undefined') return;
    this.resizeObserver = new ResizeObserver(() => {
      if (this.isResizingInternal) return;
      this.resize();
    });
    this.resizeObserver.observe(this.container);
  }

  private waitForDeckRendererDemand(token: number): Promise<boolean> {
    if (typeof window === 'undefined') return Promise.resolve(true);
    if (this.rendererDemandRequested) {
      this.rendererDemandRequested = false;
      return Promise.resolve(true);
    }

    this.rendererDemandCleanup?.();
    this.rendererDemandCleanup = null;

    return new Promise((resolve) => {
      let resolved = false;
      let observer: IntersectionObserver | null = null;
      let visibleDelayId: number | null = null;
      let fallbackDelayId: number | null = null;
      let idleCallbackId: number | null = null;
      let idleFallbackDelayId: number | null = null;
      let cancelDemand: (() => void) | null = null;

      const clearVisibleDelay = (): void => {
        if (visibleDelayId !== null) {
          window.clearTimeout(visibleDelayId);
          visibleDelayId = null;
        }
        if (idleCallbackId !== null && typeof window.cancelIdleCallback === 'function') {
          window.cancelIdleCallback(idleCallbackId);
          idleCallbackId = null;
        }
        if (idleFallbackDelayId !== null) {
          window.clearTimeout(idleFallbackDelayId);
          idleFallbackDelayId = null;
        }
      };

      const cleanup = (): void => {
        clearVisibleDelay();
        if (fallbackDelayId !== null) {
          window.clearTimeout(fallbackDelayId);
          fallbackDelayId = null;
        }
        observer?.disconnect();
        observer = null;
        this.container.removeEventListener('pointerdown', finishFromSignal);
        this.container.removeEventListener('wheel', finishFromSignal);
        this.container.removeEventListener('touchstart', finishFromSignal);
        this.container.removeEventListener('keydown', finishFromSignal);
        if (this.rendererDemandCleanup === cancelDemand) this.rendererDemandCleanup = null;
        if (this.releaseRendererDemand === finishIfCurrent) this.releaseRendererDemand = null;
      };

      const settle = (shouldLoadDeck: boolean): void => {
        if (resolved) return;
        resolved = true;
        cleanup();
        resolve(shouldLoadDeck);
      };

      const finish = (): void => {
        this.rendererDemandRequested = false;
        markLcpDebug('wm:map:renderer-demand', { kind: 'deck' });
        settle(true);
      };

      const cancel = (): void => {
        settle(false);
      };

      const finishIfCurrent = (): void => {
        if (this.isCurrentRendererInit(token)) {
          finish();
        } else {
          cancel();
        }
      };

      function finishFromSignal(): void {
        finishIfCurrent();
      }

      const requestIdle = (): void => {
        if (idleCallbackId !== null || idleFallbackDelayId !== null) return;
        if (typeof window.requestIdleCallback === 'function') {
          idleCallbackId = window.requestIdleCallback(() => {
            idleCallbackId = null;
            finishIfCurrent();
          }, { timeout: DECK_RENDERER_IDLE_TIMEOUT_MS });
        } else {
          idleFallbackDelayId = window.setTimeout(() => {
            idleFallbackDelayId = null;
            finishIfCurrent();
          }, 1);
        }
      };

      const scheduleVisibleIdle = (): void => {
        if (visibleDelayId !== null || idleCallbackId !== null || idleFallbackDelayId !== null) return;
        visibleDelayId = window.setTimeout(() => {
          visibleDelayId = null;
          requestIdle();
        }, this.chrome ? DECK_RENDERER_VISIBLE_IDLE_DELAY_MS : 0);
      };

      cancelDemand = cancel;
      this.rendererDemandCleanup = cancelDemand;
      this.releaseRendererDemand = finishIfCurrent;
      this.container.addEventListener('pointerdown', finishFromSignal, { once: true, passive: true });
      this.container.addEventListener('wheel', finishFromSignal, { once: true, passive: true });
      this.container.addEventListener('touchstart', finishFromSignal, { once: true, passive: true });
      this.container.addEventListener('keydown', finishFromSignal, { once: true });

      const hasIntersectionObserver = typeof IntersectionObserver === 'function';

      // Absolute backstop so the renderer always loads even when the container
      // never reaches the visibility threshold and no interaction fires (e.g.
      // below-fold, only 1-14% visible, deferred-mount, or a hidden map panel).
      // With an IntersectionObserver the visible-idle path resolves first; this
      // longer timer is purely the safety net that prevents a permanent shell.
      fallbackDelayId = window.setTimeout(
        finishIfCurrent,
        hasIntersectionObserver ? DECK_RENDERER_MAX_WAIT_MS : DECK_RENDERER_NO_OBSERVER_DELAY_MS,
      );

      if (hasIntersectionObserver) {
        observer = new IntersectionObserver((entries) => {
          if (entries.some((entry) => entry.isIntersecting)) {
            scheduleVisibleIdle();
          } else {
            clearVisibleDelay();
          }
        }, { threshold: 0.15 });
        observer.observe(this.container);
      }
    });
  }

  private async initSvgMap(logMessage: string, token: number): Promise<void> {
    console.log(logMessage);
    markLcpDebug('wm:map:svg-init-start');
    this.useDeckGL = false;
    this.deckGLMap = null;
    this.sanitizeNonDeckLayers();
    const { MapComponent } = await import('./Map');
    if (!this.isCurrentRendererInit(token)) return;
    this.prepareRendererDom('svg-mode');
    // DeckGLMap mutates DOM early during construction. If initialization throws,
    // clear partial WebGL nodes before creating the SVG fallback.
    this.svgMap = new MapComponent(this.container, this.initialState, {
      chrome: this.chrome,
      isMobile: this.isMobile,
      canToggleLayer: this.svgLayerToggleGuard,
    });
    this.rehydrateActiveMap();
    this.markRendererReady(token);
    markLcpDebug('wm:map:svg-ready');
  }

  private async createGlobeMap(rendererToken: number): Promise<void> {
    const globeToken = ++this.globeInitToken;
    try {
      markLcpDebug('wm:map:globe-init-start');
      const { GlobeMap } = await import('./GlobeMap');
      if (!this.isCurrentRendererInit(rendererToken)) return;
      this.prepareRendererDom('globe-mode');
      this.globeMap = new GlobeMap(this.container, this.initialState, {
        onInitError: (error) => this.handleGlobeInitFailure(globeToken, error),
        chrome: this.chrome,
      });
      this.globeMap.holdAutoRotate(this.autoRotateHeld);
      this.rehydrateActiveMap();
      void this.globeMap.whenReady().then(() => {
        if (!this.isCurrentRendererInit(rendererToken) || !this.useGlobe) return;
        this.markRendererReady(rendererToken);
        markLcpDebug('wm:map:globe-ready');
      }).catch(() => {});
    } catch (error) {
      this.handleGlobeInitFailure(globeToken, error);
    }
  }

  private handleGlobeInitFailure(token: number, error: unknown): void {
    if (token !== this.globeInitToken || !this.useGlobe) return;
    console.warn('[MapContainer] Globe initialization failed, falling back to SVG map', error);
    this.globeInitError = error;
    this.globeMap?.destroy();
    this.globeMap = null;
    this.useGlobe = false;
    this.useDeckGL = false;
    const fallbackToken = ++this.rendererInitToken;
    this.showRendererShell('svg');
    void this.initSvgMap('[MapContainer] Initializing SVG map (globe fallback mode)', fallbackToken)
      .catch((error: unknown) => this.failSvgRendererInit(fallbackToken, error));
  }

  private handleDeckGLRuntimeFailure(token: number, error: unknown): void {
    if (token !== this.rendererInitToken || !this.useDeckGL) return;
    console.warn('[MapContainer] DeckGL runtime failure, falling back to SVG map', error);
    const snapshot = this.getState();
    const center = this.getCenter();
    this.initialState = snapshot;
    this.pendingCenter = center ? { ...center, zoom: snapshot.zoom } : null;
    try {
      this.deckGLMap?.destroy();
    } catch (destroyError) {
      console.warn('[MapContainer] DeckGL teardown failed during SVG fallback', destroyError);
    }
    this.deckGLMap = null;
    this.useDeckGL = false;
    const fallbackToken = ++this.rendererInitToken;
    this.showRendererShell('svg');
    void this.initSvgMap('[MapContainer] Initializing SVG map (DeckGL runtime fallback)', fallbackToken)
      .catch((error: unknown) => this.failSvgRendererInit(fallbackToken, error));
  }

  /**
   * The SVG map is the last renderer: when it cannot load (its chunk fetch
   * failed), show the unavailable state and settle readiness callers instead
   * of leaving the shell up and the rejection unhandled.
   */
  private failSvgRendererInit(token: number, error: unknown): void {
    if (!this.isCurrentRendererInit(token)) return;
    this.rendererInitError = error instanceof Error ? error : new Error(String(error));
    console.warn('[MapContainer] SVG map initialization failed', this.rendererInitError);
    try {
      this.svgMap?.destroy();
    } catch (destroyError) {
      console.warn('[MapContainer] Partial SVG teardown failed', destroyError);
    }
    this.svgMap = null;
    this.prepareRendererDom('svg-mode');
    this.container.textContent = t('common.unavailable');
    const waiters = Array.from(this.rendererReadyWaiters);
    this.rendererReadyWaiters.clear();
    for (const waiter of waiters) waiter.reject(this.rendererInitError);
  }

  private async createDeckGLMap(token: number): Promise<void> {
    console.log('[MapContainer] Initializing deck.gl map (desktop mode)');
    try {
      markLcpDebug('wm:map:deck-init-start');
      // The MapLibre stylesheet chunk and the DeckGL renderer chunk are
      // independent, and both are needed before the first map paint. Fetching
      // them together removes one serialized round trip from the critical path.
      const [, { DeckGLMap }] = await Promise.all([
        loadMapLibreCss(),
        import('./DeckGLMap'),
      ]);
      if (!this.isCurrentRendererInit(token)) return;
      this.prepareRendererDom('deckgl-mode');
      this.deckGLMap = new DeckGLMap(this.container, {
        ...this.initialState,
        view: this.initialState.view as DeckMapView,
      }, {
        chrome: this.chrome,
        // Mid-session MapLibre rebuilds (fallback basemap after WebGL loss)
        // can throw GPUInitializationError outside whenReady(); degrade to SVG.
        onFatalError: (error) => this.handleDeckGLRuntimeFailure(token, error),
        mapLibreWorkerUrl: this.mapLibreWorkerUrl,
      });
      this.rehydrateActiveMap();
      // DeckGLMap defers MapLibre construction behind an async init. Await it so
      // a WebGL/map-construction throw still reaches this catch and degrades to
      // SVG, instead of becoming an unhandled rejection behind a blank map.
      await this.deckGLMap.whenReady();
      if (!this.isCurrentRendererInit(token)) return;
      this.markRendererReady(token);
      markLcpDebug('wm:map:deck-ready');
    } catch (error) {
      if (!this.isCurrentRendererInit(token)) return;
      console.warn('[MapContainer] DeckGL initialization failed, falling back to SVG map', error);
      // Tear down the half-built deck map so its listeners, timers and WebGL
      // context do not leak; initSvgMap then nulls the reference and flips
      // useDeckGL off.
      this.deckGLMap?.destroy();
      await this.initSvgMap('[MapContainer] Initializing SVG map (DeckGL fallback mode)', token);
    }
  }

  private async init(): Promise<void> {
    const token = ++this.rendererInitToken;
    try {
      await this.initRenderer(token);
    } catch (error) {
      this.failSvgRendererInit(token, error);
    }
  }

  private async initRenderer(token: number): Promise<void> {
    this.rendererInitError = null;
    this.rendererReady = false;
    this.showRendererShell(this.getPendingRendererKind());
    this.startResizeObserver();
    // requestAnimationFrame is paused while the tab is hidden, so the heavy
    // renderer load deferred behind afterFirstPaint() intentionally waits until
    // the tab becomes visible — the lightweight shell is shown until then.
    await afterFirstPaint();
    if (!this.isCurrentRendererInit(token)) return;
    markLcpDebug('wm:map:after-first-paint');

    if (this.useGlobe) {
      console.log('[MapContainer] Initializing 3D globe (globe.gl mode)');
      await this.createGlobeMap(token);
    } else if (this.useDeckGL) {
      const shouldLoadDeck = await this.waitForDeckRendererDemand(token);
      if (!shouldLoadDeck || !this.isCurrentRendererInit(token)) return;
      await this.createDeckGLMap(token);
    } else {
      await this.initSvgMap('[MapContainer] Initializing SVG map (mobile/fallback mode)', token);
    }
  }

  /** Switch to 3D globe mode at runtime (called from Settings). */
  public switchToGlobe(): Promise<MapRendererSwitchResult> {
    if (!this.useGlobe) {
      const snapshot = this.getState();
      const center = this.getCenter();
      this.resizeObserver?.disconnect();
      this.resizeObserver = null;
      this.destroyFlatMap();
      this.globeInitError = undefined;
      this.useGlobe = true;
      this.useDeckGL = false;
      const layers = sanitizeResilienceScoreForRenderer(snapshot.layers, false);
      this.initialState = layers === snapshot.layers ? snapshot : { ...snapshot, layers };
      this.pendingCenter = center ? { ...center, zoom: snapshot.zoom } : null;
      void this.init();
    }
    return this.waitForRendererSwitch('globe');
  }

  /** Reload basemap style (called when map provider changes in Settings). */
  public reloadBasemap(): void {
    this.deckGLMap?.reloadBasemap();
  }

  /** Switch back to flat map at runtime (called from Settings). */
  public switchToFlat(): Promise<MapRendererSwitchResult> {
    if (this.useGlobe) {
      const snapshot = this.getState();
      const center = this.getCenter();
      this.resizeObserver?.disconnect();
      this.resizeObserver = null;
      this.globeInitToken++;
      this.globeMap?.destroy();
      this.globeMap = null;
      this.useGlobe = false;
      this.useDeckGL = this.shouldUseDeckGL();
      const layers = sanitizeResilienceScoreForRenderer(snapshot.layers, this.useDeckGL);
      this.initialState = layers === snapshot.layers ? snapshot : { ...snapshot, layers };
      this.pendingCenter = center
        ? {
            ...center,
            zoom: snapshot.zoom <= 1.05 && snapshot.view === 'global' ? 1.5 : snapshot.zoom,
          }
        : null;
      // Cancel any pending deck demand gate from a prior flat init before
      // re-initializing, mirroring destroyFlatMap(), so a stale gate can't abort
      // the new init during the afterFirstPaint() window.
      this.rendererDemandCleanup?.();
      this.rendererDemandCleanup = null;
      void this.init();
    }
    return this.waitForRendererSwitch('flat');
  }

  private rehydrateActiveMap(): void {
    // A renderer built while a lookup holds the zoom comes up held too; one built with no cap needs nothing.
    if (this.zoomCap != null) {
      if (this.useDeckGL) this.deckGLMap?.setZoomCap(this.zoomCap);
      if (this.useGlobe) this.globeMap?.setZoomCap(this.zoomCap);
    }
    // 1. Re-wire callbacks (through own public methods for adapter safety)
    if (this.cachedOnStateChanged) this.onStateChanged(this.cachedOnStateChanged);
    if (this.cachedOnLayerChange) this.setOnLayerChange(this.cachedOnLayerChange);
    if (this.cachedOnTimeRangeChanged) this.onTimeRangeChanged(this.cachedOnTimeRangeChanged);
    if (this.cachedOnCountryClicked) this.onCountryClicked(this.cachedOnCountryClicked);
    if (this.cachedOnNewsClicked) this.onNewsClicked(this.cachedOnNewsClicked);
    if (this.cachedOnHotspotClicked) this.onHotspotClicked(this.cachedOnHotspotClicked);
    if (this.cachedOnAircraftPositionsUpdate) this.setOnAircraftPositionsUpdate(this.cachedOnAircraftPositionsUpdate);
    if (this.cachedOnMapContextMenu) this.onMapContextMenu(this.cachedOnMapContextMenu);
    this.mountMapControl();
    if (this.escalationGettersRequested) this.applyEscalationGetters();

    // 2. Re-push all cached data
    if (this.cachedEarthquakes) this.setEarthquakes(this.cachedEarthquakes);
    if (this.cachedConflictEvents) this.setConflictEvents(this.cachedConflictEvents);
    if (this.cachedWeatherAlerts) this.setWeatherAlerts(this.cachedWeatherAlerts);
    if (this.cachedCanadaRoads) this.setCanadaRoads(this.cachedCanadaRoads);
    if (this.cachedCanadaAlerts) this.setCanadaAlerts(this.cachedCanadaAlerts);
    if (this.cachedOutages) this.setOutages(this.cachedOutages);
    if (this.cachedAisDisruptions != null && this.cachedAisDensity != null) this.setAisData(this.cachedAisDisruptions, this.cachedAisDensity);
    if (this.cachedUkmtoIncidents != null) this.setUkmtoIncidents(this.cachedUkmtoIncidents);
    if (this.cachedUkmtoSnapshot != null) this.renderUkmtoStatus();
    this.renderAisNotice();
    if (this.cachedCableAdvisories != null && this.cachedRepairShips != null) this.setCableActivity(this.cachedCableAdvisories, this.cachedRepairShips);
    if (this.cachedCableHealth) this.setCableHealth(this.cachedCableHealth);
    if (this.cachedProtests) this.setProtests(this.cachedProtests);
    if (this.cachedFlightDelays) this.setFlightDelays(this.cachedFlightDelays);
    if (this.cachedAircraftPositions) this.setAircraftPositions(this.cachedAircraftPositions);
    if (this.cachedMilitaryFlights) this.setMilitaryFlights(this.cachedMilitaryFlights, this.cachedMilitaryFlightClusters ?? []);
    this.emergencyLayer.setEnabled(!this.useGlobe && this.getState().layers.aircraftEmergencies === true);
    this.notamAirspaceLayer.setEnabled(this.useDeckGL && this.getState().layers.flights === true);
    if (this.useDeckGL && this.cachedNotamAirspace.length) this.deckGLMap?.setNotamAirspace(this.cachedNotamAirspace);
    if (this.cachedMilitaryVessels) this.setMilitaryVessels(this.cachedMilitaryVessels, this.cachedMilitaryVesselClusters ?? []);
    if (this.cachedNaturalEvents) this.setNaturalEvents(this.cachedNaturalEvents);
    if (this.cachedFires) this.setFires(this.cachedFires, this.cachedFiresFeed);
    if (this.cachedTechEvents) this.setTechEvents(this.cachedTechEvents);
    if (this.cachedUcdpEvents) this.setUcdpEvents(this.cachedUcdpEvents);
    if (this.cachedDisplacementFlows) this.setDisplacementFlows(this.cachedDisplacementFlows);
    if (this.cachedInternalDisplacement) this.setInternalDisplacement(this.cachedInternalDisplacement);
    if (this.cachedCrossBorderArrivals) this.setCrossBorderArrivals(this.cachedCrossBorderArrivals);
    if (this.cachedDisplacementEvents) this.setDisplacementEvents(this.cachedDisplacementEvents);
    if (this.cachedClimateAnomalies) this.setClimateAnomalies(this.cachedClimateAnomalies);
    if (this.cachedRadiationObservations) this.setRadiationObservations(this.cachedRadiationObservations);
    if (this.cachedGpsJamming) {
      void this.setGpsJamming(this.cachedGpsJamming).catch(err => {
        console.warn('[MapContainer] GPS jamming re-init failed:', (err as Error)?.message);
      });
    }
    if (this.cachedSatellites) this.setSatellites(this.cachedSatellites);
    if (this.cachedDiseaseOutbreaks) this.setDiseaseOutbreaks(this.cachedDiseaseOutbreaks);
    if (this.cachedCyberThreats) this.setCyberThreats(this.cachedCyberThreats);
    if (this.cachedCyberIncidents) this.setCyberIncidents(this.cachedCyberIncidents);
    if (this.cachedIranEvents) this.setIranEvents(this.cachedIranEvents);
    if (this.cachedNewsLocations) this.setNewsLocations(this.cachedNewsLocations);
    if (this.cachedPositiveEvents) this.setPositiveEvents(this.cachedPositiveEvents);
    if (this.cachedKindnessData) this.setKindnessData(this.cachedKindnessData);
    if (this.cachedHappinessScores) this.setHappinessScores(this.cachedHappinessScores);
    if (this.cachedCIIScores) this.setCIIScores(this.cachedCIIScores);
    if (this.cachedResilienceRanking) this.setResilienceRanking(this.cachedResilienceRanking, this.cachedResilienceGreyedOut);
    if (this.cachedNo2Activity) this.setNo2Activity(this.cachedNo2Activity);
    if (this.cachedReservoirLevels) this.setReservoirLevels(this.cachedReservoirLevels);
    if (this.cachedSpeciesRecovery) this.setSpeciesRecoveryZones(this.cachedSpeciesRecovery);
    if (this.cachedRenewableInstallations) this.setRenewableInstallations(this.cachedRenewableInstallations);
    if (this.cachedHotspotActivity) this.updateHotspotActivity(this.cachedHotspotActivity);
    if (this.cachedEscalationFlights && this.cachedEscalationVessels) this.updateMilitaryForEscalation(this.cachedEscalationFlights, this.cachedEscalationVessels);
    if (this.cachedImageryScenes) this.setImageryScenes(this.cachedImageryScenes);
    if (this.cachedTrafficAnomalies) this.setTrafficAnomalies(this.cachedTrafficAnomalies);
    if (this.cachedDdosLocations || this.cachedDdosLayer7Locations) {
      this.setDdosLocations(this.cachedDdosLocations ?? [], this.cachedDdosLayer7Locations ?? []);
    }
    if (this.cachedChokepointData !== undefined) this.setChokepointData(this.cachedChokepointData);
    if (this.cachedChinaCorridorSelection) {
      const supported = this.applyChinaCorridorSelection(this.cachedChinaCorridorSelection);
      this.cachedOnChinaCorridorRendererCapabilityChange?.(supported);
    }
    if (this.cachedWebcams) {
      if (this.useGlobe) this.globeMap?.setWebcams(this.cachedWebcams);
      else if (this.useDeckGL) this.deckGLMap?.setWebcams(this.cachedWebcams);
      else this.svgMap?.setWebcams(this.cachedWebcams);
    }
    for (const [layer, loading] of this.layerLoadingState) this.setLayerLoading(layer, loading);
    for (const [layer, hasData] of this.layerReadyState) this.setLayerReady(layer, hasData);
    if (this.cachedScenarioState !== undefined) this.applyScenarioState(this.cachedScenarioState);
    if (this.focusOutline) this.applyFocusOutline();
    if (this.orbitalTrack) this.applyOrbitalTrack();
    if (this.orbitalTarget) this.applyOrbitalTarget();
    for (const layer of this.hiddenLayerToggles) this.hideLayerToggle(layer);
  }

  private currentRendererSwitchResult(requested: 'globe' | 'flat'): MapRendererSwitchResult {
    const renderer = this.useGlobe ? 'globe' : this.useDeckGL ? 'deck' : 'svg';
    return {
      renderer,
      mode: this.useGlobe ? 'globe' : 'flat',
      fallback: requested === 'globe' ? !this.useGlobe : this.useGlobe,
      ...(requested === 'globe' && !this.useGlobe ? { error: this.globeInitError } : {}),
    };
  }

  private async waitForRendererSwitch(requested: 'globe' | 'flat'): Promise<MapRendererSwitchResult> {
    await this.whenRendererReady();
    return this.currentRendererSwitchResult(requested);
  }

  public isGlobeMode(): boolean {
    return this.useGlobe;
  }

  public isDeckGLActive(): boolean {
    return this.useDeckGL;
  }

  /** Resolves once the currently selected concrete renderer can accept commands. */
  public whenRendererReady(): Promise<void> {
    if (this.rendererReady && this.hasActiveRenderer()) return Promise.resolve();
    if (this.destroyed) return Promise.reject(new Error('Map renderer is no longer available.'));
    if (this.rendererInitError) return Promise.reject(this.rendererInitError);
    this.rendererDemandRequested = true;
    this.releaseRendererDemand?.();
    return new Promise((resolve, reject) => {
      this.rendererReadyWaiters.add({ resolve, reject });
    });
  }

  /** Snapshot direct user interaction so delayed agent work cannot overwrite it. */
  public getViewportAuthorityToken(): number {
    return this.humanViewportInteractionToken;
  }

  /** Counts drags across the map surface; taps and in-map control clicks leave it unchanged. */
  public getMapSurfaceGestureToken(): number {
    return this.mapSurfaceGestureToken;
  }

  private markHumanViewportInteraction(): void {
    this.humanViewportInteractionToken += 1;
  }

  /** The latest programmatic move's token. Renderer settling and auto-rotation do not change it. */
  public getViewportActionToken(): number {
    return this.viewportActionToken;
  }

  /** False once a later programmatic move (search, panel link, agent) has superseded the one that returned `viewportActionToken`. */
  public isViewportActionCurrent(viewportActionToken: number): boolean {
    return viewportActionToken === this.viewportActionToken;
  }

  /** Resolves after the current programmatic viewport transition is visible. */
  public async whenViewportSettled(viewportActionToken = this.viewportActionToken): Promise<void> {
    const rendererInitToken = this.rendererInitToken;
    await this.whenRendererReady();
    if (viewportActionToken !== this.viewportActionToken) {
      throw new ViewportTransitionError('viewport_superseded');
    }
    let completed = true;
    if (this.useGlobe) {
      completed = await this.globeMap?.whenViewportSettled() ?? false;
    } else if (this.useDeckGL) {
      completed = await this.deckGLMap?.whenViewportSettled() ?? false;
    }
    // SVG viewport mutations are synchronous.
    if (viewportActionToken !== this.viewportActionToken) {
      throw new ViewportTransitionError('viewport_superseded');
    }
    if (rendererInitToken !== this.rendererInitToken) {
      throw new ViewportTransitionError('renderer_changed');
    }
    if (!completed) {
      throw new ViewportTransitionError('viewport_interrupted');
    }
  }

  public supportsLiveConflictEvents(): boolean {
    return !this.useGlobe && !this.useDeckGL;
  }

  private destroyFlatMap(): void {
    this.rendererDemandCleanup?.();
    this.rendererDemandCleanup = null;
    this.deckGLMap?.destroy();
    this.deckGLMap = null;
    this.svgMap?.destroy();
    this.svgMap = null;
    this.container.textContent = '';
    this.container.classList.remove('deckgl-mode', 'svg-mode', 'map-renderer-shell');
    delete this.container.dataset.mapRendererPending;
    this.container.removeAttribute('aria-busy');
  }

  // ─── Unified public API - delegates to active map implementation ────────────

  public render(): void {
    if (this.useGlobe) { this.globeMap?.render(); return; }
    if (this.useDeckGL) { this.deckGLMap?.render(); } else { this.svgMap?.render(); }
  }

  public resize(): void {
    if (this.useGlobe) {
      this.globeMap?.resize();
      return;
    }
    if (this.useDeckGL) {
      this.deckGLMap?.resize();
    } else {
      this.svgMap?.resize();
    }
  }

  public setIsResizing(isResizing: boolean): void {
    this.isResizingInternal = isResizing;
    if (this.useGlobe) { this.globeMap?.setIsResizing(isResizing); return; }
    if (this.useDeckGL) { this.deckGLMap?.setIsResizing(isResizing); } else { this.svgMap?.setIsResizing(isResizing); }
  }

  public setView(view: MapView, zoom?: number): number {
    const viewportActionToken = ++this.viewportActionToken;
    this.initialState = zoom == null
      ? { ...this.initialState, view }
      : { ...this.initialState, view, zoom };
    if (!this.isViewportRendererReady()) {
      this.pendingViewportActions.push({ type: 'view', view, zoom, actionToken: viewportActionToken });
      this.pendingReservoirOpen = null; // a newer destination; the reservoir replays last and would override it
      return viewportActionToken;
    }
    this.applyView(view, zoom);
    return viewportActionToken;
  }

  private applyView(view: MapView, zoom?: number): void {
    if (this.useGlobe) { this.globeMap?.setView(view, zoom); return; }
    if (this.useDeckGL) { this.deckGLMap?.setView(view as DeckMapView, zoom); } else { this.svgMap?.setView(view, zoom); }
  }

  public setZoom(zoom: number): void {
    const viewportActionToken = ++this.viewportActionToken;
    this.initialState = { ...this.initialState, zoom };
    if (!this.isViewportRendererReady()) {
      this.pendingViewportActions.push({ type: 'zoom', zoom, actionToken: viewportActionToken });
      return;
    }
    this.applyZoom(zoom);
  }

  private applyZoom(zoom: number): void {
    if (this.useGlobe) { this.globeMap?.setZoom(zoom); return; }
    if (this.useDeckGL) { this.deckGLMap?.setZoom(zoom); } else { this.svgMap?.setZoom(zoom); }
  }

  /** `instant` jumps with no animation, so no frame between the old and new centre can be read. */
  public setCenter(lat: number, lon: number, zoom?: number, options: { instant?: boolean } = {}): number {
    const viewportActionToken = ++this.viewportActionToken;
    if (!this.isViewportRendererReady()) {
      this.pendingCenter = { lat, lon, zoom, actionToken: viewportActionToken };
      this.pendingReservoirOpen = null; // a newer destination; the reservoir replays last and would override it
      if (zoom != null) this.initialState = { ...this.initialState, zoom };
      return viewportActionToken;
    }
    this.applyCenter(lat, lon, zoom, options.instant);
    return viewportActionToken;
  }

  private applyCenter(lat: number, lon: number, zoom?: number, instant = false): void {
    const jump = instant ? [0] as const : [];
    if (this.useGlobe) { this.globeMap?.setCenter(lat, lon, zoom, ...jump); return; }
    if (this.useDeckGL) {
      this.deckGLMap?.setCenter(lat, lon, zoom, ...jump);
    } else {
      this.svgMap?.setCenter(lat, lon);
      if (zoom != null) this.svgMap?.setZoom(zoom);
    }
  }

  /**
   * Centres the map so (lat, lon) is drawn `offset` pixels from the container centre, e.g. in the part a sheet leaves visible.
   * Returns null before the renderer is ready, because the offset can only be resolved against a live camera.
   */
  public setCenterAt(lat: number, lon: number, zoom: number, offset: ScreenOffset): number | null {
    if (!this.isViewportRendererReady()) return null;
    const centre = this.useGlobe
      ? this.globeMap?.centerForOffset(lat, lon, zoom, offset) ?? { lat, lon }
      : this.useDeckGL ? mercatorCenterForOffset(lat, lon, zoom, offset) : this.svgMap?.centerForOffset(lat, lon, zoom, offset) ?? { lat, lon };
    return this.setCenter(centre.lat, centre.lon, zoom);
  }

  /** Keeps the globe from spinning away while a point is held in view. */
  public holdAutoRotate(held: boolean): void {
    this.autoRotateHeld = held;
    this.globeMap?.holdAutoRotate(held);
  }

  /**
   * Caps how far the map zooms in, or lifts the cap with null. The flat map fetches viewport-sized basemap tiles; the globe
   * caps lower still, at the zoom its fixed textures hold. The SVG map draws one country topology, so it needs no cap.
   */
  public capZoom(max: number | null): void {
    this.zoomCap = max;
    this.deckGLMap?.setZoomCap(max);
    this.globeMap?.setZoomCap(max);
  }

  /** Where (lat, lon) is drawn in client coordinates, or null when the renderer cannot say or it faces away. */
  public projectToClient(lat: number, lon: number): { x: number; y: number } | null {
    if (this.useGlobe) return this.globeMap?.projectToClient(lat, lon) ?? null;
    if (this.useDeckGL) return this.deckGLMap?.projectToClient(lat, lon) ?? null;
    return this.svgMap?.projectToClient(lat, lon) ?? null;
  }

  /** Where the map draws, in client coordinates; the globe keeps drawing at its old size until a resize settles. */
  public getViewportRect(): DOMRect {
    return (this.useGlobe ? this.globeMap?.getDrawingRect() : null) ?? this.container.getBoundingClientRect();
  }

  public getCenter(): { lat: number; lon: number } | null {
    if (this.useGlobe) return this.globeMap?.getCenter() ?? null;
    if (this.useDeckGL) return this.deckGLMap?.getCenter() ?? null;
    return this.svgMap?.getCenter() ?? null;
  }

  public setTimeRange(range: TimeRange): void {
    this.initialState = { ...this.initialState, timeRange: range };
    if (!this.hasActiveRenderer()) {
      this.cachedOnTimeRangeChanged?.(range);
      return;
    }
    if (this.useGlobe) { this.globeMap?.setTimeRange(range); return; }
    if (this.useDeckGL) { this.deckGLMap?.setTimeRange(range); } else { this.svgMap?.setTimeRange(range); }
  }

  public getTimeRange(): TimeRange {
    if (this.useGlobe) return this.globeMap?.getTimeRange() ?? this.initialState.timeRange;
    if (this.useDeckGL) return this.deckGLMap?.getTimeRange() ?? this.initialState.timeRange;
    return this.svgMap?.getTimeRange() ?? this.initialState.timeRange;
  }

  public setLayers(layers: MapLayers, options: { bypassEntitlementSanitization?: boolean } = {}): void {
    // Strip resilience on non-DeckGL, then locked premium layers for settled free users (#6045).
    // Wait for isProTierResolved so Pro users don't lose resilienceScore during Clerk/Convex boot.
    let sanitized = sanitizeResilienceScoreForRenderer(layers, this.useDeckGL);
    if (!options.bypassEntitlementSanitization && shouldSanitizeLockedLayers(
      hasPremiumAccess(getAuthState()),
      isProTierResolved(),
      this.isFreeTierFallbackActive?.() === true,
    )) {
      sanitized = sanitizeLockedLayers(sanitized, false);
    }
    this.initialState = { ...this.initialState, layers: sanitized };
    this.drawLayers(sanitized);
  }

  private drawLayers(layers: MapLayers): void {
    this.renderUkmtoStatus(layers.ais);
    this.renderAisNotice(layers);
    this.emergencyLayer.setEnabled(!this.useGlobe && layers.aircraftEmergencies === true);
    this.notamAirspaceLayer.setEnabled(this.useDeckGL && layers.flights === true);
    if (this.useGlobe) { this.globeMap?.setLayers(layers); return; }
    if (this.useDeckGL) { this.deckGLMap?.setLayers(layers); } else { this.svgMap?.setLayers(layers); }
  }

  public getState(): MapContainerState {
    if (this.useGlobe) return this.globeMap?.getState() ?? this.initialState;
    if (this.useDeckGL) {
      const state = this.deckGLMap?.getState();
      return state ? { ...state, view: state.view as MapView } : this.initialState;
    }
    return this.svgMap?.getState() ?? this.initialState;
  }

  // ─── Data setters ────────────────────────────────────────────────────────────

  public setEarthquakes(earthquakes: Earthquake[], options: { replaceEmpty?: boolean } = {}): void {
    this.cachedEarthquakes = earthquakes;
    // The globe is reachable on a phone through a saved renderer preference,
    // independently of isMobile, so it has to apply the same density cap the
    // SVG renderer applies internally (#4545). The cache above keeps the full
    // set, so switching to a desktop renderer restores every marker.
    if (this.useGlobe) {
      this.globeMap?.setEarthquakes(this.isMobile ? capEarthquakesForMobile(earthquakes) : earthquakes);
      return;
    }
    if (this.useDeckGL) { this.deckGLMap?.setEarthquakes(earthquakes); } else { this.svgMap?.setEarthquakes(earthquakes, options); }
  }

  public setConflictEvents(events: AcledConflictEvent[]): void {
    this.cachedConflictEvents = events;
    if (!this.useGlobe && !this.useDeckGL) {
      this.svgMap?.setConflictEvents(events);
    }
  }

  public setImageryScenes(scenes: ImageryScene[]): void {
    this.cachedImageryScenes = scenes;
    if (this.useGlobe) { this.globeMap?.setImageryScenes(scenes); return; }
    if (this.useDeckGL) { this.deckGLMap?.setImageryScenes(scenes); }
  }

  public setWebcams(markers: Array<WebcamEntry | WebcamCluster>): void {
    this.cachedWebcams = markers;
    if (this.useGlobe) { this.globeMap?.setWebcams(markers); return; }
    if (this.useDeckGL) { this.deckGLMap?.setWebcams(markers); }
    else { this.svgMap?.setWebcams(markers); }
  }

  public setWeatherAlerts(alerts: WeatherAlert[]): void {
    this.cachedWeatherAlerts = alerts;
    if (this.useGlobe) { this.globeMap?.setWeatherAlerts(alerts); return; }
    if (this.useDeckGL) { this.deckGLMap?.setWeatherAlerts(alerts); } else { this.svgMap?.setWeatherAlerts(alerts); }
  }

  public setCanadaRoads(records: CanadaRoadRecord[]): void {
    this.cachedCanadaRoads = records;
    if (this.useDeckGL) { this.deckGLMap?.setCanadaRoads(records); }
  }
  public setCanadaAlerts(alerts: CanadaAlert[]): void {
    this.cachedCanadaAlerts = alerts;
    if (this.useDeckGL) { this.deckGLMap?.setCanadaAlerts(alerts); }
  }

  public setOutages(outages: InternetOutage[]): void {
    this.cachedOutages = outages;
    if (this.useGlobe) { this.globeMap?.setOutages(outages); return; }
    if (this.useDeckGL) { this.deckGLMap?.setOutages(outages); } else { this.svgMap?.setOutages(outages); }
  }

  public setTrafficAnomalies(anomalies: ProtoTrafficAnomaly[]): void {
    this.cachedTrafficAnomalies = anomalies;
    if (this.useGlobe) { this.globeMap?.setTrafficAnomalies(anomalies); return; }
    if (this.useDeckGL) { this.deckGLMap?.setTrafficAnomalies(anomalies); }
  }

  public setDdosLocations(hits: DdosLocationHit[], layer7Hits: DdosLocationHit[] = []): void {
    this.cachedDdosLocations = hits;
    this.cachedDdosLayer7Locations = layer7Hits;
    if (this.useGlobe) { this.globeMap?.setDdosLocations(hits, layer7Hits); return; }
    if (this.useDeckGL) { this.deckGLMap?.setDdosLocations(hits, layer7Hits); }
  }

  public setAisData(disruptions: AisDisruptionEvent[], density: AisDensityZone[]): void {
    this.cachedAisDisruptions = disruptions;
    this.cachedAisDensity = density;
    if (this.useGlobe) { this.globeMap?.setAisData(disruptions, density); return; }
    if (this.useDeckGL) {
      this.deckGLMap?.setAisData(disruptions, density);
    } else {
      this.svgMap?.setAisData(disruptions, density);
    }
  }

  public setUkmtoIncidents(incidents: UkmtoMapIncident[]): void {
    this.cachedUkmtoIncidents = incidents;
    if (this.useGlobe) this.globeMap?.setUkmtoIncidents(incidents);
    else if (this.useDeckGL) this.deckGLMap?.setUkmtoIncidents(incidents);
    else this.svgMap?.setUkmtoIncidents(incidents);
  }

  public setUkmtoSnapshot(snapshot: ListUkmtoIncidentsResponse): void {
    this.cachedUkmtoSnapshot = snapshot;
    this.setUkmtoIncidents(snapshot.incidents.map(item => ({ ...item, stale: snapshot.stale })));
    this.renderUkmtoStatus();
  }

  // Ship-data notice and AIS source credits, shown while a layer draws AIS positions.
  private renderAisNotice(layers: MapLayers = this.getState().layers): void {
    if (this.destroyed || !showsAisShips(layers)) {
      this.aisNotice?.remove();
      this.aisNotice = null;
      return;
    }
    if (!this.aisNotice) {
      this.aisNotice = document.createElement('div');
      this.aisNotice.className = 'ais-map-notice';
      this.aisNotice.setAttribute('role', 'note');
    }
    // A renderer switch empties the container, so re-attach after one.
    if (this.aisNotice.parentNode !== this.container) this.container.appendChild(this.aisNotice);
    this.stopAisSourcesWatch ??= onAisSourcesChange(() => this.renderAisNotice());
    fillAisMapNotice(this.aisNotice, getAisSources());
  }

  private renderUkmtoStatus(enabled = this.getState().layers.ais): void {
    let status = this.container.querySelector<HTMLDivElement>('.ukmto-map-status');
    const snapshot = this.cachedUkmtoSnapshot;
    if (!snapshot || !enabled) {
      status?.remove();
      return;
    }
    if (!status) {
      status = document.createElement('div');
      status.className = 'ukmto-map-status';
      status.setAttribute('role', 'status');
    }
    // A row inside the time-range panel, so it cannot cover the range buttons
    // or the layer panel. The globe has no time slider and keeps the overlay.
    const host = this.container.querySelector<HTMLElement>('.time-slider') ?? this.container;
    if (status.parentElement !== host) host.appendChild(status);
    const key = !snapshot.dataAvailable ? 'unavailable' : snapshot.stale ? 'stale' : snapshot.incidents.length === 0 ? 'empty' : 'current';
    const checked = snapshot.fetchedAt ? ` · ${new Date(snapshot.fetchedAt).toISOString().slice(0, 16).replace('T', ' ')} UTC` : '';
    status.textContent = `UKMTO · ${t(`ukmto.${key}`)}${checked}`;
  }

  public setCableActivity(advisories: CableAdvisory[], repairShips: RepairShip[]): void {
    this.cachedCableAdvisories = advisories;
    this.cachedRepairShips = repairShips;
    if (this.useGlobe) { this.globeMap?.setCableActivity(advisories, repairShips); return; }
    if (this.useDeckGL) {
      this.deckGLMap?.setCableActivity(advisories, repairShips);
    } else {
      this.svgMap?.setCableActivity(advisories, repairShips);
    }
  }

  public setCableHealth(healthMap: Record<string, CableHealthRecord>): void {
    this.cachedCableHealth = healthMap;
    if (this.useGlobe) { this.globeMap?.setCableHealth(healthMap); return; }
    if (this.useDeckGL) {
      this.deckGLMap?.setCableHealth(healthMap);
    } else {
      this.svgMap?.setCableHealth(healthMap);
    }
  }

  public setProtests(events: SocialUnrestEvent[]): void {
    this.cachedProtests = events;
    if (this.useGlobe) { this.globeMap?.setProtests(events); return; }
    if (this.useDeckGL) {
      this.deckGLMap?.setProtests(events);
    } else {
      this.svgMap?.setProtests(events);
    }
  }

  public setFlightDelays(delays: AirportDelayAlert[]): void {
    this.cachedFlightDelays = delays;
    if (this.useGlobe) { this.globeMap?.setFlightDelays(delays); return; }
    if (this.useDeckGL) {
      this.deckGLMap?.setFlightDelays(delays);
    } else {
      this.svgMap?.setFlightDelays(delays);
    }
  }

  public setAircraftPositions(positions: PositionSample[]): void {
    this.cachedAircraftPositions = positions;
    if (this.useDeckGL) {
      this.deckGLMap?.setAircraftPositions(positions);
    } else {
      this.svgMap?.setAircraftPositions(positions);
    }
  }

  public setMilitaryFlights(flights: MilitaryFlight[], clusters: MilitaryFlightCluster[] = []): void {
    this.cachedMilitaryFlights = flights;
    this.cachedMilitaryFlightClusters = clusters;
    if (this.useGlobe) { this.globeMap?.setMilitaryFlights(flights); return; }
    if (this.useDeckGL) { this.deckGLMap?.setMilitaryFlights(flights, clusters); } else { this.svgMap?.setMilitaryFlights(flights, clusters); }
  }

  public setMilitaryVessels(vessels: MilitaryVessel[], clusters: MilitaryVesselCluster[] = []): void {
    this.cachedMilitaryVessels = vessels;
    this.cachedMilitaryVesselClusters = clusters;
    if (this.useGlobe) { this.globeMap?.setMilitaryVessels(vessels, clusters); return; }
    if (this.useDeckGL) { this.deckGLMap?.setMilitaryVessels(vessels, clusters); } else { this.svgMap?.setMilitaryVessels(vessels, clusters); }
  }

  public setNaturalEvents(events: NaturalEvent[]): void {
    this.cachedNaturalEvents = events;
    if (this.useGlobe) { this.globeMap?.setNaturalEvents(events); return; }
    if (this.useDeckGL) { this.deckGLMap?.setNaturalEvents(events); } else { this.svgMap?.setNaturalEvents(events); }
  }

  /** `feed` counts detections the feed sent against its pre-cap total; when it sent fewer, the layer row discloses the cap. */
  public setFires(fires: FireMarker[], feed?: { sent: number; total: number }): void {
    this.cachedFires = fires;
    this.cachedFiresFeed = feed;
    const feedCap: LayerFeedCap | null = feed && feed.total > feed.sent
      ? { sent: feed.sent, total: feed.total, items: 'fire detections', ranking: 'suspected explosions first, then by confidence, brightness and fire power, with places kept for Canadian agency fires' }
      : null;
    if (this.useGlobe) { this.globeMap?.setFires(fires, feedCap); return; }
    if (this.useDeckGL) {
      this.deckGLMap?.setFires(fires, feedCap);
    } else {
      this.svgMap?.setFires(fires, feedCap);
    }
  }

  public setTechEvents(events: TechEventMarker[]): void {
    this.cachedTechEvents = events;
    if (this.useGlobe) { this.globeMap?.setTechEvents(events); return; }
    if (this.useDeckGL) {
      this.deckGLMap?.setTechEvents(events);
    } else {
      this.svgMap?.setTechEvents(events);
    }
  }

  public setUcdpEvents(events: UcdpGeoEvent[]): void {
    this.cachedUcdpEvents = events;
    if (this.useGlobe) { this.globeMap?.setUcdpEvents(events); return; }
    if (this.useDeckGL) {
      this.deckGLMap?.setUcdpEvents(events);
    }
  }

  public setDisplacementFlows(flows: DisplacementFlow[]): void {
    this.cachedDisplacementFlows = flows;
    if (this.useGlobe) { this.globeMap?.setDisplacementFlows(flows); return; }
    if (this.useDeckGL) {
      this.deckGLMap?.setDisplacementFlows(flows);
    } else {
      this.svgMap?.setDisplacementFlows(flows);
    }
  }

  public setCrossBorderArrivals(data: CrossBorderData): void {
    this.cachedCrossBorderArrivals = data;
    if (this.useGlobe) { this.globeMap?.setCrossBorderArrivals(data); return; }
    if (this.useDeckGL) {
      this.deckGLMap?.setCrossBorderArrivals(data);
    } else {
      this.svgMap?.setCrossBorderArrivals(data);
    }
  }

  // IDMC event points are supported by both 2D renderers.
  public setDisplacementEvents(data: DisplacementEventsData): void {
    this.cachedDisplacementEvents = data;
    if (this.useGlobe) return;
    if (this.useDeckGL) {
      this.deckGLMap?.setDisplacementEvents(data);
    } else {
      this.svgMap?.setDisplacementEvents(data);
    }
  }

  // The globe has no region layer yet; it keeps the country-level UNHCR arcs.
  public setInternalDisplacement(data: InternalDisplacementData): void {
    this.cachedInternalDisplacement = data;
    if (this.useGlobe) return;
    if (this.useDeckGL) {
      this.deckGLMap?.setInternalDisplacement(data);
    } else {
      this.svgMap?.setInternalDisplacement(data);
    }
  }

  public setClimateAnomalies(anomalies: ClimateAnomaly[]): void {
    this.cachedClimateAnomalies = anomalies;
    if (this.useGlobe) { this.globeMap?.setClimateAnomalies(anomalies); return; }
    if (this.useDeckGL) {
      this.deckGLMap?.setClimateAnomalies(anomalies);
    }
  }

  public setRadiationObservations(observations: RadiationObservation[]): void {
    this.cachedRadiationObservations = observations;
    if (this.useGlobe) { this.globeMap?.setRadiationObservations(observations); return; }
    if (this.useDeckGL) {
      this.deckGLMap?.setRadiationObservations(observations);
    } else {
      this.svgMap?.setRadiationObservations(observations);
    }
  }

  public async setGpsJamming(hexes: GpsJamHex[]): Promise<void> {
    this.cachedGpsJamming = hexes;
    if (this.useGlobe) { this.globeMap?.setGpsJamming(hexes); return; }
    if (this.useDeckGL) {
      await this.deckGLMap?.setGpsJamming(hexes);
    }
  }

  public setSatellites(positions: SatellitePosition[]): void {
    this.cachedSatellites = positions;
    if (this.useGlobe) { this.globeMap?.setSatellites(positions); return; }
  }

  public setDiseaseOutbreaks(outbreaks: DiseaseOutbreakItem[]): void {
    this.cachedDiseaseOutbreaks = outbreaks;
    if (this.useGlobe) return; // TODO: add globe support for disease outbreaks layer
    if (this.useDeckGL) this.deckGLMap?.setDiseaseOutbreaks(outbreaks);
  }

  /** Drawn by DeckGL and the globe; the SVG fallback has no renderer for this layer. */
  public setCyberIncidents(incidents: CyberIncident[]): void {
    this.cachedCyberIncidents = incidents;
    if (this.useGlobe) this.globeMap?.setCyberIncidents(incidents);
    else if (this.useDeckGL) this.deckGLMap?.setCyberIncidents(incidents);
  }

  public setCyberThreats(threats: CyberThreat[]): void {
    this.cachedCyberThreats = threats;
    if (this.useGlobe) { this.globeMap?.setCyberThreats(threats); return; }
    if (this.useDeckGL) {
      this.deckGLMap?.setCyberThreats(threats);
    } else {
      this.svgMap?.setCyberThreats(threats);
    }
  }

  public setIranEvents(events: IranEvent[]): void {
    this.cachedIranEvents = events;
    // Same reason as setEarthquakes: the globe path is not covered by the SVG
    // renderer's internal cap (#4545).
    if (this.useGlobe) {
      this.globeMap?.setIranEvents(this.isMobile ? capIranEventsForMobile(events) : events);
      return;
    }
    if (this.useDeckGL) {
      this.deckGLMap?.setIranEvents(events);
    } else {
      this.svgMap?.setIranEvents(events);
    }
  }

  public setNewsLocations(data: NewsLocationMarker[]): void {
    this.cachedNewsLocations = data;
    if (this.useGlobe) { this.globeMap?.setNewsLocations(data); return; }
    if (this.useDeckGL) {
      this.deckGLMap?.setNewsLocations(data);
    } else {
      this.svgMap?.setNewsLocations(data);
    }
  }

  public setPositiveEvents(events: PositiveGeoEvent[]): void {
    this.cachedPositiveEvents = events;
    if (this.useGlobe) { this.globeMap?.setPositiveEvents(events); return; }
    if (this.useDeckGL) {
      this.deckGLMap?.setPositiveEvents(events);
    }
    // SVG map does not support positive events layer
  }

  public setKindnessData(points: KindnessPoint[]): void {
    this.cachedKindnessData = points;
    if (this.useGlobe) { this.globeMap?.setKindnessData(points); return; }
    if (this.useDeckGL) {
      this.deckGLMap?.setKindnessData(points);
    }
    // SVG map does not support kindness layer
  }

  public setHappinessScores(data: HappinessData): void {
    this.cachedHappinessScores = data;
    if (this.useGlobe) { this.globeMap?.setHappinessScores(data); return; }
    if (this.useDeckGL) {
      this.deckGLMap?.setHappinessScores(data);
    }
    // SVG map does not support choropleth overlay
  }

  public setChokepointData(data: GetChokepointStatusResponse | null): void {
    this.cachedChokepointData = data;
    if (this.useGlobe) { this.globeMap?.setChokepointData(data); return; }
    if (this.useDeckGL) { this.deckGLMap?.setChokepointData(data); return; }
    this.svgMap?.setChokepointData(data);
  }

  private applyChinaCorridorSelection(corridor: ChinaCorridorControlTower): boolean {
    if (this.useDeckGL) {
      this.deckGLMap?.setChinaCorridorSelection(corridor);
      return true;
    }
    const { center, bounds } = projectChinaCorridorOverlay(corridor);
    const span = Math.max(bounds[2] - bounds[0], bounds[3] - bounds[1]);
    this.setCenter(center.lat, center.lon, span > 25 ? 3 : span > 8 ? 4 : 5);
    return false;
  }

  public setChinaCorridorSelection(
    corridor: ChinaCorridorControlTower,
  ): boolean | undefined {
    this.cachedChinaCorridorSelection = corridor;
    if (!this.hasActiveRenderer()) return undefined;
    return this.applyChinaCorridorSelection(corridor);
  }

  public setOnChinaCorridorRendererCapabilityChange(
    callback: (supported: boolean) => void,
  ): void {
    this.cachedOnChinaCorridorRendererCapabilityChange = callback;
  }

  public setCIIScores(scores: CIIScore[]): void {
    this.cachedCIIScores = scores;
    if (this.useGlobe) { this.globeMap?.setCIIScores(scores); return; }
    if (this.useDeckGL) { this.deckGLMap?.setCIIScores(scores); }
  }

  public setReservoirLevels(reservoirs: ReservoirLevel[]): void {
    this.cachedReservoirLevels = reservoirs;
    if (this.useGlobe) this.globeMap?.setReservoirLevels(reservoirs);
    else if (this.useDeckGL) this.deckGLMap?.setReservoirLevels(reservoirs);
    else this.svgMap?.setReservoirLevels(reservoirs);
  }

  /** Centre the map on a reservoir and open its popup (Strategic Water Levels row click). */
  public openReservoir(reservoir: ReservoirLevel): void {
    ++this.viewportActionToken;
    this.showReservoir(reservoir);
  }

  private showReservoir(reservoir: ReservoirLevel): void {
    // A renderer switch clears the renderer before its async init finishes; keep the
    // latest selection and replay it on readiness, as openChokepoint does.
    if (!this.isChokepointRendererReady()) {
      this.pendingReservoirOpen = reservoir;
      return;
    }
    this.pendingReservoirOpen = null;
    if (this.useGlobe) this.globeMap?.openReservoir(reservoir);
    else if (this.useDeckGL) this.deckGLMap?.openReservoir(reservoir);
    else this.svgMap?.openReservoir(reservoir);
  }

  public setNo2Activity(snapshot: No2ActivitySnapshot | null): void {
    this.cachedNo2Activity = snapshot;
    if (this.useDeckGL) this.deckGLMap?.setNo2Activity(snapshot);
  }

  public setResilienceRanking(items: ResilienceRankingItem[], greyedOut: ResilienceRankingItem[] = []): void {
    this.cachedResilienceRanking = items;
    this.cachedResilienceGreyedOut = greyedOut;
    if (this.useDeckGL) {
      this.deckGLMap?.setResilienceRanking(items, greyedOut);
    }
  }

  public setSpeciesRecoveryZones(species: SpeciesRecovery[]): void {
    this.cachedSpeciesRecovery = species;
    if (this.useGlobe) { this.globeMap?.setSpeciesRecoveryZones(species); return; }
    if (this.useDeckGL) {
      this.deckGLMap?.setSpeciesRecoveryZones(species);
    }
    // SVG map does not support species recovery layer
  }

  public setRenewableInstallations(installations: RenewableInstallation[]): void {
    this.cachedRenewableInstallations = installations;
    if (this.useGlobe) { this.globeMap?.setRenewableInstallations(installations); return; }
    if (this.useDeckGL) {
      this.deckGLMap?.setRenewableInstallations(installations);
    }
    // SVG map does not support renewable installations layer
  }

  public updateHotspotActivity(news: NewsItem[]): void {
    this.cachedHotspotActivity = news;
    if (this.useDeckGL) {
      this.deckGLMap?.updateHotspotActivity(news);
    } else {
      this.svgMap?.updateHotspotActivity(news);
    }
  }

  public updateMilitaryForEscalation(flights: MilitaryFlight[], vessels: MilitaryVessel[]): void {
    this.cachedEscalationFlights = flights;
    this.cachedEscalationVessels = vessels;
    if (this.useDeckGL) {
      this.deckGLMap?.updateMilitaryForEscalation(flights, vessels);
    } else {
      this.svgMap?.updateMilitaryForEscalation(flights, vessels);
    }
  }

  public getHotspotDynamicScore(hotspotId: string) {
    if (this.useDeckGL) {
      return this.deckGLMap?.getHotspotDynamicScore(hotspotId);
    }
    return this.svgMap?.getHotspotDynamicScore(hotspotId);
  }

  public highlightAssets(assets: RelatedAsset[] | null): void {
    if (this.useDeckGL) {
      this.deckGLMap?.highlightAssets(assets);
    } else {
      this.svgMap?.highlightAssets(assets);
    }
  }

  // ─── Callback setters ────────────────────────────────────────────────────────

  public onHotspotClicked(callback: (hotspot: Hotspot) => void): void {
    this.cachedOnHotspotClicked = callback;
    if (this.useGlobe) { this.globeMap?.setOnHotspotClick(callback); return; }
    if (this.useDeckGL) { this.deckGLMap?.setOnHotspotClick(callback); } else { this.svgMap?.onHotspotClicked(callback); }
  }

  public onTimeRangeChanged(callback: (range: TimeRange) => void): void {
    this.cachedOnTimeRangeChanged = callback;
    if (this.useGlobe) { this.globeMap?.onTimeRangeChanged(callback); return; }
    if (this.useDeckGL) { this.deckGLMap?.setOnTimeRangeChange(callback); } else { this.svgMap?.onTimeRangeChanged(callback); }
  }

  public setOnLayerChange(callback: (layer: keyof MapLayers, enabled: boolean, source: 'user' | 'programmatic') => void): void {
    this.cachedOnLayerChange = callback;
    const notify = (layer: keyof MapLayers, enabled: boolean, source: 'user' | 'programmatic'): void => {
      if (layer === 'ais') this.renderUkmtoStatus(enabled);
      if (layer === 'ais' || layer === 'military' || layer === 'liveTankers') {
        this.renderAisNotice({ ...this.getState().layers, [layer]: enabled });
      }
      if (layer === 'aircraftEmergencies') this.emergencyLayer.setEnabled(!this.useGlobe && enabled);
      if (layer === 'flights') this.notamAirspaceLayer.setEnabled(this.useDeckGL && enabled);
      callback(layer, enabled, source);
    };
    if (this.useGlobe) { this.globeMap?.setOnLayerChange(notify); return; }
    if (this.useDeckGL) { this.deckGLMap?.setOnLayerChange(notify); } else { this.svgMap?.setOnLayerChange(notify); }
  }

  public setOnAircraftPositionsUpdate(callback: (positions: PositionSample[]) => void): void {
    this.cachedOnAircraftPositionsUpdate = callback;
    if (this.useDeckGL) {
      this.deckGLMap?.setOnAircraftPositionsUpdate(callback);
    }
  }

  public getBbox(): string | null {
    if (this.useDeckGL) return this.deckGLMap?.getBbox() ?? null;
    if (this.useGlobe) return this.globeMap?.getBbox() ?? null;
    return null;
  }

  public onStateChanged(callback: (state: MapContainerState) => void): void {
    this.cachedOnStateChanged = callback;
    if (this.useGlobe) { this.globeMap?.onStateChanged(callback); return; }
    if (this.useDeckGL) {
      this.deckGLMap?.setOnStateChange((state) => {
        callback({ ...state, view: state.view as MapView });
      });
    } else {
      this.svgMap?.onStateChanged(callback);
    }
  }

  public getHotspotLevels(): Record<string, string> {
    if (this.useDeckGL) {
      return this.deckGLMap?.getHotspotLevels() ?? {};
    }
    return this.svgMap?.getHotspotLevels() ?? {};
  }

  public setHotspotLevels(levels: Record<string, string>): void {
    if (this.useDeckGL) {
      this.deckGLMap?.setHotspotLevels(levels);
    } else {
      this.svgMap?.setHotspotLevels(levels);
    }
  }

  public initEscalationGetters(): void {
    this.escalationGettersRequested = true;
    this.applyEscalationGetters();
  }

  private applyEscalationGetters(): void {
    if (this.useDeckGL) {
      this.deckGLMap?.initEscalationGetters();
    } else {
      this.svgMap?.initEscalationGetters();
    }
  }

  // UI visibility methods
  public hideLayerToggle(layer: keyof MapLayers): void {
    this.hiddenLayerToggles.add(layer);
    if (this.useGlobe) { this.globeMap?.hideLayerToggle(layer); return; }
    if (this.useDeckGL) {
      this.deckGLMap?.hideLayerToggle(layer);
    } else {
      this.svgMap?.hideLayerToggle(layer);
    }
  }

  public setLayerLoading(layer: keyof MapLayers, loading: boolean): void {
    this.layerLoadingState.set(layer, loading);
    if (this.useGlobe) { this.globeMap?.setLayerLoading(layer, loading); return; }
    if (this.useDeckGL) {
      this.deckGLMap?.setLayerLoading(layer, loading);
    } else {
      this.svgMap?.setLayerLoading(layer, loading);
    }
  }

  public setLayerReady(layer: keyof MapLayers, hasData: boolean): void {
    this.layerReadyState.set(layer, hasData);
    if (this.useGlobe) { this.globeMap?.setLayerReady(layer, hasData); return; }
    if (this.useDeckGL) {
      this.deckGLMap?.setLayerReady(layer, hasData);
    } else {
      this.svgMap?.setLayerReady(layer, hasData);
    }
  }

  public flashAssets(assetType: AssetType, ids: string[]): void {
    if (this.useDeckGL) {
      this.deckGLMap?.flashAssets(assetType, ids);
    }
    // SVG map doesn't have flashAssets - only supported in deck.gl mode
  }

  // Layer enable/disable and trigger methods
  public enableLayer(layer: keyof MapLayers): void {
    if (layer === 'resilienceScore' && !this.useDeckGL) return;
    // #6045 — don't stamp initialState or enable locked premium layers for free users.
    if (!isLayerEntitled(layer, hasPremiumAccess(getAuthState()))) return;
    this.initialState = {
      ...this.initialState,
      layers: { ...this.initialState.layers, [layer]: true },
    };
    if (!this.hasActiveRenderer()) return;
    if (this.useGlobe) { this.globeMap?.enableLayer(layer); return; }
    if (this.useDeckGL) {
      this.deckGLMap?.enableLayer(layer);
    } else {
      this.svgMap?.enableLayer(layer);
    }
    // The renderer reports the change through onLayerChange, which also starts
    // the emergency feed. Start it here too in case no listener is attached yet.
    if (layer === 'aircraftEmergencies') this.emergencyLayer.setEnabled(this.getState().layers.aircraftEmergencies === true);
    if (layer === 'flights') this.notamAirspaceLayer.setEnabled(this.useDeckGL && this.getState().layers.flights === true);
  }

  public triggerHotspotClick(id: string): void {
    if (this.useDeckGL) {
      this.deckGLMap?.triggerHotspotClick(id);
    } else {
      this.svgMap?.triggerHotspotClick(id);
    }
  }

  public triggerConflictClick(id: string): void {
    if (this.useDeckGL) {
      this.deckGLMap?.triggerConflictClick(id);
    } else {
      this.svgMap?.triggerConflictClick(id);
    }
  }

  public triggerBaseClick(id: string): void {
    if (this.useDeckGL) {
      this.deckGLMap?.triggerBaseClick(id);
    } else {
      this.svgMap?.triggerBaseClick(id);
    }
  }

  public triggerPipelineClick(id: string): void {
    if (this.useDeckGL) {
      this.deckGLMap?.triggerPipelineClick(id);
    } else {
      this.svgMap?.triggerPipelineClick(id);
    }
  }

  public triggerCableClick(id: string): void {
    if (this.useDeckGL) {
      this.deckGLMap?.triggerCableClick(id);
    } else {
      this.svgMap?.triggerCableClick(id);
    }
  }

  public triggerDatacenterClick(id: string): void {
    if (this.useDeckGL) {
      this.deckGLMap?.triggerDatacenterClick(id);
    } else {
      this.svgMap?.triggerDatacenterClick(id);
    }
  }

  public triggerNuclearClick(id: string): void {
    if (this.useDeckGL) {
      this.deckGLMap?.triggerNuclearClick(id);
    } else {
      this.svgMap?.triggerNuclearClick(id);
    }
  }

  public triggerIrradiatorClick(id: string): void {
    if (this.useDeckGL) {
      this.deckGLMap?.triggerIrradiatorClick(id);
    } else {
      this.svgMap?.triggerIrradiatorClick(id);
    }
  }

  // Pan/rotate to a chokepoint and open its waterway popup. Unlike the trigger*
  // clicks above, globe is a real target here (it pans the point to front-centre).
  public openChokepoint(id: string): void {
    ++this.viewportActionToken;
    this.showChokepoint(id);
  }

  private showChokepoint(id: string): void {
    if (!this.isChokepointRendererReady()) {
      this.pendingChokepointOpen = id;
      this.pendingReservoirOpen = null; // a newer destination; the reservoir replays last and would override it
      return;
    }
    this.pendingChokepointOpen = null;
    if (this.useGlobe) {
      this.globeMap?.openChokepoint(id);
    } else if (this.useDeckGL) {
      this.deckGLMap?.openChokepoint(id);
    } else {
      this.svgMap?.openChokepoint(id);
    }
  }

  public flashLocation(lat: number, lon: number, durationMs?: number): void {
    if (this.useGlobe) { this.globeMap?.flashLocation(lat, lon, durationMs); return; }
    if (this.useDeckGL) {
      this.deckGLMap?.flashLocation(lat, lon, durationMs);
    } else {
      this.svgMap?.flashLocation(lat, lon, durationMs);
    }
  }

  public onNewsClicked(callback: (item: Pick<NewsLocationMarker, 'article' | 'title'>) => void): void {
    this.cachedOnNewsClicked = callback;
    if (this.useGlobe) { this.globeMap?.setOnNewsClick(callback); return; }
    if (this.useDeckGL) { this.deckGLMap?.setOnNewsClick(callback); } else { this.svgMap?.setOnNewsClick(callback); }
  }

  public onCountryClicked(callback: (country: CountryClickPayload) => void): void {
    this.cachedOnCountryClicked = callback;
    if (this.useGlobe) { this.globeMap?.setOnCountryClick(callback); return; }
    if (this.useDeckGL) { this.deckGLMap?.setOnCountryClick(callback); } else { this.svgMap?.setOnCountryClick(callback); }
  }

  public onMapContextMenu(callback: (payload: { lat: number; lon: number; screenX: number; screenY: number; countryCode?: string; countryName?: string }) => void): void {
    this.cachedOnMapContextMenu = callback;
    if (this.useGlobe) { this.globeMap?.setOnMapContextMenu(callback); return; }
    if (this.useDeckGL) { this.deckGLMap?.setOnMapContextMenu(callback); return; }
    this.svgMap?.setOnMapContextMenu(callback);
  }

  /** Puts a control below the zoom buttons of whichever renderer is active, across renderer switches. */
  public addMapControl(el: HTMLElement): void {
    if (!this.chrome) return;
    this.mapControl = el;
    this.mountMapControl();
  }

  private mountMapControl(): void {
    if (!this.mapControl) return;
    const renderer = this.useGlobe ? this.globeMap : this.useDeckGL ? this.deckGLMap : this.svgMap;
    renderer?.mountMapControl(this.mapControl);
  }

  public fitCountry(code: string): void {
    ++this.viewportActionToken;
    if (this.useGlobe) { this.globeMap?.fitCountry(code); return; }
    if (this.useDeckGL) {
      this.deckGLMap?.fitCountry(code);
    } else {
      this.svgMap?.fitCountry(code);
    }
  }

  /**
   * Dashboard focus (#10453). Outlines the chosen countries solid and the
   * neighbours lighter on whichever renderer is active (and on any renderer
   * switched to later), and, when `fit` is set, frames the chosen countries
   * only. Markers are never filtered. Null removes the outline and leaves
   * the view where it is.
   *
   * The fit is a viewport command like setView or setCenter, ordered by the
   * same action token. It is dropped when, before it runs, a later viewport
   * command lands (a team dashboard's saved view, a region pick, an agent
   * action) or the user moves the map. Before the renderer is ready it
   * queues with the other pending viewport commands.
   */
  public setFocusScope(focus: MapFocusOutline | null, options: { fit: boolean }): void {
    const previousChosen = new Set(this.focusOutline?.chosen ?? []);
    const nextChosen = new Set(focus?.chosen ?? []);
    const chosenChanged = previousChosen.size !== nextChosen.size
      || [...nextChosen].some((code) => !previousChosen.has(code));
    this.focusOutline = focus
      ? { chosen: [...focus.chosen], neighbours: [...focus.neighbours] }
      : null;
    this.applyFocusOutline();
    if (!focus) {
      this.focusFitSeq += 1;
      return;
    }
    if (!options.fit) {
      if (chosenChanged) this.focusFitSeq += 1;
      return;
    }
    const seq = ++this.focusFitSeq;
    const actionToken = ++this.viewportActionToken;
    const authority = this.humanViewportInteractionToken;
    const chosen = [...focus.chosen];
    void loadFocusMap().then(({ focusFitBounds, focusSingleWorldFitBounds, focusGlobeAltitude, FOCUS_FIT_MAX_ZOOM }) => {
      if (this.destroyed || seq !== this.focusFitSeq) return;
      if (actionToken !== this.viewportActionToken || authority !== this.humanViewportInteractionToken) return;
      const fit = focusFitBounds(chosen);
      const flatFit = focusSingleWorldFitBounds(chosen);
      if (!fit || !flatFit) return;
      const action: Extract<PendingViewportAction, { type: 'focus' }> = {
        type: 'focus',
        fit,
        flatFit,
        maxZoom: FOCUS_FIT_MAX_ZOOM,
        altitude: focusGlobeAltitude(fit),
        authority,
        actionToken,
        seq,
      };
      if (!this.isViewportRendererReady()) {
        this.pendingViewportActions.push(action);
        return;
      }
      this.applyFocusFit(action);
    }).catch((error: unknown) => {
      console.warn('[MapContainer] Focus fit failed to load', error);
    });
  }

  private applyFocusOutline(): void {
    const outline = this.focusOutline;
    this.deckGLMap?.setFocusOutline(outline);
    this.svgMap?.setFocusOutline(outline);
    this.globeMap?.setFocusOutline(outline);
  }

  private applyFocusFit(action: Extract<PendingViewportAction, { type: 'focus' }>): void {
    if (this.useGlobe) { this.globeMap?.fitFocusBounds(action.fit, action.altitude); return; }
    if (this.useDeckGL) this.deckGLMap?.fitFocusBounds(action.flatFit, action.maxZoom);
    else this.svgMap?.fitFocusBounds(action.flatFit);
  }

  /** Draws a satellite pass's ground track and sensor footprint; null removes it. */
  public setOrbitalTrack(track: PassTrack | null): void {
    this.orbitalTrack = track;
    this.orbitalTrackMarker = null;
    this.applyOrbitalTrack();
  }

  /** Moves the replay marker along the drawn pass; null hides it. */
  public setOrbitalTrackMarker(point: TrackPoint | null): void {
    if (!this.orbitalTrack) return;
    this.orbitalTrackMarker = point;
    this.deckGLMap?.setOrbitalTrackMarker(point);
    this.svgMap?.setOrbitalTrackMarker(point);
    this.globeMap?.setOrbitalTrackMarker(point);
  }

  /** Pins the point a satellite lookup is about; null removes the pin. */
  public setOrbitalTarget(target: OrbitalTarget | null): void {
    this.orbitalTarget = target;
    this.applyOrbitalTarget();
  }

  /** Frames a box on the active map, longitudes continuous so a box over the antimeridian stays local. */
  public frameOrbitalBounds(bounds: FrameBounds, occluders: DOMRect[] = []): void {
    const [[west, south], [east, north]] = bounds;
    const lonSpan = Math.max(east - west, 0.05);
    const latSpan = Math.max(north - south, 0.05);
    const centerLon = ((((west + east) / 2) + 540) % 360) - 180;
    const westLon = (((west + 540) % 360) - 180);
    const fit: FocusFitBounds = { south, north, west: westLon, east: westLon + lonSpan, lonSpan, latSpan, center: { lat: (south + north) / 2, lon: centerLon } };
    if (this.useGlobe) {
      const center = this.orbitalTarget ?? fit.center;
      const reach = Math.max(Math.abs(west - center.lon), Math.abs(east - center.lon), Math.abs(south - center.lat), Math.abs(north - center.lat));
      this.globeMap?.fitFocusBounds({ ...fit, center: { lat: center.lat, lon: center.lon } }, Math.min(2.5, Math.max(0.35, reach * Math.PI / 180 * 5)));
    }
    else if (this.useDeckGL) this.deckGLMap?.frameOrbitalBounds(bounds, occluders);
    else {
      const box = this.container.getBoundingClientRect();
      const area = visibleMapArea(box, occluders);
      this.svgMap?.fitFocusBounds(fit, SVG_ORBITAL_MAX_ZOOM, {
        width: area.right - area.left,
        height: area.bottom - area.top,
        x: (area.left + area.right - box.left - box.right) / 2,
        y: (area.top + area.bottom - box.top - box.bottom) / 2,
      });
    }
  }

  private applyOrbitalTarget(): void {
    this.deckGLMap?.setOrbitalTarget(this.orbitalTarget);
    this.svgMap?.setOrbitalTarget(this.orbitalTarget);
    this.globeMap?.setOrbitalTarget(this.orbitalTarget);
  }

  private applyOrbitalTrack(): void {
    this.deckGLMap?.setOrbitalTrack(this.orbitalTrack, this.orbitalTrackMarker);
    this.svgMap?.setOrbitalTrack(this.orbitalTrack, this.orbitalTrackMarker);
    this.globeMap?.setOrbitalTrack(this.orbitalTrack, this.orbitalTrackMarker);
  }

  public highlightCountry(code: string): void {
    if (this.useDeckGL) {
      this.deckGLMap?.highlightCountry(code);
    }
  }

  public clearCountryHighlight(): void {
    if (this.useDeckGL) {
      this.deckGLMap?.clearCountryHighlight();
    }
  }

  public setRenderPaused(paused: boolean): void {
    if (this.useDeckGL) {
      this.deckGLMap?.setRenderPaused(paused);
    }
  }

  // ─── Route Highlight ─────────────────────────────────────────────────────────

  public highlightRoute(routeIds: string[]): void {
    this.deckGLMap?.highlightRoute(routeIds);
  }

  public highlightLane(
    lane: { routeId: string; path: [number, number][]; chokepointIds: string[] },
    occluder?: { left: number; right: number },
  ): void {
    this.deckGLMap?.highlightLane(lane, occluder);
  }

  public clearHighlightedRoute(): void {
    this.deckGLMap?.clearHighlightedRoute();
  }

  public setBypassRoutes(corridors: Array<{fromPort: [number, number]; toPort: [number, number]}>): void {
    this.deckGLMap?.setBypassRoutes(corridors);
  }

  public clearBypassRoutes(): void {
    this.deckGLMap?.clearBypassRoutes();
  }

  public zoomToRoutes(routeIds: string[]): void {
    this.deckGLMap?.zoomToRoutes(routeIds);
  }

  // ─── Scenario Engine ─────────────────────────────────────────────────────────

  public setSupplyChainPanel(panel: import('@/components/SupplyChainPanel').SupplyChainPanel): void {
    this.supplyChainPanel = panel;
  }

  /**
   * Activate a scenario across all active renderers.
   * PRO-gated — free users trigger `trackGateHit('scenario-engine')` only.
   *
   * @param scenarioId  Template ID from scenario-templates.ts
   * @param result      Computed result from the scenario worker
   */
  private applyScenarioState(state: ScenarioVisualState | null): void {
    this.deckGLMap?.setScenarioState(state);
    this.svgMap?.setScenarioState(state);
    this.globeMap?.setScenarioState(state);
  }

  public activateScenario(scenarioId: string, result: ScenarioResult): void {
    if (!hasPremiumAccess(getAuthState())) {
      trackGateHit('scenario-engine');
      return;
    }
    const state: ScenarioVisualState = {
      scenarioId,
      disruptedChokepointIds: result.template?.disruptionPct === 0 ? [] : result.affectedChokepointIds,
      affectedIso2s: result.topImpactCountries.filter(c => c.totalImpact > 0).map(c => c.iso2),
    };
    this.cachedScenarioState = state;
    this.applyScenarioState(state);
    this.supplyChainPanel?.showScenarioSummary(scenarioId, result);
  }

  /**
   * Deactivate the current scenario and restore normal visual state.
   */
  public deactivateScenario(): void {
    this.cachedScenarioState = null;
    this.applyScenarioState(null);
    this.supplyChainPanel?.hideScenarioSummary();
  }

  // Utility methods
  public isDeckGLMode(): boolean {
    return this.useDeckGL;
  }

  public destroy(): void {
    this.stopAisSourcesWatch?.();
    this.stopAisSourcesWatch = null;
    this.mapControl = null;
    this.emergencyLayer.destroy();
    this.notamAirspaceLayer.destroy();
    this.destroyed = true;
    this.container.removeEventListener('pointerdown', this.invalidateViewportAuthority);
    this.container.removeEventListener('wheel', this.invalidateViewportAuthority);
    this.container.removeEventListener('touchstart', this.invalidateViewportAuthority);
    this.container.removeEventListener('keydown', this.invalidateViewportAuthority);
    this.container.removeEventListener('pointerdown', this.trackSurfacePointerDown);
    this.container.removeEventListener('pointerup', this.trackSurfacePointerUp);
    this.container.removeEventListener('pointercancel', this.trackSurfacePointerUp);
    this.rendererReady = false;
    const rendererReadyWaiters = Array.from(this.rendererReadyWaiters);
    this.rendererReadyWaiters.clear();
    for (const waiter of rendererReadyWaiters) {
      waiter.reject(new Error('Map renderer is no longer available.'));
    }
    this.releaseRendererDemand = null;
    this.resizeObserver?.disconnect();
    this.rendererDemandCleanup?.();
    this.rendererDemandCleanup = null;
    this.globeInitToken++;
    this.rendererInitToken++;
    this.globeMap?.destroy();
    this.deckGLMap?.destroy();
    this.svgMap?.destroy();
    this.clearCache();
  }

  private clearCache(): void {
    this.cachedOnStateChanged = null;
    this.cachedOnLayerChange = null;
    this.cachedOnTimeRangeChanged = null;
    this.cachedOnCountryClicked = null;
    this.cachedOnNewsClicked = null;
    this.cachedOnHotspotClicked = null;
    this.cachedOnAircraftPositionsUpdate = null;
    this.cachedOnMapContextMenu = null;
    this.cachedOnChinaCorridorRendererCapabilityChange = null;
    this.cachedEarthquakes = null;
    this.cachedConflictEvents = null;
    this.cachedWeatherAlerts = null;
    this.cachedCanadaRoads = null;
    this.cachedCanadaAlerts = null;
    this.cachedOutages = null;
    this.cachedAisDisruptions = null;
    this.cachedUkmtoIncidents = null;
    this.cachedUkmtoSnapshot = null;
    this.cachedReservoirLevels = null;
    this.cachedAisDensity = null;
    this.cachedCableAdvisories = null;
    this.cachedRepairShips = null;
    this.cachedCableHealth = null;
    this.cachedProtests = null;
    this.cachedFlightDelays = null;
    this.cachedAircraftPositions = null;
    this.cachedMilitaryFlights = null;
    this.cachedMilitaryFlightClusters = null;
    this.cachedMilitaryVessels = null;
    this.cachedMilitaryVesselClusters = null;
    this.cachedNaturalEvents = null;
    this.cachedFires = null;
    this.cachedTechEvents = null;
    this.cachedUcdpEvents = null;
    this.cachedDisplacementFlows = null;
    this.cachedClimateAnomalies = null;
    this.cachedRadiationObservations = null;
    this.cachedGpsJamming = null;
    this.cachedSatellites = null;
    this.cachedDiseaseOutbreaks = null;
    this.cachedCyberThreats = null;
    this.cachedCyberIncidents = null;
    this.cachedIranEvents = null;
    this.cachedNewsLocations = null;
    this.cachedPositiveEvents = null;
    this.cachedKindnessData = null;
    this.cachedHappinessScores = null;
    this.cachedCIIScores = null;
    this.cachedSpeciesRecovery = null;
    this.cachedRenewableInstallations = null;
    this.cachedHotspotActivity = null;
    this.cachedEscalationFlights = null;
    this.cachedEscalationVessels = null;
    this.cachedImageryScenes = null;
    this.cachedTrafficAnomalies = null;
    this.cachedDdosLocations = null;
    this.cachedDdosLayer7Locations = null;
    this.cachedChokepointData = undefined;
    this.cachedChinaCorridorSelection = null;
    this.pendingCenter = null;
    this.pendingViewportActions = [];
    this.pendingChokepointOpen = null;
    this.pendingReservoirOpen = null;
    this.hiddenLayerToggles.clear();
    this.layerLoadingState.clear();
    this.layerReadyState.clear();
    this.cachedScenarioState = undefined;
    this.escalationGettersRequested = false;
  }
}

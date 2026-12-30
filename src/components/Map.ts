import { bindMapControlDisclosure } from './map-control-disclosure';
import { capEarthquakesForMobile, capIranEventsForMobile } from '@/config/map-density-caps';
import { createTimeoutSignal } from '@/services/timeout-signal';
import { geoEquirectangular, geoGraticule, geoPath, type GeoPath, type GeoProjection } from 'd3-geo';
import { select, type Selection } from 'd3-selection';
import { curveCardinal, line as d3Line } from 'd3-shape';
import { UKMTO_SOURCE_URL, ukmtoIncidentLabel, type UkmtoMapIncident } from '../../shared/ukmto-incidents';
import { iso2ToUnCode } from '../../shared/country-numeric-codes';
import { FOCUS_CENTRES, type FocusFitBounds } from '@/utils/focus-map';
import type { ReservoirLevel } from '@/services/climate';
import { continuousTrack, pointNear, sweptSwath, type OrbitalTarget, type PassTrack, type TrackPoint } from '@/services/orbital/track-geometry';
import { reservoirTone, statusLabel as reservoirStatusLabel } from './reservoir-levels-view';
import * as topojson from 'topojson-client';
import { escapeHtml } from '@/utils/sanitize';
import { hasPlottableCoords } from '@/utils/plottable-coords';
import { countPhrase, countryLabel, lookupLabel } from './map-popup-i18n';
import { getCSSColor } from '@/utils';
import type { Topology, GeometryCollection } from 'topojson-specification';
import type { Feature, Geometry } from 'geojson';
import type { MapLayers, Hotspot, NewsItem, NewsLocationMarker, InternetOutage, RelatedAsset, AssetType, AisDisruptionEvent, AisDensityZone, CableAdvisory, RepairShip, SocialUnrestEvent, MilitaryFlight, MilitaryVessel, MilitaryFlightCluster, MilitaryVesselCluster, NaturalEvent, CyberThreat, CableHealthRecord, MilitaryBase, AIResearchLabSite, AIDataCenter } from '@/types';
import type { AirportDelayAlert, PositionSample } from '@/services/aviation';
import type { Earthquake } from '@/services/earthquakes';
import { type IranEvent, getIranEventCssColor, getIranEventSize } from '@/services/conflict';
import { getNaturalEventIcon } from '@/services/eonet';
import type { WeatherAlert } from '@/services/weather';
import type { RadiationObservation } from '@/services/radiation';
import { getSeverityColor, groupWeatherAlertsByPoint } from '@/services/weather';
import { getThreatColor } from '@/services/threat-classifier';
import { startSmartPollLoop, type SmartPollLoopHandle } from '@/services/smart-poll-loop';
import { scheduleAfterFirstPaint, yieldToMain } from '@/utils/after-paint';
import { measure, mutate } from '@/utils/layout-batch';
import type { ScreenOffset } from '@/utils/map-point-offset';
import { getCachedMilitaryBases, preloadMilitaryBases } from '@/services/military-base-config';
import {
  INTEL_HOTSPOTS,
  CONFLICT_ZONES,
  GAMMA_IRRADIATORS,
  PIPELINES,
  PIPELINE_COLORS,
  STRATEGIC_WATERWAYS,
  PORTS,
  SITE_VARIANT,
  // Finance variant data
  STOCK_EXCHANGES,
  FINANCIAL_CENTERS,
  CENTRAL_BANKS,
  COMMODITY_HUBS,
} from '@/config';
// Tech-geo + ai-datacenters + geo-map tables imported directly so their chunks stay
// off the eager @/config barrel and load only with this lazy renderer (#4404).
import { STARTUP_HUBS, ACCELERATORS, TECH_HQS, CLOUD_REGIONS } from '@/config/tech-geo';
import { AI_DATA_CENTERS } from '@/config/ai-datacenters';
import { markerStackOffsets } from './marker-stack-offsets';
import { drawsOnSvgMap } from './datacenter-popup-format';
import { aiDataCenterDotRadius, aiDataCenterSizingMW, orderForDrawing } from './map/data-center-dot-style';
import { AI_RESEARCH_LAB_SITES } from '@/config/ai-research-labs';
import { worldTopologyUrl, UNDERSEA_CABLES, getCableSegments, NUCLEAR_FACILITIES, SANCTIONED_COUNTRIES, ECONOMIC_CENTERS, SPACEPORTS, CRITICAL_MINERALS } from '@/config/geo-map';
import { mountWebcamPinButton } from '@/services/webcams/pinned-store';
import type { WebcamEntry, WebcamCluster } from '@/generated/client/worldmonitor/webcam/v1/service_client';
import { matchPreparedKeyword, prepareKeyword, tokenizeForMatch } from '@/utils/keyword-match';
import { matchConflictNews, matchRelatedNews } from '@/utils/related-news-match';
import { MapPopup, weatherPopupContent } from './MapPopup';
import { fireDetectionPopupData } from './map-popup-fire';
import type { CrossBorderData, CrossBorderPoint, DisplacementFlow, DisplacementEventsData, InternalDisplacementData } from '@/services/displacement';
import { createCrossBorderMarker, crossBorderMarkerOffsets } from './cross-border-marker';
import { createDisplacementMarker, displacementFlowMarkers, displacementEventMarkers, internalDisplacementMarkers, type DisplacementMarker } from './displacement-marker';
import type { GetChokepointStatusResponse } from '@/services/supply-chain';
import type { AcledConflictEvent } from '@/generated/client/worldmonitor/conflict/v1/service_client';
import {
  updateHotspotEscalation,
  getHotspotEscalation,
  setMilitaryData,
  setCIIGetter,
  setGeoAlertGetter,
} from '@/services/hotspot-escalation';
import { getCachedCountryScoreValue } from '@/services/cached-risk-scores';
import { getLoadedAlertsNearLocation } from '@/services/geo-convergence-lazy';
import { getCountryAtCoordinates, getCountryMapBbox } from '@/services/country-geometry';
import { ensurePipelineRoutes, getCachedPipelineRoutes, resolveStaticPipelineRoutes } from '@/services/pipeline-routes';
import { installLongPressContextMenu, isMapControlTarget, MAP_OVERLAY_SELECTOR } from '@/utils/long-press';
import { TIME_RANGE_MS, intervalOverlapsTimeRange, outageTimeRangeCutoff, type TimeRange } from '@/utils/time-range';

import type { CountryClickPayload } from './DeckGLMap';
import { getCurrentLanguageTag, initI18n, t } from '@/services/i18n';
import type { ScenarioVisualState } from '@/config/scenario-templates';
import { setTrustedHtml, trustedHtml } from '@/utils/dom-utils';
import { renderLayerTruncationBadges, type LayerFeedCap } from '@/utils/layer-truncation-badge';
import { isLowEndDevice } from '@/utils/device-tier';
import {
  overlayMarkerPosition,
  projectionPointAtScreenCentre,
} from '@/utils/overlay-marker-geometry';
import {
  MAP_OVERLAY_MARKER_BUDGET_DESKTOP,
  MAP_OVERLAY_MARKER_BUDGET_LOW_END,
  MAP_OVERLAY_MARKER_BUDGET_MOBILE,
  proximityRank,
  selectGlobeMarkers,
  type GlobeLayerTruncation,
  type GlobeMarkerGroup,
  type LatLng,
} from '@/utils/globe-marker-budget';
import {
  getLayerExplanation,
  hasCuratedLayerExplanation,
  isLayerExecutable,
  isSunsetLayer,
  LAYER_REGISTRY,
  resolveLayerLabel,
} from '@/config/map-layer-definitions';
import { layerExplanationLookup, renderLayerExplanationCard } from '@/utils/layer-explanation-card';
import {
  createCountryClickGestureTracker,
  finishCountryClickGesture,
  shouldSuppressCountryClick,
  startCountryClickGesture,
  updateCountryClickGestureDrag,
} from './map-interaction-guard';
import { resolveClusterGlContext } from './map-cluster-gl';

export interface MapContextMenuPayload { lat: number; lon: number; screenX: number; screenY: number; countryCode?: string; countryName?: string }


export type { TimeRange } from '@/utils/time-range';
export type MapView = 'global' | 'america' | 'mena' | 'eu' | 'asia' | 'latam' | 'africa' | 'oceania';

export interface MapState {
  zoom: number;
  pan: { x: number; y: number };
  view: MapView;
  layers: MapLayers;
  timeRange: TimeRange;
}

export interface MapComponentOptions {
  chrome?: boolean;
  isMobile?: boolean;
  /** App-owned entitlement guard; omitted for the public embed renderer. */
  canToggleLayer?: (layer: keyof MapLayers, currentlyEnabled: boolean | undefined) => boolean;
}

interface HotspotWithBreaking extends Hotspot {
  hasBreaking?: boolean;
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

interface WorldTopology extends Topology {
  objects: {
    countries: GeometryCollection;
  };
}

/**
 * The AI data centres the SVG overlay actually draws (>=10k accelerators, see
 * drawsOnSvgMap). Hoisted to module scope so the overlay marker budget (#7112)
 * plans on exactly the list the render loop iterates, rather than on a superset
 * that would spend fair share on markers that were never going to appear.
 */
// Largest first, so a smaller campus draws on top and stays clickable.
const RENDERABLE_AI_DATA_CENTERS = orderForDrawing(AI_DATA_CENTERS.filter(drawsOnSvgMap), aiDataCenterSizingMW);
/** The WebGL map zoom whose Data Centers circle sizes the SVG map reuses. */
const SVG_DATACENTER_SIZE_ZOOM = 2;
const AI_DATA_CENTER_STACK_OFFSETS = markerStackOffsets(RENDERABLE_AI_DATA_CENTERS, 18);

/**
 * Highest SVG zoom (a linear scale factor) a dashboard focus fit may reach,
 * the counterpart of FOCUS_FIT_MAX_ZOOM for the MapLibre map.
 */
const SVG_FOCUS_MAX_ZOOM = 6;
// Screen sizes of a natural-event marker (main.css .nat-event-*): a 30px icon
// row, then 8px and 7px bold rows in --font-mono, whatever the body font.
const NAT_EVENT_ICON_ROW_PX = 30;
const NAT_EVENT_LABEL_ROW_PX = 14;
const NAT_EVENT_LABEL_CHAR_PX = 4.8;
const NAT_EVENT_LABEL_MAX_PX = 120;
const NAT_EVENT_MAGNITUDE_ROW_PX = 10.5;
const NAT_EVENT_MAGNITUDE_CHAR_PX = 4.2;
const NAT_EVENT_LABEL_MIN_ZOOM = 2;

/** A natural-event marker's text rows, with offsets from the top of its column. */
type NaturalEventText = {
  marker: HTMLElement;
  x: number;
  y: number;
  priority: number;
  columnHeight: number;
  rows: Array<{ el: HTMLElement; needsZoom: boolean; top: number; height: number; width: number }>;
};

type OrbitalLabelSide = 'right' | 'left' | 'below';

export interface FocusFitInset {
  width: number;
  height: number;
  x: number;
  y: number;
}

// The default map paints from the 110m topology. Desktop swaps in the 50m topology once the user
// zooms in, and stops asking after repeated failures so an offline tab does not refetch 739 KB on
// every render.
const HI_RES_WORLD_MIN_ZOOM = 2;
const HI_RES_WORLD_MAX_FAILURES = 2;

export class MapComponent {
  // #4669: how long markers pulse after a render before settling to static.
  // Infinite opacity pulses hold a permanent compositing layer per marker
  // (385 of 517 desktop layers; Layerize ~34% of the main thread scales with
  // the count), so after the attention window the pulses are switched off via
  // the .markers-settled class. Any overlay re-render re-arms the window.
  private static readonly MARKER_SETTLE_MS = 6000;
  // #7112: how long the view must be still before the overlay marker budget is
  // re-planned for the new centre. Longer than a frame so a drag or an inertia
  // fling coalesces into ONE rebuild; short enough that the badge's "pan or zoom
  // to bring others in" is true promptly once the user stops.
  private static readonly OVERLAY_BUDGET_REPLAN_SETTLE_MS = 200;
  // #7112: ceiling on concurrent news flashes. They are `#mapOverlays` children
  // created outside the marker budget, so this is what keeps the overlay's total
  // node count bounded rather than "bounded plus however much news arrived".
  private static readonly MAX_CONCURRENT_MAP_FLASHES = 12;
  private static readonly LAYER_ZOOM_THRESHOLDS: Partial<
    Record<keyof MapLayers, { minZoom: number; showLabels?: number }>
  > = {
      bases: { minZoom: 3, showLabels: 5 },
      nuclear: { minZoom: 2 },
      conflicts: { minZoom: 1, showLabels: 3 },
      economic: { minZoom: 2 },
      natural: { minZoom: 1, showLabels: 2 },
      aiLabs: { minZoom: 0, showLabels: 3 },
    };

  private static readonly SVG_MARKER_DOM_ZOOM_LAYERS = new Set<keyof MapLayers>(['bases', 'nuclear']);
  private static readonly OPT_IN_ZOOM_LAYERS = new Set<keyof MapLayers>(['bases', 'nuclear', 'economic']);

  private container: HTMLElement;
  private controlDisclosureCleanups: (() => void)[] = [];
  private svg: Selection<SVGSVGElement, unknown, null, undefined>;
  private wrapper: HTMLElement;
  private overlays: HTMLElement;
  private controlsEl: HTMLElement | null = null;
  private legendEl: HTMLElement | null = null;
  private mountedMapControl: HTMLElement | null = null;
  private markerSettleTimer: ReturnType<typeof setTimeout> | null = null;
  private clusterCanvas: HTMLCanvasElement;
  private clusterGl: WebGLRenderingContext | null = null;
  private state: MapState;
  private layerExplanationOutsideClickHandler: ((event: MouseEvent) => void) | null = null;
  private worldData: WorldTopology | null = null;
  private hiResWorldLoaded = false;
  private hiResWorldLoading = false;
  private hiResWorldFailures = 0;
  private countryFeatures: Feature<Geometry>[] | null = null;
  /**
   * Dashboard focus outline (#10453), as UN M49 codes: the world topology
   * keys its country features by M49, not ISO2.
   */
  private focusOutline: { chosen: Set<string>; neighbours: Set<string> } | null = null;
  private orbitalTrack: PassTrack | null = null;
  private orbitalTrackMarker: TrackPoint | null = null;
  private orbitalTarget: OrbitalTarget | null = null;
  private orbitalMarkerNodes: SVGCircleElement[] = [];
  private orbitalSweptNodes: SVGPathElement[] = [];
  private orbitalEdgeNodes: SVGPathElement[] = [];
  /** A focus fit requested while the map had no size (a collapsed mobile map). */
  private pendingFocusFit: { fit: FocusFitBounds; maxZoom: number; inset?: FocusFitInset } | null = null;
  private isResizing = false;
  private baseLayerGroup: Selection<SVGGElement, unknown, null, undefined> | null = null;
  private dynamicLayerGroup: Selection<SVGGElement, unknown, null, undefined> | null = null;
  private baseRendered = false;
  private baseWidth = 0;
  /** Size setCenter computed the pan for, when the base has not been rendered at it yet. */
  private panBasis: { width: number; height: number } | null = null;
  private baseHeight = 0;
  private hotspots: HotspotWithBreaking[];
  private earthquakes: Earthquake[] = [];
  private newsLocations: NewsLocationMarker[] = [];
  private weatherAlerts: WeatherAlert[] = [];
  /** The alerts behind each weather marker, keyed by the marker's alert (#11863). */
  private weatherAlertGroups = new Map<WeatherAlert, WeatherAlert[]>();
  private radiationObservations: RadiationObservation[] = [];
  private outages: InternetOutage[] = [];
  private aisDisruptions: AisDisruptionEvent[] = [];
  private ukmtoIncidents: UkmtoMapIncident[] = [];
  private reservoirLevels: ReservoirLevel[] = [];
  private aisDensity: AisDensityZone[] = [];
  private cableAdvisories: CableAdvisory[] = [];
  private repairShips: RepairShip[] = [];
  private healthByCableId: Record<string, CableHealthRecord> = {};
  private conflictEvents: AcledConflictEvent[] = [];
  private protests: SocialUnrestEvent[] = [];
  private flightDelays: AirportDelayAlert[] = [];
  private aircraftPositions: PositionSample[] = [];
  private militaryFlights: MilitaryFlight[] = [];
  private emergencyMarkers: import('../../shared/aircraft-emergencies').EmergencyMapMarker[] = [];
  private militaryFlightClusters: MilitaryFlightCluster[] = [];
  private militaryVessels: MilitaryVessel[] = [];
  private militaryVesselClusters: MilitaryVesselCluster[] = [];
  private naturalEvents: NaturalEvent[] = [];
  private crossBorderPoints: CrossBorderPoint[] = [];
  private displacementFlows: DisplacementMarker[] = [];
  private internalDisplacement: DisplacementMarker[] = [];
  private displacementEvents: DisplacementMarker[] = [];
  private firmsFireData: Array<{ lat: number; lon: number; brightness: number; frp: number; confidence: number; region: string; acq_date: string; daynight: string; detected_at?: number; satellite?: string; source?: string }> = [];
  private techEvents: TechEventMarker[] = [];
  private iranEvents: IranEvent[] = [];
  private aptGroups: import('@/types').APTGroup[] = [];
  private aptGroupsLoaded = false;
  private webcamData: Array<WebcamEntry | WebcamCluster> = [];
  private news: NewsItem[] = [];
  private popup: MapPopup;
  private onNewsClick?: (item: Pick<NewsLocationMarker, 'article' | 'title'>) => void;
  private onHotspotClick?: (hotspot: Hotspot) => void;
  private onTimeRangeChange?: (range: TimeRange) => void;
  private onLayerChange?: (layer: keyof MapLayers, enabled: boolean, source: 'user' | 'programmatic') => void;
  private layerZoomOverrides: Partial<Record<keyof MapLayers, boolean>> = {};
  private onStateChange?: (state: MapState) => void;
  private onCountryClick?: (country: CountryClickPayload) => void;
  private onMapContextMenu?: (payload: MapContextMenuPayload) => void;
  private highlightedAssets: Record<AssetType, Set<string>> = {
    pipeline: new Set(),
    cable: new Set(),
    datacenter: new Set(),
    base: new Set(),
    nuclear: new Set(),
  };
  private boundVisibilityHandler!: () => void;
  private handleThemeChange: () => void;
  private resizeObserver: ResizeObserver | null = null;
  private renderScheduled = false;
  private lastRenderTime = 0;
  private readonly MIN_RENDER_INTERVAL_MS = 100;
  private healthCheckLoop: SmartPollLoopHandle | null = null;
  // First render paints the base map (countries) synchronously for LCP, then defers the
  // heavy dynamic-overlay pass off the first-paint critical path (#4429). Mobile uses this
  // SVG renderer and its synchronous overlay build was the #1 boot-scripting cost (~1.3s).
  private initialDynamicRendered = false;
  private initialDynamicScheduled = false;
  // Bumped on every dynamic-layer build; lets the chunked first-paint pass bail mid-yield
  // when a newer (synchronous) render has superseded it (#4442 re-entrancy guard).
  private dynamicRenderToken = 0;
  private militaryBasesLoadPending = false;
  // Set in destroy(); guards render() (incl. the deferred first-paint callback and the
  // resize/visibility rAF callbacks) from running on a torn-down instance.
  private destroyed = false;
  private unsubscribePipelineRoutes: (() => void) | null = null;
  // Redraw when a route file arrives (oil and gas load separately); render(), as for military bases.
  private readonly onPipelineRoutesLoaded = (): void => {
    if (!this.destroyed) this.render();
  };
  // Mobile loads the lighter 110m country topology (U6); passed in from MapContainer.
  private readonly isMobile: boolean;
  // Low-memory device (src/utils/device-tier.ts): static markers, smaller budget.
  private readonly lowEndDevice = isLowEndDevice();
  private readonly canToggleLayer: NonNullable<MapComponentOptions['canToggleLayer']>;
  private overlayAppendTarget: ParentNode | null = null;
  /** Text under each natural-event icon, largest event first, for declutterNaturalEventTexts. */
  private naturalEventTexts: NaturalEventText[] = [];
  private naturalEventTextsZoom = Number.NaN;
  // #7112 overlay marker budget. `overlayMarkerCut` holds the marker objects
  // this render pass withheld; it is consulted by identity, so a feed that is
  // NOT in the plan simply never appears here and renders in full. That makes a
  // plan/render mismatch fail safe (an unbudgeted layer, not a blank one).
  private overlayMarkerCut: Set<unknown> = new Set();
  // Pending settle-debounced budget re-plan; see scheduleOverlayBudgetReplan().
  private overlayBudgetReplanTimer: ReturnType<typeof setTimeout> | null = null;
  // Pending settle-debounced marker tabIndex sweep; see scheduleInteractiveMarkerTabIndexSync().
  private markerTabIndexSyncTimer: ReturnType<typeof setTimeout> | null = null;
  // Live news-flash nodes -> their expiry timer, insertion-ordered so the oldest
  // can be evicted when MAX_CONCURRENT_MAP_FLASHES is reached. Also lets destroy()
  // clear timers that would otherwise fire against a torn-down instance.
  private readonly activeFlashes = new Map<HTMLElement, ReturnType<typeof setTimeout>>();
  private overlayMarkerTruncation: Record<string, GlobeLayerTruncation> = {};
  private layerFeedCaps: Record<string, LayerFeedCap> = {};
  // Truncated layer keys with no toggle row to disclose them on; see
  // updateLayerTruncationLabels().
  private overlayUndisclosedTruncation: string[] = [];
  private renderedOverlayMarkerCount = 0;
  // #7112: how many times renderOverlays() has rebuilt the overlay, surfaced
  // through getOverlayMarkerBudgetState() so a test can assert that a view
  // another render already re-planned is not rebuilt again.
  private overlayRenderCount = 0;
  // A mouse or pen click goes to the element under both press and release.
  // renderDynamicLayers() replaces every marker, so a rebuild between the two
  // sent the click to the map and the press opened nothing. While a press on a
  // marker is down the rebuild waits, and runs once the press ends. Touch is
  // exempt: Chromium hit-tests a tap at release, so it reaches the new marker.
  // Pointers pressing a marker; a mouse and a pen can each hold one at once.
  private readonly markerPressPointers = new Set<number>();
  private dynamicRebuildDeferred = false;
  private lastTruncationLabelKey = '';
  private labelVisibilityScheduled = false;
  private pendingLabelVisibilityZoom = 1;
  private lastContainerSize = { width: 0, height: 0 };
  // Mobile can intentionally collapse the map to 0x0 at startup. Preserve an
  // initial deep-link center until the map is revealed and can project it.
  private pendingCenter: { lat: number; lon: number } | null = null;
  // #5080 slice 2: last zoom (4dp) whose overlay counter-scale CSS vars were
  // written — lets applyTransform() skip same-value setProperty calls that
  // would restyle every marker on every render pass.
  private lastOverlayVarZoom = '';
  // The overlay budget is planned for the transformed viewport. Keep the last
  // planned transform so pan/zoom can request one coalesced rebuild instead of
  // leaving the previous view's nearest markers on screen.
  private lastOverlayBudgetViewport = {
    width: Number.NaN,
    height: Number.NaN,
    zoom: Number.NaN,
    panX: Number.NaN,
    panY: Number.NaN,
  };
  // Desktop measures label overlap from the start; mobile defers until the first
  // interaction. The effective value is set in the constructor (= !this.isMobile);
  // false here documents the mobile-off default.
  private mobileLabelVisibilityArmed = false;
  // Last container size the ResizeObserver reported (0 until the first
  // observation, and again while hidden). onContainerResized() tells a later
  // layout change apart from the initial paint with it (#4547).
  private observedContainerWidth = 0;
  private observedContainerHeight = 0;
  // All container/document interaction listeners are registered with this signal so
  // destroy() can remove them in one shot. The container node is reused across
  // renderer switches (MapContainer keeps one element and rebuilds MapComponent on it),
  // so listeners left attached would retain every destroyed instance forever.
  private readonly listenerAbort = new AbortController();

  constructor(container: HTMLElement, initialState: MapState, options: MapComponentOptions = {}) {
    this.container = container;
    this.state = { ...initialState, layers: { ...initialState.layers } };
    this.syncZoomOverridesForEnabledLayers();
    this.hotspots = [...INTEL_HOTSPOTS];
    const chrome = options.chrome ?? true;
    this.isMobile = options.isMobile ?? false;
    this.canToggleLayer = options.canToggleLayer ?? (() => true);
    this.mobileLabelVisibilityArmed = !this.isMobile;

    this.wrapper = document.createElement('div');
    this.wrapper.className = 'map-wrapper';
    this.wrapper.id = 'mapWrapper';

    const svgElement = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svgElement.classList.add('map-svg');
    svgElement.id = 'mapSvg';
    this.wrapper.appendChild(svgElement);

    this.clusterCanvas = document.createElement('canvas');
    this.clusterCanvas.className = 'map-cluster-canvas';
    this.clusterCanvas.id = 'mapClusterCanvas';
    this.wrapper.appendChild(this.clusterCanvas);

    // Overlays inside wrapper so they transform together on zoom/pan
    this.overlays = document.createElement('div');
    this.overlays.id = 'mapOverlays';
    this.wrapper.appendChild(this.overlays);

    container.appendChild(this.wrapper);
    if (chrome) {
      container.appendChild(this.createControls());
      container.appendChild(this.createTimeSlider());
      container.appendChild(this.createLayerToggles());
      container.appendChild(this.createLegend());
      this.healthCheckLoop = startSmartPollLoop(() => { this.runHealthCheck(); }, {
        intervalMs: 30_000,
        pauseWhenHidden: true,
        refreshOnVisible: false,
        runImmediately: false,
        jitterFraction: 0,
      });
    }

    this.svg = select(svgElement);
    this.baseLayerGroup = this.svg.append('g').attr('class', 'map-base');
    this.dynamicLayerGroup = this.svg.append('g').attr('class', 'map-dynamic');
    this.popup = new MapPopup(container);
    this.initClusterRenderer();

    this.setupZoomHandlers();
    this.loadMapData();
    this.setupResizeObserver();

    this.handleThemeChange = () => {
      this.baseRendered = false;
      this.render();
    };
    window.addEventListener('theme-changed', this.handleThemeChange);

    // Kick off lazy APT load if cyberThreats is already on at init (e.g. from URL/localStorage)
    if (this.state.layers.cyberThreats && SITE_VARIANT !== 'tech' && SITE_VARIANT !== 'happy') {
      this.loadAptGroups();
    }
  }

  private getMilitaryBasesForRender(): MilitaryBase[] {
    const bases = getCachedMilitaryBases();
    if (bases.length === 0) this.requestMilitaryBasesRender();
    return bases;
  }

  private requestMilitaryBasesRender(): void {
    if (this.militaryBasesLoadPending) return;
    this.militaryBasesLoadPending = true;
    void preloadMilitaryBases()
      .then(() => {
        this.militaryBasesLoadPending = false;
        if (!this.destroyed) this.render();
      })
      .catch((error) => {
        this.militaryBasesLoadPending = false;
        console.warn('[Map] Military base config unavailable:', error);
      });
  }

  private setupResizeObserver(): void {
    this.resizeObserver = new ResizeObserver((entries) => {
      if (this.isResizing) return;
      for (const entry of entries) {
        const { width, height } = entry.contentRect;
        this.onContainerResized(width, height);
      }
    });
    this.resizeObserver.observe(this.container);

    // Re-render when page becomes visible again (after browser throttling)
    this.boundVisibilityHandler = () => {
      if (!document.hidden) {
        this.scheduleRender();
      }
    };
    document.addEventListener('visibilitychange', this.boundVisibilityHandler);
  }

  /**
   * One ResizeObserver observation of the map container.
   *
   * Records zero-size (hidden) transitions too, not just visible sizes:
   * getKnownContainerSize() falls back to a live read whenever the cache is
   * zero, so recording the hide keeps render()'s zero-size skip intact and lets
   * a reveal center off current dimensions instead of the last visible ones
   * (#5022 review). Only a visible size is worth rendering.
   *
   * #4547: a layout change after first paint (device rotation, split view, a
   * desktop-width window resize on a touch device) re-lays the overlays out
   * through the scheduled render → applyTransform(), but on mobile that pass
   * skips label-overlap thinning until the first direct interaction, so the
   * labels stayed stacked on the new geometry until the user touched the map.
   * A WIDTH change from a previously visible size arms thinning; the render
   * this schedules then does the one label pass. The first observation
   * (no previous width) is the initial paint the deferral exists for, and a
   * height-only change is what the mobile URL bar produces on every scroll,
   * so neither may arm it. A reveal after a hide starts from width 0 again and
   * is likewise not a layout change.
   *
   * A size change of the painted map renders here, before the next paint. A
   * scheduled render would paint at least one frame of the old viewBox
   * stretched into the new box, with markers off their countries.
   */
  private onContainerResized(width: number, height: number): void {
    if (width === this.observedContainerWidth && height === this.observedContainerHeight) return;
    const previousWidth = this.observedContainerWidth;
    const previousHeight = this.observedContainerHeight;
    this.observedContainerWidth = width;
    this.observedContainerHeight = height;
    this.rememberContainerSize({ width, height });
    if (width > 0 && height > 0) {
      if (previousWidth > 0 && previousHeight > 0 && width !== previousWidth) this.armMobileLabelVisibilityForLayoutChange();
      this.resize(this.baseRendered && (width !== this.baseWidth || height !== this.baseHeight));
    }
  }

  /**
   * Arms mobile label thinning without running a pass itself: the caller has a
   * render scheduled, and that render's applyTransform() owns the pass.
   * resumeMobileLabelVisibility() is the interaction-driven twin that measures
   * immediately because no render follows a pan or pinch.
   */
  private armMobileLabelVisibilityForLayoutChange(): void {
    if (!this.isMobile || this.mobileLabelVisibilityArmed) return;
    this.mobileLabelVisibilityArmed = true;
  }

  public setIsResizing(value: boolean): void {
    const wasResizing = this.isResizing;
    this.isResizing = value;
    if (wasResizing && !value) {
      this.resize();
    }
  }

  public resize(renderNow = false): void {
    const pendingFocusFit = this.pendingFocusFit;
    const pendingCenter = this.pendingCenter;
    if (pendingFocusFit) this.fitFocusBounds(pendingFocusFit.fit, pendingFocusFit.maxZoom, pendingFocusFit.inset);
    else if (pendingCenter) this.setCenter(pendingCenter.lat, pendingCenter.lon);
    if (renderNow) this.render();
    else this.scheduleRender();
  }

  /**
   * The pan is in pixels of the size it was set for, so move it to keep the same place centered at the new size.
   * The projection is linear and centred on the container, so the pan scales with it. Inverting and re-projecting
   * the centre would wrap one past ±180° longitude into the other side of the world.
   */
  private keepCenterAcrossResize(width: number, height: number): void {
    // baseWidth stays the size the pan was drawn at even after a theme change or topology load clears baseRendered.
    const basis = this.panBasis ?? { width: this.baseWidth, height: this.baseHeight };
    this.panBasis = null;
    if (basis.width === 0 || basis.height === 0 || (basis.width === width && basis.height === height)) return;
    const ratio = this.getProjection(width, height).scale() / this.getProjection(basis.width, basis.height).scale();
    this.state.pan = { x: this.state.pan.x * ratio, y: this.state.pan.y * ratio };
  }

  private closeLayerHelp: (() => void) | null = null;

  public destroy(): void {
    this.closeLayerHelp?.();
    this.unsubscribePipelineRoutes?.();
    this.unsubscribePipelineRoutes = null;
    this.controlDisclosureCleanups.forEach(cleanup => cleanup());
    this.controlDisclosureCleanups = [];
    this.destroyed = true;
    // The popup is appended to document.body, so removing the map container leaves it open.
    this.popup.hide();
    this.listenerAbort.abort();
    if (this.markerSettleTimer !== null) {
      clearTimeout(this.markerSettleTimer);
      this.markerSettleTimer = null;
    }
    if (this.overlayBudgetReplanTimer !== null) {
      clearTimeout(this.overlayBudgetReplanTimer);
      this.overlayBudgetReplanTimer = null;
    }
    if (this.markerTabIndexSyncTimer !== null) {
      clearTimeout(this.markerTabIndexSyncTimer);
      this.markerTabIndexSyncTimer = null;
    }
    for (const [flash, timer] of this.activeFlashes) {
      clearTimeout(timer);
      flash.remove();
    }
    this.activeFlashes.clear();
    window.removeEventListener('theme-changed', this.handleThemeChange);
    document.removeEventListener('visibilitychange', this.boundVisibilityHandler);
    if (this.resizeObserver) {
      this.resizeObserver.disconnect();
      this.resizeObserver = null;
    }
    if (this.healthCheckLoop) {
      this.healthCheckLoop.stop();
      this.healthCheckLoop = null;
    }
  }

  /** Adds a control below the zoom buttons, kept across a late controls build. */
  public mountMapControl(el: HTMLElement): void {
    this.mountedMapControl = el;
    this.controlsEl?.append(el);
  }

  private createControls(): HTMLElement {
    const controls = document.createElement('div');
    controls.className = 'map-controls';
    this.controlsEl = controls;
    setTrustedHtml(controls, trustedHtml(`
      <button class="map-control-btn" data-action="zoom-in" aria-label="${t('components.deckgl.zoomIn')}">+</button>
      <button class="map-control-btn" data-action="zoom-out" aria-label="${t('components.deckgl.zoomOut')}">−</button>
      <button class="map-control-btn" data-action="reset" aria-label="${t('components.deckgl.resetView')}">⟲</button>
    `, "legacy direct innerHTML migration"));

    controls.addEventListener('click', (e) => {
      const target = e.target as HTMLElement;
      const action = target.dataset.action;
      if (action === 'zoom-in') this.zoomIn();
      else if (action === 'zoom-out') this.zoomOut();
      else if (action === 'reset') this.reset();
    });

    if (this.mountedMapControl) controls.append(this.mountedMapControl);
    return controls;
  }

  private createTimeSlider(): HTMLElement {
    const slider = document.createElement('div');
    slider.className = 'time-slider svg-time-slider';
    slider.id = 'timeSlider';

    const ranges: { value: TimeRange; label: string }[] = [
      { value: '1h', label: '1H' },
      { value: '6h', label: '6H' },
      { value: '24h', label: '24H' },
      { value: '48h', label: '48H' },
      { value: '7d', label: '7D' },
      { value: 'all', label: t('components.deckgl.timeAll') },
    ];

    setTrustedHtml(slider, trustedHtml(`
      <span class="time-slider-label">${t('components.deckgl.timeRange')}</span>
      <div class="time-slider-buttons">
        ${ranges
        .map(
          (r) =>
            `<button class="time-btn ${this.state.timeRange === r.value ? 'active' : ''}" data-range="${r.value}">${r.label}</button>`
        )
        .join('')}
      </div>
    `, "legacy direct innerHTML migration"));

    slider.addEventListener('click', (e) => {
      const target = e.target as HTMLElement;
      if (target.classList.contains('time-btn')) {
        const range = target.dataset.range as TimeRange;
        this.setTimeRange(range);
        slider.querySelectorAll('.time-btn').forEach((btn) => btn.classList.remove('active'));
        target.classList.add('active');
      }
    });

    return slider;
  }

  private updateTimeSliderButtons(): void {
    const slider = this.container.querySelector('#timeSlider');
    if (!slider) return;
    slider.querySelectorAll('.time-btn').forEach((btn) => {
      const range = (btn as HTMLElement).dataset.range as TimeRange | undefined;
      btn.classList.toggle('active', range === this.state.timeRange);
    });
  }

  public setTimeRange(range: TimeRange): void {
    this.state.timeRange = range;
    this.onTimeRangeChange?.(range);
    this.updateTimeSliderButtons();
    this.render();
  }

  private getTimeRangeMs(): number {
    return TIME_RANGE_MS[this.state.timeRange];
  }



  private getLayerControlLabel(layer: keyof MapLayers): string {
    if (layer === 'sanctions') return t('components.deckgl.layerHelp.labels.sanctions');

    // Labels are renderer-independent, so resolve straight from the registry.
    // (The old `getLayersForVariant(v, 'flat')` lookup dropped ciiChoropleth
    // once it stopped being an SVG layer, regressing its label to the raw key.)
    const def = LAYER_REGISTRY[layer];
    return def ? resolveLayerLabel(def, t) : String(layer);
  }

  private createLayerToggles(): HTMLElement {
    const toggles = document.createElement('div');
    toggles.className = 'layer-toggles';
    toggles.id = 'layerToggles';

    // Variant-aware layer buttons
    const fullLayers: (keyof MapLayers)[] = [
      'iranAttacks',                                      // Iran conflict
      'conflicts', 'hotspots', 'sanctions', 'protests',  // geopolitical
      'bases', 'nuclear', 'irradiators',                 // military/strategic
      'military',                                         // military tracking (flights + vessels)
      'cables', 'pipelines', 'outages', 'datacenters',   // infrastructure
      // cyberThreats is intentionally hidden on SVG/mobile fallback (DeckGL desktop only).
      // storageFacilities + fuelShortages are also DeckGL-only — this file has no
      // SVG render path for them (see grep for existing 'pipelines' render at :1100).
      // Adding them here would surface a toggle that produces zero output. They're
      // already restricted to renderers: ['deck'] in LAYER_REGISTRY, which keeps
      // them out of the globe picker too.
      'ais', 'flights', 'aircraftEmergencies', 'gpsJamming',
      'natural', 'fires', 'weather', 'reservoirLevels',   // natural; fires keeps a row to disclose its feed cap
      'economic',                                         // economic
      'waterways', 'displacement',
      'ciiChoropleth',                                    // Candidate only; SVG capability filter below omits it.
    ];
    const techLayers: (keyof MapLayers)[] = [
      'cables', 'datacenters', 'outages',                // tech infrastructure
      'startupHubs', 'cloudRegions', 'accelerators', 'techHQs', 'techEvents', 'aiLabs', // tech ecosystem
      'natural', 'fires', 'weather',                      // natural events
      'economic',                                         // economic/geographic
    ];
    const financeLayers: (keyof MapLayers)[] = [
      'stockExchanges', 'financialCenters', 'centralBanks', 'commodityHubs', // finance ecosystem
      'cables', 'pipelines', 'outages',                   // infrastructure
      'sanctions', 'economic', 'waterways',               // geopolitical/economic
      'natural', 'weather',                               // natural events
    ];
    const happyLayers: (keyof MapLayers)[] = [
      'positiveEvents', 'kindness', 'happiness', 'speciesRecovery', 'renewableInstallations',
    ];
    // Energy variant — SVG/mobile fallback. Only include keys that actually render
    // in this file (commodityPorts/climate/tradeRoutes/resilienceScore/dayNight do
    // not, so they're omitted). Mirrors VARIANT_LAYER_ORDER.energy in
    // src/config/map-layer-definitions.ts but filtered to the SVG-capable subset.
    const energyLayers: (keyof MapLayers)[] = [
      'pipelines',                            // oil + gas pipeline registry (Week 2)
      'waterways',                            // strategic chokepoints
      'ais',                                  // tanker positions at chokepoints
      'commodityHubs',                        // energy exchanges / hubs
      'minerals',                             // critical-minerals + energy-transition overlap
      'sanctions',                            // energy sanctions flows
      'outages',                              // power / energy system status
      'natural',                              // earthquakes near energy infrastructure
      'weather', 'fires',                     // operational risk
      'reservoirLevels',                      // hydropower reservoirs
      'economic',                             // infrastructure context
    ];
    // Commodity variant — SVG/mobile fallback. Only include keys that actually
    // render in this file (miningSites/processingPlants/commodityPorts/climate/
    // tradeRoutes/resilienceScore/dayNight do not, so they're omitted). Mirrors
    // VARIANT_LAYER_ORDER.commodity in src/config/map-layer-definitions.ts but
    // filtered to the SVG-capable subset. COMMODITY_MAP_LAYERS turns all eleven
    // on; MAX_SVG_LAYERS = 9 then disables the last two active buttons on first
    // load (outages, sanctions in this order). They stay in the picker so a
    // later trim still discloses, instead of spending overlay fair-share with
    // no row (#7144). fires is unbounded (toMapFires caps nothing) and must
    // keep a row — it is the feed #7112 exists to bound.
    const commodityLayers: (keyof MapLayers)[] = [
      'commodityHubs', 'minerals',                    // commodity identity
      'pipelines', 'waterways', 'ais',                // logistics
      'economic', 'fires',                            // markets + FIRMS
      'natural', 'weather',                           // operational risk
      'outages', 'sanctions',                         // disruption context
    ];
    // Filter sunset and renderer-incompatible layers so the SVG/mobile picker
    // cannot expose a toggle whose layer has no SVG paint path.
    const layers = (SITE_VARIANT === 'tech' ? techLayers
                 : SITE_VARIANT === 'finance' ? financeLayers
                 : SITE_VARIANT === 'happy' ? happyLayers
                 : SITE_VARIANT === 'energy' ? energyLayers
                 : SITE_VARIANT === 'commodity' ? commodityLayers
                 : fullLayers).filter((key) => !isSunsetLayer(key) && isLayerExecutable(key, 'svg'));
    const MAX_SVG_LAYERS = 9;
    const enforceLayerLimit = () => {
      const allBtns = Array.from(toggles.querySelectorAll<HTMLButtonElement>('.layer-toggle'));
      const activeBtns = allBtns.filter(b => b.classList.contains('active'));
      if (activeBtns.length > MAX_SVG_LAYERS) {
        const excess = activeBtns.slice(MAX_SVG_LAYERS);
        for (const btn of excess) {
          btn.classList.remove('active');
          // toggleLayer() cannot find this chip yet on first load: the rail is
          // not attached to this.container until createLayerToggles() returns.
          btn.setAttribute('aria-pressed', 'false');
          const layer = btn.dataset.layer as keyof MapLayers | undefined;
          if (layer) this.toggleLayer(layer);
        }
      }
      const activeCount = allBtns.filter(b => b.classList.contains('active')).length;
      allBtns.forEach(b => {
        if (!b.classList.contains('active')) {
          b.disabled = activeCount >= MAX_SVG_LAYERS;
          b.classList.toggle('limit-reached', activeCount >= MAX_SVG_LAYERS);
        } else {
          b.disabled = false;
          b.classList.remove('limit-reached');
        }
      });
    };

    layers.forEach((layer) => {
      const layerLabel = this.getLayerControlLabel(layer);
      const explainLabel = t('components.deckgl.explainLayer', { layer: layerLabel });
      const row = document.createElement('div');
      row.className = 'layer-toggle-row';
      row.dataset.layer = layer;

      const btn = document.createElement('button');
      btn.className = `layer-toggle ${this.state.layers[layer] ? 'active' : ''}`;
      btn.dataset.layer = layer;
      btn.setAttribute('aria-pressed', String(Boolean(this.state.layers[layer])));
      btn.textContent = layerLabel;
      btn.addEventListener('click', () => {
        this.toggleLayer(layer);
        enforceLayerLimit();
      });
      row.appendChild(btn);

      const explainBtn = document.createElement('button');
      explainBtn.type = 'button';
      explainBtn.className = `layer-explain-btn ${hasCuratedLayerExplanation(layer) ? 'has-layer-explanation' : ''}`;
      explainBtn.dataset.layer = layer;
      explainBtn.textContent = 'i';
      explainBtn.title = explainLabel;
      explainBtn.setAttribute('aria-label', explainLabel);
      explainBtn.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        void this.showLayerExplanation(layer);
      });
      row.appendChild(explainBtn);

      toggles.appendChild(row);
    });

    // Add help button
    const helpBtn = document.createElement('button');
    helpBtn.className = 'layer-help-btn';
    helpBtn.textContent = 'i';
    helpBtn.title = t('components.deckgl.layerGuide');
    helpBtn.setAttribute('aria-label', t('components.deckgl.layerGuide'));
    helpBtn.addEventListener('click', () => this.showLayerHelp());
    toggles.appendChild(helpBtn);
    enforceLayerLimit();

    this.controlDisclosureCleanups.push(bindMapControlDisclosure(this.container, toggles, 'layers', t('components.deckgl.layersTitle')));
    return toggles;
  }

  private clearLayerExplanationOutsideClickHandler(): void {
    if (!this.layerExplanationOutsideClickHandler) return;
    document.removeEventListener('click', this.layerExplanationOutsideClickHandler);
    this.layerExplanationOutsideClickHandler = null;
  }

  private async showLayerExplanation(layer: keyof MapLayers): Promise<void> {
    try {
      await initI18n();
    } catch (error) {
      console.warn('[Map] Unable to load layer explanation text', error);
      return;
    }
    if (this.destroyed) return;

    const existing = this.container.querySelector('.layer-explanation-popup') as HTMLElement | null;
    this.clearLayerExplanationOutsideClickHandler();
    if (existing?.dataset.layer === layer) {
      existing.remove();
      this.container.querySelector(`.layer-explain-btn[data-layer="${layer}"]`)?.classList.remove('active');
      return;
    }
    existing?.remove();
    this.closeLayerHelp?.();
    this.container.querySelectorAll('.layer-explain-btn.active').forEach(btn => btn.classList.remove('active'));

    const popup = document.createElement('div');
    popup.className = 'layer-explanation-popup';
    popup.dataset.layer = layer;
    setTrustedHtml(popup, trustedHtml(
      renderLayerExplanationCard(this.getLayerControlLabel(layer), getLayerExplanation(layer), layerExplanationLookup(t)),
      "static layer explanation metadata",
    ));

    const closePopup = (): void => {
      this.clearLayerExplanationOutsideClickHandler();
      popup.remove();
      this.container.querySelector(`.layer-explain-btn[data-layer="${layer}"]`)?.classList.remove('active');
    };

    popup.querySelector('.layer-explanation-close')?.addEventListener('click', closePopup);
    const content = popup.querySelector('.layer-explanation-content');
    content?.addEventListener('wheel', (e) => e.stopPropagation(), { passive: false });
    content?.addEventListener('touchmove', (e) => e.stopPropagation(), { passive: false });

    setTimeout(() => {
      const closeHandler = (e: MouseEvent) => {
        if (!popup.contains(e.target as Node)) {
          closePopup();
        }
      };
      this.layerExplanationOutsideClickHandler = closeHandler;
      document.addEventListener('click', closeHandler);
    }, 100);

    this.container.appendChild(popup);
    this.container.querySelector(`.layer-explain-btn[data-layer="${layer}"]`)?.classList.add('active');
  }

  private showLayerHelp(): void {
    if (this.closeLayerHelp) {
      this.closeLayerHelp();
      return;
    }
    document.querySelector('.layer-help-popup')?.remove();
    this.container.querySelector('.layer-explanation-popup')?.remove();
    this.clearLayerExplanationOutsideClickHandler();
    this.container.querySelectorAll('.layer-explain-btn.active').forEach(btn => btn.classList.remove('active'));

    const popup = document.createElement('div');
    popup.className = 'layer-help-popup';

    const label = (layerKey: string): string => t(`components.deckgl.layers.${layerKey}`).toLocaleUpperCase(getCurrentLanguageTag());
    const staticLabel = (labelKey: string): string => t(`components.deckgl.layerHelp.labels.${labelKey}`).toLocaleUpperCase(getCurrentLanguageTag());
    const helpItem = (layerLabel: string, descriptionKey: string): string =>
      `<div class="layer-help-item"><span>${layerLabel}</span> ${t(`components.deckgl.layerHelp.descriptions.${descriptionKey}`)}</div>`;
    const helpSection = (titleKey: string, items: string[], noteKey?: string): string => `
      <div class="layer-help-section">
        <div class="layer-help-title">${t(`components.deckgl.layerHelp.sections.${titleKey}`)}</div>
        ${items.join('')}
        ${noteKey ? `<div class="layer-help-note">${t(`components.deckgl.layerHelp.notes.${noteKey}`)}</div>` : ''}
      </div>
    `;
    const helpHeader = `
      <div class="layer-help-header">
        <span>${t('components.deckgl.layerHelp.title')}</span>
        <button class="layer-help-close" aria-label="${t('common.close')}">×</button>
      </div>
    `;

    const techHelpContent = `
      ${helpHeader}
      <div class="layer-help-content">
        ${helpSection('techEcosystem', [
      helpItem(label('startupHubs'), 'techStartupHubs'),
      helpItem(label('cloudRegions'), 'techCloudRegions'),
      helpItem(label('techHQs'), 'techHQs'),
      helpItem(label('accelerators'), 'techAccelerators'),
      helpItem(label('aiLabs'), 'techAILabs'),
      helpItem(label('techEvents'), 'techEvents'),
    ])}
        ${helpSection('infrastructure', [
      helpItem(label('underseaCables'), 'infraCables'),
      helpItem(label('aiDataCenters'), 'infraDatacenters'),
      helpItem(label('internetOutages'), 'infraOutages'),
      helpItem(label('cyberThreats'), 'techCyberThreats'),
    ])}
        ${helpSection('naturalEconomic', [
      helpItem(label('naturalEvents'), 'naturalEventsTech'),
      helpItem(label('fires'), 'techFires'),
      helpItem(staticLabel('countries'), 'countriesOverlay'),
    ])}
      </div>
    `;

    const financeHelpContent = `
      ${helpHeader}
      <div class="layer-help-content">
        ${helpSection('financeCore', [
      helpItem(label('stockExchanges'), 'financeExchanges'),
      helpItem(label('financialCenters'), 'financeCenters'),
      helpItem(label('centralBanks'), 'financeCentralBanks'),
      helpItem(label('commodityHubs'), 'financeCommodityHubs'),
      helpItem(label('gulfInvestments'), 'financeGulfInvestments'),
    ])}
        ${helpSection('infrastructureRisk', [
      helpItem(label('underseaCables'), 'financeCables'),
      helpItem(label('pipelines'), 'financePipelines'),
      helpItem(label('internetOutages'), 'financeOutages'),
      helpItem(label('cyberThreats'), 'financeCyberThreats'),
    ])}
        ${helpSection('macroContext', [
      helpItem(label('economicCenters'), 'economicCenters'),
      helpItem(label('strategicWaterways'), 'macroWaterways'),
      helpItem(label('weatherAlerts'), 'weatherAlertsMarket'),
      helpItem(label('canadaRoads'), 'canadaRoads'),
      helpItem(label('canadaAlerts'), 'canadaAlerts'),
      helpItem(label('naturalEvents'), 'naturalEventsMacro'),
    ])}
      </div>
    `;

    const fullHelpContent = `
      ${helpHeader}
      <div class="layer-help-content">
        ${helpSection('timeFilter', [
      helpItem(staticLabel('timeRecent'), 'timeRecent'),
      helpItem(staticLabel('timeExtended'), 'timeExtended'),
    ], 'timeAffects')}
        ${helpSection('geopolitical', [
      helpItem(label('conflictZones'), 'geoConflicts'),
      helpItem(label('intelHotspots'), 'geoHotspots'),
      helpItem(staticLabel('sanctions'), 'geoSanctions'),
      helpItem(label('protests'), 'geoProtests'),
      helpItem(label('ucdpEvents'), 'geoUcdpEvents'),
      helpItem(label('displacementFlows'), 'geoDisplacement'),
    ])}
        ${helpSection('militaryStrategic', [
      helpItem(label('militaryBases'), 'militaryBases'),
      helpItem(label('nuclearSites'), 'militaryNuclear'),
      helpItem(label('gammaIrradiators'), 'militaryIrradiators'),
      helpItem(label('militaryActivity'), 'militaryActivity'),
      helpItem(label('spaceports'), 'militarySpaceports'),
    ])}
        ${helpSection('infrastructure', [
      helpItem(label('underseaCables'), 'infraCablesFull'),
      helpItem(label('pipelines'), 'infraPipelinesFull'),
      helpItem(label('internetOutages'), 'infraOutages'),
      helpItem(label('aiDataCenters'), 'infraDatacenters'),
      helpItem(label('cyberThreats'), 'infraCyberThreats'),
    ])}
        ${helpSection('transport', [
      helpItem(label('shipTraffic'), 'transportShipping'),
      helpItem(label('flightDelays'), 'transportDelays'),
    ])}
        ${helpSection('naturalEconomic', [
      helpItem(label('naturalEvents'), 'naturalEventsFull'),
      helpItem(label('fires'), 'firesFull'),
      helpItem(label('weatherAlerts'), 'weatherAlerts'),
      helpItem(label('canadaRoads'), 'canadaRoads'),
      helpItem(label('canadaAlerts'), 'canadaAlerts'),
      helpItem(label('climateAnomalies'), 'climateAnomalies'),
      helpItem(label('economicCenters'), 'economicCenters'),
      helpItem(label('criticalMinerals'), 'mineralsFull'),
    ])}
        ${helpSection('labels', [
      helpItem(staticLabel('countries'), 'countriesOverlay'),
      helpItem(label('strategicWaterways'), 'waterwaysLabels'),
    ])}
      </div>
    `;

    setTrustedHtml(popup, trustedHtml(SITE_VARIANT === 'tech'
      ? techHelpContent
      : SITE_VARIANT === 'finance'
        ? financeHelpContent
        : fullHelpContent, "legacy direct innerHTML migration"));

    let closeOutsideHandler: ((e: MouseEvent) => void) | null = null;
    let outsideTimer: ReturnType<typeof setTimeout> | null = null;
    const closeKeyHandler = (e: KeyboardEvent) => {
      if (e.key === 'Escape') closePopup();
    };
    const closePopup = () => {
      if (outsideTimer !== null) {
        clearTimeout(outsideTimer);
        outsideTimer = null;
      }
      popup.remove();
      document.removeEventListener('keydown', closeKeyHandler);
      if (closeOutsideHandler) {
        document.removeEventListener('click', closeOutsideHandler);
        closeOutsideHandler = null;
      }
      if (this.closeLayerHelp === closePopup) {
        this.closeLayerHelp = null;
      }
    };
    this.closeLayerHelp = closePopup;

    popup.querySelector('.layer-help-close')?.addEventListener('click', closePopup);
    document.addEventListener('keydown', closeKeyHandler);

    // Prevent scroll events from propagating to map
    const content = popup.querySelector('.layer-help-content');
    if (content) {
      content.addEventListener('wheel', (e) => e.stopPropagation(), { passive: false });
      content.addEventListener('touchmove', (e) => e.stopPropagation(), { passive: false });
    }

    // Close on click outside
    outsideTimer = setTimeout(() => {
      outsideTimer = null;
      if (!popup.isConnected) return;
      closeOutsideHandler = (e: MouseEvent) => {
        if (!popup.contains(e.target as Node)) closePopup();
      };
      document.addEventListener('click', closeOutsideHandler);
    }, 100);

    const host = window.matchMedia('(max-width: 768px)').matches ? document.body : this.container;
    host.appendChild(popup);
  }

  private syncLayerButtons(): void {
    this.container.querySelectorAll<HTMLButtonElement>('.layer-toggle').forEach((btn) => {
      const layer = btn.dataset.layer as keyof MapLayers | undefined;
      if (!layer) return;
      const enabled = Boolean(this.state.layers[layer]);
      btn.classList.toggle('active', enabled);
      btn.setAttribute('aria-pressed', String(enabled));
    });
  }

  /**
   * Seed the zoom override for opt-in layers that are on below their min zoom,
   * so a persisted layer draws at global zoom (#12062). With `prevLayers`, only
   * layers that newly turn on are seeded: an already-enabled layer keeps the
   * override state toggleLayer() chose, so a user who enabled it zoomed in and
   * then zoomed out still sees it auto-hide after an unrelated setLayers().
   */
  private syncZoomOverridesForEnabledLayers(prevLayers?: MapLayers): void {
    for (const layer of MapComponent.OPT_IN_ZOOM_LAYERS) {
      const thresholds = MapComponent.LAYER_ZOOM_THRESHOLDS[layer];
      if (!thresholds) continue;
      if (this.state.layers[layer] && prevLayers?.[layer]) continue;
      if (this.state.layers[layer] && this.state.zoom < thresholds.minZoom) {
        this.layerZoomOverrides[layer] = true;
      } else if (!this.state.layers[layer]) {
        delete this.layerZoomOverrides[layer];
      }
    }
  }

  private createLegend(): HTMLElement {
    const legend = document.createElement('div');
    legend.className = 'map-legend';
    this.legendEl = legend;
    this.updateLegend();
    this.controlDisclosureCleanups.push(bindMapControlDisclosure(this.container, legend, 'legend', t('components.deckgl.legend.title')));
    return legend;
  }

  private updateLegend(): void {
    const legend = this.legendEl;
    if (!legend) return;

    const disclosure = legend.querySelector(':scope > .map-control-disclosure');
    let html: string;

    if (SITE_VARIANT === 'tech') {
      html = `
        <div class="map-legend-item"><span class="legend-dot" style="background:#8b5cf6"></span>${escapeHtml(t('components.deckgl.layers.techHQs'))}</div>
        <div class="map-legend-item"><span class="legend-dot" style="background:#06b6d4"></span>${escapeHtml(t('components.deckgl.layers.startupHubs'))}</div>
        <div class="map-legend-item"><span class="legend-dot" style="background:#f59e0b"></span>${escapeHtml(t('components.deckgl.layers.cloudRegions'))}</div>
        <div class="map-legend-item"><span class="map-legend-icon" style="color:#a855f7">📅</span>${escapeHtml(t('components.deckgl.layers.techEvents'))}</div>
        <div class="map-legend-item"><span class="legend-dot" style="background:#8844ff"></span>${escapeHtml(t('components.deckgl.layers.aiDataCenters'))}</div>
      `;
    } else if (SITE_VARIANT === 'happy') {
      html = `
        <div class="map-legend-item"><span class="map-legend-icon earthquake">●</span>${escapeHtml(t('components.deckgl.layers.naturalEvents'))}</div>
      `;
    } else {
      const items: string[] = [];
      if (this.state.layers.hotspots) {
        items.push(`<div class="map-legend-item"><span class="legend-dot high"></span>${escapeHtml(t('popups.hotspot.levels.high'))}</div>`);
        items.push(`<div class="map-legend-item"><span class="legend-dot elevated"></span>${escapeHtml(t('popups.hotspot.levels.elevated'))}</div>`);
        items.push(`<div class="map-legend-item"><span class="legend-dot low"></span>${escapeHtml(t('popups.monitoring'))}</div>`);
      }
      if (this.state.layers.conflicts) {
        items.push(`<div class="map-legend-item"><span class="map-legend-icon conflict">⚔</span>${escapeHtml(t('modals.search.types.conflict'))}</div>`);
      }
      if (this.state.layers.natural) {
        items.push(`<div class="map-legend-item"><span class="map-legend-icon earthquake">●</span>${escapeHtml(t('modals.search.types.earthquake'))}</div>`);
      }
      if (this.state.layers.weather) {
        items.push(`<div class="map-legend-item"><span class="map-legend-icon apt">⚠</span>${escapeHtml(t('components.deckgl.layers.weatherAlerts'))}</div>`);
      }
      if (this.state.layers.bases) {
        items.push(`<div class="map-legend-item"><span class="legend-dot" style="background:#3b82f6"></span>${escapeHtml(t('components.deckgl.layers.militaryBases'))}</div>`);
      }
      if (this.state.layers.nuclear) {
        items.push(`<div class="map-legend-item"><span class="map-legend-icon">☢</span>${escapeHtml(t('components.deckgl.layers.nuclearSites'))}</div>`);
      }
      if (this.state.layers.protests) {
        items.push(`<div class="map-legend-item"><span class="map-legend-icon">📢</span>${escapeHtml(t('components.deckgl.layers.protests'))}</div>`);
      }
      if (this.state.layers.fires) {
        items.push(`<div class="map-legend-item"><span class="legend-dot fire"></span>${escapeHtml(t('components.deckgl.layers.fires'))}</div>`);
      }
      if (this.state.layers.cyberThreats) {
        items.push(`<div class="map-legend-item"><span class="map-legend-icon apt">⚠</span>APT</div>`);
      }
      if (items.length === 0) {
        items.push(`<div class="map-legend-item"><span class="legend-dot low"></span>${escapeHtml(t('popups.monitoring'))}</div>`);
      }
      html = items.join('');
    }

    setTrustedHtml(legend, trustedHtml(html, "legacy direct innerHTML migration"));
    if (disclosure) {
      legend.prepend(disclosure);
    }
  }

  // A collapsed map (phones start with the map section hidden) has no size, so
  // render() draws nothing and there is no base layer to verify yet. Reads the
  // cached size like render() so a visible map takes no forced reflow (#5017).
  private isCollapsed(): boolean {
    const { width, height } = this.getKnownContainerSize();
    return width === 0 || height === 0;
  }

  private runHealthCheck(): void {
    const svgNode = this.svg.node();
    if (!svgNode || this.isCollapsed()) return;

    // Verify base layer exists and has content
    const baseGroup = svgNode.querySelector('.map-base');
    const countryCount = baseGroup?.querySelectorAll('.country').length ?? 0;

    // If we have country data but no rendered countries, something is wrong
    if (this.countryFeatures && this.countryFeatures.length > 0 && countryCount === 0) {
      console.warn('[Map] Health check: Base layer missing countries, initiating recovery');
      this.baseRendered = false;
      // Also check if d3 selection is stale
      if (baseGroup && this.baseLayerGroup?.node() !== baseGroup) {
        console.warn('[Map] Health check: Stale d3 selection detected');
      }
      this.render();
    }
  }

  private setupZoomHandlers(): void {
    const signal = this.listenerAbort.signal;
    this.container.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'touch' || !(e.target instanceof Node)) return;
      if (this.overlays?.contains(e.target) || this.dynamicLayerGroup?.node()?.contains(e.target)) this.markerPressPointers.add(e.pointerId);
    }, { capture: true, signal });
    // A pointer's release ends only its own press; a finger lifted elsewhere on
    // a touch laptop must not release a mouse press. The rebuild waits until
    // no press is left. Window blur ends every press.
    const endMarkerPress = (e: Event) => {
      if (!this.markerPressPointers?.size) return;
      if (e instanceof PointerEvent) {
        if (!this.markerPressPointers.delete(e.pointerId) || this.markerPressPointers.size) return;
      } else {
        this.markerPressPointers.clear();
      }
      // The click follows pointerup in the same task; scheduleRender() waits for
      // a frame, so the click reaches the marker it was pressed on.
      if (this.dynamicRebuildDeferred) {
        this.dynamicRebuildDeferred = false;
        this.scheduleRender();
      }
    };
    document.addEventListener('pointerup', endMarkerPress, { capture: true, signal });
    document.addEventListener('pointercancel', endMarkerPress, { capture: true, signal });
    window.addEventListener('blur', endMarkerPress, { signal });
    let isDragging = false;
    let lastPos = { x: 0, y: 0 };
    let lastTouchDist = 0;
    let lastTouchCenter = { x: 0, y: 0 };
    const countryClickGesture = createCountryClickGestureTracker();
    const shouldIgnoreInteractionStart = isMapControlTarget;

    // Wheel zoom with smooth delta
    this.container.addEventListener(
      'wheel',
      (e) => {
        // Let open overlays such as the layer list scroll instead of zooming the map.
        if (e.target instanceof Element && e.target.closest(MAP_OVERLAY_SELECTOR)) return;
        e.preventDefault();

        // Check if this is a pinch gesture (ctrlKey is set for trackpad pinch)
        if (e.ctrlKey) {
          // Pinch-to-zoom on trackpad
          const zoomDelta = -e.deltaY * 0.01;
          this.state.zoom = Math.max(1, Math.min(10, this.state.zoom + zoomDelta));
        } else {
          // Two-finger scroll for pan, regular scroll for zoom
          if (Math.abs(e.deltaX) > Math.abs(e.deltaY) * 0.5 || e.shiftKey) {
            // Horizontal scroll or shift+scroll = pan
            const panSpeed = 2 / this.state.zoom;
            this.state.pan.x -= e.deltaX * panSpeed;
            this.state.pan.y -= e.deltaY * panSpeed;
          } else {
            // Vertical scroll = zoom
            const zoomDelta = e.deltaY > 0 ? -0.15 : 0.15;
            this.state.zoom = Math.max(1, Math.min(10, this.state.zoom + zoomDelta));
          }
        }
        this.applyTransform();
      },
      { passive: false, signal }
    );

    // Mouse drag for panning
    this.container.addEventListener('mousedown', (e) => {
      if (shouldIgnoreInteractionStart(e.target)) return;
      if (e.button === 0) { // Left click
        isDragging = true;
        lastPos = { x: e.clientX, y: e.clientY };
        startCountryClickGesture(countryClickGesture, { x: e.clientX, y: e.clientY });
        this.container.style.cursor = 'grabbing';
      }
    }, { signal });

    document.addEventListener('mousemove', (e) => {
      if (!isDragging) return;

      const dx = e.clientX - lastPos.x;
      const dy = e.clientY - lastPos.y;
      updateCountryClickGestureDrag(countryClickGesture, { x: e.clientX, y: e.clientY });

      const panSpeed = 1 / this.state.zoom;
      this.state.pan.x += dx * panSpeed;
      this.state.pan.y += dy * panSpeed;

      lastPos = { x: e.clientX, y: e.clientY };
      this.applyTransform();
    }, { signal });

    document.addEventListener('mouseup', () => {
      if (isDragging) {
        isDragging = false;
        finishCountryClickGesture(countryClickGesture);
        this.container.style.cursor = 'grab';
      }
    }, { signal });

    let touchStartPos = { x: 0, y: 0 };
    let touchDragActive = false;
    let lastDragEndTime = 0;
    const TOUCH_DRAG_THRESHOLD = 8;
    const touchHistory: Array<{ x: number; y: number; t: number }> = [];
    let inertiaRaf = 0;

    // Keep tap starts out of the label-collision pass; arm it only once the
    // gesture actually moves/zooms the viewport.
    this.container.addEventListener('touchstart', (e) => {
      if (shouldIgnoreInteractionStart(e.target)) return;
      cancelAnimationFrame(inertiaRaf);
      const touch1 = e.touches[0];
      const touch2 = e.touches[1];

      if (e.touches.length === 2 && touch1 && touch2) {
        e.preventDefault();
        touchDragActive = false;
        lastTouchDist = Math.hypot(
          touch2.clientX - touch1.clientX,
          touch2.clientY - touch1.clientY
        );
        lastTouchCenter = {
          x: (touch1.clientX + touch2.clientX) / 2,
          y: (touch1.clientY + touch2.clientY) / 2,
        };
      } else if (e.touches.length === 1 && touch1) {
        isDragging = true;
        touchDragActive = false;
        touchStartPos = { x: touch1.clientX, y: touch1.clientY };
        lastPos = { x: touch1.clientX, y: touch1.clientY };
        touchHistory.length = 0;
        touchHistory.push({ x: touch1.clientX, y: touch1.clientY, t: performance.now() });
      }
    }, { passive: false, signal });

    this.container.addEventListener('touchmove', (e) => {
      const touch1 = e.touches[0];
      const touch2 = e.touches[1];

      if (e.touches.length === 2 && touch1 && touch2) {
        // No pinch start was recorded, e.g. it began on map chrome; leave it alone.
        if (lastTouchDist <= 0) return;
        e.preventDefault();

        const dist = Math.hypot(
          touch2.clientX - touch1.clientX,
          touch2.clientY - touch1.clientY
        );
        const scale = dist / lastTouchDist;
        this.state.zoom = Math.max(1, Math.min(10, this.state.zoom * scale));
        lastTouchDist = dist;

        const center = {
          x: (touch1.clientX + touch2.clientX) / 2,
          y: (touch1.clientY + touch2.clientY) / 2,
        };
        const panSpeed = 1 / this.state.zoom;
        this.state.pan.x += (center.x - lastTouchCenter.x) * panSpeed;
        this.state.pan.y += (center.y - lastTouchCenter.y) * panSpeed;
        lastTouchCenter = center;

        this.resumeMobileLabelVisibility();
        this.applyTransform();
      } else if (e.touches.length === 1 && isDragging && touch1) {
        if (!touchDragActive) {
          const dx0 = touch1.clientX - touchStartPos.x;
          const dy0 = touch1.clientY - touchStartPos.y;
          if (Math.hypot(dx0, dy0) < TOUCH_DRAG_THRESHOLD) return;
          touchDragActive = true;
          this.resumeMobileLabelVisibility();
        }

        e.preventDefault();

        const dx = touch1.clientX - lastPos.x;
        const dy = touch1.clientY - lastPos.y;

        const panSpeed = 1 / this.state.zoom;
        this.state.pan.x += dx * panSpeed;
        this.state.pan.y += dy * panSpeed;

        lastPos = { x: touch1.clientX, y: touch1.clientY };
        const now = performance.now();
        touchHistory.push({ x: touch1.clientX, y: touch1.clientY, t: now });
        if (touchHistory.length > 4) touchHistory.shift();

        this.applyTransform();
      }
    }, { passive: false, signal });

    this.container.addEventListener('touchend', () => {
      if (touchDragActive && touchHistory.length >= 2) {
        const last = touchHistory[touchHistory.length - 1]!;
        const first = touchHistory[0]!;
        const dt = (last.t - first.t) / 1000;
        if (dt > 0 && dt < 0.3) {
          let vx = (last.x - first.x) / dt;
          let vy = (last.y - first.y) / dt;
          const panSpeed = 1 / this.state.zoom;
          const decay = 0.92;
          const animate = () => {
            vx *= decay;
            vy *= decay;
            if (Math.abs(vx) < 10 && Math.abs(vy) < 10) return;
            this.state.pan.x += (vx / 60) * panSpeed;
            this.state.pan.y += (vy / 60) * panSpeed;
            this.applyTransform();
            inertiaRaf = requestAnimationFrame(animate);
          };
          inertiaRaf = requestAnimationFrame(animate);
        }
      }
      isDragging = false;
      if (touchDragActive) lastDragEndTime = performance.now();
      touchDragActive = false;
      lastTouchDist = 0;
      touchHistory.length = 0;
    }, { signal });

    this.container.addEventListener('click', (e) => {
      if (shouldIgnoreInteractionStart(e.target)) return;
      if (!this.onCountryClick) return;
      if (performance.now() - lastDragEndTime < 300) return;
      if (shouldSuppressCountryClick(countryClickGesture)) return;
      const containerRect = this.container.getBoundingClientRect();
      const zoom = this.state.zoom;
      const width = this.container.clientWidth;
      const height = this.container.clientHeight;
      const centerOffsetX = (width / 2) * (1 - zoom);
      const centerOffsetY = (height / 2) * (1 - zoom);
      const tx = centerOffsetX + this.state.pan.x * zoom;
      const ty = centerOffsetY + this.state.pan.y * zoom;
      const rawX = (e.clientX - containerRect.left - tx) / zoom;
      const rawY = (e.clientY - containerRect.top - ty) / zoom;
      const projection = this.getProjection(width, height);
      if (!projection.invert) return;
      const coords = projection.invert([rawX, rawY]);
      if (!coords) return;
      const [lon, lat] = coords;
      const hit = getCountryAtCoordinates(lat, lon);
      if (hit) {
        this.onCountryClick({ lat, lon, code: hit.code, name: hit.name });
      }
    }, { signal });

    // Right-click, or a long press on a phone, opens the point lookup as on the globe and deck.gl maps.
    this.container.addEventListener('contextmenu', (e) => {
      if (!this.onMapContextMenu || shouldIgnoreInteractionStart(e.target)) return;
      const point = this.clientToLatLon(e.clientX, e.clientY);
      if (!point) return;
      e.preventDefault();
      const hit = getCountryAtCoordinates(point.lat, point.lon);
      this.onMapContextMenu({ ...point, screenX: e.clientX, screenY: e.clientY, countryCode: hit?.code, countryName: hit?.name });
    }, { signal });
    const removeLongPress = installLongPressContextMenu(this.container, { ignore: shouldIgnoreInteractionStart });
    signal.addEventListener('abort', removeLongPress, { once: true });

    this.container.style.cursor = 'grab';
  }

  private async loadMapData(attempt = 0): Promise<void> {
    if (this.destroyed) return;
    try {
      // Progressive LOD: render first paint immediately from the lightweight
      // 110m topology (105 KB vs 739 KB, ~86% fewer SVG arc vertices). Desktop
      // seamlessly upgrades to 50m on zoom >= 2 via maybeUpgradeWorldTopology().
      const worldResponse = await fetch(worldTopologyUrl(true), { signal: createTimeoutSignal(15_000) });
      if (!worldResponse.ok) throw new Error(`World topology HTTP ${worldResponse.status}`);
      const worldData = await worldResponse.json();
      if (this.destroyed) return;
      this.worldData = worldData;
      if (this.worldData) {
        const countries = topojson.feature(
          this.worldData,
          this.worldData.objects.countries
        );
        this.countryFeatures = 'features' in countries ? countries.features : [countries];
      }
      this.baseRendered = false;
      this.render();
      // Re-render after layout stabilizes to catch full container width.
      this.scheduleRender();
    } catch (e) {
      if (attempt < 2) {
        await new Promise(resolve => setTimeout(resolve, Math.round(500 * 2 ** attempt * (0.5 + Math.random() * 0.5))));
        return this.loadMapData(attempt + 1);
      }
      console.error('Failed to load map data:', e);
    }
  }

  private shouldUpgradeWorldTopology(zoom: number): boolean {
    return !this.destroyed
      && !this.isMobile
      && this.worldData !== null
      && zoom >= HI_RES_WORLD_MIN_ZOOM
      && !this.hiResWorldLoaded
      && !this.hiResWorldLoading
      && this.hiResWorldFailures < HI_RES_WORLD_MAX_FAILURES;
  }

  private async maybeUpgradeWorldTopology(): Promise<void> {
    if (!this.shouldUpgradeWorldTopology(this.state.zoom)) return;
    this.hiResWorldLoading = true;
    try {
      const worldResponse = await fetch(worldTopologyUrl(false), { signal: createTimeoutSignal(15_000) });
      if (this.destroyed) return;
      if (!worldResponse.ok) {
        this.hiResWorldFailures += 1;
        return;
      }
      const hiRes = await worldResponse.json() as WorldTopology;
      if (this.destroyed) return;
      if (!hiRes) {
        this.hiResWorldFailures += 1;
        return;
      }
      this.worldData = hiRes;
      const countries = topojson.feature(hiRes, hiRes.objects.countries);
      this.countryFeatures = 'features' in countries ? countries.features : [countries];
      this.hiResWorldLoaded = true;
      this.baseRendered = false;
      this.scheduleRender();
    } catch {
      // The 110m base map stays on screen.
      this.hiResWorldFailures += 1;
    } finally {
      this.hiResWorldLoading = false;
    }
  }

  private initClusterRenderer(): void {
    // WebGL clustering disabled - just get context for clearing canvas.
    // resolveClusterGlContext() rejects the truthy-but-method-less stub that
    // canvas fingerprint blockers return, which used to crash the whole
    // dynamic-layer render pass from clearClusterCanvas() (WORLDMONITOR-YG/YH).
    this.clusterGl = resolveClusterGlContext(this.clusterCanvas);
  }

  private clearClusterCanvas(): void {
    if (!this.clusterGl) return;
    this.clusterGl.clearColor(0, 0, 0, 0);
    this.clusterGl.clear(this.clusterGl.COLOR_BUFFER_BIT);
  }

  private renderClusterLayer(_projection: GeoProjection): void {
    // WebGL clustering disabled - all layers use HTML markers for visual fidelity
    // (severity colors, emoji icons, magnitude sizing, animations)
    this.wrapper.classList.toggle('cluster-active', false);
    this.clearClusterCanvas();
  }

  public scheduleRender(): void {
    if (this.renderScheduled) return;
    this.renderScheduled = true;
    measure(() => {
      const { width, height } = this.readContainerSize();
      const measuredAt = performance.now();
      mutate(() => {
        if (this.destroyed) {
          this.renderScheduled = false;
          return;
        }
        if (measuredAt - this.lastRenderTime < this.MIN_RENDER_INTERVAL_MS) {
          this.renderScheduled = false;
          this.scheduleRender();
          return;
        }
        this.lastRenderTime = measuredAt;
        this.renderScheduled = false;
        this.renderWithSize(width, height);
      });
    });
  }

  private rememberContainerSize(size: { width: number; height: number }): { width: number; height: number } {
    this.lastContainerSize = size;
    return size;
  }

  private readContainerSize(): { width: number; height: number } {
    return this.rememberContainerSize({
      width: this.container.clientWidth,
      height: this.container.clientHeight,
    });
  }

  private getKnownContainerSize(): { width: number; height: number } {
    return this.lastContainerSize.width > 0 && this.lastContainerSize.height > 0
      ? this.lastContainerSize
      : this.readContainerSize();
  }

  /**
   * A natural event prints its title and size under its icon, so close events
   * (icebergs off South Georgia) printed on top of each other. Keep the text of
   * the largest event in each crowd; the others keep their icon and popup.
   * Zoom moves markers apart or together without a rebuild, so this reruns on
   * every zoom change, and it also shows titles once zoom reaches
   * NAT_EVENT_LABEL_MIN_ZOOM. Hidden rows keep their space (visibility, not
   * display), so an icon never moves off its point. Markers keep a fixed
   * screen size and the text is monospace, so the boxes come from character
   * counts, with no layout read.
   */
  private declutterNaturalEventTexts(zoom: number): void {
    this.naturalEventTextsZoom = zoom;
    const placed: Array<{ left: number; right: number; top: number; bottom: number }> = [];
    for (const text of this.naturalEventTexts) {
      const rows = text.rows.filter((row) => !row.needsZoom || zoom >= NAT_EVENT_LABEL_MIN_ZOOM);
      let clear = false;
      if (rows.length) {
        // The marker column is centred on its point: the icon, then the text rows.
        const x = text.x * zoom;
        const columnTop = text.y * zoom - text.columnHeight / 2;
        const width = Math.max(...rows.map((row) => row.width));
        const box = {
          left: x - width / 2 - 2,
          right: x + width / 2 + 2,
          top: columnTop + Math.min(...rows.map((row) => row.top)) - 1,
          bottom: columnTop + Math.max(...rows.map((row) => row.top + row.height)) + 1,
        };
        clear = !placed.some((p) => box.left < p.right && box.right > p.left && box.top < p.bottom && box.bottom > p.top);
        if (clear) placed.push(box);
      }
      for (const row of text.rows) row.el.style.visibility = clear && rows.includes(row) ? '' : 'hidden';
      // A neighbour's icon would otherwise paint over the shown text.
      text.marker.classList.toggle('nat-event-texted', clear);
    }
  }

  private makeInteractiveMarker(el: HTMLElement, label: string, focusKey?: string): void {
    el.setAttribute('role', 'button');
    el.tabIndex = 0;
    el.dataset.interactiveMarker = '1';
    el.setAttribute('aria-label', label);
    el.title = label;
    if (focusKey) el.dataset.overlayFocusKey = focusKey;
    el.addEventListener('focus', () => {
      if (this.container.scrollLeft !== 0 || this.container.scrollTop !== 0) {
        this.container.scrollLeft = 0;
        this.container.scrollTop = 0;
      }
    });
    el.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        const rect = el.getBoundingClientRect();
        el.dispatchEvent(new MouseEvent('click', {
          bubbles: true,
          cancelable: true,
          clientX: rect.left + rect.width / 2,
          clientY: rect.top + rect.height / 2,
        }));
      }
    });
  }

  private updateInteractiveMarkerTabIndex(el: HTMLElement, width: number, height: number, tx: number, ty: number, zoom: number): void {
    if (width <= 0 || height <= 0) return;
    const x = Number.parseFloat(el.style.left);
    const y = Number.parseFloat(el.style.top);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    const sx = tx + x * zoom;
    const sy = ty + y * zoom;
    const next = sx >= 0 && sx <= width && sy >= 0 && sy <= height ? 0 : -1;
    if (el.tabIndex !== next) el.tabIndex = next;
  }

  /**
   * Coalesce the off-screen tabIndex sweep to the end of a pan/zoom gesture.
   * applyTransform() runs on every pointermove/wheel/inertia frame, where a pan
   * must stay a pure CSS transform (see scheduleOverlayBudgetReplan()).
   */
  private scheduleInteractiveMarkerTabIndexSync(): void {
    if (this.markerTabIndexSyncTimer !== null) clearTimeout(this.markerTabIndexSyncTimer);
    this.markerTabIndexSyncTimer = setTimeout(() => {
      this.markerTabIndexSyncTimer = null;
      if (this.destroyed) return;
      const { width, height } = this.getKnownContainerSize();
      const zoom = this.state.zoom;
      const tx = (width / 2) * (1 - zoom) + this.state.pan.x * zoom;
      const ty = (height / 2) * (1 - zoom) + this.state.pan.y * zoom;
      this.syncInteractiveMarkerTabIndexes(width, height, tx, ty, zoom);
    }, MapComponent.OVERLAY_BUDGET_REPLAN_SETTLE_MS);
  }

  private syncInteractiveMarkerTabIndexes(width: number, height: number, tx: number, ty: number, zoom: number): void {
    if (!this.overlays || width <= 0 || height <= 0) return;
    const markers = this.overlays.querySelectorAll<HTMLElement>('[data-interactive-marker="1"]');
    for (const el of markers) {
      this.updateInteractiveMarkerTabIndex(el, width, height, tx, ty, zoom);
    }
  }

  private appendOverlay(node: Node): void {
    if (node instanceof HTMLElement) {
      if (!node.hasAttribute('aria-label') && node.title) {
        node.setAttribute('aria-label', node.title);
      }
      if (node.dataset.interactiveMarker === '1') {
        const { width, height } = this.getKnownContainerSize();
        const zoom = this.state.zoom;
        const tx = (width / 2) * (1 - zoom) + this.state.pan.x * zoom;
        const ty = (height / 2) * (1 - zoom) + this.state.pan.y * zoom;
        this.updateInteractiveMarkerTabIndex(node, width, height, tx, ty, zoom);
      }
    }
    (this.overlayAppendTarget ?? this.overlays).appendChild(node);
  }

  public render(): void {
    if (this.destroyed) return;
    const now = performance.now();
    if (now - this.lastRenderTime < this.MIN_RENDER_INTERVAL_MS) {
      this.scheduleRender();
      return;
    }
    this.lastRenderTime = now;

    // Use the ResizeObserver-maintained cache instead of a live clientWidth/
    // clientHeight read: render() fires repeatedly as data streams in on boot,
    // and each live read interleaved with the prior tick's SVG writes forces a
    // synchronous layout (the #5017 boot reflow). getKnownContainerSize() falls
    // back to a live read only when the cache is still empty (first paint).
    const { width, height } = this.getKnownContainerSize();
    this.renderWithSize(width, height);
  }

  private renderWithSize(width: number, height: number): void {
    if (this.destroyed) return;
    this.rememberContainerSize({ width, height });

    // Skip render if container has no dimensions (tab throttled, hidden, etc.)
    if (width === 0 || height === 0) {
      return;
    }

    // Simple viewBox matching container - keeps SVG and overlays aligned
    if (!this.svg) return;
    this.svg.attr('viewBox', `0 0 ${width} ${height}`);

    // CRITICAL: Always refresh d3 selections from actual DOM to prevent stale references
    // D3 selections can become stale if the DOM is modified externally
    const svgNode = this.svg.node();
    if (!svgNode) return;

    // Query DOM directly for layer groups
    const existingBase = svgNode.querySelector('.map-base') as SVGGElement | null;
    const existingDynamic = svgNode.querySelector('.map-dynamic') as SVGGElement | null;

    // Recreate layer groups if missing or if d3 selections are stale
    const baseStale = !existingBase || this.baseLayerGroup?.node() !== existingBase;
    const dynamicStale = !existingDynamic || this.dynamicLayerGroup?.node() !== existingDynamic;

    if (baseStale || dynamicStale) {
      // Clear any orphaned groups and create fresh ones
      svgNode.querySelectorAll('.map-base, .map-dynamic').forEach(el => el.remove());
      this.baseLayerGroup = this.svg.append('g').attr('class', 'map-base');
      this.dynamicLayerGroup = this.svg.append('g').attr('class', 'map-dynamic');
      this.baseRendered = false;
      console.warn('[Map] Layer groups recreated - baseStale:', baseStale, 'dynamicStale:', dynamicStale);
    }

    // Double-check selections are valid after recreation
    if (!this.baseLayerGroup?.node() || !this.dynamicLayerGroup?.node()) {
      console.error('[Map] Failed to create layer groups');
      return;
    }

    // Check if base layer has actual country content (not just empty group)
    const countryCount = this.baseLayerGroup.node()!.querySelectorAll('.country').length;
    const shouldRenderBase = !this.baseRendered || countryCount === 0 || width !== this.baseWidth || height !== this.baseHeight;

    // Warn only when loaded country shapes went missing. Before the topology
    // arrives, an empty base layer is expected and the load re-renders it.
    if (shouldRenderBase && countryCount === 0 && this.baseRendered && this.countryFeatures?.length) {
      console.warn('[Map] Base layer missing countries, forcing re-render. countryFeatures:', this.countryFeatures.length);
    }

    if (shouldRenderBase) {
      this.keepCenterAcrossResize(width, height);
      this.baseWidth = width;
      this.baseHeight = height;
      // Use native DOM clear for guaranteed effect
      const baseNode = this.baseLayerGroup.node()!;
      while (baseNode.firstChild) baseNode.removeChild(baseNode.firstChild);

      // Background - extend well beyond viewBox to cover pan/zoom transforms
      // 3x size in each direction ensures no black bars when panning
      this.baseLayerGroup
        .append('rect')
        .attr('x', -width)
        .attr('y', -height)
        .attr('width', width * 3)
        .attr('height', height * 3)
        .attr('fill', getCSSColor('--map-bg'));

      // Grid
      this.renderGrid(this.baseLayerGroup, width, height);

      // Setup projection for base elements
      const baseProjection = this.getProjection(width, height);
      const basePath = geoPath().projection(baseProjection);

      // Graticule
      this.renderGraticule(this.baseLayerGroup, basePath);

      // Countries
      this.renderCountries(this.baseLayerGroup, basePath);
      this.applyFocusOutline();
      this.baseRendered = true;
    }

    // Defer the first dynamic-overlay pass off the first-paint critical path. The base map
    // (countries) above is enough for LCP; the dynamic layer below (cables/pipelines/
    // conflicts/AIS/cluster markers/overlays) is the heavy synchronous cost (#4429 — ~1.3s
    // of mobile boot scripting, the #1 mobile-TBT contributor since mobile uses this SVG
    // renderer). After first paint, render fully so interactions update overlays immediately.
    if (!this.initialDynamicRendered) {
      if (!this.initialDynamicScheduled) {
        this.initialDynamicScheduled = true;
        // First paint: build the dynamic layers off the critical path AND chunked into
        // sub-50ms tasks (#4442), so the overlay build is neither blocking nor one long task.
        scheduleAfterFirstPaint(() => { void this.renderInitialDynamicPass(); });
      }
      this.applyTransform(false);
      return;
    }

    // Steady state (post first-paint): build the dynamic layers synchronously so interactions
    // (zoom/pan/toggle/theme) update overlays immediately. renderDynamicLayers takes no await
    // when chunk=false, so this runs to completion before returning.
    void this.renderDynamicLayers(width, height);

    // POST-RENDER VERIFICATION: Ensure base layer actually rendered
    // This catches silent failures where d3 operations didn't stick
    if (this.baseRendered && this.countryFeatures && this.countryFeatures.length > 0) {
      const verifyCount = this.baseLayerGroup?.node()?.querySelectorAll('.country').length ?? 0;
      if (verifyCount === 0) {
        console.error('[Map] POST-RENDER: Countries failed to render despite baseRendered=true. Forcing full rebuild.');
        this.baseRendered = false;
        // Schedule a retry on next frame instead of immediate recursion
        this.scheduleRender();
        return;
      }
    }

    this.applyTransform(false);
  }

  // Builds the dynamic overlay layers (cables/pipelines/conflicts/AIS/cluster/overlays).
  // When `chunk` is true, yields between layers so the build runs as several sub-50ms tasks
  // instead of one long task (#4442). Steady-state callers pass chunk=false → no await is
  // reached, so it runs synchronously. The re-entrancy token lets a chunked pass bail once a
  // newer render (which bumps the token and rebuilds) has superseded it.
  private async renderDynamicLayers(width: number, height: number, chunk = false): Promise<void> {
    if (this.markerPressPointers?.size) {
      this.dynamicRebuildDeferred = true;
      return;
    }
    const dynamicGroup = this.dynamicLayerGroup;
    const dynamicNode = dynamicGroup?.node();
    if (!dynamicGroup || !dynamicNode) return;
    const token = ++this.dynamicRenderToken;

    // Rebuild dynamic layer - native DOM clear for reliability
    while (dynamicNode.firstChild) dynamicNode.removeChild(dynamicNode.firstChild);
    dynamicGroup.append('g').attr('class', 'overlays-svg');

    const projection = this.getProjection(width, height);
    // Update country fills (sanctions toggle without rebuilding geometry)
    this.updateCountryFills();

    const steps: Array<() => void> = [];
    if (this.state.layers.cables) steps.push(() => this.renderCables(projection));
    if (this.state.layers.pipelines) steps.push(() => this.renderPipelines(projection));
    if (this.state.layers.conflicts) steps.push(() => this.renderConflicts(projection));
    if (this.state.layers.ais) steps.push(() => this.renderAisDensity(projection));
    steps.push(() => this.renderClusterLayer(projection));
    steps.push(() => this.renderOverlays(projection));
    if (this.orbitalTrack) steps.push(() => this.renderOrbitalTrack(projection));
    if (this.orbitalTarget) steps.push(() => this.renderOrbitalTarget(projection));

    for (let i = 0; i < steps.length; i++) {
      if (chunk && (this.destroyed || token !== this.dynamicRenderToken)) return;
      steps[i]?.();
      if (chunk && i < steps.length - 1) await yieldToMain();
    }
  }

  // First-paint dynamic pass: the base map is already painted, so build the overlays chunked
  // (off the critical path + split into sub-50ms tasks). Steady-state renders run synchronously.
  private async renderInitialDynamicPass(): Promise<void> {
    if (this.destroyed || !this.svg) return;
    const { width, height } = this.getKnownContainerSize();
    if (this.destroyed) return;
    if (width === 0 || height === 0) return; // next real render handles it
    this.initialDynamicRendered = true;
    await this.renderDynamicLayers(width, height, true);
    if (!this.destroyed) this.applyTransform(false);
  }

  private renderGrid(
    group: Selection<SVGGElement, unknown, null, undefined>,
    width: number,
    height: number,
    yStart = 0
  ): void {
    const gridGroup = group.append('g').attr('class', 'grid');
    const patternId = 'map-bg-grid-pattern';
    const defs = gridGroup.append('defs');
    const pattern = defs
      .append('pattern')
      .attr('id', patternId)
      .attr('width', 20)
      .attr('height', 20)
      .attr('patternUnits', 'userSpaceOnUse');
    pattern
      .append('path')
      .attr('d', 'M 20 0 L 0 0 0 20')
      .attr('fill', 'none')
      .attr('stroke', getCSSColor('--map-grid'))
      .attr('stroke-width', 0.5);

    gridGroup
      .append('rect')
      .attr('x', -width)
      .attr('y', yStart - height)
      .attr('width', width * 3)
      .attr('height', height * 3)
      .attr('fill', `url(#${patternId})`);
  }

  private getProjection(width: number, height: number): GeoProjection {
    // Equirectangular with cropped latitude range (72°N to 56°S = 128°)
    // Shows Greenland/Iceland while trimming extreme polar regions
    const LAT_NORTH = 72;  // Includes Greenland (extends to ~83°N but 72 shows most)
    const LAT_SOUTH = -56; // Just below Tierra del Fuego
    const LAT_RANGE = LAT_NORTH - LAT_SOUTH; // 128°
    const LAT_CENTER = (LAT_NORTH + LAT_SOUTH) / 2; // 8°N

    // Scale to fit: 360° longitude in width, 128° latitude in height
    const scaleForWidth = width / (2 * Math.PI);
    const scaleForHeight = height / (LAT_RANGE * Math.PI / 180);
    const scale = Math.min(scaleForWidth, scaleForHeight);

    return geoEquirectangular()
      .scale(scale)
      .center([0, LAT_CENTER])
      .translate([width / 2, height / 2]);
  }

  private renderGraticule(
    group: Selection<SVGGElement, unknown, null, undefined>,
    path: GeoPath
  ): void {
    const graticule = geoGraticule();
    group
      .append('path')
      .datum(graticule())
      .attr('class', 'graticule')
      .attr('d', path)
      .attr('fill', 'none')
      .attr('stroke', getCSSColor('--map-stroke'))
      .attr('stroke-width', 0.4);
  }

  private renderCountries(
    group: Selection<SVGGElement, unknown, null, undefined>,
    path: GeoPath
  ): void {
    if (!this.countryFeatures) return;

    group
      .selectAll('.country')
      .data(this.countryFeatures)
      .enter()
      .append('path')
      .attr('class', 'country')
      .attr('d', path as unknown as string)
      .attr('fill', getCSSColor('--map-country'))
      .attr('stroke', getCSSColor('--map-stroke'))
      .attr('stroke-width', 0.7);
  }

  private renderCables(projection: GeoProjection): void {
    if (!this.dynamicLayerGroup) return;
    const cableGroup = this.dynamicLayerGroup.append('g').attr('class', 'cables');

    UNDERSEA_CABLES.forEach((cable) => {
      const lineGenerator = d3Line<[number, number]>()
        .x((d) => projection(d)?.[0] ?? 0)
        .y((d) => projection(d)?.[1] ?? 0);

      const isHighlighted = this.highlightedAssets.cable.has(cable.id);
      const cableAdvisory = this.getCableAdvisory(cable.id);
      const advisoryClass = cableAdvisory ? `cable-${cableAdvisory.severity}` : '';
      const healthRecord = this.healthByCableId[cable.id];
      const healthClass = healthRecord?.status === 'fault' ? 'cable-health-fault' : healthRecord?.status === 'degraded' ? 'cable-health-degraded' : '';
      const highlightClass = isHighlighted ? 'asset-highlight asset-highlight-cable' : '';

      const pathData = getCableSegments(cable)
        .map((segment) => lineGenerator(segment))
        .filter((d): d is string => Boolean(d))
        .join(' ');
      if (!pathData) return;

      const path = cableGroup
        .append('path')
        .attr('class', `cable-path ${advisoryClass} ${healthClass} ${highlightClass}`.trim())
        .attr('d', pathData);

      path.append('title').text(cable.name);

      path.on('click', (event: MouseEvent) => {
        event.stopPropagation();
        const rect = this.container.getBoundingClientRect();
        this.popup.show({
          type: 'cable',
          data: cable,
          x: event.clientX - rect.left,
          y: event.clientY - rect.top,
        });
      });
    });
  }

  private renderPipelines(projection: GeoProjection): void {
    if (!this.dynamicLayerGroup) return;
    const pipelineGroup = this.dynamicLayerGroup.append('g').attr('class', 'pipelines');
    if (!this.destroyed) {
      this.unsubscribePipelineRoutes?.();
      this.unsubscribePipelineRoutes = ensurePipelineRoutes(this.onPipelineRoutesLoaded);
    }

    // Catalog pipelines follow their GEM route where the route files have one; a multi-line
    // route draws one path per line.
    resolveStaticPipelineRoutes(PIPELINES, getCachedPipelineRoutes()).forEach((pipeline) => {
      const lineGenerator = d3Line<[number, number]>()
        .x((d) => projection(d)?.[0] ?? 0)
        .y((d) => projection(d)?.[1] ?? 0)
        .curve(curveCardinal.tension(0.5));

      const color = PIPELINE_COLORS[pipeline.type] || getCSSColor('--text-dim');
      const opacity = pipeline.approximate ? 0.45 : 0.85;
      const dashArray = pipeline.status === 'construction' ? '4,2' : 'none';

      const isHighlighted = this.highlightedAssets.pipeline.has(pipeline.id);
      const path = pipelineGroup
        .append('path')
        .attr('class', `pipeline-path pipeline-${pipeline.type} pipeline-${pipeline.status}${isHighlighted ? ' asset-highlight asset-highlight-pipeline' : ''}`)
        .attr('d', lineGenerator(pipeline.points))
        .attr('fill', 'none')
        .attr('stroke', color)
        .attr('stroke-width', 2.5)
        .attr('stroke-opacity', opacity)
        .attr('stroke-linecap', 'round')
        .attr('stroke-linejoin', 'round');

      if (dashArray !== 'none') {
        path.attr('stroke-dasharray', dashArray);
      }

      path.append('title').text(`${pipeline.name} (${(lookupLabel('popups.pipeline.types', pipeline.type) ?? pipeline.type).toLocaleUpperCase(getCurrentLanguageTag())})`);

      path.on('click', (event: MouseEvent) => {
        event.stopPropagation();
        const rect = this.container.getBoundingClientRect();
        this.popup.show({
          type: 'pipeline',
          data: pipeline,
          x: event.clientX - rect.left,
          y: event.clientY - rect.top,
        });
      });
    });
  }

  private renderConflicts(projection: GeoProjection): void {
    if (!this.dynamicLayerGroup) return;
    const conflictGroup = this.dynamicLayerGroup.append('g').attr('class', 'conflicts');

    CONFLICT_ZONES.forEach((zone) => {
      const points = zone.coords
        .map((c) => projection(c as [number, number]))
        .filter((p): p is [number, number] => p !== null);

      if (points.length > 0) {
        conflictGroup
          .append('polygon')
          .attr('class', 'conflict-zone')
          .attr('points', points.map((p) => p.join(',')).join(' '));
        // Labels are now rendered as HTML overlays in renderConflictLabels()
      }
    });
  }


  private updateCountryFills(): void {
    if (!this.baseLayerGroup || !this.countryFeatures) return;

    const sanctionColors: Record<string, string> = {
      severe: 'rgba(255, 0, 0, 0.35)',
      high: 'rgba(255, 100, 0, 0.25)',
      moderate: 'rgba(255, 200, 0, 0.2)',
    };
    const defaultFill = getCSSColor('--map-country');
    const useSanctions = this.state.layers.sanctions;

    this.baseLayerGroup.selectAll('.country').each(function (datum) {
      const el = select(this);
      const id = datum as { id?: number };
      if (!useSanctions) {
        el.attr('fill', defaultFill);
        return;
      }
      if (id?.id !== undefined && SANCTIONED_COUNTRIES[id.id]) {
        const level = SANCTIONED_COUNTRIES[id.id];
        if (level) {
          el.attr('fill', sanctionColors[level] || defaultFill);
          return;
        }
      }
      el.attr('fill', defaultFill);
    });
  }

  // Generic marker clustering - groups markers within pixelRadius into clusters
  // groupKey function ensures only items with same key can cluster (e.g., same city)
  private clusterMarkers<T extends { lat: number; lon: number }>(
    // readonly so a budget-filtered feed (#7112) can be passed straight in
    // without a defensive copy; the body only reads from it.
    items: readonly T[],
    projection: GeoProjection,
    pixelRadius: number,
    getGroupKey?: (item: T) => string
  ): Array<{ items: T[]; center: [number, number]; pos: [number, number] }> {
    const n = items.length;
    if (n === 0) return [];

    // Pre-project valid markers once and index into a spatial hash grid of cell
    // size `pixelRadius` so neighbor search is O(1) amortized instead of O(n^2)
    // with n^2 D3 projections.
    const cellSize = Math.max(1, pixelRadius);
    const radiusSq = pixelRadius * pixelRadius;
    const xs = new Float64Array(n);
    const ys = new Float64Array(n);
    const valid = new Uint8Array(n);
    const assigned = new Uint8Array(n);
    const groupKeys = getGroupKey ? new Array<string | undefined>(n) : null;
    const grid = new Map<number, number[]>();

    // Pack signed integer cell coords into a single safe JS integer key.
    const cellKey = (cx: number, cy: number): number => (cx + 1_048_576) * 2_097_152 + (cy + 1_048_576);

    for (let i = 0; i < n; i++) {
      const item = items[i]!;
      if (!Number.isFinite(item.lat) || !Number.isFinite(item.lon)) continue;
      const pos = projection([item.lon, item.lat]);
      if (!pos || !Number.isFinite(pos[0]) || !Number.isFinite(pos[1])) continue;
      valid[i] = 1;
      xs[i] = pos[0];
      ys[i] = pos[1];
      if (groupKeys && getGroupKey) groupKeys[i] = getGroupKey(item);
      const cx = Math.floor(pos[0] / cellSize);
      const cy = Math.floor(pos[1] / cellSize);
      const key = cellKey(cx, cy);
      let bucket = grid.get(key);
      if (!bucket) {
        bucket = [];
        grid.set(key, bucket);
      }
      bucket.push(i);
    }

    const clusters: Array<{ items: T[]; center: [number, number]; pos: [number, number] }> = [];
    const matches: number[] = [];

    for (let i = 0; i < n; i++) {
      if (!valid[i] || assigned[i]) continue;

      const item = items[i]!;
      const px = xs[i]!;
      const py = ys[i]!;
      const itemKey = groupKeys ? groupKeys[i] : undefined;

      const cluster: T[] = [item];
      assigned[i] = 1;
      let sumLat = item.lat;
      let sumLon = item.lon;

      const cx = Math.floor(px / cellSize);
      const cy = Math.floor(py / cellSize);
      matches.length = 0;
      for (let ox = -1; ox <= 1; ox++) {
        for (let oy = -1; oy <= 1; oy++) {
          const bucket = grid.get(cellKey(cx + ox, cy + oy));
          if (!bucket) continue;
          for (let b = 0; b < bucket.length; b++) {
            const j = bucket[b]!;
            if (j <= i || assigned[j]) continue;
            if (groupKeys && groupKeys[j] !== itemKey) continue;
            const dx = px - xs[j]!;
            const dy = py - ys[j]!;
            if (dx * dx + dy * dy <= radiusSq) matches.push(j);
          }
        }
      }
      // Grid cells come out in cell order. Sorting restores input order, so the item list and the
      // floating-point sums match the original pairwise scan exactly.
      if (matches.length > 1) matches.sort((a, b) => a - b);
      for (let m = 0; m < matches.length; m++) {
        const j = matches[m]!;
        const other = items[j]!;
        cluster.push(other);
        assigned[j] = 1;
        sumLat += other.lat;
        sumLon += other.lon;
      }

      const centerLat = sumLat / cluster.length;
      const centerLon = sumLon / cluster.length;
      const centerPos = cluster.length === 1 ? ([px, py] as [number, number]) : projection([centerLon, centerLat]);
      const finalPos: [number, number] =
        centerPos && Number.isFinite(centerPos[0]) && Number.isFinite(centerPos[1])
          ? centerPos
          : [px, py];

      clusters.push({
        items: cluster,
        center: [centerLon, centerLat],
        pos: finalPos,
      });
    }

    return clusters;
  }

  private isLayerZoomVisible(layer: keyof MapLayers): boolean {
    if (!this.state.layers[layer]) return false;
    const thresholds = MapComponent.LAYER_ZOOM_THRESHOLDS[layer];
    if (!thresholds) return true;
    return Boolean(this.layerZoomOverrides[layer]) || this.state.zoom >= thresholds.minZoom;
  }

  /**
   * Chooses which overlay markers this render pass is allowed to create (#7112).
   *
   * `renderOverlays` rebuilds every HTML marker from scratch on every render, and
   * each marker is a `<div>` with its own `click` listener. With an uncapped feed
   * that makes both the live DOM size and the renderer's detached-node count a
   * function of upstream traffic: production measured 2,088 overlay markers on a
   * desktop cold load (1,502 of them military vessels), 17.4k renderer nodes and
   * 2.8k listeners at rest, spiking to 49.7k / 21.5k while a rebuild's previous
   * generation waited for GC. Desktop reaches this path whenever the client has
   * no hardware WebGL2 context, which is the normal state of a lab runner.
   *
   * The selection is the globe's (#5368) — same module, same ceilings, so a
   * client that falls back from Deck to SVG does not silently change how much of
   * a layer it can see. The plan is stored as the set of markers to WITHHOLD, so
   * a feed absent from the plan renders in full rather than disappearing.
   */
  /**
   * The exact slice of each filtered feed that `renderOverlays` will draw.
   *
   * The budget plan and the render loops MUST agree on these (#7112). Planning
   * on the unfiltered field instead would let the budget spend its fair share
   * on markers the loop then filters away: a 24-hour time filter over a
   * 2,000-event earthquake feed would keep the 300 largest of all time, most of
   * them outside the window, and render a fraction of what the ceiling allows.
   */
  private overlayFeedSlices(): {
    quakes: readonly Earthquake[];
    iranEvents: readonly IranEvent[];
    aircraft: readonly PositionSample[];
    protests: readonly SocialUnrestEvent[];
    conflictEvents: readonly AcledConflictEvent[];
    weather: readonly WeatherAlert[];
    news: readonly MapComponent['newsLocations'][number][];
    naturalEvents: readonly NaturalEvent[];
    radiationObservations: readonly RadiationObservation[];
    outages: readonly InternetOutage[];
    cableAdvisories: readonly CableAdvisory[];
    flightDelays: readonly AirportDelayAlert[];
    militaryFlights: readonly MilitaryFlight[];
    militaryFlightClusters: readonly MilitaryFlightCluster[];
    militaryVessels: readonly MilitaryVessel[];
    militaryVesselClusters: readonly MilitaryVesselCluster[];
    fires: readonly MapComponent['firmsFireData'][number][];
  } {
    const withinTimeRange = <T extends { occurredAt: number }>(items: readonly T[]): readonly T[] => (
      this.state.timeRange === 'all'
        ? items
        : items.filter((item) => item.occurredAt >= Date.now() - this.getTimeRangeMs())
    );
    // Each feed is emptied when its layer is off before any filtering runs, so
    // this method costs no more per render than the guarded blocks it replaced.
    // renderOverlays is on the pan/zoom path.
    const layers = this.state.layers;
    const activeQuakes = layers.natural ? this.earthquakes : [];
    const activeIranEvents = layers.iranAttacks ? this.filterByTime(this.iranEvents, (event) => event.timestamp) : [];
    const filteredQuakes = withinTimeRange(activeQuakes);
    return {
      quakes: this.isMobile ? capEarthquakesForMobile(filteredQuakes) : filteredQuakes,
      iranEvents: this.isMobile ? capIranEventsForMobile(activeIranEvents) : activeIranEvents,
      // Already capped at 200 by the render loop; planned on the same slice so
      // the budget cannot spend share on the 201st position onwards.
      aircraft: layers.flights ? this.aircraftPositions.slice(0, 200) : [],
      // Media mentions stay visible without borrowing incident severity.
      protests: layers.protests
        ? this.filterByTime(this.protests, (event) => event.time)
          .filter((event) => event.sourceType === 'gdelt' || event.eventType === 'riot' || event.severity === 'high')
        : [],
      conflictEvents: withinTimeRange(layers.conflicts ? this.conflictEvents : []),
      // `centroid` is optional on WeatherAlert and the render loop skips an alert
      // without one, so an alert that can never become a marker must not be
      // budgeted: it would inflate the `weather` group that fairShareCap sizes
      // every other layer against, and overstate `total` in the shown/total badge
      // with markers that were never renderable. Same plan/loop agreement rule as
      // the earthquake slice (3356f19c8) — this is the only other feed with a
      // per-marker data precondition; the `newsCount === 0` skips sit on exempt
      // groups, which are outside the budget entirely.
      // One entry per marker: alerts sharing a point draw one marker that opens
      // all of them (#11863), so the budget counts that marker once and can
      // never cut part of a group.
      weather: layers.weather ? this.weatherMarkerAlerts() : [],
      news: this.newsLocations.filter((item) => {
        if (!Number.isFinite(item.lat) || !Number.isFinite(item.lon)) return false;
        if (this.state.timeRange === 'all') return true;
        const timestamp = item.timestamp?.getTime();
        return timestamp == null || !Number.isFinite(timestamp) || timestamp >= Date.now() - this.getTimeRangeMs();
      }),
      // Same fields DeckGLMap.buildLayers filters on, so both renderers show the
      // same records for a given TIME RANGE.
      naturalEvents: layers.natural ? this.filterByTime(this.naturalEvents, (event) => event.date) : [],
      radiationObservations: layers.radiationWatch
        ? this.filterByTime(this.radiationObservations, (observation) => observation.observedAt)
        : [],
      outages: layers.outages
        ? (() => {
          const now = Date.now();
          const outageCutoff = outageTimeRangeCutoff(this.state.timeRange, now);
          const inRange = outageCutoff == null
            ? this.outages
            : this.outages.filter((outage) => intervalOverlapsTimeRange(outage.pubDate, outage.endDate, outageCutoff, now));
          return inRange.filter((outage) => hasPlottableCoords(outage.lat, outage.lon));
        })()
        : [],
      cableAdvisories: layers.cables ? this.filterByTime(this.cableAdvisories, (advisory) => advisory.reported) : [],
      flightDelays: layers.flights ? this.filterByTime(this.flightDelays, (delay) => delay.updatedAt) : [],
      militaryFlights: layers.military ? this.filterByTime(this.militaryFlights, (flight) => flight.lastSeen) : [],
      militaryFlightClusters: layers.military
        ? this.militaryFlightClusters.flatMap((cluster) => {
          const flights = this.filterByTime(cluster.flights ?? [], (flight) => flight.lastSeen);
          return flights.length === 0 ? [] : [{ ...cluster, flights: [...flights], flightCount: flights.length }];
        })
        : [],
      militaryVessels: layers.military ? this.filterByTime(this.militaryVessels, (vessel) => vessel.lastAisUpdate) : [],
      militaryVesselClusters: layers.military
        ? this.militaryVesselClusters.flatMap((cluster) => {
          const vessels = this.filterByTime(cluster.vessels ?? [], (vessel) => vessel.lastAisUpdate);
          return vessels.length === 0 ? [] : [{ ...cluster, vessels: [...vessels], vesselCount: vessels.length }];
        })
        : [],
      fires: layers.fires ? this.filterByTime(this.firmsFireData, (fire) => fire.detected_at ?? fire.acq_date) : [],
    };
  }

  /** Mirrors DeckGLMap.filterByTime: a record without a parseable date stays visible. */
  private filterByTime<T>(
    items: readonly T[],
    getTime: (item: T) => Date | string | number | null | undefined,
  ): readonly T[] {
    if (this.state.timeRange === 'all') return items;
    const cutoff = Date.now() - this.getTimeRangeMs();
    return items.filter((item) => {
      const value = getTime(item);
      if (value == null) return true;
      const timestamp = value instanceof Date ? value.getTime() : new Date(value).getTime();
      return !Number.isFinite(timestamp) || timestamp >= cutoff;
    });
  }

  private planOverlayMarkerBudget(
    projection: GeoProjection,
    slices: ReturnType<MapComponent['overlayFeedSlices']>,
  ): void {
    const groups: GlobeMarkerGroup<unknown>[] = [];
    const add = (
      layer: string,
      markers: readonly unknown[],
      // Only the tuning knobs, mirroring GlobeMap.flushMarkers: spreading a full
      // Partial would let a caller overwrite the layer/markers just set.
      extra: Pick<Partial<GlobeMarkerGroup<unknown>>, 'rank' | 'exempt'> = {},
    ): void => { if (markers.length) groups.push({ layer, markers, ...extra }); };

    const layers = this.state.layers;
    add('news', slices.news);
    if (layers.waterways) add('waterways', STRATEGIC_WATERWAYS);
    if (layers.ais) {
      add('ais', this.aisDisruptions);
      add('ais', this.filterByTime(this.ukmtoIncidents, item => item.occurredAt));
      add('ais', PORTS);
    }
    if (layers.cyberThreats && SITE_VARIANT !== 'tech') add('cyberThreats', this.aptGroups);
    // The zoom gates below mirror the render conditions exactly: a group that
    // is planned but not rendered would spend fair share it never uses, and
    // tighten the cap on the layers that do render.
    if (this.isLayerZoomVisible('nuclear')) add('nuclear', NUCLEAR_FACILITIES);
    if (layers.irradiators) add('irradiators', GAMMA_IRRADIATORS);
    if (layers.conflicts) {
      add('conflicts', CONFLICT_ZONES);
      add('conflicts', slices.conflictEvents, { rank: (m) => (m as AcledConflictEvent).fatalities ?? 0 });
    }
    // The mobile-trimmed slice, i.e. exactly what the loop iterates. Planning the
    // untrimmed field here would spend this layer's fair share on events the
    // MOBILE_MAX_IRAN_EVENTS cut then discards — the same slice/loop mismatch
    // that 3356f19c8 fixed for earthquakes.
    if (layers.iranAttacks) add('iranAttacks', slices.iranEvents);
    if (layers.hotspots) add('hotspots', this.hotspots);
    if (this.isLayerZoomVisible('bases')) add('bases', this.getMilitaryBasesForRender());
    if (layers.natural) {
      add('natural', slices.quakes, { rank: (m) => (m as Earthquake).magnitude ?? 0 });
      add('natural', slices.naturalEvents);
    }
    if (layers.economic) add('economic', ECONOMIC_CENTERS);
    if (layers.reservoirLevels) add('reservoirLevels', this.reservoirLevels);
    if (layers.weather) add('weather', slices.weather);
    if (layers.radiationWatch) add('radiationWatch', slices.radiationObservations);
    if (layers.outages) add('outages', slices.outages);
    if (layers.cables) {
      add('cables', slices.cableAdvisories);
      add('cables', this.repairShips);
    }
    if (layers.datacenters) add('datacenters', RENDERABLE_AI_DATA_CENTERS);
    if (layers.spaceports) add('spaceports', SPACEPORTS);
    if (layers.minerals) add('minerals', CRITICAL_MINERALS);
    if (layers.startupHubs) add('startupHubs', STARTUP_HUBS);
    if (layers.cloudRegions) add('cloudRegions', CLOUD_REGIONS);
    if (layers.techHQs) add('techHQs', TECH_HQS);
    if (layers.accelerators) add('accelerators', ACCELERATORS);
    if (layers.aiLabs) add('aiLabs', AI_RESEARCH_LAB_SITES);
    if (layers.techEvents) add('techEvents', this.techEvents);
    if (layers.displacement) {
      add('displacement', this.crossBorderPoints);
      for (const markers of [this.displacementFlows, this.internalDisplacement, this.displacementEvents]) {
        add('displacement', markers, { rank: item => (item as DisplacementMarker).count });
      }
    }
    if (layers.stockExchanges) add('stockExchanges', STOCK_EXCHANGES);
    if (layers.financialCenters) add('financialCenters', FINANCIAL_CENTERS);
    if (layers.centralBanks) add('centralBanks', CENTRAL_BANKS);
    if (layers.commodityHubs) add('commodityHubs', COMMODITY_HUBS);
    if (layers.protests) add('protests', slices.protests);
    if (layers.flights) {
      add('flights', slices.flightDelays);
      add('flights', slices.aircraft);
    }
    if (layers.military) {
      add('military', slices.militaryFlights);
      add('military', slices.militaryFlightClusters);
      // Carriers first: AIS is the largest feed on the page and the one the
      // ceiling actually bites on (1,502 of 2,088 markers measured).
      add('military', slices.militaryVessels, {
        rank: (m) => ((m as MilitaryVessel).vesselType === 'carrier' ? 1 : 0),
      });
      add('military', slices.militaryVesselClusters);
    }
    if (layers.fires) {
      add('fires', slices.fires, { rank: (m) => (m as { brightness?: number }).brightness ?? 0 });
    }
    if (layers.webcams && this.state.zoom >= 2) add('webcams', this.webcamData);

    // Layers with no severity signal rank by nearness to the centre of the
    // current view rather than by raw feed order, so a capped reference layer
    // drops whatever is furthest from what the user is looking at instead of
    // whatever happens to sort last. See proximityRank.
    const { width, height } = this.getKnownContainerSize();
    const centre = this.getOverlayBudgetCentre(projection, width, height);
    const nearestFirst = proximityRank<unknown>(
      centre,
      overlayMarkerPosition,
    );
    for (const group of groups) {
      if (group.exempt) continue;
      if (group.rank) group.tieBreak = nearestFirst;
      else group.rank = nearestFirst;
    }

    const budget = this.lowEndDevice
      ? MAP_OVERLAY_MARKER_BUDGET_LOW_END
      : this.isMobile
        ? MAP_OVERLAY_MARKER_BUDGET_MOBILE
        : MAP_OVERLAY_MARKER_BUDGET_DESKTOP;
    const { markers, truncated } = selectGlobeMarkers(groups, budget);

    const kept = new Set(markers);
    const cut = new Set<unknown>();
    for (const group of groups) {
      if (group.exempt) continue;
      for (const marker of group.markers) {
        if (!kept.has(marker)) cut.add(marker);
      }
    }
    this.overlayMarkerCut = cut;
    this.overlayMarkerTruncation = truncated;
    this.renderedOverlayMarkerCount = markers.length;
    this.lastOverlayBudgetViewport = {
      width,
      height,
      zoom: this.state.zoom,
      panX: this.state.pan.x,
      panY: this.state.pan.y,
    };
    this.updateLayerTruncationLabels();
  }

  /**
   * Return the geographic point currently at the screen centre.
   *
   * The SVG projection is transformed by CSS after it produces marker
   * coordinates. Inverting the untransformed screen centre therefore ranks the
   * old map centre after a pan or zoom. Undo the same translate/scale that
   * applyTransform() applies before asking d3 for the geographic coordinate.
   */
  private getOverlayBudgetCentre(
    projection: GeoProjection,
    width: number,
    height: number,
  ): LatLng {
    const centre = projection.invert?.(projectionPointAtScreenCentre(width, height, this.state.pan));
    return { lat: centre?.[1] ?? 0, lng: centre?.[0] ?? 0 };
  }

  /** A fire dot; a satellite detection is a button that opens its popup when Orbital Watch is on (#10713). */
  private createFireDot(fire: MapComponent['firmsFireData'][number], pos: [number, number]): HTMLElement {
    const color = fire.brightness > 400 ? getCSSColor('--semantic-critical') : fire.brightness > 350 ? getCSSColor('--semantic-high') : getCSSColor('--semantic-elevated');
    const size = Math.max(4, Math.min(10, (fire.frp || 1) * 0.5));

    const detection = fireDetectionPopupData(fire);
    const dot = document.createElement(detection ? 'button' : 'div');
    dot.className = 'fire-dot';
    dot.style.left = `${pos[0]}px`;
    dot.style.top = `${pos[1]}px`;
    dot.style.width = `${size}px`;
    dot.style.height = `${size}px`;
    dot.style.backgroundColor = color;
    dot.title = `${fire.region} — ${Math.round(fire.brightness)}K, ${fire.frp}MW`;

    if (detection) {
      dot.classList.add('fire-dot-popup');
      (dot as HTMLButtonElement).type = 'button';
      dot.setAttribute('aria-label', dot.title);
      dot.addEventListener('click', (event) => {
        const e = event as MouseEvent;
        e.stopPropagation();
        const rect = this.container.getBoundingClientRect();
        // Enter and Space click with no pointer position, so anchor on the dot itself.
        const at = e.detail === 0 ? dot.getBoundingClientRect() : null;
        this.popup.show({
          type: 'fireDetection', data: detection,
          x: (at ? at.left + at.width / 2 : e.clientX) - rect.left, y: (at ? at.top + at.height / 2 : e.clientY) - rect.top,
        });
      });
    }
    return dot;
  }

  private createDatacenterMarker(dc: AIDataCenter, pos: [number, number]): HTMLElement {
    const div = document.createElement('div');
    const isHighlighted = this.highlightedAssets.datacenter.has(dc.id);
    div.className = `datacenter-marker ${dc.status}${isHighlighted ? ' asset-highlight asset-highlight-datacenter' : ''}`;
    div.style.left = `${pos[0]}px`;
    div.style.top = `${pos[1]}px`;
    // Overlays sit inside the zoom-scaled wrapper, so the fan-out offset is counter-scaled
    // like the marker's size and stays the same number of screen pixels at every zoom.
    const offset = AI_DATA_CENTER_STACK_OFFSETS.get(dc.id);
    if (offset) div.style.translate = offset.map((px) => `calc(${px}px * var(--marker-scale, 1))`).join(' ');

    // Same power scale as the WebGL map, at its world-zoom band; the wrapper's counter-scale keeps the
    // circle the same number of screen pixels at every zoom.
    div.style.setProperty('--dc-size', `${(2 * aiDataCenterDotRadius(dc, SVG_DATACENTER_SIZE_ZOOM)).toFixed(1)}px`);
    div.setAttribute('aria-label', dc.name);

    div.addEventListener('click', (e) => {
      e.stopPropagation();
      const rect = this.container.getBoundingClientRect();
      this.popup.show({
        type: 'datacenter',
        data: dc,
        x: e.clientX - rect.left,
        y: e.clientY - rect.top,
      });
    });
    return div;
  }

  private createAILabMarker(site: AIResearchLabSite, pos: [number, number]): HTMLElement {
    const names = site.labs.map(lab => lab.name);
    const marker = document.createElement('button');
    marker.type = 'button';
    marker.className = 'ai-lab-marker';
    marker.dataset.overlayFocusKey = `ai-lab:${site.id}`;
    marker.style.left = `${pos[0]}px`;
    marker.style.top = `${pos[1]}px`;
    marker.setAttribute('aria-label', [names.join(', '), site.city].filter(Boolean).join(' — '));

    const icon = document.createElement('span');
    icon.className = 'ai-lab-icon';
    icon.textContent = '🤖';
    marker.appendChild(icon);

    // Always built; CSS hides it below zoom 3 (LAYER_ZOOM_THRESHOLDS), so a zoom
    // across that line needs no overlay rebuild.
    const label = document.createElement('span');
    label.className = 'ai-lab-label';
    label.textContent = names.length > 1 ? `${names[0]} +${names.length - 1}` : names[0] ?? '';
    marker.appendChild(label);

    marker.addEventListener('click', (e) => {
      e.stopPropagation();
      const rect = this.container.getBoundingClientRect();
      // Enter and Space click with no pointer position, so anchor on the marker itself.
      const at = e.detail === 0 ? marker.getBoundingClientRect() : null;
      this.popup.show({
        type: 'aiLab', data: site,
        x: (at ? at.left + at.width / 2 : e.clientX) - rect.left, y: (at ? at.top + at.height / 2 : e.clientY) - rect.top,
      });
    });
    return marker;
  }

  /** The time-filtered weather alerts one marker per point: each group's most severe alert. */
  private weatherMarkerAlerts(): WeatherAlert[] {
    const groups = groupWeatherAlertsByPoint(this.filterByTime(this.weatherAlerts, (alert) => alert.onset));
    this.weatherAlertGroups = new Map(groups.map((group) => [group[0]!, group]));
    return groups.map((group) => group[0]!);
  }

  /** True when this render pass withheld `marker` under the overlay budget (#7112). */
  private isOverlayMarkerCut(marker: unknown): boolean {
    return this.overlayMarkerCut.size > 0 && this.overlayMarkerCut.has(marker);
  }

  /**
   * The same decision applied to a whole feed, for the paths that cluster their
   * input before producing markers — clustering is many-to-one, so the cut has
   * to happen on the way in or it cannot bound the markers on the way out.
   */
  private keepBudgetedMarkers<T>(markers: readonly T[]): readonly T[] {
    if (this.overlayMarkerCut.size === 0) return markers;
    return markers.filter((marker) => !this.overlayMarkerCut.has(marker));
  }

  /**
   * Discloses a capped layer as `shown/total` on its toggle row, the way the
   * globe does — a ceiling the user cannot see is indistinguishable from missing
   * data. Skipped when nothing changed: this runs on every render pass, and the
   * writes would restyle the toggle rows each time (#5080).
   *
   * A layer the budget trimmed that has no toggle row in this variant's picker
   * (`fires` in the finance/happy variants, `webcams`, `radiationWatch`,
   * `spaceports`) has nowhere to show a badge. Those stay budgeted — an
   * unbounded feed is what #7112 is about, and `toMapFires` caps nothing — but
   * the cut is recorded on `overlayUndisclosedTruncation` and surfaced through
   * getOverlayMarkerBudgetState() rather than vanishing, so it is assertable and
   * a newly-added rowless layer trips the guard test instead of going quiet.
   */
  private updateLayerTruncationLabels(): void {
    const root = this.container.querySelector<HTMLElement>('#layerToggles');

    if (!root) {
      // No toggle rail exists at all. `chrome: false` builds one of these on
      // purpose (src/embed/panels/map.ts) — an embed has no controls — so there
      // is nowhere for any `shown/total` badge to go and EVERY trimmed layer is
      // undisclosed. Recording the honest set matters more here than anywhere
      // else: returning early without touching it left
      // getOverlayMarkerBudgetState().undisclosed reading `[]`, i.e. reporting
      // full disclosure while the embed silently withheld markers, and any test
      // asserting `undisclosed` is empty passed for that reason rather than
      // because the cut was shown.
      //
      // Recomputed on every pass rather than latched: the key latch below only
      // advances when badges were actually written, so a map that never has a
      // rail would otherwise keep a stale set once truncation changed or cleared.
      this.overlayUndisclosedTruncation = [...new Set([...Object.keys(this.overlayMarkerTruncation), ...Object.keys(this.layerFeedCaps)])];
      this.renderCompactTruncationSummary();
      return;
    }

    const key = [
      ...Object.entries(this.overlayMarkerTruncation).map(([layer, counts]) => `${layer}:${counts.shown}/${counts.total}`),
      ...Object.entries(this.layerFeedCaps).map(([layer, cap]) => `feed:${layer}:${cap.sent}/${cap.total}`),
    ].sort().join(',');
    // Same key means the same truncation, so the badges and the undisclosed set
    // are both already correct. Latching only after the write above is what lets
    // a render that ran before the rail existed be redone once it appears.
    if (key === this.lastTruncationLabelKey) return;
    this.lastTruncationLabelKey = key;
    const { undisclosed } = renderLayerTruncationBadges(root, this.overlayMarkerTruncation, 'pan', this.layerFeedCaps);
    this.overlayUndisclosedTruncation = undisclosed;
    this.renderCompactTruncationSummary(this.overlayMarkerTruncation.news ? [this.overlayMarkerTruncation.news] : []);
  }

  /**
   * The one disclosure a chrome-less map can still make (#7112).
   *
   * `chrome: false` (src/embed/panels/map.ts) deliberately builds no controls, so
   * there is no toggle row to hang a per-layer `shown/total` badge on. Recording
   * the undisclosed set above makes the state honest, but the person looking at
   * the embed still sees a partial map and no reason for it — and "a ceiling the
   * user cannot see is indistinguishable from missing data" is the whole argument
   * the per-layer badge rests on.
   *
   * So state the total, compactly, inside the map itself. Deliberately NOT a
   * control: no click target, no toggle, nothing that reintroduces the chrome the
   * embed opted out of — just the count and a `title` carrying the explanation.
   * Idempotent (one node, updated in place) and removed the moment nothing is
   * being withheld, so it cannot accumulate across renders or outlive the cut.
   */
  private renderCompactTruncationSummary(entries = Object.values(this.overlayMarkerTruncation)): void {
    const existing = this.container.querySelector<HTMLElement>('.map-truncation-summary');

    if (entries.length === 0) {
      existing?.remove();
      return;
    }

    const shown = entries.reduce((sum, counts) => sum + counts.shown, 0);
    const total = entries.reduce((sum, counts) => sum + counts.total, 0);
    const summary = existing ?? document.createElement('div');
    if (!existing) {
      summary.className = 'map-truncation-summary';
      // The summary is absolutely positioned, and MapComponent does not own the
      // container's CSS — an embed host supplies it. `.map-container` happens to
      // be `position: relative`, but a static container would let the summary
      // escape to some ancestor and land anywhere on the host page. Establish the
      // containing block once, on creation only, so this costs a style resolution
      // the first time a chrome-less map is over budget and never again.
      if (getComputedStyle(this.container).position === 'static') {
        this.container.style.position = 'relative';
      }
      this.container.appendChild(summary);
    }
    summary.textContent = t('components.deckgl.markerBudget', { shown, total });
    summary.title = t('components.deckgl.markerBudgetHint', { shown, total });
  }

  /** Markers this render pass drew, and what the budget withheld (#7112). */
  public getOverlayMarkerBudgetState(): {
    rendered: number;
    renders: number;
    truncated: Record<string, GlobeLayerTruncation>;
    undisclosed: string[];
  } {
    return {
      rendered: this.renderedOverlayMarkerCount,
      // Overlay rebuild count. Lets a test assert that a view which another
      // render already re-planned does not get rebuilt a second time.
      renders: this.overlayRenderCount,
      truncated: this.overlayMarkerTruncation,
      // Layers trimmed with no toggle row to show a `shown/total` badge on.
      // Should be empty for any layer this variant's picker exposes.
      undisclosed: this.overlayUndisclosedTruncation,
    };
  }

  private renderOverlays(projection: GeoProjection): void {
    this.overlayRenderCount += 1;
    const focusKey = this.captureOverlayFocus();
    setTrustedHtml(this.overlays, trustedHtml('', "legacy direct innerHTML migration"));
    this.labelVisibilityScheduled = false;
    const slices = this.overlayFeedSlices();
    this.planOverlayMarkerBudget(projection, slices);
    const fragment = document.createDocumentFragment();
    const previousTarget = this.overlayAppendTarget;
    this.overlayAppendTarget = fragment;

    // A viewport-only overlay refresh does not clear the dynamic SVG group.
    this.dynamicLayerGroup?.selectAll('.displacement-route').remove();
    try {
    if (this.state.layers.displacement) {
      const routeLayer = this.dynamicLayerGroup?.select('.overlays-svg');
      const path = geoPath().projection(projection);
      for (const item of [...this.displacementFlows, ...this.internalDisplacement, ...this.displacementEvents]) {
        if (this.isOverlayMarkerCut(item)) continue;
        if (item.route) {
          routeLayer?.append('path')
            .attr('class', 'displacement-route')
            .attr('d', path({ type: 'LineString', coordinates: item.route }))
            .attr('fill', 'none').attr('stroke', item.color)
            .attr('stroke-width', 2).attr('opacity', 0.7)
            .attr('vector-effect', 'non-scaling-stroke').style('pointer-events', 'none');
        }
        const pos = projection([item.lon, item.lat]);
        if (!pos) continue;
        const marker = createDisplacementMarker(item);
        marker.style.position = 'absolute';
        marker.style.left = `${pos[0]}px`;
        marker.style.top = `${pos[1]}px`;
        marker.style.transform = 'translate(-50%, -50%) scale(var(--marker-scale, 1))';
        marker.addEventListener('click', event => {
          event.stopPropagation();
          const rect = marker.getBoundingClientRect();
          const containerRect = this.container.getBoundingClientRect();
          this.popup.show({ type: 'displacement', data: item,
            x: rect.left - containerRect.left + rect.width / 2, y: rect.top - containerRect.top });
        });
        this.appendOverlay(marker);
      }
      const offsets = crossBorderMarkerOffsets(this.crossBorderPoints);
      for (const point of this.crossBorderPoints) {
        if (this.isOverlayMarkerCut(point)) continue;
        const pos = projection([point.lon, point.lat]);
        if (!pos) continue;
        const marker = createCrossBorderMarker(point);
        const [offsetX, offsetY] = offsets.get(point)!;
        marker.style.position = 'absolute';
        marker.style.left = `${pos[0] + offsetX}px`;
        marker.style.top = `${pos[1] + offsetY}px`;
        marker.style.transform = 'translate(-50%, -50%) scale(var(--marker-scale, 1))';
        marker.addEventListener('click', (event) => {
          event.stopPropagation();
          const rect = marker.getBoundingClientRect();
          const containerRect = this.container.getBoundingClientRect();
          this.popup.show({ type: 'crossBorder', data: point,
            x: rect.left - containerRect.left + rect.width / 2, y: rect.top - containerRect.top });
        });
        this.appendOverlay(marker);
      }
    }
    for (const item of slices.news) {
      if (this.isOverlayMarkerCut(item)) continue;
      const pos = projection([item.lon, item.lat]);
      if (!pos) continue;
      const marker = document.createElement('button');
      marker.type = 'button';
      marker.className = 'news-location-marker';
      marker.style.cssText = 'position:absolute;width:24px;height:24px;border:0;padding:0;border-radius:50%;transform:translate(-50%,-50%) scale(var(--marker-scale,1));transform-origin:center;z-index:53;pointer-events:auto;cursor:pointer';
      marker.style.left = `${pos[0]}px`;
      marker.style.top = `${pos[1]}px`;
      marker.style.background = `radial-gradient(circle, ${getThreatColor(item.threatLevel)} 4px, transparent 4px)`;
      marker.title = item.title;
      marker.setAttribute('aria-label', item.title);
      marker.addEventListener('click', (event) => {
        event.stopPropagation();
        const rect = this.container.getBoundingClientRect();
        this.popup.show({ type: 'news', data: item, x: event.clientX - rect.left, y: event.clientY - rect.top });
        this.onNewsClick?.(item);
      });
      this.appendOverlay(marker);
    }
    // Strategic waterways
    if (this.state.layers.waterways) {
      this.renderWaterways(projection);
    }

    if (this.state.layers.ais) {
      this.renderAisDisruptions(projection);
      this.renderPorts(projection);
      this.filterByTime(this.ukmtoIncidents, item => item.occurredAt).forEach(item => {
        if (!item.location || this.isOverlayMarkerCut(item)) return;
        const pos = projection([item.location.longitude, item.location.latitude]);
        if (!pos) return;
        const marker = document.createElement('a');
        marker.className = 'ais-disruption-marker ukmto-marker';
        marker.style.left = `${pos[0]}px`;
        marker.style.top = `${pos[1]}px`;
        marker.textContent = '⚓';
        marker.title = `${ukmtoIncidentLabel(item)}\n${item.description}`;
        marker.setAttribute('aria-label', ukmtoIncidentLabel(item));
        marker.href = UKMTO_SOURCE_URL;
        marker.target = '_blank';
        marker.rel = 'noopener noreferrer';
        this.appendOverlay(marker);
      });
    }

    if (this.state.layers.reservoirLevels) {
      this.reservoirLevels.forEach((reservoir) => {
        if (this.isOverlayMarkerCut(reservoir)) return;
        const pos = projection([reservoir.lon, reservoir.lat]);
        if (!pos) return;
        const marker = document.createElement('button');
        marker.type = 'button';
        marker.className = `wl-marker wl-tone-${reservoirTone(reservoir.status)}`;
        marker.dataset.reservoirId = reservoir.id;
        marker.style.left = `${pos[0]}px`;
        marker.style.top = `${pos[1]}px`;
        marker.title = `${reservoir.name} · ${reservoirStatusLabel(reservoir, t)}`;
        marker.setAttribute('aria-label', marker.title);
        marker.addEventListener('click', (e) => {
          e.stopPropagation();
          const rect = this.container.getBoundingClientRect();
          this.popup.show({ type: 'reservoirLevel', data: reservoir, x: e.clientX - rect.left, y: e.clientY - rect.top });
        });
        this.appendOverlay(marker);
      });
    }

    // APT groups — rendered only when cyberThreats layer is active, loaded lazily
    if (this.state.layers.cyberThreats && SITE_VARIANT !== 'tech' && this.aptGroups.length > 0) {
      this.renderAPTMarkers(projection);
    }

    // Nuclear facilities (always HTML - shapes convey status)
    if (this.state.layers.nuclear && this.isLayerZoomVisible('nuclear')) {
      NUCLEAR_FACILITIES.forEach((facility) => {
        if (this.isOverlayMarkerCut(facility)) return;
        const pos = projection([facility.lon, facility.lat]);
        if (!pos) return;

        const div = document.createElement('div');
        const isHighlighted = this.highlightedAssets.nuclear.has(facility.id);
        div.className = `nuclear-marker ${facility.status}${isHighlighted ? ' asset-highlight asset-highlight-nuclear' : ''}`;
        div.style.left = `${pos[0]}px`;
        div.style.top = `${pos[1]}px`;
        div.title = `${facility.name} (${facility.type})`;

        div.addEventListener('click', (e) => {
          e.stopPropagation();
          const rect = this.container.getBoundingClientRect();
          this.popup.show({
            type: 'nuclear',
            data: facility,
            x: e.clientX - rect.left,
            y: e.clientY - rect.top,
          });
        });

        this.appendOverlay(div);
      });
    }

    // Gamma irradiators (IAEA DIIF) - no labels, click to see details
    if (this.state.layers.irradiators) {
      GAMMA_IRRADIATORS.forEach((irradiator) => {
        if (this.isOverlayMarkerCut(irradiator)) return;
        const pos = projection([irradiator.lon, irradiator.lat]);
        if (!pos) return;

        const div = document.createElement('div');
        div.className = 'irradiator-marker';
        div.style.left = `${pos[0]}px`;
        div.style.top = `${pos[1]}px`;
        div.title = `${irradiator.city}, ${countryLabel(irradiator.country)}`;

        div.addEventListener('click', (e) => {
          e.stopPropagation();
          const rect = this.container.getBoundingClientRect();
          this.popup.show({
            type: 'irradiator',
            data: irradiator,
            x: e.clientX - rect.left,
            y: e.clientY - rect.top,
          });
        });

        this.appendOverlay(div);
      });
    }

    // Conflict zone click areas
    if (this.state.layers.conflicts) {
      CONFLICT_ZONES.forEach((zone) => {
        if (this.isOverlayMarkerCut(zone)) return;
        const centerPos = projection(zone.center as [number, number]);
        if (!centerPos) return;

        const clickArea = document.createElement('div');
        clickArea.className = 'conflict-click-area';
        this.makeInteractiveMarker(clickArea, zone.name, `conflict:${zone.id}`);
        clickArea.style.left = `${centerPos[0] - 40}px`;
        clickArea.style.top = `${centerPos[1] - 20}px`;
        clickArea.style.width = '80px';
        clickArea.style.height = '40px';
        clickArea.style.cursor = 'pointer';

        clickArea.addEventListener('click', (e) => {
          e.stopPropagation();
          const rect = this.container.getBoundingClientRect();
          const relatedNews = matchConflictNews(this.news, zone);
          this.popup.show({
            type: 'conflict',
            data: zone,
            relatedNews,
            x: e.clientX - rect.left,
            y: e.clientY - rect.top,
          });
          this.popup.loadConflictHistory(zone);
        });

        this.appendOverlay(clickArea);
      });
      this.renderConflictEventMarkers(projection, slices.conflictEvents);
    }

    // Iran events (severity-colored circles matching DeckGL layer)
    if (this.state.layers.iranAttacks && slices.iranEvents.length > 0) {
      slices.iranEvents.forEach((ev) => {
        if (this.isOverlayMarkerCut(ev)) return;
        const pos = projection([ev.longitude, ev.latitude]);
        if (!pos || !Number.isFinite(pos[0]) || !Number.isFinite(pos[1])) return;

        const size = getIranEventSize(ev.severity);
        const color = getIranEventCssColor(ev);

        const div = document.createElement('div');
        div.className = 'iran-event-marker';
        div.style.left = `${pos[0]}px`;
        div.style.top = `${pos[1]}px`;
        div.style.width = `${size}px`;
        div.style.height = `${size}px`;
        div.style.background = color;
        div.title = `${ev.title} (${ev.category})`;

        div.addEventListener('click', (e) => {
          e.stopPropagation();
          const rect = this.container.getBoundingClientRect();
          this.popup.show({
            type: 'iranEvent',
            data: ev,
            x: e.clientX - rect.left,
            y: e.clientY - rect.top,
          });
        });

        this.appendOverlay(div);
      });
    }

    // Hotspots (always HTML - level colors and BREAKING badges)
    if (this.state.layers.hotspots) {
      this.hotspots.forEach((spot) => {
        if (this.isOverlayMarkerCut(spot)) return;
        const pos = projection([spot.lon, spot.lat]);
        if (!pos) return;

        const div = document.createElement('div');
        div.className = 'hotspot';
        this.makeInteractiveMarker(div, spot.name, `hotspot:${spot.id}`);
        div.style.left = `${pos[0]}px`;
        div.style.top = `${pos[1]}px`;

        setTrustedHtml(div, trustedHtml(`
          <div class="hotspot-marker ${escapeHtml(spot.level || 'low')}"></div>
        `, "legacy direct innerHTML migration"));

        div.addEventListener('click', (e) => {
          e.stopPropagation();
          const relatedNews = this.getRelatedNews(spot);
          const rect = this.container.getBoundingClientRect();
          this.popup.show({
            type: 'hotspot',
            data: spot,
            relatedNews,
            x: e.clientX - rect.left,
            y: e.clientY - rect.top,
          });
          this.popup.loadHotspotGdeltContext(spot);
          this.onHotspotClick?.(spot);
        });

        this.appendOverlay(div);
      });
    }

    // Military bases (always HTML - nation colors matter)
    if (this.state.layers.bases && this.isLayerZoomVisible('bases')) {
      this.getMilitaryBasesForRender().forEach((base) => {
        if (this.isOverlayMarkerCut(base)) return;
        const pos = projection([base.lon, base.lat]);
        if (!pos) return;

        const div = document.createElement('div');
        const isHighlighted = this.highlightedAssets.base.has(base.id);
        div.className = `base-marker ${base.type}${isHighlighted ? ' asset-highlight asset-highlight-base' : ''}`;
        this.makeInteractiveMarker(div, base.name, `base:${base.id}`);
        div.style.left = `${pos[0]}px`;
        div.style.top = `${pos[1]}px`;

        const label = document.createElement('div');
        label.className = 'base-label';
        label.textContent = base.name;
        div.appendChild(label);

        div.addEventListener('click', (e) => {
          e.stopPropagation();
          const rect = this.container.getBoundingClientRect();
          this.popup.show({
            type: 'base',
            data: base,
            x: e.clientX - rect.left,
            y: e.clientY - rect.top,
          });
        });

        this.appendOverlay(div);
      });
    }

    // Earthquakes (magnitude-based sizing) - part of NATURAL layer
    if (this.state.layers.natural) {
      console.log('[Map] Rendering earthquakes. Total:', this.earthquakes.length, 'Layer enabled:', this.state.layers.natural);
      const quakesForRender = slices.quakes;
      console.log('[Map] After time/mobile filter:', quakesForRender.length, 'earthquakes. TimeRange:', this.state.timeRange);
      let rendered = 0;
      quakesForRender.forEach((eq) => {
        if (this.isOverlayMarkerCut(eq)) return;
        const pos = projection([eq.location?.longitude ?? 0, eq.location?.latitude ?? 0]);
        if (!pos) {
          console.log('[Map] Earthquake position null for:', eq.place, eq.location?.longitude, eq.location?.latitude);
          return;
        }
        rendered++;

        const size = Math.max(8, eq.magnitude * 3);
        const div = document.createElement('div');
        div.className = 'earthquake-marker';
        div.dataset.magnitude = String(eq.magnitude);
        this.makeInteractiveMarker(div, `M${eq.magnitude.toFixed(1)} - ${eq.place}`, `eq:${eq.id}`);
        div.style.left = `${pos[0]}px`;
        div.style.top = `${pos[1]}px`;
        div.style.width = `${size}px`;
        div.style.height = `${size}px`;

        const label = document.createElement('div');
        label.className = 'earthquake-label';
        label.textContent = `M${eq.magnitude.toFixed(1)}`;
        div.appendChild(label);

        div.addEventListener('click', (e) => {
          e.stopPropagation();
          const rect = this.container.getBoundingClientRect();
          this.popup.show({
            type: 'earthquake',
            data: eq,
            x: e.clientX - rect.left,
            y: e.clientY - rect.top,
          });
        });

        this.appendOverlay(div);
      });
      console.log('[Map] Actually rendered', rendered, 'earthquake markers');
    }

    // Economic Centers (always HTML - emoji icons for type distinction)
    if (this.state.layers.economic) {
      ECONOMIC_CENTERS.forEach((center) => {
        if (this.isOverlayMarkerCut(center)) return;
        const pos = projection([center.lon, center.lat]);
        if (!pos) return;

        const div = document.createElement('div');
        div.className = `economic-marker ${center.type}`;
        div.style.left = `${pos[0]}px`;
        div.style.top = `${pos[1]}px`;

        const icon = document.createElement('div');
        icon.className = 'economic-icon';
        icon.textContent = center.type === 'exchange' ? '📈' : center.type === 'central-bank' ? '🏛' : '💰';
        div.appendChild(icon);
        div.title = center.name;

        div.addEventListener('click', (e) => {
          e.stopPropagation();
          const rect = this.container.getBoundingClientRect();
          this.popup.show({
            type: 'economic',
            data: center,
            x: e.clientX - rect.left,
            y: e.clientY - rect.top,
          });
        });

        this.appendOverlay(div);
      });
    }

    // Weather Alerts (severity icons): one marker per point, showing its most
    // severe alert and opening every alert there (#11863).
    if (this.state.layers.weather) {
      slices.weather.forEach((alert) => {
        if (this.isOverlayMarkerCut(alert)) return;
        const group = this.weatherAlertGroups.get(alert) ?? [alert];
        const pos = projection(alert.centroid as [number, number]);
        if (!pos) return;

        const div = document.createElement('div');
        div.className = `weather-marker ${alert.severity.toLowerCase()}`;
        const weatherLabel = alert.areaDesc ? `${alert.event} - ${alert.areaDesc}` : alert.event;
        const [wLon, wLat] = alert.centroid as [number, number];
        const weatherKey = `weather:${wLon.toFixed(3)},${wLat.toFixed(3)}`;
        this.makeInteractiveMarker(div, weatherLabel, weatherKey);
        div.style.left = `${pos[0]}px`;
        div.style.top = `${pos[1]}px`;
        div.style.borderColor = getSeverityColor(alert.severity);

        const icon = document.createElement('div');
        icon.className = 'weather-icon';
        icon.setAttribute('aria-hidden', 'true');
        icon.textContent = '⚠';
        div.appendChild(icon);

        div.addEventListener('click', (e) => {
          e.stopPropagation();
          const rect = this.container.getBoundingClientRect();
          this.popup.show({
            ...weatherPopupContent(group),
            x: e.clientX - rect.left,
            y: e.clientY - rect.top,
          });
        });

        this.appendOverlay(div);
      });
    }

    if (this.state.layers.radiationWatch) {
      slices.radiationObservations.forEach((observation) => {
        if (this.isOverlayMarkerCut(observation)) return;
        const pos = projection([observation.lon, observation.lat]);
        if (!pos) return;

        const div = document.createElement('div');
        const color = observation.severity === 'spike' ? '#ff3030' : '#ffaa00';
        div.className = `radiation-watch-marker radiation-watch-marker-${observation.severity}`;
        div.style.left = `${pos[0]}px`;
        div.style.top = `${pos[1]}px`;
        div.style.width = '14px';
        div.style.height = '14px';
        div.style.borderRadius = '50%';
        div.style.background = color;
        div.style.border = '2px solid rgba(255,255,255,0.75)';
        div.style.boxShadow = `0 0 10px ${color}88`;
        div.title = `${observation.location}: ${observation.value.toFixed(1)} ${observation.unit}`;

        div.addEventListener('click', (e) => {
          e.stopPropagation();
          const rect = this.container.getBoundingClientRect();
          this.popup.show({
            type: 'radiation',
            data: observation,
            x: e.clientX - rect.left,
            y: e.clientY - rect.top,
          });
        });

        this.appendOverlay(div);
      });
    }

    // Internet Outages (severity colors)
    if (this.state.layers.outages) {
      slices.outages.forEach((outage) => {
        if (this.isOverlayMarkerCut(outage)) return;
        const pos = projection([outage.lon, outage.lat]);
        if (!pos) return;

        const div = document.createElement('div');
        div.className = `outage-marker ${outage.severity}`;
        div.style.left = `${pos[0]}px`;
        div.style.top = `${pos[1]}px`;

        const icon = document.createElement('div');
        icon.className = 'outage-icon';
        icon.textContent = '📡';
        div.appendChild(icon);

        const label = document.createElement('div');
        label.className = 'outage-label';
        label.textContent = countryLabel(outage.country);
        div.appendChild(label);

        div.addEventListener('click', (e) => {
          e.stopPropagation();
          const rect = this.container.getBoundingClientRect();
          this.popup.show({
            type: 'outage',
            data: outage,
            x: e.clientX - rect.left,
            y: e.clientY - rect.top,
          });
        });

        this.appendOverlay(div);
      });
    }

    // Cable advisories & repair ships
    if (this.state.layers.cables) {
      slices.cableAdvisories.forEach((advisory) => {
        if (this.isOverlayMarkerCut(advisory)) return;
        const pos = projection([advisory.lon, advisory.lat]);
        if (!pos) return;

        const div = document.createElement('div');
        div.className = `cable-advisory-marker ${advisory.severity}`;
        div.style.left = `${pos[0]}px`;
        div.style.top = `${pos[1]}px`;

        const icon = document.createElement('div');
        icon.className = 'cable-advisory-icon';
        icon.textContent = advisory.severity === 'fault' ? '⚡' : '⚠';
        div.appendChild(icon);

        const label = document.createElement('div');
        label.className = 'cable-advisory-label';
        label.textContent = this.getCableName(advisory.cableId);
        div.appendChild(label);

        div.addEventListener('click', (e) => {
          e.stopPropagation();
          const rect = this.container.getBoundingClientRect();
          this.popup.show({
            type: 'cable-advisory',
            data: advisory,
            x: e.clientX - rect.left,
            y: e.clientY - rect.top,
          });
        });

        this.appendOverlay(div);
      });

      this.repairShips.forEach((ship) => {
        if (this.isOverlayMarkerCut(ship)) return;
        const pos = projection([ship.lon, ship.lat]);
        if (!pos) return;

        const div = document.createElement('div');
        div.className = `repair-ship-marker ${ship.status}`;
        div.style.left = `${pos[0]}px`;
        div.style.top = `${pos[1]}px`;

        const icon = document.createElement('div');
        icon.className = 'repair-ship-icon';
        icon.textContent = '🚢';
        div.appendChild(icon);

        const label = document.createElement('div');
        label.className = 'repair-ship-label';
        label.textContent = ship.name;
        div.appendChild(label);

        div.addEventListener('click', (e) => {
          e.stopPropagation();
          const rect = this.container.getBoundingClientRect();
          this.popup.show({
            type: 'repair-ship',
            data: ship,
            x: e.clientX - rect.left,
            y: e.clientY - rect.top,
          });
        });

        this.appendOverlay(div);
      });
    }

    // AI Data Centers (always HTML - icons; RENDERABLE_AI_DATA_CENTERS is the
    // >=10k-accelerator list, shared with the overlay budget plan)
    if (this.state.layers.datacenters) {
      RENDERABLE_AI_DATA_CENTERS.forEach((dc) => {
        if (this.isOverlayMarkerCut(dc)) return;
        const pos = projection([dc.lon, dc.lat]);
        if (!pos) return;
        this.appendOverlay(this.createDatacenterMarker(dc, pos));
      });
    }

    // Spaceports (🚀 icon)
    if (this.state.layers.spaceports) {
      SPACEPORTS.forEach((port) => {
        if (this.isOverlayMarkerCut(port)) return;
        const pos = projection([port.lon, port.lat]);
        if (!pos) return;

        const div = document.createElement('div');
        div.className = `spaceport-marker ${port.status}`;
        div.style.left = `${pos[0]}px`;
        div.style.top = `${pos[1]}px`;

        const icon = document.createElement('div');
        icon.className = 'spaceport-icon';
        icon.textContent = '🚀';
        div.appendChild(icon);

        const label = document.createElement('div');
        label.className = 'spaceport-label';
        label.textContent = port.name;
        div.appendChild(label);

        div.addEventListener('click', (e) => {
          e.stopPropagation();
          const rect = this.container.getBoundingClientRect();
          this.popup.show({
            type: 'spaceport',
            data: port,
            x: e.clientX - rect.left,
            y: e.clientY - rect.top,
          });
        });

        this.appendOverlay(div);
      });
    }

    // Critical Minerals (💎 icon)
    if (this.state.layers.minerals) {
      CRITICAL_MINERALS.forEach((mine) => {
        if (this.isOverlayMarkerCut(mine)) return;
        const pos = projection([mine.lon, mine.lat]);
        if (!pos) return;

        const div = document.createElement('div');
        div.className = `mineral-marker ${mine.status}`;
        div.style.left = `${pos[0]}px`;
        div.style.top = `${pos[1]}px`;

        const icon = document.createElement('div');
        icon.className = 'mineral-icon';
        // Select icon based on mineral type
        icon.textContent = mine.mineral === 'Lithium' ? '🔋' : mine.mineral === 'Rare Earths' ? '🧲' : '💎';
        div.appendChild(icon);

        const label = document.createElement('div');
        label.className = 'mineral-label';
        label.textContent = `${mine.mineral} - ${mine.name}`;
        div.appendChild(label);

        div.addEventListener('click', (e) => {
          e.stopPropagation();
          const rect = this.container.getBoundingClientRect();
          this.popup.show({
            type: 'mineral',
            data: mine,
            x: e.clientX - rect.left,
            y: e.clientY - rect.top,
          });
        });

        this.appendOverlay(div);
      });
    }

    // === TECH VARIANT LAYERS ===

    // Startup Hubs (🚀 icon by tier)
    if (this.state.layers.startupHubs) {
      STARTUP_HUBS.forEach((hub) => {
        if (this.isOverlayMarkerCut(hub)) return;
        const pos = projection([hub.lon, hub.lat]);
        if (!pos) return;

        const div = document.createElement('div');
        div.className = `startup-hub-marker ${hub.tier}`;
        div.style.left = `${pos[0]}px`;
        div.style.top = `${pos[1]}px`;

        const icon = document.createElement('div');
        icon.className = 'startup-hub-icon';
        icon.textContent = hub.tier === 'mega' ? '🦄' : hub.tier === 'major' ? '🚀' : '💡';
        div.appendChild(icon);

        if (this.state.zoom >= 2 || hub.tier === 'mega') {
          const label = document.createElement('div');
          label.className = 'startup-hub-label';
          label.textContent = hub.name;
          div.appendChild(label);
        }

        div.addEventListener('click', (e) => {
          e.stopPropagation();
          const rect = this.container.getBoundingClientRect();
          this.popup.show({
            type: 'startupHub',
            data: hub,
            x: e.clientX - rect.left,
            y: e.clientY - rect.top,
          });
        });

        this.appendOverlay(div);
      });
    }

    // Cloud Regions (☁️ icons by provider)
    if (this.state.layers.cloudRegions) {
      CLOUD_REGIONS.forEach((region) => {
        if (this.isOverlayMarkerCut(region)) return;
        const pos = projection([region.lon, region.lat]);
        if (!pos) return;

        const div = document.createElement('div');
        div.className = `cloud-region-marker ${region.provider}`;
        div.style.left = `${pos[0]}px`;
        div.style.top = `${pos[1]}px`;

        const icon = document.createElement('div');
        icon.className = 'cloud-region-icon';
        // Provider-specific icons
        const icons: Record<string, string> = { aws: '🟠', gcp: '🔵', azure: '🟣', cloudflare: '🟡' };
        icon.textContent = icons[region.provider] || '☁️';
        div.appendChild(icon);

        if (this.state.zoom >= 3) {
          const label = document.createElement('div');
          label.className = 'cloud-region-label';
          label.textContent = region.provider.toUpperCase();
          div.appendChild(label);
        }

        div.addEventListener('click', (e) => {
          e.stopPropagation();
          const rect = this.container.getBoundingClientRect();
          this.popup.show({
            type: 'cloudRegion',
            data: region,
            x: e.clientX - rect.left,
            y: e.clientY - rect.top,
          });
        });

        this.appendOverlay(div);
      });
    }

    // Tech HQs (🏢 icons by company type) - with clustering by city
    if (this.state.layers.techHQs) {
      // Cluster radius depends on zoom - tighter clustering when zoomed out
      const clusterRadius = this.state.zoom >= 4 ? 15 : this.state.zoom >= 3 ? 25 : 40;
      // Group by city to prevent clustering companies from different cities
      const clusters = this.clusterMarkers(this.keepBudgetedMarkers(TECH_HQS), projection, clusterRadius, hq => hq.city);

      clusters.forEach((cluster) => {
        if (cluster.items.length === 0) return;
        const div = document.createElement('div');
        const isCluster = cluster.items.length > 1;
        const primaryItem = cluster.items[0]!; // Use first item for styling

        div.className = `tech-hq-marker ${primaryItem.type} ${isCluster ? 'cluster' : ''}`;
        div.style.left = `${cluster.pos[0]}px`;
        div.style.top = `${cluster.pos[1]}px`;

        const icon = document.createElement('div');
        icon.className = 'tech-hq-icon';

        if (isCluster) {
          // Show count for clusters
          const unicornCount = cluster.items.filter(h => h.type === 'unicorn').length;
          const faangCount = cluster.items.filter(h => h.type === 'faang').length;
          icon.textContent = faangCount > 0 ? '🏛️' : unicornCount > 0 ? '🦄' : '🏢';

          const badge = document.createElement('div');
          badge.className = 'cluster-badge';
          badge.textContent = String(cluster.items.length);
          div.appendChild(badge);

          div.title = cluster.items.map(h => h.company).join(', ');
        } else {
          icon.textContent = primaryItem.type === 'faang' ? '🏛️' : primaryItem.type === 'unicorn' ? '🦄' : '🏢';
        }
        div.appendChild(icon);

        // Show label at higher zoom or for single FAANG markers
        if (!isCluster && (this.state.zoom >= 3 || primaryItem.type === 'faang')) {
          const label = document.createElement('div');
          label.className = 'tech-hq-label';
          label.textContent = primaryItem.company;
          div.appendChild(label);
        }

        div.addEventListener('click', (e) => {
          e.stopPropagation();
          const rect = this.container.getBoundingClientRect();
          if (isCluster) {
            // Show cluster popup with list of companies
            this.popup.show({
              type: 'techHQCluster',
              data: { items: cluster.items, city: primaryItem.city, country: primaryItem.country },
              x: e.clientX - rect.left,
              y: e.clientY - rect.top,
            });
          } else {
            this.popup.show({
              type: 'techHQ',
              data: primaryItem,
              x: e.clientX - rect.left,
              y: e.clientY - rect.top,
            });
          }
        });

        this.appendOverlay(div);
      });
    }

    // Accelerators (🎯 icons)
    if (this.state.layers.accelerators) {
      ACCELERATORS.forEach((acc) => {
        if (this.isOverlayMarkerCut(acc)) return;
        const pos = projection([acc.lon, acc.lat]);
        if (!pos) return;

        const div = document.createElement('div');
        div.className = `accelerator-marker ${acc.type}`;
        div.style.left = `${pos[0]}px`;
        div.style.top = `${pos[1]}px`;

        const icon = document.createElement('div');
        icon.className = 'accelerator-icon';
        icon.textContent = acc.type === 'accelerator' ? '🎯' : acc.type === 'incubator' ? '🔬' : '🎨';
        div.appendChild(icon);

        if (this.state.zoom >= 3) {
          const label = document.createElement('div');
          label.className = 'accelerator-label';
          label.textContent = acc.name;
          div.appendChild(label);
        }

        div.addEventListener('click', (e) => {
          e.stopPropagation();
          const rect = this.container.getBoundingClientRect();
          this.popup.show({
            type: 'accelerator',
            data: acc,
            x: e.clientX - rect.left,
            y: e.clientY - rect.top,
          });
        });

        this.appendOverlay(div);
      });
    }

    // AI research labs (🤖 icons), one per site
    if (this.state.layers.aiLabs) {
      AI_RESEARCH_LAB_SITES.forEach((site) => {
        if (this.isOverlayMarkerCut(site)) return;
        const pos = projection([site.lon, site.lat]);
        if (!pos) return;
        this.appendOverlay(this.createAILabMarker(site, pos));
      });
    }

    // Tech Events / Conferences (📅 icons) - with clustering
    if (this.state.layers.techEvents && this.techEvents.length > 0) {
      const { width: mapWidth, height: mapHeight } = this.getKnownContainerSize();

      // Map events to have lon property for clustering, filter visible
      const visibleEvents = this.keepBudgetedMarkers(this.techEvents)
        .map(e => ({ ...e, lon: e.lng }))
        .filter(e => {
          const pos = projection([e.lon, e.lat]);
          return pos && pos[0] >= 0 && pos[0] <= mapWidth && pos[1] >= 0 && pos[1] <= mapHeight;
        });

      const clusterRadius = this.state.zoom >= 4 ? 15 : this.state.zoom >= 3 ? 25 : 40;
      // Group by location to prevent clustering events from different cities
      const clusters = this.clusterMarkers(visibleEvents, projection, clusterRadius, e => e.location);

      clusters.forEach((cluster) => {
        if (cluster.items.length === 0) return;
        const div = document.createElement('div');
        const isCluster = cluster.items.length > 1;
        const primaryEvent = cluster.items[0]!;
        const hasUpcomingSoon = cluster.items.some(e => e.daysUntil <= 14);

        div.className = `tech-event-marker ${hasUpcomingSoon ? 'upcoming-soon' : ''} ${isCluster ? 'cluster' : ''}`;
        div.style.left = `${cluster.pos[0]}px`;
        div.style.top = `${cluster.pos[1]}px`;

        if (isCluster) {
          const badge = document.createElement('div');
          badge.className = 'cluster-badge';
          badge.textContent = String(cluster.items.length);
          div.appendChild(badge);
          div.title = cluster.items.map(e => e.title).join(', ');
        }

        div.addEventListener('click', (e) => {
          e.stopPropagation();
          const rect = this.container.getBoundingClientRect();
          if (isCluster) {
            this.popup.show({
              type: 'techEventCluster',
              data: { items: cluster.items, location: primaryEvent.location, country: primaryEvent.country },
              x: e.clientX - rect.left,
              y: e.clientY - rect.top,
            });
          } else {
            this.popup.show({
              type: 'techEvent',
              data: primaryEvent,
              x: e.clientX - rect.left,
              y: e.clientY - rect.top,
            });
          }
        });

        this.appendOverlay(div);
      });
    }

    // Stock Exchanges (🏛️ icon by tier)
    if (this.state.layers.stockExchanges) {
      STOCK_EXCHANGES.forEach((exchange) => {
        if (this.isOverlayMarkerCut(exchange)) return;
        const pos = projection([exchange.lon, exchange.lat]);
        if (!pos || !Number.isFinite(pos[0]) || !Number.isFinite(pos[1])) return;

        const icon = exchange.tier === 'mega' ? '🏛️' : exchange.tier === 'major' ? '📊' : '📈';
        const div = document.createElement('div');
        div.className = `map-marker exchange-marker tier-${exchange.tier}`;
        div.style.left = `${pos[0]}px`;
        div.style.top = `${pos[1]}px`;
        div.style.zIndex = exchange.tier === 'mega' ? '50' : '40';
        div.textContent = icon;
        div.title = `${exchange.shortName} (${exchange.city})`;

        if ((this.state.zoom >= 2 && exchange.tier === 'mega') || this.state.zoom >= 3) {
          const label = document.createElement('span');
          label.className = 'marker-label';
          label.textContent = exchange.shortName;
          div.appendChild(label);
        }

        div.addEventListener('click', (e) => {
          e.stopPropagation();
          const rect = this.container.getBoundingClientRect();
          this.popup.show({
            type: 'stockExchange',
            data: exchange,
            x: e.clientX - rect.left,
            y: e.clientY - rect.top,
          });
        });

        this.appendOverlay(div);
      });
    }

    // Financial Centers (💰 icon by type)
    if (this.state.layers.financialCenters) {
      FINANCIAL_CENTERS.forEach((center) => {
        if (this.isOverlayMarkerCut(center)) return;
        const pos = projection([center.lon, center.lat]);
        if (!pos || !Number.isFinite(pos[0]) || !Number.isFinite(pos[1])) return;

        const icon = center.type === 'global' ? '💰' : center.type === 'regional' ? '🏦' : '🏝️';
        const div = document.createElement('div');
        div.className = `map-marker financial-center-marker type-${center.type}`;
        div.style.left = `${pos[0]}px`;
        div.style.top = `${pos[1]}px`;
        div.style.zIndex = center.type === 'global' ? '45' : '35';
        div.textContent = icon;
        div.title = t('components.deckgl.tooltip.namedFinancialCenter', { name: center.name });

        if ((this.state.zoom >= 2 && center.type === 'global') || this.state.zoom >= 3) {
          const label = document.createElement('span');
          label.className = 'marker-label';
          label.textContent = center.name;
          div.appendChild(label);
        }

        div.addEventListener('click', (e) => {
          e.stopPropagation();
          const rect = this.container.getBoundingClientRect();
          this.popup.show({
            type: 'financialCenter',
            data: center,
            x: e.clientX - rect.left,
            y: e.clientY - rect.top,
          });
        });

        this.appendOverlay(div);
      });
    }

    // Central Banks (🏛️ icon by type)
    if (this.state.layers.centralBanks) {
      CENTRAL_BANKS.forEach((bank) => {
        if (this.isOverlayMarkerCut(bank)) return;
        const pos = projection([bank.lon, bank.lat]);
        if (!pos || !Number.isFinite(pos[0]) || !Number.isFinite(pos[1])) return;

        const icon = bank.type === 'supranational' ? '🌐' : bank.type === 'major' ? '🏛️' : '🏦';
        const div = document.createElement('div');
        div.className = `map-marker central-bank-marker type-${bank.type}`;
        div.style.left = `${pos[0]}px`;
        div.style.top = `${pos[1]}px`;
        div.style.zIndex = bank.type === 'supranational' ? '48' : bank.type === 'major' ? '42' : '38';
        div.textContent = icon;
        div.title = `${bank.shortName} - ${bank.name}`;

        if ((this.state.zoom >= 2 && (bank.type === 'major' || bank.type === 'supranational')) || this.state.zoom >= 3) {
          const label = document.createElement('span');
          label.className = 'marker-label';
          label.textContent = bank.shortName;
          div.appendChild(label);
        }

        div.addEventListener('click', (e) => {
          e.stopPropagation();
          const rect = this.container.getBoundingClientRect();
          this.popup.show({
            type: 'centralBank',
            data: bank,
            x: e.clientX - rect.left,
            y: e.clientY - rect.top,
          });
        });

        this.appendOverlay(div);
      });
    }

    // Commodity Hubs (⛽ icon by type)
    if (this.state.layers.commodityHubs) {
      COMMODITY_HUBS.forEach((hub) => {
        if (this.isOverlayMarkerCut(hub)) return;
        const pos = projection([hub.lon, hub.lat]);
        if (!pos || !Number.isFinite(pos[0]) || !Number.isFinite(pos[1])) return;

        const icon = hub.type === 'exchange' ? '📦' : hub.type === 'port' ? '🚢' : '⛽';
        const div = document.createElement('div');
        div.className = `map-marker commodity-hub-marker type-${hub.type}`;
        div.style.left = `${pos[0]}px`;
        div.style.top = `${pos[1]}px`;
        div.style.zIndex = '38';
        div.textContent = icon;
        div.title = `${hub.name} (${hub.city})`;

        if (this.state.zoom >= 3) {
          const label = document.createElement('span');
          label.className = 'marker-label';
          label.textContent = hub.name;
          div.appendChild(label);
        }

        div.addEventListener('click', (e) => {
          e.stopPropagation();
          const rect = this.container.getBoundingClientRect();
          this.popup.show({
            type: 'commodityHub',
            data: hub,
            x: e.clientX - rect.left,
            y: e.clientY - rect.top,
          });
        });

        this.appendOverlay(div);
      });
    }

    // Protests / Social Unrest Events (severity colors + icons) - with clustering
    if (this.state.layers.protests) {
      const significantProtests = this.keepBudgetedMarkers(slices.protests);

      const clusterRadius = this.state.zoom >= 4 ? 12 : this.state.zoom >= 3 ? 20 : 35;
      const clusters = this.clusterMarkers(significantProtests, projection, clusterRadius, p => p.country);

      clusters.forEach((cluster) => {
        if (cluster.items.length === 0) return;
        const div = document.createElement('div');
        const isCluster = cluster.items.length > 1;
        const primaryEvent = cluster.items[0]!;
        const hasRiot = cluster.items.some(e => e.eventType === 'riot');
        const hasHighSeverity = cluster.items.some(e => e.severity === 'high');

        div.className = `protest-marker ${hasHighSeverity ? 'high' : primaryEvent.severity} ${hasRiot ? 'riot' : primaryEvent.eventType} ${isCluster ? 'cluster' : ''}`;
        div.style.left = `${cluster.pos[0]}px`;
        div.style.top = `${cluster.pos[1]}px`;

        const icon = document.createElement('div');
        icon.className = 'protest-icon';
        icon.textContent = hasRiot ? '🔥' : primaryEvent.eventType === 'strike' ? '✊' : '📢';
        div.appendChild(icon);

        if (isCluster) {
          const badge = document.createElement('div');
          badge.className = 'cluster-badge';
          badge.textContent = String(cluster.items.length);
          div.appendChild(badge);
          div.title = `${countryLabel(primaryEvent.country)}: ${cluster.items.length} ${t('popups.protest.records')}`;
        } else {
          div.title = primaryEvent.sourceType === 'gdelt'
            ? `${primaryEvent.city || countryLabel(primaryEvent.country)} - ${t('popups.protest.mediaSignal')}`
            : `${primaryEvent.city || countryLabel(primaryEvent.country)} - ${primaryEvent.eventType} (${primaryEvent.severity})`;
          if (primaryEvent.validated) {
            div.classList.add('validated');
          }
        }

        div.addEventListener('click', (e) => {
          e.stopPropagation();
          const rect = this.container.getBoundingClientRect();
          if (isCluster) {
            this.popup.show({
              type: 'protestCluster',
              data: { items: cluster.items, country: primaryEvent.country },
              x: e.clientX - rect.left,
              y: e.clientY - rect.top,
            });
          } else {
            this.popup.show({
              type: 'protest',
              data: primaryEvent,
              x: e.clientX - rect.left,
              y: e.clientY - rect.top,
            });
          }
        });

        this.appendOverlay(div);
      });
    }

    // Flight Delays (delay severity colors + ✈️ icons)
    if (this.state.layers.flights) {
      slices.flightDelays.forEach((delay) => {
        if (this.isOverlayMarkerCut(delay)) return;
        const pos = projection([delay.lon, delay.lat]);
        if (!pos) return;

        const div = document.createElement('div');
        div.className = `flight-delay-marker ${delay.severity}`;
        div.style.left = `${pos[0]}px`;
        div.style.top = `${pos[1]}px`;

        const icon = document.createElement('div');
        icon.className = 'flight-delay-icon';
        // #3707: 'unknown' = no telemetry. Use ❔ glyph (consistent with MapPopup)
        // so users don't see the healthy ✈️ for uncovered airports.
        icon.textContent = delay.severity === 'unknown' ? '❔'
          : delay.delayType === 'ground_stop' ? '🛑'
          : delay.severity === 'severe' ? '✈️'
          : '🛫';
        div.appendChild(icon);

        if (this.state.zoom >= 3) {
          const label = document.createElement('div');
          label.className = 'flight-delay-label';
          label.textContent = `${delay.iata} ${delay.avgDelayMinutes > 0 ? `+${delay.avgDelayMinutes}m` : ''}`;
          div.appendChild(label);
        }

        div.addEventListener('click', (e) => {
          e.stopPropagation();
          const rect = this.container.getBoundingClientRect();
          this.popup.show({
            type: 'flight',
            data: delay,
            x: e.clientX - rect.left,
            y: e.clientY - rect.top,
          });
        });

        this.appendOverlay(div);
      });
    }

    // Aircraft positions (simplified dots in SVG fallback, limited to 200)
    if (this.state.layers.flights) {
      slices.aircraft.forEach((ac) => {
        if (this.isOverlayMarkerCut(ac)) return;
        const pt = projection([ac.lon, ac.lat]);
        if (!pt) return;

        const div = document.createElement('div');
        div.className = 'aircraft-marker';
        div.style.position = 'absolute';
        div.style.left = `${pt[0]}px`;
        div.style.top = `${pt[1]}px`;
        div.style.transform = `rotate(${ac.trackDeg}deg)`;
        div.style.fontSize = '12px';
        div.style.color = ac.onGround ? '#888' : '#a064ff';
        div.style.lineHeight = '1';
        div.style.pointerEvents = 'auto';
        div.style.cursor = 'pointer';
        div.textContent = '\u25B2'; // ▲

        div.addEventListener('click', (e) => {
          e.stopPropagation();
          const rect = this.container.getBoundingClientRect();
          this.popup.show({
            type: 'aircraft',
            data: ac,
            x: e.clientX - rect.left,
            y: e.clientY - rect.top,
          });
        });

        this.appendOverlay(div);
      });
    }

    // Military Tracking (flights and vessels)
    if (this.state.layers.military) {
      // Render individual flights
      slices.militaryFlights.forEach((flight) => {
        if (this.isOverlayMarkerCut(flight)) return;
        const pos = projection([flight.lon, flight.lat]);
        if (!pos) return;

        const div = document.createElement('div');
        div.className = `military-flight-marker ${flight.operator} ${flight.aircraftType}${flight.isInteresting ? ' interesting' : ''}`;
        div.style.left = `${pos[0]}px`;
        div.style.top = `${pos[1]}px`;

        // Crosshair icon - rotates with heading
        const icon = document.createElement('div');
        icon.className = `military-flight-icon ${flight.aircraftType}`;
        icon.style.transform = `rotate(${flight.heading}deg)`;
        // CSS handles the crosshair rendering
        div.appendChild(icon);

        // Show callsign at higher zoom levels
        if (this.state.zoom >= 3) {
          const label = document.createElement('div');
          label.className = 'military-flight-label';
          label.textContent = flight.callsign;
          div.appendChild(label);
        }

        // Show altitude indicator
        if (flight.altitude > 0) {
          const alt = document.createElement('div');
          alt.className = 'military-flight-altitude';
          alt.textContent = `FL${Math.round(flight.altitude / 100)}`;
          div.appendChild(alt);
        }

        div.addEventListener('click', (e) => {
          e.stopPropagation();
          const rect = this.container.getBoundingClientRect();
          this.popup.show({
            type: 'militaryFlight',
            data: flight,
            x: e.clientX - rect.left,
            y: e.clientY - rect.top,
          });
        });

        this.appendOverlay(div);

        // Render flight track if available
        if (flight.track && flight.track.length > 1 && this.state.zoom >= 2) {
          const trackLine = document.createElementNS('http://www.w3.org/2000/svg', 'polyline');
          const points = flight.track
            .map((p) => {
              const pt = projection([p[1], p[0]]);
              return pt ? `${pt[0]},${pt[1]}` : null;
            })
            .filter(Boolean)
            .join(' ');

          if (points) {
            trackLine.setAttribute('points', points);
            trackLine.setAttribute('class', `military-flight-track ${flight.operator}`);
            trackLine.setAttribute('fill', 'none');
            trackLine.setAttribute('stroke-width', '1.5');
            trackLine.setAttribute('stroke-dasharray', '4,2');
            this.dynamicLayerGroup?.select('.overlays-svg').append(() => trackLine);
          }
        }
      });

      // Render flight clusters
      slices.militaryFlightClusters.forEach((cluster) => {
        if (this.isOverlayMarkerCut(cluster)) return;
        const pos = projection([cluster.lon, cluster.lat]);
        if (!pos) return;

        const div = document.createElement('div');
        div.className = `military-cluster-marker flight-cluster ${cluster.activityType || 'unknown'}`;
        div.style.left = `${pos[0]}px`;
        div.style.top = `${pos[1]}px`;

        const count = document.createElement('div');
        count.className = 'cluster-count';
        count.textContent = String(cluster.flightCount);
        div.appendChild(count);

        const label = document.createElement('div');
        label.className = 'cluster-label';
        label.textContent = cluster.name;
        div.appendChild(label);

        div.addEventListener('click', (e) => {
          e.stopPropagation();
          const rect = this.container.getBoundingClientRect();
          this.popup.show({
            type: 'militaryFlightCluster',
            data: cluster,
            x: e.clientX - rect.left,
            y: e.clientY - rect.top,
          });
        });

        this.appendOverlay(div);
      });

      // Military Vessels (warships, carriers, submarines)
      // Render individual vessels
      slices.militaryVessels.forEach((vessel) => {
        if (this.isOverlayMarkerCut(vessel)) return;
        const pos = projection([vessel.lon, vessel.lat]);
        if (!pos) return;

        const div = document.createElement('div');
        div.className = `military-vessel-marker ${vessel.operator} ${vessel.vesselType}${vessel.isDark ? ' dark-vessel' : ''}${vessel.isInteresting ? ' interesting' : ''}`;
        div.style.left = `${pos[0]}px`;
        div.style.top = `${pos[1]}px`;

        const icon = document.createElement('div');
        icon.className = `military-vessel-icon ${vessel.vesselType}`;
        icon.style.transform = `rotate(${vessel.heading}deg)`;
        // CSS handles the diamond/anchor rendering
        div.appendChild(icon);

        // Dark vessel warning indicator
        if (vessel.isDark) {
          const darkIndicator = document.createElement('div');
          darkIndicator.className = 'dark-vessel-indicator';
          darkIndicator.textContent = '⚠️';
          darkIndicator.title = t('popups.militaryVessel.aisDark');
          div.appendChild(darkIndicator);
        }

        // Show vessel name at higher zoom
        if (this.state.zoom >= 3) {
          const label = document.createElement('div');
          label.className = 'military-vessel-label';
          label.textContent = vessel.name;
          div.appendChild(label);
        }

        div.addEventListener('click', (e) => {
          e.stopPropagation();
          const rect = this.container.getBoundingClientRect();
          this.popup.show({
            type: 'militaryVessel',
            data: vessel,
            x: e.clientX - rect.left,
            y: e.clientY - rect.top,
          });
        });

        this.appendOverlay(div);

        // Render vessel track if available
        if (vessel.track && vessel.track.length > 1 && this.state.zoom >= 2) {
          const trackLine = document.createElementNS('http://www.w3.org/2000/svg', 'polyline');
          const points = vessel.track
            .map((p) => {
              const pt = projection([p[1], p[0]]);
              return pt ? `${pt[0]},${pt[1]}` : null;
            })
            .filter(Boolean)
            .join(' ');

          if (points) {
            trackLine.setAttribute('points', points);
            trackLine.setAttribute('class', `military-vessel-track ${vessel.operator}`);
            trackLine.setAttribute('fill', 'none');
            trackLine.setAttribute('stroke-width', '2');
            this.dynamicLayerGroup?.select('.overlays-svg').append(() => trackLine);
          }
        }
      });

      // Render vessel clusters
      slices.militaryVesselClusters.forEach((cluster) => {
        if (this.isOverlayMarkerCut(cluster)) return;
        const pos = projection([cluster.lon, cluster.lat]);
        if (!pos) return;

        const div = document.createElement('div');
        div.className = `military-cluster-marker vessel-cluster ${cluster.activityType || 'unknown'}`;
        div.style.left = `${pos[0]}px`;
        div.style.top = `${pos[1]}px`;

        const count = document.createElement('div');
        count.className = 'cluster-count';
        count.textContent = String(cluster.vesselCount);
        div.appendChild(count);

        const label = document.createElement('div');
        label.className = 'cluster-label';
        label.textContent = cluster.name;
        div.appendChild(label);

        div.addEventListener('click', (e) => {
          e.stopPropagation();
          const rect = this.container.getBoundingClientRect();
          this.popup.show({
            type: 'militaryVesselCluster',
            data: cluster,
            x: e.clientX - rect.left,
            y: e.clientY - rect.top,
          });
        });

        this.appendOverlay(div);
      });
    }

    // After military markers so an emergency-squawking military aircraft keeps
    // its emergency marker on top and clickable.
    if (this.state.layers.aircraftEmergencies) {
      for (const aircraft of this.emergencyMarkers) {
        const point = projection([aircraft.lon, aircraft.lat]);
        if (!point) continue;
        const marker = document.createElement('button');
        marker.type = 'button';
        marker.className = 'aircraft-emergency-marker';
        marker.textContent = `✈ ${aircraft.squawk}`;
        marker.setAttribute('aria-label', `Reported squawk ${aircraft.squawk}, aircraft ${aircraft.address}`);
        marker.style.left = `${point[0]}px`;
        marker.style.top = `${point[1]}px`;
        marker.onclick = event => {
          event.stopPropagation();
          this.container.dispatchEvent(new CustomEvent('aircraft-emergency-select', { detail: aircraft.address }));
        };
        this.appendOverlay(marker);
      }
    }

    // Natural Events (NASA EONET) - part of NATURAL layer
    this.naturalEventTexts = [];
    if (this.state.layers.natural) {
      slices.naturalEvents.forEach((event) => {
        if (this.isOverlayMarkerCut(event)) return;
        const pos = projection([event.lon, event.lat]);
        if (!pos) return;

        const div = document.createElement('div');
        div.className = `nat-event-marker ${event.category}`;
        this.makeInteractiveMarker(div, event.title, `nat:${event.id}`);
        div.style.left = `${pos[0]}px`;
        div.style.top = `${pos[1]}px`;

        const icon = document.createElement('div');
        icon.className = 'nat-event-icon';
        icon.setAttribute('aria-hidden', 'true');
        icon.textContent = getNaturalEventIcon(event.category);
        div.appendChild(icon);

        const text: NaturalEventText = { marker: div, x: pos[0], y: pos[1], priority: event.magnitude ?? 0, columnHeight: NAT_EVENT_ICON_ROW_PX, rows: [] };
        // Built at every zoom and shown from NAT_EVENT_LABEL_MIN_ZOOM by
        // declutterNaturalEventTexts, which runs on each zoom change.
        const label = document.createElement('div');
        label.className = 'nat-event-label';
        label.textContent = event.title.length > 25 ? event.title.slice(0, 25) + '…' : event.title;
        div.appendChild(label);
        text.rows.push({
          el: label, needsZoom: true, top: text.columnHeight, height: NAT_EVENT_LABEL_ROW_PX,
          width: Math.min(NAT_EVENT_LABEL_MAX_PX, [...label.textContent].length * NAT_EVENT_LABEL_CHAR_PX),
        });
        text.columnHeight += NAT_EVENT_LABEL_ROW_PX;

        if (event.magnitude) {
          const mag = document.createElement('div');
          mag.className = 'nat-event-magnitude';
          mag.textContent = `${event.magnitude}${event.magnitudeUnit ? ` ${event.magnitudeUnit}` : ''}`;
          div.appendChild(mag);
          text.rows.push({
            el: mag, needsZoom: false, top: text.columnHeight, height: NAT_EVENT_MAGNITUDE_ROW_PX,
            width: [...mag.textContent].length * NAT_EVENT_MAGNITUDE_CHAR_PX,
          });
          text.columnHeight += NAT_EVENT_MAGNITUDE_ROW_PX;
        }
        this.naturalEventTexts.push(text);

        div.addEventListener('click', (e) => {
          e.stopPropagation();
          const rect = this.container.getBoundingClientRect();
          this.popup.show({
            type: 'natEvent',
            data: event,
            x: e.clientX - rect.left,
            y: e.clientY - rect.top,
          });
        });

        this.appendOverlay(div);
      });
      this.naturalEventTexts.sort((a, b) => b.priority - a.priority);
      this.declutterNaturalEventTexts(this.state.zoom);
    }

    // Satellite Fires (NASA FIRMS) - separate fires layer
    if (this.state.layers.fires) {
      slices.fires.forEach((fire) => {
        if (this.isOverlayMarkerCut(fire)) return;
        const pos = projection([fire.lon, fire.lat]);
        if (!pos) return;

        const dot = this.createFireDot(fire, pos);
        this.appendOverlay(dot);
      });
    }

    // Webcam markers (colored circles, gated by zoom >= 2)
    if (this.state.layers.webcams && this.webcamData.length > 0 && this.state.zoom >= 2) {
      const CATEGORY_COLORS: Record<string, string> = {
        traffic: '#ffd700', city: '#00d4ff', landscape: '#45b7d1',
        nature: '#96ceb4', beach: '#f4a460', water: '#4169e1', other: '#888888',
      };
      this.webcamData.forEach((cam) => {
        if (this.isOverlayMarkerCut(cam)) return;
        const pos = projection([cam.lng, cam.lat]);
        if (!pos || !Number.isFinite(pos[0]) || !Number.isFinite(pos[1])) return;
        const isCluster = 'count' in cam;
        const radius = isCluster ? Math.min(4 + Math.sqrt((cam as WebcamCluster).count), 12) : 3;
        const size = radius * 2;
        const color = isCluster ? '#00d4ff' : (CATEGORY_COLORS[(cam as WebcamEntry).category] ?? '#888888');
        const dot = document.createElement('div');
        dot.className = 'webcam-dot';
        dot.style.left = `${pos[0]}px`;
        dot.style.top = `${pos[1]}px`;
        dot.style.width = `${size}px`;
        dot.style.height = `${size}px`;
        dot.style.position = 'absolute';
        dot.style.borderRadius = '50%';
        dot.style.backgroundColor = color;
        dot.style.opacity = '0.75';
        dot.style.cursor = 'pointer';
        dot.title = isCluster ? `${(cam as WebcamCluster).count} webcams` : ((cam as WebcamEntry).title || 'Webcam');
        dot.addEventListener('click', (e: MouseEvent) => {
          e.stopPropagation();
          if (isCluster) {
            this.showWebcamClusterPopup(cam as WebcamCluster, e.clientX, e.clientY);
          } else {
            this.showWebcamTooltip(cam as WebcamEntry, e.clientX, e.clientY);
          }
        });
        this.appendOverlay(dot);
      });
    }

    } finally {
      this.overlayAppendTarget = previousTarget;
      this.overlays.appendChild(fragment);
      this.restoreOverlayFocus(focusKey);
      this.armMarkerSettle();
    }
  }

  /**
   * A rebuild replaces every overlay node, which would drop a keyboard user's
   * focus to the page. Markers that carry `data-overlay-focus-key` get focus
   * back on their replacement.
   */
  private captureOverlayFocus(): string | null {
    const active = document.activeElement;
    if (!(active instanceof HTMLElement) || !this.overlays.contains(active)) return null;
    return active.closest<HTMLElement>('[data-overlay-focus-key]')?.dataset.overlayFocusKey ?? null;
  }

  private restoreOverlayFocus(key: string | null): void {
    if (!key) return;
    for (const el of this.overlays.querySelectorAll<HTMLElement>('[data-overlay-focus-key]')) {
      if (el.dataset.overlayFocusKey === key) {
        el.focus({ preventScroll: true });
        return;
      }
    }
  }

  // #4669: let freshly-rendered markers pulse for the attention window, then
  // add .markers-settled on the wrapper so main.css stops the infinite pulses
  // and their compositing layers are released while the map is idle.
  private armMarkerSettle(): void {
    // Low-end devices skip the attention window: every render restarts ~150
    // pulses and their compositing layers.
    if (this.lowEndDevice) {
      this.wrapper.classList.add('markers-settled');
      return;
    }
    this.wrapper.classList.remove('markers-settled');
    if (this.markerSettleTimer !== null) clearTimeout(this.markerSettleTimer);
    this.markerSettleTimer = setTimeout(() => {
      this.markerSettleTimer = null;
      if (this.destroyed) return;
      this.wrapper.classList.add('markers-settled');
    }, MapComponent.MARKER_SETTLE_MS);
  }

  private renderConflictEventMarkers(
    projection: GeoProjection,
    conflictEvents: readonly AcledConflictEvent[],
  ): void {
    const visibleEvents = this.keepBudgetedMarkers(conflictEvents);
    const clusters = this.clusterMarkers(
      visibleEvents
        .map((event) => ({
          event,
          lat: event.location?.latitude ?? Number.NaN,
          lon: event.location?.longitude ?? Number.NaN,
        }))
        .filter((item) => Number.isFinite(item.lat) && Number.isFinite(item.lon)),
      projection,
      this.state.zoom >= 4 ? 10 : this.state.zoom >= 3 ? 16 : 28,
      (item) => item.event.country,
    );

    clusters.forEach((cluster) => {
      if (cluster.items.length === 0) return;
      const primary = cluster.items[0]!.event;
      const fatalities = cluster.items.reduce((sum, item) => sum + (item.event.fatalities || 0), 0);
      const isCluster = cluster.items.length > 1;
      const div = document.createElement('div');
      div.className = `conflict-event-marker${fatalities > 0 ? ' fatal' : ''}${isCluster ? ' cluster' : ''}`;
      div.style.left = `${cluster.pos[0]}px`;
      div.style.top = `${cluster.pos[1]}px`;
      div.title = isCluster
        ? `${countryLabel(primary.country)}: ${countPhrase('components.deckgl.tooltip.conflictEventsCount', cluster.items.length)}${fatalities > 0 ? `, ${countPhrase('components.deckgl.tooltip.fatalitiesCount', fatalities)}` : ''}`
        : `${countryLabel(primary.country)}${primary.admin1 ? `, ${primary.admin1}` : ''}: ${primary.eventType}${primary.fatalities > 0 ? `, ${countPhrase('components.deckgl.tooltip.fatalitiesCount', primary.fatalities)}` : ''}`;

      if (isCluster) {
        const badge = document.createElement('span');
        badge.className = 'conflict-event-count';
        badge.textContent = String(cluster.items.length);
        div.appendChild(badge);
      }

      this.appendOverlay(div);
    });
  }

  private makeWebcamTooltipShell(): { tooltip: HTMLDivElement; closeBtn: HTMLButtonElement } {
    this.container.querySelector('.webcam-tooltip')?.remove();
    const tooltip = document.createElement('div');
    tooltip.className = 'webcam-tooltip';
    tooltip.style.cssText = [
      'position:absolute',
      'background:rgba(10,12,16,0.95)',
      'border:1px solid rgba(60,120,60,0.6)',
      'padding:8px 12px',
      'border-radius:3px',
      'font-size:calc(11px * var(--wm-panel-effective-scale, 1))',
      'font-family:var(--font-mono)',
      'color:#d4d4d4',
      'max-width:240px',
      'z-index:1000',
      'pointer-events:auto',
      'line-height:1.5',
    ].join(';');
    const closeBtn = document.createElement('button');
    closeBtn.style.cssText = 'position:absolute;top:4px;right:4px;background:none;border:none;color:#888;cursor:pointer;font-size:calc(14px * var(--wm-panel-effective-scale, 1));line-height:1;padding:2px 4px;';
    closeBtn.setAttribute('aria-label', t('common.close'));
    closeBtn.textContent = '×';
    closeBtn.addEventListener('click', () => tooltip.remove());
    tooltip.appendChild(closeBtn);
    return { tooltip, closeBtn };
  }

  private placeWebcamTooltip(tooltip: HTMLElement, clientX: number, clientY: number): void {
    const rect = this.container.getBoundingClientRect();
    this.container.appendChild(tooltip);
    const x = Math.min(clientX - rect.left + 10, rect.width - 260);
    const y = Math.max(clientY - rect.top - 20, 4);
    tooltip.style.left = `${x}px`;
    tooltip.style.top = `${y}px`;
    let hideTimer: ReturnType<typeof setTimeout> | null = setTimeout(() => tooltip.remove(), 8000);
    tooltip.addEventListener('mouseenter', () => { if (hideTimer) { clearTimeout(hideTimer); hideTimer = null; } });
    tooltip.addEventListener('mouseleave', () => { hideTimer = setTimeout(() => tooltip.remove(), 2000); });
  }

  private showWebcamTooltip(cam: WebcamEntry, clientX: number, clientY: number): void {
    const { tooltip } = this.makeWebcamTooltipShell();

    const title = document.createElement('div');
    title.style.cssText = 'font-weight:bold;color:#00d4ff;padding-right:18px;';
    title.textContent = `\u{1F4F7} ${cam.title || cam.category || t('components.deckgl.tooltip.webcam')}`;
    tooltip.appendChild(title);

    const meta = document.createElement('div');
    meta.style.cssText = 'opacity:0.7;font-size:calc(10px * var(--wm-panel-effective-scale, 1));margin-top:2px;';
    meta.textContent = [cam.country && countryLabel(cam.country), cam.category].filter(Boolean).join(' \u00B7 ');
    if (meta.textContent) tooltip.appendChild(meta);

    const previewDiv = document.createElement('div');
    previewDiv.style.marginTop = '6px';
    const loadingSpan = document.createElement('span');
    loadingSpan.style.cssText = 'opacity:0.5;font-size:calc(10px * var(--wm-panel-effective-scale, 1));';
    loadingSpan.textContent = t('components.deckgl.webcam.loadingPreview');
    previewDiv.appendChild(loadingSpan);
    tooltip.appendChild(previewDiv);

    if (cam.webcamId) {
      const link = document.createElement('a');
      link.href = `https://www.windy.com/webcams/${cam.webcamId}`;
      link.target = '_blank';
      link.rel = 'noopener';
      link.style.cssText = 'display:block;margin-top:4px;color:#00d4ff;font-size:calc(11px * var(--wm-panel-effective-scale, 1));text-decoration:none;';
      link.textContent = t('components.deckgl.webcam.openOnWindy');
      tooltip.appendChild(link);
    }

    this.placeWebcamTooltip(tooltip, clientX, clientY);

    if (cam.webcamId) {
      import('@/services/webcams').then(({ fetchWebcamImage }) => {
        fetchWebcamImage(cam.webcamId).then(img => {
          if (!tooltip.isConnected) return;
          previewDiv.replaceChildren();
          if (img.thumbnailUrl) {
            const imgEl = document.createElement('img');
            imgEl.src = img.thumbnailUrl;
            imgEl.style.cssText = 'width:200px;border-radius:4px;margin-bottom:4px;';
            imgEl.loading = 'lazy';
            previewDiv.appendChild(imgEl);
          } else {
            const span = document.createElement('span');
            span.style.cssText = 'opacity:0.5;font-size:calc(10px * var(--wm-panel-effective-scale, 1));';
            span.textContent = t('components.deckgl.webcam.previewUnavailable');
            previewDiv.appendChild(span);
          }

          const wcId = cam.webcamId;
          const pinBtn = mountWebcamPinButton(() => ({
            webcamId: wcId,
            title: cam.title || img?.title || '',
            lat: cam.lat,
            lng: cam.lng,
            category: cam.category || 'other',
            country: cam.country || '',
            playerUrl: img?.playerUrl || '',
          }));
          tooltip.appendChild(pinBtn);
        });
      }).catch(() => { previewDiv.textContent = t('components.deckgl.webcam.previewUnavailable'); });
    } else {
      previewDiv.remove();
    }
  }

  private showWebcamClusterPopup(cam: WebcamCluster, clientX: number, clientY: number): void {
    const { tooltip } = this.makeWebcamTooltipShell();

    const header = document.createElement('div');
    header.style.cssText = 'font-weight:bold;color:#00d4ff;padding-right:18px;';
    header.textContent = `\u{1F4F7} ${countPhrase('components.deckgl.webcam.countLoading', cam.count)}`;
    tooltip.appendChild(header);

    this.placeWebcamTooltip(tooltip, clientX, clientY);

    const currentZoom = this.state.zoom ?? 3;
    import('@/services/webcams').then(({ fetchWebcams, getClusterCellSize }) => {
      const margin = Math.max(0.5, getClusterCellSize(currentZoom));
      return fetchWebcams(10, {
        w: cam.lng - margin, s: cam.lat - margin,
        e: cam.lng + margin, n: cam.lat + margin,
      }).then(result => {
        if (!tooltip.isConnected) return;
        const webcams = result.webcams.slice(0, 20);
        header.textContent = `\u{1F4F7} ${countPhrase('components.deckgl.tooltip.webcamsCount', webcams.length)}`;

        const list = document.createElement('div');
        list.style.cssText = 'max-height:200px;overflow-y:auto;margin-top:6px;';
        for (const webcam of webcams) {
          const item = document.createElement('div');
          item.style.cssText = 'padding:3px 2px;cursor:pointer;color:#aaa;border-bottom:1px solid rgba(255,255,255,0.08);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;';
          const nameSpan = document.createElement('span');
          nameSpan.textContent = webcam.title || webcam.category || t('components.deckgl.tooltip.webcam');
          item.appendChild(nameSpan);
          if (webcam.country) {
            const cc = document.createElement('span');
            cc.style.cssText = 'float:right;opacity:0.4;font-size:calc(10px * var(--wm-panel-effective-scale, 1));margin-left:6px;';
            cc.textContent = countryLabel(webcam.country);
            item.appendChild(cc);
          }
          item.addEventListener('mouseenter', () => { item.style.color = '#00d4ff'; });
          item.addEventListener('mouseleave', () => { item.style.color = '#aaa'; });
          item.addEventListener('click', (e) => {
            e.stopPropagation();
            this.showWebcamTooltip(webcam, e.clientX, e.clientY);
          });
          list.appendChild(item);
        }
        tooltip.appendChild(list);
      });
    }).catch(() => {
      if (!tooltip.isConnected) return;
      header.textContent = `\u{1F4F7} ${t('components.deckgl.webcam.listFailed')}`;
    });
  }

  private renderWaterways(projection: GeoProjection): void {
    STRATEGIC_WATERWAYS.forEach((waterway) => {
      if (this.isOverlayMarkerCut(waterway)) return;
      const pos = projection([waterway.lon, waterway.lat]);
      if (!pos) return;

      const div = document.createElement('div');
      div.className = 'waterway-marker';
      div.style.left = `${pos[0]}px`;
      div.style.top = `${pos[1]}px`;
      div.title = waterway.name;

      const diamond = document.createElement('div');
      diamond.className = 'waterway-diamond';
      div.appendChild(diamond);

      div.addEventListener('click', (e) => {
        e.stopPropagation();
        const rect = this.container.getBoundingClientRect();
        this.popup.show({
          type: 'waterway',
          data: waterway,
          x: e.clientX - rect.left,
          y: e.clientY - rect.top,
        });
      });

      this.appendOverlay(div);
    });
  }

  private renderAisDisruptions(projection: GeoProjection): void {
    this.aisDisruptions.forEach((event) => {
      if (this.isOverlayMarkerCut(event)) return;
      const pos = projection([event.lon, event.lat]);
      if (!pos) return;

      const div = document.createElement('div');
      div.className = `ais-disruption-marker ${event.severity} ${event.type}`;
      div.style.left = `${pos[0]}px`;
      div.style.top = `${pos[1]}px`;

      const icon = document.createElement('div');
      icon.className = 'ais-disruption-icon';
      icon.textContent = event.type === 'gap_spike' ? '🛰️' : '🚢';
      div.appendChild(icon);

      const label = document.createElement('div');
      label.className = 'ais-disruption-label';
      label.textContent = event.name;
      div.appendChild(label);

      div.addEventListener('click', (e) => {
        e.stopPropagation();
        const rect = this.container.getBoundingClientRect();
        this.popup.show({
          type: 'ais',
          data: event,
          x: e.clientX - rect.left,
          y: e.clientY - rect.top,
        });
      });

      this.appendOverlay(div);
    });
  }

  private renderAisDensity(projection: GeoProjection): void {
    if (!this.dynamicLayerGroup) return;
    const densityGroup = this.dynamicLayerGroup.append('g').attr('class', 'ais-density');

    this.aisDensity.forEach((zone) => {
      const pos = projection([zone.lon, zone.lat]);
      if (!pos) return;

      const intensity = Math.min(Math.max(zone.intensity, 0.15), 1);
      const radius = 4 + intensity * 8;  // Small dots (4-12px)
      const isCongested = zone.deltaPct >= 15;
      const color = isCongested ? getCSSColor('--semantic-elevated') : getCSSColor('--semantic-info');
      const fillOpacity = 0.15 + intensity * 0.25;  // More visible individual dots

      densityGroup
        .append('circle')
        .attr('class', 'ais-density-spot')
        .attr('cx', pos[0])
        .attr('cy', pos[1])
        .attr('r', radius)
        .attr('fill', color)
        .attr('fill-opacity', fillOpacity)
        .attr('stroke', 'none');
    });
  }

  private renderPorts(projection: GeoProjection): void {
    PORTS.forEach((port) => {
      if (this.isOverlayMarkerCut(port)) return;
      const pos = projection([port.lon, port.lat]);
      if (!pos) return;

      const div = document.createElement('div');
      div.className = `port-marker port-${port.type}`;
      div.style.left = `${pos[0]}px`;
      div.style.top = `${pos[1]}px`;

      const icon = document.createElement('div');
      icon.className = 'port-icon';
      icon.textContent = port.type === 'naval' ? '⚓' : port.type === 'oil' || port.type === 'lng' ? '🛢️' : '🏭';
      div.appendChild(icon);

      const label = document.createElement('div');
      label.className = 'port-label';
      label.textContent = port.name;
      div.appendChild(label);

      div.addEventListener('click', (e) => {
        e.stopPropagation();
        const rect = this.container.getBoundingClientRect();
        this.popup.show({
          type: 'port',
          data: port,
          x: e.clientX - rect.left,
          y: e.clientY - rect.top,
        });
      });

      this.appendOverlay(div);
    });
  }

  private async loadAptGroups(): Promise<void> {
    try {
      const { APT_GROUPS } = await import('@/config/apt-groups');
      if (this.destroyed) return;
      this.aptGroups = APT_GROUPS;
      this.aptGroupsLoaded = true;
      this.render();
    } catch (err) {
      console.warn('[Map] Failed to load APT groups', err);
    }
  }

  private renderAPTMarkers(projection: GeoProjection): void {
    this.aptGroups.forEach((apt) => {
      if (this.isOverlayMarkerCut(apt)) return;
      const pos = projection([apt.lon, apt.lat]);
      if (!pos) return;

      const div = document.createElement('div');
      div.className = 'apt-marker';
      div.style.left = `${pos[0]}px`;
      div.style.top = `${pos[1]}px`;
      setTrustedHtml(div, trustedHtml(`
        <div class="apt-icon">⚠</div>
        <div class="apt-label">${escapeHtml(apt.name)}</div>
      `, "legacy direct innerHTML migration"));

      div.addEventListener('click', (e) => {
        e.stopPropagation();
        const rect = this.container.getBoundingClientRect();
        this.popup.show({
          type: 'apt',
          data: apt,
          x: e.clientX - rect.left,
          y: e.clientY - rect.top,
        });
      });

      this.appendOverlay(div);
    });
  }

  private getRelatedNews(hotspot: Hotspot): NewsItem[] {
    return matchRelatedNews(this.news, hotspot);
  }

  public updateHotspotActivity(news: NewsItem[]): void {
    this.news = news; // Store for related news lookup
    this.popup.fillConflictHeadlines(conflict => matchConflictNews(news, conflict));

    const headlines = news.map(item => ({ item, tokens: tokenizeForMatch(item.title) }));

    this.hotspots.forEach((spot) => {
      let score = 0;
      let hasBreaking = false;
      let matchedCount = 0;
      const keywords = spot.keywords.map(prepareKeyword);

      headlines.forEach(({ item, tokens }) => {
        const matches = keywords.filter(keyword => matchPreparedKeyword(tokens, keyword));

        if (matches.length > 0) {
          matchedCount++;
          // Base score per match
          score += matches.length * 2;

          // Breaking news is critical
          if (item.isAlert) {
            score += 5;
            hasBreaking = true;
          }

          // Recent news (last 6 hours) weighted higher
          if (item.pubDate) {
            const hoursAgo = (Date.now() - item.pubDate.getTime()) / (1000 * 60 * 60);
            if (hoursAgo < 1) score += 3; // Last hour
            else if (hoursAgo < 6) score += 2; // Last 6 hours
            else if (hoursAgo < 24) score += 1; // Last day
          }
        }
      });

      spot.hasBreaking = hasBreaking;

      // Dynamic level calculation - sensitive to real activity
      // HIGH: Breaking news OR 4+ matching articles OR score >= 10
      // ELEVATED: 2+ matching articles OR score >= 4
      // LOW: Default when no significant activity
      if (hasBreaking || matchedCount >= 4 || score >= 10) {
        spot.level = 'high';
        spot.activity = hasBreaking ? 'breaking' : 'high';
      } else if (matchedCount >= 2 || score >= 4) {
        spot.level = 'elevated';
        spot.activity = 'elevated';
      } else if (matchedCount >= 1) {
        spot.level = 'low';
        spot.activity = 'recent';
      } else {
        spot.level = 'low';
        spot.activity = 'monitoring';
      }

      // Update dynamic escalation score
      const velocity = matchedCount > 0 ? score / matchedCount : 0;
      updateHotspotEscalation(spot.id, matchedCount, hasBreaking, velocity);
    });

    this.render();
  }

  public flashLocation(lat: number, lon: number, durationMs = 2000): void {
    // flashMapForNews() flashes the map once per matching news item, firing in
    // bursts across load passes (hundreds of calls shortly after load) against a
    // container whose size is not changing. A live clientWidth/clientHeight read
    // here forced a synchronous layout of the whole base-map SVG on every call
    // (~75ms across the load in the authenticated DebugBear trace — the dominant
    // Map forced-reflow, #5049 / tail of #5017/#5022). Route through the
    // ResizeObserver-maintained cache
    // instead; it falls back to a live read only while the cache is empty
    // (first paint). This is the draw/render path, not a one-shot viewport
    // command, so the cache is the correct source (#5022).
    const { width, height } = this.getKnownContainerSize();
    if (!width || !height) return;

    const projection = this.getProjection(width, height);
    const pos = projection([lon, lat]);
    if (!pos) return;

    const flash = document.createElement('div');
    flash.className = 'map-flash';
    flash.style.left = `${pos[0]}px`;
    flash.style.top = `${pos[1]}px`;
    flash.style.setProperty('--flash-duration', `${durationMs}ms`);
    this.appendOverlay(flash);
    this.trackFlash(flash, durationMs);
  }

  /**
   * Holds concurrent news flashes to a fixed ceiling (#7112).
   *
   * A flash is a `#mapOverlays` child like every budgeted marker, but it is
   * created outside planOverlayMarkerBudget() — so without a bound of its own it
   * is simply unbounded DOM on the overlay the budget exists to cap. The comment
   * above records the real volume: flashMapForNews() fires "in bursts across load
   * passes (hundreds of calls shortly after load)", and each node lives
   * `durationMs`, so hundreds can coexist with a full 800-marker overlay and the
   * stated whole-overlay ceiling stops being true.
   *
   * A separate bounded exemption rather than a budget group, because a flash is
   * transient decoration on a news item, not a feed the fair-share cap should be
   * sized against: making it compete would let a news burst evict real markers.
   * Newest wins — an old flash is nearly expired anyway, and dropping the newest
   * would hide the item that just arrived.
   */
  private trackFlash(flash: HTMLElement, durationMs: number): void {
    const expire = setTimeout(() => {
      this.activeFlashes.delete(flash);
      flash.remove();
    }, durationMs);
    this.activeFlashes.set(flash, expire);

    while (this.activeFlashes.size > MapComponent.MAX_CONCURRENT_MAP_FLASHES) {
      // Map iteration is insertion-ordered, so this is the oldest live flash.
      const [oldest, oldestTimer] = this.activeFlashes.entries().next().value as [
        HTMLElement,
        ReturnType<typeof setTimeout>,
      ];
      clearTimeout(oldestTimer);
      this.activeFlashes.delete(oldest);
      oldest.remove();
    }
  }

  /** Live news flashes, so a test can prove the ceiling holds. */
  public getActiveFlashCount(): number {
    return this.activeFlashes.size;
  }

  public initEscalationGetters(): void {
    setCIIGetter(getCachedCountryScoreValue);
    setGeoAlertGetter(getLoadedAlertsNearLocation);
  }

  public updateMilitaryForEscalation(flights: MilitaryFlight[], vessels: MilitaryVessel[]): void {
    setMilitaryData(flights, vessels);
  }

  public getHotspotDynamicScore(hotspotId: string) {
    return getHotspotEscalation(hotspotId);
  }

  public setView(view: MapView, zoom?: number): void {
    this.pendingCenter = null;
    this.pendingFocusFit = null;
    this.state.view = view;

    // Each region is a geographic center [lon, lat] (DeckGLMap's VIEW_PRESETS),
    // projected for this map's size. Fixed pixel pans only framed the region at
    // one desktop width; on a phone they put America over the Pacific and
    // Asia and Oceania off the map.
    const viewSettings: Record<MapView, { zoom: number; center: [number, number] | null }> = {
      global: { zoom: 1, center: null },
      america: { zoom: 1.8, center: [-95, 38] },
      mena: { zoom: 3.5, center: [45, 28] },
      eu: { zoom: 2.4, center: [15, 50] },
      asia: { zoom: 2.0, center: [105, 35] },
      latam: { zoom: 2.0, center: [-60, -15] },
      africa: { zoom: 2.2, center: [20, 5] },
      oceania: { zoom: 2.2, center: [135, -25] },
    };

    const settings = viewSettings[view];
    this.state.zoom = zoom ?? settings.zoom;
    this.state.pan = { x: 0, y: 0 };
    // setCenter defers to the first resize while the map has no size.
    if (settings.center) this.setCenter(settings.center[1], settings.center[0]);
    this.applyTransform();
    this.render();
  }

  private static readonly ASYNC_DATA_LAYERS: Set<keyof MapLayers> = new Set([
    'natural', 'weather', 'outages', 'ais', 'protests', 'flights', 'military', 'techEvents',
  ]);

  public toggleLayer(layer: keyof MapLayers, source: 'user' | 'programmatic' = 'user'): void {
    if (!this.canToggleLayer(layer, this.state.layers[layer])) return;
    console.log(`[Map.toggleLayer] ${layer}: ${this.state.layers[layer]} -> ${!this.state.layers[layer]}`);
    this.state.layers[layer] = !this.state.layers[layer];
    if (this.state.layers[layer]) {
      const thresholds = MapComponent.LAYER_ZOOM_THRESHOLDS[layer];
      if (thresholds && this.state.zoom < thresholds.minZoom) {
        this.layerZoomOverrides[layer] = true;
      } else {
        delete this.layerZoomOverrides[layer];
      }
    } else {
      delete this.layerZoomOverrides[layer];
    }

    // Qualify with .layer-toggle: the chip is a button inside a
    // `.layer-toggle-row` that carries the SAME data-layer, and an ancestor
    // precedes its descendant in document order — so a bare [data-layer]
    // query returns the row and the chip never leaves its initial state.
    const btn = this.container.querySelector(`.layer-toggle[data-layer="${layer}"]`);
    const isEnabled = this.state.layers[layer];
    const isAsyncLayer = MapComponent.ASYNC_DATA_LAYERS.has(layer);

    if (isEnabled && isAsyncLayer) {
      // Async layers: start in loading state, will be set to active when data arrives
      btn?.classList.remove('active');
      btn?.classList.add('loading');
    } else {
      // Static layers or disabling: toggle active immediately
      btn?.classList.toggle('active', isEnabled);
      btn?.classList.remove('loading');
    }
    btn?.setAttribute('aria-pressed', String(isEnabled));
    this.updateLegend?.();

    this.onLayerChange?.(layer, this.state.layers[layer], source);
    // Defer render to next frame to avoid blocking the click handler
    this.scheduleRender();
  }

  public setOnLayerChange(callback: (layer: keyof MapLayers, enabled: boolean, source: 'user' | 'programmatic') => void): void {
    this.onLayerChange = callback;
  }

  public hideLayerToggle(layer: keyof MapLayers): void {
    const btn = this.container.querySelector(`.layer-toggle[data-layer="${layer}"]`);
    if (btn) {
      (btn as HTMLElement).style.display = 'none';
    }
  }

  public setChokepointData(data: GetChokepointStatusResponse | null): void {
    this.popup.setChokepointData(data);
  }

  public setScenarioState(_state: ScenarioVisualState | null): void {
    // SVG renderer: scenario fill deferred (no iso2 data binding on country elements)
  }

  public setLayerLoading(layer: keyof MapLayers, loading: boolean): void {
    const btn = this.container.querySelector(`.layer-toggle[data-layer="${layer}"]`);
    if (btn) {
      btn.classList.toggle('loading', loading);
    }
  }

  public setLayerReady(layer: keyof MapLayers, hasData: boolean): void {
    const btn = this.container.querySelector(`.layer-toggle[data-layer="${layer}"]`);
    if (!btn) return;

    btn.classList.remove('loading');
    if (this.state.layers[layer] && hasData) {
      btn.classList.add('active');
    } else {
      btn.classList.remove('active');
    }
    btn.setAttribute('aria-pressed', String(Boolean(this.state.layers[layer])));
  }

  public onStateChanged(callback: (state: MapState) => void): void {
    this.onStateChange = callback;
  }

  public zoomIn(): void {
    this.state.zoom = Math.min(this.state.zoom + 0.5, 10);
    this.applyTransform();
    // The on-screen +/- controls are excluded by shouldIgnoreInteractionStart, so a
    // mobile user zooming only via buttons would never arm label thinning otherwise.
    this.resumeMobileLabelVisibility();
  }

  public zoomOut(): void {
    this.state.zoom = Math.max(this.state.zoom - 0.5, 1);
    this.applyTransform();
    this.resumeMobileLabelVisibility();
  }

  public reset(): void {
    this.state.zoom = 1;
    this.state.pan = { x: 0, y: 0 };
    if (this.state.view !== 'global') {
      this.state.view = 'global';
      this.render();
    } else {
      this.applyTransform();
    }
    this.resumeMobileLabelVisibility();
  }

  public triggerHotspotClick(id: string): void {
    const hotspot = this.hotspots.find(h => h.id === id);
    if (!hotspot) return;

    const { width, height } = this.readContainerSize();
    const projection = this.getProjection(width, height);
    const pos = projection([hotspot.lon, hotspot.lat]);
    if (!pos) return;

    const relatedNews = this.getRelatedNews(hotspot);
    this.popup.show({
      type: 'hotspot',
      data: hotspot,
      relatedNews,
      x: pos[0],
      y: pos[1],
    });
    this.popup.loadHotspotGdeltContext(hotspot);
    this.onHotspotClick?.(hotspot);
  }

  public triggerConflictClick(id: string): void {
    const conflict = CONFLICT_ZONES.find(c => c.id === id);
    if (!conflict) return;

    const { width, height } = this.readContainerSize();
    const projection = this.getProjection(width, height);
    const pos = projection(conflict.center as [number, number]);
    if (!pos) return;

    const relatedNews = matchConflictNews(this.news, conflict);
    this.popup.show({
      type: 'conflict',
      data: conflict,
      relatedNews,
      x: pos[0],
      y: pos[1],
    });
    this.popup.loadConflictHistory(conflict);
  }

  public triggerBaseClick(id: string): void {
    const base = getCachedMilitaryBases().find(b => b.id === id);
    if (!base) {
      void preloadMilitaryBases()
        .then(() => {
          if (!this.destroyed) this.triggerBaseClick(id);
        })
        .catch((error) => {
          console.warn('[Map] Military base config unavailable:', error);
        });
      return;
    }

    const { width, height } = this.readContainerSize();
    const projection = this.getProjection(width, height);
    const pos = projection([base.lon, base.lat]);
    if (!pos) return;

    this.popup.show({
      type: 'base',
      data: base,
      x: pos[0],
      y: pos[1],
    });
  }

  public triggerPipelineClick(id: string): void {
    const pipeline = PIPELINES.find(p => p.id === id);
    if (!pipeline || pipeline.points.length === 0) return;

    const { width, height } = this.readContainerSize();
    const projection = this.getProjection(width, height);
    const midPoint = pipeline.points[Math.floor(pipeline.points.length / 2)] as [number, number];
    const pos = projection(midPoint);
    if (!pos) return;

    this.popup.show({
      type: 'pipeline',
      data: pipeline,
      x: pos[0],
      y: pos[1],
    });
  }

  public triggerCableClick(id: string): void {
    const cable = UNDERSEA_CABLES.find(c => c.id === id);
    if (!cable || cable.points.length === 0) return;

    const { width, height } = this.readContainerSize();
    const projection = this.getProjection(width, height);
    const midPoint = cable.points[Math.floor(cable.points.length / 2)] as [number, number];
    const pos = projection(midPoint);
    if (!pos) return;

    this.popup.show({
      type: 'cable',
      data: cable,
      x: pos[0],
      y: pos[1],
    });
  }

  // Pan to a chokepoint/waterway and open its popup (chokepoint deep-link target).
  // Pans first so the waterway lands at the container centre, where the popup is
  // anchored — unlike the trigger* methods which project in place.
  public openChokepoint(id: string): void {
    if (this.destroyed) return;
    const waterway = STRATEGIC_WATERWAYS.find(w => w.id === id || w.chokepointId === id);
    if (!waterway) return;
    this.setCenter(waterway.lat, waterway.lon);
    this.setZoom(5);
    const { width, height } = this.readContainerSize();
    this.popup.show({ type: 'waterway', data: waterway, x: width / 2, y: height / 2 });
  }

  public triggerDatacenterClick(id: string): void {
    const dc = AI_DATA_CENTERS.find(d => d.id === id);
    if (!dc) return;

    const { width, height } = this.readContainerSize();
    const projection = this.getProjection(width, height);
    const pos = projection([dc.lon, dc.lat]);
    if (!pos) return;

    this.popup.show({
      type: 'datacenter',
      data: dc,
      x: pos[0],
      y: pos[1],
    });
  }

  public triggerNuclearClick(id: string): void {
    const facility = NUCLEAR_FACILITIES.find(n => n.id === id);
    if (!facility) return;

    const { width, height } = this.readContainerSize();
    const projection = this.getProjection(width, height);
    const pos = projection([facility.lon, facility.lat]);
    if (!pos) return;

    this.popup.show({
      type: 'nuclear',
      data: facility,
      x: pos[0],
      y: pos[1],
    });
  }

  public triggerIrradiatorClick(id: string): void {
    const irradiator = GAMMA_IRRADIATORS.find(i => i.id === id);
    if (!irradiator) return;

    const { width, height } = this.readContainerSize();
    const projection = this.getProjection(width, height);
    const pos = projection([irradiator.lon, irradiator.lat]);
    if (!pos) return;

    this.popup.show({
      type: 'irradiator',
      data: irradiator,
      x: pos[0],
      y: pos[1],
    });
  }

  public enableLayer(layer: keyof MapLayers): void {
    if (!this.canToggleLayer(layer, this.state.layers[layer])) return;
    if (!this.state.layers[layer]) {
      this.state.layers[layer] = true;
      const thresholds = MapComponent.LAYER_ZOOM_THRESHOLDS[layer];
      if (thresholds && this.state.zoom < thresholds.minZoom) {
        this.layerZoomOverrides[layer] = true;
      } else {
        delete this.layerZoomOverrides[layer];
      }
      const btn = this.container.querySelector(`.layer-toggle[data-layer="${layer}"]`);
      btn?.classList.add('active');
      btn?.setAttribute('aria-pressed', 'true');
      this.updateLegend?.();
      this.onLayerChange?.(layer, true, 'programmatic');
      this.render();
    }
  }

  public highlightAssets(assets: RelatedAsset[] | null): void {
    (Object.keys(this.highlightedAssets) as AssetType[]).forEach((type) => {
      this.highlightedAssets[type].clear();
    });

    if (assets) {
      assets.forEach((asset) => {
        if (asset?.type && this.highlightedAssets[asset.type]) {
          this.highlightedAssets[asset.type].add(asset.id);
        }
      });
    }

    this.render();
  }

  private clampPan(width: number, height: number): void {
    const zoom = this.state.zoom;

    // Allow generous panning - maps should be explorable
    // Scale limits with zoom to allow reaching edges at higher zoom
    const maxPanX = (width / 2) * Math.max(1, zoom * 0.8);
    const maxPanY = (height / 2) * Math.max(1, zoom * 0.8);

    this.state.pan.x = Math.max(-maxPanX, Math.min(maxPanX, this.state.pan.x));
    this.state.pan.y = Math.max(-maxPanY, Math.min(maxPanY, this.state.pan.y));
  }

  private applyTransform(rebuildOnZoomVisibilityChange = true): void {
    const { width, height } = this.getKnownContainerSize();
    this.clampPan(width, height);
    const zoom = this.state.zoom;
    const overlayBudgetViewportChanged = this.overlayBudgetPlanIsStale(width, height);
    if (this.shouldUpgradeWorldTopology(zoom)) void this.maybeUpgradeWorldTopology();

    // With transform-origin: 0 0, we need to offset to keep center in view
    // Formula: translate first to re-center, then scale
    const centerOffsetX = (width / 2) * (1 - zoom);
    const centerOffsetY = (height / 2) * (1 - zoom);
    const tx = centerOffsetX + this.state.pan.x * zoom;
    const ty = centerOffsetY + this.state.pan.y * zoom;

    this.wrapper.style.transform = `translate(${tx}px, ${ty}px) scale(${zoom})`;
    this.scheduleInteractiveMarkerTabIndexSync();

    // Set CSS variable for counter-scaling labels/markers
    // Labels: max 1.5x scale, so counter-scale = min(1.5, zoom) / zoom
    // Markers: fixed size, so counter-scale = 1 / zoom
    // #5080 slice 2: write the vars ONLY when zoom actually changed.
    // applyTransform() also runs on every render/data pass at unchanged zoom,
    // and each setProperty — even with an identical value — invalidates every
    // var() consumer: invalidation tracking measured thousands of per-marker
    // style recalcs in a single tap window (earthquake-marker 4356,
    // hotspot-marker 1694, conflict-zone 1210) — the dominant mobile tap
    // presentation cost.
    const overlayVarZoom = zoom.toFixed(4);
    if (this.lastOverlayVarZoom !== overlayVarZoom) {
      this.lastOverlayVarZoom = overlayVarZoom;
      const labelScale = Math.min(1.5, zoom) / zoom;
      const markerScale = 1 / zoom;
      this.wrapper.style.setProperty('--label-scale', String(labelScale));
      this.wrapper.style.setProperty('--marker-scale', String(markerScale));
      this.wrapper.style.setProperty('--zoom', String(zoom));
    }
    // Exact zoom, not the rounded CSS key: 1.99999 and 2 share a key but sit on
    // either side of the title threshold.
    if (zoom !== this.naturalEventTextsZoom) this.declutterNaturalEventTexts(zoom);

    // Smart label hiding based on zoom level and overlap
    if (this.shouldUpdateLabelVisibility()) this.updateLabelVisibility(zoom);
    const zoomVisibilityChanged = this.updateZoomLayerVisibility();
    this.emitStateChange();
    if (rebuildOnZoomVisibilityChange && zoomVisibilityChanged) {
      this.scheduleRender();
    } else if (overlayBudgetViewportChanged) {
      this.scheduleOverlayBudgetReplan();
    }
  }

  /**
   * Re-plan the overlay budget once the view stops moving (#7112).
   *
   * applyTransform() runs on every mousemove/touchmove/wheel and on each frame
   * of the touch-inertia loop. Re-planning from there directly would put a full
   * renderDynamicLayers() pass — which wipes and rebuilds cables, pipelines,
   * conflicts, AIS density, clusters AND every overlay marker with a fresh
   * click listener — on the interaction path at up to 1000/MIN_RENDER_INTERVAL_MS
   * per second, where a pan used to be a pure CSS transform with no DOM work at
   * all. It would also re-arm armMarkerSettle() continuously, holding every
   * marker in the infinite-pulse state (and its compositing layer, #4669) for
   * the whole gesture.
   *
   * So coalesce to the settle instead, which is what GlobeMap does by re-selecting
   * on the controls 'end' event rather than during the drag. The markers on
   * screen stay correct for the pre-gesture POV while the finger is down and
   * are re-ranked once, when the user stops.
   */
  private scheduleOverlayBudgetReplan(): void {
    if (this.overlayBudgetReplanTimer !== null) clearTimeout(this.overlayBudgetReplanTimer);
    this.overlayBudgetReplanTimer = setTimeout(() => {
      this.overlayBudgetReplanTimer = null;
      if (this.destroyed) return;
      // Re-test rather than firing unconditionally. A render triggered by
      // anything else during the settle window — every setX() data setter calls
      // render(), and feeds stream continuously — has already re-planned for the
      // current viewport, so the plan is no longer stale and this timer would
      // schedule a second full renderDynamicLayers() pass that cannot change a
      // marker. That duplicate is the exact churn this debounce exists to remove.
      const { width, height } = this.getKnownContainerSize();
      if (!this.overlayBudgetPlanIsStale(width, height)) return;
      this.scheduleRender();
    }, MapComponent.OVERLAY_BUDGET_REPLAN_SETTLE_MS);
  }

  /**
   * True when the stored budget plan was computed for a different viewport than
   * the current one, AND re-planning could actually change what is drawn.
   *
   * The truncation test is the load-bearing half: with nothing withheld the
   * selection is view-independent, so a rebuild cannot change a single marker and
   * would be pure churn on the very path this feature exists to make cheaper.
   * Same guard, and same reason, as GlobeMap.reselectMarkersForViewport.
   */
  private overlayBudgetPlanIsStale(width: number, height: number): boolean {
    return (
      this.initialDynamicRendered &&
      Object.keys(this.overlayMarkerTruncation).length > 0 &&
      (this.lastOverlayBudgetViewport.width !== width ||
        this.lastOverlayBudgetViewport.height !== height ||
        this.lastOverlayBudgetViewport.zoom !== this.state.zoom ||
        this.lastOverlayBudgetViewport.panX !== this.state.pan.x ||
        this.lastOverlayBudgetViewport.panY !== this.state.pan.y)
    );
  }

  private shouldUpdateLabelVisibility(): boolean {
    return !this.isMobile || this.mobileLabelVisibilityArmed;
  }

  private resumeMobileLabelVisibility(): void {
    if (!this.isMobile || this.mobileLabelVisibilityArmed) return;
    this.mobileLabelVisibilityArmed = true;
    this.updateLabelVisibility(this.state.zoom);
  }

  private updateZoomLayerVisibility(): boolean {
    const zoom = this.state.zoom;
    let visibilityChanged = false;
    (Object.keys(MapComponent.LAYER_ZOOM_THRESHOLDS) as (keyof MapLayers)[]).forEach((layer) => {
      const thresholds = MapComponent.LAYER_ZOOM_THRESHOLDS[layer];
      if (!thresholds) return;

      const enabled = this.state.layers[layer];
      const override = Boolean(this.layerZoomOverrides[layer]);
      const isVisible = enabled && (override || zoom >= thresholds.minZoom);
      const labelZoom = thresholds.showLabels ?? thresholds.minZoom;
      const labelsVisible = enabled && zoom >= labelZoom;
      const hiddenAttr = `data-layer-hidden-${layer}`;
      const labelsHiddenAttr = `data-labels-hidden-${layer}`;
      const wasVisible = !this.wrapper.hasAttribute(hiddenAttr);

      const affectsSvgMarkerDom = MapComponent.SVG_MARKER_DOM_ZOOM_LAYERS.has(layer);
      if (affectsSvgMarkerDom && wasVisible !== isVisible) visibilityChanged = true;

      if (isVisible) {
        this.wrapper.removeAttribute(hiddenAttr);
      } else {
        this.wrapper.setAttribute(hiddenAttr, 'true');
      }

      if (labelsVisible) {
        this.wrapper.removeAttribute(labelsHiddenAttr);
      } else {
        this.wrapper.setAttribute(labelsHiddenAttr, 'true');
      }

      const btn = this.container?.querySelector(`.layer-toggle[data-layer="${layer}"]`);
      const autoHidden = enabled && !override && zoom < thresholds.minZoom;
      btn?.classList.toggle('auto-hidden', autoHidden);
    });
    return visibilityChanged;
  }

  private emitStateChange(): void {
    this.onStateChange?.(this.getState());
  }

  private updateLabelVisibility(zoom: number): void {
    this.pendingLabelVisibilityZoom = zoom;
    if (this.labelVisibilityScheduled) return;
    this.labelVisibilityScheduled = true;

    measure(() => {
      const measuredZoom = this.pendingLabelVisibilityZoom;
      const labelRects = this.measureLabelVisibility();
      mutate(() => {
        this.labelVisibilityScheduled = false;
        if (this.destroyed) return;
        this.applyLabelVisibility(labelRects, measuredZoom);
        if (this.pendingLabelVisibilityZoom !== measuredZoom) this.updateLabelVisibility(this.pendingLabelVisibilityZoom);
      });
    });
  }

  private measureLabelVisibility(): { el: HTMLElement; rect: DOMRect; priority: number }[] {
    const labels = this.overlays.querySelectorAll('.hotspot-label, .earthquake-label, .weather-label, .apt-label');
    const labelRects: { el: HTMLElement; rect: DOMRect; priority: number }[] = [];

    labels.forEach((label) => {
      const el = label as HTMLElement;
      const parent = el.closest('.hotspot, .earthquake-marker, .weather-marker, .apt-marker');

      let priority = 1;
      if (parent?.classList.contains('hotspot')) {
        const marker = parent.querySelector('.hotspot-marker');
        if (marker?.classList.contains('high')) priority = 5;
        else if (marker?.classList.contains('elevated')) priority = 3;
        else priority = 2;
      } else if (parent?.classList.contains('earthquake-marker')) {
        const mag = Number((parent as HTMLElement).dataset.magnitude) || 0;
        priority = 4 + Math.min(mag, 10) / 10;
      } else if (parent?.classList.contains('weather-marker')) {
        if (parent.classList.contains('extreme')) priority = 5;
        else if (parent.classList.contains('severe')) priority = 4;
        else priority = 2;
      }

      labelRects.push({ el, rect: el.getBoundingClientRect(), priority });
    });

    return labelRects;
  }

  private applyLabelVisibility(labelRects: { el: HTMLElement; rect: DOMRect; priority: number }[], zoom: number): void {
    labelRects.sort((a, b) => b.priority - a.priority);

    const visibleRects: DOMRect[] = [];
    const minDistance = zoom < 2 ? 30 / zoom : 2;

    labelRects.forEach(({ el, rect }) => {
      const hasArea = rect.width > 0 && rect.height > 0;
      const overlaps = hasArea && visibleRects.some((vr) => {
        const dx = Math.abs((rect.left + rect.width / 2) - (vr.left + vr.width / 2));
        const dy = Math.abs((rect.top + rect.height / 2) - (vr.top + vr.height / 2));
        return dx < (rect.width + vr.width) / 2 + minDistance &&
          dy < (rect.height + vr.height) / 2 + minDistance;
      });

      if (overlaps) {
        el.style.opacity = '0';
      } else {
        el.style.opacity = '1';
        if (hasArea) visibleRects.push(rect);
      }
    });
  }

  public setOnNewsClick(callback: (item: Pick<NewsLocationMarker, 'article' | 'title'>) => void): void {
    this.onNewsClick = callback;
  }

  public onHotspotClicked(callback: (hotspot: Hotspot) => void): void {
    this.onHotspotClick = callback;
  }

  public onTimeRangeChanged(callback: (range: TimeRange) => void): void {
    this.onTimeRangeChange = callback;
  }

  public setOnMapContextMenu(cb: (payload: MapContextMenuPayload) => void): void {
    this.onMapContextMenu = cb;
  }

  /** The map point under a client position, or null off the projection. */
  private clientToLatLon(clientX: number, clientY: number): { lat: number; lon: number } | null {
    const rect = this.container.getBoundingClientRect();
    const zoom = this.state.zoom;
    const { width, height } = this.readContainerSize();
    const tx = (width / 2) * (1 - zoom) + this.state.pan.x * zoom;
    const ty = (height / 2) * (1 - zoom) + this.state.pan.y * zoom;
    const coords = this.getProjection(width, height).invert?.([(clientX - rect.left - tx) / zoom, (clientY - rect.top - ty) / zoom]);
    if (!coords || !Number.isFinite(coords[0]) || !Number.isFinite(coords[1])) return null;
    return { lat: coords[1], lon: coords[0] };
  }

  public setOnCountryClick(cb: (country: CountryClickPayload) => void): void {
    this.onCountryClick = cb;
  }

  public setOrbitalTrack(track: PassTrack | null, marker: TrackPoint | null): void {
    this.orbitalTrack = track;
    this.orbitalTrackMarker = track ? marker : null;
    this.container.classList.toggle('orbital-tracked', !!track);
    if (!track) {
      this.dynamicLayerGroup?.node()?.querySelector('.orbital-track')?.remove();
      this.orbitalMarkerNodes = [];
      this.orbitalSweptNodes = [];
      this.orbitalEdgeNodes = [];
    }
    this.render();
  }

  public setOrbitalTrackMarker(point: TrackPoint | null): void {
    if (!this.orbitalTrack) return;
    this.orbitalTrackMarker = point;
    const { width, height } = this.getKnownContainerSize();
    if (width > 0 && height > 0) this.placeOrbitalMarker(this.getProjection(width, height));
  }

  private renderOrbitalTrack(projection: GeoProjection): void {
    const track = this.orbitalTrack;
    const group = this.dynamicLayerGroup;
    if (!track || !group) return;
    const shapes = continuousTrack(track, this.orbitalAroundLon(track));
    const toPath = (positions: Array<[number, number]>, close: boolean) => MapComponent.orbitalPathData(projection, positions, close);
    const layer = group.append('g').attr('class', 'orbital-track').attr('pointer-events', 'none');
    this.orbitalSweptNodes = [];
    this.orbitalEdgeNodes = [];
    this.orbitalMarkerNodes = [];
    const accent = getCSSColor('--green');
    const text = getCSSColor('--text');
    for (const copy of MapComponent.orbitalWorldCopies(layer, projection)) {
      for (const ring of shapes.footprint) {
        copy.append('path').attr('d', toPath(ring, true))
          .attr('fill', accent).attr('fill-opacity', 0.07).attr('stroke', accent).attr('stroke-opacity', 0.5).attr('stroke-width', 1).attr('vector-effect', 'non-scaling-stroke');
      }
      copy.append('path').attr('d', toPath(shapes.path, false))
        .attr('fill', 'none').attr('stroke', getCSSColor('--text-dim')).attr('stroke-width', 1.5).attr('vector-effect', 'non-scaling-stroke');
      this.orbitalSweptNodes.push(copy.append('path').attr('class', 'orbital-swept').attr('fill', accent).attr('fill-opacity', 0.24).attr('stroke', 'none').node()!);
      this.orbitalEdgeNodes.push(copy.append('path').attr('class', 'orbital-leading-edge').attr('fill', 'none')
        .attr('stroke', accent).attr('stroke-width', 2.6).attr('stroke-linecap', 'round').attr('vector-effect', 'non-scaling-stroke').node()!);
      this.orbitalMarkerNodes.push(copy.append('circle').attr('r', 4).attr('fill', text).attr('stroke', getCSSColor('--panel-bg'))
        .attr('vector-effect', 'non-scaling-stroke').node()!);
    }
    this.placeOrbitalMarker(projection);
  }

  private orbitalAroundLon(track: PassTrack): number {
    return this.orbitalTarget?.lon ?? track.closest.lon;
  }

  /** The map draws one world, so orbital shapes are drawn three times, a world width apart, to show past ±180. */
  private static orbitalWorldCopies(
    layer: Selection<SVGGElement, unknown, null, undefined>,
    projection: GeoProjection,
  ): Array<Selection<SVGGElement, unknown, null, undefined>> {
    const world = MapComponent.orbitalWorldWidth(projection);
    return [0, -1, 1].map((turn) => layer.append('g').attr('class', 'orbital-world').attr('data-turn', turn)
      .attr('transform', turn ? `translate(${turn * world},0)` : null));
  }

  private static orbitalWorldWidth(projection: GeoProjection): number {
    return (projection([180, 0])?.[0] ?? 0) - (projection([-180, 0])?.[0] ?? 0);
  }

  public setOrbitalTarget(target: OrbitalTarget | null): void {
    this.orbitalTarget = target;
    this.container.classList.toggle('orbital-pinned', !!target);
    if (!target) this.dynamicLayerGroup?.node()?.querySelectorAll('.orbital-target, .orbital-target-copy').forEach((node) => node.remove());
    this.render();
  }

  /** Projects a longitude past ±180 a world width over, since the projection wraps it back into -180..180. */
  private static orbitalProject(projection: GeoProjection, [lon, lat]: [number, number]): [number, number] | null {
    const turns = Math.round(lon / 360);
    const xy = projection([lon - 360 * turns, lat]);
    return xy && turns ? [xy[0] + turns * MapComponent.orbitalWorldWidth(projection), xy[1]] : xy;
  }

  private static orbitalPathData(projection: GeoProjection, positions: Array<[number, number]>, close: boolean): string {
    const projected = positions.map((position) => MapComponent.orbitalProject(projection, position)).filter((xy): xy is [number, number] => xy !== null);
    return projected.length < 2 ? '' : `M${projected.map(([x, y]) => `${x},${y}`).join('L')}${close ? 'Z' : ''}`;
  }

  private renderOrbitalTarget(projection: GeoProjection): void {
    const target = this.orbitalTarget;
    const xy = target ? projection([target.lon, target.lat]) : null;
    if (!xy || !this.dynamicLayerGroup) return;
    const unit = 1 / Math.max(1, this.state.zoom);
    const accent = getCSSColor('--green');
    const reticle = this.dynamicLayerGroup.append('g').attr('class', 'orbital-target').attr('pointer-events', 'none')
      .attr('transform', `translate(${xy[0]},${xy[1]}) scale(${unit})`);
    reticle.append('circle').attr('r', 12).attr('fill', 'none').attr('stroke', accent).attr('stroke-width', 2);
    reticle.append('circle').attr('r', 3).attr('fill', accent);
    const world = MapComponent.orbitalWorldWidth(projection);
    if (world > 0) {
      for (const turn of [-1, 1]) {
        const copy = this.dynamicLayerGroup.append('g').attr('class', 'orbital-target-copy').attr('pointer-events', 'none')
          .attr('transform', `translate(${xy[0] + turn * world},${xy[1]}) scale(${unit})`);
        copy.append('circle').attr('r', 12).attr('fill', 'none').attr('stroke', accent).attr('stroke-width', 2);
        copy.append('circle').attr('r', 3).attr('fill', accent);
      }
    }
    const lines = target?.lines ?? [];
    if (lines.length === 0) return;
    const frame = this.container.getBoundingClientRect();
    const right = Math.min(frame.right, document.documentElement.clientWidth) - 48;
    // The tag sits right of the reticle; on a narrow map it moves left, then under it, then wraps at its ' · ' breaks.
    const attempts: Array<[string[], OrbitalLabelSide]> = [[lines, 'right'], [lines, 'left'], [lines, 'below']];
    const wrapped = MapComponent.wrapOrbitalLines(lines);
    if (wrapped.length > lines.length) attempts.push([wrapped, 'right'], [wrapped, 'left']);
    for (const [i, [rows, side]] of attempts.entries()) {
      const label = MapComponent.drawOrbitalLabel(reticle, rows, side);
      const box = label.node()?.getBoundingClientRect();
      const fits = !box || box.width <= 0 || (box.left >= frame.left + 4 && box.right <= right);
      if (fits || i === attempts.length - 1) return;
      label.remove();
    }
  }

  private static drawOrbitalLabel(
    reticle: Selection<SVGGElement, unknown, null, undefined>,
    lines: string[],
    side: OrbitalLabelSide,
  ): Selection<SVGGElement, unknown, null, undefined> {
    const width = 10 + 7 * Math.max(...lines.map((line) => line.length));
    const x = side === 'left' ? -20 - width : side === 'below' ? -width / 2 : 20;
    const label = reticle.append('g');
    if (side === 'below') label.attr('transform', `translate(0,${20 + 9 * lines.length + 3})`);
    label.append('rect').attr('x', x).attr('y', -9 * lines.length - 3).attr('height', 18 * lines.length + 6)
      .attr('width', width).attr('fill', getCSSColor('--panel-bg')).attr('fill-opacity', 0.88);
    const text = label.append('text').attr('fill', getCSSColor('--text'))
      .attr('font-family', getCSSColor('--font-mono')).attr('font-size', 11).attr('letter-spacing', '0.06em');
    lines.forEach((line, i) => {
      text.append('tspan').attr('x', x + 5).attr('y', (i - (lines.length - 1) / 2) * 18 + 4).text(line);
    });
    return label;
  }

  /** Splits each line at its ' · ' breaks, packing parts back together up to the widest unbreakable part. */
  private static wrapOrbitalLines(lines: string[]): string[] {
    const parts = lines.map((line) => line.split(' \u00b7 '));
    const limit = Math.max(...parts.flat().map((part) => part.length));
    return parts.flatMap((pieces) => pieces.reduce<string[]>((rows, piece) => {
      const last = rows[rows.length - 1];
      if (last !== undefined && last.length + 3 + piece.length <= limit) rows[rows.length - 1] = `${last} \u00b7 ${piece}`;
      else rows.push(piece);
      return rows;
    }, []));
  }

  private placeOrbitalMarker(projection: GeoProjection): void {
    const track = this.orbitalTrack;
    if (!track || !this.orbitalMarkerNodes[0]?.isConnected) return;
    const aroundLon = this.orbitalAroundLon(track);
    const marker = this.orbitalTrackMarker ? pointNear(this.orbitalTrackMarker, aroundLon) : null;
    const swept = marker ? sweptSwath(track, marker.timeMs, aroundLon) : { rings: [], leadingEdge: [] };
    const sweptPath = swept.rings.map((ring) => MapComponent.orbitalPathData(projection, ring, true)).join('');
    const edgePath = swept.leadingEdge.map((line) => MapComponent.orbitalPathData(projection, line, false)).join('');
    const xy = marker ? MapComponent.orbitalProject(projection, [marker.lon, marker.lat]) : null;
    this.orbitalSweptNodes.forEach((node) => node.setAttribute('d', sweptPath));
    this.orbitalEdgeNodes.forEach((node) => node.setAttribute('d', edgePath));
    for (const node of this.orbitalMarkerNodes) {
      if (!xy) {
        node.setAttribute('display', 'none');
        continue;
      }
      node.removeAttribute('display');
      node.setAttribute('r', String(4 / Math.max(1, this.state.zoom)));
      node.setAttribute('cx', String(xy[0]));
      node.setAttribute('cy', String(xy[1]));
    }
  }


  /**
   * Outline the dashboard focus (#10453): chosen countries with a solid
   * border, neighbours with a lighter one (styles in main.css). Null removes
   * it. Markers are untouched.
   */
  public setFocusOutline(outline: { chosen: readonly string[]; neighbours: readonly string[] } | null): void {
    const toUn = (codes: readonly string[]) => new Set(
      codes.map((code) => iso2ToUnCode(code)).filter((code): code is string => !!code),
    );
    this.focusOutline = outline
      ? { chosen: toUn(outline.chosen), neighbours: toUn(outline.neighbours) }
      : null;
    if (!outline) this.pendingFocusFit = null;
    this.applyFocusOutline();
  }

  private applyFocusOutline(): void {
    const group = this.baseLayerGroup;
    if (!group) return;
    const focus = this.focusOutline;
    const countries = group.selectAll<SVGPathElement, Feature<Geometry>>('.country');
    countries.each(function (datum) {
      const id = datum?.id != null ? String(datum.id) : '';
      const chosen = !!focus && focus.chosen.has(id);
      this.classList.toggle('country-focus-chosen', chosen);
      this.classList.toggle('country-focus-neighbour', !chosen && !!focus && focus.neighbours.has(id));
    });
    // Later paths paint over earlier ones along a shared border: neighbours
    // above the rest, chosen countries above their neighbours.
    countries.filter('.country-focus-neighbour').raise();
    countries.filter('.country-focus-chosen').raise();
    // The 110m topology omits small states. Keep their focus visible with a
    // screen-sized ring, without inventing a geographic boundary or hit target.
    const present = new Set<string>();
    countries.each((datum) => { if (datum?.id != null) present.add(String(datum.id)); });
    const centres = Object.entries(FOCUS_CENTRES).flatMap(([code, [lat, lon]]) => {
      const id = iso2ToUnCode(code);
      if (!id || present.has(id) || !focus || (!focus.chosen.has(id) && !focus.neighbours.has(id))) return [];
      return [{ id, lat, lon, chosen: focus.chosen.has(id) }];
    });
    const rings = group.selectAll<SVGCircleElement, typeof centres[number]>('.focus-centre-ring')
      .data(centres, (d) => d.id)
      .join('circle')
      .attr('class', (d) => `focus-centre-ring country-focus-${d.chosen ? 'chosen' : 'neighbour'}`)
      .attr('data-id', (d) => d.id)
      .attr('fill', 'none')
      .attr('pointer-events', 'none');
    if (centres.length) {
      const { width, height } = this.readContainerSize();
      const projection = this.getProjection(width, height);
      rings.attr('cx', (d) => projection([d.lon, d.lat])![0])
        .attr('cy', (d) => projection([d.lon, d.lat])![1]);
    }
    rings.raise();
  }

  /**
   * Frame the focus's chosen countries. `fit.east` may be unwrapped past 180;
   * this flat map has one world copy, so a dateline-crossing union centres on
   * the arc's midpoint and shows the part of it on this side of the edge.
   */
  /** `inset` is the part of the map left uncovered by overlays: its size, and its centre's offset from the map's. */
  public fitFocusBounds(fit: FocusFitBounds, maxZoom = SVG_FOCUS_MAX_ZOOM, inset?: FocusFitInset): void {
    const { width, height } = this.readContainerSize();
    if (width <= 0 || height <= 0) {
      // Collapsed (the mobile "Show map" toggle) or not laid out: fit when
      // resize() reports a size, unless another view command comes first.
      this.pendingFocusFit = { fit, maxZoom, inset };
      return;
    }
    this.pendingFocusFit = null;
    const projection = this.getProjection(width, height);
    // Equirectangular: pixels per degree are the same on both axes.
    const pxPerDegree = projection.scale() * Math.PI / 180;
    const padFactor = 0.8;
    const view = inset ?? { width, height, x: 0, y: 0 };
    const zoomX = fit.lonSpan > 0 ? (view.width * padFactor) / (fit.lonSpan * pxPerDegree) : maxZoom;
    const zoomY = fit.latSpan > 0 ? (view.height * padFactor) / (fit.latSpan * pxPerDegree) : maxZoom;
    this.state.zoom = Math.max(1, Math.min(maxZoom, zoomX, zoomY));
    this.setCenter(fit.center.lat, fit.center.lon);
    if (view.x || view.y) {
      // Shift in pixels, not degrees: a centre moved past ±180 would project into the other world.
      this.state.pan.x += view.x / this.state.zoom;
      this.state.pan.y += view.y / this.state.zoom;
      this.applyTransform();
    }
    this.resumeMobileLabelVisibility();
  }

  public fitCountry(code: string): void {
    const bbox = getCountryMapBbox(code);
    if (!bbox) return;
    const [minLon, minLat, maxLon, maxLat] = bbox;
    const midLon = (minLon + maxLon) / 2;
    const midLat = (minLat + maxLat) / 2;
    const { width, height } = this.readContainerSize();
    const projection = this.getProjection(width, height);
    const topLeft = projection([minLon, maxLat]);
    const bottomRight = projection([maxLon, minLat]);
    if (!topLeft || !bottomRight) {
      this.state.zoom = 4;
      this.setCenter(midLat, midLon);
      this.resumeMobileLabelVisibility();
      return;
    }
    const pxWidth = Math.abs(bottomRight[0] - topLeft[0]);
    const pxHeight = Math.abs(bottomRight[1] - topLeft[1]);
    const padFactor = 0.8;
    const zoomX = pxWidth > 0 ? (width * padFactor) / pxWidth : 4;
    const zoomY = pxHeight > 0 ? (height * padFactor) / pxHeight : 4;
    this.state.zoom = Math.max(1, Math.min(8, Math.min(zoomX, zoomY)));
    this.setCenter(midLat, midLon);
    this.resumeMobileLabelVisibility();
  }

  public getState(): MapState {
    return { ...this.state };
  }

  public getCenter(): { lat: number; lon: number } | null {
    if (this.pendingCenter) return { ...this.pendingCenter };
    const { width, height } = this.readContainerSize();
    const projection = this.getProjection(width, height);
    if (!projection.invert) return null;
    const coords = projection.invert(
      projectionPointAtScreenCentre(width, height, this.state.pan),
    );
    // A 0x0 container (hidden or not yet laid out) makes getProjection scale 0,
    // and d3 then inverts to [NaN, NaN] rather than null (#7660).
    if (!coords || !Number.isFinite(coords[0]) || !Number.isFinite(coords[1])) return null;
    return { lon: coords[0], lat: coords[1] };
  }

  public getTimeRange(): TimeRange {
    return this.state.timeRange;
  }

  public setZoom(zoom: number): void {
    this.pendingFocusFit = null;
    this.state.zoom = Math.max(1, Math.min(10, zoom));
    this.applyTransform();
    // Ensure base layer is intact after zoom change
    this.ensureBaseLayerIntact();
  }

  private ensureBaseLayerIntact(): void {
    if (this.isCollapsed()) return;
    // Query DOM directly instead of relying on cached d3 selection
    const svgNode = this.svg.node();
    const domBaseGroup = svgNode?.querySelector('.map-base');
    const selectionNode = this.baseLayerGroup?.node();

    // Check for stale selection (d3 reference doesn't match DOM)
    if (domBaseGroup && selectionNode !== domBaseGroup) {
      console.warn('[Map] Stale base layer selection detected, forcing full rebuild');
      this.baseRendered = false;
      this.render();
      return;
    }

    // Check for missing countries
    const countryCount = domBaseGroup?.querySelectorAll('.country').length ?? 0;
    if (countryCount === 0 && this.countryFeatures && this.countryFeatures.length > 0) {
      console.warn('[Map] Base layer missing countries, triggering recovery render');
      this.baseRendered = false;
      this.render();
    }
  }

  public setCenter(lat: number, lon: number): void {
    // Any centre command, including the one a focus fit ends with, ends a
    // fit still waiting for the map to have a size.
    this.pendingFocusFit = null;
    const { width, height } = this.readContainerSize();
    if (width === 0 || height === 0) {
      this.pendingCenter = { lat, lon };
      return;
    }
    this.pendingCenter = null;
    const projection = this.getProjection(width, height);
    const pos = projection([lon, lat]);
    if (!pos) return;
    // Pan formula: after applyTransform() computes tx = centerOffset + pan*zoom,
    // and transform is translate(tx,ty) scale(zoom), to center on pos:
    // pos*zoom + tx = width/2 → tx = width/2 - pos*zoom
    // Solving: (width/2)(1-zoom) + pan*zoom = width/2 - pos*zoom
    // → pan = width/2 - pos (independent of zoom)
    this.state.pan = {
      x: width / 2 - pos[0],
      y: height / 2 - pos[1],
    };
    this.panBasis = { width, height };
    this.applyTransform();
    // Ensure base layer is intact after pan
    this.ensureBaseLayerIntact();
  }

  /** The centre that draws (lat, lon) `offset` pixels from the container centre at `zoom`, clamped as setZoom clamps it. */
  public centerForOffset(lat: number, lon: number, zoom: number, offset: ScreenOffset): { lat: number; lon: number } {
    const { width, height } = this.readContainerSize();
    if (width === 0 || height === 0) return { lat, lon };
    const projection = this.getProjection(width, height);
    const pos = projection([lon, lat]);
    const scale = Math.max(1, Math.min(10, zoom));
    if (!pos) return { lat, lon };
    // One world is drawn, so a centre past the antimeridian would wrap to the far edge.
    const west = projection([-180, 0])?.[0] ?? -Infinity;
    const east = projection([180, 0])?.[0] ?? Infinity;
    const x = Math.min(east - 1e-6, Math.max(west + 1e-6, pos[0] - offset.x / scale));
    const centre = projection.invert?.([x, pos[1] - offset.y / scale]);
    return centre ? { lat: centre[1], lon: centre[0] } : { lat, lon };
  }

  /** Where (lat, lon) is drawn in client coordinates, through the same translate and scale applyTransform() sets. */
  public projectToClient(lat: number, lon: number): { x: number; y: number } | null {
    const { width, height } = this.readContainerSize();
    if (width === 0 || height === 0) return null;
    const pos = this.getProjection(width, height)([lon, lat]);
    if (!pos) return null;
    const { zoom, pan } = this.state;
    const rect = this.container.getBoundingClientRect();
    return {
      x: rect.left + (width / 2) * (1 - zoom) + (pan.x + pos[0]) * zoom,
      y: rect.top + (height / 2) * (1 - zoom) + (pan.y + pos[1]) * zoom,
    };
  }

  public setLayers(layers: MapLayers): void {
    const prevLayers = this.state.layers;
    const prevCyber = prevLayers.cyberThreats;
    this.state.layers = { ...layers };
    this.syncZoomOverridesForEnabledLayers(prevLayers);
    if (this.state.layers.cyberThreats && !prevCyber && !this.aptGroupsLoaded) this.loadAptGroups();
    this.syncLayerButtons();
    this.updateLegend?.();
    this.render();
  }

  public setEarthquakes(earthquakes: Earthquake[], options: { replaceEmpty?: boolean } = {}): void {
    console.log('[Map] setEarthquakes called with', earthquakes.length, 'earthquakes');
    if (options.replaceEmpty || earthquakes.length > 0 || this.earthquakes.length === 0) {
      this.earthquakes = earthquakes;
    } else {
      console.log('[Map] Keeping existing', this.earthquakes.length, 'earthquakes (new data was empty)');
    }
    this.render();
  }

  public setWeatherAlerts(alerts: WeatherAlert[]): void {
    this.weatherAlerts = alerts;
    this.render();
  }

  public setRadiationObservations(observations: RadiationObservation[]): void {
    this.radiationObservations = observations;
    this.render();
  }

  public setOutages(outages: InternetOutage[]): void {
    this.outages = outages;
    this.render();
  }

  public setAisData(disruptions: AisDisruptionEvent[], density: AisDensityZone[]): void {
    this.aisDisruptions = disruptions;
    this.aisDensity = density;
    this.render();
  }

  public setReservoirLevels(reservoirs: ReservoirLevel[]): void {
    this.reservoirLevels = reservoirs;
    this.render();
  }

  /** Pan to a reservoir and open its popup at the container centre. */
  public openReservoir(reservoir: ReservoirLevel): void {
    if (this.destroyed) return;
    this.setCenter(reservoir.lat, reservoir.lon);
    this.setZoom(5);
    const { width, height } = this.readContainerSize();
    this.popup.show({ type: 'reservoirLevel', data: reservoir, x: width / 2, y: height / 2 });
  }

  public setUkmtoIncidents(incidents: UkmtoMapIncident[]): void {
    this.ukmtoIncidents = incidents;
    this.render();
  }

  public setCableActivity(advisories: CableAdvisory[], repairShips: RepairShip[]): void {
    this.cableAdvisories = advisories;
    this.repairShips = repairShips;
    this.popup.setCableActivity(advisories, repairShips);
    this.render();
  }

  public setCableHealth(healthMap: Record<string, CableHealthRecord>): void {
    this.healthByCableId = healthMap;
    this.render();
  }

  public setConflictEvents(events: AcledConflictEvent[]): void {
    this.conflictEvents = events;
    this.render();
  }

  public setProtests(events: SocialUnrestEvent[]): void {
    this.protests = events;
    this.render();
  }

  public setFlightDelays(delays: AirportDelayAlert[]): void {
    this.flightDelays = delays;
    this.render();
  }

  public setAircraftPositions(positions: PositionSample[]): void {
    this.aircraftPositions = positions;
    this.render();
  }

  public setMilitaryFlights(flights: MilitaryFlight[], clusters: MilitaryFlightCluster[] = []): void {
    this.militaryFlights = flights;
    this.militaryFlightClusters = clusters;
    this.render();
  }

  public setAircraftEmergencies(markers: import('../../shared/aircraft-emergencies').EmergencyMapMarker[]): void {
    this.emergencyMarkers = markers;
    this.render();
  }

  public setMilitaryVessels(vessels: MilitaryVessel[], clusters: MilitaryVesselCluster[] = []): void {
    this.militaryVessels = vessels;
    this.militaryVesselClusters = clusters;
    this.render();
  }

  public setNaturalEvents(events: NaturalEvent[]): void {
    this.naturalEvents = events;
    this.render();
  }

  public setCrossBorderArrivals(data: CrossBorderData): void {
    this.crossBorderPoints = [...data.points, ...(data.deaths ?? [])];
    this.render();
  }

  public setDisplacementFlows(flows: DisplacementFlow[]): void {
    this.displacementFlows = displacementFlowMarkers(flows);
    this.render();
  }

  public setInternalDisplacement(data: InternalDisplacementData): void {
    this.internalDisplacement = internalDisplacementMarkers(data);
    this.render();
  }

  public setDisplacementEvents(data: DisplacementEventsData): void {
    this.displacementEvents = displacementEventMarkers(data);
    this.render();
  }

  public setFires(fires: Array<{ lat: number; lon: number; brightness: number; frp: number; confidence: number; region: string; acq_date: string; daynight: string; detected_at?: number; satellite?: string; source?: string }>, feedCap: LayerFeedCap | null = null): void {
    this.firmsFireData = fires;
    this.layerFeedCaps = feedCap ? { fires: feedCap } : {};
    this.render();
    this.updateLayerTruncationLabels();
  }

  public setWebcams(markers: Array<WebcamEntry | WebcamCluster>): void {
    this.webcamData = markers;
    this.render();
  }

  public setTechEvents(events: TechEventMarker[]): void {
    this.techEvents = events;
    this.render();
  }

  public setCyberThreats(_threats: CyberThreat[]): void {
    // SVG/mobile fallback intentionally does not render this layer to stay lightweight.
  }

  public setIranEvents(events: IranEvent[]): void {
    this.iranEvents = events;
    this.render();
  }

  public setNewsLocations(data: NewsLocationMarker[]): void {
    this.newsLocations = data;
    this.render();
  }

  private getCableAdvisory(cableId: string): CableAdvisory | undefined {
    const advisories = this.cableAdvisories.filter((advisory) => advisory.cableId === cableId);
    return advisories.reduce<CableAdvisory | undefined>((latest, advisory) => {
      if (!latest) return advisory;
      return advisory.reported.getTime() > latest.reported.getTime() ? advisory : latest;
    }, undefined);
  }

  private getCableName(cableId: string): string {
    return UNDERSEA_CABLES.find((cable) => cable.id === cableId)?.name || cableId;
  }

  public getHotspotLevels(): Record<string, string> {
    const levels: Record<string, string> = {};
    this.hotspots.forEach(spot => {
      levels[spot.name] = spot.level || 'low';
    });
    return levels;
  }

  public setHotspotLevels(levels: Record<string, string>): void {
    this.hotspots.forEach(spot => {
      if (levels[spot.name]) {
        spot.level = levels[spot.name] as 'high' | 'elevated' | 'low';
      }
    });
    this.render();
  }
}

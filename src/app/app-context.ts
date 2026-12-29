import type { BreakerDataState } from '@/utils/circuit-breaker';
import type { InternetOutage, SocialUnrestEvent, MilitaryFlight, MilitaryFlightCluster, MilitaryVessel, MilitaryVesselCluster, USNIFleetReport, PanelConfig, MapLayers, NewsItem, MarketData, ClusteredEvent, CyberThreat, Monitor, AisDisruptionEvent } from '@/types';
import type { AirportDelayAlert, PositionSample } from '@/services/aviation';
import type { IranEvent } from '@/generated/client/worldmonitor/conflict/v1/service_client';
import type { ConflictEvent } from '@/services/conflict';
import type { GpsJamHex } from '@/services/gps-interference';
import type { OverlayId } from '@/utils/overlay-history';
import type { LiveLayout } from './live-layout';

// Geometry-resolved satellite-fire shape ingested into CII. Mirrors the inline
// projection built in DataLoaderManager.loadFirmsData so the cache can replay it
// once precision country geometry is ready (#4512).
export type SatelliteFireSignal = {
  lat: number;
  lon: number;
  brightness: number;
  frp: number;
  region?: string;
};
import type { SanctionsPressureResult } from '@/services/sanctions-pressure';
import type { RadiationWatchResult } from '@/services/radiation';
import type { SecurityAdvisory } from '@/services/security-advisories';
import type { Earthquake } from '@/services/earthquakes';

export type { CountryBriefSignals } from '@/types';

import type { SettingsSectionId } from '@/config/settings-sections';

export interface UnifiedSettingsController {
  open(
    section?: SettingsSectionId,
    replaceOverlayId?: OverlayId,
    historyPending?: boolean,
  ): void | Promise<boolean>;
  close(): void;
  hasPendingChanges(): boolean;
  refreshPanelToggles(): void;
  refreshSourceToggles(): void;
  getButton(): HTMLButtonElement;
  destroy(): void;
}

export interface IntelligenceCache {
  conflicts?: ConflictEvent[];
  // Coordinate-resolved sources whose country-detail attribution depends on precision
  // country geometry. They are ingested during the visible-data fan-out (before
  // geometry is ready, so attribution is coarse/empty) and replayed once
  // geometry lands — see refreshGeometryDependentCountryData (#4512).
  gpsJamming?: GpsJamHex[];
  aisDisruptions?: AisDisruptionEvent[];
  satelliteFires?: SatelliteFireSignal[];
  flightDelays?: AirportDelayAlert[];
  thermalEscalation?: import('@/services/thermal-escalation').ThermalEscalationWatch;
  aircraftPositions?: PositionSample[];
  outages?: InternetOutage[];
  protests?: { events: SocialUnrestEvent[]; sources: { acled: number; gdelt: number } };
  military?: { flights: MilitaryFlight[]; flightClusters: MilitaryFlightCluster[]; vessels: MilitaryVessel[]; vesselClusters: MilitaryVesselCluster[]; flightDataState?: BreakerDataState; vesselDataState?: BreakerDataState; vesselNegativeEvidenceConfirmed?: boolean; vesselCoverageNotes?: string[] };
  earthquakes?: Earthquake[];
  usniFleet?: USNIFleetReport;
  iranEvents?: IranEvent[];
  orefAlerts?: { alertCount: number; historyCount24h: number };
  ukraineAlerts?: { available: boolean; alertCount: number };
  advisories?: SecurityAdvisory[];
  sanctions?: SanctionsPressureResult;
  radiation?: RadiationWatchResult;
  imageryScenes?: Array<{ id: string; satellite: string; datetime: string; resolutionM: number; mode: string; geometryGeojson: string; previewUrl: string; assetUrl: string }>;
}

export interface AppContext {
  map: import('@/components').MapContainer | null;
  readonly isMobile: boolean;
  readonly isDesktopApp: boolean;
  readonly container: HTMLElement;

  panels: Record<string, import('@/components').Panel>;
  newsPanels: Record<string, import('@/components').NewsPanel>;
  /**
   * `feed category key → the panel key its NewsPanel registered under`, filled
   * by panel-layout as it registers news panels. A category whose key was
   * already claimed by a non-news panel never lands here, which is what stops
   * the data layer resolving it as a news category (#5376). See
   * `enabledNewsCategoryKeys` in src/config/feed-resolution.ts.
   */
  newsCategoryPanelKeys: Map<string, string>;
  panelSettings: Record<string, PanelConfig>;

  mapLayers: MapLayers;

  allNews: NewsItem[];
  newsByCategory: Record<string, NewsItem[]>;
  latestMarkets: MarketData[];
  latestMarketsUpdatedAt?: number;
  latestCommodities?: MarketData[];
  latestCommoditiesUpdatedAt?: number;
  latestCrypto?: MarketData[];
  latestCryptoUpdatedAt?: number;
  latestPredictions: import('@/services/prediction').PredictionMarket[];
  latestTechEvents: Array<{ id: string; title: string; location: string; startDate: string; [key: string]: unknown }>;
  latestClusters: ClusteredEvent[];
  intelligenceCache: IntelligenceCache;
  cyberThreatsCache: CyberThreat[] | null;

  disabledSources: Set<string>;
  pendingSourcePreferences?: {
    /** Ownership for the live source selection. */
    gateOwned: Set<string> | null;
    /** Ownership for the stored selection after a partial write. */
    baselineGateOwned: Set<string> | null;
    /** Session overrides; true disables a source, false enables it. */
    edits: Map<string, boolean>;
    /** Startup defaults used until saved or replaced by an applied cloud snapshot. */
    fallbackDisabledSources?: Set<string>;
    migrationMarkers: string[];
  };
  currentTimeRange: import('@/components').TimeRange;

  inFlight: Set<string>;
  seenGeoAlerts: Set<string>;
  monitors: Monitor[];

  signalModal: import('@/components/SignalModal').SignalModal | null;
  ensureSignalModal: () => Promise<import('@/components/SignalModal').SignalModal>;
  statusPanel: import('@/components').StatusPanel | null;
  // The last news coverage summary. StatusPanel loads lazily and can arrive
  // after the first digest; it replays this so the coverage row still mounts.
  digestCoverage: import('@/components/StatusPanel').DigestCoverageSummary | null;
  searchModal: import('@/components').SearchModal | null;
  findingsBadge: import('@/components').IntelligenceGapBadge | null;
  breakingBanner: import('@/components/BreakingNewsBanner').BreakingNewsBanner | null;
  playbackControl: import('@/components').PlaybackControl | null;
  exportPanel: import('@/utils/export').ExportPanel | null;
  unifiedSettings: UnifiedSettingsController | null;
  pizzintIndicator: import('@/components').PizzIntIndicator | null;
  // Last PizzINT fetch outcome. PizzIntIndicator loads lazily and can mount
  // after the first fetch completes; replay this so the header never sits on `--`.
  pizzintLatest?:
    | { kind: 'data'; status: import('@/types').PizzIntStatus; tensions: import('@/types').GdeltTensionPair[] }
    | { kind: 'error' }
    | null;
  correlationEngine: import('@/services/correlation-engine').CorrelationEngine | null;
  llmStatusIndicator: import('@/components').LlmStatusIndicator | null;
  countryBriefPage: import('@/components/CountryBriefPanel').CountryBriefPanel | null;
  countryTimeline: import('@/components/CountryTimeline').CountryTimeline | null;

  positivePanel: import('@/components/PositiveNewsFeedPanel').PositiveNewsFeedPanel | null;
  countersPanel: import('@/components/CountersPanel').CountersPanel | null;
  progressPanel: import('@/components/ProgressChartsPanel').ProgressChartsPanel | null;
  breakthroughsPanel: import('@/components/BreakthroughsTickerPanel').BreakthroughsTickerPanel | null;
  heroPanel: import('@/components/HeroSpotlightPanel').HeroSpotlightPanel | null;
  digestPanel: import('@/components/GoodThingsDigestPanel').GoodThingsDigestPanel | null;
  speciesPanel: import('@/components/SpeciesComebackPanel').SpeciesComebackPanel | null;
  renewablePanel: import('@/components/RenewableEnergyPanel').RenewableEnergyPanel | null;
  authModal: { open(): void; close(): void; destroy(): void } | null;
  authHeaderWidget: import('@/components/AuthHeaderWidget').AuthHeaderWidget | null;
  tvMode: import('@/services/tv-mode').TvModeController | null;
  happyAllItems: NewsItem[];
  isDestroyed: boolean;
  isPlaybackMode: boolean;
  isIdle: boolean;
  initialLoadComplete: boolean;
  /**
   * A clustering pass has completed successfully at least once, so `latestClusters`
   * is an answer rather than "not computed yet". Distinct from `initialLoadComplete`,
   * which is set before the clustering pass begins. Never reset: once a pass has
   * settled, a later in-flight pass still leaves the previous clusters on screen.
   */
  clustersSettled: boolean;
  resolvedLocation: 'global' | 'america' | 'mena' | 'eu' | 'asia' | 'latam' | 'africa' | 'oceania';
  activeChokepoint: string | null;
  /** Transient ?investigation=<id> War Room overlay id; held in memory only without persisting to storage. */
  activeInvestigationOverlayId: string | null;
  /** A ?country deep link whose brief has not opened yet; the URL keeps it meanwhile. */
  pendingCountryBrief: { code: string; expanded: boolean } | null;

  initialUrlState: import('@/utils').ParsedMapUrlState | null;
  /**
   * Arrival URL eligibility for the first-visit mission prompt, captured before
   * checkout/billing/referral/orbital startup helpers strip query params or hash.
   */
  readonly initialMissionPromptUrlEligible?: boolean;
  /**
   * True when arrival URL was a /pro or checkout handoff/return flow, captured
   * before startup helpers strip query params.
   */
  readonly initialCheckoutOrProFlow?: boolean;
  readonly PANEL_ORDER_KEY: string;
  /** Set once the dashboard tabs load. Save panels through `saveLivePanels`. */
  liveLayout?: LiveLayout;
  readonly PANEL_SPANS_KEY: string;
}

export interface AppModule {
  init(): void | Promise<void>;
  destroy(): void;
}

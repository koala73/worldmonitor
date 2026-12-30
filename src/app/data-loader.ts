import type { AppContext, AppModule } from '@/app/app-context';
import type { Earthquake } from '@/services/earthquakes';
import { enqueueSentryCall } from '@/bootstrap/sentry-defer';
import { isAnalyticsHost, track } from '@/services/analytics';
import { isPageUnloading } from '@/bootstrap/page-unload-signal';
import { holdsViewportRequests, onViewportRequestsResumed } from '@/services/orbital/lookup-host';
import { getRpcBaseUrl } from '@/services/rpc-client';
import { enqueuePanelCall, invokePanelMethod } from '@/app/pending-panel-data';
import { markLcpDebug } from '@/utils/lcp-debug';
import { runHydrationTier, type HydrationTask } from '@/app/hydration-scheduler';
import { ViewportHydrationLedger, type LoadAllDataTrigger } from '@/app/viewport-hydration-ledger';
import { yieldToMain } from '@/utils/after-paint';
import { getSignalAggregator, type SignalAggregator } from '@/app/lazy-services';
import { CANADA_ROAD_FRESHNESS_IDS } from '@/services/canada-roads-freshness';
import { getMilitaryFlightsModule, isFlightRuntimeStoppedError } from '@/services/military-flights-lazy';
import { getMilitaryVesselsModule, isVesselRuntimeStoppedError } from '@/services/military-vessels-lazy';
import type { ClusteredEvent, FlashKeywords, NewsItem, MapLayers, MilitaryFlight } from '@/types';
import type { MarketData, InternetOutage } from '@/types';
import type { TimeRange } from '@/components/MapContainer';
import { TIME_RANGE_MS } from '@/utils/time-range';
import {
  SECTORS,
  COMMODITIES,
  MARKET_SYMBOLS,
  STOCK_CATALOG,
  SITE_VARIANT,
  LAYER_TO_SOURCE,
  isPanelInVariantDefaults,
  digestEditionsFor,
} from '@/config';
import {
  FEEDS_META as FEEDS,
  CANONICAL_FEEDS_META as CANONICAL_FEEDS,
  INTEL_SOURCES_META as INTEL_SOURCES,
  type FeedMeta,
} from '@/config/feeds-meta';
import { resolveNewsCategories, enabledNewsCategoryKeys, type ResolvedCategory } from '@/config/feed-resolution';
import { variantShipsOrUserEnabled } from './panel-data-gate';
import { mergeSourceFairNewsItems } from '@/app/news-source-merge';
import {
  runNewsLoadPass,
  newsWorkListSignature,
  type NewsCategoryLoadOptions,
  type NewsIntelLoadOptions,
} from '@/app/news-loader-sequencing';
import {
  countPopulatedCategories,
  DigestPersistenceQueue,
  digestCacheKey,
  getScopedDigest,
  isDigestAgeLive,
  retainRicherScopedDigest,
  type DigestPersistenceEnvelope,
  type ScopedDigest,
} from '@/app/news-digest-acceptance';
import { withoutOwnSourceSuffix } from '@/utils/headline-title';
import { tokenizeForMatch } from '@/utils/keyword-match';
import { withTimeout } from '@/utils/with-timeout';
import { updateBaseline, calculateDeviation } from '@/services/storage';
import {
  fetchInternetOutages,
  getOutagesDataState,
  fetchTrafficAnomalies,
  fetchInternetConnectivity,
  fetchDdosAttacks,
  isOutagesConfigured,
} from '@/services/infrastructure';
import { fetchAisSignals, getAisStatus, isAisConfigured } from '@/services/maritime';
import {
  getCatalogSelection,
  getMarketWatchlistEntries,
  resolveEffectiveMarketWatchlist,
} from '@/services/market-watchlist';
import type { StockAnalysisResult } from '@/services/stock-analysis';
import { selectCompleteHydratedMarketQuotes } from '@/services/market-hydration';
import { transitionCiiAvailability } from '@/services/cii-availability';
import {
  resolveSectorHeatmapAvailability,
  resolveStockMarketAvailability,
} from '@/services/market-availability';
import { LatestRequestGuard } from '@/utils/latest-request-guard';
import type { StockBacktestResult } from '@/services/stock-backtest';
import type { StockAnalysisHistory } from '@/services/stock-analysis-history';
import { displayPubDateMs, effectivePubDateMs } from '@/services/feed-date';
import { mlWorker } from '@/services/ml-worker';
import { getGeoConvergenceModule } from '@/services/geo-convergence-lazy';
import type { TheaterPostureSummary } from '@/services/military-surge';
import { ingestConflictsForCountryData, ingestDisplacementForCountryData, ingestClimateForCountryData, ingestGpsJammingForCountryData, isInLearningMode, type CountryScore } from '@/services/country-instability';
import type { SatRecEntry } from '@/services/satellites';
import { dataFreshness, type DataSourceId } from '@/services/data-freshness';
import type { CorrelationSignal } from '@/services/correlation';
import type { UcdpExposureInput } from '@/services/conflict';
import { getTelegramIntelGeneration } from '@/services/telegram-intel-generation';
import { isUsableHydratedXFeed } from '@/services/x-intel-hydration';
import type { OrefAlertsResponse } from '@/services/oref-alerts';
import type { UkraineAlertsResponse } from '@/services/ukraine-alerts';
import { debounce, getCircuitBreakerCooldownInfo } from '@/utils';
import { addLocalDays, localCalendarDaysUntil, localYmd } from '@/utils/local-date';
import { isFeatureAvailable, isFeatureEnabled } from '@/services/runtime-config';
import { hasPremiumAccess } from '@/services/panel-gating';
import { isDesktopRuntime } from '@/services/runtime';
import { filterFeedsByLanguage } from '@/services/feed-language';
import { getAiFlowSettings } from '@/services/ai-flow-settings';
import { t, getCurrentLanguage } from '@/services/i18n';
import { ensureHydrated, getHydratedData, readSavedEarthquakes } from '@/services/bootstrap';
import { digestRetryDelayMs, isDegradedRateLimit, retryDegradedDigest } from '@/services/digest-retry';
import { publicRpcFetch } from '@/services/public-rpc-fetch';
import { adoptPrimedNewsDigest, newsDigestUrl, primedNewsDigestBudgetUsedMs } from '@/services/news-digest-prefetch';
import { CANONICAL_API_BASE, resolveDashboardApiFallbackUrl } from '../../shared/checkout-api-origin';
import { FIRST_HEADLINES_CATEGORY, primedFirstHeadlines } from '@/services/first-headlines-prefetch';
import type { ListFeedDigestResponse } from '@/generated/client/worldmonitor/news/v1/service_client';
import type { GetSectorSummaryResponse, ListMarketQuotesResponse, ListCommodityQuotesResponse } from '@/generated/client/worldmonitor/market/v1/service_client';
import type {
  AiTokensPanel,
  CommoditiesPanel,
  CryptoHeatmapPanel,
  CryptoPanel,
  DefiTokensPanel,
  HeatmapPanel,
  MarketPanel,
  OtherTokensPanel,
  SectorValuation,
} from '@/components/MarketPanel';
import type { ChinaCorporateDisclosureSnapshot } from '@/components/market-disclosures';

import type { StockAnalysisPanel } from '@/components/StockAnalysisPanel';
import type { DigestCoverageSummary } from '@/components/StatusPanel';
import type { StockBacktestPanel } from '@/components/StockBacktestPanel';
import type { PredictionPanel } from '@/components/PredictionPanel';
import type { StrategicPosturePanel } from '@/components/StrategicPosturePanel';

import type { EconomicPanel } from '@/components/EconomicPanel';
import type { GlobalProcurementPanel } from '@/components/GlobalProcurementPanel';
import type { GlobalTenderFilters } from '@/services/global-tenders';
import type { EnergyComplexPanel } from '@/components/EnergyComplexPanel';
import type { TechReadinessPanel } from '@/components/TechReadinessPanel';
import type { UcdpEventsPanel } from '@/components/UcdpEventsPanel';
import type { TradePolicyPanel } from '@/components/TradePolicyPanel';
import type { SupplyChainPanel } from '@/components/SupplyChainPanel';
import type { ChinaCorridorPanel } from '@/components/ChinaCorridorPanel';
import type { ChinaActivityNowcastPanel } from '@/components/ChinaActivityNowcastPanel';
import type { DiseaseOutbreaksPanel } from '@/components/DiseaseOutbreaksPanel';
import type { SocialVelocityPanel } from '@/components/SocialVelocityPanel';
import type { WsbTickerScannerPanel } from '@/components/WsbTickerScannerPanel';
import type { AAIISentimentPanel } from '@/components/AAIISentimentPanel';
import type { MarketBreadthPanel } from '@/components/MarketBreadthPanel';
import type { SatelliteFiresPanel } from '@/components/SatelliteFiresPanel';
// #4571: renewable-energy-data (+ its transitive economic edge) dynamic-imported
// inside loadRenewableData so it doesn't parse/execute at boot — the renewable
// panel is below-fold and its load is viewport-gated (shouldLoad('renewable')).
import type { PositiveGeoEvent } from '@/services/positive-events-geo';
import type { HappyContentCategory } from '@/services/positive-classifier';
import { deletePersistentCache, getPersistentCache, setPersistentCache } from '@/services/persistent-cache';
import { getActiveFrameworkForPanel, subscribeFrameworkChange } from '@/services/analysis-framework-store';
import type {
  RegimeMacroContext,
  YieldCurveContext,
  SectorBriefContext,
} from '@/services/daily-market-brief';
import type { CachedRiskScores } from '@/services/cached-risk-scores';
import type { NewsItem as ProtoNewsItem } from '@/generated/client/worldmonitor/news/v1/service_client';
import { fetchMarketImplications } from '@/services/market-implications';
import { fetchDiseaseOutbreaks } from '@/services/disease-outbreaks';
import {
  hydrateGeoHubPanelFromClusters,
  hydrateTechHubPanelFromClusters,
} from '@/app/hub-activity-hydration';
// Tech activity remains lazy-imported by hub-activity-hydration so the
// tech-activity → tech-hub-index → ~62KB tech-geo chain stays off the eager
// dashboard critical path (#4404).
import type { GeoHubsPanel } from '@/components/GeoHubsPanel';
import type { TechHubsPanel } from '@/components/TechHubsPanel';
import { EconomicServiceClient, MarketServiceClient, ResearchServiceClient } from '@/services/generated-rpc-clients';

import { protoItemToNewsItem } from '@/services/news-digest-items';
import { fetchSourceItems, fillFreeSlots, sourcesBelowCap } from '@/app/news-source-fill';
import { digestCarriesFeed } from '../../shared/news-catalog-browser';
import { splitGoogleNewsTitle } from '../../shared/country-coverage-rules';
import { withoutPublisherCredit } from '../../shared/non-event-alert.js';
import { normalizeStockSymbol } from '../../shared/stock-symbol';

type PhysicalPremiumFetcher = typeof import('@/services/market')['fetchPhysicalPremiums'];
type PhysicalDivergenceFetcher = typeof import('@/services/market')['fetchPhysicalDivergence'];

export async function loadPhysicalPremiumComparison(
  panel: Pick<CommoditiesPanel, 'updatePhysicalPremiums' | 'updatePhysicalDivergence' | 'showPhysicalDivergenceUnavailable'>,
  isCurrent: () => boolean,
  fetchPremiums: PhysicalPremiumFetcher,
  fetchDivergence: PhysicalDivergenceFetcher,
): Promise<void> {
  const [premiumsResult, divergenceResult] = await Promise.allSettled([
    fetchPremiums(),
    fetchDivergence(),
  ]);
  if (!isCurrent()) return;
  if (premiumsResult.status === 'fulfilled') panel.updatePhysicalPremiums(premiumsResult.value);
  if (divergenceResult.status === 'fulfilled') {
    panel.updatePhysicalDivergence(divergenceResult.value);
  } else {
    panel.showPhysicalDivergenceUnavailable();
  }
}

export async function loadPhysicalPremiumComparisonIfNeeded(
  panel: Pick<CommoditiesPanel,
    | 'shouldRefreshPhysicalComparison'
    | 'updatePhysicalPremiums'
    | 'updatePhysicalDivergence'
    | 'showPhysicalDivergenceUnavailable'>,
  isCurrent: () => boolean,
  fetchPremiums: PhysicalPremiumFetcher,
  fetchDivergence: PhysicalDivergenceFetcher,
): Promise<boolean> {
  if (!panel.shouldRefreshPhysicalComparison()) return false;
  await loadPhysicalPremiumComparison(panel, isCurrent, fetchPremiums, fetchDivergence);
  return true;
}


interface SelectedNewsDigest {
  digest: ListFeedDigestResponse;
  servedStale: boolean;
}

/**
 * The saved digest with the primed first-panel category laid over it. With
 * nothing saved (a first visit) the preview stands alone, by identity, so the
 * caller can tell a load that ended on it from one that landed a digest.
 */
export function withFirstHeadlinesPreview(
  saved: ListFeedDigestResponse | null,
  preview: ListFeedDigestResponse | null,
): ListFeedDigestResponse | null {
  if (!preview) return saved;
  if (!saved) return preview;
  return { ...saved, categories: { ...saved.categories, ...preview.categories } };
}

const CYBER_LAYER_ENABLED = import.meta.env.VITE_ENABLE_CYBER_LAYER === 'true';
// Iran-events domain sunset (war ended 2026-07). Default OFF: no fetch, even the
// CII/risk-scoring path. Set VITE_ENABLE_IRAN_ATTACKS=true to restore. Mirrors CYBER_LAYER_ENABLED.
const IRAN_ATTACKS_ENABLED = import.meta.env.VITE_ENABLE_IRAN_ATTACKS === 'true';
// Variants whose preset layout carries the trade and supply-chain panels.
const TRADE_SURFACE_VARIANTS = ['full', 'finance', 'commodity', 'energy'] as const;

export interface DataLoaderCallbacks {
  renderCriticalBanner: (postures: TheaterPostureSummary[]) => void;
  refreshOpenCountryBrief: () => void;
  refreshOpenCountryMilitary?: () => void;
  refreshOpenCountryTimeline?: () => void;
}

type HydrationTier = 1 | 2 | 3 | 4;
type DailyMarketBriefModule = typeof import('@/services/daily-market-brief');
type RssModule = Pick<typeof import('@/services/rss'), 'fetchCategoryFeeds' | 'getFeedFailures'>;
type BreakingNewsAlertsModule = Pick<typeof import('@/services/breaking-news-alerts'), 'checkBatchForBreakingAlerts' | 'dispatchOrefBreakingAlert'> & {
  ensureBreakingNewsAlertsInitialized?: () => void;
};
type TrendingHeadlineInput = import('@/services/trending-keywords').TrendingHeadlineInput;
type DrainTrendingSignals = typeof import('@/services/trending-keywords').drainTrendingSignals;

let dailyMarketBriefModulePromise: Promise<DailyMarketBriefModule> | null = null;
let rssModulePromise: Promise<RssModule> | null = null;
let breakingNewsAlertsModulePromise: Promise<BreakingNewsAlertsModule> | null = null;
let ingestHeadlinesPromise: Promise<(headlines: TrendingHeadlineInput[]) => void> | null = null;
let drainTrendingSignalsPromise: Promise<DrainTrendingSignals> | null = null;

function getBreakingNewsAlertsModule(): Promise<BreakingNewsAlertsModule> {
  breakingNewsAlertsModulePromise ??= import('@/services/breaking-news-alerts').catch((err) => {
    breakingNewsAlertsModulePromise = null;
    throw err;
  });
  return breakingNewsAlertsModulePromise;
}

function tryLoadGeoConvergenceModule(): Promise<Awaited<ReturnType<typeof getGeoConvergenceModule>> | null> {
  return getGeoConvergenceModule().catch((err) => {
    console.warn('[GeoConvergence] Optional chunk load failed:', err);
    return null;
  });
}

function getDailyMarketBriefModule(): Promise<DailyMarketBriefModule> {
  dailyMarketBriefModulePromise ??= import('@/services/daily-market-brief').catch((err) => {
    dailyMarketBriefModulePromise = null;
    throw err;
  });
  return dailyMarketBriefModulePromise;
}

function getRssModule(): Promise<RssModule> {
  rssModulePromise ??= import('@/services/rss').catch((err) => {
    rssModulePromise = null;
    throw err;
  });
  return rssModulePromise;
}

async function ingestTrendingHeadlines(headlines: TrendingHeadlineInput[]): Promise<void> {
  ingestHeadlinesPromise ??= import('@/services/trending-keywords')
    .then(module => module.ingestHeadlines)
    .catch((err) => {
      ingestHeadlinesPromise = null;
      throw err;
    });
  const ingestHeadlines = await ingestHeadlinesPromise;
  ingestHeadlines(headlines);
}

async function drainTrendingSignalQueue(): Promise<ReturnType<DrainTrendingSignals>> {
  try {
    drainTrendingSignalsPromise ??= import('@/services/trending-keywords')
      .then(module => module.drainTrendingSignals)
      .catch((err) => {
        drainTrendingSignalsPromise = null;
        throw err;
      });
    const drainTrendingSignals = await drainTrendingSignalsPromise;
    return drainTrendingSignals();
  } catch (err) {
    console.warn('[News] drainTrendingSignals failed (chunk load?):', err);
    return [];
  }
}

async function runSignalAggregator(
  statusPanel: AppContext['statusPanel'] | undefined,
  context: string,
  ingest: (aggregator: SignalAggregator) => void,
): Promise<void> {
  try {
    ingest(await getSignalAggregator());
    statusPanel?.updateApi('Signal Aggregator', { status: 'ok', errorMessage: undefined });
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : String(err);
    console.warn(`[SignalAggregator] ${context} skipped:`, err);
    statusPanel?.updateApi('Signal Aggregator', {
      status: 'error',
      errorMessage: `${context}: ${errorMessage}`,
    });
  }
}

const HYDRATION_TIER_ONE = new Set(['news', 'markets', 'intelligence']);

/**
 * The RefreshScheduler lane that calls `DataLoaderManager.refreshNews()`. Not
 * `news`: that inFlight key belongs to newsHydrationTask, whose replay a lane
 * holding it would strand (#12676).
 */
export const NEWS_REFRESH_LANE = 'newsRefresh';
const HYDRATION_TIER_TWO = new Set([
  'natural',
  'firms',
  'weather',
  'ais',
  'flights',
  'cyberThreats',
  'iranAttacks',
  'techEvents',
  'satellites',
  'webcams',
  'cables',
  'cableHealth',
  'diseaseOutbreaks',
  'socialVelocity',
  'economicStress',
  'sanctions',
  'resilienceRanking',
  'radiation',
]);
const HYDRATION_TIER_FOUR = new Set([
  'stockAnalysis',
  'stockBacktest',
  'dailyMarketBrief',
  'predictions',
  'forecasts',
  'simulation-outcome',
  'pizzint',
  'marketImplications',
  'wsbTickers',
  'techReadiness',
  'thermalEscalation',
  'crossSourceSignals',
]);
const HYDRATION_TIERS: HydrationTier[] = [1, 2, 3, 4];

interface FlashTarget extends FlashKeywords {
  lat: number;
  lon: number;
}

// Pad both sides for whole-token phrases. The general keyword matcher also
// expands "Russia" to "Russian", which can put a strike on Kyiv in Moscow.
function flashText(text: string): string {
  return ` ${tokenizeForMatch(text).ordered.join(' ')} `;
}

function flashHeadline({ title, publisher, source, link }: NewsItem): string {
  const outlet = publisher?.trim();
  const headline = withoutOwnSourceSuffix(title, outlet || source);
  if (outlet || headline !== title) return headline;
  // RSS fallback carries the Google News feed label instead of the publisher.
  if (/^https?:\/\/news\.google\.com\/(?:rss\/)?articles\//i.test(link)) {
    const google = splitGoogleNewsTitle(title);
    if (google.source) return google.title;
  }
  return withoutPublisherCredit(title);
}

type NewsClusteringProfilePath = 'hybrid' | 'analysis-worker';

interface NewsClusteringProfileResult {
  generation: number;
  selectedPath: NewsClusteringProfilePath;
  mlAvailableAtSelection: boolean;
  itemCount: number;
  clusterCount: number;
}

interface NewsClusteringProfileHook {
  getState(): {
    mlAvailable: boolean;
    capabilities: typeof mlWorker.mlCapabilities;
    loadedModelIds: string[];
  };
  run(path: NewsClusteringProfilePath, items: ProtoNewsItem[]): Promise<NewsClusteringProfileResult>;
}

type NewsClusteringProfileWindow = Window & {
  __wmNewsClusteringProfile?: NewsClusteringProfileHook;
};

export class DataLoaderManager implements AppModule {
  private ctx: AppContext;
  private callbacks: DataLoaderCallbacks;

  private mapFlashCache: Map<string, number> = new Map();
  private readonly MAP_FLASH_COOLDOWN_MS = 10 * 60 * 1000;
  private outageAuxGeneration = 0;
  private ddosInFlight: Promise<void> | null = null;
  private ddosPanelDeliveryPending = false;
  private ddosMapTargetCount = 0;
  private cyberThreatsInFlight: Promise<void> | null = null;
  private geoEarthquakeGeneration = 0;
  private receivedEarthquakes = false;
  private geoProtestGeneration = 0;
  private geoMilitaryGeneration = 0;
  // Panels fill one by one, and a map update rescans every headline, so wait for the batch.
  private readonly updateMapNewsDebounced = debounce(() => {
    this.ctx.map?.updateHotspotActivity(this.ctx.allNews);
  }, 500);

  private readonly applyTimeRangeFilterToNewsPanelsDebounced = debounce(() => {
    this.applyTimeRangeFilterToNewsPanels();
  }, 120);

  public updateSearchIndex: () => void = () => {};

  private callPanel(key: string, method: string, ...args: unknown[]): void {
    // Panel update methods are async; invokePanelMethod keeps a rejection
    // observable instead of letting it escape to onunhandledrejection
    // (WORLDMONITOR-11N).
    if (invokePanelMethod(this.ctx.panels[key], key, method, args)) return;
    enqueuePanelCall(key, method, args);
  }

  private panelHasRetainedData(key: string): boolean {
    const panel = this.ctx.panels[key] as { hasData?: () => boolean } | undefined;
    return typeof panel?.hasData === 'function' && panel.hasData();
  }

  private showColdLoadError(key: string): void {
    if (this.panelHasRetainedData(key)) return;
    this.callPanel(key, 'showError');
  }

  private boundMarketWatchlistHandler: (() => void) | null = null;
  private satellitePropagationCleanup: (() => void) | null = null;
  private satelliteLoadGeneration = 0;
  private activeSatelliteLoadGeneration: number | null = null;
  private satelliteReloadPending = false;
  private dailyBriefGeneration = 0;
  private _stockAnalysisGeneration = 0;
  private readonly marketLoadGuard = new LatestRequestGuard();
  private readonly physicalComparisonLoadGuard = new LatestRequestGuard();
  private readonly mineralProductionLoadGuard = new LatestRequestGuard();
  // Prediction ranking snapshots ctx.resolvedLocation at fetch start. A late
  // region arrival (e.g. delayed geolocation, #7778) bumps the generation so
  // the re-ranking pass — not the stale in-flight request — owns the commit.
  private readonly predictionRegionGuard = new LatestRequestGuard();
  private globalTenderGeneration = 0;
  private globalTenderFilters: GlobalTenderFilters = {};
  private activeGlobalTenderScopedGeneration: number | null = null;
  private dailyBriefFrameworkUnsubscribe: (() => void) | null = null;
  private marketImplicationsFrameworkUnsubscribe: (() => void) | null = null;
  private stopViewportResume: (() => void) | null = null;
  private orefUnsubscribe: (() => void) | null = null;
  private orefDisposed = false;
  private ukraineUnsubscribe: (() => void) | null = null;
  private ukraineDisposed = false;
  private cachedSatRecs: SatRecEntry[] | null = null;
  // The scheduled refresh replaces intelligenceCache before fetching new data.
  private ucdpExposure?: UcdpExposureInput;
  private ucdpExposureAvailable = false;
  private ucdpExposureCached = false;
  private ucdpLoadGeneration = 0;
  private activeUcdpLayerGeneration: number | null = null;
  private ucdpReloadPending = false;
  private loadAllDataPromise: Promise<void> | null = null;
  private loadAllDataRerunRequested = false;
  private loadAllDataQueuedForceAll = false;
  private loadAllDataQueuedFullPass = false;
  private readonly viewportHydration = new ViewportHydrationLedger();
  private xIntelAbortController: AbortController | null = null;
  // True once a live X fetch has rendered. Gates whether a later transport
  // failure may blank the panel (it may not) or must surface an error (it must,
  // when nothing good is on screen yet).
  private xIntelHasLiveData = false;

  private digestBreaker = { state: 'closed' as 'closed' | 'open' | 'half-open', failures: 0, cooldownUntil: 0 };
  // One empty-panel digest retry: pending timer, online handler, and whether it already ran.
  // beginNewsLoad() and destroy() clear it. A probe skips the fetch while offline,
  // while the page is unloading, or when the news generation or cache key changed.
  private drT: ReturnType<typeof setTimeout> | 0 = 0;
  private drO: (() => void) | 0 = 0;
  private drU = 0;
  private digestRetryAt = 0;
  // Notification freshness belongs to the exact news generation committed to
  // ctx.allNews. Fetches carry their own selection state until that commit, so
  // a late stale or obsolete-language response cannot re-mute newer fresh data.
  private newsLoadGeneration = 0;
  private fullEditionIntel: { generation: number; selection: Promise<SelectedNewsDigest | null> } | null = null;
  private committedNewsGeneration = 0;
  private committedNewsServedStale = false;
  // Must outlast the server's own response deadline (RESPONSE_DEADLINE_MS,
  // 22 s, in list-feed-digest.ts) plus the body download. At 8 s the browser
  // abandoned digests the server was still delivering (Sentry WORLDMONITOR-1D4).
  // First paint does not wait on this: it renders after digestFirstPaintGraceMs.
  private readonly digestRequestTimeoutMs = 25_000;
  private readonly digestFirstPaintGraceMs = 1500;
  /** Upper bound on a single news hydration load before releasing the `news` latch (#6683, #12676). */
  private newsLoadLeaseMs = 120_000;
  private cancelActiveNewsLoadLease: (() => void) | null = null;
  /** A news hydration request that arrived while a news load was still running. */
  private newsHydrationReplay: { forceAll: boolean } | null = null;
  /** The running news hydration load, including the part after first paint. */
  private activeNewsLoad: Promise<void> | null = null;
  private readonly digestBreakerCooldownMs = 5 * 60 * 1000;
  /** Failure kinds already sent to Sentry this page load (one event per kind). */
  private readonly reportedDigestFailures = new Set<DigestFetchFailureKind>();
  /** Same bound for the analytics count, kept apart so a degraded outcome cannot use up the Sentry slot of a later empty one. */
  private readonly countedDigestDegradations = new Set<DigestFetchFailureKind>();
  private readonly persistedDigestMaxAgeMs = 6 * 60 * 60 * 1000;
  private readonly outageFallbackCategoryFeedLimit = 3;
  private readonly outageFallbackIntelFeedLimit = 6;
  private readonly outageFallbackBatchSize = 2;
  /**
   * Ceiling on a cross-edition panel's merged item set. A category placed in
   * several editions gets up to 20 items (`MAX_ITEMS_PER_CATEGORY`) from each
   * edition's digest; 40 keeps the panel, `ctx.allNews` and the clustering
   * input the same order of magnitude as a single-digest category.
   */
  private readonly customCategoryMergedItemLimit = 40;
  private lastGoodDigest: ScopedDigest<ListFeedDigestResponse> | null = null;
  private lastGoodDigestWriteSeq = 0;
  // Storage deletion is best effort. For the rest of this page use only a
  // new in-memory copy for this scope, even if a backend still has old data.
  private readonly digestRevocations = new Map<string, { replacement?: DigestPersistenceEnvelope<ListFeedDigestResponse> }>();
  // A panel and a completed batch can still hold different arrays of the
  // same rows. Each batch shares one check against its original revisions.
  private readonly newsItemValidity = new WeakMap<NewsItem, () => boolean>();
  private readonly isCurrentNewsItem = (item: NewsItem): boolean => this.newsItemValidity.get(item)?.() ?? true;
  private newsLocationsInvalidated = false;
  private readonly digestPersistenceQueue = new DigestPersistenceQueue<ListFeedDigestResponse>({
    cacheMaxAgeMs: this.persistedDigestMaxAgeMs,
    read: (key) => this.readDigestEnvelope(key),
    write: (key, data) => setPersistentCache(key, data),
    onSkipPersist: (fetchedCategoryCount, cachedCategoryCount) => {
      console.warn(
        `[News] Digest covers ${fetchedCategoryCount} categories, fewer than the ` +
        `${cachedCategoryCount} already cached — keeping the cached last-good digest`,
      );
    },
  });
  /**
   * Work-list signature of the last news load that actually landed data, or
   * `null` if none has. Gates loadAllData()'s `news` task — see
   * `shouldHydrateNews`. Left unset when a load throws or comes back empty with
   * no usable digest, so a failed load stays retryable.
   */
  private loadedNewsSignature: string | null = null;

  constructor(ctx: AppContext, callbacks: DataLoaderCallbacks) {
    this.ctx = ctx;
    this.callbacks = callbacks;
    if (import.meta.env.VITE_E2E === '1') {
      (window as NewsClusteringProfileWindow).__wmNewsClusteringProfile = {
        getState: () => ({
          mlAvailable: mlWorker.isAvailable,
          capabilities: mlWorker.mlCapabilities,
          loadedModelIds: mlWorker.loadedModelIds,
        }),
        run: (path, items) => this.runNewsClusteringProfile(path, items),
      };
    }
  }

  private getHydrationTier(name: string): HydrationTier {
    if (HYDRATION_TIER_ONE.has(name)) return 1;
    if (HYDRATION_TIER_TWO.has(name)) return 2;
    if (HYDRATION_TIER_FOUR.has(name)) return 4;
    return 3;
  }

  private markHydration(label: string): void {
    if (typeof performance === 'undefined' || typeof performance.mark !== 'function') return;
    performance.mark(label);
  }

  private async runHydrationTasks(tasks: HydrationTask[], forceAll: boolean): Promise<void> {
    const prioritized = tasks
      .map((task, order) => ({ ...task, order, tier: this.getHydrationTier(task.name) }))
      .sort((a, b) => a.tier - b.tier || a.order - b.order);

    // On the mobile profile, starting several panel loaders in the same task
    // lets their dynamic-import evaluation and synchronous render work merge
    // into one long task. Keep desktop concurrency, but give the browser a
    // scheduling boundary between every mobile panel in a tier. (#5165)
    const maxConcurrency = this.ctx.isMobile ? 1 : (forceAll ? 6 : 3);
    const failures: Array<{ name: string; reason: unknown }> = [];
    this.markHydration(`wm:hydration:${forceAll ? 'force' : 'viewport'}:start`);

    for (const tier of HYDRATION_TIERS) {
      const tierTasks = prioritized.filter(task => task.tier === tier);
      if (tierTasks.length === 0) continue;

      this.markHydration(`wm:hydration:tier-${tier}:start`);
      await runHydrationTier({
        tasks: tierTasks,
        maxConcurrency,
        yieldToMain,
        onFailure: (name, reason) => failures.push({ name, reason }),
      });
      this.markHydration(`wm:hydration:tier-${tier}:end`);
      if (tier < 4 && prioritized.some(task => task.tier > tier)) await yieldToMain();
    }

    this.markHydration(`wm:hydration:${forceAll ? 'force' : 'viewport'}:end`);
    failures.forEach(({ name, reason }) => {
      console.error(`[App] ${name} load failed:`, reason);
    });
  }

  init(): void {
    this.boundMarketWatchlistHandler = () => {
      void this.loadMarkets().then(async () => {
        if (hasPremiumAccess()) {
          // All three loaders own a different panel and swallow their own
          // failures, so serializing them only added latency to a watchlist
          // edit. The boot path already fans them out the same way (#6770).
          await Promise.all([
            this.loadStockAnalysis(),
            this.loadStockBacktest(),
            this.loadDailyMarketBrief(true),
          ]);
        }
      });
    };
    window.addEventListener('wm-market-watchlist-changed', this.boundMarketWatchlistHandler as EventListener);

    this.dailyBriefFrameworkUnsubscribe = subscribeFrameworkChange('daily-market-brief', () => {
      void this.loadDailyMarketBrief(true);
    });
    this.marketImplicationsFrameworkUnsubscribe = subscribeFrameworkChange('market-implications', () => {
      void this.loadMarketImplications();
    });
    // Webcams held while the satellite pass lookup was open load for where the map is now.
    // The maps refetch their own imagery footprints.
    this.stopViewportResume = onViewportRequestsResumed(() => {
      if (this.ctx.mapLayers.webcams) void this.loadWebcams();
    });
  }

  destroy(): void {
    clearTimeout(this.cableHealthExpiry);
    this.cancelActiveNewsLoadLease?.();
    this.cancelActiveNewsLoadLease = null;
    this.sDr();
    this.newsLoadGeneration += 1;
    this.geoEarthquakeGeneration += 1;
    this.geoProtestGeneration += 1;
    this.geoMilitaryGeneration += 1;
    this.ucdpLoadGeneration += 1;
    this.activeUcdpLayerGeneration = null;
    this.ucdpReloadPending = false;
    if (import.meta.env.VITE_E2E === '1') {
      const profileWindow = window as NewsClusteringProfileWindow;
      delete profileWindow.__wmNewsClusteringProfile;
    }
    this.globalTenderGeneration += 1;
    this.activeGlobalTenderScopedGeneration = null;
    this.stopSatellitePropagation();
    if (this.imageryRetryTimer) { clearTimeout(this.imageryRetryTimer); this.imageryRetryTimer = null; }
    this.applyTimeRangeFilterToNewsPanelsDebounced.cancel();
    this.updateMapNewsDebounced.cancel();
    this.xIntelAbortController?.abort();
    this.xIntelAbortController = null;
    this.orefDisposed = true;
    this.orefUnsubscribe?.();
    this.orefUnsubscribe = null;
    this.orefAlerts?.stopOrefPolling();
    this.ukraineDisposed = true;
    this.ukraineUnsubscribe?.();
    this.ukraineUnsubscribe = null;
    this.ukraineAlerts?.stopUkraineAlertsPolling();
    if (this.boundMarketWatchlistHandler) {
      window.removeEventListener('wm-market-watchlist-changed', this.boundMarketWatchlistHandler as EventListener);
      this.boundMarketWatchlistHandler = null;
    }
    this.dailyBriefFrameworkUnsubscribe?.();
    this.dailyBriefFrameworkUnsubscribe = null;
    this.marketImplicationsFrameworkUnsubscribe?.();
    this.marketImplicationsFrameworkUnsubscribe = null;
    this.stopViewportResume?.();
    this.stopViewportResume = null;
  }

  private cachedRiskScoresMod: typeof import('@/services/cached-risk-scores') | null = null;
  private cachedRiskScoresPromise: Promise<typeof import('@/services/cached-risk-scores') | null> | null = null;

  private ensureCachedRiskScoresMod(): Promise<typeof import('@/services/cached-risk-scores') | null> {
    if (this.cachedRiskScoresMod) return Promise.resolve(this.cachedRiskScoresMod);
    if (!this.cachedRiskScoresPromise) {
      this.cachedRiskScoresPromise = import('@/services/cached-risk-scores')
        .then((mod) => {
          this.cachedRiskScoresMod = mod;
          return mod;
        })
        .catch(() => {
          this.cachedRiskScoresPromise = null;
          return null;
        });
    }
    return this.cachedRiskScoresPromise;
  }

  private async isStillInLearningMode(): Promise<boolean> {
    if (!isInLearningMode()) return false;
    if (!this.cachedRiskScoresMod) {
      await this.ensureCachedRiskScoresMod();
    }
    return isInLearningMode();
  }

  private getAuthoritativeCachedRiskScores(): CachedRiskScores | null {
    const cached = this.cachedRiskScoresMod?.getCachedScores() ?? null;
    return cached?.cii.length ? cached : null;
  }

  private appliedCiiState: CachedRiskScores | null | undefined;

  private applyCiiScoresToMap(scores: CountryScore[]): void {
    this.ctx.map?.setCIIScores(scores.map(s => ({ code: s.code, score: s.score, level: s.level })));
    this.ctx.map?.setLayerReady('ciiChoropleth', scores.length > 0);
  }

  private refreshCiiAndBrief(): void {
    const cached = this.getAuthoritativeCachedRiskScores();
    const transition = transitionCiiAvailability(this.appliedCiiState, cached);
    this.appliedCiiState = transition.nextState;

    if (transition.render === 'cached' && cached && this.cachedRiskScoresMod) {
      this.callPanel('cii', 'renderFromCached', cached);
      this.applyCiiScoresToMap(cached.cii.map(this.cachedRiskScoresMod.toCountryScore));
      this.callPanel('strategic-posture', 'refreshInstabilityNotes');
    } else if (transition.render === 'unavailable') {
      this.callPanel('cii', 'renderUnavailable');
      this.applyCiiScoresToMap([]);
      this.callPanel('strategic-posture', 'refreshInstabilityNotes');
    }

    if (transition.refreshBrief) this.callbacks.refreshOpenCountryBrief();
  }

  public refreshGeometryDependentCountryData(): void {
    markLcpDebug('wm:data:country-geometry-replay-start');
    const cache = this.ctx.intelligenceCache;
    // GPS rows have no country hint, so replay them after precision geometry
    // becomes available for the country-detail jamming count.
    if (cache.gpsJamming?.length) {
      ingestGpsJammingForCountryData(cache.gpsJamming);
    }

    markLcpDebug('wm:data:country-geometry-replay-ready', { replayed: cache.gpsJamming?.length ? 1 : 0 });
  }

  /**
   * Digests of OTHER editions, fetched for cross-edition panels: a category a
   * user enabled from another edition's dashboard is served by that edition's
   * digest instead of per-feed browser fetches. One in-flight request per
   * (edition, language), reused for `crossEditionDigestTtlMs` so N panels from
   * the same edition cost one request per refresh. A failed fetch is not
   * cached, so the next refresh retries it.
   */
  private readonly crossEditionDigests = new Map<string, { at: number; promise: Promise<ListFeedDigestResponse | null> }>();
  private readonly crossLanguageFallbackDigests = new WeakSet<ListFeedDigestResponse>();
  private readonly crossEditionDigestTtlMs = 5 * 60_000;

  private fetchEditionDigest(edition: string, language: string): Promise<ListFeedDigestResponse | null> {
    const key = `${edition}:${language}`;
    const scope = digestCacheKey(edition, language);
    const revision = this.digestRevocations.get(scope);
    const now = Date.now();
    const cached = this.crossEditionDigests.get(key);
    if (cached && now - cached.at < this.crossEditionDigestTtlMs) return cached.promise;
    const promise = (async (): Promise<ListFeedDigestResponse | null> => {
      try {
        const signal = AbortSignal.timeout(this.digestRequestTimeoutMs);
        const url = newsDigestUrl(encodeURIComponent(edition), encodeURIComponent(language));
        const read = () => publicRpcFetch(url, { signal });
        const resp = await retryDegradedDigest(await read(), signal, read);
        if (!resp.ok) return null;
        const fallbackLang = resp.headers?.get?.('X-Digest-Fallback-Lang');
        const isCrossLanguageFallback = Boolean(fallbackLang && fallbackLang !== language);
        const data = await resp.json() as ListFeedDigestResponse;
        const restricted = shouldResetDigestCache(resp, data, isCrossLanguageFallback);
        if (restricted) await this.invalidateDigest(scope);
        else if (revision !== this.digestRevocations.get(scope)) return null;
        if (!digestHasItems(data)) return null;
        if (isCrossLanguageFallback) this.crossLanguageFallbackDigests.add(data);
        // As for the home digest (#7084), a stale or cross-language replay must not restart the saved copy's clock.
        if (!restricted && data.coverage?.servedStale !== true && !isCrossLanguageFallback) {
          this.persistDigest(scope, data);
        }
        return data;
      } catch (e) {
        console.warn(`[News] ${edition} digest fetch for a cross-edition panel failed:`, e);
        return null;
      }
    })();
    this.crossEditionDigests.set(key, { at: now, promise });
    void promise.then((data) => {
      if (!data && this.crossEditionDigests.get(key)?.promise === promise) this.crossEditionDigests.delete(key);
    });
    return promise;
  }

  /** The live edition digest, else the copy a previous page load saved. */
  private async selectEditionDigest(edition: string, language: string): Promise<SelectedNewsDigest | null> {
    const live = await this.fetchEditionDigest(edition, language);
    if (live) {
      if (this.crossLanguageFallbackDigests.has(live)) {
        const saved = await this.readSavedDigest(digestCacheKey(edition, language));
        if (saved && digestHasItems(saved)) return { digest: saved, servedStale: true };
        return { digest: live, servedStale: true };
      }
      return { digest: live, servedStale: live.coverage?.servedStale === true };
    }
    const saved = await this.readSavedDigest(digestCacheKey(edition, language));
    return saved ? { digest: saved, servedStale: true } : null;
  }

  /**
   * Cached rows of the enabled sources in `feeds` that this language's digest
   * fetches but that have no item in `delivered` (#9796). Never rejects.
   */
  private async sourceRowsBelowCap(
    category: string,
    editions: readonly string[],
    delivered: readonly NewsItem[],
    feeds: readonly Pick<FeedMeta, 'name' | 'digestLang'>[],
  ): Promise<NewsItem[]> {
    // A source the language's digest skips still has a cached row; reading it
    // would show this panel items it never had.
    const language = getCurrentLanguage();
    const missing = sourcesBelowCap(delivered, feeds.filter(feed => digestCarriesFeed(feed, language)).map(feed => feed.name));
    if (missing.length === 0) return [];
    const wanted = new Set(missing);
    // The fill RPC does not identify which of the requested editions supplied
    // a row. Discard the fill if any of them was revoked during the request.
    const keys = editions.map(edition => digestCacheKey(edition, language));
    const current = this.digestValidity(keys);
    const rows = await fetchSourceItems(editions, category, missing, language);
    if (!current()) return [];
    return this.trackDigestItems(rows.filter(item => wanted.has(item.source)), keys);
  }

  /**
   * Re-renders the already painted `items` with `rows` in their free slots, up
   * to `limit`. The panel never waits on it. A fill is dropped once a newer
   * load started or another render replaced `items` (a fallback digest
   * followed by the live one in the same load). The added rows also reach
   * `ctx.allNews`: before this load commits, through `items`, which the
   * load returned and commits; after, by appending to the committed set.
   */
  private fillAfterRender(category: string, generation: number, items: NewsItem[], rows: Promise<NewsItem[]>, limit: number): void {
    void rows.then((found) => {
      if (!this.isCurrentNewsLoad(generation) || this.ctx.newsByCategory[category] !== items) return;
      const filled = fillFreeSlots(items, found, limit);
      if (filled.length === items.length) return;
      const shown = new Set(items);
      const added = filled.filter(item => !shown.has(item));
      this.renderNewsForCategory(category, filled);
      this.ctx.statusPanel?.updateFeed(category.charAt(0).toUpperCase() + category.slice(1), {
        status: 'ok',
        itemCount: filled.length,
      });
      if (this.committedNewsGeneration === generation) {
        this.ctx.allNews = [...this.ctx.allNews, ...added];
        this.updateMapNewsDebounced();
        this.updateMonitorResults();
      } else {
        items.push(...added);
      }
    });
  }

  /**
   * Items for a cross-edition panel, read from every other edition whose
   * digest carries `category` (a key such as `markets` is placed in both the
   * finance and commodity editions), live or saved. `complete` is false when
   * some of those digests are unavailable; null means all of them are.
   */
  private async crossEditionCategoryItems(
    category: string,
  ): Promise<{ items: NewsItem[]; servedStale: boolean; complete: boolean } | null> {
    const editions = digestEditionsFor(category).filter(edition => edition !== SITE_VARIANT);
    if (editions.length === 0) return null;
    const language = getCurrentLanguage();
    const selections = await Promise.all(editions.map(edition => this.selectEditionDigest(edition, language)));
    const carrying = selections.flatMap((selection, i) => {
      const bucket = selection?.digest.categories?.[category];
      if (!selection || !bucket) return [];
      const items = this.trackDigestItems((bucket.items ?? []).map(protoItemToNewsItem), [digestCacheKey(editions[i]!, language)]);
      return [{ items, servedStale: selection.servedStale }];
    });
    if (carrying.length === 0) return null;
    return {
      items: carrying.flatMap(s => s.items),
      servedStale: carrying.some(s => s.servedStale),
      complete: carrying.length === editions.length,
    };
  }

  /**
   * `firstFailure` is set only on the one retry below: the failure that earned
   * it, so this load's single report names what happened and how the retry went.
   */
  private async tryFetchDigest(
    firstFailure: DigestFetchFailure | null = null,
    generation = this.newsLoadGeneration,
  ): Promise<SelectedNewsDigest | null> {
    const now = Date.now();
    // Capture request and persistence scope together. Sampling the language again
    // after the response would let an old-language request populate the new
    // language's cache when the user switches languages in flight.
    const requestLanguage = getCurrentLanguage();
    const requestKey = this.digestCacheKey(requestLanguage);
    const requestRevision = this.digestRevocations.get(requestKey);

    if (this.digestBreaker.state === 'open') {
      if (now < this.digestBreaker.cooldownUntil) {
        const fallback = this.getRetainedDigest(requestKey) ?? await this.loadPersistedDigest(requestKey);
        this.reportDigestCoverage(fallback, fallback ? 'stale' : 'unavailable', 'device', generation);
        return fallback ? { digest: fallback, servedStale: true } : null; // pragma: allowlist secret
      }
      this.digestBreaker.state = 'half-open';
    }

    // Kept so the catch can tell our deadline from other aborts: WebKit rejects
    // a timed-out fetch with AbortError, not TimeoutError (Sentry WORLDMONITOR-1D5).
    let deadline: AbortSignal | null = null;
    let phase: DigestFetchFailure['phase'] = 'before-headers';
    let cfRay: string | undefined;
    let handledRateLimit = false;
    try {
      markLcpDebug('wm:data:feed-digest-start');
      // App.init may already have started this request (news-digest-prefetch.ts);
      // its elapsed wait counts against the deadline. A prime for another
      // digest is not adopted, so the fresh request keeps the full deadline.
      const primaryUrl = newsDigestUrl(SITE_VARIANT, requestLanguage);
      // The runtime cannot fall back with an expired signal or after headers
      // arrive. Spend the existing retry on the dashboard's public route with
      // a fresh deadline. An absolute URL keeps it out of the API redirect.
      const url = firstFailure && firstFailure.phase !== 'response' && primaryUrl.startsWith(`${CANONICAL_API_BASE}/`)
        ? resolveDashboardApiFallbackUrl(primaryUrl.slice(CANONICAL_API_BASE.length), isDesktopRuntime()) ?? primaryUrl
        : primaryUrl;
      deadline = AbortSignal.timeout(Math.max(0, this.digestRequestTimeoutMs - primedNewsDigestBudgetUsedMs(url)));
      const signal = deadline;
      const read = () => publicRpcFetch(url, { signal });
      const initial = await (adoptPrimedNewsDigest(url, signal) ?? read());
      phase = 'response';
      cfRay = digestCfRay(initial);
      let resp = initial;
      if (!firstFailure && isDegradedRateLimit(initial)) {
        // Spend the one retry here, including for an adopted prefetch. A failed
        // replay must not also trigger the generic 5xx/network retry below.
        handledRateLimit = true;
        if (this.digestBreaker.state === 'closed') {
          try {
            resp = await retryDegradedDigest(initial, signal, async () => {
              if (isPageUnloading() || navigator.onLine === false || this.digestCacheKey() !== requestKey) return initial;
              // Count a retry only once the wait and cancellation checks pass.
              firstFailure = {
                error: new DigestHttpError(initial), deadlineExpired: false,
                phase: 'response', cfRay: digestCfRay(initial),
              };
              phase = 'before-headers';
              cfRay = undefined;
              return read();
            });
          } catch (err) {
            // Deadline expiry during Retry-After still received the initial 503.
            if (firstFailure || !signal.aborted) throw err;
          }
        }
      }
      phase = 'response';
      cfRay = digestCfRay(resp);
      if (!resp.ok) {
        if (isDegradedRateLimit(resp) && this.isCurrentNewsLoad(generation)) {
          this.digestRetryAt = Date.now() + digestRetryDelayMs(resp);
        }
        throw new DigestHttpError(resp);
      }
      const fallbackLang = resp.headers?.get?.('X-Digest-Fallback-Lang');
      const isCrossLanguageFallback = Boolean(fallbackLang && fallbackLang !== requestLanguage);
      phase = 'download';
      const data = await resp.json() as ListFeedDigestResponse;
      phase = 'response';
      const catCount = countPopulatedCategories(data);
      const restricted = shouldResetDigestCache(resp, data, isCrossLanguageFallback);
      if (restricted) await this.invalidateDigest(requestKey);
      else if (this.digestRevocations.get(requestKey) !== requestRevision) return null;
      // A 200 with no populated categories leaves every preset panel without news. Use the
      // browser fallback and protect the saved digest (#5877). An explicit
      // unavailable state makes the request eligible for the existing retry.
      if (catCount === 0) throw new EmptyDigestError(data, isCrossLanguageFallback);
      markLcpDebug('wm:data:feed-digest-ready', { categories: catCount });
      console.info(`[News] Digest fetched: ${catCount} populated categories`);
      // #7084: do NOT reset the client's own six-hour clock with content the
      // server already told us is stale. persistDigest stamps a write clock and
      // loadPersistedDigest expires on that clock, so re-persisting a body that
      // is already up to six hours old would buy it another six — roughly
      // doubling the staleness ceiling the server contract promises. The body
      // is still fine to render now; it just must not become the client's fresh
      // last-good. The in-memory retained digest below is deliberately still
      // updated: it carries no clock, does not survive a reload, and so cannot
      // extend any window.
      if (data.coverage?.servedStale === true || isCrossLanguageFallback) {
        console.info(
          `[News] Digest served stale (${data.coverage?.staleReason || 'unknown'}, ` +
            `${data.coverage?.staleAgeSeconds ?? 0}s) — rendering without re-persisting`,
        );
      } else if (!restricted) {
        this.persistDigest(requestKey, data);
      }
      this.digestBreaker = { state: 'closed', failures: 0, cooldownUntil: 0 };
      this.drU = 0;
      this.digestRetryAt = 0;

      const currentKey = this.digestCacheKey();
      if (currentKey !== requestKey) {
        // The response is valid for the scope it requested and may refresh that
        // scope's persistent cache, but it must not become live data or an
        // in-memory fallback for the language now active.
        const fallback = this.getRetainedDigest(currentKey) ?? await this.loadPersistedDigest(currentKey);
        this.reportDigestCoverage(fallback, fallback ? 'stale' : 'unavailable', 'switching', generation);
        return fallback ? { digest: fallback, servedStale: true } : null;
      }
      if (isCrossLanguageFallback) {
        const retainedLocal = this.getRetainedDigest(currentKey);
        const existingLocal = retainedLocal ?? await this.loadPersistedDigest(currentKey);
        if (existingLocal && digestHasItems(existingLocal)) {
          if (firstFailure) this.reportDigestFetchFailure(firstFailure, retainedLocal ? 'retained' : 'saved', 'recovered');
          this.reportDigestCoverage(existingLocal, 'stale', 'device', generation);
          return { digest: existingLocal, servedStale: true };
        }
        if (firstFailure) this.reportDigestFetchFailure(firstFailure, 'none', digestHasItems(data) ? 'recovered' : 'failed');
        this.reportDigestCoverage(data, undefined, 'device', generation);
        return { digest: data, servedStale: true };
      }
      if (!restricted) this.lastGoodDigest = retainRicherScopedDigest(this.lastGoodDigest, requestKey, data);
      this.lastGoodDigestWriteSeq += 1;
      // A retry that answered with no stories left the panels as empty as the
      // failure did, so it is not a recovery.
      if (firstFailure) this.reportDigestFetchFailure(firstFailure, 'none', digestHasItems(data) ? 'recovered' : 'failed');
      this.reportDigestCoverage(data, undefined, 'device', generation);
      return { digest: data, servedStale: data.coverage?.servedStale === true };
    } catch (e) {
      // Read before any await: a slow fallback read below can outlast the
      // deadline and would turn an unrelated abort into a "timeout".
      const deadlineExpired = deadline?.aborted === true;
      const failure: DigestFetchFailure = {
        error: e,
        deadlineExpired,
        // Response.json() reads the body before it parses JSON.
        phase: phase === 'download' && digestErrorName(e) === 'SyntaxError' ? 'decode' : phase,
        cfRay,
      };
      markLcpDebug('wm:data:feed-digest-error');
      console.warn('[News] Digest fetch failed, using fallback:', e);
      this.digestBreaker.failures++;
      if (this.digestBreaker.failures >= 2) {
        this.digestBreaker.state = 'open';
        this.digestBreaker.cooldownUntil = now + this.digestBreakerCooldownMs;
      }
      const currentKey = this.digestCacheKey();
      const retained = this.getRetainedDigest(currentKey);
      const fallback = retained ?? await this.loadPersistedDigest(currentKey);
      // Nothing to show and a failure a second request can clear: try once more
      // now rather than leave the news panels empty until the next refresh
      // (Sentry WORLDMONITOR-1D4: the CDN serves this route, and requests that
      // timed out had mostly never reached the origin).
      if (
        !firstFailure
        && !handledRateLimit
        && !fallback
        && currentKey === requestKey
        && this.isCurrentNewsLoad(generation)
        && this.digestBreaker.state === 'closed'
        && isRetryableDigestFailure(e, deadlineExpired)
        && !(typeof navigator !== 'undefined' && navigator.onLine === false)
        && !isPageUnloading()
      ) {
        console.info('[News] Retrying the digest once: no saved copy to show');
        return this.tryFetchDigest(failure, generation);
      }
      // A copy with no items puts nothing on screen, so it is not a fallback.
      const shownFallback = digestHasItems(fallback) ? (retained ? 'retained' : 'saved') : 'none';
      this.reportDigestFetchFailure(
        firstFailure ?? failure,
        shownFallback,
        firstFailure ? 'failed' : 'none',
        firstFailure ? failure : undefined,
      );
      if (!fallback && currentKey === requestKey && e instanceof EmptyDigestError && e.partial) {
        // The feed counts still describe this attempt, even with no stories
        // eligible for display. Keep the partial coverage row and boot mark.
        markLcpDebug('wm:data:feed-digest-ready', { categories: 0 });
        this.reportDigestCoverage(e.partial, undefined, 'device', generation);
        return null;
      }
      this.reportDigestCoverage(fallback, fallback ? 'stale' : 'unavailable', 'device', generation);
      return fallback ? { digest: fallback, servedStale: true } : null;
    }
  }

  private sDr(): void {
    clearTimeout(this.drT);
    if (this.drO) window.removeEventListener('online', this.drO);
    this.drO = 0;
    this.drT = 0;
  }

  private aDr(generation: number, cacheKey: string): void {
    if (this.drU || this.drO || this.digestRetryAt - Date.now() >= this.digestBreakerCooldownMs) return;
    const fire = async (): Promise<void> => {
      // The active load may finish clustering after it arms recovery. Wait
      // before spending the probe or changing the breaker for the next load.
      if (this.activeNewsLoad) await this.activeNewsLoad;
      if (this.drO !== fire) return;
      clearTimeout(this.drT);
      if (cacheKey !== this.digestCacheKey() || isPageUnloading() || !this.isCurrentNewsLoad(generation)) {
        this.sDr();
      } else if (navigator.onLine) {
        const wait = this.digestRetryAt - Date.now();
        if (wait > 0) {
          this.drT = setTimeout(fire, wait);
        } else {
          this.sDr();
          this.drU = 1;
          this.digestBreaker.state = 'half-open';
          void this.refreshNews();
        }
      }
    };
    this.drO = fire;
    window.addEventListener('online', fire);
    this.drT = setTimeout(fire, 30_000 * (1 + Math.random()));
  }

  /**
   * The footer tells the user when this browser fell back to an old copy, but
   * nothing told us. One warning per failure kind per page load: enough to
   * measure how often users see stale news and why, without a burst per
   * refresh. Offline browsers and page teardown are not service failures.
   */
  private reportDigestFetchFailure(
    failure: DigestFetchFailure,
    fallback: 'retained' | 'saved' | 'none',
    retry: 'none' | 'recovered' | 'failed',
    retryFailure?: DigestFetchFailure,
  ): void {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
    if (isPageUnloading()) return;
    const { error, deadlineExpired, phase, cfRay } = failure;
    const kind = classifyDigestFetchFailure(error, deadlineExpired);
    // Sentry WORLDMONITOR-1D4: only a failure that left the panels empty is an
    // incident. Every other outcome had news on screen, so it is a rate to
    // watch, not an issue to triage: counted in analytics instead. Hosts the
    // analytics tracker is disabled on (preview and self-hosted origins)
    // keep reporting those outcomes to Sentry, except for recovered empty digests.
    const outcome = digestFailureOutcome(fallback, retry);
    if (outcome !== 'empty' && isAnalyticsHost()) {
      if (this.countedDigestDegradations.has(kind)) return;
      this.countedDigestDegradations.add(kind);
      track('news-digest-degraded', { outcome, failure: kind, variant: SITE_VARIANT });
      return;
    }
    if (kind === 'empty-body' && retry === 'recovered') return;
    if (this.reportedDigestFailures.has(kind)) return;
    this.reportedDigestFailures.add(kind);
    enqueueSentryCall((s) => s.captureMessage('News digest fetch failed', {
      level: 'warning',
      tags: {
        surface: 'news',
        'digest.failure': kind,
        'digest.phase': phase,
        'digest.fallback': fallback,
        'digest.variant': SITE_VARIANT,
        // The error's name only: messages can carry URLs. Without it an
        // "other" failure says nothing about what went wrong.
        'digest.error': digestErrorName(error),
        // Whether the one retry ran: 'recovered' rendered fresh news after a
        // delay, 'failed' left the panels empty, 'none' was not attempted.
        'digest.retry': retry,
        // How the retry itself failed, which can differ from the first failure.
        ...(retryFailure ? {
          'digest.retry.failure': classifyDigestFetchFailure(retryFailure.error, retryFailure.deadlineExpired),
          'digest.retry.phase': retryFailure.phase,
        } : {}),
        // The exact status, and whether Vercel answered at all: a 4xx with no
        // gateway telemetry came from in front of it (Sentry WORLDMONITOR-1DE).
        ...(error instanceof DigestHttpError
          ? { 'digest.status': String(error.status), 'digest.responder': error.responder }
          : {}),
      },
      extra: {
        timeoutMs: this.digestRequestTimeoutMs,
        ...(cfRay ? { cfRay } : {}),
        ...(retryFailure?.cfRay ? { retryCfRay: retryFailure.cfRay } : {}),
      },
      // Tags do not split issues; one group per kind keeps timeouts, 5xx and
      // ad-blocked requests readable as separate rates.
      fingerprint: ['news-digest-fetch', kind],
    }));
  }

  private digestValidity(keys: readonly string[]): () => boolean {
    const revisions = keys.map(key => this.digestRevocations.get(key));
    return () => keys.every((key, i) => this.digestRevocations.get(key) === revisions[i]);
  }

  private trackDigestItems(items: NewsItem[], keys: readonly string[]): NewsItem[] {
    const current = this.digestValidity(keys);
    for (const item of items) this.newsItemValidity.set(item, current);
    return items;
  }

  private async invalidateDigest(key: string): Promise<void> {
    this.digestRevocations.set(key, {});
    if (this.lastGoodDigest?.key === key) this.lastGoodDigest = null;
    this.lastGoodDigestWriteSeq++;
    // Retire already painted rows before another batch can borrow them.
    // Replacing the array also cancels pending fills for that render.
    this.newsLocationsInvalidated = true;
    this.ctx.allNews = this.ctx.allNews.filter(this.isCurrentNewsItem);
    for (const [category, items] of Object.entries(this.ctx.newsByCategory)) {
      const remaining = items.filter(this.isCurrentNewsItem);
      if (remaining.length === items.length) continue;
      try {
        this.renderNewsForCategory(category, remaining);
      } catch (error) {
        // A broken panel must not prevent revocation in other panels or storage.
        console.warn('[News] Could not redraw panel after digest revocation', error);
      }
    }
    await this.digestPersistenceQueue.invalidate(() => deletePersistentCache(key));
  }

  /**
   * Write the fresh digest to `digest:last-good`, unless that would shrink it.
   *
   * A PARTIAL digest is the second degraded shape (#5877): a 200 that covers
   * some categories but fewer than the entry already cached. The response is
   * real data, so the caller uses it for this load — but overwriting a richer
   * `digest:last-good` with it is a strict loss for the NEXT page load, which is
   * the one that falls back to this entry when the digest is unreachable.
   *
   * Deliberately fire-and-forget and off the fetch path: the comparison needs a
   * persistent-cache READ, and `tryFetchDigest` sits on the news first-paint
   * path, so awaiting an IndexedDB round trip there would buy correctness for
   * the fallback at the cost of the load it is protecting. A read failure is
   * treated as "nothing cached" and the write proceeds — the previous behaviour.
   */
  private persistDigest(key: string, data: ListFeedDigestResponse): void {
    // A silently failed delete must neither veto a clean replacement nor
    // become visible if the new write also fails. Keep the revision identity.
    const revision = this.digestRevocations.get(key);
    if (revision) {
      const prior = revision.replacement;
      const now = Date.now();
      if (prior && isDigestAgeLive(now - prior.updatedAt, this.persistedDigestMaxAgeMs)
        && countPopulatedCategories(prior.data) > countPopulatedCategories(data)) return;
      revision.replacement = { data, updatedAt: now };
    }
    this.digestPersistenceQueue.enqueue(key, data);
  }

  /**
   * Cache key for the last-good digest, scoped exactly like the request that
   * produced it.
   *
   * The digest is fetched per `variant` and `lang`, but the entry used to be
   * stored under one global key — so a variant or language switch compared, and
   * fell back to, a digest built for a different category set entirely. That was
   * survivable while every successful fetch overwrote the entry unconditionally;
   * it is not survivable now that coverage decides whether to overwrite, because
   * a wider digest from the OTHER variant would veto persisting the current
   * one's for up to 6 hours (#5877).
   *
   * Scoping also retires every entry written under the old key, which is the
   * migration path for a cache already poisoned by a degraded digest: those
   * entries simply become unreachable rather than needing to be detected.
   */
  private digestCacheKey(language = getCurrentLanguage()): string {
    return digestCacheKey(SITE_VARIANT, language);
  }

  private getRetainedDigest(key = this.digestCacheKey()): ListFeedDigestResponse | null {
    return getScopedDigest(this.lastGoodDigest, key);
  }

  /**
   * #7085: surface the digest's coverage block on the status panel. Runtime
   * guards throughout — persisted last-good digests from before the coverage
   * rollout carry no coverage field at all.
   */
  private publishDigestCoverage(summary: DigestCoverageSummary): void {
    this.ctx.digestCoverage = summary;
    this.ctx.statusPanel?.updateDigestCoverage(summary);
  }

  private reportDigestCoverage(
    digest: ListFeedDigestResponse | null,
    stateOverride?: 'stale' | 'unavailable',
    // Why this browser is showing its own copy: its request failed, or the
    // request answered for a language the user has since left.
    deviceCause: 'device' | 'switching' = 'device',
    generation = this.newsLoadGeneration,
  ): void {
    if (!this.isCurrentNewsLoad(generation)) return;
    const cov = digest?.coverage;
    const generatedMs = digest ? Date.parse(digest.generatedAt) : NaN;
    const contentAgeFromGeneratedAt = Number.isFinite(generatedMs)
      ? Math.max(0, Math.round((Date.now() - generatedMs) / 1000))
      : null;
    // A client override means THIS browser fell back to a retained or saved
    // copy; the server may be perfectly healthy.
    const deviceStale = stateOverride === 'stale'
      ? { staleCause: deviceCause, staleReason: '', contentAgeSeconds: contentAgeFromGeneratedAt }
      : null;
    if (!cov || typeof cov.state !== 'string') {
      const categoryEntries = digest ? Object.entries(digest.categories) : [];
      const items = categoryEntries.flatMap(([, bucket]) => bucket.items);
      this.publishDigestCoverage({
        state: stateOverride ?? 'unknown',
        itemsServed: items.length,
        publisherCount: new Set(items.map(item => item.source).filter(Boolean)).size,
        feedsCompleted: 0,
        feedsTotal: 0,
        categoriesCompleted: categoryEntries.filter(([, bucket]) => bucket.items.length > 0).length,
        categoriesTotal: categoryEntries.length,
        missingCategories: categoryEntries
          .filter(([, bucket]) => bucket.items.length === 0)
          .map(([category]) => category),
        itemsConsidered: 0,
        publishersConsidered: 0,
        staleCause: deviceStale?.staleCause ?? null,
        staleReason: '',
        contentAgeSeconds: deviceStale?.contentAgeSeconds ?? null,
      });
      return;
    }
    const state = stateOverride ?? (cov.state === 'complete' || cov.state === 'partial' || cov.state === 'stale' || cov.state === 'unavailable'
      ? cov.state
      : 'unknown');
    this.publishDigestCoverage({
      state,
      itemsServed: Number(cov.itemsServed) || 0,
      publisherCount: Number(cov.publisherCount) || 0,
      feedsCompleted: Number(cov.feedCompleted) || 0,
      feedsTotal: Number(cov.feedTotal) || 0,
      categoriesCompleted: Number(cov.categoryCompleted) || 0,
      categoriesTotal: Number(cov.categoryTotal) || 0,
      missingCategories: Object.entries(cov.categoryStates ?? {})
        .filter(([, v]) => v === 'missing')
        .map(([k]) => k),
      itemsConsidered: Number(cov.itemsConsidered) || 0,
      publishersConsidered: Number(cov.publishersConsidered) || 0,
      ...(deviceStale ?? (state === 'stale'
        ? {
          staleCause: 'server' as const,
          staleReason: typeof cov.staleReason === 'string' ? cov.staleReason : '',
          contentAgeSeconds: Number(cov.staleAgeSeconds) || contentAgeFromGeneratedAt,
        }
        : { staleCause: null, staleReason: '', contentAgeSeconds: null })),
    });
  }

  private async readDigestEnvelope(key: string): Promise<DigestPersistenceEnvelope<ListFeedDigestResponse> | null> {
    const revision = this.digestRevocations.get(key);
    if (revision) return revision.replacement ?? null;
    return getPersistentCache<ListFeedDigestResponse>(key);
  }

  private async readSavedDigest(key: string): Promise<ListFeedDigestResponse | null> {
    const revision = this.digestRevocations.get(key);
    try {
      const envelope = await this.readDigestEnvelope(key);
      if (revision !== this.digestRevocations.get(key) || !envelope
        || !isDigestAgeLive(Date.now() - envelope.updatedAt, this.persistedDigestMaxAgeMs)) return null;
      return digestHasItems(envelope.data) ? envelope.data : null;
    } catch { return null; }
  }

  private async loadPersistedDigest(key = this.digestCacheKey()): Promise<ListFeedDigestResponse | null> {
    const revision = this.digestRevocations.get(key);
    const writeSeqAtStart = this.lastGoodDigestWriteSeq;
    const data = await this.readSavedDigest(key);
    // Do not let an IndexedDB read started for a previous language complete
    // into the new language's in-memory fallback, or overwrite a fresher digest
    // that landed while the persisted read was in flight.
    if (!data || this.digestRevocations.get(key) !== revision || key !== this.digestCacheKey()) return null;
    if (this.lastGoodDigestWriteSeq === writeSeqAtStart) {
      this.lastGoodDigest = retainRicherScopedDigest(this.lastGoodDigest, key, data);
    }
    return data;
  }

  /**
   * The outage fallback (KTD9): when no digest carries a category and the panel
   * has no items, fetch a few catalog feeds directly. Desktop only, where the
   * sidecar fetches publishers itself; `newsOutageFallback` turns it off. Web
   * never fetches feeds directly: every browser on one digest outage would land
   * on the shared proxy at once.
   */
  private isNewsOutageFallbackEnabled(): boolean {
    return isDesktopRuntime() && isFeatureEnabled('newsOutageFallback');
  }

  private getStaleNewsItems(category: string): NewsItem[] {
    const staleItems = this.ctx.newsByCategory[category];
    if (!Array.isArray(staleItems) || staleItems.length === 0) return [];
    return [...staleItems].sort((a, b) => effectivePubDateMs(b) - effectivePubDateMs(a));
  }

  private selectLimitedFeeds<T>(feeds: T[], maxFeeds: number): T[] {
    if (feeds.length <= maxFeeds) return feeds;
    return feeds.slice(0, maxFeeds);
  }

  private shouldShowIntelligenceNotifications(): boolean {
    return !this.ctx.isMobile && !!this.ctx.findingsBadge?.isPopupEnabled();
  }

  private showSignalNotification(signals: CorrelationSignal[], context: string): void {
    void this.ctx.ensureSignalModal()
      .then((signalModal) => {
        if (!this.ctx.isDestroyed) signalModal.show(signals);
      })
      .catch((err) => {
        console.warn(`[SignalModal] ${context} notification skipped:`, err);
      });
  }

  private isPanelNearViewport(panelId: string, marginPx = 400): boolean {
    const panel = this.ctx.panels[panelId] as { isNearViewport?: (marginPx?: number) => boolean } | undefined;
    return panel?.isNearViewport?.(marginPx) ?? false;
  }

  private hydratesPanel(panelId: string, owningVariants: readonly string[]): boolean {
    return variantShipsOrUserEnabled({
      variant: SITE_VARIANT,
      owningVariants,
      panelEnabled: this.ctx.panelSettings?.[panelId]?.enabled === true,
    });
  }

  async loadAllData(forceAll = false, trigger: LoadAllDataTrigger = 'full'): Promise<void> {
    if (this.loadAllDataPromise) {
      this.loadAllDataRerunRequested = true;
      this.loadAllDataQueuedForceAll = this.loadAllDataQueuedForceAll || forceAll;
      this.loadAllDataQueuedFullPass = this.loadAllDataQueuedFullPass || trigger === 'full';
      return this.loadAllDataPromise;
    }

    this.loadAllDataRerunRequested = true;
    this.loadAllDataQueuedForceAll = forceAll;
    this.loadAllDataQueuedFullPass = trigger === 'full';
    this.loadAllDataPromise = this.drainLoadAllDataQueue();
    return this.loadAllDataPromise;
  }

  private async drainLoadAllDataQueue(): Promise<void> {
    try {
      while (this.loadAllDataRerunRequested && !this.ctx.isDestroyed) {
        const forceAll = this.loadAllDataQueuedForceAll;
        const trigger: LoadAllDataTrigger = this.loadAllDataQueuedFullPass ? 'full' : 'viewport';
        this.loadAllDataRerunRequested = false;
        this.loadAllDataQueuedForceAll = false;
        this.loadAllDataQueuedFullPass = false;
        // Opt-in only (no-op unless __wmLcpDebug is installed), so this costs
        // one property read on the ordinary path. The start/end pair is the
        // only direct witness that a fan-out actually ran and drained: request
        // counters cannot distinguish a repeat pass from a service retry
        // (#7045 U5 review, #7212).
        markLcpDebug('wm:data:load-all-start', { forceAll, trigger });
        try {
          await this.runLoadAllData(forceAll, trigger);
        } finally {
          markLcpDebug('wm:data:load-all-end', { forceAll, trigger });
        }
      }
    } finally {
      this.loadAllDataPromise = null;
      this.loadAllDataRerunRequested = false;
      this.loadAllDataQueuedForceAll = false;
      this.loadAllDataQueuedFullPass = false;
    }
  }

  private async runLoadAllData(forceAll: boolean, trigger: LoadAllDataTrigger = 'full'): Promise<void> {
    const runGuarded = async (name: string, fn: () => Promise<void>): Promise<void> => {
      if (this.ctx.isDestroyed || this.ctx.inFlight.has(name)) return;
      this.ctx.inFlight.add(name);
      try {
        await fn();
      } catch (e) {
        if (!this.ctx.isDestroyed) console.error(`[App] ${name} failed:`, e);
      } finally {
        this.ctx.inFlight.delete(name);
      }
    };

    // A viewport pass (scroll, panel mount) loads only panels no earlier pass
    // has loaded; refreshing loaded panels is the refresh scheduler's job.
    // Every layout read happens here, before any loader writes DOM (#4487).
    const viewportOnly = trigger === 'viewport' && !forceAll;
    this.viewportHydration.beginPass(hasPremiumAccess());
    const panelIds = Object.keys(this.ctx.panels);
    let unserved: Set<string> | null = null;
    if (viewportOnly) {
      unserved = this.viewportHydration.collectUnserved(this.ctx.panels, (id) => this.isPanelNearViewport(id));
      if (unserved.size === 0) return;
      this.viewportHydration.markServed(this.ctx.panels, unserved);
    } else {
      this.viewportHydration.markServed(this.ctx.panels, forceAll ? panelIds : panelIds.filter((id) => this.isPanelNearViewport(id)));
    }
    const shouldLoad = (id: string): boolean => forceAll || (unserved ? unserved.has(id) : this.isPanelNearViewport(id));
    const shouldLoadAny = (ids: string[]): boolean => ids.some(shouldLoad);
    // Work tied to no single panel runs on full passes, on the first viewport
    // pass, and when one of its panels first enters range.
    const runOncePerViewport = (key: string, ids: readonly string[] = []): boolean => {
      const first = this.viewportHydration.claim(key);
      return !viewportOnly || first || ids.some((id) => unserved!.has(id));
    };

    const tasks: HydrationTask[] = [];
    if (this.wantsNewsHydration(forceAll)) {
      tasks.push({ name: 'news', task: () => this.newsHydrationTask(forceAll) });
    }

    // Happy variant only loads news data -- skip all geopolitical/financial/military data
    if (SITE_VARIANT !== 'happy') {
      if (shouldLoadAny(['markets', 'heatmap', 'commodities', 'crypto', 'energy-complex', 'crypto-heatmap', 'defi-tokens', 'ai-tokens', 'other-tokens', 'economic-correlation'])) {
        tasks.push({ name: 'markets', task: () => runGuarded('markets', () => this.loadMarkets()) });
      }
      if (hasPremiumAccess() && shouldLoad('stock-analysis')) {
        tasks.push({ name: 'stockAnalysis', task: () => runGuarded('stockAnalysis', () => this.loadStockAnalysis()) });
      }
      if (hasPremiumAccess() && shouldLoad('stock-backtest')) {
        tasks.push({ name: 'stockBacktest', task: () => runGuarded('stockBacktest', () => this.loadStockBacktest()) });
      }
      // The daily market brief is loaded by the post-hydration pass below
      // (search for `loadDailyMarketBrief()`), which calls it directly.
      // loadDailyMarketBrief already self-guards on the shared inFlight set, so
      // an earlier hydration task that re-locked the same key here always
      // returned immediately — a guaranteed no-op. Removed (#6770); the direct
      // post-pass call is the single source of truth.
      if (shouldLoad('polymarket')) {
        tasks.push({ name: 'predictions', task: () => runGuarded('predictions', () => this.loadPredictions()) });
      }
      if (shouldLoad('forecast')) {
        tasks.push({ name: 'forecasts', task: () => runGuarded('forecasts', () => this.loadForecasts()) });
        tasks.push({ name: 'simulation-outcome', task: () => runGuarded('simulation-outcome', () => this.loadSimulationOutcome()) });
      }
      // The PizzINT header indicator belongs to no panel; its refresh is scheduled.
      if (SITE_VARIANT === 'full' && (this.viewportHydration.claim('pizzint') || !viewportOnly)) tasks.push({ name: 'pizzint', task: () => runGuarded('pizzint', () => this.loadPizzInt()) });
      if (shouldLoad('economic')) {
        tasks.push({ name: 'fred', task: () => runGuarded('fred', () => this.loadFredData()) });
        tasks.push({ name: 'spending', task: () => runGuarded('spending', () => this.loadGovernmentSpending()) });
        tasks.push({ name: 'bis', task: () => runGuarded('bis', () => this.loadBisData()) });
        tasks.push({ name: 'bls', task: () => runGuarded('bls', () => this.loadBlsData()) });
      }
      if (hasPremiumAccess() && shouldLoad('global-procurement')) {
        tasks.push({ name: 'global-tenders', task: () => runGuarded('global-tenders', () => this.loadGlobalTenders()) });
      }
      if (shouldLoad('energy-complex')) {
        tasks.push({ name: 'oil', task: () => runGuarded('oil', () => this.loadOilAnalytics()) });
      }

      // Trade policy + supply-chain data (FULL, FINANCE, COMMODITY, ENERGY variants use supply-chain surface)
      const loadTradePanel = (id: string): boolean => this.hydratesPanel(id, TRADE_SURFACE_VARIANTS) && shouldLoad(id);
      if (loadTradePanel('trade-policy')) {
        tasks.push({ name: 'tradePolicy', task: () => runGuarded('tradePolicy', () => this.loadTradePolicy()) });
      }
      if (loadTradePanel('supply-chain')) {
        tasks.push({ name: 'supplyChain', task: () => runGuarded('supplyChain', () => this.loadSupplyChain()) });
      }
      if (loadTradePanel('china-corridors')) {
        tasks.push({ name: 'chinaCorridors', task: () => runGuarded('chinaCorridors', () => this.loadChinaCorridors({ skipIfPopulated: true })) });
      }
      if (loadTradePanel('china-activity-nowcast')) {
        tasks.push({ name: 'chinaActivityNowcast', task: () => runGuarded('chinaActivityNowcast', () => this.loadChinaActivityNowcast({ skipIfPopulated: true })) });
      }
    }

    // Progress charts data (happy variant only)
    if (SITE_VARIANT === 'happy') {
      if (shouldLoad('progress')) {
        tasks.push({
          name: 'progress',
          task: () => runGuarded('progress', () => this.loadProgressData()),
        });
      }
      if (shouldLoad('species')) {
        tasks.push({
          name: 'species',
          task: () => runGuarded('species', () => this.loadSpeciesData()),
        });
      }
      tasks.push({
        name: 'happinessMap',
        task: () => runGuarded('happinessMap', async () => {
          const { fetchHappinessScores } = await import('@/services/happiness-data');
          const data = await fetchHappinessScores();
          this.ctx.map?.setHappinessScores(data);
        }),
      });
      tasks.push({
        name: 'renewableMap',
        task: () => runGuarded('renewableMap', async () => {
          const { fetchRenewableInstallations } = await import('@/services/renewable-installations');
          const installations = await fetchRenewableInstallations();
          this.ctx.map?.setRenewableInstallations(installations);
        }),
      });
    }

    // Renewable panel is shared by happy and energy variants.
    if (shouldLoad('renewable')) {
      tasks.push({
        name: 'renewable',
        task: () => runGuarded('renewable', () => this.loadRenewableData()),
      });
    }

    if (shouldLoad('giving')) {
      tasks.push({
        name: 'giving',
        task: () => runGuarded('giving', async () => {
          const { fetchGivingSummary } = await import('@/services/giving');
          const givingResult = await fetchGivingSummary();
          if (!givingResult.ok) {
            dataFreshness.recordError('giving', 'Giving data unavailable (retaining prior state)');
            this.showColdLoadError('giving');
            return;
          }
          const data = givingResult.data;
          this.callPanel('giving', 'setData', data);
          if (givingResult.state === 'cached-refresh-unavailable') {
            dataFreshness.recordError('giving', `Giving refresh unavailable (${givingResult.refreshFailure ?? 'unknown'})`);
          } else if (data.platforms.length > 0) {
            dataFreshness.recordUpdate('giving', data.platforms.length);
          }
        }),
      });
    }

    if (SITE_VARIANT === 'full' && runOncePerViewport('cii-refresh', ['cii', 'strategic-risk'])) {
      try {
        const mod = await this.ensureCachedRiskScoresMod();
        const cached = mod ? await mod.fetchCachedRiskScores().catch(() => null) : null;
        if (cached && cached.cii.length > 0) {
          this.refreshCiiAndBrief();
        }
      } catch { /* non-fatal */ }
    }
    // Shared displacement links must hydrate the map even with the panel offscreen.
    if ((this.ctx.mapLayers.displacement && runOncePerViewport('displacement-layer'))
      || shouldLoadAny(['cii', 'strategic-risk', 'strategic-posture', 'climate', 'population-exposure', 'security-advisories', 'radiation-watch', 'displacement', 'ucdp-events', 'satellite-fires', 'oref-sirens', 'ukraine-sirens'])) {
      tasks.push({ name: 'intelligence', task: () => runGuarded('intelligence', () => this.loadIntelligenceSignals()) });
    }
    // Internet Disruptions has no other gate: the intelligence pass above keys on
    // panels the tech variant lacks, and loadDataForLayer only runs for the map
    // layer. Mounting the panel re-runs this pass, so this task delivers to it.
    if (shouldLoad('internet-disruptions')) {
      tasks.push({ name: 'outages', task: () => runGuarded('outages', () => this.loadOutages()) });
    }

    if (this.hydratesPanel('satellite-fires', ['full']) && (shouldLoad('satellite-fires') || this.ctx.mapLayers.natural)) {
      // Lock under the map-layer key ('fires') so a hydration load and a
      // loadDataForLayer('fires') toggle one-flight each other instead of
      // double-fetching (loadFirmsData has no internal guard). `name` stays
      // 'firms' for hydration tiering (#6770).
      tasks.push({ name: 'firms', task: () => runGuarded('fires', () => this.loadFirmsData()) });
    }
    if (this.ctx.mapLayers.natural) tasks.push({ name: 'natural', task: () => runGuarded('natural', () => this.loadNatural()) });
    if (this.ctx.mapLayers.diseaseOutbreaks || shouldLoad('disease-outbreaks')) tasks.push({ name: 'diseaseOutbreaks', task: () => runGuarded('diseaseOutbreaks', () => this.loadDiseaseOutbreaks()) });
    if (shouldLoad('social-velocity')) tasks.push({ name: 'socialVelocity', task: () => runGuarded('socialVelocity', () => this.loadSocialVelocity()) });
    if (hasPremiumAccess() && shouldLoad('wsb-ticker-scanner')) tasks.push({ name: 'wsbTickers', task: () => runGuarded('wsbTickers', () => this.loadWsbTickers()) });
    if (shouldLoad('economic')) tasks.push({ name: 'economicStress', task: () => runGuarded('economicStress', () => this.loadEconomicStress()) });
    if (SITE_VARIANT !== 'happy' && this.ctx.mapLayers.weather) tasks.push({ name: 'weather', task: () => runGuarded('weather', () => this.loadWeatherAlerts()) });
    if (SITE_VARIANT !== 'happy' && this.ctx.mapLayers.canadaRoads) tasks.push({ name: 'canadaRoads', task: () => runGuarded('canadaRoads', () => this.loadCanadaRoads()) });
    if (SITE_VARIANT !== 'happy' && this.ctx.mapLayers.pipelines) tasks.push({ name: 'pipelineRegistries', task: () => runGuarded('pipelineRegistries', () => this.loadPipelineRegistries()) });
    if (SITE_VARIANT !== 'happy' && this.ctx.mapLayers.storageFacilities) tasks.push({ name: 'storageFacilities', task: () => runGuarded('storageFacilities', () => this.loadStorageFacilities()) });
    if (SITE_VARIANT !== 'happy' && this.ctx.mapLayers.canadaAlerts) tasks.push({ name: 'canadaAlerts', task: () => runGuarded('canadaAlerts', () => this.loadCanadaAlerts()) });
    if (SITE_VARIANT !== 'happy' && !isDesktopRuntime() && this.ctx.mapLayers.ais) tasks.push({ name: 'ais', task: () => runGuarded('ais', () => this.loadAisSignals()) });
    if ((SITE_VARIANT === 'full' && this.ctx.mapLayers.ais) || (this.ctx.panelSettings['ukmto-incidents']?.enabled && shouldLoad('ukmto-incidents'))) {
      tasks.push({ name: 'ukmtoIncidents', task: () => runGuarded('ukmtoIncidents', () => this.loadUkmtoIncidents()) });
    }
    if (SITE_VARIANT !== 'happy' && this.ctx.mapLayers.cables) tasks.push({ name: 'cables', task: () => runGuarded('cables', () => this.loadCableActivity()) });
    if (SITE_VARIANT !== 'happy' && this.ctx.mapLayers.cables) tasks.push({ name: 'cableHealth', task: () => runGuarded('cableHealth', () => this.loadCableHealth()) });
    if (SITE_VARIANT !== 'happy' && this.ctx.mapLayers.flights) tasks.push({ name: 'flights', task: () => runGuarded('flights', () => this.loadFlightDelays()) });
    if (SITE_VARIANT !== 'happy' && CYBER_LAYER_ENABLED && this.ctx.mapLayers.cyberThreats) tasks.push({ name: 'cyberThreats', task: () => runGuarded('cyberThreats', () => this.loadCyberThreats()) });
    if (IRAN_ATTACKS_ENABLED && SITE_VARIANT !== 'happy' && !isDesktopRuntime() && (this.ctx.mapLayers.iranAttacks || shouldLoadAny(['cii', 'strategic-risk', 'strategic-posture']))) tasks.push({ name: 'iranAttacks', task: () => runGuarded('iranAttacks', () => this.loadIranEvents()) });
    if (SITE_VARIANT !== 'happy' && (this.ctx.mapLayers.techEvents || SITE_VARIANT === 'tech')) tasks.push({ name: 'techEvents', task: () => runGuarded('techEvents', () => this.loadTechEvents()) });
    if (SITE_VARIANT !== 'happy' && this.ctx.mapLayers.satellites && this.ctx.map?.isGlobeMode?.()) {
      tasks.push({
        name: 'satellites',
        task: async () => {
          await runGuarded('satellites', () => this.loadSatellites());
          await this.drainPendingSatelliteReload();
        },
      });
    }
    if (SITE_VARIANT !== 'happy' && this.ctx.mapLayers.webcams) tasks.push({ name: 'webcams', task: () => runGuarded('webcams', () => this.loadWebcams()) });
    if (SITE_VARIANT !== 'happy' && (shouldLoad('sanctions-pressure') || this.ctx.mapLayers.sanctions)) {
      tasks.push({ name: 'sanctions', task: () => runGuarded('sanctions', () => this.loadSanctionsPressure()) });
    }
    if (this.ctx.mapLayers.cyberIncidents) tasks.push({ name: 'cyberIncidents', task: () => runGuarded('cyberIncidents', () => this.loadCyberIncidents()) });
    if (this.ctx.mapLayers.no2Activity) tasks.push({ name: 'no2Activity', task: () => runGuarded('no2Activity', () => this.loadNo2Activity()) });
    if (this.ctx.mapLayers.reservoirLevels || (this.ctx.panelSettings['reservoir-levels']?.enabled && shouldLoad('reservoir-levels'))) {
      tasks.push({ name: 'reservoirLevels', task: () => runGuarded('reservoirLevels', () => this.loadReservoirLevels()) });
    }
    if (this.ctx.mapLayers.resilienceScore) {
      if (hasPremiumAccess()) {
        tasks.push({ name: 'resilienceRanking', task: () => runGuarded('resilienceRanking', () => this.loadResilienceRanking()) });
      } else {
        this.ctx.map?.setResilienceRanking([]);
        this.ctx.map?.setLayerReady('resilienceScore', false);
      }
    }
    if (SITE_VARIANT !== 'happy' && (shouldLoad('radiation-watch') || this.ctx.mapLayers.radiationWatch)) {
      // Lock under the map-layer key ('radiationWatch') so a hydration load and
      // a loadDataForLayer('radiationWatch') toggle one-flight each other
      // (loadRadiationWatch has no internal guard). `name` stays 'radiation' for
      // hydration tiering (#6770).
      tasks.push({ name: 'radiation', task: () => runGuarded('radiationWatch', () => this.loadRadiationWatch()) });
    }

    // tech-readiness ships in the full and tech defaults. shouldLoad() alone is
    // not enough — loadAllData(true) on boot (App.ts:1226) bypasses the viewport
    // check via forceAll — so gate on the variant defaults, and also load a
    // panel the user added on another edition: the seed is global.
    if ((isPanelInVariantDefaults('tech-readiness') || this.ctx.panelSettings?.['tech-readiness']?.enabled === true) && shouldLoad('tech-readiness')) {
      tasks.push({ name: 'techReadiness', task: () => runGuarded('techReadiness', () => (this.ctx.panels['tech-readiness'] as TechReadinessPanel)?.refresh()) });
    }
    if (SITE_VARIANT !== 'happy' && shouldLoad('thermal-escalation')) {
      tasks.push({ name: 'thermalEscalation', task: () => runGuarded('thermalEscalation', () => this.loadThermalEscalations()) });
    }
    if (SITE_VARIANT !== 'happy' && shouldLoad('cross-source-signals')) {
      tasks.push({ name: 'crossSourceSignals', task: () => runGuarded('crossSourceSignals', () => this.loadCrossSourceSignals()) });
    }

    await this.runHydrationTasks(tasks, forceAll);

    this.updateSearchIndex();

    if (hasPremiumAccess() && runOncePerViewport('premium-briefs', ['daily-market-brief', 'market-implications'])) {
      // The news task may have released the tiers at first paint. The brief is
      // built from the headlines and cached for the day, so wait for the late
      // digest instead of building it from the fallback.
      await this.waitForNewsLoad();
      await Promise.allSettled([
        this.loadDailyMarketBrief(),
        this.loadMarketImplications(),
      ]);
    }

    if (!runOncePerViewport('temporal-baseline', ['cii', 'strategic-risk', 'strategic-posture'])) return;
    const bootstrapTemporal = await import('@/services/temporal-baseline')
      .then(({ consumeServerAnomalies }) => consumeServerAnomalies())
      .catch(() => null);
    if (bootstrapTemporal && (bootstrapTemporal.anomalies.length > 0 || bootstrapTemporal.trackedTypes.length > 0)) {
      await runSignalAggregator(this.ctx.statusPanel, 'bootstrap temporal anomalies', (aggregator) => aggregator.ingestTemporalAnomalies(bootstrapTemporal.anomalies, bootstrapTemporal.trackedTypes));
      this.callbacks.refreshOpenCountryBrief();
    } else {
      this.refreshTemporalBaseline().catch(() => {});
    }
  }

  async refreshTemporalBaseline(): Promise<void> {
    const { fetchLiveAnomalies } = await import('@/services/temporal-baseline');
    const { anomalies, trackedTypes } = await fetchLiveAnomalies();
    await runSignalAggregator(this.ctx.statusPanel, 'temporal baseline anomalies', (aggregator) => aggregator.ingestTemporalAnomalies(anomalies, trackedTypes));
    this.callbacks.refreshOpenCountryBrief();
  }

  async loadDataForLayer(layer: keyof MapLayers): Promise<void> {
    if (this.ctx.isDestroyed) return;
    if (this.ctx.inFlight.has(layer)) {
      // If satellites or ucdpEvents was superseded or disabled mid-load and
      // re-enabled before its in-flight lock cleared, queue a replacement load
      // instead of silently dropping the re-enable.
      if (
        layer === 'satellites'
        && this.activeSatelliteLoadGeneration !== null
        && this.activeSatelliteLoadGeneration !== this.satelliteLoadGeneration
      ) {
        this.satelliteReloadPending = true;
      }
      if (
        layer === 'ucdpEvents'
        && this.activeUcdpLayerGeneration !== this.ucdpLoadGeneration
      ) {
        this.ucdpReloadPending = true;
      }
      return;
    }
    if (layer === 'satellites') this.satelliteReloadPending = false;
    if (layer === 'ucdpEvents') this.ucdpReloadPending = false;
    this.ctx.inFlight.add(layer);
    this.ctx.map?.setLayerLoading(layer, true);
    try {
      switch (layer) {
        case 'natural':
          await this.loadNatural();
          break;
        case 'fires':
          await this.loadFirmsData();
          break;
        case 'weather':
          await this.loadWeatherAlerts();
          break;
        case 'canadaRoads':
          await this.loadCanadaRoads();
          break;
        case 'pipelines':
          await this.loadPipelineRegistries();
          break;
        case 'storageFacilities':
          await this.loadStorageFacilities();
          break;
        case 'canadaAlerts':
          await this.loadCanadaAlerts();
          break;
        case 'outages':
          await this.loadOutages();
          break;
        case 'cyberThreats':
          await this.loadCyberThreats();
          break;
        case 'cyberIncidents':
          await this.loadCyberIncidents();
          break;
        case 'ais':
          await Promise.allSettled([this.loadAisSignals(), this.loadUkmtoIncidents()]);
          break;
        case 'cables':
          // Guard cable health under the shared 'cableHealth' inFlight key so
          // the layer toggle one-flights with the refresh lane, loadAllData
          // task, and expiry reload (#12678).
          await Promise.all([this.loadCableActivity(), this.loadCableHealthGuarded()]);
          break;
        case 'protests':
          await this.loadProtests();
          break;
        case 'flights':
          await this.loadFlightDelays();
          break;
        case 'military':
          await this.loadMilitary();
          break;
        case 'techEvents':
          console.log('[loadDataForLayer] Loading techEvents...');
          await this.loadTechEvents();
          console.log('[loadDataForLayer] techEvents loaded');
          break;
        case 'positiveEvents':
          await this.loadPositiveEvents();
          break;
        case 'kindness':
          await this.loadKindnessData();
          break;
        case 'iranAttacks':
          await this.loadIranEvents();
          break;
        case 'satellites': {
          await this.loadSatellites();
          if (!this.ctx.isDestroyed && this.ctx.mapLayers?.satellites !== false && !this.satelliteReloadPending) {
            this.loadImageryFootprints();
          }
          break;
        }
        case 'webcams':
          await this.loadWebcams();
          break;
        case 'sanctions':
          await this.loadSanctionsPressure();
          break;
        case 'radiationWatch':
          await this.loadRadiationWatch();
          break;
        case 'ucdpEvents': {
          const generation = this.ucdpLoadGeneration + 1;
          this.activeUcdpLayerGeneration = generation;
          try {
            await this.loadIntelligenceSignals();
          } finally {
            if (this.activeUcdpLayerGeneration === generation) {
              this.activeUcdpLayerGeneration = null;
            }
          }
          break;
        }
        case 'displacement':
        case 'climate':
        case 'gpsJamming':
          await this.loadIntelligenceSignals();
          break;
        case 'diseaseOutbreaks':
          await this.loadDiseaseOutbreaks();
          break;
        case 'resilienceScore':
          await this.loadResilienceRanking();
          break;
        case 'no2Activity':
          await this.loadNo2Activity();
          break;
        case 'reservoirLevels':
          await this.loadReservoirLevels();
          break;
      }
    } catch (error) {
      console.error(`[App] Failed to load layer "${layer}":`, error);
    } finally {
      this.ctx.inFlight.delete(layer);
      this.ctx.map?.setLayerLoading(layer, false);
    }
    if (layer === 'satellites') {
      await this.drainPendingSatelliteReload();
    } else if (layer === 'ucdpEvents') {
      await this.drainPendingUcdpReload();
    }
  }

  private async drainPendingSatelliteReload(): Promise<void> {
    if (!this.satelliteReloadPending) return;
    this.satelliteReloadPending = false;
    if (this.ctx.isDestroyed || this.ctx.mapLayers?.satellites === false) return;
    await this.loadDataForLayer('satellites');
  }

  private async drainPendingUcdpReload(): Promise<void> {
    if (!this.ucdpReloadPending) return;
    this.ucdpReloadPending = false;
    if (this.ctx.isDestroyed || !this.ctx.mapLayers.ucdpEvents) return;
    await this.loadDataForLayer('ucdpEvents');
  }

  async loadSatellites(): Promise<void> {
    this.stopSatellitePropagation();
    const generation = this.satelliteLoadGeneration;
    this.activeSatelliteLoadGeneration = generation;
    try {
      let mod: typeof import('@/services/satellites');
      try {
        mod = await import('@/services/satellites');
      } catch (err) {
        console.error('[satellites] failed to load satellites module', err);
        return;
      }
      const isSatelliteLoadStale = (): boolean => (
        this.ctx.isDestroyed
        || this.ctx.mapLayers?.satellites === false
        || generation !== this.satelliteLoadGeneration
      );
      if (isSatelliteLoadStale()) return;
      const {
        fetchSatelliteTLEs,
        initSatRecs,
        propagatePositions,
        setTrackedSatelliteTles,
        startPropagationLoop,
      } = mod;
      const data = await fetchSatelliteTLEs();
      if (isSatelliteLoadStale()) return;
      if (!data || data.length === 0) {
        // Confirmed empty, expired, or unavailable without last-good data:
        // clear the layer instead of leaving the previous orbits on the map.
        this.cachedSatRecs = [];
        setTrackedSatelliteTles([]);
        this.ctx.map?.setSatellites([]);
        return;
      }
      try {
        this.cachedSatRecs = await initSatRecs(data);
        if (isSatelliteLoadStale()) {
          this.cachedSatRecs = [];
          return;
        }
        // The card's element-set lookup follows the records the layer draws, not the last fetch.
        setTrackedSatelliteTles(data, this.cachedSatRecs);
      } catch (err) {
        console.error('[satellites] failed to initialize satellite propagation', err);
        if (isSatelliteLoadStale()) return;
        this.cachedSatRecs = [];
        setTrackedSatelliteTles([]);
        this.ctx.map?.setSatellites([]);
        return;
      }
      const positions = propagatePositions(this.cachedSatRecs);
      this.ctx.map?.setSatellites(positions);
      this.satellitePropagationCleanup = startPropagationLoop(this.cachedSatRecs, (pos) => {
        if (this.ctx.isDestroyed || this.ctx.mapLayers?.satellites === false) {
          this.stopSatellitePropagation();
          return;
        }
        this.ctx.map?.setSatellites(pos);
      }, 3000);
    } finally {
      if (this.activeSatelliteLoadGeneration === generation) {
        this.activeSatelliteLoadGeneration = null;
      }
    }
  }

  private stopSatellitePropagation(): void {
    this.satelliteLoadGeneration += 1;
    this.satelliteReloadPending = false;
    this.satellitePropagationCleanup?.();
    this.satellitePropagationCleanup = null;
  }

  private imageryRetryTimer: ReturnType<typeof setTimeout> | null = null;

  private loadImageryFootprints(retries = 2): void {
    if (!this.ctx.mapLayers.satellites) return;
    // The satellite pass lookup has the map on its point; the map refetches once it closes.
    if (holdsViewportRequests()) return;
    if (this.ctx.map?.isGlobeMode()) return;
    const bbox = this.ctx.map?.getBbox();
    if (!bbox) {
      if (retries > 0) {
        this.imageryRetryTimer = setTimeout(() => this.loadImageryFootprints(retries - 1), 1500);
      }
      return;
    }
    void import('@/services/imagery')
      .then(async ({ fetchImageryScenes }) => {
        if (this.ctx.isDestroyed) return;
        const scenes = await fetchImageryScenes({ bbox, limit: 20 });
        if (this.ctx.isDestroyed || !this.ctx.mapLayers.satellites) return;
        if (this.ctx.map?.isGlobeMode()) return;
        this.ctx.map?.setImageryScenes(scenes);
      })
      .catch(() => { /* imagery is best-effort */ });
  }

  stopLayerActivity(layer: keyof MapLayers): void {
    if (layer === 'satellites') {
      this.stopSatellitePropagation();
      if (this.imageryRetryTimer) { clearTimeout(this.imageryRetryTimer); this.imageryRetryTimer = null; }
    }
  }

  private flashTargetsPromise: Promise<FlashTarget[]> | null = null;

  private getFlashTargets(): Promise<FlashTarget[]> {
    if (!this.flashTargetsPromise) {
      this.flashTargetsPromise = import('@/config/geo').then(({ INTEL_HOTSPOTS, CONFLICT_ZONES }) => {
        // Prefer the hotspot pin when a zone lists the very same place.
        return [...INTEL_HOTSPOTS, ...CONFLICT_ZONES].map(target => ({
          lat: 'center' in target ? target.center[1] : target.lat,
          lon: 'center' in target ? target.center[0] : target.lon,
          places: target.flashKeywords?.places.map(flashText) ?? [],
          fallback: target.flashKeywords?.fallback.map(flashText) ?? [],
        }));
      }).catch((err) => {
        this.flashTargetsPromise = null;
        throw err;
      });
    }
    return this.flashTargetsPromise;
  }

  private findFlashLocation(title: string, targets: FlashTarget[]): { lat: number; lon: number } | null {
    const headline = flashText(title);
    for (const tier of ['places', 'fallback'] as const) {
      const matches = new Set<string>();
      for (const target of targets) {
        for (const place of target[tier]) {
          if (headline.includes(place)) matches.add(place);
        }
      }
      if (!matches.size) continue;
      // A shared zone can cover multiple names. If no target covers them all,
      // skip the flash instead of choosing between unrelated places by order.
      const names = [...matches];
      return targets.find(target => names.every(name => target[tier].includes(name))) ?? null;
    }
    return null;
  }

  private flashMapForNews(items: NewsItem[]): void {
    if (!this.ctx.map || !this.ctx.initialLoadComplete) return;
    if (!getAiFlowSettings().mapNewsFlash) return;
    const now = Date.now();

    for (const [key, timestamp] of this.mapFlashCache.entries()) {
      if (now - timestamp > this.MAP_FLASH_COOLDOWN_MS) {
        this.mapFlashCache.delete(key);
      }
    }

    const candidates: Array<{ item: NewsItem; cacheKey: string }> = [];
    for (const item of items) {
      const cacheKey = `${item.source}|${item.link || item.title}`;
      const lastSeen = this.mapFlashCache.get(cacheKey);
      if (lastSeen && now - lastSeen < this.MAP_FLASH_COOLDOWN_MS) {
        continue;
      }
      candidates.push({ item, cacheKey });
    }
    if (candidates.length === 0) return;

    void this.getFlashTargets()
      .then((targets) => {
        if (this.ctx.isDestroyed || !this.ctx.map || !getAiFlowSettings().mapNewsFlash) return;
        const flashNow = Date.now();
        for (const { item, cacheKey } of candidates) {
          const lastSeen = this.mapFlashCache.get(cacheKey);
          if (lastSeen && flashNow - lastSeen < this.MAP_FLASH_COOLDOWN_MS) continue;
          const location = this.findFlashLocation(flashHeadline(item), targets);
          if (!location) continue;
          this.ctx.map.flashLocation(location.lat, location.lon);
          this.mapFlashCache.set(cacheKey, flashNow);
        }
      })
      .catch(() => {});
  }

  getTimeRangeWindowMs(range: TimeRange): number {
    return TIME_RANGE_MS[range];
  }

  filterItemsByTimeRange(items: NewsItem[], range: TimeRange = this.ctx.currentTimeRange): NewsItem[] {
    if (range === 'all') return items;
    const cutoff = Date.now() - this.getTimeRangeWindowMs(range);
    return items.filter((item) => {
      // effectivePubDateMs returns 0 for items that cannot claim a real
      // freshness rank: pubDateMissing items (the U3 contract) AND items
      // whose pubDate is NaN/Infinity/Invalid Date (the helper's value-
      // sanitization branch). All such items are EXCLUDED from positive-
      // window ranges. Previous behavior wrapped raw pubDate.getTime() in
      // Number.isFinite() and fell through to `true` on non-finite — that
      // included corrupt-stamp items in time-range views, arguably a bug.
      // The current shape treats untrustworthy timestamps uniformly: they
      // never claim freshness and never appear in a "last 24h" view.
      return effectivePubDateMs(item) >= cutoff;
    });
  }

  getTimeRangeLabel(range: TimeRange = this.ctx.currentTimeRange): string {
    const labels: Record<TimeRange, string> = {
      '1h': 'the last hour',
      '6h': 'the last 6 hours',
      '24h': 'the last 24 hours',
      '48h': 'the last 48 hours',
      '7d': 'the last 7 days',
      'all': 'all time',
    };
    return labels[range];
  }

  private newsPanelKey(category: string): string {
    return this.ctx.newsCategoryPanelKeys.get(category) ?? category;
  }

  private setNewsRefreshDegraded(category: string, degraded: boolean): void {
    this.callPanel(this.newsPanelKey(category), 'setRefreshDegraded', degraded);
  }

  renderNewsForCategory(category: string, items: NewsItem[]): void {
    this.ctx.newsByCategory[category] = items;
    const filteredItems = this.filterItemsByTimeRange(items);

    const panel = this.ctx.newsPanels[category];
    if (!panel) return;
    if (filteredItems.length === 0 && items.length > 0) {
      panel.renderFilteredEmpty(`No items in ${this.getTimeRangeLabel()}`);
      return;
    }
    panel.renderNews(filteredItems);
  }

  applyTimeRangeFilterToNewsPanels(): void {
    Object.entries(this.ctx.newsByCategory).forEach(([category, items]) => {
      this.renderNewsForCategory(category, items);
    });
  }

  applyTimeRangeFilterDebounced(): void {
    this.applyTimeRangeFilterToNewsPanelsDebounced();
  }

  // `isCustom` marks a category from a user-added panel that isn't in the
  // active variant's preset. The active edition's digest does not carry it, so
  // it reads the digests of the editions that do. Every panel reads only
  // digests; the one direct fetch left is the desktop outage fallback (KTD9).
  private queueBreakingNewsCheck(items: NewsItem[], generation: number): void {
    if (!this.isCurrentNewsLoad(generation)) return;
    void getBreakingNewsAlertsModule()
      .then((mod) => {
        if (this.ctx.isDestroyed || !this.isCurrentNewsLoad(generation)) return;
        mod.ensureBreakingNewsAlertsInitialized?.();
        mod.checkBatchForBreakingAlerts(items);
      })
      .catch((err) => {
        console.warn('[News] breaking-news-alerts load failed:', err);
      });
  }

  private async loadNewsCategory(
    category: string,
    feeds: typeof FEEDS.politics,
    digestSelection: SelectedNewsDigest | null,
    isCustom = false,
    options: NewsCategoryLoadOptions = { recordBaselineSample: true, digestPending: false },
    generation = this.newsLoadGeneration,
    recordSelectedFreshness: (servedStale: boolean) => void = () => undefined,
  ): Promise<NewsItem[]> {
    if (!this.isCurrentNewsLoad(generation)) return [];
    try {
      const digest = digestSelection?.digest;
      const digestServedStale = digestSelection?.servedStale ?? true;
      const panel = this.ctx.newsPanels[category];

      const enabledFeeds = (feeds ?? []).filter(f => !this.ctx.disabledSources.has(f.name));
      if (enabledFeeds.length === 0) {
        recordSelectedFreshness(false);
        delete this.ctx.newsByCategory[category];
        if (panel) {
          panel.showError(t('common.allSourcesDisabled'));
        }
        this.ctx.statusPanel?.updateFeed(category.charAt(0).toUpperCase() + category.slice(1), {
          status: 'ok',
          itemCount: 0,
        });
        return [];
      }
      const enabledNames = new Set(enabledFeeds.map(f => f.name));

      // Digest branch: server already aggregated feeds — map proto items to client types
      if (digest?.categories && category in digest.categories) {
        recordSelectedFreshness(digestServedStale);
        this.setNewsRefreshDegraded(category, digestServedStale);
        const delivered = (digest.categories[category]?.items ?? []).map(protoItemToNewsItem);
        const items = this.trackDigestItems(delivered.filter(i => enabledNames.has(i.source)), [this.digestCacheKey()]);

        void ingestTrendingHeadlines(items.map(i => ({
          title: i.title,
          pubDate: i.pubDate,
          pubDateMissing: i.pubDateMissing,
          source: i.source,
          link: i.link,
        })))
          .catch((err) => {
            console.warn('[News] ingestTrendingHeadlines failed (chunk load?):', err);
          });

        // Skip client-side AI reclassification for digest items.
        // The server already ran enrichWithAiCache() which checks the same Redis keys
        // that classifyEvent writes to. Re-firing classifyEvent from every client wastes
        // edge requests even when they're Redis cache hits.

        this.flashMapForNews(items);
        this.renderNewsForCategory(category, items);
        // #7084: a stale digest replay re-delivers items that already had
        // their alert opportunity when they were served fresh. Run in the
        // background after rendering so an optional alert chunk never delays headlines.
        if (!digestServedStale) {
          this.queueBreakingNewsCheck(items, generation);
        }
        // #9796: the enabled-source filter dropped digest items, so the panel
        // has free slots. Fill them, after the digest items are on screen,
        // from the cached rows of enabled sources the category's top items
        // left out. A user who turned nothing off never makes this request.
        if (items.length < delivered.length) {
          this.fillAfterRender(category, generation, items,
            this.sourceRowsBelowCap(category, [SITE_VARIANT], delivered, enabledFeeds), delivered.length);
        }

        this.ctx.statusPanel?.updateFeed(category.charAt(0).toUpperCase() + category.slice(1), {
          status: 'ok',
          itemCount: items.length,
        });

        if (panel && options.recordBaselineSample) {
          try {
            const baseline = await updateBaseline(`news:${category}`, items.length);
            if (this.isCurrentNewsLoad(generation)) {
              const deviation = calculateDeviation(items.length, baseline);
              panel.setDeviation(deviation.zScore, deviation.percentChange, deviation.level);
            }
          } catch (e) { console.warn(`[Baseline] news:${category} write failed:`, e); }
        }

        return items;
      }

      // Cross-edition panel: read the digests of the editions that carry this
      // category and merge them, source-fair, up to the custom-panel limit.
      if (isCustom) {
        const crossEdition = await this.crossEditionCategoryItems(category);
        if (!this.isCurrentNewsLoad(generation)) return [];
        if (crossEdition) {
          // While a carrying edition's digest is missing, its sources keep the
          // panel's last items instead of dropping out.
          const deliveredSources = new Set(crossEdition.items.map(i => i.source));
          const carried = crossEdition.complete ? [] : this.getStaleNewsItems(category)
            .filter(i => enabledNames.has(i.source) && !deliveredSources.has(i.source));
          recordSelectedFreshness(crossEdition.servedStale || carried.length > 0);
          this.setNewsRefreshDegraded(category, crossEdition.servedStale || carried.length > 0);
          const digestItems = crossEdition.items.filter(i => enabledNames.has(i.source));
          void ingestTrendingHeadlines(digestItems.map(i => ({
            title: i.title,
            pubDate: i.pubDate,
            pubDateMissing: i.pubDateMissing,
            source: i.source,
            link: i.link,
          })))
            .catch((err) => {
              console.warn('[News] ingestTrendingHeadlines failed (chunk load?):', err);
            });
          this.flashMapForNews(digestItems);
          const items = mergeSourceFairNewsItems([...digestItems, ...carried], {
            maxItems: this.customCategoryMergedItemLimit,
            enabledSources: enabledNames,
          });
          this.renderNewsForCategory(category, items);
          // Same #7084 gate as the home digest: a stale replay must not re-fire banners.
          // Run in the background after rendering so the alert chunk never delays headlines.
          if (!crossEdition.servedStale) {
            this.queueBreakingNewsCheck(digestItems, generation);
          }
          // #9796: the cached rows of enabled sources no carrying edition's
          // top items include, for the panel's free slots.
          if (items.length < this.customCategoryMergedItemLimit) {
            const editions = digestEditionsFor(category).filter(edition => edition !== SITE_VARIANT);
            this.fillAfterRender(category, generation, items,
              this.sourceRowsBelowCap(category, editions, crossEdition.items, enabledFeeds), this.customCategoryMergedItemLimit);
          }
          this.ctx.statusPanel?.updateFeed(category.charAt(0).toUpperCase() + category.slice(1), {
            status: 'ok',
            itemCount: items.length,
          });
          return items;
        }
      }

      // No digest carries the category in this load: an outage, or a cold
      // digest still building. Keep the panel's last items while it has any.
      const staleItems = this.getStaleNewsItems(category).filter(i => enabledNames.has(i.source));
      if (staleItems.length > 0) {
        recordSelectedFreshness(true);
        console.warn(`[News] Digest missing for "${category}", serving stale headlines (${staleItems.length})`);
        this.setNewsRefreshDegraded(category, true);
        this.renderNewsForCategory(category, staleItems);
        this.ctx.statusPanel?.updateFeed(category.charAt(0).toUpperCase() + category.slice(1), {
          status: 'ok',
          itemCount: staleItems.length,
        });
        return staleItems;
      }

      // The home digest is still in flight: leave the panel loading. The load
      // pass reloads this category once it settles.
      if (options.digestPending && !isCustom) return [];

      recordSelectedFreshness(false);
      if (!this.isNewsOutageFallbackEnabled()) {
        console.warn(`[News] Digest missing for "${category}", outage fallback off`);
        this.renderNewsForCategory(category, []);
        this.ctx.statusPanel?.updateFeed(category.charAt(0).toUpperCase() + category.slice(1), {
          status: 'error',
          errorMessage: 'Digest unavailable',
        });
        return [];
      }

      // Desktop outage fallback (KTD9): load the full URL-bearing catalog only
      // when outage fallback actually runs (preserving caller-provided URLs in
      // direct unit tests), and fetch a capped, fixed prefix of the catalog
      // feeds this UI language can read.
      const hasUrls = enabledFeeds.every((f) => 'url' in f && (f as { url?: unknown }).url !== undefined);
      const [{ fetchCategoryFeeds, getFeedFailures }, fullFeedsMod] = await Promise.all([
        getRssModule(),
        hasUrls ? Promise.resolve(null) : import('@/config/feeds'),
      ]);
      if (!this.isCurrentNewsLoad(generation)) return [];
      const enabledFullFeeds = hasUrls
        ? (enabledFeeds as unknown as import('@/types').Feed[])
        : (() => {
          const catalogFeeds = (isCustom
            ? fullFeedsMod!.CANONICAL_FEEDS[category]
            : (fullFeedsMod!.FEEDS[category] ?? fullFeedsMod!.CANONICAL_FEEDS[category])) ?? [];
          const byName = new Map<string, import('@/types').Feed[]>();
          for (const feed of catalogFeeds) {
            const queue = byName.get(feed.name);
            if (queue) queue.push(feed);
            else byName.set(feed.name, [feed]);
          }
          return enabledFeeds
            .map((f) => byName.get(f.name)?.shift())
            .filter((f): f is import('@/types').Feed => f !== undefined);
        })();
      const reachableFeeds = filterFeedsByLanguage(enabledFullFeeds, getCurrentLanguage());
      const fallbackFeeds = this.selectLimitedFeeds(reachableFeeds, this.outageFallbackCategoryFeedLimit);
      console.warn(`[News] Digest missing for "${category}", outage fallback fetching ${fallbackFeeds.length}/${reachableFeeds.length} feeds`);

      const renderIntervalMs = 100;
      let lastRenderTime = 0;
      let renderTimeout: ReturnType<typeof setTimeout> | null = null;
      let pendingItems: NewsItem[] | null = null;

      const flushPendingRender = () => {
        if (!pendingItems || !this.isCurrentNewsLoad(generation)) return;
        this.renderNewsForCategory(category, pendingItems);
        pendingItems = null;
        lastRenderTime = Date.now();
      };

      const scheduleRender = (partialItems: NewsItem[]) => {
        if (!panel || !this.isCurrentNewsLoad(generation)) return;
        pendingItems = partialItems;
        const elapsed = Date.now() - lastRenderTime;
        if (elapsed >= renderIntervalMs) {
          if (renderTimeout) {
            clearTimeout(renderTimeout);
            renderTimeout = null;
          }
          flushPendingRender();
          return;
        }

        if (!renderTimeout) {
          renderTimeout = setTimeout(() => {
            renderTimeout = null;
            flushPendingRender();
          }, renderIntervalMs - elapsed);
        }
      };

      const items = await fetchCategoryFeeds(fallbackFeeds, {
        batchSize: this.outageFallbackBatchSize,
        onBatch: (partialItems) => {
          if (!this.isCurrentNewsLoad(generation)) return;
          scheduleRender(partialItems);
          this.flashMapForNews(partialItems);
          this.queueBreakingNewsCheck(partialItems, generation);
        },
      });
      if (renderTimeout) {
        clearTimeout(renderTimeout);
        renderTimeout = null;
        pendingItems = null;
      }
      if (!this.isCurrentNewsLoad(generation)) return [];

      const failures = getFeedFailures();
      const failedFeeds = fallbackFeeds.filter(f => failures.has(f.name));
      const allFailed = fallbackFeeds.length > 0 && failedFeeds.length === fallbackFeeds.length;
      this.setNewsRefreshDegraded(category, allFailed);
      this.renderNewsForCategory(category, items);
      if (panel) {
        if (items.length === 0 && failedFeeds.length > 0) {
          const names = failedFeeds.map(f => f.name).join(', ');
          panel.showError(`${t('common.noNewsAvailable')} (${names} failed)`);
        }

        if (options.recordBaselineSample && !allFailed) {
          try {
            const baseline = await updateBaseline(`news:${category}`, items.length);
            if (this.isCurrentNewsLoad(generation)) {
              const deviation = calculateDeviation(items.length, baseline);
              panel.setDeviation(deviation.zScore, deviation.percentChange, deviation.level);
            }
          } catch (e) { console.warn(`[Baseline] news:${category} write failed:`, e); }
        }
      }

      if (!this.isCurrentNewsLoad(generation)) return [];

      const feedLabel = category.charAt(0).toUpperCase() + category.slice(1);
      if (allFailed) {
        const names = failedFeeds.map(f => f.name).join(', ');
        this.ctx.statusPanel?.updateFeed(feedLabel, {
          status: 'error',
          itemCount: items.length,
          errorMessage: `${names} failed`,
        });
        this.ctx.statusPanel?.updateApi('RSS2JSON', { status: 'error' });
      } else {
        this.ctx.statusPanel?.updateFeed(feedLabel, {
          status: 'ok',
          itemCount: items.length,
        });
        this.ctx.statusPanel?.updateApi('RSS2JSON', { status: 'ok' });
      }

      return items;
    } catch (error) {
      if (!this.isCurrentNewsLoad(generation)) return [];
      this.ctx.statusPanel?.updateFeed(category.charAt(0).toUpperCase() + category.slice(1), {
        status: 'error',
        errorMessage: String(error),
      });
      this.ctx.statusPanel?.updateApi('RSS2JSON', { status: 'error' });
      // The next successful load replaces the items wholesale from a digest,
      // so holding stale ones only risks presenting them as current.
      recordSelectedFreshness(false);
      delete this.ctx.newsByCategory[category];
      return [];
    }
  }

  private async loadIntelNews(
    digestSelection: SelectedNewsDigest | null,
    options: NewsIntelLoadOptions = { recordBaselineSample: true, digestPending: false },
    generation = this.newsLoadGeneration,
    recordSelectedFreshness: (servedStale: boolean) => void = () => undefined,
    recordCrossEditionMiss: (missed: boolean) => void = () => undefined,
  ): Promise<NewsItem[]> {
    if (!this.isCurrentNewsLoad(generation)) return [];
    const enabledIntelSources = INTEL_SOURCES.filter(f => !this.ctx.disabledSources.has(f.name));
    const enabledIntelNames = new Set(enabledIntelSources.map(f => f.name));
    const intelPanel = this.ctx.newsPanels['intel'];
    if (enabledIntelSources.length === 0) {
      recordSelectedFreshness(false);
      delete this.ctx.newsByCategory['intel'];
      if (intelPanel) intelPanel.showError(t('common.allIntelSourcesDisabled'));
      this.ctx.statusPanel?.updateFeed('Intel', { status: 'ok', itemCount: 0 });
      return [];
    }

    // The server builds intel into the full edition's digest only, so an Intel
    // Feed added on another edition reads that one.
    const readsFullEdition = SITE_VARIANT !== 'full' && !(digestSelection?.digest.categories && 'intel' in digestSelection.digest.categories);
    const language = getCurrentLanguage();
    let selection = digestSelection;
    if (readsFullEdition) {
      // A superseded load must not replace the newer load's fetch or
      // re-render its live list as cached headlines.
      if (!this.isCurrentNewsLoad(generation)) return [];
      // One fetch per load: the pending pass starts it without holding the
      // home-digest replay, and the final pass awaits the same request.
      if (this.fullEditionIntel?.generation !== generation) {
        this.fullEditionIntel = { generation, selection: this.selectEditionDigest('full', language) };
      }
      if (!options.digestPending) {
        selection = await this.fullEditionIntel.selection;
        // A newer load (a source toggle, say) may have started during the fetch.
        if (!this.isCurrentNewsLoad(generation)) return [];
        // This edition's digest can land while the full one is down; the load must stay retryable.
        recordCrossEditionMiss(!(selection?.digest.categories && 'intel' in selection.digest.categories));
      }
    }
    const digest = selection?.digest;
    const digestServedStale = selection?.servedStale ?? true;

    if (digest?.categories && 'intel' in digest.categories) {
      recordSelectedFreshness(digestServedStale);
      this.setNewsRefreshDegraded('intel', digestServedStale);
      // Digest branch for intel
      const intel = (digest.categories['intel']?.items ?? [])
        .map(protoItemToNewsItem)
        .filter(i => enabledIntelNames.has(i.source));
      this.trackDigestItems(intel, [readsFullEdition ? digestCacheKey('full', language) : this.digestCacheKey(language)]);
      // #7084: same effective-freshness and request-generation gate as the
      // category digest branch above.
      if (!digestServedStale) {
        this.queueBreakingNewsCheck(intel, generation);
      }
      this.renderNewsForCategory('intel', intel);
      // #9796: as for the category digest above. The server reads intel
      // sources from the full edition.
      if (intel.length < (digest.categories['intel']?.items ?? []).length) {
        const delivered = (digest.categories['intel']?.items ?? []).map(protoItemToNewsItem);
        this.fillAfterRender('intel', generation, intel,
          this.sourceRowsBelowCap('intel', ['full'], delivered, enabledIntelSources), delivered.length);
      }
      if (intelPanel && options.recordBaselineSample) {
        try {
          const baseline = await updateBaseline('news:intel', intel.length);
          if (this.isCurrentNewsLoad(generation)) {
            const deviation = calculateDeviation(intel.length, baseline);
            intelPanel.setDeviation(deviation.zScore, deviation.percentChange, deviation.level);
          }
        } catch (e) { console.warn('[Baseline] news:intel write failed:', e); }
      }
      if (!this.isCurrentNewsLoad(generation)) return [];
      this.ctx.statusPanel?.updateFeed('Intel', { status: 'ok', itemCount: intel.length });
      this.flashMapForNews(intel);
      return intel;
    }

    const staleIntel = this.getStaleNewsItems('intel').filter(i => enabledIntelNames.has(i.source));
    if (staleIntel.length > 0) {
      recordSelectedFreshness(true);
      console.warn(`[News] Intel digest missing, serving stale headlines (${staleIntel.length})`);
      this.setNewsRefreshDegraded('intel', true);
      this.renderNewsForCategory('intel', staleIntel);
      if (intelPanel && options.recordBaselineSample) {
        try {
          const baseline = await updateBaseline('news:intel', staleIntel.length);
          if (this.isCurrentNewsLoad(generation)) {
            const deviation = calculateDeviation(staleIntel.length, baseline);
            intelPanel.setDeviation(deviation.zScore, deviation.percentChange, deviation.level);
          }
        } catch (e) { console.warn('[Baseline] news:intel write failed:', e); }
      }
      if (!this.isCurrentNewsLoad(generation)) return [];
      this.ctx.statusPanel?.updateFeed('Intel', { status: 'ok', itemCount: staleIntel.length });
      return staleIntel;
    }

    if (options.digestPending) return [];

    if (!this.isNewsOutageFallbackEnabled()) {
      recordSelectedFreshness(false);
      console.warn('[News] Intel digest missing, outage fallback off');
      this.renderNewsForCategory('intel', []);
      this.ctx.statusPanel?.updateFeed('Intel', { status: 'error', errorMessage: 'Digest unavailable' });
      return [];
    }

    recordSelectedFreshness(false);

    let intel: NewsItem[];
    try {
      const [{ fetchCategoryFeeds }, fullFeedsMod] = await Promise.all([
        getRssModule(),
        import('@/config/feeds'),
      ]);
      if (!this.isCurrentNewsLoad(generation)) return [];
      const enabledFullIntelSources = fullFeedsMod.INTEL_SOURCES.filter(
        (f) => !this.ctx.disabledSources.has(f.name),
      );
      const fallbackIntelFeeds = this.selectLimitedFeeds(
        enabledFullIntelSources,
        this.outageFallbackIntelFeedLimit,
      );
      console.warn(`[News] Intel digest missing, outage fallback fetching ${fallbackIntelFeeds.length}/${enabledFullIntelSources.length} feeds`);
      intel = await fetchCategoryFeeds(fallbackIntelFeeds, { batchSize: this.outageFallbackBatchSize });
      if (!this.isCurrentNewsLoad(generation)) return [];
    } catch (e) {
      if (!this.isCurrentNewsLoad(generation)) return [];
      recordSelectedFreshness(false);
      delete this.ctx.newsByCategory['intel'];
      console.error('[App] Intel feed failed:', e);
      return [];
    }

    this.queueBreakingNewsCheck(intel, generation);
    this.renderNewsForCategory('intel', intel);
    if (intelPanel && options.recordBaselineSample) {
      try {
        const baseline = await updateBaseline('news:intel', intel.length);
        if (this.isCurrentNewsLoad(generation)) {
          const deviation = calculateDeviation(intel.length, baseline);
          intelPanel.setDeviation(deviation.zScore, deviation.percentChange, deviation.level);
        }
      } catch (e) { console.warn('[Baseline] news:intel write failed:', e); }
    }
    if (!this.isCurrentNewsLoad(generation)) return [];
    this.ctx.statusPanel?.updateFeed('Intel', { status: 'ok', itemCount: intel.length });
    this.flashMapForNews(intel);
    return intel;
  }

  /**
   * Panel-driven, not variant-driven: the active variant's preset categories
   * PLUS any extra categories required by enabled news panels the user added
   * beyond the preset (e.g. Tech panels customized into `full`). Custom
   * categories aren't in the active edition's digest, so they're flagged
   * `isCustom` and read from the editions that carry them in loadNewsCategory().
   */
  private resolveEnabledNewsCategories(): ResolvedCategory<FeedMeta>[] {
    return resolveNewsCategories(
      FEEDS,
      CANONICAL_FEEDS,
      enabledNewsCategoryKeys(this.ctx.newsCategoryPanelKeys, this.ctx.panelSettings),
    );
  }

  /**
   * Whether loadAllData() should (re)run the news load.
   *
   * Unlike every other hydration task, the news load is NOT viewport-gated — it
   * always loaded everything — so an unconditional `news` task meant each of
   * loadAllData()'s many triggers re-fetched the digest. Boot alone fires two
   * (panel-layout's hydration trigger, then App.ts's bootstrap fan-out) and the
   * drain loop turns overlapping calls into a second full run: two
   * `list-feed-digest` requests per page load, plus a second round of per-feed
   * fetches (#5376).
   *
   * The category set is what the load actually keys on, so re-run when it has
   * changed (tab switch, mission preset, panel toggle) and skip when it has not
   * (viewport entry, scroll, playback exit). Periodic refresh stays owned by
   * refreshNews() at REFRESH_INTERVALS.feeds, which is unaffected by this gate.
   */
  private shouldHydrateNews(forceAll: boolean): boolean {
    if (forceAll || this.loadedNewsSignature === null) return true;
    const current = newsWorkListSignature(
      this.newsWorkList(this.resolveEnabledNewsCategories(), this.hydratesPanel('intel', ['full'])),
      this.ctx.disabledSources,
    );
    return current !== this.loadedNewsSignature;
  }

  // Intel loads beside the categories, so it joins the work-list signature:
  // otherwise adding the Intel Feed panel outside the full variant would not
  // re-arm the news load until the next scheduled tick.
  private newsWorkList(categories: readonly { key: string }[], loadsIntel: boolean): readonly { key: string }[] {
    return loadsIntel ? [...categories, { key: 'intel-sources' }] : categories;
  }

  /**
   * Drop the record of what the last news load covered, so the next
   * loadAllData() reloads news even though the category set is unchanged.
   *
   * Callers are the paths that take the rendered headlines away without
   * changing the work-list — playback replay puts every news panel back into a
   * loading state and relies on the exit calling loadAllData() to refill them.
   */
  invalidateNewsHydration(): void {
    this.loadedNewsSignature = null;
  }

  private beginNewsLoad(): number {
    this.sDr();
    this.newsLoadGeneration += 1;
    return this.newsLoadGeneration;
  }

  private isCurrentNewsLoad(generation: number): boolean {
    return generation === this.newsLoadGeneration;
  }

  private async clusterNewsForGeneration(
    items: NewsItem[],
    generation: number,
    forcedPath?: NewsClusteringProfilePath,
  ): Promise<NewsClusteringProfileResult & { clusters: ClusteredEvent[] }> {
    const mlAvailableAtSelection = mlWorker.isAvailable;
    const selectedPath = forcedPath ?? (mlAvailableAtSelection ? 'hybrid' : 'analysis-worker');
    if (selectedPath === 'hybrid' && !mlAvailableAtSelection) {
      throw new Error('Hybrid clustering profile requested before local ML became available');
    }

    const startedAt = import.meta.env.VITE_E2E === '1' ? performance.now() : 0;
    const { clusterNewsHybrid, clusterNewsWithWorkerFallback } = await import('@/services/clustering');
    const clusters = selectedPath === 'hybrid'
      ? await clusterNewsHybrid(items, { shouldContinue: () => this.isCurrentNewsLoad(generation) })
      : await clusterNewsWithWorkerFallback(items, {
        shouldContinue: () => this.isCurrentNewsLoad(generation),
      });
    if (import.meta.env.VITE_E2E === '1') {
      performance.measure(`wm:news-clustering:path:${selectedPath}`, {
        start: startedAt,
        end: performance.now(),
        detail: {
          generation,
          selectedPath,
          mlAvailableAtSelection,
          itemCount: items.length,
          clusterCount: clusters.length,
        },
      });
    }

    return {
      generation,
      selectedPath,
      mlAvailableAtSelection,
      itemCount: items.length,
      clusterCount: clusters.length,
      clusters,
    };
  }

  private async runNewsClusteringProfile(
    path: NewsClusteringProfilePath,
    protoItems: ProtoNewsItem[],
  ): Promise<NewsClusteringProfileResult> {
    if (path === 'hybrid' && !mlWorker.isAvailable) {
      throw new Error('Hybrid clustering profile requested before local ML became available');
    }

    const generation = this.beginNewsLoad();
    const items = protoItems.map(protoItemToNewsItem);
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    if (!this.isCurrentNewsLoad(generation)) {
      throw new Error('News clustering profile generation was superseded');
    }
    const profiled = await this.clusterNewsForGeneration(items, generation, path);
    if (!this.isCurrentNewsLoad(generation)) {
      throw new Error('News clustering profile generation was superseded');
    }
    return {
      generation: profiled.generation,
      selectedPath: profiled.selectedPath,
      mlAvailableAtSelection: profiled.mlAvailableAtSelection,
      itemCount: profiled.itemCount,
      clusterCount: profiled.clusterCount,
    };
  }

  private commitNewsFreshness(generation: number, servedStale: boolean): boolean {
    if (!this.isCurrentNewsLoad(generation)) return false;
    this.committedNewsGeneration = generation;
    this.committedNewsServedStale = servedStale;
    return true;
  }

  private canNotifyForCommittedNews(generation: number, servedStale: boolean): boolean {
    return generation === this.committedNewsGeneration && !servedStale;
  }

  /**
   * The scheduled news refresh. It shares newsHydrationTask's latch and replay
   * with loadAllData, and skips the work-list gate, so it reloads every tick.
   */
  refreshNews(): Promise<void> {
    return this.newsHydrationTask(false); // pragma: allowlist secret
  }

  /**
   * The `news` hydration task. It resolves at the category first paint, not
   * when a slow digest finally lands: the digest may take up to
   * digestRequestTimeoutMs (25 s), and every later hydration tier — on mobile,
   * every later task — would wait behind it. The load keeps running after the
   * task resolves. A pass that asks for news meanwhile is replayed when the
   * load ends, so a category change made during the wait is not dropped.
   */
  private newsHydrationTask(forceAll: boolean): Promise<void> {
    if (this.ctx.isDestroyed) return Promise.resolve();
    if (this.ctx.inFlight.has('news')) {
      this.newsHydrationReplay = { forceAll: (this.newsHydrationReplay?.forceAll ?? false) || forceAll };
      return Promise.resolve();
    }
    this.ctx.inFlight.add('news');
    let releasedAtFirstPaint = false;
    let markFirstPaint!: () => void;
    const firstPaint = new Promise<void>((resolve) => {
      markFirstPaint = () => { releasedAtFirstPaint = true; resolve(); };
    });
    let leaseTimer: ReturnType<typeof setTimeout> | undefined;
    let cancelLease!: () => void;
    const lease = new Promise<'expired' | 'cancelled'>((resolve) => {
      cancelLease = () => {
        if (leaseTimer !== undefined) {
          clearTimeout(leaseTimer);
          leaseTimer = undefined;
        }
        resolve('cancelled');
      };
      leaseTimer = setTimeout(() => {
        leaseTimer = undefined;
        resolve('expired');
      }, this.newsLoadLeaseMs);
      this.cancelActiveNewsLoadLease = cancelLease;
    });
    let load!: Promise<void>;
    load = (async () => {
      try {
        const rawLoad = this.loadNews({ onFirstPaint: markFirstPaint });
        // Silence a late rejection if the lease expires before rawLoad settles.
        void rawLoad.catch(() => {});
        const outcome = await Promise.race([
          rawLoad.then(() => 'completed' as const),
          lease,
        ]);
        if (outcome === 'cancelled') return;
        if (outcome === 'expired') {
          // Invalidate the abandoned load's generation so a late settlement
          // cannot commit stale headlines, clusters, or loadedNewsSignature,
          // and drop the previous signature so restoring an earlier work-list
          // still triggers a fresh load.
          this.newsLoadGeneration += 1;
          this.loadedNewsSignature = null;
          if (!this.ctx.isDestroyed) {
            console.warn(
              `[App] news load lease expired after ${this.newsLoadLeaseMs}ms without settling — releasing latch`,
            );
          }
          return;
        }
        // runLoadAllData indexed search when the task resolved, before these
        // headlines were committed.
        if (releasedAtFirstPaint && !this.ctx.isDestroyed) this.updateSearchIndex();
      } catch (e) {
        if (!this.ctx.isDestroyed) console.error('[App] news failed:', e);
      } finally {
        if (leaseTimer !== undefined) {
          clearTimeout(leaseTimer);
          leaseTimer = undefined;
        }
        if (this.cancelActiveNewsLoadLease === cancelLease) {
          this.cancelActiveNewsLoadLease = null;
        }
        this.ctx.inFlight.delete('news');
        if (this.activeNewsLoad === load) {
          this.activeNewsLoad = null;
        }
        const replay = this.newsHydrationReplay;
        this.newsHydrationReplay = null;
        if (replay && !this.ctx.isDestroyed && !isPageUnloading() && this.shouldHydrateNews(replay.forceAll)) {
          void this.newsHydrationTask(replay.forceAll);
        }
      }
    })();
    this.activeNewsLoad = load;
    return Promise.race([load, firstPaint]);
  }

  /**
   * Whether a loadAllData() pass should run the news task. While a news load
   * is running, the pass always does, so newsHydrationTask can record a
   * replay: `loadedNewsSignature` still describes the PREVIOUS load, and a
   * user returning to it mid-load would otherwise be skipped.
   */
  private wantsNewsHydration(forceAll: boolean): boolean {
    return this.ctx.inFlight.has('news') || this.shouldHydrateNews(forceAll);
  }

  /** Resolves once no news hydration load (or its replay) is running. */
  private async waitForNewsLoad(): Promise<void> {
    while (this.activeNewsLoad) await this.activeNewsLoad;
  }

  async loadNews(options: { onFirstPaint?: () => void } = {}): Promise<void> {
    const generation = this.beginNewsLoad();
    // Reset happy variant accumulator for fresh pipeline run
    if (SITE_VARIANT === 'happy') {
      this.ctx.happyAllItems = [];
    }

    // Fire digest fetch early, but do not let a slow digest stall the category
    // first paint. Fast digests still take the optimized digest-backed path.
    const digestPromise = this.tryFetchDigest(null, generation).catch((error) => {
      console.warn('[News] Digest fetch failed before category load:', error);
      return null;
    });
    const fallbackKey = this.digestCacheKey();
    const revocation = this.digestRevocations.get(fallbackKey);
    const retainedDigest = this.getRetainedDigest(fallbackKey);
    const savedDigest = retainedDigest ?? await this.loadPersistedDigest(fallbackKey);
    if (!this.isCurrentNewsLoad(generation)) return;
    // The entry script already fetched the first panel's category on its own
    // (first-headlines-prefetch.ts). Until this session's first digest lands
    // it stands in for that category, newer than anything persisted, so the
    // headlines painted during boot stay on screen once the real panel mounts.
    // It is served as stale: no alerts, no baseline sample, never persisted.
    const headlinesPreview = retainedDigest || revocation ? null : primedFirstHeadlines(SITE_VARIANT, getCurrentLanguage());
    const fallbackDigest = withFirstHeadlinesPreview(savedDigest, headlinesPreview);
    const fallbackSelection = fallbackDigest
      ? { digest: fallbackDigest, servedStale: true }
      : null;
    // A slow live response can revoke a snapshot between category batches
    // or before Intel renders, after the grace period already selected it.
    const currentSelection = (selection: SelectedNewsDigest | null) =>
      selection === fallbackSelection && this.digestRevocations.get(fallbackKey) !== revocation ? null : selection;

    const categories = this.resolveEnabledNewsCategories();
    // Snapshot beside the categories: `ctx.disabledSources` is mutated IN PLACE by
    // the settings source toggle, so reading it after the await would record the
    // post-toggle set for a load that used the pre-toggle one.
    const disabledAtLoadStart = new Set(this.ctx.disabledSources);

    const maxCategoryConcurrency = SITE_VARIANT === 'tech' ? 4 : 5;
    const loadsIntel = this.hydratesPanel('intel', ['full']);
    const categoryConcurrency = Math.max(1, Math.min(maxCategoryConcurrency, categories.length));
    const categoryServedStale = new Map<string, boolean>();
    let intelServedStale = false;
    let intelCrossEditionMissed = false;
    const newsPass = await runNewsLoadPass(
      {
        categories,
        categoryConcurrency,
        digestPromise,
        // A no-store response can revoke the captured copy during the grace period.
        getFallbackDigest: () => currentSelection(fallbackSelection),
        digestGraceMs: this.digestFirstPaintGraceMs,
        onFirstPaint: options.onFirstPaint,
        loadCategory: ({ key, feeds, isCustom }, selection, options) => (
          this.loadNewsCategory(
            key,
            feeds,
            currentSelection(selection),
            isCustom,
            options,
            generation,
            servedStale => categoryServedStale.set(key, servedStale),
          )
        ),
        loadIntel: loadsIntel
          ? (selection, options) => (
            this.loadIntelNews(
              currentSelection(selection),
              options,
              generation,
              servedStale => { intelServedStale = servedStale; },
              missed => { intelCrossEditionMissed = missed; },
            )
          )
          : undefined,
        onCategoryError: (key, reason) => {
          console.error(`[App] News category ${key ?? 'unknown'} failed:`, reason);
        },
        onDigestRefreshError: (key, reason) => {
          console.error(`[App] Digest refresh for news category ${key ?? 'unknown'} failed:`, reason);
        },
      },
    );
    const { categoryItemsByKey, intelItems } = newsPass;

    // An older load can finish after a newer request because digest and
    // the outage fallback have independent latency. It must not replace the
    // newer request's data or the notification freshness paired with it.
    if (!this.isCurrentNewsLoad(generation)) return;
    const previewStoodAlone = headlinesPreview !== null && savedDigest === null
      && (!newsPass.finalDigest || newsPass.finalDigest.digest === headlinesPreview);
    if (!newsPass.finalDigest || previewStoodAlone) this.aDr(generation, fallbackKey);

    const collectedNews: NewsItem[] = [];
    for (const { key } of categories) {
      const items = (categoryItemsByKey.get(key) ?? []).filter(this.isCurrentNewsItem);
      collectedNews.push(...items);
    }

    // Keep unclassified items out of the Happy map layers and exclude Intel.
    const happyItems = SITE_VARIANT === 'happy' ? collectedNews.slice() : null;
    if (loadsIntel) {
      collectedNews.push(...intelItems.filter(this.isCurrentNewsItem));
    }

    this.ctx.allNews = collectedNews;
    const committedServedStale = [...categoryServedStale.values()].some(Boolean) || intelServedStale;
    this.commitNewsFreshness(generation, committedServedStale);
    // Record what this run covered — but only when it actually landed something for
    // the gate to protect. A run counts as landed when the digest COVERED at least
    // one preset category (authoritative even where that bucket came back empty),
    // when items arrived by any path, or when there are no categories to retry.
    //
    // A digest outage lands none of those, and it has two shapes. The obvious one
    // is a failed request. The one that bites is a 200 carrying an empty or partial
    // `categories` map — non-null, so a plain null check would call it landed. Both
    // render every preset category empty on web (web has no outage fallback), and
    // recording either would make the gate treat an empty dashboard as "already
    // loaded" and suppress every retry until RefreshScheduler's 20-minute tick.
    // Leaving the signature unset keeps the next trigger a real retry — the recovery
    // the pre-gate double-load provided by accident, now deliberate.
    //
    // Coverage is measured over PRESET categories only: a custom category reads
    // other editions' digests, so counting it would let one customized panel
    // mask an outage of this edition's digest for every other category.
    //
    // Set here rather than in a `finally` so a load that threw on the way in stays
    // retryable too, and before the post-load intelligence tail so a failure there
    // doesn't force a re-fetch of news that already arrived. The disabled-source set
    // is the one snapshotted at load start, so a source toggled mid-load compares
    // unequal on the next trigger instead of being swallowed.
    //
    // The one-category preview is not a load either. When the digest failed
    // and nothing was saved, the preview is all this run has: its category
    // came from it directly (digest failed within the grace window) or as the
    // panel's stale items (failed after). Neither counts, so the next trigger
    // retries instead of leaving every other panel empty until the 20-minute tick.
    const digestCategories = newsPass.finalDigest?.digest.categories ?? {};
    const digestCovered = !previewStoodAlone
      && categories.some(({ key, isCustom }) => !isCustom && key in digestCategories);
    const previewItemCount = previewStoodAlone ? categoryItemsByKey.get(FIRST_HEADLINES_CATEGORY)?.length ?? 0 : 0;
    const anyItemsCollected = collectedNews.length - previewItemCount > 0;
    const noCategoriesToLoad = categories.length === 0;
    const landed = (digestCovered || anyItemsCollected || noCategoriesToLoad) && !intelCrossEditionMissed;
    if (landed) this.loadedNewsSignature = newsWorkListSignature(this.newsWorkList(categories, loadsIntel), disabledAtLoadStart);
    this.ctx.initialLoadComplete = true;

    this.ctx.map?.updateHotspotActivity(this.ctx.allNews);

    this.updateMonitorResults();

    try {
      // Snapshot local-ML availability AT this generation's clustering choice
      // (#7779): available takes the hybrid path, unavailable the analysis
      // path. Worker readiness alone must never force a news reload or
      // retroactively regroup committed first-load results — a later normal
      // refresh re-reads availability and may use newly available ML.
      const { clusters } = await this.clusterNewsForGeneration(this.ctx.allNews, generation);
      if (!this.isCurrentNewsLoad(generation)) return;
      this.ctx.latestClusters = clusters;
      // Only now is an empty cluster set a real answer. Set inside the try, after
      // the assignment, so a pass that threw leaves late-mounting hub panels on
      // their loading skeleton instead of asserting "no active hubs".
      this.ctx.clustersSettled = true;

      // callPanel(), not `panels[key]?.method()`: both panels are deferred, and
      // on a phone the IntersectionObserver margin is 700px — they are usually
      // still unmounted shells when this pass completes. An optional-chained
      // call drops the clustering result on the floor and the panel mounts
      // minutes later onto its constructor's empty state, permanently (neither
      // has a scheduled refresh). callPanel() queues instead, and panel-layout
      // replays on lazy load. Both renders are safe while detached.
      this.callPanel('insights', 'updateInsights', this.ctx.latestClusters);
      this.callPanel('media-perspective', 'updateClusters', this.ctx.latestClusters);
      if (isPanelInVariantDefaults('threat-timeline')) {
        this.callPanel('threat-timeline', 'refresh', this.ctx.latestClusters);
      }

      void hydrateGeoHubPanelFromClusters(
        this.ctx.panels['geo-hubs'] as GeoHubsPanel | undefined,
        this.ctx.latestClusters,
        { allowEmpty: true },
      ).catch((err) => {
        console.error('[App] geo-hub activity hydration failed:', err);
      });
      this.applyTechHubActivities();

      const locatedClusters = this.ctx.latestClusters
        .filter((c): c is typeof c & { lat: number; lon: number } => c.lat != null && c.lon != null);
      let assessCorroboration: typeof import('@/utils/corroboration-flag').assessCorroboration | null = null;
      let evidenceFromCluster: typeof import('@/utils/corroboration-flag').evidenceFromCluster | null = null;
      if (locatedClusters.length > 0) {
        try {
          const mod = await import('@/utils/corroboration-flag');
          assessCorroboration = mod.assessCorroboration;
          evidenceFromCluster = mod.evidenceFromCluster;
        } catch (err) {
          // Keep committed clusters, Insights, Threat Timeline, and map pins intact
          // if the optional corroboration-flag chunk fails to load.
          console.warn('[App] Corroboration flag chunk failed to load; plotting news pins without verdict:', err);
        }
      }
      if (!this.isCurrentNewsLoad(generation)) return;
      const geoLocated = locatedClusters.map(c => ({
        lat: c.lat,
        lon: c.lon,
        title: c.primaryTitle,
        threatLevel: c.threat?.level ?? 'info',
        timestamp: c.lastUpdated,
        firstSeen: c.firstSeen,
        // #9213: the verdict the News panel shows for this cluster.
        ...(assessCorroboration && evidenceFromCluster
          ? { corroboration: assessCorroboration(evidenceFromCluster(c)) }
          : {}),
      }));
      // Ordinary outages keep the last pins. An explicit withdrawal must
      // replace them even when the new edition has no locations at all.
      if (geoLocated.length > 0 || landed || this.newsLocationsInvalidated) {
        this.ctx.map?.setNewsLocations(geoLocated);
        this.newsLocationsInvalidated = false;
      }
    } catch (error) {
      if (!this.isCurrentNewsLoad(generation)) return;
      console.error('[App] Clustering failed, clusters unchanged:', error);
      if (this.newsLocationsInvalidated) {
        this.ctx.map?.setNewsLocations([]);
        this.newsLocationsInvalidated = false;
      }
      this.callPanel('insights', 'updateInsights', []);
      if (isPanelInVariantDefaults('threat-timeline')) {
        this.callPanel('threat-timeline', 'refresh', []);
      }
    }

    // Happy variant: run multi-stage positive news pipeline + map layers
    if (happyItems) {
      await this.loadHappySupplementaryAndRender(generation, happyItems);
      if (!this.isCurrentNewsLoad(generation)) return;
      await Promise.allSettled([
        this.ctx.mapLayers.positiveEvents ? this.loadPositiveEvents() : Promise.resolve(),
        this.ctx.mapLayers.kindness ? Promise.resolve(this.loadKindnessData()) : Promise.resolve(),
      ]);
    }
  }

  async loadStockAnalysis(): Promise<void> {
    const panel = this.ctx.panels['stock-analysis'] as StockAnalysisPanel | undefined;
    if (!panel) return;

    // Bump generation so any in-flight insider fetch from a prior invocation
    // of loadStockAnalysis no-ops instead of re-rendering stale snapshots on
    // top of the current render.
    const generation = ++this._stockAnalysisGeneration;

    try {
      const [
        { fetchStockAnalysesForTargets, getStockAnalysisTargets },
        {
          fetchStockAnalysisHistory,
          getLatestStockAnalysisSnapshots,
          getMissingOrStaleStockAnalysisSymbols,
          hasFreshStockAnalysisHistory,
          mergeStockAnalysisHistory,
        },
      ] = await Promise.all([
        import('@/services/stock-analysis'),
        import('@/services/stock-analysis-history'),
      ]);
      const targets = getStockAnalysisTargets();
      const targetSymbols = targets.map((target) => target.symbol);
      const storedHistory = await fetchStockAnalysisHistory(targets.length);
      const cachedSnapshots = getLatestStockAnalysisSnapshots(storedHistory, targets.length);
      const historyIsFresh = hasFreshStockAnalysisHistory(storedHistory, targetSymbols);

      if (cachedSnapshots.length > 0) {
        panel.renderAnalyses(cachedSnapshots, storedHistory, 'cached');
      }

      if (historyIsFresh) {
        // No live fetch coming — safe to enrich the cached render with
        // insiders now. This is the only cached-path insider fetch; when a
        // live fetch is about to run we defer insider enrichment until after
        // the live render so we never re-render stale cached snapshots over
        // fresh live data.
        if (cachedSnapshots.length > 0) {
          void this.loadInsiderDataForPanel(panel, targetSymbols, cachedSnapshots, storedHistory, 'cached', generation)
            .catch((error) => console.error('[StockAnalysis] insider fetch failed:', error));
        }
        return;
      }

      const staleSymbols = getMissingOrStaleStockAnalysisSymbols(storedHistory, targetSymbols);
      const staleTargets = targets.filter((target) => staleSymbols.includes(target.symbol));
      const results = await fetchStockAnalysesForTargets(staleTargets);
      if (results.length === 0) {
        if (cachedSnapshots.length === 0) {
          panel.showRetrying('Stock analysis is waiting for eligible watchlist symbols.');
          return;
        }
        // Live fetch returned nothing but we already rendered cachedSnapshots
        // above. Enrich the displayed cached snapshots with insider data so
        // the user still sees the insider section.
        void this.loadInsiderDataForPanel(panel, targetSymbols, cachedSnapshots, storedHistory, 'cached', generation)
          .catch((error) => console.error('[StockAnalysis] insider fetch failed:', error));
        return;
      }
      const nextHistory = mergeStockAnalysisHistory(storedHistory, results);
      // Build a combined view so a partial refetch does not shrink the panel:
      // preserve still-fresh cached snapshots for symbols we did NOT refetch,
      // and use live results for symbols we did. Watchlist order is preserved.
      const resultBySymbol = new Map(results.map((r) => [normalizeStockSymbol(r.symbol), r]));
      const combined: StockAnalysisResult[] = [];
      for (const target of targets) {
        const live = resultBySymbol.get(normalizeStockSymbol(target.symbol));
        if (live) {
          combined.push(live);
          continue;
        }
        const cached = storedHistory[normalizeStockSymbol(target.symbol)]?.[0];
        if (cached?.available) combined.push(cached);
      }
      const snapshotsToRender = combined.length > 0 ? combined : results;
      panel.renderAnalyses(snapshotsToRender, nextHistory, 'live');
      void this.loadInsiderDataForPanel(panel, targetSymbols, snapshotsToRender, nextHistory, 'live', generation)
        .catch((error) => console.error('[StockAnalysis] insider fetch failed:', error));
    } catch (error) {
      console.error('[StockAnalysis] failed:', error);
      try {
        const { fetchStockAnalysisHistory, getLatestStockAnalysisSnapshots } = await import('@/services/stock-analysis-history');
        const cachedHistory = await fetchStockAnalysisHistory().catch(() => ({}));
        const cachedSnapshots = getLatestStockAnalysisSnapshots(cachedHistory);
        if (cachedSnapshots.length > 0) {
          panel.renderAnalyses(cachedSnapshots, cachedHistory, 'cached');
          return;
        }
      } catch (recoveryError) {
        console.warn('[StockAnalysis] cached recovery import failed:', recoveryError);
      }
      panel.showError('Premium stock analysis is temporarily unavailable.');
    }
  }

  private async loadInsiderDataForPanel(
    panel: StockAnalysisPanel,
    symbols: string[],
    snapshotsToReRender: StockAnalysisResult[],
    historyForReRender: StockAnalysisHistory,
    source: 'live' | 'cached',
    generation: number,
  ): Promise<void> {
    const { fetchInsiderTransactions } = await import('@/services/insider-transactions');
    const results = await Promise.allSettled(symbols.map(s => fetchInsiderTransactions(s)));
    // If another loadStockAnalysis invocation has started while this fetch
    // was in flight, drop the result entirely — both setInsiderData and the
    // re-render would clobber the current state.
    if (generation !== this._stockAnalysisGeneration) return;
    for (let i = 0; i < symbols.length; i++) {
      const r = results[i];
      if (r && r.status === 'fulfilled') {
        panel.setInsiderData(symbols[i]!, r.value);
      } else {
        panel.setInsiderData(symbols[i]!, { unavailable: true, symbol: symbols[i]!, totalBuys: 0, totalSells: 0, netValue: 0, transactions: [], fetchedAt: '' });
      }
    }
    // Re-render the panel so the insider section becomes visible now that
    // setInsiderData has populated insiderBySymbol. Guard once more in case
    // something awaited between the setInsiderData calls above.
    if (generation !== this._stockAnalysisGeneration) return;
    panel.renderAnalyses(snapshotsToReRender, historyForReRender, source);
  }

  async loadStockBacktest(): Promise<void> {
    const panel = this.ctx.panels['stock-backtest'] as StockBacktestPanel | undefined;
    if (!panel) return;

    try {
      const { getStockAnalysisTargets } = await import('@/services/stock-analysis');
      const targets = getStockAnalysisTargets();
      const targetSymbols = targets.map((target) => target.symbol);
      const {
        fetchStockBacktestsForTargets,
        fetchStoredStockBacktests,
        getMissingOrStaleStoredStockBacktests,
        hasFreshStoredStockBacktests,
      } = await import('@/services/stock-backtest');
      const stored = await fetchStoredStockBacktests(targets.length);
      if (stored.length > 0) {
        panel.renderBacktests(stored, 'cached');
      }
      if (hasFreshStoredStockBacktests(stored, targetSymbols)) {
        return;
      }

      const staleSymbols = getMissingOrStaleStoredStockBacktests(stored, targetSymbols);
      const staleTargets = targets.filter((target) => staleSymbols.includes(target.symbol));
      const results = await fetchStockBacktestsForTargets(staleTargets);
      if (results.length === 0) {
        if (stored.length === 0) {
          panel.showRetrying('Backtesting is waiting for eligible watchlist symbols.');
        }
        return;
      }
      // Build a combined view so a partial refetch does not shrink the panel:
      // keep still-fresh cached backtests for symbols we did NOT refetch, swap
      // in live results for the ones we did. Watchlist order is preserved.
      const resultBySymbol = new Map(results.map((r) => [normalizeStockSymbol(r.symbol), r]));
      const storedBySymbol = new Map(stored.map((s) => [normalizeStockSymbol(s.symbol), s]));
      const combined: StockBacktestResult[] = [];
      for (const target of targets) {
        const live = resultBySymbol.get(normalizeStockSymbol(target.symbol));
        if (live) {
          combined.push(live);
          continue;
        }
        const cached = storedBySymbol.get(normalizeStockSymbol(target.symbol));
        if (cached) combined.push(cached);
      }
      panel.renderBacktests(combined.length > 0 ? combined : results);
    } catch (error) {
      console.error('[StockBacktest] failed:', error);
      try {
        const { fetchStoredStockBacktests } = await import('@/services/stock-backtest');
        const stored = await fetchStoredStockBacktests().catch(() => []);
        if (stored.length > 0) {
          panel.renderBacktests(stored, 'cached');
          return;
        }
      } catch (recoveryError) {
        console.warn('[StockBacktest] cached recovery import failed:', recoveryError);
      }
      panel.showError('Premium stock backtesting is temporarily unavailable.');
    }
  }

  async loadMarkets(): Promise<void> {
    const generation = this.marketLoadGuard.begin();
    const isCurrent = () => this.marketLoadGuard.isCurrent(generation);
    // Method-scoped so all of loadMarkets' try blocks (stocks/sectors/commodities +
    // crypto/defi/ai/other) see these; market is dynamic-imported off eager main.js (#4571).
    // Guarded: loadMarkets must not reject (the init() watchlist handler calls it
    // unguarded), so a chunk-load failure skips this cycle like the per-block catches do.
    let marketMod: typeof import('@/services/market');
    try {
      marketMod = await import('@/services/market');
    } catch (e) {
      // Persistent failure mode: a stale-deploy chunk 404 would otherwise skip the
      // whole markets/crypto/commodities cycle with no signal. Log so it's traceable,
      // and mirror the downstream failure states before returning.
      console.warn('[DataLoader] market chunk load failed', e);
      if (isCurrent()) {
        this.ctx.statusPanel?.updateApi('Finnhub', { status: 'error' });
        this.ctx.statusPanel?.updateApi('CoinGecko', { status: 'error' });
        (this.ctx.panels['markets'] as MarketPanel | undefined)?.showRetrying(t('common.failedMarketData'));
        (this.ctx.panels['heatmap'] as HeatmapPanel | undefined)?.showRetrying(t('common.failedSectorData'));
        (this.ctx.panels['commodities'] as CommoditiesPanel | undefined)?.showRetrying(t('common.failedCommodities'));
        (this.ctx.panels['energy-complex'] as EnergyComplexPanel | undefined)?.showRetrying(t('common.failedCommodities'));
        (this.ctx.panels['crypto'] as CryptoPanel | undefined)?.showRetrying(t('common.failedCryptoData'));
        (this.ctx.panels['crypto-heatmap'] as CryptoHeatmapPanel | undefined)?.showRetrying(t('common.failedCryptoData'));
        (this.ctx.panels['defi-tokens'] as DefiTokensPanel | undefined)?.showRetrying(t('common.failedCryptoData'));
        (this.ctx.panels['ai-tokens'] as AiTokensPanel | undefined)?.showRetrying(t('common.failedCryptoData'));
        (this.ctx.panels['other-tokens'] as OtherTokensPanel | undefined)?.showRetrying(t('common.failedCryptoData'));
      }
      return;
    }
    const {
      fetchMultipleStocks, fetchCommodityQuotes, fetchPhysicalDivergence, fetchPhysicalPremiums, fetchSectors, warmCommodityCache, warmSectorCache,
      fetchCrypto, getLastCryptoUpdatedAt, fetchCryptoSectors, fetchDefiTokens, fetchAiTokens, fetchOtherTokens,
    } = marketMod;
    try {
      const customEntries = getMarketWatchlistEntries();
      const effectiveSymbols = resolveEffectiveMarketWatchlist(
        STOCK_CATALOG,
        MARKET_SYMBOLS,
        getCatalogSelection(),
        customEntries,
      ).symbols;

      // Hydrate markets from bootstrap (same pattern as sectors) — instant data on page load
      const hydratedMarkets = getHydratedData('marketQuotes') as ListMarketQuotesResponse | undefined;
      let stocksResult: Awaited<ReturnType<typeof fetchMultipleStocks>>;
      const marketsPanel = this.ctx.panels['markets'] as MarketPanel | undefined;
      const hydratedDisclosures = getHydratedData('chinaCorporateDisclosures') as
        ChinaCorporateDisclosureSnapshot | undefined;
      if (hydratedDisclosures !== undefined) {
        marketsPanel?.renderDisclosures(hydratedDisclosures);
      }

      const selectedHydratedQuotes = selectCompleteHydratedMarketQuotes(
        effectiveSymbols,
        hydratedMarkets?.quotes,
      );
      if (selectedHydratedQuotes) {
        const symbolMetaMap = new Map(effectiveSymbols.map((s) => [s.symbol, s]));
        const data = selectedHydratedQuotes.map((q) => ({
          symbol: q.symbol,
          name: symbolMetaMap.get(q.symbol)?.name || q.name,
          display: symbolMetaMap.get(q.symbol)?.display || q.display || q.symbol,
          price: q.price != null ? q.price : null,
          change: q.change ?? null,
          sparkline: q.sparkline?.length > 0 ? q.sparkline : undefined,
        }));
        if (isCurrent()) {
          this.ctx.latestMarkets = data;
          if (data.some(d => d.price !== null)) {
            const parsedAsOf = hydratedMarkets?.asOf ? Date.parse(hydratedMarkets.asOf) : NaN;
            this.ctx.latestMarketsUpdatedAt = Number.isFinite(parsedAsOf) && parsedAsOf > 0 ? parsedAsOf : Date.now();
          }
          marketsPanel?.renderMarkets(data);
        }
        stocksResult = {
          data,
          skipped: hydratedMarkets?.finnhubSkipped || undefined,
          rateLimited: hydratedMarkets?.rateLimited || undefined,
        };
      } else {
        stocksResult = await fetchMultipleStocks(effectiveSymbols, {
          onBatch: (partialStocks) => {
            if (!isCurrent()) return;
            this.ctx.latestMarkets = partialStocks;
            marketsPanel?.renderMarkets(partialStocks);
          },
        });
        if (isCurrent()) {
          this.ctx.latestMarkets = stocksResult.data;
          if (stocksResult.data.some(d => d.price !== null) && stocksResult.observedAt != null) {
            this.ctx.latestMarketsUpdatedAt = stocksResult.observedAt;
          }
          marketsPanel?.renderMarkets(stocksResult.data, stocksResult.rateLimited, stocksResult.unavailableSymbols);
        }
      }

      const stockAvailability = resolveStockMarketAvailability({
        stockCount: stocksResult.data.length,
        finnhubSkipped: stocksResult.skipped,
        rateLimited: stocksResult.rateLimited,
      });

      if (!isCurrent()) {
        // A newer selection/load owns all market writes and any premium reload.
      } else if (stockAvailability.rateLimitError) {
        this.ctx.panels['commodities']?.showError(stockAvailability.rateLimitError);
      } else if (stockAvailability.finnhubStatus) {
        this.ctx.statusPanel?.updateApi('Finnhub', { status: stockAvailability.finnhubStatus });
        if (stockAvailability.marketsConfigError) {
          this.ctx.panels['markets']?.showConfigError(stockAvailability.marketsConfigError);
        }
      }

      // Sector heatmap loading is independent of market rate-limit status.
      // Symbols whose valuation was replayed from the seeder's last-good snapshot
      // rather than fetched this cycle. Without this the panel would present
      // records up to 7 days old as current.
      const readStaleValuationSymbols = (resp: unknown): string[] => {
        const coverage = (resp as { valuationCoverage?: { staleValuationSymbols?: unknown } })?.valuationCoverage;
        const symbols = coverage?.staleValuationSymbols;
        return Array.isArray(symbols) ? symbols.filter((s): s is string => typeof s === 'string') : [];
      };
      const hydratedSectors = getHydratedData('sectors') as (GetSectorSummaryResponse & { valuations?: Record<string, SectorValuation> }) | undefined;
      const heatmapPanel = this.ctx.panels['heatmap'] as HeatmapPanel | undefined;
      const sectorNameMap = new Map(SECTORS.map((s) => [s.symbol, s.name]));
      const toHeatmapItem = (s: { symbol: string; name: string; change: number }) => ({
        symbol: s.symbol,
        name: sectorNameMap.get(s.symbol) ?? s.name,
        change: s.change,
      });
      const toSectorBar = (s: { symbol?: string; name: string; change: number | null }) =>
        s.symbol && Number.isFinite(s.change) ? { symbol: s.symbol, name: s.name, change1d: s.change as number } : null;
      // Defensive: a pre-PR bootstrap payload may have `sectors` but lack the
      // new `valuations` field entirely. Treat that shape as a cache miss and
      // fall through to a live fetch so the valuations tab can populate.
      const hydratedHasValuationsField = hydratedSectors
        ? Object.prototype.hasOwnProperty.call(hydratedSectors, 'valuations')
        : false;
      if (hydratedSectors?.sectors?.length && hydratedHasValuationsField) {
        warmSectorCache(hydratedSectors);
        const items = hydratedSectors.sectors.map(toHeatmapItem);
        const sectorBars = items.map(toSectorBar).filter((s): s is NonNullable<typeof s> => s !== null);
        heatmapPanel?.renderHeatmap(items, sectorBars.length ? sectorBars : undefined);
        heatmapPanel?.updateValuations(
          hydratedSectors.valuations,
          readStaleValuationSymbols(hydratedSectors),
        );
      } else if (heatmapPanel || this.ctx.panelSettings?.heatmap?.enabled) {
        // If hydrated had sectors but no valuations field, render performance
        // tiles immediately so users see heatmap data while the live fetch runs.
        if (hydratedSectors?.sectors?.length) {
          const items = hydratedSectors.sectors.map(toHeatmapItem);
          const sectorBars = items.map(toSectorBar).filter((s): s is NonNullable<typeof s> => s !== null);
          heatmapPanel?.renderHeatmap(items, sectorBars.length ? sectorBars : undefined);
        }
        const sectorsResp = await fetchSectors() as GetSectorSummaryResponse & { valuations?: Record<string, SectorValuation> };
        if (sectorsResp.sectors.length > 0) {
          const items = sectorsResp.sectors.map(toHeatmapItem);
          const sectorBars = items.map(toSectorBar).filter((s): s is NonNullable<typeof s> => s !== null);
          heatmapPanel?.renderHeatmap(items, sectorBars.length ? sectorBars : undefined);
          // Only push valuations when the response actually has the field — a
          // payload without `valuations` must NOT clear prior valuations that
          // may already be rendered from a previous (successful) fetch.
          if (Object.prototype.hasOwnProperty.call(sectorsResp, 'valuations')) {
            heatmapPanel?.updateValuations(
              sectorsResp.valuations,
              readStaleValuationSymbols(sectorsResp),
            );
          }
        } else {
          const heatmapAvailability = resolveSectorHeatmapAvailability({
            sectorCount: sectorsResp.sectors.length,
            finnhubSkipped: stocksResult.skipped,
          });
          if (heatmapAvailability.configError) {
            this.ctx.panels['heatmap']?.showConfigError(heatmapAvailability.configError);
          }
        }
      }

      const commoditiesPanel = this.ctx.panels['commodities'] as CommoditiesPanel | undefined;
      const energyPanel = this.ctx.panels['energy-complex'] as EnergyComplexPanel | undefined;
      const economicCorrelationPanel = this.ctx.panels['economic-correlation'];
      const mapCommodity = (c: MarketData) => ({
        symbol: c.symbol, display: c.display, price: c.price, change: c.change, sparkline: c.sparkline,
        sparklineIntervalSeconds: c.sparklineIntervalSeconds, sparklineStartAt: c.sparklineStartAt,
      });
      const energySymbols = new Set(['CL=F', 'BZ=F', 'NG=F']);
      const filterCommodityTape = (data: MarketData[]) => data.filter((item) => item.symbol !== '^VIX' && !energySymbols.has(item.symbol));
      const filterEnergyTape = (data: MarketData[]) => data.filter((item) => energySymbols.has(item.symbol));

      if (commoditiesPanel || energyPanel || economicCorrelationPanel) {
        // Hydrate commodities from bootstrap (same pattern as sectors/markets)
        const hydratedCommodities = getHydratedData('commodityQuotes') as ListCommodityQuotesResponse | undefined;
        const skipFetch = stockAvailability.skipCommodityFetch;
        let metalsLoaded = skipFetch || !commoditiesPanel;
        let energyLoaded = skipFetch || !energyPanel;
        let correlationCommoditiesLoaded = skipFetch || !economicCorrelationPanel;

        if (!(metalsLoaded && energyLoaded && correlationCommoditiesLoaded) && hydratedCommodities?.quotes?.length) {
          // Warm the circuit-breaker cache so SWR serves stale data if the
          // first scheduled live call fails (bootstrap hydration bypasses the RPC).
          warmCommodityCache(hydratedCommodities);
          const symbolMetaMap = new Map(COMMODITIES.map((s) => [s.symbol, s]));
          const data = hydratedCommodities.quotes.map((q) => ({
            symbol: q.symbol,
            name: symbolMetaMap.get(q.symbol)?.name || q.name,
            display: symbolMetaMap.get(q.symbol)?.display || q.display || q.symbol,
            price: q.price != null ? q.price : null,
            change: q.change ?? null,
            sparkline: q.sparkline?.length > 0 ? q.sparkline : undefined,
            sparklineIntervalSeconds: q.sparklineIntervalSeconds,
            sparklineStartAt: q.sparklineStartAt,
            priceSource: q.priceSource,
            priceBasis: q.priceBasis,
            priceAt: q.priceAt,
          }));
          const commodityMapped = filterCommodityTape(data).map(mapCommodity);
          const energyMapped = filterEnergyTape(data);
          if (isCurrent() && data.some(d => d.price !== null)) {
            this.ctx.latestCommodities = data;
            this.ctx.latestCommoditiesUpdatedAt = Date.now();
            correlationCommoditiesLoaded = true;
          }
          if (commoditiesPanel && commodityMapped.some(d => d.price !== null)) {
            commoditiesPanel.renderCommodities(commodityMapped);
            metalsLoaded = true;
          }
          if (energyMapped.some(d => d.price !== null)) {
            energyPanel?.updateTape(energyMapped);
            energyLoaded = true;
          }
        }

        for (let attempt = 0; attempt < 1 && (!metalsLoaded || !energyLoaded || !correlationCommoditiesLoaded); attempt++) {
          const commoditiesResult = await fetchCommodityQuotes(COMMODITIES, {
            onBatch: (partial) => {
              const commodityMapped = filterCommodityTape(partial).map(mapCommodity);
              const energyMapped = filterEnergyTape(partial);
              if (commoditiesPanel) commoditiesPanel.renderCommodities(commodityMapped);
              energyPanel?.updateTape(energyMapped);
            },
          });
          const commodityMapped = filterCommodityTape(commoditiesResult.data).map(mapCommodity);
          const energyMapped = filterEnergyTape(commoditiesResult.data);
          if (isCurrent() && commoditiesResult.data.some(d => d.price !== null)) {
            this.ctx.latestCommodities = commoditiesResult.data;
            if (commoditiesResult.observedAt != null) {
              this.ctx.latestCommoditiesUpdatedAt = commoditiesResult.observedAt;
            }
            correlationCommoditiesLoaded = true;
          }
          if (commoditiesPanel && commodityMapped.some(d => d.price !== null)) {
            commoditiesPanel.renderCommodities(commodityMapped);
            metalsLoaded = true;
          }
          if (energyMapped.some(d => d.price !== null)) {
            energyPanel?.updateTape(energyMapped);
            energyLoaded = true;
          }
        }
        if (commoditiesPanel && !metalsLoaded) commoditiesPanel.renderCommodities([]);
        if (energyPanel && !energyLoaded) energyPanel.updateTape([]);
      }

      // Physical premiums + divergence index are Pro (#6436/#6448). Skipping
      // the fetch leaves _physicalPremiums empty, which is exactly what
      // _buildTabBar reads to decide whether the Physical tab exists — so a
      // free viewer sees the commodity tape unchanged rather than a tab that
      // opens onto a 401.
      if (commoditiesPanel && hasPremiumAccess()) {
        try {
          const physicalGeneration = this.physicalComparisonLoadGuard.begin();
          await loadPhysicalPremiumComparisonIfNeeded(
            commoditiesPanel,
            () => (
              isCurrent()
              && this.physicalComparisonLoadGuard.isCurrent(physicalGeneration)
              && hasPremiumAccess()
            ),
            fetchPhysicalPremiums,
            fetchPhysicalDivergence,
          );
        } catch {
          // The physical comparison is an optional tab; a failure must not
          // downgrade the existing commodity tape or its provider status.
        }
      }

      // Load ECB FX rates for CommoditiesPanel FX tab
      if (commoditiesPanel) {
        try {
          const { getEcbFxRatesData, toEurSpotRows } = await import('@/services/economic');
          const fxResp = await getEcbFxRatesData();
          if (!fxResp.unavailable && fxResp.rates?.length) {
            // Shared with the FX panel (#6199) so the pair list and its display
            // order live in one place. This tab previously kept a private
            // EUR_FX_ORDER literal; the two would have drifted the moment the
            // seeder published an eighth pair.
            commoditiesPanel.updateFxRates(toEurSpotRows(fxResp.rates));
          }
        } catch {
          // FX tab is optional, ignore failures
        }
      }
    } catch {
      if (isCurrent()) this.ctx.statusPanel?.updateApi('Finnhub', { status: 'error' });
    }

    try {
      const cryptoPanel = this.ctx.panels['crypto'] as CryptoPanel | undefined;
      const crypto = await fetchCrypto();
      if (isCurrent() && crypto.length > 0) {
        this.ctx.latestCrypto = crypto.map((c) => ({
          symbol: c.symbol,
          name: c.name,
          display: c.name || c.symbol,
          price: c.price,
          change: c.change,
          sparkline: c.sparkline,
        }));
        const cryptoUpdatedAt = getLastCryptoUpdatedAt();
        if (cryptoUpdatedAt > 0) this.ctx.latestCryptoUpdatedAt = cryptoUpdatedAt;
      }
      cryptoPanel?.renderCrypto(crypto);
      this.ctx.statusPanel?.updateApi('CoinGecko', { status: crypto.length > 0 ? 'ok' : 'error' });
    } catch {
      this.ctx.statusPanel?.updateApi('CoinGecko', { status: 'error' });
    }

    const cryptoHeatmapPanel = this.ctx.panels['crypto-heatmap'] as CryptoHeatmapPanel | undefined;
    const defiPanel = this.ctx.panels['defi-tokens'] as DefiTokensPanel | undefined;
    const aiPanel = this.ctx.panels['ai-tokens'] as AiTokensPanel | undefined;
    const otherPanel = this.ctx.panels['other-tokens'] as OtherTokensPanel | undefined;

    if (cryptoHeatmapPanel || defiPanel || aiPanel || otherPanel) {
      try {
        const [sectors, defi, ai, other] = await Promise.all([
          cryptoHeatmapPanel ? fetchCryptoSectors() : Promise.resolve([]),
          defiPanel ? fetchDefiTokens() : Promise.resolve([]),
          aiPanel ? fetchAiTokens() : Promise.resolve([]),
          otherPanel ? fetchOtherTokens() : Promise.resolve([]),
        ]);
        cryptoHeatmapPanel?.renderSectors(sectors);
        defiPanel?.renderTokens(defi);
        aiPanel?.renderTokens(ai);
        otherPanel?.renderTokens(other);
      } catch (err) {
        console.warn('[DataLoader] Token panel load failed:', err);
        cryptoHeatmapPanel?.showRetrying(t('common.failedCryptoData'));
        defiPanel?.showRetrying(t('common.failedCryptoData'));
        aiPanel?.showRetrying(t('common.failedCryptoData'));
        otherPanel?.showRetrying(t('common.failedCryptoData'));
      }
    }
  }

  async loadPhysicalPremiumComparison(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    // Pro (#6436/#6448) — mirrors the guard on the bulk market pass above.
    // This is the tab-activation entry point, so without it clicking Physical
    // would re-fire the two gated RPCs for a free user on every open.
    // Free→Pro / Pro→free transitions are handled in App.firePremiumLoaders().
    if (!hasPremiumAccess()) return;
    const panel = this.ctx.panels['commodities'] as CommoditiesPanel | undefined;
    if (!panel) return;
    const generation = this.physicalComparisonLoadGuard.begin();
    const { fetchPhysicalDivergence, fetchPhysicalPremiums } = await import('@/services/market');
    signal?.throwIfAborted();
    await loadPhysicalPremiumComparison(
      panel,
      () => (
        !signal?.aborted
        && this.physicalComparisonLoadGuard.isCurrent(generation)
        && hasPremiumAccess()
      ),
      () => fetchPhysicalPremiums(signal),
      () => fetchPhysicalDivergence(signal),
    );
    signal?.throwIfAborted();
  }

  clearPhysicalPremiumComparison(): void {
    this.physicalComparisonLoadGuard.begin();
    const panel = this.ctx.panels['commodities'] as CommoditiesPanel | undefined;
    panel?.clearPhysicalPremiums();
  }

  async loadDailyMarketBrief(force = false): Promise<void> {
    if (!hasPremiumAccess()) return;
    if (this.ctx.isDestroyed || this.ctx.inFlight.has('dailyMarketBrief')) return;

    this.dailyBriefGeneration++;
    const gen = this.dailyBriefGeneration;
    this.ctx.inFlight.add('dailyMarketBrief');
    let dailyMarketBrief: DailyMarketBriefModule | null = null;
    try {
      const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
      dailyMarketBrief = await getDailyMarketBriefModule();
      // Bound the IndexedDB cache read so a hung persistent-cache layer
      // can't keep the panel on its default Loading state forever — fall
      // through to "build from scratch" instead.
      const cached = await withTimeout(
        dailyMarketBrief.getCachedDailyMarketBrief(timezone),
        3_000,
        'daily-brief-cache-read',
      ).catch(() => null);

      if (cached?.available) {
        this.callPanel('daily-market-brief', 'renderBrief', cached, 'cached');
      }

      if (!force && cached && !dailyMarketBrief.shouldRefreshDailyBrief(cached, timezone)) {
        return;
      }

      if (!cached) {
        this.callPanel('daily-market-brief', 'showLoading', 'Building daily market brief...');
      }

      // Each context collector calls a generated RPC client without its
      // own timeout (`getFearGreedIndex`, `getFredSeriesBatch`); the
      // `try { ... } catch` inside each collector only handles rejections
      // — a hung RPC sits forever and `Promise.allSettled` waits with it.
      // That's the same hang-class this PR was opened to fix; an earlier
      // commit missed these three call sites because they were two layers
      // up from the `summaryProvider` await I was hunting. 8s per
      // collector is generous for an RPC and leaves >36s of the outer
      // 60s budget for the actual LLM call.
      // `_collectSectorContext` is sync (reads only hydrated data) so it
      // needs no wrapping; allSettled accepts non-promises directly.
      const [r0, r1, r2, r3] = await Promise.allSettled([
        withTimeout(this._collectRegimeContext(), 8_000, 'daily-brief-regime-context'),
        withTimeout(this._collectYieldCurveContext(), 8_000, 'daily-brief-yield-context'),
        this._collectSectorContext(),
        withTimeout(this._collectEarningsContext(), 8_000, 'daily-brief-earnings-context'),
      ]);
      const regimeContext = r0.status === 'fulfilled' ? r0.value : undefined;
      const yieldCurveContext = r1.status === 'fulfilled' ? r1.value : undefined;
      const sectorContext = r2.status === 'fulfilled' ? r2.value : undefined;
      const earningsContext = r3.status === 'fulfilled' ? r3.value : undefined;

      // Wall-clock budget on the whole build. The inner summarizer has its
      // own 45s cap (SUMMARIZER_TIMEOUT_MS in daily-market-brief.ts) and
      // falls back to rules-based output, so this outer 60s budget only
      // fires if the rules-based path itself hangs (shouldn't, but defensive
      // — covers e.g. a getDefaultSummarizer() dynamic-import that never
      // resolves). On timeout the existing catch below serves the cached
      // version or shows an error, never letting the panel stay stuck.
      const brief = await withTimeout(
        dailyMarketBrief.buildDailyMarketBrief({
          markets: this.ctx.latestMarkets,
          newsByCategory: this.ctx.newsByCategory,
          timezone,
          regimeContext,
          yieldCurveContext,
          sectorContext,
          earningsContext,
          frameworkAppend: getActiveFrameworkForPanel('daily-market-brief')?.systemPromptAppend,
          newsCategories: SITE_VARIANT === 'commodity'
            ? ['commodity-news', 'gold-silver', 'mining-news', 'energy', 'critical-minerals']
            : SITE_VARIANT === 'energy'
              ? ['live-news', 'energy', 'supply-chain']
              : undefined,
        }),
        60_000,
        'daily-brief-total-build',
      );

      if (this.dailyBriefGeneration !== gen) return;

      if (!brief.available) {
        if (!cached?.available) {
          this.callPanel('daily-market-brief', 'showUnavailable');
        }
        return;
      }

      // Render first, persist after. The previous order `await
      // dailyMarketBrief.cacheDailyMarketBrief(brief); render(brief)` meant a hung
      // IndexedDB / Tauri-Store write blocked the panel from ever
      // displaying the finished brief — the build budget proved nothing
      // by itself. Now: user sees the brief immediately; the cache write
      // runs fire-and-forget with its own 5s budget so a hung backend
      // becomes "no warmup for tomorrow's load" instead of "panel stuck
      // on Building forever."
      this.callPanel('daily-market-brief', 'renderBrief', brief, 'live');
      void withTimeout(
        dailyMarketBrief.cacheDailyMarketBrief(brief),
        5_000,
        'daily-brief-cache-write',
      ).catch((err) => {
        console.warn('[DailyBrief] cache write failed or timed out:', (err as Error).message);
      });
    } catch (error) {
      console.warn('[DailyBrief] Failed to build daily market brief:', error);
      const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
      // Same 3s cap as the upfront cache read above — covers the
      // "build hung AND IndexedDB also degraded" double-failure mode
      // (Greptile #3718 P2): without this guard the recovery path can
      // itself hang, leaving the panel stuck on whatever the previous
      // state was. .catch(() => null) absorbs both the TimeoutError and
      // any persistent-cache read failure into the same null-result
      // branch that the existing showError fallback already handles.
      const cached = dailyMarketBrief
        ? await withTimeout(
          dailyMarketBrief.getCachedDailyMarketBrief(timezone),
          3_000,
          'daily-brief-cache-read-recovery',
        ).catch(() => null)
        : null;
      if (cached?.available) {
        this.callPanel('daily-market-brief', 'renderBrief', cached, 'cached');
        return;
      }
      this.callPanel('daily-market-brief', 'showError', 'Failed to build daily market brief. Retrying later.');
    } finally {
      this.ctx.inFlight.delete('dailyMarketBrief');
    }
  }

  private async _collectRegimeContext(): Promise<RegimeMacroContext | undefined> {
    try {
      const hydrated = getHydratedData('fearGreedIndex') as Record<string, unknown> | undefined;
      if (hydrated && !hydrated.unavailable && Number(hydrated.compositeScore) > 0) {
        const comp = hydrated.composite as Record<string, unknown> | undefined;
        const cats = (hydrated.categories ?? {}) as Record<string, Record<string, unknown>>;
        const hdr = (hydrated.headerMetrics ?? {}) as Record<string, Record<string, unknown> | null>;
        return {
          compositeScore: Number(comp?.score ?? hydrated.compositeScore ?? 0),
          compositeLabel: String(comp?.label ?? hydrated.compositeLabel ?? ''),
          fsiValue: Number(hdr?.fsi?.value ?? 0),
          fsiLabel: String(hdr?.fsi?.label ?? ''),
          vix: Number(hdr?.vix?.value ?? 0),
          hySpread: Number(hdr?.hySpread?.value ?? 0),
          cnnFearGreed: Number(hdr?.cnnFearGreed?.value ?? 0),
          cnnLabel: String(hdr?.cnnFearGreed?.label ?? ''),
          momentum: cats.momentum ? { score: Number(cats.momentum.score ?? 0) } : undefined,
          sentiment: cats.sentiment ? { score: Number(cats.sentiment.score ?? 0) } : undefined,
        };
      }
      const client = new MarketServiceClient(getRpcBaseUrl(), { fetch: (...args: Parameters<typeof fetch>) => globalThis.fetch(...args) });
      const resp = await client.getFearGreedIndex({});
      if (resp.unavailable || resp.compositeScore <= 0) return undefined;
      return {
        compositeScore: resp.compositeScore,
        compositeLabel: resp.compositeLabel,
        fsiValue: resp.fsiValue ?? 0,
        fsiLabel: resp.fsiLabel ?? '',
        vix: resp.vix ?? 0,
        hySpread: resp.hySpread ?? 0,
        cnnFearGreed: resp.cnnFearGreed ?? 0,
        cnnLabel: resp.cnnLabel ?? '',
        momentum: resp.momentum ? { score: resp.momentum.score } : undefined,
        sentiment: resp.sentiment ? { score: resp.sentiment.score } : undefined,
      };
    } catch {
      return undefined;
    }
  }

  private async _collectYieldCurveContext(): Promise<YieldCurveContext | undefined> {
    try {
      const client = new EconomicServiceClient(getRpcBaseUrl(), { fetch: (...args: Parameters<typeof fetch>) => globalThis.fetch(...args) });
      const resp = await client.getFredSeriesBatch({ seriesIds: ['DGS2', 'DGS10', 'DGS30'], limit: 1 });
      const lastVal = (id: string): number => {
        const obs = resp.results[id]?.observations;
        if (!obs?.length) return 0;
        return obs[obs.length - 1]?.value ?? 0;
      };
      const rate2y = lastVal('DGS2');
      const rate10y = lastVal('DGS10');
      const rate30y = lastVal('DGS30');
      if (!rate10y) return undefined;
      const spread2s10s = rate2y > 0 ? Math.round((rate10y - rate2y) * 100) : 0;
      return { inverted: spread2s10s < 0, spread2s10s, rate2y, rate10y, rate30y };
    } catch {
      return undefined;
    }
  }

  private _collectSectorContext(): SectorBriefContext | undefined {
    try {
      const hydratedSectors = getHydratedData('sectors') as GetSectorSummaryResponse | undefined;
      const sectors = hydratedSectors?.sectors;
      if (!sectors?.length) return undefined;
      const sorted = [...sectors].sort((a, b) => b.change - a.change);
      const countPositive = sorted.filter(s => s.change > 0).length;
      const top = sorted[0];
      const worst = sorted[sorted.length - 1];
      if (!top || !worst) return undefined;
      return {
        topName: top.name,
        topChange: top.change,
        worstName: worst.name,
        worstChange: worst.change,
        countPositive,
        total: sorted.length,
      };
    } catch {
      return undefined;
    }
  }

  /** #4922 (c): recent earnings surprises + upcoming density for the brief.
   * RPC-backed (earnings are not bootstrap-hydrated); failures degrade to
   * undefined — the brief simply omits the earnings block. */
  private async _collectEarningsContext(): Promise<import('@/services/daily-market-brief').EarningsBriefContext | undefined> {
    try {
      const client = new MarketServiceClient(getRpcBaseUrl(), { fetch: (...args: Parameters<typeof fetch>) => globalThis.fetch(...args) });
      const today = new Date();
      const past = addLocalDays(today, -7);
      const future = addLocalDays(today, 14);
      const resp = await client.listEarningsCalendar({
        fromDate: localYmd(past),
        toDate: localYmd(future),
      });
      const earnings = resp.earnings ?? [];
      if (resp.unavailable || earnings.length === 0) return undefined;
      const { buildEarningsBriefContext } = await import('@/services/daily-market-brief');
      return buildEarningsBriefContext(earnings, localYmd(today));
    } catch {
      return undefined;
    }
  }

  async loadMarketImplications(): Promise<void> {
    if (!hasPremiumAccess()) return;
    if (this.ctx.isDestroyed || this.ctx.inFlight.has('marketImplications')) return;
    this.ctx.inFlight.add('marketImplications');
    try {
      const data = await fetchMarketImplications(getActiveFrameworkForPanel('market-implications')?.id ?? '');
      if (!data) {
        this.callPanel('market-implications', 'showUnavailable');
        return;
      }
      if (data.degraded || data.cards.length === 0) {
        this.callPanel('market-implications', 'showUnavailable');
        return;
      }
      this.callPanel('market-implications', 'renderImplications', data, 'live');
    } catch {
      this.callPanel('market-implications', 'showUnavailable');
    } finally {
      this.ctx.inFlight.delete('marketImplications');
    }
  }

  // Full 25-candidate pool behind the displayed 15. The late-region path
  // re-ranks this pool so region matches at positions 16-25 can still promote
  // exactly as if the region had resolved before the fetch (#7778).
  private latestPredictionCandidates: import('@/services/prediction').PredictionMarket[] = [];
  private predictionMod: typeof import('@/services/prediction') | null = null;

  async loadPredictions(): Promise<void> {
    // Capture the region at fetch start: a late region arrival re-ranks the
    // kept candidate pool (reprioritizeLateRegionPredictions) instead of
    // letting this stale request overwrite the panel with the old ordering.
    const expectedRegion = this.ctx.resolvedLocation;
    const regionGeneration = this.predictionRegionGuard.begin();
    try {
      const mod = this.predictionMod ??= await import('@/services/prediction');
      const { candidates, displayed } = await mod.fetchPredictionCandidates({ region: expectedRegion });
      if (this.ctx.isDestroyed || !this.predictionRegionGuard.isCurrent(regionGeneration)) return;
      this.commitPredictionResults(displayed, candidates);
      void this.runCorrelationAnalysis();
    } catch (error) {
      if (this.ctx.isDestroyed || !this.predictionRegionGuard.isCurrent(regionGeneration)) return;
      this.ctx.statusPanel?.updateFeed('Polymarket', { status: 'error', errorMessage: String(error) });
      this.ctx.statusPanel?.updateApi('Polymarket', { status: 'error' });
      dataFreshness.recordError('polymarket', String(error));
      dataFreshness.recordError('predictions', String(error));
    }
  }

  /**
   * Re-rank the kept candidate pool after a late region arrival without
   * another network request solely for geolocation (#7778). Same regional
   * match rules and normal relevance order as fetchPredictions.
   *
   * In-flight safety: the generation is bumped only when the re-rank actually
   * commits, so a cold-start load whose result has not arrived yet keeps its
   * result instead of being discarded into an empty panel — the bump then
   * makes that late commit apply the CURRENT region, not the stale one. No
   * eligibility, limit, market-selection, or freshness-schedule changes.
   */
  reprioritizeLateRegionPredictions(region: string): void {
    if (this.ctx.isDestroyed || !region || region === 'global') return;
    const pool = this.latestPredictionCandidates.length > 0
      ? this.latestPredictionCandidates
      : this.ctx.latestPredictions;
    if (pool.length === 0) return;
    const generation = this.predictionRegionGuard.begin();
    if (this.predictionMod) {
      this.commitPredictionResults(this.predictionMod.reprioritizeMarketsForRegion(pool, region, 15), pool);
      return;
    }
    void import('@/services/prediction')
      .then((mod) => {
        this.predictionMod = mod;
        if (this.ctx.isDestroyed || !this.predictionRegionGuard.isCurrent(generation)) return;
        this.commitPredictionResults(mod.reprioritizeMarketsForRegion(pool, region, 15), pool);
      })
      .catch(() => {});
  }

  private commitPredictionResults(
    predictions: import('@/services/prediction').PredictionMarket[],
    candidates?: import('@/services/prediction').PredictionMarket[],
  ): void {
    this.ctx.latestPredictions = predictions;
    if (candidates) this.latestPredictionCandidates = candidates;
    (this.ctx.panels['polymarket'] as PredictionPanel | undefined)?.renderPredictions(predictions);

    this.ctx.statusPanel?.updateFeed('Polymarket', { status: 'ok', itemCount: predictions.length });
    this.ctx.statusPanel?.updateApi('Polymarket', { status: 'ok' });
    dataFreshness.recordUpdate('polymarket', predictions.length);
    dataFreshness.recordUpdate('predictions', predictions.length);
  }

  async loadForecasts(): Promise<void> {
    try {
      const hydrated = await ensureHydrated('forecasts') as { predictions?: import('@/generated/client/worldmonitor/forecast/v1/service_client').Forecast[]; generatedAt?: number } | undefined;
      if (hydrated?.predictions?.length) {
        this.callPanel('forecast', 'updateForecasts', hydrated.predictions, {
          generatedAt: hydrated.generatedAt || 0,
          degraded: false,
          stale: false,
          error: '',
        });
        return;
      }
      // The unfiltered dashboard projection is the same shared seed payload.
      // Keep a public-bootstrap miss from falling through to an origin RPC.
      this.callPanel('forecast', 'updateForecasts', [], {
        generatedAt: hydrated?.generatedAt || 0,
        degraded: false,
        stale: false,
        error: 'forecast_bootstrap_unavailable',
      });
      this.callPanel('forecast', 'showError', t('common.failedToLoad'), () => void this.loadForecasts());
    } catch {
      this.callPanel('forecast', 'updateForecasts', [], {
        generatedAt: 0,
        degraded: false,
        stale: false,
        error: 'forecast_request_failed',
      });
      this.callPanel('forecast', 'showError', t('common.failedToLoad'), () => void this.loadForecasts());
    }
  }

  async loadSimulationOutcome(): Promise<void> {
    try {
      const { fetchSimulationOutcome } = await import('@/services/forecast');
      const json = await fetchSimulationOutcome();
      if (json) this.callPanel('forecast', 'updateSimulation', json);
    } catch { /* silent fail — simulation data is supplementary */ }
  }

  async loadImdCycloneMarine(): Promise<import('@/services/imd-cyclone-marine').ImdMappedProducts> {
    try {
      const { fetchImdCycloneMarine } = await import('@/services/imd-cyclone-marine');
      return await fetchImdCycloneMarine();
    } catch {
      return {
        coverageState: 'unavailable',
        cycloneEvents: [],
        portAlerts: [],
        marineBulletins: [],
        sourceName: 'India Meteorological Department',
        sourceUrl: 'https://mausam.imd.gov.in/responsive/marine_forecast.php',
      };
    }
  }

  async loadNatural(): Promise<void> {
    const geoGeneration = ++this.geoEarthquakeGeneration;
    const [earthquakeResult, eonetResult, imdResult] = await Promise.allSettled([
      import('@/services/earthquakes').then(({ fetchEarthquakes }) => fetchEarthquakes()),
      import('@/services/eonet').then(({ fetchNaturalEvents }) => fetchNaturalEvents(30)),
      this.loadImdCycloneMarine(),
    ]);

    if (this.ctx.isDestroyed || geoGeneration !== this.geoEarthquakeGeneration) return;
    let earthquakes: Earthquake[];
    if (earthquakeResult.status === 'fulfilled') {
      this.receivedEarthquakes = true;
      earthquakes = earthquakeResult.value;
      this.ctx.statusPanel?.updateApi('USGS', { status: 'ok', errorMessage: undefined });
      dataFreshness.recordUpdate('usgs', earthquakes.length);
    } else {
      // Use a saved partial-tier entry only after Seismology has exhausted
      // its own cache. Never seed the breaker or advance the live clock here.
      // Even a successful empty poll supersedes the startup snapshot.
      const cached = this.receivedEarthquakes ? undefined : await readSavedEarthquakes();
      if (this.ctx.isDestroyed || geoGeneration !== this.geoEarthquakeGeneration) return;
      earthquakes = cached ?? [];
      console.warn('[Seismology] Live refresh unavailable, saved earthquakes shown:', earthquakes.length);
      this.ctx.statusPanel?.updateApi('USGS', earthquakes.length
        ? { status: 'warning', errorMessage: 'Showing saved earthquakes' }
        : { status: 'error', errorMessage: 'Seismology unavailable' });
      dataFreshness.recordError('usgs', String(earthquakeResult.reason));
    }
    this.ctx.intelligenceCache.earthquakes = earthquakes;
    this.ctx.map?.setEarthquakes(earthquakes);
    const geoMod = await tryLoadGeoConvergenceModule();
    if (this.ctx.isDestroyed || geoGeneration !== this.geoEarthquakeGeneration) return;
    geoMod?.ingestEarthquakes(earthquakes);
    this.callbacks.refreshOpenCountryTimeline?.();

    const imdEvents = imdResult.status === 'fulfilled' ? imdResult.value.cycloneEvents : [];
    if (eonetResult.status === 'fulfilled') {
      this.ctx.map?.setNaturalEvents([...eonetResult.value, ...imdEvents]);
      this.ctx.statusPanel?.updateFeed('EONET', {
        status: 'ok',
        itemCount: eonetResult.value.length,
      });
      this.ctx.statusPanel?.updateApi('NASA EONET', { status: 'ok' });
    } else {
      this.ctx.map?.setNaturalEvents(imdEvents);
      this.ctx.statusPanel?.updateFeed('EONET', { status: 'error', errorMessage: String(eonetResult.reason) });
      this.ctx.statusPanel?.updateApi('NASA EONET', { status: 'error' });
    }
    if (imdResult.status === 'fulfilled' && imdResult.value.coverageState !== 'disabled') {
      const coverage = imdResult.value.coverageState;
      this.ctx.statusPanel?.updateFeed('IMD', {
        status: coverage === 'ok' ? 'ok' : 'error',
        itemCount: imdEvents.length,
      });
    }

    const hasEarthquakes = (this.ctx.intelligenceCache.earthquakes?.length ?? 0) > 0;
    const hasEonet = eonetResult.status === 'fulfilled' && eonetResult.value.length > 0;
    this.ctx.map?.setLayerReady('natural', hasEarthquakes || hasEonet || imdEvents.length > 0);
  }

  async loadTechEvents(): Promise<void> {
    console.log('[loadTechEvents] Called. SITE_VARIANT:', SITE_VARIANT, 'techEvents layer:', this.ctx.mapLayers.techEvents);
    if (SITE_VARIANT !== 'tech' && !this.ctx.mapLayers.techEvents) {
      console.log('[loadTechEvents] Skipping - not tech variant and layer disabled');
      return;
    }

    try {
      // Try hydrated bootstrap data first (instant, no RPC)
      const hydrated = getHydratedData('techEvents') as { events?: Array<{ id: string; title: string; type: string; location: string; coords?: { lat: number; lng: number; country: string; virtual?: boolean }; startDate: string; endDate: string; url: string }> } | undefined;
      let events = hydrated?.events;

      if (!events?.length) {
        // Fallback: RPC call
        const client = new ResearchServiceClient(getRpcBaseUrl(), { fetch: (...args: Parameters<typeof fetch>) => globalThis.fetch(...args) });
        const data = await client.listTechEvents({
          type: 'conference',
          mappable: true,
          days: 91,
          limit: 200,
        });
        if (!data.success) throw new Error(data.error || 'Unknown error');
        events = data.events;
      }

      const now = new Date();
      const today = localYmd(now);
      const cutoff = localYmd(addLocalDays(now, 90));
      const mapEvents = events.filter(e =>
        e.type === 'conference' && e.coords && !e.coords.virtual &&
        (e.endDate || e.startDate) >= today && e.startDate <= cutoff,
      ).slice(0, 50).map(e => ({
        id: e.id,
        title: e.title,
        location: e.location,
        lat: e.coords?.lat ?? 0,
        lng: e.coords?.lng ?? 0,
        country: e.coords?.country ?? '',
        startDate: e.startDate,
        endDate: e.endDate,
        url: e.url,
        daysUntil: Math.max(0, localCalendarDaysUntil(e.startDate, now)),
      }));

      this.ctx.latestTechEvents = mapEvents;
      this.ctx.map?.setTechEvents(mapEvents);
      this.ctx.map?.setLayerReady('techEvents', mapEvents.length > 0);
      this.ctx.statusPanel?.updateFeed('Tech Events', { status: 'ok', itemCount: mapEvents.length });

      this.updateSearchIndex();
    } catch (error) {
      console.error('[App] Failed to load tech events:', error);
      this.ctx.latestTechEvents = [];
      this.ctx.map?.setTechEvents([]);
      this.ctx.map?.setLayerReady('techEvents', false);
      this.ctx.statusPanel?.updateFeed('Tech Events', { status: 'error', errorMessage: String(error) });
    }
  }

  async loadPipelineRegistries(options: { refresh?: boolean } = {}): Promise<void> {
    try {
      const { ensurePipelineRegistriesHydrated } = await import('@/shared/pipeline-registry-store');
      const registries = await ensurePipelineRegistriesHydrated(options);
      const hasData = Boolean(registries.gas || registries.oil);
      this.ctx.map?.setLayerReady('pipelines', hasData);
      this.ctx.map?.render();
    } catch {
      this.ctx.map?.setLayerReady('pipelines', false);
    }
  }

  async loadStorageFacilities(options: { refresh?: boolean } = {}): Promise<void> {
    try {
      const { ensureStorageFacilityRegistryHydrated } = await import('@/shared/storage-facility-registry-store');
      const { registry } = await ensureStorageFacilityRegistryHydrated(options);
      const hasData = Boolean(registry?.facilities && Object.keys(registry.facilities).length > 0);
      this.ctx.map?.setLayerReady('storageFacilities', hasData);
      this.ctx.map?.render();
    } catch {
      this.ctx.map?.setLayerReady('storageFacilities', false);
    }
  }

  async loadCanadaRoads(): Promise<void> {
    try {
      const [{ fetchCanadaRoads, getCanadaRoadSourceStates }, { isReportableCanadaRoad }] = await Promise.all([
        import('@/services/canada-roads'),
        import('@/services/canada-road-report'),
      ]);
      const records = await fetchCanadaRoads();
      const sourceStates = getCanadaRoadSourceStates();
      const degradedSources = Object.entries(sourceStates)
        .filter(([, state]) => state === 'unavailable' || state === 'malformed')
        .map(([key]) => key);
      this.ctx.map?.setCanadaRoads(records);
      this.ctx.map?.setLayerReady('canadaRoads', records.some(isReportableCanadaRoad));
      this.ctx.statusPanel?.updateFeed('Canada Roads', {
        status: degradedSources.length > 0 ? 'warning' : 'ok',
        itemCount: records.length,
        errorMessage: degradedSources.length > 0
          ? `Partial coverage: ${degradedSources.join(', ')}`
          : undefined,
      });
      // Per source, not one blanket ontario_511. Four feeds union onto this
      // layer, and attributing all of them to Ontario meant an Alberta, Toronto
      // or BC outage either read as an Ontario failure or — for the two with no
      // id at all — never reached the freshness panel. getCanadaRoadSourceStates
      // already knows which one is degraded; this just stops discarding it.
      for (const { key, freshnessId } of CANADA_ROAD_FRESHNESS_IDS) {
        const state = sourceStates[key];
        if (state === 'unavailable' || state === 'malformed') {
          dataFreshness.recordError(freshnessId, `${key}: ${state}`);
        } else {
          dataFreshness.recordUpdate(freshnessId, records.length);
        }
      }
    } catch (error) {
      this.ctx.map?.setLayerReady('canadaRoads', false);
      this.ctx.statusPanel?.updateFeed('Canada Roads', { status: 'error' });
      // The whole fetch failed, so every source is unknown — not just Ontario.
      for (const { freshnessId } of CANADA_ROAD_FRESHNESS_IDS) {
        dataFreshness.recordError(freshnessId, String(error));
      }
    }
  }

  async loadWeatherAlerts(): Promise<void> {
    const [alertsResult, imdResult] = await Promise.allSettled([
      import('@/services/weather').then(({ fetchWeatherAlerts }) => fetchWeatherAlerts()),
      this.loadImdCycloneMarine(),
    ]);
    const nws = alertsResult.status === 'fulfilled' ? alertsResult.value : [];
    const imd = imdResult.status === 'fulfilled' ? imdResult.value : null;
    const imdMarine = imd ? [...imd.portAlerts, ...imd.marineBulletins] : [];
    const merged = [...nws, ...imdMarine];
    if (alertsResult.status === 'rejected' && imdMarine.length === 0) {
      this.ctx.map?.setLayerReady('weather', false);
      this.ctx.statusPanel?.updateFeed('Weather', { status: 'error' });
      dataFreshness.recordError('weather', String(alertsResult.reason));
      return;
    }
    this.ctx.map?.setWeatherAlerts(merged);
    this.ctx.map?.setLayerReady('weather', merged.length > 0);
    this.ctx.statusPanel?.updateFeed('Weather', { status: 'ok', itemCount: merged.length });
    dataFreshness.recordUpdate('weather', merged.length);
  }

  async loadCanadaAlerts(): Promise<void> {
    try {
      const { fetchCanadaAlerts } = await import('@/services/canada-alerts');
      const alerts = await fetchCanadaAlerts();
      this.ctx.map?.setCanadaAlerts(alerts);
      this.ctx.map?.setLayerReady('canadaAlerts', alerts.length > 0);
      this.ctx.statusPanel?.updateFeed('Canada alerts', { status: 'ok', itemCount: alerts.length });
    } catch (error) {
      this.ctx.map?.setLayerReady('canadaAlerts', false);
      this.ctx.statusPanel?.updateFeed('Canada alerts', { status: 'error' });
    }
  }

  private readonly applyOrefAlerts = (data: OrefAlertsResponse): void => {
    if (this.orefDisposed) return;
    this.callPanel('oref-sirens', 'setData', data);
    this.ctx.intelligenceCache.orefAlerts = {
      alertCount: data.alerts?.length ?? 0,
      historyCount24h: data.historyCount24h ?? 0,
    };
    if (data.alerts?.length) {
      const alerts = data.alerts;
      void getBreakingNewsAlertsModule()
        .then((mod) => {
          if (this.orefDisposed || this.ctx.isDestroyed) return;
          mod.ensureBreakingNewsAlertsInitialized?.();
          mod.dispatchOrefBreakingAlert(alerts);
        })
        .catch((err) => {
          console.warn('[Oref] breaking-news-alerts load failed:', err);
        });
    }
  };

  /** Set once loadOrefAlerts has imported it, so destroy() can stop its polling. */
  private orefAlerts: typeof import('@/services/oref-alerts') | null = null;

  async loadOrefAlerts(): Promise<void> {
    if (this.orefDisposed) return;
    try {
      const oref = this.orefAlerts ??= await import('@/services/oref-alerts');
      if (this.orefDisposed) return;
      const { fetchOrefAlerts, startOrefPolling, onOrefAlertsUpdate } = oref;
      this.orefUnsubscribe ??= onOrefAlertsUpdate(this.applyOrefAlerts);
      const data = await fetchOrefAlerts();
      if (this.orefDisposed) return;
      this.applyOrefAlerts(data);
      startOrefPolling();
    } catch (error) {
      if (this.orefDisposed) return;
      console.error('[Intelligence] OREF alerts fetch failed:', error);
      this.callPanel('oref-sirens', 'showError');
    }
  }

  private readonly applyUkraineAlerts = (data: UkraineAlertsResponse): void => {
    if (this.ukraineDisposed) return;
    this.callPanel('ukraine-sirens', 'setData', data);
    this.ctx.intelligenceCache.ukraineAlerts = {
      available: Boolean(data.available),
      alertCount: data.available ? (data.alerts?.length ?? 0) : 0,
    };
  };

  /** Set once loadUkraineAlerts has imported it, so destroy() can stop its polling. */
  private ukraineAlerts: typeof import('@/services/ukraine-alerts') | null = null;

  public stopUkraineAlerts(): void {
    this.ukraineUnsubscribe?.();
    this.ukraineUnsubscribe = null;
    this.ukraineAlerts?.stopUkraineAlertsPolling();
  }

  async loadUkraineAlerts(): Promise<void> {
    if (this.ukraineDisposed) return;
    try {
      const mod = this.ukraineAlerts ??= await import('@/services/ukraine-alerts');
      if (this.ukraineDisposed) return;
      const { fetchUkraineAlerts, startUkraineAlertsPolling, onUkraineAlertsUpdate } = mod;
      this.ukraineUnsubscribe ??= onUkraineAlertsUpdate(this.applyUkraineAlerts);
      const data = await fetchUkraineAlerts();
      if (this.ukraineDisposed) return;
      this.applyUkraineAlerts(data);
      startUkraineAlertsPolling();
    } catch (error) {
      if (this.ukraineDisposed) return;
      console.error('[Intelligence] Ukraine alerts fetch failed:', error);
      this.applyUkraineAlerts({
        available: false,
        unavailableReason: 'fetch_error',
        alerts: [],
        source: '',
        feedTimestampMs: 0,
        fetchedAtMs: Date.now(),
        totalMonitoredOblasts: 24,
      });
    }
  }

  async loadIntelligenceSignals(): Promise<void> {
    const _desktopLocked = isDesktopRuntime() && !hasPremiumAccess();
    const tasks: Promise<void>[] = [];
    let protestsUpdated = false;
    let protestGeneration = 0;

    tasks.push(this.loadOutages(true));

    tasks.push((async () => {
      try {
        const { fetchProtestEvents, getProtestStatus } = await import('@/services/unrest');
        const protestData = await fetchProtestEvents();
        protestsUpdated = true;
        this.ctx.intelligenceCache.protests = protestData;
        this.callbacks.refreshOpenCountryTimeline?.();
        const geoGeneration = ++this.geoProtestGeneration;
        protestGeneration = geoGeneration;
        const geoMod = await tryLoadGeoConvergenceModule();
        if (geoMod && !this.ctx.isDestroyed && geoGeneration === this.geoProtestGeneration) {
          geoMod.ingestProtests(protestData.events);
        }
        await runSignalAggregator(this.ctx.statusPanel, 'protests', (aggregator) => aggregator.ingestProtests(protestData.events));
        const protestCount = protestData.sources.acled + protestData.sources.gdelt;
        if (protestCount > 0) dataFreshness.recordUpdate('acled', protestCount);
        if (protestData.sources.gdelt > 0) dataFreshness.recordUpdate('gdelt', protestData.sources.gdelt);
        if (protestData.sources.gdelt > 0) dataFreshness.recordUpdate('gdelt_doc', protestData.sources.gdelt);
        if (this.ctx.mapLayers.protests) {
          this.ctx.map?.setProtests(protestData.events);
          this.ctx.map?.setLayerReady('protests', protestData.events.length > 0);
          const status = getProtestStatus();
          this.ctx.statusPanel?.updateFeed('Protests', {
            status: 'ok',
            itemCount: protestData.events.length,
            errorMessage: status.acledConfigured === false ? 'ACLED not configured - using GDELT only' : undefined,
          });
        }
      } catch (error) {
        console.error('[Intelligence] Protests fetch failed:', error);
        dataFreshness.recordError('acled', String(error));
      }
    })());

    const conflictModPromise = import('@/services/conflict');
    const conflictsTask = (async () => {
      try {
        const { fetchConflictEvents } = await conflictModPromise;
        const conflictData = await fetchConflictEvents();
        this.ctx.intelligenceCache.conflicts = conflictData.events;
        ingestConflictsForCountryData(conflictData.events);
        this.callbacks.refreshOpenCountryTimeline?.();
        if (conflictData.count > 0) dataFreshness.recordUpdate('acled_conflict', conflictData.count);
        return conflictData.events;
      } catch (error) {
        console.error('[Intelligence] Conflict events fetch failed:', error);
        dataFreshness.recordError('acled_conflict', String(error));
        return [];
      }
    })();
    tasks.push(conflictsTask.then(() => undefined));

    let ucdpReceived = false;
    let ucdpFromCache = false;
    let ucdpSuperseded = false;

    tasks.push((async () => {
      try {
        const [militaryFlights, militaryVessels] = await Promise.all([
          getMilitaryFlightsModule(),
          getMilitaryVesselsModule(),
        ]);
        if (militaryVessels.isMilitaryVesselTrackingConfigured()) {
          militaryVessels.initMilitaryVesselStream();
        }
        const [flightData, vesselData] = await Promise.all([
          militaryFlights.fetchMilitaryFlights(),
          militaryVessels.fetchMilitaryVessels(),
        ]);
        this.ctx.intelligenceCache.military = {
          flights: flightData.flights,
          flightClusters: flightData.clusters,
          vessels: vesselData.vessels,
          vesselClusters: vesselData.clusters,
          flightDataState: flightData.dataState,
          vesselDataState: vesselData.dataState,
          vesselNegativeEvidenceConfirmed: vesselData.negativeEvidenceConfirmed,
          vesselCoverageNotes: vesselData.coverageNotes,
        };
        this.callbacks.refreshOpenCountryMilitary?.();
        this.callbacks.refreshOpenCountryTimeline?.();
        import('@/services/usni-fleet').then(({ fetchUSNIFleetReport }) => fetchUSNIFleetReport()).then((report) => {
          if (report) this.ctx.intelligenceCache.usniFleet = report;
        }).catch(() => {});
        const geoGeneration = ++this.geoMilitaryGeneration;
        const geoMod = await tryLoadGeoConvergenceModule();
        if (geoMod && !this.ctx.isDestroyed && geoGeneration === this.geoMilitaryGeneration) {
          geoMod.ingestFlights(flightData.flights);
          geoMod.ingestVessels(vesselData.vessels);
        }
        await runSignalAggregator(this.ctx.statusPanel, 'military tracks', (aggregator) => {
          aggregator.ingestFlights(flightData.flights);
          aggregator.ingestVessels(vesselData.vessels);
        });
        dataFreshness.recordUpdate('opensky', flightData.flights.length);
        if (this.ctx.mapLayers.military) {
          this.ctx.map?.setMilitaryFlights(flightData.flights, flightData.clusters);
          this.ctx.map?.setMilitaryVessels(vesselData.vessels, vesselData.clusters);
          this.ctx.map?.updateMilitaryForEscalation(flightData.flights, vesselData.vessels);
          const militaryCount = flightData.flights.length + vesselData.vessels.length;
          this.ctx.statusPanel?.updateFeed('Military', {
            status: militaryCount > 0 ? 'ok' : 'warning',
            itemCount: militaryCount,
          });
        }
        if (!(await this.isStillInLearningMode())) {
          await this.runMilitarySurgeAnalysis(flightData.flights);
        }
      } catch (error) {
        // A teardown that races an in-flight military load is a deliberate
        // cancellation, not a real fetch failure — don't pollute freshness.
        if (isFlightRuntimeStoppedError(error) || isVesselRuntimeStoppedError(error)) return;
        console.error('[Intelligence] Military fetch failed:', error);
        dataFreshness.recordError('opensky', String(error));
      }
    })());

    tasks.push((async () => {
      // The bootstrap payload is a dashboard projection (#5300) — 150 rows, not
      // 2,000. The panel is fine with that (it renders 50/tab and takes its
      // counts from the precomputed aggregates), but the map draws every event.
      // When its layer is on, skip the projection so fetchUcdpEvents goes to
      // the RPC and returns the full set. When the layer is off, read via
      // ensureHydrated so 15-min refreshes stay on the CDN-shielded projection
      // URL instead of re-reading the full 1.5 MB key from Redis (#12508).
      const ucdpGeneration = ++this.ucdpLoadGeneration;
      const wantsFullUcdpSet = this.ctx.mapLayers.ucdpEvents;
      const isStale = () => (
        this.ctx.isDestroyed
        || ucdpGeneration !== this.ucdpLoadGeneration
        || (!wantsFullUcdpSet && this.ctx.mapLayers.ucdpEvents)
      );
      try {
        if (wantsFullUcdpSet) {
          // Discard any boot-time projection so disabling the layer hours later
          // cannot roll the panel back to a stale snapshot.
          getHydratedData('ucdpEvents');
        }
        const hydratedUcdp = wantsFullUcdpSet
          ? undefined
          : await ensureHydrated('ucdpEvents') as import('@/services/conflict').HydratedUcdpPayload | undefined;
        if (isStale()) {
          ucdpSuperseded = true;
          return;
        }
        const { fetchUcdpEvents } = await conflictModPromise;
        const result = await fetchUcdpEvents(hydratedUcdp);
        // Drop stale completions so a slow projection refresh cannot overwrite
        // panel or exposure state after a newer load or layer activation.
        if (isStale()) {
          ucdpSuperseded = true;
          return;
        }
        if (!result.success) {
          // listUcdpEvents is a pure Redis-read (gold standard). Retrying returns
          // the same empty result until the Railway seed refreshes the key.
          this.ucdpExposureAvailable = false;
          this.ucdpExposureCached = true;
          dataFreshness.recordError('ucdp_events', 'UCDP events unavailable (retaining prior event state)');
          this.showColdLoadError('ucdp-events');
          return;
        }
        // Keep each source's claims intact, even when ACLED reports an overlapping event.
        const events = result.data;
        this.ucdpExposure = result.exposure;
        this.ucdpExposureAvailable = true;
        this.ucdpExposureCached = result.fromCache;
        ucdpReceived = true;
        ucdpFromCache = result.fromCache;
        const aggregates = result.aggregates;
        (this.ctx.panels['ucdp-events'] as UcdpEventsPanel)?.setEvents(
          events,
          aggregates,
        );
        if (wantsFullUcdpSet && this.ctx.mapLayers.ucdpEvents) {
          this.ctx.map?.setUcdpEvents(events);
        } else if (wantsFullUcdpSet && this.activeUcdpLayerGeneration === ucdpGeneration) {
          // Layer was toggled off before map commit; clear active generation so a
          // re-enable while inFlight is still held queues a fresh layer load.
          this.activeUcdpLayerGeneration = null;
        }
        if (events.length > 0) dataFreshness.recordUpdate('ucdp_events', events.length);
      } catch (error) {
        if (isStale()) {
          ucdpSuperseded = true;
          return;
        }
        this.ucdpExposureAvailable = false;
        this.ucdpExposureCached = true;
        console.error('[Intelligence] UCDP events fetch failed:', error);
        dataFreshness.recordError('ucdp_events', String(error));
      }
    })());

    tasks.push((async () => {
      try {
        const { fetchUnhcrPopulation } = await import('@/services/displacement');
        const unhcrResult = await fetchUnhcrPopulation();
        if (!unhcrResult.ok) {
          dataFreshness.recordError('unhcr', 'UNHCR displacement unavailable (retaining prior displacement state)');
          this.showColdLoadError('displacement');
          return;
        }
        const data = unhcrResult.data;
        this.callPanel('displacement', 'setData', data);
        ingestDisplacementForCountryData(data.countries);
        if (this.ctx.mapLayers.displacement && data.topFlows) {
          this.ctx.map?.setDisplacementFlows(data.topFlows);
        }
        if (data.countries.length > 0) dataFreshness.recordUpdate('unhcr', data.countries.length);
      } catch (error) {
        console.error('[Intelligence] UNHCR displacement fetch failed:', error);
        this.showColdLoadError('displacement');
        dataFreshness.recordError('unhcr', String(error));
      }
    })());

    // Country data needs the UNHCR summary above even when both displacement views are off.
    if (this.ctx.mapLayers.displacement || this.ctx.panelSettings['displacement']?.enabled) {
      tasks.push((async () => {
        try {
          const { fetchInternalDisplacement } = await import('@/services/displacement');
          const internal = await fetchInternalDisplacement();
          if (internal.operations.length === 0) return;
          this.callPanel('displacement', 'setInternalData', internal);
          if (this.ctx.mapLayers.displacement) {
            this.ctx.map?.setInternalDisplacement(internal);
          }
        } catch (error) {
          console.error('[Intelligence] IOM DTM displacement fetch failed:', error);
        }
      })());

      tasks.push((async () => {
        try {
          const { fetchCrossBorderArrivals } = await import('@/services/displacement');
          const crossBorder = await fetchCrossBorderArrivals();
          if (crossBorder.situations.length === 0) return;
          this.callPanel('displacement', 'setCrossBorderData', crossBorder);
          if (this.ctx.mapLayers.displacement) {
            this.ctx.map?.setCrossBorderArrivals(crossBorder);
          }
        } catch (error) {
          console.error('[Intelligence] UNHCR cross-border fetch failed:', error);
        }
      })());
      // About 2.5 MB of IDMC events (250 KB gzipped), so it waits for the same switch.
      tasks.push((async () => {
        try {
          const { fetchDisplacementEvents } = await import('@/services/displacement');
          const events = await fetchDisplacementEvents();
          if (events.points.length === 0 && events.countries.length === 0) return;
          this.callPanel('displacement', 'setEventsData', events);
          if (this.ctx.mapLayers.displacement) {
            this.ctx.map?.setDisplacementEvents(events);
          }
        } catch (error) {
          console.error('[Intelligence] IDMC displacement events fetch failed:', error);
        }
      })());
    }

    tasks.push((async () => {
      try {
        const { fetchClimateAnomalies } = await import('@/services/climate');
        const climateResult = await fetchClimateAnomalies();
        if (!climateResult.ok) {
          dataFreshness.recordError('climate', 'Climate anomalies unavailable (retaining prior climate state)');
          this.showColdLoadError('climate');
          return;
        }
        const anomalies = climateResult.anomalies;
        this.callPanel('climate', 'setAnomalies', anomalies);
        ingestClimateForCountryData(anomalies);
        if (this.ctx.mapLayers.climate) {
          this.ctx.map?.setClimateAnomalies(anomalies);
        }
        if (anomalies.length > 0) dataFreshness.recordUpdate('climate', anomalies.length);
      } catch (error) {
        console.error('[Intelligence] Climate anomalies fetch failed:', error);
        this.showColdLoadError('climate');
        dataFreshness.recordError('climate', String(error));
      }
    })());

    // Security advisories
    tasks.push(this.loadSecurityAdvisories());

    // Telegram Intel (premium-locked on desktop without API key)
    if (!_desktopLocked) {
      tasks.push(this.loadTelegramIntel());
    }

    if (!_desktopLocked) {
      tasks.push(this.loadXIntel());
    }

    // OREF sirens (premium-locked on desktop without API key)
    if (!_desktopLocked) {
      tasks.push(this.loadOrefAlerts());
    }

    // Ukraine sirens (opt-in panel; only poll when enabled)
    if (!_desktopLocked && this.ctx.panelSettings['ukraine-sirens']?.enabled) {
      tasks.push(this.loadUkraineAlerts());
    }

    // GPS/GNSS jamming (cloud-only — seeded by Wingbits API via fetch-gpsjam.mjs)
    if (!isDesktopRuntime()) {
      tasks.push((async () => {
        try {
          const { fetchGpsInterference } = await import('@/services/gps-interference');
          const data = await fetchGpsInterference();
          if (!data) {
            this.ctx.intelligenceCache.gpsJamming = [];
            ingestGpsJammingForCountryData([]);
            this.ctx.map?.setLayerReady('gpsJamming', false);
            return;
          }
          this.ctx.intelligenceCache.gpsJamming = data.hexes;
          ingestGpsJammingForCountryData(data.hexes);
          if (this.ctx.mapLayers.gpsJamming) {
            await this.ctx.map?.setGpsJamming(data.hexes);
            this.ctx.map?.setLayerReady('gpsJamming', data.hexes.length > 0);
          }
          this.ctx.statusPanel?.updateFeed('GPS Jam', { status: 'ok', itemCount: data.hexes.length });
          dataFreshness.recordUpdate('gpsjam', data.hexes.length);
        } catch (error) {
          this.ctx.map?.setLayerReady('gpsJamming', false);
          this.ctx.statusPanel?.updateFeed('GPS Jam', { status: 'error' });
          dataFreshness.recordError('gpsjam', String(error));
        }
      })());
    }

    await Promise.allSettled(tasks);

    const hasIndependentUnrestUpdate = protestsUpdated && protestGeneration === this.geoProtestGeneration;
    if (!this.ctx.isDestroyed && (!ucdpSuperseded || hasIndependentUnrestUpdate)) {
      try {
        const { protests } = this.ctx.intelligenceCache;
        const ucdpInput = this.ucdpExposure;
        const effectiveUcdpReceived = ucdpSuperseded ? this.ucdpExposureAvailable : ucdpReceived;
        const effectiveUcdpFromCache = ucdpSuperseded ? this.ucdpExposureCached : ucdpFromCache;
        const perSourceLimit = 10;
        // Older UCDP snapshots have no precision field. Keep their usable points
        // visible as pending; unrest still requires confirmed provider precision.
        const { addExposureCoverage, enrichEventsWithExposure, ucdpExposureEvents } = await import('@/services/population-exposure');
        const ucdpEvents = ucdpExposureEvents(ucdpInput?.events ?? []);
        const unrestEvents = (protests?.events ?? []).map(e => ({
          id: e.id, lat: e.lat, lon: e.lon, type: 'conflict',
          name: e.city ? `${e.city}, ${e.country}` : e.title,
          country: e.country, hasPreciseLocation: e.hasPreciseLocation,
        }));
        const ucdp = enrichEventsWithExposure(ucdpEvents, perSourceLimit, true);
        const unrest = enrichEventsWithExposure(unrestEvents, perSourceLimit);
        const exposures = [...unrest.exposures, ...ucdp.exposures]
          .sort((a, b) => b.exposedPopulation - a.exposedPopulation);
        const ucdpCoverage = ucdpInput?.source === 'full-feed' ? ucdp.coverage : ucdpInput?.coverage;
        const coverage = ucdpCoverage
          ? (protests ? addExposureCoverage(unrest.coverage, ucdpCoverage) : ucdpCoverage)
          : (protests ? { ...unrest.coverage, ucdpPending: true } : undefined);
        if (exposures.length === 0 && (!protests || !ucdpInput)) {
          this.callPanel('population-exposure', 'showError', t('common.unavailable'));
        } else {
          const hasCachedUcdp = ucdp.exposures.length > 0 && (!effectiveUcdpReceived || effectiveUcdpFromCache);
          this.callPanel('population-exposure', 'setExposures', exposures, hasCachedUcdp, coverage, {
            unrest: unrestEvents, ucdp: ucdpEvents, ucdpIsProjection: ucdpInput?.source !== 'full-feed',
          });
        }
        if (!protestsUpdated || !effectiveUcdpReceived) {
          dataFreshness.recordError('worldpop', 'Exposure source data unavailable');
        } else if (!effectiveUcdpFromCache) {
          dataFreshness.recordUpdate('worldpop', exposures.length);
        }
      } catch (error) {
        console.error('[Intelligence] Population exposure fetch failed:', error);
        this.callPanel('population-exposure', 'showError');
        dataFreshness.recordError('worldpop', String(error));
      }
    }

    await this.ensureCachedRiskScoresMod();
    this.refreshCiiAndBrief();
    console.log('[Intelligence] All signals loaded; canonical CII state refreshed');
  }

  /**
   * Feed the Internet Disruptions panel: outages now, then traffic anomalies and
   * DDoS summaries as they arrive. Every write goes through callPanel, which
   * queues for a lazily mounted panel that is still a deferred shell; a direct
   * `ctx.panels[key]?.set...()` is silently dropped there.
   */
  private deliverOutagesToPanel(outages: InternetOutage[]): void {
    if (this.ctx.isDestroyed) return;
    this.callPanel('internet-disruptions', 'setOutages', outages);
    // Deliveries can overlap (hydration pass, map layer, refresh). Only the
    // newest one commits, so an older request that fails into the breaker's
    // empty fallback cannot overwrite a newer success. After teardown nothing
    // commits: callPanel would queue into the shared pendingCalls map.
    const generation = ++this.outageAuxGeneration;
    fetchTrafficAnomalies().then(r => {
      if (this.ctx.isDestroyed || generation !== this.outageAuxGeneration) return;
      this.ctx.map?.setTrafficAnomalies(r.anomalies);
      this.callPanel('internet-disruptions', 'setAnomalies', r.anomalies);
    }).catch(() => {});
    // Connectivity is panel-only here. Keep hidden mounted panels current for reopening.
    if (this.ctx.panelSettings?.['internet-disruptions']?.enabled || this.ctx.panels['internet-disruptions']) {
      fetchInternetConnectivity().then(r => {
        if (this.ctx.isDestroyed || generation !== this.outageAuxGeneration) return;
        this.callPanel('internet-disruptions', 'setConnectivity', r);
      }).catch(() => {});
    }
    this.deliverDdosAttacks(true);
  }

  /**
   * Fetch the Cloudflare Radar DDoS summary for the map and, when asked, the
   * Internet Disruptions panel. Overlapping callers (the outages and
   * cyberThreats layers) share one request; a caller that wants the panel while
   * a map-only request is in flight still gets it, because the pending flag is
   * read after the await.
   */
  private deliverDdosAttacks(includePanel: boolean): void {
    if (this.ctx.isDestroyed) return;
    if (includePanel) this.ddosPanelDeliveryPending = true;
    if (this.ddosInFlight) return;
    let req: Promise<void> | null = null;
    req = (async () => {
      try {
        const r = await fetchDdosAttacks();
        if (this.ctx.isDestroyed) return;
        const deliverPanel = this.ddosPanelDeliveryPending;
        this.ddosPanelDeliveryPending = false;
        this.ddosInFlight = null;
        const l3 = r.topTargetLocations ?? [];
        const l7 = r.topLayer7TargetLocations ?? [];
        this.ddosMapTargetCount = l3.length + l7.length;
        this.ctx.map?.setDdosLocations(l3, l7);
        if (this.ctx.mapLayers.cyberThreats) this.syncCyberLayerReady();
        if (deliverPanel) this.callPanel('internet-disruptions', 'setDdos', r);
      } catch {
        // Ignore; breaker handles fallback and logging.
      } finally {
        if (this.ddosInFlight === req) this.ddosInFlight = null;
      }
    })();
    this.ddosInFlight = req;
  }

  /**
   * The cyberThreats layer has data when either the IOC feed or the DDoS
   * target list has rows. While the IOC request is in flight this does
   * nothing, so the layer keeps its loading state until that request settles.
   */
  private syncCyberLayerReady(): void {
    if (!CYBER_LAYER_ENABLED || this.cyberThreatsInFlight) return;
    const hasData = (this.ctx.cyberThreatsCache?.length ?? 0) > 0 || this.ddosMapTargetCount > 0;
    this.ctx.map?.setLayerReady('cyberThreats', hasData);
  }

  async loadOutages(intelligenceRefresh = false): Promise<void> {
    try {
      const cached = intelligenceRefresh ? undefined : this.ctx.intelligenceCache.outages;
      const outages = cached ?? await fetchInternetOutages();
      if (this.ctx.isDestroyed) return;
      const unavailable = !cached && getOutagesDataState().mode === 'unavailable' && isOutagesConfigured() !== false;
      if (!intelligenceRefresh || this.ctx.mapLayers.outages) {
        this.ctx.map?.setOutages(outages);
        this.ctx.map?.setLayerReady('outages', outages.length > 0);
        this.ctx.statusPanel?.updateFeed('NetBlocks', {
          status: unavailable ? (outages.length ? 'warning' : 'error') : 'ok', itemCount: outages.length,
        });
      }
      if (!cached) {
        // A saved fallback must not become a fresh read on the next layer toggle.
        if (unavailable) {
          delete this.ctx.intelligenceCache.outages;
          dataFreshness.recordError('outages', 'Internet outage refresh unavailable');
        } else {
          this.ctx.intelligenceCache.outages = outages;
          dataFreshness.recordUpdate('outages', outages.length);
        }
        if (!unavailable || outages.length) {
          await runSignalAggregator(this.ctx.statusPanel, 'outages', (aggregator) => aggregator.ingestOutages(outages));
        }
      }
      this.deliverOutagesToPanel(outages);
    } catch (error) {
      if (this.ctx.isDestroyed) return;
      this.callPanel('internet-disruptions', 'showError');
      this.ctx.map?.setLayerReady('outages', false);
      this.ctx.statusPanel?.updateFeed('NetBlocks', { status: 'error' });
      dataFreshness.recordError('outages', String(error));
    }
  }

  async loadCyberThreats(): Promise<void> {
    if (this.ctx.isDestroyed) return;
    if (!CYBER_LAYER_ENABLED) {
      this.ctx.mapLayers.cyberThreats = false;
      this.ctx.map?.setLayerReady('cyberThreats', false);
      return;
    }

    // DDoS targets come from Cloudflare Radar independently of the cyber IOC feed.
    this.deliverDdosAttacks(false);

    if (this.ctx.cyberThreatsCache) {
      this.ctx.map?.setCyberThreats(this.ctx.cyberThreatsCache);
      this.syncCyberLayerReady();
      this.ctx.statusPanel?.updateFeed('Cyber Threats', { status: 'ok', itemCount: this.ctx.cyberThreatsCache.length });
      return;
    }

    if (this.cyberThreatsInFlight) return this.cyberThreatsInFlight;

    let req: Promise<void> | null = null;
    req = (async () => {
      try {
        const { fetchCyberThreats } = await import('@/services/cyber');
        const threats = await fetchCyberThreats({ limit: 500, days: 14 });
        if (this.ctx.isDestroyed) return;
        this.ctx.cyberThreatsCache = threats;
        this.ctx.map?.setCyberThreats(threats);
        if (this.cyberThreatsInFlight === req) this.cyberThreatsInFlight = null;
        this.syncCyberLayerReady();
        this.ctx.statusPanel?.updateFeed('Cyber Threats', { status: 'ok', itemCount: threats.length });
        this.ctx.statusPanel?.updateApi('Cyber Threats API', { status: 'ok' });
        dataFreshness.recordUpdate('cyber_threats', threats.length);
      } catch (error) {
        if (this.ctx.isDestroyed) return;
        if (this.cyberThreatsInFlight === req) this.cyberThreatsInFlight = null;
        this.syncCyberLayerReady();
        this.ctx.statusPanel?.updateFeed('Cyber Threats', { status: 'error', errorMessage: String(error) });
        this.ctx.statusPanel?.updateApi('Cyber Threats API', { status: 'error' });
        dataFreshness.recordError('cyber_threats', String(error));
      } finally {
        if (this.cyberThreatsInFlight === req) this.cyberThreatsInFlight = null;
      }
    })();
    this.cyberThreatsInFlight = req;
    return req;
  }

  async loadIranEvents(): Promise<void> {
    if (!IRAN_ATTACKS_ENABLED) {
      this.ctx.map?.setLayerReady('iranAttacks', false);
      return;
    }
    try {
      const { fetchIranEvents } = await import('@/services/conflict');
      const events = await fetchIranEvents();
      this.ctx.intelligenceCache.iranEvents = events;
      this.callbacks.refreshOpenCountryTimeline?.();
      this.ctx.map?.setIranEvents(events);
      this.ctx.map?.setLayerReady('iranAttacks', events.length > 0);
      const coerced = events.map(e => ({ ...e, timestamp: Number(e.timestamp) || 0 }));
      await runSignalAggregator(this.ctx.statusPanel, 'iran conflict events', (aggregator) => aggregator.ingestConflictEvents(coerced));
    } catch {
      this.ctx.map?.setLayerReady('iranAttacks', false);
    }
  }

  async loadAisSignals(): Promise<void> {
    try {
      const { disruptions, density } = await fetchAisSignals();
      const aisStatus = getAisStatus();
      console.log('[Ships] Events:', { disruptions: disruptions.length, density: density.length, vessels: aisStatus.vessels });
      this.ctx.map?.setAisData(disruptions, density);
      this.ctx.intelligenceCache.aisDisruptions = disruptions;
      await runSignalAggregator(this.ctx.statusPanel, 'AIS disruptions', (aggregator) => aggregator.ingestAisDisruptions(disruptions));

      const hasData = disruptions.length > 0 || density.length > 0;
      this.ctx.map?.setLayerReady('ais', hasData);

      const shippingCount = disruptions.length + density.length;
      const shippingStatus = shippingCount > 0 ? 'ok' : (aisStatus.connected ? 'warning' : 'error');
      this.ctx.statusPanel?.updateFeed('Shipping', {
        status: shippingStatus,
        itemCount: shippingCount,
        errorMessage: !aisStatus.connected && shippingCount === 0 ? 'AIS snapshot unavailable' : undefined,
      });
      this.ctx.statusPanel?.updateApi('AISStream', {
        status: aisStatus.connected ? 'ok' : 'warning',
      });
      if (hasData) {
        dataFreshness.recordUpdate('ais', shippingCount);
      }
    } catch (error) {
      this.ctx.map?.setLayerReady('ais', false);
      this.ctx.statusPanel?.updateFeed('Shipping', { status: 'error', errorMessage: String(error) });
      this.ctx.statusPanel?.updateApi('AISStream', { status: 'error' });
      dataFreshness.recordError('ais', String(error));
    }
  }

  async loadUkmtoIncidents(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return;
    if (SITE_VARIANT !== 'full' && !this.ctx.panelSettings['ukmto-incidents']?.enabled) return;
    let snapshot;
    try {
      const { fetchUkmtoIncidents } = await import('@/services/ukmto-incidents');
      snapshot = await fetchUkmtoIncidents(signal);
    } catch (error) {
      if (signal?.aborted || (error instanceof DOMException && error.name === 'AbortError')) return;
      throw error;
    }
    if (this.ctx.isDestroyed || signal?.aborted) return;
    this.callPanel('ukmto-incidents', 'setData', snapshot);
    this.ctx.map?.setUkmtoSnapshot(snapshot);
  }

  waitForAisData(): void {
    const maxAttempts = 30;
    let attempts = 0;

    const checkData = () => {
      if (this.ctx.isDestroyed) return;
      attempts++;
      const status = getAisStatus();

      if (status.vessels > 0 || status.connected) {
        this.loadAisSignals();
        this.ctx.map?.setLayerLoading('ais', false);
        return;
      }

      if (attempts >= maxAttempts) {
        this.ctx.map?.setLayerLoading('ais', false);
        this.ctx.map?.setLayerReady('ais', false);
        this.ctx.statusPanel?.updateFeed('Shipping', {
          status: 'error',
          errorMessage: 'Connection timeout'
        });
        return;
      }

      setTimeout(checkData, 1000);
    };

    checkData();
  }

  async loadCableActivity(): Promise<void> {
    try {
      const { fetchCableActivity } = await import('@/services/cable-activity');
      const activity = await fetchCableActivity();
      this.ctx.map?.setCableActivity(activity.advisories, activity.repairShips);
      const itemCount = activity.advisories.length + activity.repairShips.length;
      this.ctx.statusPanel?.updateFeed('CableOps', { status: activity.dataAvailable ? 'ok' : 'error', itemCount });
    } catch {
      this.ctx.statusPanel?.updateFeed('CableOps', { status: 'error' });
    }
  }

  private cableHealthExpiry?: ReturnType<typeof setTimeout>;

  private async loadCableHealthGuarded(): Promise<void> {
    if (this.ctx.isDestroyed || this.ctx.inFlight.has('cableHealth')) return;
    this.ctx.inFlight.add('cableHealth');
    try {
      await this.loadCableHealth();
    } finally {
      this.ctx.inFlight.delete('cableHealth');
    }
  }

  async loadCableHealth(): Promise<void> {
    try {
      const { fetchCableHealth, CABLE_HEALTH_MAX_AGE_MS } = await import('@/services/cable-health');
      const healthData = await fetchCableHealth();
      if (this.ctx.isDestroyed) return;
      clearTimeout(this.cableHealthExpiry);
      const remaining = Date.parse(healthData.generatedAt) + CABLE_HEALTH_MAX_AGE_MS - Date.now();
      this.cableHealthExpiry = setTimeout(() => {
        if (this.ctx.isDestroyed) return;
        this.ctx.map?.setCableHealth({});
        this.ctx.statusPanel?.updateFeed('CableHealth', { status: 'error', itemCount: 0 });
        if (this.ctx.mapLayers.cables) void this.loadCableHealthGuarded();
      }, remaining);
      this.ctx.map?.setCableHealth(healthData.cables);
      const cableIds = Object.keys(healthData.cables);
      const faultCount = cableIds.filter((id) => healthData.cables[id]?.status === 'fault').length;
      const degradedCount = cableIds.filter((id) => healthData.cables[id]?.status === 'degraded').length;
      this.ctx.statusPanel?.updateFeed('CableHealth', { status: 'ok', itemCount: faultCount + degradedCount });
    } catch {
      this.ctx.map?.setCableHealth({});
      this.ctx.statusPanel?.updateFeed('CableHealth', { status: 'error' });
    }
  }

  async loadProtests(): Promise<void> {
    try {
      const { fetchProtestEvents, getProtestStatus } = await import('@/services/unrest');
      if (this.ctx.intelligenceCache.protests) {
        const protestData = this.ctx.intelligenceCache.protests;
        this.ctx.map?.setProtests(protestData.events);
        this.ctx.map?.setLayerReady('protests', protestData.events.length > 0);
        const status = getProtestStatus();
        this.ctx.statusPanel?.updateFeed('Protests', {
          status: 'ok',
          itemCount: protestData.events.length,
          errorMessage: status.acledConfigured === false ? 'ACLED not configured - using GDELT only' : undefined,
        });
        if (status.acledConfigured === true) {
          this.ctx.statusPanel?.updateApi('ACLED', { status: 'ok' });
        } else if (status.acledConfigured === null) {
          this.ctx.statusPanel?.updateApi('ACLED', { status: 'warning' });
        }
        this.ctx.statusPanel?.updateApi('GDELT Doc', { status: 'ok' });
        if (protestData.sources.gdelt > 0) dataFreshness.recordUpdate('gdelt_doc', protestData.sources.gdelt);
        return;
      }
      const protestData = await fetchProtestEvents();
      this.ctx.intelligenceCache.protests = protestData;
      this.callbacks.refreshOpenCountryTimeline?.();
      this.ctx.map?.setProtests(protestData.events);
      this.ctx.map?.setLayerReady('protests', protestData.events.length > 0);
      const geoGeneration = ++this.geoProtestGeneration;
      const geoMod = await tryLoadGeoConvergenceModule();
      if (geoMod && !this.ctx.isDestroyed && geoGeneration === this.geoProtestGeneration) {
        geoMod.ingestProtests(protestData.events);
      }
      await runSignalAggregator(this.ctx.statusPanel, 'protests', (aggregator) => aggregator.ingestProtests(protestData.events));
      const protestCount = protestData.sources.acled + protestData.sources.gdelt;
      if (protestCount > 0) dataFreshness.recordUpdate('acled', protestCount);
      if (protestData.sources.gdelt > 0) dataFreshness.recordUpdate('gdelt', protestData.sources.gdelt);
      if (protestData.sources.gdelt > 0) dataFreshness.recordUpdate('gdelt_doc', protestData.sources.gdelt);
      const status = getProtestStatus();
      this.ctx.statusPanel?.updateFeed('Protests', {
        status: 'ok',
        itemCount: protestData.events.length,
        errorMessage: status.acledConfigured === false ? 'ACLED not configured - using GDELT only' : undefined,
      });
      if (status.acledConfigured === true) {
        this.ctx.statusPanel?.updateApi('ACLED', { status: 'ok' });
      } else if (status.acledConfigured === null) {
        this.ctx.statusPanel?.updateApi('ACLED', { status: 'warning' });
      }
      this.ctx.statusPanel?.updateApi('GDELT Doc', { status: 'ok' });
    } catch (error) {
      this.ctx.map?.setLayerReady('protests', false);
      this.ctx.statusPanel?.updateFeed('Protests', { status: 'error', errorMessage: String(error) });
      this.ctx.statusPanel?.updateApi('ACLED', { status: 'error' });
      this.ctx.statusPanel?.updateApi('GDELT Doc', { status: 'error' });
      dataFreshness.recordError('gdelt_doc', String(error));
    }
  }

  private lastWebcamBbox: { w: number; s: number; e: number; n: number; zoom: number } | null = null;
  private lastWebcamFetchAt = 0;

  async loadWebcams(): Promise<void> {
    // The satellite pass lookup has the map on its point; the webcams already drawn stay.
    if (!this.ctx.map || holdsViewportRequests()) return;
    try {
      const map = this.ctx.map;
      const zoom = Math.max(2, map.getState().zoom ?? 3);

      const now = Date.now();
      if (now - this.lastWebcamFetchAt < 1000) return;

      const bboxStr = map.getBbox();
      const parts = bboxStr ? bboxStr.split(',').map(Number) : [-180, -90, 180, 90];
      const w = parts[0] ?? -180;
      const s = parts[1] ?? -90;
      const e = parts[2] ?? 180;
      const n = parts[3] ?? 90;

      if (this.lastWebcamBbox && this.lastWebcamBbox.zoom === zoom) {
        const prev = this.lastWebcamBbox;
        const overlapW = Math.max(0, Math.min(prev.e, e) - Math.max(prev.w, w));
        const overlapH = Math.max(0, Math.min(prev.n, n) - Math.max(prev.s, s));
        const overlapArea = overlapW * overlapH;
        const currentArea = Math.max(0.001, (e - w) * (n - s));
        if (overlapArea / currentArea > 0.8) return;
      }

      this.lastWebcamFetchAt = now;
      this.lastWebcamBbox = { w, s, e, n, zoom };

      const { fetchWebcams } = await import('@/services/webcams');
      const result = await fetchWebcams(zoom, { w, s, e, n });

      const allMarkers = [...result.webcams, ...result.clusters];
      map.setWebcams(allMarkers);
      map.setLayerReady('webcams', allMarkers.length > 0);
    } catch (err) {
      console.warn('[data-loader] webcams failed:', err);
      this.ctx.map?.setLayerReady('webcams', false);
    }
  }

  async loadFlightDelays(): Promise<void> {
    try {
      const { fetchFlightDelays } = await import('@/services/aviation');
      const delays = await fetchFlightDelays();
      this.ctx.map?.setFlightDelays(delays);
      this.ctx.map?.setLayerReady('flights', delays.length > 0);
      this.ctx.intelligenceCache.flightDelays = delays;
      this.ctx.statusPanel?.updateFeed('Flights', {
        status: 'ok',
        itemCount: delays.length,
      });
      this.ctx.statusPanel?.updateApi('FAA', { status: 'ok' });
    } catch (error) {
      this.ctx.map?.setLayerReady('flights', false);
      this.ctx.statusPanel?.updateFeed('Flights', { status: 'error', errorMessage: String(error) });
      this.ctx.statusPanel?.updateApi('FAA', { status: 'error' });
    }
  }

  async loadMilitary(): Promise<void> {
    if (this.ctx.intelligenceCache.military) {
      const { flights, flightClusters, vessels, vesselClusters } = this.ctx.intelligenceCache.military;
      this.ctx.map?.setMilitaryFlights(flights, flightClusters);
      this.ctx.map?.setMilitaryVessels(vessels, vesselClusters);
      this.ctx.map?.updateMilitaryForEscalation(flights, vessels);
      this.loadCachedPosturesForBanner();
      const hasData = flights.length > 0 || vessels.length > 0;
      this.ctx.map?.setLayerReady('military', hasData);
      const militaryCount = flights.length + vessels.length;
      this.ctx.statusPanel?.updateFeed('Military', {
        status: militaryCount > 0 ? 'ok' : 'warning',
        itemCount: militaryCount,
        errorMessage: militaryCount === 0 ? 'No military activity in view' : undefined,
      });
      this.ctx.statusPanel?.updateApi('OpenSky', { status: 'ok' });
      return;
    }
    try {
      const [militaryFlights, militaryVessels] = await Promise.all([
        getMilitaryFlightsModule(),
        getMilitaryVesselsModule(),
      ]);
      if (militaryVessels.isMilitaryVesselTrackingConfigured()) {
        militaryVessels.initMilitaryVesselStream();
      }
      const [flightData, vesselData] = await Promise.all([
        militaryFlights.fetchMilitaryFlights(),
        militaryVessels.fetchMilitaryVessels(),
      ]);
      this.ctx.intelligenceCache.military = {
        flights: flightData.flights,
        flightClusters: flightData.clusters,
        vessels: vesselData.vessels,
        vesselClusters: vesselData.clusters,
        flightDataState: flightData.dataState,
        vesselDataState: vesselData.dataState,
        vesselNegativeEvidenceConfirmed: vesselData.negativeEvidenceConfirmed,
        vesselCoverageNotes: vesselData.coverageNotes,
      };
      this.callbacks.refreshOpenCountryMilitary?.();
      this.callbacks.refreshOpenCountryTimeline?.();
      import('@/services/usni-fleet').then(({ fetchUSNIFleetReport }) => fetchUSNIFleetReport()).then((report) => {
        if (report) this.ctx.intelligenceCache.usniFleet = report;
      }).catch(() => {});
      this.ctx.map?.setMilitaryFlights(flightData.flights, flightData.clusters);
      this.ctx.map?.setMilitaryVessels(vesselData.vessels, vesselData.clusters);
      const geoGeneration = ++this.geoMilitaryGeneration;
      const geoMod = await tryLoadGeoConvergenceModule();
      if (geoMod && !this.ctx.isDestroyed && geoGeneration === this.geoMilitaryGeneration) {
        geoMod.ingestFlights(flightData.flights);
        geoMod.ingestVessels(vesselData.vessels);
      }
      await runSignalAggregator(this.ctx.statusPanel, 'military tracks', (aggregator) => {
        aggregator.ingestFlights(flightData.flights);
        aggregator.ingestVessels(vesselData.vessels);
      });
      this.ctx.map?.updateMilitaryForEscalation(flightData.flights, vesselData.vessels);
      if (!(await this.isStillInLearningMode())) {
        await this.runMilitarySurgeAnalysis(flightData.flights);
      }

      this.loadCachedPosturesForBanner();

      const hasData = flightData.flights.length > 0 || vesselData.vessels.length > 0;
      this.ctx.map?.setLayerReady('military', hasData);
      const militaryCount = flightData.flights.length + vesselData.vessels.length;
      this.ctx.statusPanel?.updateFeed('Military', {
        status: militaryCount > 0 ? 'ok' : 'warning',
        itemCount: militaryCount,
        errorMessage: militaryCount === 0 ? 'No military activity in view' : undefined,
      });
      this.ctx.statusPanel?.updateApi('OpenSky', { status: 'ok' });
      dataFreshness.recordUpdate('opensky', flightData.flights.length);
    } catch (error) {
      // A teardown that races an in-flight military load is a deliberate
      // cancellation, not a real fetch failure — leave feed/api state intact.
      if (isFlightRuntimeStoppedError(error) || isVesselRuntimeStoppedError(error)) return;
      this.ctx.map?.setLayerReady('military', false);
      this.ctx.statusPanel?.updateFeed('Military', { status: 'error', errorMessage: String(error) });
      this.ctx.statusPanel?.updateApi('OpenSky', { status: 'error' });
      dataFreshness.recordError('opensky', String(error));
    }
  }

  private async runMilitarySurgeAnalysis(flights: MilitaryFlight[]): Promise<void> {
    try {
      // military-surge pulls bases-expanded, so keep it off the eager boot graph
      // and make its optional enrichment non-fatal to the military fetch path.
      const { analyzeFlightsForSurge, surgeAlertToSignal, detectForeignMilitaryPresence, foreignPresenceToSignal } = await import('@/services/military-surge');
      if (this.ctx.isDestroyed) return;
      const surgeAlerts = analyzeFlightsForSurge(flights);
      if (surgeAlerts.length > 0) {
        const surgeSignals = surgeAlerts.map(surgeAlertToSignal);
        const { addToSignalHistory } = await import('@/services/correlation');
        if (this.ctx.isDestroyed) return;
        addToSignalHistory(surgeSignals);
        if (this.shouldShowIntelligenceNotifications()) this.showSignalNotification(surgeSignals, 'Military surge');
      }
      const foreignAlerts = detectForeignMilitaryPresence(flights);
      if (foreignAlerts.length > 0) {
        const foreignSignals = foreignAlerts.map(foreignPresenceToSignal);
        const { addToSignalHistory } = await import('@/services/correlation');
        if (this.ctx.isDestroyed) return;
        addToSignalHistory(foreignSignals);
        if (this.shouldShowIntelligenceNotifications()) this.showSignalNotification(foreignSignals, 'Foreign presence');
      }
    } catch (error) {
      console.warn('[Intelligence] Military surge analysis skipped:', error);
    }
  }

  private async loadCachedPosturesForBanner(): Promise<void> {
    try {
      const { fetchCachedTheaterPosture } = await import('@/services/cached-theater-posture');
      const data = await fetchCachedTheaterPosture();
      if (data && data.postures.length > 0) {
        this.callbacks.renderCriticalBanner(data.postures);
        const posturePanel = this.ctx.panels['strategic-posture'] as StrategicPosturePanel | undefined;
        posturePanel?.updatePostures(data);
      }
    } catch (error) {
      console.warn('[App] Failed to load cached postures for banner:', error);
    }
  }

  async loadFredData(): Promise<void> {
    const economicPanel = this.ctx.panels['economic'] as EconomicPanel;
    const cbInfo = getCircuitBreakerCooldownInfo('FRED Batch');
    if (cbInfo.onCooldown) {
      economicPanel?.setFredRetrying(cbInfo.remainingSeconds);
      this.ctx.statusPanel?.updateApi('FRED', { status: 'error' });
      return;
    }

    try {
      economicPanel?.setLoading(true);
      const { fetchFredData } = await import('@/services/economic');
      const data = await fetchFredData();

      const postInfo = getCircuitBreakerCooldownInfo('FRED Batch');
      if (postInfo.onCooldown) {
        economicPanel?.setFredRetrying(postInfo.remainingSeconds);
        this.ctx.statusPanel?.updateApi('FRED', { status: 'error' });
        return;
      }

      if (data.length === 0) {
        if (!isFeatureAvailable('economicFred')) {
          economicPanel?.setFredError(t('components.economic.fredKeyMissing'));
          this.ctx.statusPanel?.updateApi('FRED', { status: 'error' });
          return;
        }
        economicPanel?.setFredError(t('common.upstreamUnavailable'));
        this.ctx.statusPanel?.updateApi('FRED', { status: 'error' });
        return;
      }

      economicPanel?.update(data);
      this.ctx.statusPanel?.updateApi('FRED', { status: 'ok' });
      dataFreshness.recordUpdate('economic', data.length);
    } catch {
      this.ctx.statusPanel?.updateApi('FRED', { status: 'error' });
      economicPanel?.setFredError(t('common.failedToLoad'));
    }
  }

  async loadOilAnalytics(): Promise<void> {
    const energyPanel = this.ctx.panels['energy-complex'] as EnergyComplexPanel | undefined;
    try {
      const {
        fetchOilAnalytics, fetchCrudeInventoriesRpc, fetchNatGasStorageRpc,
        getEuGasStorageData, getOilStocksAnalysisData, fetchLngVulnerability,
      } = await import('@/services/economic');
      const [data, crudeResp, natGasResp, euGasResp, oilStocksResp] = await Promise.allSettled([
        fetchOilAnalytics(),
        fetchCrudeInventoriesRpc(),
        fetchNatGasStorageRpc(),
        getEuGasStorageData(),
        getOilStocksAnalysisData(),
      ]);
      if (data.status === 'fulfilled') {
        energyPanel?.updateAnalytics(data.value);
        const hasData = !!(data.value.wtiPrice || data.value.brentPrice || data.value.usProduction || data.value.usInventory);
        this.ctx.statusPanel?.updateApi('EIA', { status: hasData ? 'ok' : 'error' });
        if (hasData) {
          const metricCount = [data.value.wtiPrice, data.value.brentPrice, data.value.usProduction, data.value.usInventory].filter(Boolean).length;
          dataFreshness.recordUpdate('oil', metricCount || 1);
        } else {
          dataFreshness.recordError('oil', 'Oil analytics returned no values');
        }
      } else {
        console.error('[App] Oil analytics failed:', data.reason);
        this.ctx.statusPanel?.updateApi('EIA', { status: 'error' });
        dataFreshness.recordError('oil', String(data.reason));
      }
      if (crudeResp.status === 'fulfilled' && crudeResp.value.weeks.length > 0) {
        energyPanel?.updateCrudeInventories(crudeResp.value.weeks);
      } else if (crudeResp.status === 'rejected') {
        console.warn('[App] Crude inventories fetch failed:', crudeResp.reason);
      }
      if (natGasResp.status === 'fulfilled' && natGasResp.value.weeks.length > 0) {
        energyPanel?.updateNatGas(natGasResp.value.weeks);
      }
      if (euGasResp.status === 'fulfilled' && !euGasResp.value.unavailable) {
        energyPanel?.updateEuGasStorage(euGasResp.value);
      }
      if (oilStocksResp.status === 'fulfilled' && !oilStocksResp.value.unavailable) {
        energyPanel?.setOilStocksAnalysis(oilStocksResp.value);
      }
      // Fire-and-forget: LNG vulnerability is hydration-only today (no network fallback).
      // Decoupled so a future fetch path does not delay core energy panel rendering.
      fetchLngVulnerability().then(lngData => {
        energyPanel?.updateLngVulnerability(lngData);
      }).catch(() => {
        energyPanel?.updateLngVulnerability(null);
      });
    } catch (e) {
      console.error('[App] Oil analytics failed:', e);
      this.callPanel('energy-complex', 'showError', undefined, () => void this.loadOilAnalytics());
      this.ctx.statusPanel?.updateApi('EIA', { status: 'error' });
      dataFreshness.recordError('oil', String(e));
    }
  }

  async loadGovernmentSpending(): Promise<void> {
    const economicPanel = this.ctx.panels['economic'] as EconomicPanel;
    try {
      const { fetchRecentAwards } = await import('@/services/usa-spending');
      const data = await fetchRecentAwards();
      economicPanel?.updateSpending(data);
      this.ctx.statusPanel?.updateApi('USASpending', { status: data.awards?.length > 0 ? 'ok' : 'error' });
      if (data.awards?.length > 0) {
        dataFreshness.recordUpdate('spending', data.awards.length);
      } else {
        dataFreshness.recordError('spending', 'No awards returned');
      }
    } catch (e) {
      console.error('[App] Government spending failed:', e);
      this.ctx.statusPanel?.updateApi('USASpending', { status: 'error' });
      dataFreshness.recordError('spending', String(e));
    }
  }

  async loadGlobalTenders(filters?: GlobalTenderFilters, append = false, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return;
    const procurementPanel = this.ctx.panels['global-procurement'] as GlobalProcurementPanel | undefined;
    if (!procurementPanel) return;
    const isScopedFilterRequest = filters !== undefined && signal !== undefined;
    if (
      filters === undefined
      && this.activeGlobalTenderScopedGeneration !== null
    ) return;
    const requestGeneration = ++this.globalTenderGeneration;
    this.activeGlobalTenderScopedGeneration = isScopedFilterRequest ? requestGeneration : null;
    const previousGlobalTenderFilters = { ...this.globalTenderFilters };
    const requestFilters = filters ?? this.globalTenderFilters;
    this.globalTenderFilters = { ...requestFilters, cursor: '' };
    let canceledFiltersRestored = false;
    let markedLoading = false;
    const releaseScopedRequest = () => {
      if (this.activeGlobalTenderScopedGeneration === requestGeneration) {
        this.activeGlobalTenderScopedGeneration = null;
      }
    };
    const restoreCanceledFilters = () => {
      if (
        canceledFiltersRestored
        || signal?.aborted !== true
        || requestGeneration !== this.globalTenderGeneration
      ) return;
      canceledFiltersRestored = true;
      this.globalTenderFilters = previousGlobalTenderFilters;
    };
    const onAbort = () => {
      restoreCanceledFilters();
      releaseScopedRequest();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    const isCanceledOrStale = () => {
      restoreCanceledFilters();
      return signal?.aborted === true || requestGeneration !== this.globalTenderGeneration;
    };
    try {
      procurementPanel.setRequestHandler((nextFilters, shouldAppend, requestSignal) => {
        return this.loadGlobalTenders(nextFilters, shouldAppend, requestSignal);
      });
      procurementPanel.setPrincipalResetHandler(() => this.resetGlobalTendersForPrincipal());
      if (!hasPremiumAccess()) {
        if (isCanceledOrStale()) return;
        procurementPanel.clear();
        return;
      }
      if (isCanceledOrStale()) return;
      procurementPanel.setLoading(true, append);
      markedLoading = true;
      try {
        const { fetchGlobalTenders } = await import('@/services/global-tenders');
        if (isCanceledOrStale()) return;
        const data = await fetchGlobalTenders(requestFilters, signal);
        if (isCanceledOrStale()) return;
        if (!hasPremiumAccess()) {
          if (isCanceledOrStale()) return;
          procurementPanel.clear();
          markedLoading = false;
          return;
        }
        if (isCanceledOrStale()) return;
        procurementPanel.update(data, append);
        markedLoading = false;
        if (isCanceledOrStale()) return;
        this.ctx.statusPanel?.updateApi('Global Procurement', {
          status: !data.dataAvailable ? 'error' : ['partial', 'stale'].includes(data.availability) ? 'warning' : 'ok',
        });
      } catch (error) {
        if (isCanceledOrStale() || !hasPremiumAccess()) return;
        console.warn('[App] Global tenders failed:', error);
        if (isCanceledOrStale()) return;
        procurementPanel.showUnavailable();
        markedLoading = false;
        if (isCanceledOrStale()) return;
        this.ctx.statusPanel?.updateApi('Global Procurement', { status: 'error' });
      }
    } finally {
      signal?.removeEventListener('abort', onAbort);
      releaseScopedRequest();
      if (
        markedLoading
        && !isScopedFilterRequest
        && signal?.aborted === true
        && requestGeneration === this.globalTenderGeneration
        && !this.ctx.isDestroyed
      ) {
        procurementPanel.setLoading(false);
      }
    }
  }

  /**
   * The procurement panel was reset for a principal change (sign-out,
   * downgrade, or a switch to another Pro account). Drop the previous
   * account's filters and cached results, then reload for the current account
   * (loadGlobalTenders applies the access gate itself). App fires its
   * account-transition loaders before panel gating runs, so the load already
   * in flight carries the old filters; clearGlobalTenders() supersedes it and
   * the reload replaces it.
   */
  private resetGlobalTendersForPrincipal(): void {
    void this.clearGlobalTenders();
    void Promise.resolve().then(() => {
      if (this.ctx.isDestroyed) return;
      void this.loadGlobalTenders();
    });
  }

  async clearGlobalTenders(): Promise<void> {
    this.globalTenderGeneration += 1;
    this.activeGlobalTenderScopedGeneration = null;
    this.globalTenderFilters = {};
    const procurementPanel = this.ctx.panels['global-procurement'] as GlobalProcurementPanel | undefined;
    procurementPanel?.clear();
    // The only call site is fire-and-forget — `void this.dataLoader
    // .clearGlobalTenders()` in App.ts on the premium->free transition — so an
    // unguarded rejection here does not degrade one panel, it lands as an
    // unhandled rejection (WORLDMONITOR-100, reported by Sentry with mechanism
    // `onunhandledrejection`).
    //
    // Swallowing does NOT weaken the "Pro data must not survive a downgrade"
    // guarantee this method exists to enforce. Everything user-visible — the
    // generation bump, the filter reset, the panel clear — already ran above,
    // synchronously, before the import. And the cache this clears lives on the
    // module's own `tenderBreaker` (`persistCache: false`, so in-memory only):
    // if the import fails the module never evaluated in this page, so there is
    // no breaker and no cached Pro data to clear; if it ever did evaluate, the
    // specifier resolves from the module registry and cannot fail. A failure
    // here therefore implies an empty cache, not an unclearable one.
    try {
      const { clearGlobalTenderCache } = await import('@/services/global-tenders');
      clearGlobalTenderCache();
    } catch (e) {
      console.warn('[App] Global tender cache clear failed:', e);
    }
  }

  async loadBisData(): Promise<void> {
    const economicPanel = this.ctx.panels['economic'] as EconomicPanel;
    try {
      const { fetchBisData } = await import('@/services/economic');
      const data = await fetchBisData();
      economicPanel?.updateBis(data);
      const hasData = data.policyRates?.length > 0;
      this.ctx.statusPanel?.updateApi('BIS', { status: hasData ? 'ok' : 'error' });
      if (hasData) {
        dataFreshness.recordUpdate('bis', data.policyRates?.length ?? 0);
      }
    } catch (e) {
      console.error('[App] BIS data failed:', e);
      this.ctx.statusPanel?.updateApi('BIS', { status: 'error' });
      dataFreshness.recordError('bis', String(e));
    }
  }

  async loadBlsData(): Promise<void> {
    const economicPanel = this.ctx.panels['economic'] as EconomicPanel;
    try {
      const { fetchBlsData } = await import('@/services/economic');
      const data = await fetchBlsData();
      if (data.length > 0) {
        economicPanel?.updateBls(data);
        this.ctx.statusPanel?.updateApi('BLS-Series', { status: 'ok' });
        dataFreshness.recordUpdate('bls', data.length);
      } else {
        this.ctx.statusPanel?.updateApi('BLS-Series', { status: 'error' });
      }
    } catch (e) {
      console.error('[App] BLS data failed:', e);
      this.ctx.statusPanel?.updateApi('BLS-Series', { status: 'error' });
      dataFreshness.recordError('bls', String(e));
    }
  }

  async loadTradePolicy(): Promise<void> {
    // Trade-policy is PRO-gated. Short-circuit for anonymous/free users so
    // we don't fire 6 RPCs that all 401 on every page load — fixes the
    // console-noise + Sentry-noise bug from the 2026-04-22 trace.
    if (!hasPremiumAccess()) return;
    const tradePanel = this.ctx.panels['trade-policy'] as TradePolicyPanel | undefined;
    if (!tradePanel) return;
    const generation = tradePanel.beginDataLoad();

    try {
      const {
        fetchTradeRestrictions, fetchTariffTrends, fetchTradeFlows,
        fetchTradeBarriers, fetchCustomsRevenue, fetchComtradeFlows,
      } = await import('@/services/trade');
      const [restrictions, tariffs, flows, barriers, revenue, comtrade] = await Promise.allSettled([
        fetchTradeRestrictions([], 50),
        // No partner: the tab shows the US MFN baseline against the US-wide
        // effective rate. A partner selects the WITS bilateral average, which
        // the tab does not label as such.
        fetchTariffTrends('840', '', '', 10),
        // Partner '000' is World. This asked for '156' (China) until #6309:
        // WTO's ITS_MTV_AX/AM indicators publish a World total only and answer
        // 204 for any other partner, so the flows tab requested a combination
        // the seed could never hold and rendered the upstream-unavailable
        // banner on every load.
        fetchTradeFlows('840', '000', 10),
        fetchTradeBarriers([], '', 50),
        fetchCustomsRevenue(),
        fetchComtradeFlows(),
      ]);
      if (!tradePanel.acceptsDataLoad(generation)) return;

      const r = restrictions.status === 'fulfilled' ? restrictions.value : null;
      const ta = tariffs.status === 'fulfilled' ? tariffs.value : null;
      const fl = flows.status === 'fulfilled' ? flows.value : null;
      const ba = barriers.status === 'fulfilled' ? barriers.value : null;
      const rev = revenue.status === 'fulfilled' ? revenue.value : null;
      const ct = comtrade.status === 'fulfilled' ? comtrade.value : null;

      if (r) tradePanel.updateRestrictions(r);
      if (ta) tradePanel.updateTariffs(ta);
      if (fl) tradePanel.updateFlows(fl);
      if (ba) tradePanel.updateBarriers(ba);
      if (rev) tradePanel.updateRevenue(rev);
      if (ct) tradePanel.updateComtradeFlows(ct);

      const wtoItems = (r?.restrictions?.length ?? 0) + (ta?.datapoints?.length ?? 0) + (fl?.flows?.length ?? 0) + (ba?.barriers?.length ?? 0);
      const anyUnavailable = r?.upstreamUnavailable || ta?.upstreamUnavailable || fl?.upstreamUnavailable || ba?.upstreamUnavailable;

      this.ctx.statusPanel?.updateApi('WTO', { status: anyUnavailable ? 'warning' : wtoItems > 0 ? 'ok' : 'error' });

      if (wtoItems > 0) {
        dataFreshness.recordUpdate('wto_trade', wtoItems);
      } else if (anyUnavailable) {
        dataFreshness.recordError('wto_trade', 'WTO upstream temporarily unavailable');
      }
      if (rev?.months?.length) {
        dataFreshness.recordUpdate('treasury_revenue', rev.months.length);
      }
    } catch (e) {
      if (!tradePanel.acceptsDataLoad(generation)) return;
      console.error('[App] Trade policy failed:', e);
      this.callPanel('trade-policy', 'showError', undefined, () => void this.loadTradePolicy());
      this.ctx.statusPanel?.updateApi('WTO', { status: 'error' });
      dataFreshness.recordError('wto_trade', String(e));
    }
  }

  async loadSupplyChain(): Promise<void> {
    const scPanel = this.ctx.panels['supply-chain'] as SupplyChainPanel | undefined;
    if (!scPanel) return;

    try {
      const {
        fetchShippingRates, fetchChokepointStatus, fetchCriticalMinerals, fetchShippingStress,
      } = await import('@/services/supply-chain');
      // The Pro leg has its own entitlement-transition loader.
      const mineralProductionLoad = this.loadMineralProduction();
      const [shipping, chokepoints, minerals, stress] = await Promise.allSettled([
        fetchShippingRates(),
        fetchChokepointStatus(),
        fetchCriticalMinerals(),
        fetchShippingStress(),
      ]);
      await mineralProductionLoad.catch(() => undefined);

      const shippingData = shipping.status === 'fulfilled' ? shipping.value : null;
      const chokepointData = chokepoints.status === 'fulfilled' ? chokepoints.value : null;
      const mineralsData = minerals.status === 'fulfilled' ? minerals.value : null;
      const stressData = stress.status === 'fulfilled' ? stress.value : null;

      if (shippingData) scPanel.updateShippingRates(shippingData);
      if (chokepointData) scPanel.updateChokepointStatus(chokepointData);
      if (chokepointData) this.ctx.map?.setChokepointData(chokepointData);
      if (mineralsData) scPanel.updateCriticalMinerals(mineralsData);
      if (stressData) scPanel.updateShippingStress(stressData);

      const totalItems = (shippingData?.indices.length || 0) + (chokepointData?.chokepoints.length || 0) + (mineralsData?.minerals.length || 0);
      const anyUnavailable = shippingData?.upstreamUnavailable || chokepointData?.upstreamUnavailable || mineralsData?.upstreamUnavailable;

      this.ctx.statusPanel?.updateApi('SupplyChain', { status: anyUnavailable ? 'warning' : totalItems > 0 ? 'ok' : 'error' });

      if (totalItems > 0) {
        dataFreshness.recordUpdate('supply_chain', totalItems);
      } else if (anyUnavailable) {
        dataFreshness.recordError('supply_chain', 'Supply chain upstream temporarily unavailable');
      }
    } catch (e) {
      console.error('[App] Supply chain failed:', e);
      this.callPanel('supply-chain', 'showError', undefined, () => void this.loadSupplyChain());
      this.ctx.statusPanel?.updateApi('SupplyChain', { status: 'error' });
      dataFreshness.recordError('supply_chain', String(e));
    }
  }

  async loadMineralProduction(): Promise<void> {
    if (!hasPremiumAccess()) return;
    const panel = this.ctx.panels['supply-chain'] as SupplyChainPanel | undefined;
    if (!panel) return;
    const generation = this.mineralProductionLoadGuard.begin();
    const { fetchMineralProduction } = await import('@/services/supply-chain');
    const data = await fetchMineralProduction();
    if (!hasPremiumAccess() || !this.mineralProductionLoadGuard.isCurrent(generation)) return;
    panel.updateMineralProduction(data);
  }

  clearMineralProduction(): void {
    this.mineralProductionLoadGuard.begin();
    const panel = this.ctx.panels['supply-chain'] as SupplyChainPanel | undefined;
    panel?.clearMineralProduction();
  }

  async loadChinaCorridors(options?: { skipIfPopulated?: boolean }): Promise<void> {
    const panel = this.ctx.panels['china-corridors'] as ChinaCorridorPanel | undefined;
    if (!panel) return;
    // The scroll-driven loadAllData pass re-enters this on every scroll event,
    // and the corridor service deliberately has no client cache (cacheTtlMs: 0)
    // — so a repeat here is a full RPC. The 15-min refresh scheduler owns
    // updates once the panel is populated.
    if (options?.skipIfPopulated && panel.hasData()) return;
    try {
      await panel.fetchData();
    } catch (error) {
      console.error('[App] China corridors failed:', error);
      panel.showError('China corridor data unavailable', () => void this.loadChinaCorridors());
    }
  }

  async loadChinaActivityNowcast(options?: { skipIfPopulated?: boolean }): Promise<void> {
    const panel = this.ctx.panels['china-activity-nowcast'] as ChinaActivityNowcastPanel | undefined;
    if (!panel) return;
    // Same contract as loadChinaCorridors: scroll re-entries must not refire
    // the uncached nowcast RPC once the panel is populated.
    if (options?.skipIfPopulated && panel.hasData()) return;
    try {
      await panel.fetchData();
    } catch (error) {
      console.error('[App] China activity nowcast failed:', error);
      panel.showError('China activity comparison unavailable', () => void this.loadChinaActivityNowcast());
    }
  }

  async loadDiseaseOutbreaks(): Promise<void> {
    try {
      const data = await fetchDiseaseOutbreaks();
      if (Array.isArray(data.outbreaks) && Number.isFinite(data.fetchedAt) && data.fetchedAt > 0) {
        const panel = this.ctx.panels['disease-outbreaks'] as DiseaseOutbreaksPanel | undefined;
        panel?.updateData(data.outbreaks);
        this.ctx.map?.setDiseaseOutbreaks(data.outbreaks);
        this.ctx.map?.setLayerReady('diseaseOutbreaks', true);
      }
    } catch (e) {
      console.error('[App] Disease outbreaks load failed:', e);
    }
  }

  async loadSocialVelocity(): Promise<void> {
    try {
      const { fetchSocialVelocity } = await import('@/services/social-velocity');
      const data = await fetchSocialVelocity();
      if (data.posts?.length) {
        const panel = this.ctx.panels['social-velocity'] as SocialVelocityPanel | undefined;
        panel?.updateData(data.posts);
      }
    } catch (e) {
      console.error('[App] Social velocity load failed:', e);
    }
  }

  async loadWsbTickers(): Promise<void> {
    const panel = this.ctx.panels['wsb-ticker-scanner'] as WsbTickerScannerPanel | undefined;
    if (!panel) return;
    try {
      await panel.fetchData();
    } catch (e) {
      console.error('[App] WSB tickers load failed:', e);
    }
  }

  async loadEconomicStress(): Promise<void> {
    try {
      const economicPanel = this.ctx.panels['economic'] as EconomicPanel | undefined;
      if (!economicPanel) return;

      const hydrated = getHydratedData('economicStress') as import('@/generated/client/worldmonitor/economic/v1/service_client').GetEconomicStressResponse | undefined;
      if (hydrated && !hydrated.unavailable && Number.isFinite(hydrated.compositeScore)) {
        economicPanel.updateStress(hydrated);
        return;
      }

      const client = new EconomicServiceClient(getRpcBaseUrl(), { fetch: (...args: Parameters<typeof fetch>) => globalThis.fetch(...args) });
      const resp = await client.getEconomicStress({});
      if (!resp.unavailable && Number.isFinite(resp.compositeScore)) {
        economicPanel.updateStress(resp);
      }
    } catch (e) {
      console.error('[App] Economic stress load failed:', e);
    }
  }

  updateMonitorResults(): void {
    // Queued, for the same reason as the cluster fan-out above: the boot call
    // site is inside loadNews, which runs ONCE per work-list signature. Monitors
    // is an opt-in panel, so it is always enabled mid-session and always mounts
    // after that pass — an optional-chained call left its results area blank,
    // which reads as "your keywords matched nothing" rather than as a panel that
    // never got the news. The other two call sites (monitor edited, monitors
    // list changed) run with the panel mounted and take callPanel's direct path.
    this.callPanel('monitors', 'renderResults', this.ctx.allNews);
  }

  // Lazy-load the tech-activity service (→ tech-hub-index → the ~62KB tech-geo
  // table) only when the lazy tech-hubs panel is mounted, so the table stays off
  // the eager dashboard critical path. Non-critical panel data — the panel keeps
  // its previous contents on load failure, but the failure is logged: a silent
  // swallow here leaves the panel on "Loading..." with no way to diagnose it. (#4404)
  private applyTechHubActivities(): void {
    const techHubsPanel = this.ctx.panels['tech-hubs'] as TechHubsPanel | undefined;
    if (!techHubsPanel) return;
    void hydrateTechHubPanelFromClusters(techHubsPanel, this.ctx.latestClusters, { allowEmpty: true })
      .catch((err) => {
        console.error('[App] tech-hub activity hydration failed:', err);
      });
  }

  async runCorrelationAnalysis(): Promise<void> {
    // Pair the analysis with the exact news generation it reads. If another
    // load commits while correlation work is awaiting a worker, the resulting
    // signal must not notify over a different body.
    const newsGeneration = this.committedNewsGeneration;
    const newsServedStale = this.committedNewsServedStale;
    try {
      // Same per-generation availability snapshot as loadNews (#7779): pair
      // the clustering path with THIS call's news body, never with a later
      // worker-ready event that would regroup already-committed clusters.
      if (this.ctx.latestClusters.length === 0 && this.ctx.allNews.length > 0) {
        const { clusters } = await this.clusterNewsForGeneration(this.ctx.allNews, newsGeneration);
        if (!this.isCurrentNewsLoad(newsGeneration)) return;
        this.ctx.latestClusters = clusters;
        this.ctx.clustersSettled = true;
      }

      if (this.ctx.latestClusters.length > 0) {
        dataFreshness.recordUpdate('gdelt', this.ctx.latestClusters.length);
        void hydrateGeoHubPanelFromClusters(
          this.ctx.panels['geo-hubs'] as GeoHubsPanel | undefined,
          this.ctx.latestClusters,
          { allowEmpty: true },
        ).catch((err) => {
          console.error('[App] geo-hub activity hydration failed:', err);
        });
        this.applyTechHubActivities();
      }

      const { analysisWorker } = await import('@/services/analysis-worker');
      const signals = await analysisWorker.analyzeCorrelations(
        this.ctx.latestClusters,
        this.ctx.latestPredictions,
        this.ctx.latestMarkets
      );

      let geoSignals: CorrelationSignal[] = [];
      if (!(await this.isStillInLearningMode())) {
        const geoMod = await tryLoadGeoConvergenceModule();
        if (geoMod) {
          const { detectGeoConvergence, geoConvergenceToSignal } = geoMod;
          const geoAlerts = detectGeoConvergence(this.ctx.seenGeoAlerts);
          geoSignals = geoAlerts.map(geoConvergenceToSignal);
        }
      }

      const keywordSpikeSignals = await drainTrendingSignalQueue();
      const allSignals = [...signals, ...geoSignals, ...keywordSpikeSignals];
      if (allSignals.length > 0) {
        const { addToSignalHistory } = await import('@/services/correlation');
        addToSignalHistory(allSignals);
        // #7084: correlation signals cluster over `ctx.allNews`, and during a
        // stale digest replay those items are up to six hours old — a browser
        // notification raised from them interrupts the user for old events
        // presented as breaking. Signals are still computed and recorded
        // above; only the interruptive notification is muted. The generation
        // equality check also rejects a result computed for news that was
        // replaced while the worker was running. (Military-surge notifications
        // elsewhere derive from non-news data and are not gated.)
        if (
          this.shouldShowIntelligenceNotifications()
          && this.canNotifyForCommittedNews(newsGeneration, newsServedStale)
        ) {
          this.showSignalNotification(allSignals, 'Correlation');
        }
      }
    } catch (error) {
      console.error('[App] Correlation analysis failed:', error);
    }
  }

  async loadFirmsData(): Promise<void> {
    try {
      const { fetchAllFires, flattenFires, summarizeFires, toMapFires } = await import('@/services/wildfires');
      const fireResult = await fetchAllFires(1);
      if (fireResult.skipped) {
        this.ctx.intelligenceCache.satelliteFires = [];
        this.ctx.map?.setFires([]);
        (this.ctx.panels['satellite-fires'] as SatelliteFiresPanel)?.update(summarizeFires({}), 0);
        await runSignalAggregator(this.ctx.statusPanel, 'satellite fires', (aggregator) => aggregator.ingestSatelliteFires([]));
        dataFreshness.recordError('firms', fireResult.reason ?? 'no_data');
        // en.json carries panels.satelliteFires as a flat title string, so the
        // nested .noData lookup could never resolve — it rendered the raw key.
        this.ctx.panels['satellite-fires']?.showConfigError(t('common.noData'));
        this.ctx.statusPanel?.updateApi('FIRMS', { status: 'error' });
        return;
      }
      const { regions, totalCount } = fireResult;
      if (totalCount > 0) {
        const flat = flattenFires(regions);
        const satelliteFires = flat.map(f => ({
          lat: f.location?.latitude ?? 0,
          lon: f.location?.longitude ?? 0,
          brightness: f.brightness,
          frp: f.frp,
          region: f.region,
          acq_date: new Date(f.detectedAt).toISOString().slice(0, 10),
          detected_at: f.detectedAt,
        }));

        this.ctx.intelligenceCache.satelliteFires = satelliteFires;
        await runSignalAggregator(this.ctx.statusPanel, 'satellite fires', (aggregator) => aggregator.ingestSatelliteFires(satelliteFires));

        this.ctx.map?.setFires(toMapFires(flat), { sent: flat.length, total: totalCount });

        (this.ctx.panels['satellite-fires'] as SatelliteFiresPanel)?.update(summarizeFires(regions), totalCount);

        dataFreshness.recordUpdate('firms', totalCount);
      } else {
        this.ctx.intelligenceCache.satelliteFires = [];
        (this.ctx.panels['satellite-fires'] as SatelliteFiresPanel)?.update(summarizeFires({}), 0);
      }
      this.ctx.statusPanel?.updateApi('FIRMS', { status: 'ok' });
    } catch (e) {
      console.warn('[App] FIRMS load failed:', e);
      this.callPanel('satellite-fires', 'showError');
      this.ctx.statusPanel?.updateApi('FIRMS', { status: 'error' });
      dataFreshness.recordError('firms', String(e));
    }
  }

  async loadPizzInt(): Promise<void> {
    try {
      const { fetchPizzIntStatus, fetchGdeltTensions } = await import('@/services/pizzint');
      const [status, tensions] = await Promise.all([
        fetchPizzIntStatus(),
        fetchGdeltTensions()
      ]);

      this.ctx.pizzintLatest = { kind: 'data', status, tensions };
      this.ctx.pizzintIndicator?.show();
      this.ctx.pizzintIndicator?.updateStatus(status);
      this.ctx.pizzintIndicator?.updateTensions(tensions);
      if (status.locationsMonitored === 0) {
        this.ctx.statusPanel?.updateApi('PizzINT', { status: 'error' });
        dataFreshness.recordError('pizzint', 'No monitored locations returned');
        return;
      }

      this.ctx.statusPanel?.updateApi('PizzINT', { status: 'ok' });
      dataFreshness.recordUpdate('pizzint', Math.max(status.locationsMonitored, tensions.length));
    } catch (error) {
      console.error('[App] PizzINT load failed:', error);
      this.ctx.pizzintLatest = { kind: 'error' };
      this.ctx.pizzintIndicator?.hide();
      this.ctx.statusPanel?.updateApi('PizzINT', { status: 'error' });
      dataFreshness.recordError('pizzint', String(error));
    }
  }

  syncDataFreshnessWithLayers(): void {
    for (const [layer, sourceIds] of Object.entries(LAYER_TO_SOURCE)) {
      const enabled = this.ctx.mapLayers[layer as keyof MapLayers] ?? false;
      for (const sourceId of sourceIds) {
        dataFreshness.setMapLayerEnabled(sourceId as DataSourceId, enabled);
      }
    }

    dataFreshness.setEnabled('ais', isAisConfigured());
    dataFreshness.setEnabled('outages', isOutagesConfigured() !== false);
  }

  // Bumped to v2 alongside src/services/rss.ts CACHE_PREFIX (`feed:` →
  // `feed:v2:`). Pre-v2 entries here serialize NewsItem WITHOUT the new
  // `pubDateMissing` flag — on hydrate they get `undefined`, which
  // `effectivePubDateMs` treats as `false`, so items that previously had
  // synthesized `Date.now()` stamps would fraudulently claim freshness
  // for the 24h gate window. Pre-v2 entries are left to TTL out (no
  // explicit invalidation needed).
  private static readonly HAPPY_ITEMS_CACHE_KEY = 'happy-all-items:v3';

  async hydrateHappyPanelsFromCache(): Promise<void> {
    try {
      type CachedItem = Omit<NewsItem, 'pubDate'> & { pubDate?: number };
      const entry = await getPersistentCache<CachedItem[]>(DataLoaderManager.HAPPY_ITEMS_CACHE_KEY);
      if (!entry || !entry.data || entry.data.length === 0) return;
      if (Date.now() - entry.updatedAt > 24 * 60 * 60 * 1000) return;

      const items: NewsItem[] = entry.data.map(item => ({
        ...item,
        pubDate: new Date(displayPubDateMs(item)),
      }));

      this.renderHappyStoryPanels(items, await import('@/services/happy-selection'));
      this.callPanel('positive-feed', 'renderPositiveNews', items);
    } catch (err) {
      console.warn('[App] Happy panel cache hydration failed:', err);
    }
  }

  private renderHappyStoryPanels(
    items: NewsItem[],
    { isBreakthroughStory, isHeroStory }: Pick<typeof import('@/services/happy-selection'), 'isBreakthroughStory' | 'isHeroStory'>,
  ): void {
    this.callPanel('breakthroughs', 'setItems', items.filter(isBreakthroughStory));
    this.callPanel('spotlight', 'setHeroStory',
      items.filter(isHeroStory).sort((a, b) => effectivePubDateMs(b) - effectivePubDateMs(a))[0]
    );
    this.callPanel('digest', 'setStories',
      [...items].sort((a, b) => effectivePubDateMs(b) - effectivePubDateMs(a)).slice(0, 5)
    );
  }

  private async loadHappySupplementaryAndRender(generation: number, items: NewsItem[]): Promise<void> {
    const selection = await import('@/services/happy-news');
    if (!this.isCurrentNewsLoad(generation)) return;
    const curated = await selection.curateHappyNews(items.filter(this.isCurrentNewsItem));
    if (!this.isCurrentNewsLoad(generation)) return;
    this.ctx.happyAllItems = curated;
    this.callPanel('positive-feed', 'renderPositiveNews', curated);

    let supplementary: NewsItem[] = [];
    try {
      supplementary = await selection.fetchSupplementaryHappyNews();
    } catch (err) {
      console.warn('[App] Happy supplementary pipeline failed, using curated only:', err);
    }
    if (!this.isCurrentNewsLoad(generation)) return;

    if (supplementary.length > 0) {
      const merged = selection.dedupeHappyItems([...curated, ...supplementary]);
      merged.sort((a, b) => effectivePubDateMs(b) - effectivePubDateMs(a));
      this.callPanel('positive-feed', 'renderPositiveNews', merged);
    }

    this.renderHappyStoryPanels(curated, selection);

    setPersistentCache(
      DataLoaderManager.HAPPY_ITEMS_CACHE_KEY,
      this.ctx.happyAllItems.map(item => ({
        ...item,
        pubDate: displayPubDateMs(item),
      }))
    ).catch(() => {});
  }

  private async loadPositiveEvents(): Promise<void> {
    const { fetchPositiveGeoEvents, geocodePositiveNewsItems } = await import('@/services/positive-events-geo');
    const hydrated = getHydratedData('positiveGeoEvents') as { events?: Array<{ latitude: number; longitude: number; name: string; category: string; count: number; timestamp: number }> } | undefined;
    let gdeltEvents: PositiveGeoEvent[];
    if (hydrated?.events?.length) {
      gdeltEvents = hydrated.events.map(e => ({
        lat: e.latitude, lon: e.longitude, name: e.name,
        category: (e.category || 'humanity-kindness') as HappyContentCategory,
        count: e.count, timestamp: e.timestamp,
      }));
    } else {
      gdeltEvents = await fetchPositiveGeoEvents();
    }
    const rssEvents = geocodePositiveNewsItems(
      this.ctx.happyAllItems.map(item => ({
        title: item.title,
        category: item.happyCategory,
      }))
    );
    const seen = new Set<string>();
    const merged = [...gdeltEvents, ...rssEvents].filter(e => {
      if (seen.has(e.name)) return false;
      seen.add(e.name);
      return true;
    });
    this.ctx.map?.setPositiveEvents(merged);
  }

  private async loadKindnessData(): Promise<void> {
    let fetchKindnessData: typeof import('@/services/kindness-data').fetchKindnessData;
    try {
      ({ fetchKindnessData } = await import('@/services/kindness-data'));
    } catch (err) {
      console.warn('[App] Kindness data module failed to load:', err);
      return;
    }
    if (this.ctx.isDestroyed || this.ctx.mapLayers?.kindness === false) return;
    const kindnessItems = fetchKindnessData(
      this.ctx.happyAllItems.map(item => ({
        title: item.title,
        happyCategory: item.happyCategory,
      }))
    );
    this.ctx.map?.setKindnessData(kindnessItems);
  }

  private async loadProgressData(): Promise<void> {
    const { fetchProgressData } = await import('@/services/progress-data');
    const result = await fetchProgressData();
    this.callPanel('progress', 'setData', result);
  }

  private async loadSpeciesData(): Promise<void> {
    const { fetchConservationWins } = await import('@/services/conservation-data');
    const species = await fetchConservationWins();
    this.callPanel('species', 'setData', species);
    this.ctx.map?.setSpeciesRecoveryZones(species);
    if (SITE_VARIANT === 'happy' && species.length > 0) {
      try {
        const { checkMilestones } = await import('@/services/celebration');
        checkMilestones({
          speciesRecoveries: species.map(s => ({ name: s.commonName, status: s.recoveryStatus })),
          newSpeciesCount: species.length,
        });
      } catch {
        // Celebration milestones are optional and must not fail species loading.
      }
    }
  }

  private async loadRenewableData(): Promise<void> {
    const { fetchRenewableEnergyData, fetchEnergyCapacity } = await import('@/services/renewable-energy-data');
    const result = await fetchRenewableEnergyData();
    this.callPanel('renewable', 'setData', result);
    if (SITE_VARIANT === 'happy' && result.state === 'live' && result.data?.globalPercentage) {
      try {
        const { checkMilestones } = await import('@/services/celebration');
        checkMilestones({
          renewablePercent: result.data.globalPercentage,
        });
      } catch {
        // Celebration milestones are optional and must not abort EIA capacity loading.
      }
    }
    try {
      const capacity = await fetchEnergyCapacity();
      this.callPanel('renewable', 'setCapacityData', capacity);
    } catch {
      // EIA failure does not break the existing World Bank gauge
    }
  }

  async loadSecurityAdvisories(): Promise<void> {
    try {
      const { fetchSecurityAdvisories } = await import('@/services/security-advisories');
      const result = await fetchSecurityAdvisories();
      // A failed read carries last-good advisories for at most an hour (or
      // none): show them under an error header, or the full error view.
      this.callPanel('security-advisories', 'setData', result.advisories);
      this.ctx.intelligenceCache.advisories = result.advisories;
      if (!result.ok) {
        if (result.advisories.length > 0) this.callPanel('security-advisories', 'setErrorState', true);
        else this.callPanel('security-advisories', 'showError');
      }
    } catch (error) {
      console.error('[App] Security advisories fetch failed:', error);
      this.callPanel('security-advisories', 'showError');
    }
  }

  async loadSanctionsPressure(): Promise<void> {
    try {
      const { fetchSanctionsPressure } = await import('@/services/sanctions-pressure');
      const result = await fetchSanctionsPressure();
      this.callPanel('sanctions-pressure', 'setData', result);
      this.ctx.intelligenceCache.sanctions = result;
      await runSignalAggregator(this.ctx.statusPanel, 'sanctions pressure', (aggregator) => aggregator.ingestSanctionsPressure(result.countries));
      if (result.totalCount > 0) {
        dataFreshness.recordUpdate('sanctions_pressure', result.totalCount);
        this.ctx.statusPanel?.updateApi('OFAC', { status: result.newEntryCount > 0 ? 'warning' : 'ok' });
      } else {
        this.ctx.statusPanel?.updateApi('OFAC', { status: 'error' });
      }
    } catch (error) {
      console.error('[App] Sanctions pressure fetch failed:', error);
      this.callPanel('sanctions-pressure', 'showError');
      dataFreshness.recordError('sanctions_pressure', String(error));
      this.ctx.statusPanel?.updateApi('OFAC', { status: 'error' });
    }
  }

  /**
   * Strategic Water Levels. Opt-in panel and layer: the RPC is read only while
   * either is on, never at bootstrap. An unseeded dataset is an empty state;
   * a failed request with nothing cached is an error.
   */
  async loadReservoirLevels(): Promise<void> {
    try {
      const { fetchReservoirLevels } = await import('@/services/climate');
      const result = await fetchReservoirLevels();
      if (this.ctx.isDestroyed) return;
      this.callPanel('reservoir-levels', 'setResult', result);
      const reservoirs = result.snapshot?.reservoirs ?? [];
      if (result.ok || reservoirs.length > 0) this.ctx.map?.setReservoirLevels(reservoirs);
      this.ctx.map?.setLayerReady('reservoirLevels', reservoirs.length > 0);
    } catch (error) {
      console.error('[App] Reservoir levels load failed:', error);
      if (this.ctx.isDestroyed) return;
      this.callPanel('reservoir-levels', 'setResult', { ok: false, snapshot: null });
      this.ctx.map?.setLayerReady('reservoirLevels', false);
    }
  }

  /**
   * Opt-in layer read from its own on-demand bootstrap key. A week with no
   * reported attack is a valid empty snapshot; null means nothing valid has
   * been read, and the markers already drawn stay.
   */
  async loadCyberIncidents(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return;
    try {
      const { fetchCyberIncidents } = await import('@/services/cyber-incidents');
      const incidents = await fetchCyberIncidents(signal);
      if (this.ctx.isDestroyed || signal?.aborted) return;
      if (incidents) this.ctx.map?.setCyberIncidents(incidents);
      this.ctx.map?.setLayerReady('cyberIncidents', (incidents?.length ?? 0) > 0);
    } catch (error) {
      console.error('[App] Cyber incidents load failed:', error);
      if (this.ctx.isDestroyed) return;
      this.ctx.map?.setLayerReady('cyberIncidents', false);
    }
  }

  /** Opt-in layer: the route is read only while the layer is on, never at bootstrap. */
  async loadNo2Activity(): Promise<void> {
    if (!this.ctx.map?.isDeckGLActive?.()) {
      this.ctx.map?.setLayerReady('no2Activity', false);
      return;
    }
    try {
      const { getNo2ActivityData } = await import('@/services/no2-activity');
      const snapshot = await getNo2ActivityData();
      if (snapshot === null) {
        this.ctx.map?.setLayerReady('no2Activity', false);
        return;
      }
      this.ctx.map?.setNo2Activity(snapshot);
      this.ctx.map?.setLayerReady('no2Activity', snapshot.regions.length > 0);
    } catch (error) {
      console.error('[App] NO2 activity load failed:', error);
      this.ctx.map?.setLayerReady('no2Activity', false);
    }
  }

  async loadResilienceRanking(): Promise<void> {
    if (!hasPremiumAccess() || !this.ctx.map?.isDeckGLActive?.()) {
      this.ctx.map?.setResilienceRanking([]);
      this.ctx.map?.setLayerReady('resilienceScore', false);
      return;
    }

    try {
      const [{ getResilienceRanking }, { buildResilienceChoroplethMap }] = await Promise.all([
        import('@/services/resilience'),
        import('@/components/resilience-choropleth-utils'),
      ]);
      const result = await getResilienceRanking();
      this.ctx.map?.setResilienceRanking(result.items, result.greyedOut ?? []);
      const displayable = buildResilienceChoroplethMap(result.items, result.greyedOut ?? []);
      this.ctx.map?.setLayerReady('resilienceScore', displayable.size > 0);
    } catch (error) {
      console.error('[App] Resilience ranking fetch failed:', error);
      this.ctx.map?.setResilienceRanking([]);
      this.ctx.map?.setLayerReady('resilienceScore', false);
    }
  }

  async loadRadiationWatch(): Promise<void> {
    try {
      const { fetchRadiationWatch } = await import('@/services/radiation');
      const result = await fetchRadiationWatch();
      const anomalies = result.observations.filter((observation) => observation.severity !== 'normal');
      this.callPanel('radiation-watch', 'setData', result);
      this.ctx.intelligenceCache.radiation = result;
      await runSignalAggregator(this.ctx.statusPanel, 'radiation observations', (aggregator) => aggregator.ingestRadiationObservations(result.observations));
      this.ctx.map?.setRadiationObservations(anomalies);
      this.ctx.map?.setLayerReady('radiationWatch', anomalies.length > 0);
      if (result.observations.length > 0) {
        dataFreshness.recordUpdate('radiation', result.observations.length);
      }
    } catch (error) {
      console.error('[App] Radiation watch fetch failed:', error);
      this.callPanel('radiation-watch', 'showError');
      this.ctx.map?.setLayerReady('radiationWatch', false);
      dataFreshness.recordError('radiation', String(error));
    }
  }

  async loadTelegramIntel(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return;
    if (isDesktopRuntime() && !hasPremiumAccess()) return;
    const generation = getTelegramIntelGeneration();
    const isCurrent = () => !this.ctx.isDestroyed
      && !signal?.aborted
      && generation === getTelegramIntelGeneration()
      && (!isDesktopRuntime() || hasPremiumAccess());
    try {
      const { fetchTelegramFeed } = await import('@/services/telegram-intel');
      if (!isCurrent()) return;
      const result = await fetchTelegramFeed(50, signal);
      if (!isCurrent()) return;
      this.callPanel('telegram-intel', 'setData', result, generation);
    } catch (error) {
      if (!isCurrent() || (error instanceof DOMException && error.name === 'AbortError')) return;
      console.error('[App] Telegram intel fetch failed:', error);
      this.callPanel('telegram-intel', 'setData', {
        source: 'telegram', enabled: false, count: 0, updatedAt: null, items: [],
      }, generation);
    }
  }

  async loadXIntel(): Promise<void> {
    if (isDesktopRuntime() && !hasPremiumAccess()) return;
    // `xFeed` is intentionally NOT a bootstrap tier key (R4, #6654): its items
    // carry post bodies, and every tier is served unauthenticated at
    // `?tier=<t>&public=1` with ACAO:*. So this read is inert today and always
    // returns undefined — the panel gets its data from the fetch below.
    // Deliberately kept rather than deleted: it is the hydrated-else-fetch
    // fallback the DOM tests in tests/dom/x-intel-data-loader.test.mts exercise,
    // and it is what would resume working if the key is ever re-registered with
    // `text` stripped on the bootstrap path. Note the bootstrap coverage guards
    // in tests/bootstrap.test.mjs only run key -> consumer, so nothing flags a
    // consumer whose key is absent.
    const hydrated = getHydratedData('xFeed') as import('@/services/x-intel').XFeedResponse | undefined;
    const hydratedUsable = isUsableHydratedXFeed(hydrated);
    if (hydratedUsable && !this.ctx.isDestroyed) {
      this.callPanel('x-intel', 'setData', hydrated);
    }
    const controller = new AbortController();
    this.xIntelAbortController?.abort();
    this.xIntelAbortController = controller;
    try {
      const { fetchXFeed } = await import('@/services/x-intel');
      if (controller.signal.aborted || this.ctx.isDestroyed) return;
      const result = await fetchXFeed(50, controller.signal);
      if (controller.signal.aborted || this.ctx.isDestroyed) return;
      this.callPanel('x-intel', 'setData', result);
      this.xIntelHasLiveData = true;
    } catch (error) {
      if (controller.signal.aborted || this.ctx.isDestroyed) return;
      console.error('[App] X news-account fetch failed:', error);
      if (hydratedUsable) return;
      // A transport failure is NOT `enabled: false`. That sentinel means "the
      // relay has no X credentials", and reusing it here rendered the permanent
      // "disabled" copy over a panel that was showing good posts a moment
      // earlier. With hydration now intentionally absent (xFeed is not a
      // bootstrap key, R4), `hydratedUsable` is always false, so every transient
      // 502 hit this path.
      //
      // Once a live fetch has succeeded, keep that render: the panel refreshes
      // every 15 min, so one failed poll should not blank it. Note showError
      // also calls replaceContent, so it is NOT a "keep what's on screen" path —
      // hence the explicit early return rather than falling through to it.
      if (this.xIntelHasLiveData) return;
      // Nothing good on screen yet (first load, or only expired hydration we
      // deliberately refused to render): surface the failure rather than leave a
      // stuck loading state.
      this.callPanel('x-intel', 'showError');
    } finally {
      if (this.xIntelAbortController === controller) this.xIntelAbortController = null;
    }
  }

  async loadThermalEscalations(): Promise<void> {
    try {
      const { fetchThermalEscalations } = await import('@/services/thermal-escalation');
      const result = await fetchThermalEscalations();
      this.ctx.intelligenceCache.thermalEscalation = result;
      this.callPanel('thermal-escalation', 'setData', result);
      dataFreshness.recordUpdate('thermal-escalation' as DataSourceId, result.clusters.length);
    } catch (error) {
      console.error('[App] Thermal escalation fetch failed:', error);
      this.callPanel('thermal-escalation', 'showError');
    }
  }

  async loadAaiiSentiment(): Promise<void> {
    const panel = this.ctx.panels['aaii-sentiment'] as AAIISentimentPanel | undefined;
    if (!panel) return;
    try {
      await panel.fetchData();
    } catch (e) {
      console.error('[App] AAII sentiment load failed:', e);
    }
  }

  async loadMarketBreadth(): Promise<void> {
    const panel = this.ctx.panels['market-breadth'] as MarketBreadthPanel | undefined;
    if (!panel) return;
    try {
      await panel.fetchData();
    } catch (e) {
      console.error('[App] Market breadth load failed:', e);
    }
  }

  async loadCrossSourceSignals(): Promise<void> {
    try {
      const { fetchCrossSourceSignals } = await import('@/services/cross-source-signals');
      const result = await fetchCrossSourceSignals();
      this.callPanel('cross-source-signals', 'setData', result);
      dataFreshness.recordUpdate('cross-source-signals' as DataSourceId, result.signals?.length ?? 0);
    } catch (error) {
      console.error('[App] Cross-source signals fetch failed:', error);
      this.callPanel('cross-source-signals', 'showFetchError');
    }
  }
}

export type DigestFetchFailureKind = 'timeout' | 'http-5xx' | 'http-4xx' | 'empty-body' | 'network' | 'other';

function digestCfRay(response: Response): string | undefined {
  const ray = response.headers?.get?.('CF-Ray');
  return ray && /^[0-9a-f]{16}(?:-[a-z]{3})?$/i.test(ray) ? ray : undefined;
}

interface DigestFetchFailure {
  error: unknown;
  deadlineExpired: boolean;
  phase: 'before-headers' | 'download' | 'decode' | 'response';
  cfRay?: string;
}

/**
 * Bucket a digest fetch failure into a closed, low-cardinality kind.
 *
 * `deadlineExpired` is whether the request's own timeout signal fired. Chrome
 * and Firefox reject with `TimeoutError` then, but Safari and every iOS browser
 * reject with `AbortError: Fetch is aborted`, so the name alone filed WebKit
 * timeouts under "other" (Sentry WORLDMONITOR-1D5).
 */
export function classifyDigestFetchFailure(error: unknown, deadlineExpired = false): DigestFetchFailureKind {
  const name = error instanceof Error || error instanceof DOMException ? error.name : '';
  const message = error instanceof Error || error instanceof DOMException ? error.message : String(error);
  if (name === 'TimeoutError') return 'timeout';
  if (name === 'AbortError' && deadlineExpired) return 'timeout';
  const status = /^HTTP (\d{3})$/.exec(message)?.[1];
  if (status) return status.startsWith('5') ? 'http-5xx' : 'http-4xx';
  if (message === 'digest returned 0 categories' || message === 'digest returned no stories') return 'empty-body';
  if (error instanceof TypeError) return 'network';
  return 'other';
}

/** Whether a digest carries at least one story. A copy without one shows nothing. */
export function digestHasItems(digest: ListFeedDigestResponse | null): boolean {
  if (!digest || typeof digest.categories !== 'object' || digest.categories === null) return false;
  return Object.values(digest.categories).some(bucket => Array.isArray(bucket?.items) && bucket.items.length > 0);
}

/**
 * What the user was left with after a failed digest request. `empty` is the
 * only outcome with no news on screen: no retained or saved copy, and no retry
 * that recovered.
 */
export function digestFailureOutcome(
  fallback: 'retained' | 'saved' | 'none',
  retry: 'none' | 'recovered' | 'failed',
): 'retained' | 'saved' | 'recovered' | 'empty' {
  if (fallback !== 'none') return fallback;
  return retry === 'recovered' ? 'recovered' : 'empty';
}

/** An unavailable digest may recover once the origin has content to serve. */
function isRetryableDigestFailure(error: unknown, deadlineExpired: boolean): boolean {
  if (error instanceof EmptyDigestError) return error.unavailable;
  const kind = classifyDigestFetchFailure(error, deadlineExpired);
  return kind === 'timeout' || kind === 'network' || kind === 'http-5xx';
}

// A stale response is always no-store. Only an explicit reset retires a
// saved edition on replay, including when the server fell back to English.
function shouldResetDigestCache(response: Response, data: ListFeedDigestResponse, crossLanguage: boolean): boolean {
  if (response.headers?.get?.('X-Digest-Reset-Cache') === '1') return true;
  return !crossLanguage && (data?.coverage?.state === 'complete' || data?.coverage?.state === 'partial')
    && !data.coverage.servedStale && /\bno-store\b/i.test(response.headers?.get?.('Cache-Control') ?? '');
}

class EmptyDigestError extends Error {
  readonly unavailable: boolean;
  readonly partial?: ListFeedDigestResponse;
  constructor(data: ListFeedDigestResponse, crossLanguage: boolean) {
    super('digest returned no stories');
    this.unavailable = data?.coverage?.state === 'unavailable';
    if (!crossLanguage && data?.coverage?.state === 'partial') this.partial = data;
  }
}

/**
 * Who sent a digest error response, read from what the browser can see.
 * A same-origin response shows every header: Vercel adds `x-vercel-id`, and
 * a Cloudflare challenge adds `cf-mitigated`. A cross-origin response from
 * the API host hides `x-vercel-id`, but it was readable only because it
 * carried our CORS headers.
 */
type DigestResponder = 'vercel' | 'cloudflare-challenge' | 'not-vercel' | 'cross-origin';

function digestResponder(resp: Response): DigestResponder {
  if (resp.headers.get('cf-mitigated')) return 'cloudflare-challenge';
  if (resp.type === 'cors') return 'cross-origin';
  return resp.headers.get('x-vercel-id') ? 'vercel' : 'not-vercel';
}

/** A non-2xx digest response. The message keeps the `HTTP <status>` shape the classifier reads. */
class DigestHttpError extends Error {
  readonly status: number;
  readonly responder: DigestResponder;

  constructor(resp: Response) {
    super(`HTTP ${resp.status}`);
    this.status = resp.status;
    this.responder = digestResponder(resp);
  }
}

/** A short, PII-free label for a digest failure: the error's name, or its type. */
function digestErrorName(error: unknown): string {
  const name = error instanceof Error || error instanceof DOMException ? error.name : typeof error;
  return (name || 'unknown').slice(0, 64);
}

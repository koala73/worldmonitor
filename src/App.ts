import type { Monitor, PanelConfig, MapLayers } from '@/types';
import { WEB_APP_ORIGIN } from '@/config/web-origin';
import {
  isStockResearchPath,
  stockResearchSymbolFromPath,
} from '@/features/stock-research/stock-research-route';
import { openExternalUrl } from '@/services/external-navigation';
import { normalizeExclusiveChoropleths } from '@/components/exclusive-choropleths';
import type { AppContext } from '@/app/app-context';
import type { LoadAllDataTrigger } from '@/app/viewport-hydration-ledger';
import { loadLivePanels, saveLivePanels } from '@/app/live-layout';
import { applyVisibleMapDimension } from '@/app/map-dimension-control';
import { localizeShellMeta } from '@/app/shell-meta';
import {
  REFRESH_INTERVALS,
  DEFAULT_PANELS,
  DEFAULT_MAP_LAYERS,
  MOBILE_DEFAULT_MAP_LAYERS,
  STORAGE_KEYS,
  SITE_VARIANT,
  ALL_PANELS,
  VARIANT_DEFAULTS,
  getEffectivePanelConfig,
  getInitialPanelSettingsForVariant,
  enforceFreePanelLimit,
  restoreFreeMapPanelAccess,
  restoreProGatedPanels,
  userSetPanelEnabled,
  shouldDeferFreeTierEnforcement,
  FREE_MAX_PANELS,
  FREE_MAX_SOURCES,
} from '@/config';
import {
  sanitizeLayersForVariant,
  sanitizeLockedLayers,
  sanitizeLockedLayersWithOwnership,
  restoreGateOwnedLockedLayers,
  mapLayerStatesEqual,
  shouldSanitizeLockedLayers,
} from '@/config/map-layer-definitions';
import type { MapVariant } from '@/config/map-layer-definitions';
import { getStoredMapModePreference } from '@/services/map-mode-preference';
import { applyCanadaRoadsOptInMigration } from '@/services/canada-roads-opt-in';
import {
  openStorageForBoot,
  cleanOldSnapshots,
} from '@/services/storage';
import { isOutagesConfigured } from '@/services/infrastructure';
import { isAisConfigured, initAisStream, disconnectAisStream } from '@/services/maritime';
import { enableFlightRuntime, stopLoadedFlightHistoryCleanup } from '@/services/military-flights-lazy';
import { enableVesselRuntime, stopLoadedVesselHistoryCleanup } from '@/services/military-vessels-lazy';
import { getBrowserTesterKey, isProUser, isProTierResolved, loadWidgets, subscribeWidgetAccess } from '@/services/widget-store';
import { startSelfHostKeyService } from '@/services/self-host-key';
import { mlWorker } from '@/services/ml-worker';
import { getAiFlowSettings, subscribeAiFlowChange, isHeadlineMemoryEnabled } from '@/services/ai-flow-settings';
import { startLearning } from '@/services/country-instability';
import {
  isMobileDevice,
  isQuotaError,
  loadFromStorage,
  markStorageQuotaExceeded,
  parseMapUrlState,
  isDashboardPath,
  readDashboardSearchQuery,
  saveToStorage,
  showToast,
} from '@/utils';
import { clearPanelSpans, invalidatePanelStorageCacheForKeys } from '@/utils/panel-storage';
import type { OrbitalShareLink } from '@/utils/urlState';
import { isMissionPromptUrlEligible } from '@/services/mission-presets';
import { scheduleOrbitalShareLink, takeOrbitalShareLink } from '@/app/orbital-share-link';
import { openStockDeepLink } from '@/app/stock-deep-link';
import { connectOrbitalLookupMap } from '@/services/orbital/lookup-host';
import { overlayHistory, type OverlayId } from '@/utils/overlay-history';
import type { SearchScope } from '@/components/search-scope';
import type { ParsedMapUrlState } from '@/utils';
import { markLcpDebug } from '@/utils/lcp-debug';
import { safeStorageGet, safeStorageSet, safeStorageSetChecked, safeStorageRemoveChecked } from '@/utils/safe-storage';
import type { ServiceStatusPanel } from '@/components/ServiceStatusPanel';
import type { MonitorPanel } from '@/components/MonitorPanel';
import type { StablecoinPanel } from '@/components/StablecoinPanel';
import type { EnergyCrisisPanel } from '@/components/EnergyCrisisPanel';
import type { ETFFlowsPanel } from '@/components/ETFFlowsPanel';
import type { MacroSignalsPanel } from '@/components/MacroSignalsPanel';
import type { FearGreedPanel } from '@/components/FearGreedPanel';
import type { HormuzPanel } from '@/components/HormuzPanel';
import type { StrategicPosturePanel } from '@/components/StrategicPosturePanel';
import type { StrategicRiskPanel } from '@/components/StrategicRiskPanel';
import type { GulfEconomiesPanel } from '@/components/GulfEconomiesPanel';
import type { GroceryBasketPanel } from '@/components/GroceryBasketPanel';
import type { BigMacPanel } from '@/components/BigMacPanel';
import type { FuelPricesPanel } from '@/components/FuelPricesPanel';
import type { FxPanel } from '@/components/FxPanel';
import type { FaoFoodPriceIndexPanel } from '@/components/FaoFoodPriceIndexPanel';
import type { OilInventoriesPanel } from '@/components/OilInventoriesPanel';
import type { PipelineStatusPanel } from '@/components/PipelineStatusPanel';
import type { InvestigationWarRoomPanel } from '@/components/InvestigationWarRoomPanel';
import type { StorageFacilityMapPanel } from '@/components/StorageFacilityMapPanel';
import type { FuelShortagePanel } from '@/components/FuelShortagePanel';
import type { EnergyDisruptionsPanel } from '@/components/EnergyDisruptionsPanel';
import type { EnergyRiskOverviewPanel } from '@/components/EnergyRiskOverviewPanel';
import type { GridDisruptionClockPanel } from '@/components/GridDisruptionClockPanel';
import type { ChokepointStripPanel } from '@/components/ChokepointStripPanel';
import type { ClimateNewsPanel } from '@/components/ClimateNewsPanel';
import type { ConsumerPricesPanel } from '@/components/ConsumerPricesPanel';
import type { DefensePatentsPanel } from '@/components/DefensePatentsPanel';
import type { MacroTilesPanel } from '@/components/MacroTilesPanel';
import type { FSIPanel } from '@/components/FSIPanel';
import type { NqPulsePanel } from '@/components/NqPulsePanel';
import type { NqCatalystsPanel } from '@/components/NqCatalystsPanel';
import type { YieldCurvePanel } from '@/components/YieldCurvePanel';
import type { EarningsCalendarPanel } from '@/components/EarningsCalendarPanel';
import type { MaterialEventsPanel } from '@/components/MaterialEventsPanel';
import type { EconomicCalendarPanel } from '@/components/EconomicCalendarPanel';
import type { CotPositioningPanel } from '@/components/CotPositioningPanel';
import type { LiquidityShiftsPanel } from '@/components/LiquidityShiftsPanel';
import type { NewsMarketCorrelationPanel } from '@/components/NewsMarketCorrelationPanel';
import type { PositioningPanel } from '@/components/PositioningPanel';
import type { GoldIntelligencePanel } from '@/components/GoldIntelligencePanel';
import {
  isDesktopRuntime,
  registerBrowserTesterKeyProvider,
  registerClerkTokenProvider,
  waitForSidecarReady,
} from '@/services/runtime';
import { cancelPrimedNewsDigest, primeNewsDigest } from '@/services/news-digest-prefetch';
import { hasPremiumAccess } from '@/services/panel-gating';
import { BETA_MODE } from '@/config/beta';
import { track, trackEvent, trackDeeplinkOpened, initAuthAnalytics } from '@/services/analytics';
import { preloadCountryGeometry, isCountryGeometryLoaded, getCountryNameByCode } from '@/services/country-geometry';
import { getCurrentLanguage, initI18n, t, I18N_RESOURCES_LOADED_EVENT, type I18nResourcesLoadedDetail } from '@/services/i18n';
import { initDeferredDashboardFonts } from '@/bootstrap/secondary-startup';
import { applyFontScale, FONT_SCALE_STORAGE_KEY } from '@/services/font-scale-settings';

import {
  CANADA_ARCTIC_OPT_IN_SOURCES,
  CANADA_DEPTH_OPT_IN_SOURCES,
  CRISIS_FLOOR_OPT_IN_SOURCES,
  CURATED_REGIONAL_OPT_IN_SOURCES,
  GERMAN_RSS_SOURCES,
  BRAZIL_OPT_IN_SOURCES,
  COUNTRY_COVERAGE_OPT_IN_SOURCES,
  PUBLISHER_DIRECT_OPT_IN_SOURCES,
  computeDefaultDisabledSources,
  computeLegacyDefaultDisabledSources,
  FEEDS_META as FEEDS,
  FREE_CAP_PROTECTED_SOURCES,
  FRONTLINE_EUROPE_PROTECTED_SOURCES,
  getLocaleBoostedSources,
  getStrategicDefaultSources,
  getTotalFeedCount,
  INTEL_SOURCES_META as INTEL_SOURCES,
} from '@/config/feeds-meta';
import {
  computeCapDisabledSources,
  findFullyDisabledCategories,
  inferExactSourceGateOwnership,
  reconcileSourceGateOwnership,
  restoreGateOwnedSources,
  selectSourcesUnderCap,
  stringSetsEqual,
} from '@/services/source-cap';
import {
  applyVariantPanelLayoutTransition,
  persistGateOwnershipTransition,
  resolveAppliedPanelLayoutVariant,
} from '@/services/variant-panel-ownership';
import {
  buildPreStrategicDefaultDisabledStates,
  buildRegionalFeedRolloutMigrationTargets,
} from '@/services/regional-feed-rollout';
import {
  cancelBootstrapSlowTier,
  fetchBootstrapData,
  getBootstrapHydrationState,
  markBootstrapAsLive,
  waitForBootstrapSlowTier,
  type BootstrapHydrationState,
} from '@/services/bootstrap';
import { ensureWmSession, installWmSessionFetchInterceptor, WM_SESSION_DEGRADED_EVENT, type WmSessionDegradedDetail } from '@/services/wm-session';
import { describeWmSessionDegradation, WM_SESSION_DEGRADED_FALLBACK_COPY } from '@/services/wm-session-copy';
import { describeFreshness } from '@/services/persistent-cache';
import { CountryIntelLazyManager } from '@/app/country-intel-lazy';
import { resolveCountryName } from '@/app/resolve-country-name';
import {
  DashboardBindingError,
  isWebMcpAbortError,
  raceWebMcpAbort,
  throwIfWebMcpAborted,
  type WebMcpAppBindings,
  type WebMcpExecutionOptions,
} from '@/services/webmcp';
import type { WebMcpLoadedAppBindings } from '@/app/webmcp-app-bindings';
import { WEBMCP_UI_READY_TIMEOUT_MS, waitForWebMcpUiReady } from '@/app/webmcp-ui-ready';
import type { MapLayerRuntimeAvailability } from '@/services/map-layer-runtime-availability';
import { refreshDataFreshnessFromHealth } from '@/services/health-freshness';
import { scheduleAfterFirstPaint } from '@/utils/after-paint';
import type { SearchManager } from '@/app/search-manager';
import { RefreshScheduler } from '@/app/refresh-scheduler';
import { PanelLayoutManager } from '@/app/panel-layout';
import { DataLoaderManager, NEWS_REFRESH_LANE } from '@/app/data-loader';
import { EventHandlerManager } from '@/app/event-handlers';
import {
  FreeTierGate,
  panelGateStateChanged,
  shouldRunCloudLegacyRecovery,
  sweepLegacyDisabledCustomWidgets,
} from '@/app/free-tier-gate';
import { healRawI18nKeysAfterLoad } from '@/utils/i18n-raw-key-healer';
import { startAccountAuthHandoff } from '@/app/account-auth-handoff';
import { TierPreferenceHandoff } from '@/app/tier-preference-handoff';
import { initialRegionFromCache, resolveUserRegion, resolvePreciseUserCoordinates, type PreciseCoordinates } from '@/utils/user-location';
import { showProBanner } from '@/components/ProBanner';
import type { BreakingAlert } from '@/services/breaking-news-alerts';
import { getAuthState, initAuthState, subscribeAuthState } from '@/services/auth-state';
import { installSignUpResume } from '@/services/sign-up-resume';
import { createSignUpResumeOverlay } from '@/components/SignUpResumeOverlay';
import {
  CLOUD_PREFS_APPLIED_EVENT,
  CLOUD_PREFS_SIGN_IN_TERMINAL_EVENT,
  getSyncVersion,
  hasPendingCloudPrefsRetry,
  install as installCloudPrefsSync,
  isCloudSyncEnabled,
  onSignIn as cloudPrefsSignIn,
  onSignOut as cloudPrefsSignOut,
  prepareSignInDirtyKeyOwnership,
  setCloudBlobApplyExclusions,
  dropSkippedCloudBlobValues,
  type CloudPrefsAppliedDetail,
  type CloudPrefsSignInTerminalDetail,
} from '@/utils/cloud-prefs-sync';
import { MARKET_WATCHLIST_EVENT } from '@/services/market-watchlist';
import { MARKET_CATALOG_SELECTION_STORAGE_KEY, MARKET_WATCHLIST_STORAGE_KEY } from '@/utils/sync-keys';
import { signOutTabSync, startTabSyncForUser, stopTabSync } from '@/services/tab-cloud-sync-lazy';

/**
 * Preference-blob keys that hold the active tab's panels. While tab records
 * sync (#11141) they own that state, so a blob from another device must not
 * overwrite the tab on screen. Uploads are unchanged.
 */
const TAB_SYNCED_BLOB_KEYS = ['worldmonitor-panels', 'panel-order', 'panel-order-bottom-set'] as const;
import {
  migrateFrontlineEuropeDefaultsV3,
  migrateStrategicDefaultsV4,
  migrateRegionalFeedRolloutDefaultsV5,
  migrateCanadaArcticOptInsV6,
  migrateCanadaDepthOptInsV7,
  migrateCrisisDeskOptInsV8,
  migrateCuratedRegionalOptInsV9,
  migrateGermanRssSourcesV10,
  migrateBrazilOptInsV11,
  migrateCountryCoverageOptInsV12,
  migratePublisherDirectOptInsV13,
} from '@/utils/cloud-prefs-migrations';
import {
  getConvexClient,
  getConvexApi,
  invalidateConvexAuthForSignOut,
  rebindConvexAuthForWatchHandoff,
  waitForConvexAuthForUser,
} from '@/services/convex-client';
import {
  assertAccountStillCurrent,
  isAccountStillCurrent,
  settleAccountOperation,
} from '@/services/account-operation';
import type { Id } from '../convex/_generated/dataModel';
import {
  beginEntitlementVerification,
  destroyEntitlementSubscription,
  getEntitlementState,
  initEntitlementSubscription,
  markEntitlementVerificationUnavailable,
  onEntitlementChange,
  resetEntitlementState,
  resetEntitlementVerification,
} from '@/services/entitlements';
import { watchDesktopCloudAccess } from '@/services/desktop-cloud-auth';
import { initSubscriptionWatch, destroySubscriptionWatch, openBillingPortal } from '@/services/billing';
import {
  captureBillingPortalIntentFromUrl,
  resumePendingBillingPortal,
} from '@/services/billing-portal-intent';
import { createAccountSettingsIntent } from '@/services/settings-account-intent';
import {
  createDigestTrialIntent,
  isCheckoutOrProFlow,
  loadDigestTrialNotice,
  startDigestTrialForUser,
} from '@/services/signup-lifecycle';
import {
  bindPromptToAccount,
  reserveD0Prompt,
  type D0PromptReservation,
} from '@/services/onboarding-prompt';
import { getClerkToken, isClerkAuthEnabled, isClerkReady, openSignIn, registerDashboardReloadGuard } from '@/services/clerk';
import { getLastViewedCountry } from '@/services/soft-wall';
import { followBeatWithRetry, followCountryWithRetry } from '@/app/soft-wall-controller';
import type { BeatId } from '../shared/beats';

// App already statically loads clerk.ts and widget-store.ts; register them with
// runtime.ts so enrichInitForPremium never needs a dynamic import() once the
// dashboard is running (a failed chunk import would otherwise stay cached and
// strip Authorization headers for the rest of the tab).
registerBrowserTesterKeyProvider(getBrowserTesterKey);
registerClerkTokenProvider(getClerkToken);
import {
  FREE_TIER_FOLLOW_LIMIT,
  WM_FOLLOWED_COUNTRIES_CAP_DROP,
  installFollowedCountriesAuthListener,
} from '@/services/followed-countries';
import {
  canResumeCheckoutAfterReload,
  capturePendingCheckoutIntentFromUrl,
  initCheckoutWatchers,
  loadPendingCheckoutIntent,
} from '@/services/checkout-boot-state';
import { CheckoutLoadRetryController } from '@/app/checkout-load-retry';
import { mountChannelReconnectNotice } from '@/app/channel-reconnect-notice';
import {
  clearStoredAnonIdentity,
  getFreshStoredAnonClaimToken,
  getStoredAnonId,
} from '@/services/anonymous-identity-storage';
import { captureReferralFromUrl } from '@/services/referral-capture';
import {
  businessInviteErrorKind,
  captureBusinessInviteFromUrl,
  clearPendingBusinessInvite,
  keepInviteAfterAttempt,
  loadPendingBusinessInvite,
} from '@/services/business-invite-capture';
import { nextPrimeRetryDelayMs } from '@/utils/prime-retry';

/** Look-ahead margin for viewport-gated panel priming and refresh scheduling. */
const DEFAULT_VIEWPORT_MARGIN_PX = 400;
// CorrelationEngine + its 4 adapters are dynamic-imported at the post-loadAllData
// run site (#4486) so the engine bytes stay off the eager boot graph. The TYPE is
// referenced via the inline `import(...)` type in app-context.ts (erased at build).
import type { CorrelationPanel } from '@/components/CorrelationPanel';
import { CORRELATION_DOMAINS } from '@/types/correlation';
import { closestEventTarget } from '@/utils/event-element';

const CYBER_LAYER_ENABLED = import.meta.env.VITE_ENABLE_CYBER_LAYER === 'true';
const FREE_MAP_PANEL_ACCESS_KEY = 'worldmonitor-free-map-panel-access-v1';
const CW_PRO_GATE_RECOVERY_KEY = 'worldmonitor-cw-pro-gate-recovery-v1';
const CW_PRO_GATE_CLOUD_RECOVERY_BASELINE_KEY = 'worldmonitor-cw-pro-gate-cloud-recovery-baseline-v1';
const CW_PRO_GATE_CLOUD_RECOVERY_APPLIED_KEY = 'worldmonitor-cw-pro-gate-cloud-recovery-applied-v1';
type SignalModalInstance = import('@/components/SignalModal').SignalModal;

export type { CountryBriefSignals } from '@/app/app-context';

/** Names from STORAGE_KEYS.disabledFeeds, or `fallback` when the value is missing or holds no usable list. */
function loadDisabledFeedList(fallback: string[]): string[];
function loadDisabledFeedList(fallback: null): string[] | null;
function loadDisabledFeedList(fallback: string[] | null): string[] | null {
  const stored = loadFromStorage<unknown>(STORAGE_KEYS.disabledFeeds, fallback);
  if (!Array.isArray(stored)) return fallback;
  const names = stored.filter((name): name is string => typeof name === 'string');
  // A saved [] means every source is on; a list with no names left in it does not.
  return names.length > 0 || stored.length === 0 ? names : fallback;
}

/**
 * Settings import used to accept any value for this list (#12725). Replace a damaged one,
 * because reading it as an empty list turns every source on. Returns the list to use, or
 * null when nothing is stored. Full variant only: the others have no default-off sources.
 */
function repairDisabledFeedList(userLang: string): string[] | null {
  const saved = safeStorageGet(STORAGE_KEYS.disabledFeeds);
  if (saved === null) return null;
  const list = loadDisabledFeedList(null) ?? computeDefaultDisabledSources(userLang);
  if (saved !== JSON.stringify(list)) saveToStorage(STORAGE_KEYS.disabledFeeds, list);
  return list;
}

export class App {
  private state: AppContext;
  private resumeBillingPortal(capturedThisLoad = false): Promise<boolean> {
    return resumePendingBillingPortal({
      getUserId: () => getAuthState().user?.id,
      openAuth: () => this.state.authModal?.open(),
      openPortal: () => openBillingPortal(),
      notify: (message) => showToast(message),
    }, capturedThisLoad);
  }

  // /dashboard?settings=account: opens Settings on Account once the session settles.
  private readonly accountSettingsIntent = createAccountSettingsIntent({
    getAuth: () => {
      const session = getAuthState();
      return { isPending: session.isPending, userId: session.user?.id ?? null };
    },
    canSignIn: () => isClerkAuthEnabled(),
    isSignInReady: () => isClerkReady(),
    openAccount: () => this.state.unifiedSettings?.open('account'),
    openSettings: () => this.state.unifiedSettings?.open(),
    openSignIn: () => this.state.authModal?.open(),
  });
  private removeDashboardReloadGuard?: () => void;
  private unsubAccountSettingsIntent: (() => void) | null = null;
  private disposeReconnectNotice: (() => void) | null = null;

  private readonly digestTrialIntent = createDigestTrialIntent({
    getAuth: () => {
      const session = getAuthState();
      return { isPending: session.isPending, userId: session.user?.id ?? null };
    },
    isSignInReady: () => isClerkReady(),
    openSignIn: () => openSignIn('trial'),
    openTrialConfirm: (userId, source) => {
      void this.openDigestTrialConfirm(userId, undefined, source ?? 's0');
    },
  });
  private unsubDigestTrialIntent: (() => void) | null = null;
  private disposeDigestTrialOverlay: (() => void) | null = null;
  private digestTrialD0Reservation: D0PromptReservation | null = null;

  private async openDigestTrialConfirm(
    userId: string,
    countryCode?: string,
    source: 's0' | 's1' | 'soft_wall' = 's0',
    beatId?: BeatId,
  ): Promise<void> {
    const reservation = this.digestTrialD0Reservation ?? reserveD0Prompt();
    this.digestTrialD0Reservation = reservation;
    if (this.state.isDestroyed || getAuthState().user?.id !== userId) {
      this.digestTrialD0Reservation?.release();
      this.digestTrialD0Reservation = null;
      return;
    }
    let mountSignupLifecycleOverlay: typeof import('@/components/SignupLifecycleOverlay').mountSignupLifecycleOverlay;
    try {
      ({ mountSignupLifecycleOverlay } = await import('@/components/SignupLifecycleOverlay'));
    } catch (err) {
      console.warn('[signup-lifecycle] failed to load trial confirmation overlay', err);
      if (source === 's0' || source === 's1') this.digestTrialIntent.restore();
      this.digestTrialD0Reservation?.release();
      this.digestTrialD0Reservation = null;
      return;
    }
    // An account that already has (or had) a trial sees that, not a second offer.
    const notice = await (source === 's0'
      ? loadDigestTrialNotice(userId)
      : loadDigestTrialNotice(userId, source));
    if (this.state.isDestroyed || getAuthState().user?.id !== userId) {
      this.digestTrialD0Reservation?.release();
      this.digestTrialD0Reservation = null;
      return;
    }
    const emailVerified = getAuthState().user?.emailVerified === true;
    const overlay = mountSignupLifecycleOverlay({
      mode:
        source === 'soft_wall'
          ? 'soft-wall-confirm'
          : source === 's1'
            ? 's1-confirm'
            : 's0-confirm',
      emailVerified,
      recentCountryCode: beatId ? null : (countryCode ?? getLastViewedCountry()?.code ?? null),
      recentBeatId: beatId ?? null,
      notice,
      deps: {
        startTrial: (trialSource) => startDigestTrialForUser(userId, trialSource),
        followCountry: (code) => followCountryWithRetry(userId, code, {
          isStillActive: () => !this.state.isDestroyed && getAuthState().user?.id === userId,
        }),
        followBeat: (id) => followBeatWithRetry(userId, id, {
          isStillActive: () => !this.state.isDestroyed && getAuthState().user?.id === userId,
        }),
        openNotificationsSettings: () => this.state.unifiedSettings?.open('notifications'),
      },
    });
    this.digestTrialD0Reservation = null;
    this.disposeDigestTrialOverlay?.();
    this.disposeDigestTrialOverlay = bindPromptToAccount(overlay, userId, subscribeAuthState);
  }

  private pendingDeepLinkCountry: string | null = null;
  private pendingDeepLinkExpanded = false;
  private pendingDeepLinkStoryCode: string | null = null;
  private pendingDeepLinkChokepoint: string | null = null;
  private pendingDeepLinkSearchQuery: string | null = null;
  private pendingOrbitalShareLink: OrbitalShareLink | null = null;
  private cancelOrbitalShareLink: (() => void) | null = null;
  private chokepointDeepLinkTimer: number | null = null;
  private stockDeepLinkTimer: number | null = null;
  // At most one automatic precise mobile recenter per startup (#7778). Set
  // when the late position callback fires; cleared on destroy/re-init so a new
  // App instance gets its own single attempt.
  private autoGeoRecenterApplied = false;

  private panelLayout: PanelLayoutManager;
  private dataLoader: DataLoaderManager;
  private eventHandlers: EventHandlerManager;
  private searchManager: SearchManager | null = null;
  private searchManagerLoad: Promise<SearchManager> | null = null;
  private signalModalLoad: Promise<SignalModalInstance> | null = null;
  // Monotonic epoch: every openSearch() call supersedes earlier in-flight ones.
  // searchToggleDesiredOpen accumulates the net intent of rapid Cmd+K presses
  // while the lazy chunk loads (XOR: odd → open, even → cancel). (#4403 review)
  private openSearchEpoch = 0;
  private searchToggleDesiredOpen = false;
  private latestSearchAdsb: Parameters<SearchManager['updateFlightSource']>[0] = [];
  private latestSearchMilitary: Parameters<SearchManager['updateFlightSource']>[1] = [];
  private latestSearchAdsbUpdatedAt = 0;
  private countryIntel: CountryIntelLazyManager;
  private refreshScheduler: RefreshScheduler;

  private modules: { destroy(): void }[] = [];
  private unsubAiFlow: (() => void) | null = null;
  private unsubFreeTier: (() => void) | null = null;
  private unsubEntitlementPremiumLoaders: (() => void) | null = null;
  private unsubWidgetAccessPremiumLoaders: (() => void) | null = null;
  private unsubDesktopCloudAccess: (() => void) | null = null;
  /**
   * Boot epoch for optional local-AI continuations (#7779). destroy() bumps
   * it first so a stale detached continuation from a torn-down App can never
   * download a model or restart the shared worker a fresh same-document App
   * reuses. Continuations also check state.isDestroyed directly.
   */
  private localAiInitEpoch = 0;
  // Resolves once Phase-4 UI modules have initialised so WebMCP bindings can
  // await readiness before dispatching into UI managers. Avoids the startup
  // race where an agent discovers a tool via early registerTool and invokes it
  // before the manager that owns its target is ready.
  private uiReady!: Promise<void>;
  private resolveUiReady!: () => void;
  private appDestroyed!: Promise<void>;
  private resolveAppDestroyed!: () => void;
  // Returned by registerWebMcpTools in browser runtimes — aborting it removes
  // late-provider listeners and unregisters every accepted tool. destroy()
  // triggers it so test harnesses / same-document re-inits don't accumulate
  // duplicate registrations.
  private webMcpController: AbortController | null = null;
  // Cancels App-owned waits that have already entered a callback. Distinct from
  // the tool-invocation caller signal, and from webMcpController which only
  // unregisters tools — aborting registration does not stop an in-flight waiter.
  private readonly lifecycleController = new AbortController();
  private visiblePanelPrimed = new Set<string>();
  /**
   * Per-pass viewport results, or null outside a pass. See
   * {@link primeViewportNearCache}.
   */
  private viewportNearCache: Map<string, boolean> | null = null;
  /** Consecutive prime failures per key, for the retry backoff. */
  private visiblePanelPrimeFailures = new Map<string, number>();
  /** Earliest `Date.now()` at which a failed prime key may be retried. */
  private visiblePanelPrimeRetryAt = new Map<string, number>();
  private visiblePanelPrimeRaf: number | null = null;
  private visiblePanelPrimeFullPass = false;
  private viewportHydrationReady = false;
  private viewportHydrationReadyAt = 0;
  private slowTierWaitTimedOut = false;
  /** Scroll/resize register at readiness; marks/primes arm only after fan-out. */
  private viewportTriggersArmed = false;
  private followedCountriesCapDropToastTimer: number | null = null;
  private bootstrapHydrationState: BootstrapHydrationState = getBootstrapHydrationState();
  private cachedModeBannerEl: HTMLElement | null = null;
  private pendingCloudRecoverySyncVersion: number | undefined;
  /** Token of the in-flight preference handoff, so the cloud-applied event can release it. */
  private pendingPreferenceHandoffGeneration: number | undefined;
  private readonly tierPreferenceHandoff = new TierPreferenceHandoff();
  private readonly handleWmSessionDegraded = (event?: Event): void => {
    if (!this.state.isDestroyed) {
      // Pre-#5674 bundles in long-lived tabs can still dispatch a plain Event
      // with no detail; fall back to the cookie wording those users used to get.
      const reason = (event as CustomEvent<WmSessionDegradedDetail> | undefined)?.detail?.reason;
      showToast(
        reason
          ? describeWmSessionDegradation(reason)
          : WM_SESSION_DEGRADED_FALLBACK_COPY,
      );
    }
  };
  private readonly handleViewportPrime = (event?: Event): void => {
    if (!this.viewportHydrationReady || this.state.isDestroyed) return;
    // The catch-up scan after fan-out covers early viewport changes without
    // replaying their scroll events as viewport-trigger marks. (#5876)
    if (!this.viewportTriggersArmed) return;
    if (
      event &&
      this.viewportHydrationReadyAt > 0 &&
      event.timeStamp < this.viewportHydrationReadyAt
    ) {
      return;
    }
    if (
      event?.type === 'scroll' &&
      event.target instanceof Element &&
      !event.target.matches('.main-content, .panels-grid')
    ) {
      return;
    }
    // A resize can move panels across layout breakpoints, so it keeps a full
    // pass. A scroll only needs data for panels entering range for the first
    // time; re-running loaded panels re-fetched their data on every frame.
    if (event?.type === 'resize') this.visiblePanelPrimeFullPass = true;
    else this.panelLayout.updatePanelLookahead(true);
    if (this.visiblePanelPrimeRaf !== null) return;
    this.visiblePanelPrimeRaf = window.requestAnimationFrame(() => {
      this.visiblePanelPrimeRaf = null;
      const trigger: LoadAllDataTrigger = this.visiblePanelPrimeFullPass ? 'full' : 'viewport';
      this.visiblePanelPrimeFullPass = false;
      markLcpDebug('wm:hydration:viewport-trigger');
      void this.primeVisiblePanelData();
      // loadAllData covers panels primeVisiblePanelData does not (news,
      // markets, intelligence, fred, …). Now that bootstrap runs with
      // forceAll=false, below-fold panels need this re-trigger on scroll
      // so their data lands when they enter the viewport.
      void this.dataLoader.loadAllData(false, trigger);
    });
  };
  private readonly handleConnectivityChange = (): void => {
    this.updateConnectivityUi();
    this.panelLayout.updatePanelLookahead();
  };
  private readonly handleI18nResourcesLoaded = (ev: Event): void => {
    const language = (ev as CustomEvent<I18nResourcesLoadedDetail>).detail?.language;
    if (language !== 'en') return;
    // Scope this to the app container: body-level modals are user-opened after
    // startup, by which point the full English bundle should already be loaded.
    healRawI18nKeysAfterLoad(this.state.container, t);
  };
  private readonly handleFollowedCountriesCapDrop = (ev: Event): void => {
    const detail = (ev as CustomEvent<{ kept?: unknown; dropped?: unknown }>).detail;
    const dropped = typeof detail?.dropped === 'number' ? detail.dropped : 0;
    const kept = typeof detail?.kept === 'number' ? detail.kept : FREE_TIER_FOLLOW_LIMIT;
    if (dropped <= 0) return;
    this.showFollowedCountriesCapDropToast(kept, dropped);
  };
  private readonly handleCloudPrefsApplied = (ev: Event): void => {
    const detail = (ev as CustomEvent<CloudPrefsAppliedDetail>).detail;
    const keys = detail?.keys ?? [];
    this.applyCloudSyncedPrefsToRuntime(keys, detail?.syncVersion);
    if (keys.includes(MARKET_WATCHLIST_STORAGE_KEY) || keys.includes(MARKET_CATALOG_SELECTION_STORAGE_KEY)) {
      window.dispatchEvent(new Event(MARKET_WATCHLIST_EVENT));
    }
  };
  private readonly getMapLayerRuntimeAvailability = (): MapLayerRuntimeAvailability => ({
    cyberLayerEnabled: CYBER_LAYER_ENABLED,
    aisConfigured: isAisConfigured(),
    outagesAvailable: isOutagesConfigured() !== false,
  });
  private readonly handleCloudPrefsSignInTerminal = (ev: Event): void => {
    const detail = (ev as CustomEvent<CloudPrefsSignInTerminalDetail>).detail;
    const pendingGeneration = this.pendingPreferenceHandoffGeneration;
    if (
      detail?.origin !== 'sign-in'
      || pendingGeneration === undefined
      || detail.handoffGeneration !== pendingGeneration
    ) {
      return;
    }

    const currentUserId = getAuthState().user?.id ?? null;
    if (this.tierPreferenceHandoff.complete(
      pendingGeneration,
      detail.accountId,
      currentUserId,
    )) {
      this.pendingPreferenceHandoffGeneration = undefined;
      // A terminal sign-in attempt is the only handoff release signal. Run
      // one complete pass even when the cloud blob changed no local keys.
      this.reconcileTierOwnedPreferences();
    }
  };

  /** Another window saved a list this one keeps in memory and would otherwise write back over it. */
  private readonly handleSharedPreferenceStorage = (ev: Pick<StorageEvent, 'key' | 'newValue'>): void => {
    if (!ev.newValue) return;
    if (ev.key === STORAGE_KEYS.monitors) {
      const monitorPanel = this.state.panels['monitors'] as MonitorPanel | undefined;
      if (monitorPanel?.hasUnsavedChanges()) return;
      this.applyCloudSyncedPrefsToRuntime([ev.key]);
      return;
    }
    if (ev.key === STORAGE_KEYS.disabledFeeds) {
      this.applyCloudSyncedPrefsToRuntime([ev.key]);
    }
  };

  private applyCloudSyncedPrefsToRuntime(keys: readonly string[], cloudSyncVersion?: number): void {
    if (keys.length === 0) return;

    const keySet = new Set(keys);
    // An ownership-only event can mean the cloud preference write failed.
    // Retain the ownership of that unchanged baseline until preferences land.
    if (this.state.pendingSourcePreferences && keySet.has(STORAGE_KEYS.disabledFeeds)) {
      const cloudGateOwned = new Set(loadFromStorage<string[]>(STORAGE_KEYS.sourceGateOwnership, []));
      this.state.pendingSourcePreferences.baselineGateOwned = cloudGateOwned;
      this.state.pendingSourcePreferences.gateOwned = cloudGateOwned;
      this.state.pendingSourcePreferences.fallbackDisabledSources = undefined;
    }
    // Apply the landed selection before enforcement, which can defer while
    // entitlement is unresolved even after the preference handoff completes.
    let damagedListFallback: string[] = [];
    if (keySet.has(STORAGE_KEYS.disabledFeeds)) {
      if (SITE_VARIANT === 'full') {
        damagedListFallback = repairDisabledFeedList(this.currentSourceCapLanguage()) ?? [];
      }
      const disabled = new Set(loadDisabledFeedList(damagedListFallback));
      for (const [name, value] of this.state.pendingSourcePreferences?.edits ?? []) {
        if (value) disabled.add(name);
        else disabled.delete(name);
      }
      this.state.disabledSources = disabled;
    }
    let freeTierLimitsInvoked = false;
    const tierReconciliationDeferred = this.shouldDeferTierPreferenceReconciliation();
    invalidatePanelStorageCacheForKeys(keys);

    if (keySet.has(FONT_SCALE_STORAGE_KEY)) {
      applyFontScale();
    }

    if (keySet.has(STORAGE_KEYS.panels)) {
      // Cloud can reconcile before Clerk/Convex finishes settling. Preserve
      // the first panel-bearing cloud generation so a later Pro callback can
      // still run the bounded legacy recovery pass.
      if (cloudSyncVersion !== undefined && this.pendingCloudRecoverySyncVersion === undefined) {
        this.pendingCloudRecoverySyncVersion = cloudSyncVersion;
      }
      this.state.panelSettings = loadFromStorage<Record<string, PanelConfig>>(
        STORAGE_KEYS.panels,
        this.state.panelSettings,
      );
      // The account's layout replaced whatever tab the live keys held, and this window now shows it.
      this.state.liveLayout?.claimApplied(
        keySet.has(this.state.PANEL_ORDER_KEY),
        keySet.has(`${this.state.PANEL_ORDER_KEY}-bottom-set`),
      );
      // Reconcile the freshly applied snapshot against the current
      // entitlement: a cloud blob written while the tier was unknown can carry
      // a stale free-tier clamp, and `proGated` markers travel with it, so the
      // targeted restore inside enforceFreeTierLimits puts those panels back.
      // Returns false while the tier is still unresolved — the fallback below
      // then just re-renders the snapshot, which is all this handler did
      // before reconciliation moved here.
      const reconciledPanelSettings = tierReconciliationDeferred
        ? false
        : this.enforceFreeTierLimits(cloudSyncVersion);
      freeTierLimitsInvoked = !tierReconciliationDeferred;
      if (!reconciledPanelSettings) {
        this.panelLayout.applyPanelSettings();
        this.state.unifiedSettings?.refreshPanelToggles();
      }
    }

    const panelOrderKey = this.state.PANEL_ORDER_KEY;
    if (keySet.has(panelOrderKey) || keySet.has(`${panelOrderKey}-bottom-set`)) {
      this.panelLayout.applySavedPanelOrder();
    }

    if (
      (keySet.has(STORAGE_KEYS.mapLayers) || keySet.has(STORAGE_KEYS.mapLayerGateOwnership))
      && !this.state.initialUrlState?.layers
    ) {
      let nextLayers = normalizeExclusiveChoropleths(
        sanitizeLayersForVariant(
          loadFromStorage<MapLayers>(STORAGE_KEYS.mapLayers, this.state.mapLayers),
          SITE_VARIANT as MapVariant,
        ),
        this.state.mapLayers,
      );
      // #6045 — clear locked premium layers once free-tier is settled.
      // Skip while entitlement is still resolving so Pro users don't lose
      // resilienceScore during the Clerk/Convex boot window.
      if (!tierReconciliationDeferred) {
        nextLayers = this.sanitizeMapLayersForTier(nextLayers);
      }
      if (!CYBER_LAYER_ENABLED) nextLayers.cyberThreats = false;
      if (!mapLayerStatesEqual(this.state.mapLayers, nextLayers)) {
        this.state.mapLayers = nextLayers;
        this.state.map?.setLayers(nextLayers);
        this.dataLoader.syncDataFreshnessWithLayers();
      }
    }

    if (keySet.has(STORAGE_KEYS.mapMode)) {
      const mode = getStoredMapModePreference();
      if (this.state.map) {
        void applyVisibleMapDimension(this.state, mode === 'globe' ? '3d' : '2d');
      }
    }

    if (
      keySet.has(STORAGE_KEYS.disabledFeeds)
      || keySet.has(STORAGE_KEYS.sourceGateOwnership)
    ) {
      // A cloud generation can contain only source preferences. Re-run the
      // cap even when no panel snapshot arrived, then reload storage because
      // enforcement may have persisted additional auto-disabled sources.
      if (!tierReconciliationDeferred && !freeTierLimitsInvoked) {
        this.enforceFreeTierLimits(cloudSyncVersion);
      }
      if (!this.state.pendingSourcePreferences) {
        this.state.disabledSources = new Set(loadDisabledFeedList(damagedListFallback));
      }
      this.state.unifiedSettings?.refreshSourceToggles();
    }

    if (keySet.has(STORAGE_KEYS.monitors)) {
      this.state.monitors = loadFromStorage<Monitor[]>(STORAGE_KEYS.monitors, []);
      const monitorPanel = this.state.panels['monitors'] as MonitorPanel | undefined;
      monitorPanel?.setMonitors(this.state.monitors);
      this.dataLoader.updateMonitorResults();
    }
  }

  private isPanelNearViewport(panelId: string, marginPx = DEFAULT_VIEWPORT_MARGIN_PX): boolean {
    if (marginPx === DEFAULT_VIEWPORT_MARGIN_PX && this.viewportNearCache) {
      const cached = this.viewportNearCache.get(panelId);
      if (cached !== undefined) return cached;
    }
    const panel = this.state.panels[panelId] as { isNearViewport?: (marginPx?: number) => boolean } | undefined;
    return panel?.isNearViewport?.(marginPx) ?? false;
  }

  /**
   * Read every mounted panel's viewport state in one uninterrupted pass (#4487).
   *
   * `Panel.isNearViewport` calls `getComputedStyle` AND `getBoundingClientRect`,
   * both of which force style/layout. `primeVisiblePanelData` gates ~48 panels,
   * and a passing gate synchronously enters the panel's loader, several of which
   * write DOM before their first await (`showLoading` / `renderPanel`). That made
   * the pass read → write → read → write, so each read re-flushed a layout the
   * previous write had just invalidated — up to 48 forced layouts in one task,
   * dispatched from a scroll handler's rAF.
   *
   * Reading everything first means one flush, then writes only. The results are
   * valid for the whole synchronous pass: nothing scrolls or resizes mid-task.
   */
  private primeViewportNearCache(): void {
    const cache = new Map<string, boolean>();
    for (const [id, panel] of Object.entries(this.state.panels)) {
      const near = panel as { isNearViewport?: (marginPx?: number) => boolean } | undefined;
      cache.set(id, near?.isNearViewport?.(DEFAULT_VIEWPORT_MARGIN_PX) ?? false);
    }
    this.viewportNearCache = cache;
  }

  private isAnyPanelNearViewport(panelIds: string[], marginPx = DEFAULT_VIEWPORT_MARGIN_PX): boolean {
    return panelIds.some((panelId) => this.isPanelNearViewport(panelId, marginPx));
  }

  private shouldRefreshIntelligence(): boolean {
    return this.isAnyPanelNearViewport(['cii', 'strategic-risk', 'strategic-posture'])
      || !!this.state.countryBriefPage?.isVisible();
  }

  private shouldRefreshFirms(): boolean {
    return this.isPanelNearViewport('satellite-fires');
  }

  private shouldRefreshCorrelation(): boolean {
    return this.isAnyPanelNearViewport(['military-correlation', 'escalation-correlation', 'economic-correlation', 'disaster-correlation']);
  }

  private getCachedBootstrapUpdatedAt(): number | null {
    const cachedTierTimestamps = Object.values(this.bootstrapHydrationState.tiers)
      .filter((tier) => tier.source === 'cached')
      .map((tier) => tier.updatedAt)
      .filter((value): value is number => typeof value === 'number' && Number.isFinite(value));

    if (cachedTierTimestamps.length === 0) return null;
    return Math.min(...cachedTierTimestamps);
  }

  private updateConnectivityUi(): void {
    const statusIndicator = this.state.container.querySelector('.status-indicator');
    const statusLabel = statusIndicator?.querySelector('span:last-child');
    const online = typeof navigator === 'undefined' ? true : navigator.onLine !== false;
    // Only treat a complete cache fallback (no live data at all) as "cached" for UI purposes.
    // 'mixed' means live data was partially fetched — showing "Live data unavailable" would be misleading.
    const usingCachedBootstrap = this.bootstrapHydrationState.source === 'cached';
    const cachedUpdatedAt = this.getCachedBootstrapUpdatedAt();

    let statusMode: 'live' | 'cached' | 'unavailable' = 'live';
    let bannerMessage: string | null = null;

    if (!online) {
      // Offline: show banner regardless of mixed/cached (any cached data is better than nothing)
      const hasAnyCached = this.bootstrapHydrationState.source === 'cached' || this.bootstrapHydrationState.source === 'mixed';
      if (hasAnyCached) {
        statusMode = 'cached';
        const offlineCachedAt = this.bootstrapHydrationState.tiers
          ? Math.min(...Object.values(this.bootstrapHydrationState.tiers)
              .filter((tier) => tier.source === 'cached' || tier.source === 'mixed')
              .map((tier) => tier.updatedAt)
              .filter((v): v is number => typeof v === 'number' && Number.isFinite(v)))
          : NaN;
        const freshness = Number.isFinite(offlineCachedAt) ? describeFreshness(offlineCachedAt) : t('common.cached').toLowerCase();
        bannerMessage = t('connectivity.offlineCached', { freshness });
      } else {
        statusMode = 'unavailable';
        bannerMessage = t('connectivity.offlineUnavailable');
      }
    } else if (usingCachedBootstrap) {
      statusMode = 'cached';
      const freshness = cachedUpdatedAt ? describeFreshness(cachedUpdatedAt) : t('common.cached').toLowerCase();
      bannerMessage = t('connectivity.cachedFallback', { freshness });
    }

    if (statusIndicator && statusLabel) {
      statusIndicator.classList.toggle('status-indicator--cached', statusMode === 'cached');
      statusIndicator.classList.toggle('status-indicator--unavailable', statusMode === 'unavailable');
      statusLabel.textContent = statusMode === 'live'
        ? t('header.live')
        : statusMode === 'cached'
          ? t('header.cached')
          : t('header.unavailable');
    }

    if (bannerMessage) {
      if (!this.cachedModeBannerEl) {
        this.cachedModeBannerEl = document.createElement('div');
        // CSS disables pointer events on this status-only container. Keep its descendants
        // non-interactive unless the banner interaction model is updated with it.
        this.cachedModeBannerEl.className = 'cached-mode-banner';
        this.cachedModeBannerEl.setAttribute('role', 'status');
        this.cachedModeBannerEl.setAttribute('aria-live', 'polite');

        const badge = document.createElement('span');
        badge.className = 'cached-mode-banner__badge';
        const text = document.createElement('span');
        text.className = 'cached-mode-banner__text';
        this.cachedModeBannerEl.append(badge, text);

        const header = this.state.container.querySelector('.header');
        if (header?.parentElement) {
          header.insertAdjacentElement('afterend', this.cachedModeBannerEl);
        } else {
          this.state.container.prepend(this.cachedModeBannerEl);
        }
      }

      this.cachedModeBannerEl.classList.toggle('cached-mode-banner--unavailable', statusMode === 'unavailable');
      const badge = this.cachedModeBannerEl.querySelector('.cached-mode-banner__badge')!;
      const text = this.cachedModeBannerEl.querySelector('.cached-mode-banner__text')!;
      badge.textContent = statusMode === 'cached' ? t('header.cached') : t('header.unavailable');
      text.textContent = bannerMessage;
      return;
    }

    this.cachedModeBannerEl?.remove();
    this.cachedModeBannerEl = null;
  }

  private async primeVisiblePanelData(forceAll = false): Promise<void> {
    const tasks: Promise<unknown>[] = [];
    const now = Date.now();
    const primeTask = (key: string, task: () => Promise<unknown>): void => {
      if (this.visiblePanelPrimed.has(key) || this.state.inFlight.has(key)) return;
      // A failed prime is never recorded as primed, so without this a fast-failing
      // endpoint re-enters on every scroll frame forever (#4487).
      const retryAt = this.visiblePanelPrimeRetryAt.get(key);
      if (retryAt !== undefined && now < retryAt) return;
      const wrapped = (async () => {
        this.state.inFlight.add(key);
        try {
          await task();
          this.visiblePanelPrimed.add(key);
          this.visiblePanelPrimeFailures.delete(key);
          this.visiblePanelPrimeRetryAt.delete(key);
        } catch (err) {
          const failures = (this.visiblePanelPrimeFailures.get(key) ?? 0) + 1;
          this.visiblePanelPrimeFailures.set(key, failures);
          this.visiblePanelPrimeRetryAt.set(key, Date.now() + nextPrimeRetryDelayMs(failures));
          throw err;
        } finally {
          this.state.inFlight.delete(key);
        }
      })();
      tasks.push(wrapped);
    };

    const shouldPrime = (id: string): boolean => forceAll || this.isPanelNearViewport(id);
    const shouldPrimeAny = (ids: string[]): boolean => forceAll || this.isAnyPanelNearViewport(ids);

    // Every layout read for this pass happens here, before any gate can enter a
    // loader that writes DOM. `forceAll` skips the gates entirely, so it needs no
    // reads at all.
    if (!forceAll) this.primeViewportNearCache();

    if (shouldPrime('service-status')) {
      const panel = this.state.panels['service-status'] as ServiceStatusPanel | undefined;
      if (panel) primeTask('service-status', () => panel.fetchStatus());
    }
    if (shouldPrime('macro-signals')) {
      const panel = this.state.panels['macro-signals'] as MacroSignalsPanel | undefined;
      if (panel) primeTask('macro-signals', () => panel.fetchData());
    }
    if (shouldPrime('fear-greed')) {
      const panel = this.state.panels['fear-greed'] as FearGreedPanel | undefined;
      if (panel) primeTask('fear-greed', () => panel.fetchData());
    }
    if (shouldPrime('hormuz-tracker')) {
      const panel = this.state.panels['hormuz-tracker'] as HormuzPanel | undefined;
      if (panel) primeTask('hormuz-tracker', () => panel.fetchData());
    }
    if (shouldPrime('etf-flows')) {
      const panel = this.state.panels['etf-flows'] as ETFFlowsPanel | undefined;
      if (panel) primeTask('etf-flows', () => panel.fetchData());
    }
    if (shouldPrime('stablecoins')) {
      const panel = this.state.panels.stablecoins as StablecoinPanel | undefined;
      if (panel) primeTask('stablecoins', () => panel.fetchData());
    }
    if (shouldPrime('energy-crisis')) {
      const panel = this.state.panels['energy-crisis'] as EnergyCrisisPanel | undefined;
      if (panel) primeTask('energy-crisis', () => panel.fetchData());
    }
    if (shouldPrime('telegram-intel')) {
      primeTask('telegram-intel', () => this.dataLoader.loadTelegramIntel());
    }
    if (shouldPrime('x-intel')) {
      primeTask('x-intel', () => this.dataLoader.loadXIntel());
    }
    if (shouldPrime('ukraine-sirens')) {
      primeTask('ukraine-sirens', () => this.dataLoader.loadUkraineAlerts());
    }
    if (shouldPrime('gulf-economies')) {
      const panel = this.state.panels['gulf-economies'] as GulfEconomiesPanel | undefined;
      if (panel) primeTask('gulf-economies', () => panel.fetchData());
    }
    if (shouldPrime('grocery-basket')) {
      const panel = this.state.panels['grocery-basket'] as GroceryBasketPanel | undefined;
      if (panel) primeTask('grocery-basket', () => panel.fetchData());
    }
    if (shouldPrime('bigmac')) {
      const panel = this.state.panels['bigmac'] as BigMacPanel | undefined;
      if (panel) primeTask('bigmac', () => panel.fetchData());
    }
    if (shouldPrime('fuel-prices')) {
      const panel = this.state.panels['fuel-prices'] as FuelPricesPanel | undefined;
      if (panel) primeTask('fuel-prices', () => panel.fetchData());
    }
    if (shouldPrime('fx')) {
      const panel = this.state.panels['fx'] as FxPanel | undefined;
      if (panel) primeTask('fx', () => panel.fetchData());
    }
    if (shouldPrime('fao-food-price-index')) {
      const panel = this.state.panels['fao-food-price-index'] as FaoFoodPriceIndexPanel | undefined;
      if (panel) primeTask('fao-food-price-index', () => panel.fetchData());
    }
    if (shouldPrime('oil-inventories')) {
      const panel = this.state.panels['oil-inventories'] as OilInventoriesPanel | undefined;
      if (panel) primeTask('oil-inventories', () => panel.fetchData());
    }
    // Energy Atlas panels — each self-fetches via bootstrap cache + RPC fallback
    // (scripts/seed-pipelines-{gas,oil}.mjs, seed-storage-facilities.mjs,
    // seed-fuel-shortages.mjs, seed-energy-disruptions.mjs). Without these
    // primeTask wires the panels sit at showLoading() forever because
    // Panel's constructor calls showLoading() but nothing else triggers
    // fetchData() on attach — App.ts's primeTask table is the sole
    // near-viewport kickoff path.
    if (shouldPrime('pipeline-status')) {
      const panel = this.state.panels['pipeline-status'] as PipelineStatusPanel | undefined;
      if (panel) primeTask('pipeline-status', () => panel.fetchData());
    }
    if (shouldPrime('investigation-war-room')) {
      const panel = this.state.panels['investigation-war-room'] as InvestigationWarRoomPanel | undefined;
      if (panel && !panel.hasStartedFetch()) primeTask('investigation-war-room', () => panel.fetchData());
    }
    if (shouldPrime('storage-facility-map')) {
      const panel = this.state.panels['storage-facility-map'] as StorageFacilityMapPanel | undefined;
      if (panel) primeTask('storage-facility-map', () => panel.fetchData());
    }
    if (shouldPrime('fuel-shortages')) {
      const panel = this.state.panels['fuel-shortages'] as FuelShortagePanel | undefined;
      if (panel) primeTask('fuel-shortages', () => panel.fetchData());
    }
    if (shouldPrime('energy-disruptions')) {
      const panel = this.state.panels['energy-disruptions'] as EnergyDisruptionsPanel | undefined;
      if (panel) primeTask('energy-disruptions', () => panel.fetchData());
    }
    if (shouldPrime('energy-risk-overview')) {
      const panel = this.state.panels['energy-risk-overview'] as EnergyRiskOverviewPanel | undefined;
      if (panel) primeTask('energy-risk-overview', () => panel.fetchData());
    }
    if (shouldPrime('grid-disruption-clock')) {
      const panel = this.state.panels['grid-disruption-clock'] as GridDisruptionClockPanel | undefined;
      if (panel) primeTask('grid-disruption-clock', () => panel.fetchData());
    }
    if (shouldPrime('chokepoint-strip')) {
      // Without this primeTask entry the panel mounts via panel-layout.ts and
      // ENERGY_PANELS but its constructor only calls showLoading() — fetchData()
      // never fires, so the panel sits at "Loading..." forever. Hard-learned in
      // PR #3386; tracked as skill panel-stuck-loading-means-missing-primetask.
      const panel = this.state.panels['chokepoint-strip'] as ChokepointStripPanel | undefined;
      if (panel) primeTask('chokepoint-strip', () => panel.fetchData());
    }
    if (shouldPrime('climate-news')) {
      const panel = this.state.panels['climate-news'] as ClimateNewsPanel | undefined;
      if (panel) primeTask('climate-news', () => panel.fetchData());
    }
    if (shouldPrime('consumer-prices')) {
      const panel = this.state.panels['consumer-prices'] as ConsumerPricesPanel | undefined;
      if (panel) primeTask('consumer-prices', () => panel.fetchData());
    }
    if (shouldPrime('defense-patents')) {
      const panel = this.state.panels['defense-patents'] as DefensePatentsPanel | undefined;
      if (panel) primeTask('defense-patents', () => { panel.refresh(); return Promise.resolve(); });
    }
    if (shouldPrime('macro-tiles')) {
      const panel = this.state.panels['macro-tiles'] as MacroTilesPanel | undefined;
      if (panel) primeTask('macro-tiles', () => panel.fetchData());
    }
    if (shouldPrime('fsi')) {
      const panel = this.state.panels['fsi'] as FSIPanel | undefined;
      if (panel) primeTask('fsi', () => panel.fetchData());
    }
    if (shouldPrime('nq-pulse')) {
      const panel = this.state.panels['nq-pulse'] as NqPulsePanel | undefined;
      if (panel) primeTask('nq-pulse', () => panel.fetchData());
    }
    if (shouldPrime('nq-catalysts')) {
      const panel = this.state.panels['nq-catalysts'] as NqCatalystsPanel | undefined;
      if (panel) primeTask('nq-catalysts', () => panel.fetchData());
    }
    if (shouldPrime('yield-curve')) {
      const panel = this.state.panels['yield-curve'] as YieldCurvePanel | undefined;
      if (panel) primeTask('yield-curve', () => panel.fetchData());
    }
    if (shouldPrime('earnings-calendar')) {
      const panel = this.state.panels['earnings-calendar'] as EarningsCalendarPanel | undefined;
      if (panel) primeTask('earnings-calendar', () => panel.fetchData());
    }
    if (shouldPrime('material-events')) {
      const panel = this.state.panels['material-events'] as MaterialEventsPanel | undefined;
      if (panel) primeTask('material-events', () => panel.fetchData());
    }
    if (shouldPrime('economic-calendar')) {
      const panel = this.state.panels['economic-calendar'] as EconomicCalendarPanel | undefined;
      if (panel) primeTask('economic-calendar', () => panel.fetchData());
    }
    if (shouldPrime('cot-positioning')) {
      const panel = this.state.panels['cot-positioning'] as CotPositioningPanel | undefined;
      if (panel) primeTask('cot-positioning', () => panel.fetchData());
    }
    if (shouldPrime('liquidity-shifts')) {
      const panel = this.state.panels['liquidity-shifts'] as LiquidityShiftsPanel | undefined;
      if (panel) primeTask('liquidity-shifts', () => panel.fetchData());
    }
    if (shouldPrime('positioning-247')) {
      const panel = this.state.panels['positioning-247'] as PositioningPanel | undefined;
      if (panel) primeTask('positioning-247', () => panel.fetchData());
    }
    if (shouldPrime('gold-intelligence')) {
      const panel = this.state.panels['gold-intelligence'] as GoldIntelligencePanel | undefined;
      if (panel) primeTask('gold-intelligence', () => panel.fetchData());
    }
    if (shouldPrime('aaii-sentiment')) {
      primeTask('aaiiSentiment', () => this.dataLoader.loadAaiiSentiment());
    }
    if (shouldPrime('market-breadth')) {
      primeTask('marketBreadth', () => this.dataLoader.loadMarketBreadth());
    }
    if (shouldPrime('news-market-correlation')) {
      const panel = this.state.panels['news-market-correlation'] as NewsMarketCorrelationPanel | undefined;
      if (panel) primeTask('news-market-correlation', () => panel.fetchData());
    }
    if (shouldPrimeAny(['markets', 'heatmap', 'commodities', 'crypto', 'energy-complex', 'economic-correlation'])) {
      primeTask('markets', () => this.dataLoader.loadMarkets());
    }
    if (shouldPrime('polymarket')) {
      primeTask('predictions', () => this.dataLoader.loadPredictions());
    }
    if (shouldPrime('economic')) {
      primeTask('fred', () => this.dataLoader.loadFredData());
      primeTask('spending', () => this.dataLoader.loadGovernmentSpending());
      primeTask('bis', () => this.dataLoader.loadBisData());
    }
    if (shouldPrime('global-procurement') && hasPremiumAccess()) {
      primeTask('global-tenders', () => this.dataLoader.loadGlobalTenders());
    }
    if (shouldPrime('energy-complex')) {
      primeTask('oil', () => this.dataLoader.loadOilAnalytics());
    }
    // trade-policy moved into the _wmAccess block below — see fix for
    // anonymous 401 bug where loadTradePolicy fired 6 PRO-gated RPCs
    // unconditionally on every page load.
    if (shouldPrime('supply-chain')) {
      primeTask('supplyChain', () => this.dataLoader.loadSupplyChain());
    }
    if (shouldPrime('china-corridors')) {
      primeTask('chinaCorridors', () => this.dataLoader.loadChinaCorridors({ skipIfPopulated: true }));
    }
    if (shouldPrime('china-activity-nowcast')) {
      primeTask('chinaActivityNowcast', () => this.dataLoader.loadChinaActivityNowcast({ skipIfPopulated: true }));
    }
    if (shouldPrime('cross-source-signals')) {
      primeTask('crossSourceSignals', () => this.dataLoader.loadCrossSourceSignals());
    }

    const _wmAccess = hasPremiumAccess();
    if (_wmAccess) {
      if (shouldPrime('trade-policy')) {
        primeTask('tradePolicy', () => this.dataLoader.loadTradePolicy());
      }
      if (shouldPrime('stock-analysis')) {
        primeTask('stockAnalysis', () => this.dataLoader.loadStockAnalysis());
      }
      if (shouldPrime('stock-backtest')) {
        primeTask('stockBacktest', () => this.dataLoader.loadStockBacktest());
      }
      if (shouldPrime('daily-market-brief')) {
        primeTask('dailyMarketBrief', () => this.dataLoader.loadDailyMarketBrief());
      }
      if (shouldPrime('market-implications')) {
        primeTask('marketImplications', () => this.dataLoader.loadMarketImplications());
      }
    }

    // Gates are done; the cached geometry must not outlive the synchronous pass
    // or a later scroll would be gated on a stale rect.
    this.viewportNearCache = null;

    if (tasks.length > 0) {
      await Promise.allSettled(tasks);
    }
  }

  constructor(containerId: string) {
    const el = document.getElementById(containerId);
    if (!el) throw new Error(`Container ${containerId} not found`);

    this.uiReady = new Promise<void>((resolve) => {
      this.resolveUiReady = resolve;
    });
    this.appDestroyed = new Promise<void>((resolve) => {
      this.resolveAppDestroyed = resolve;
    });

    const PANEL_ORDER_KEY = 'panel-order';
    const PANEL_SPANS_KEY = 'worldmonitor-panel-spans';
    const PANEL_ORDER_MIGRATION_KEY = 'worldmonitor-panel-order-v1.9';
    const LAYOUT_RESET_MIGRATION_KEY = 'worldmonitor-layout-reset-v2.5';

    const isMobile = isMobileDevice();
    const isDesktopApp = isDesktopRuntime();
    const monitors = loadFromStorage<Monitor[]>(STORAGE_KEYS.monitors, []);

    // Use mobile-specific defaults on first load (no saved layers)
    const defaultLayers = isMobile ? MOBILE_DEFAULT_MAP_LAYERS : DEFAULT_MAP_LAYERS;

    let mapLayers: MapLayers;
    let panelSettings: Record<string, PanelConfig>;

    // Panels that must survive variant switches: desktop config, user-created widgets, MCP panels.
    const isDynamicPanel = (k: string) => !ALL_PANELS[k] && (k === 'runtime-config' || k.startsWith('cw-') || k.startsWith('mcp-'));

    const currentVariant = SITE_VARIANT;
    let appliedPanelLayoutVariant: string | null = null;
    let storageAvailable = true;
    try {
      appliedPanelLayoutVariant = resolveAppliedPanelLayoutVariant({
        appliedVariant: localStorage.getItem(STORAGE_KEYS.panelLayoutVariant),
        legacyVariant: localStorage.getItem(STORAGE_KEYS.variant),
        currentVariant,
        validVariants: new Set(Object.keys(VARIANT_DEFAULTS)),
        persistAppliedVariant: (variant) => {
          localStorage.setItem(STORAGE_KEYS.panelLayoutVariant, variant);
          return true;
        },
      });
      const probeKey = 'wm-storage-capability-probe';
      localStorage.setItem(probeKey, '1');
      localStorage.removeItem(probeKey);
    } catch {
      storageAvailable = false;
    }

    // Blocked storage is a supported no-persistence mode. Seed the same
    // defaults as a first visit and skip migrations that only mutate storage.
    if (!storageAvailable) {
      mapLayers = normalizeExclusiveChoropleths(
        sanitizeLayersForVariant({ ...defaultLayers }, currentVariant as MapVariant), null,
      );
      panelSettings = getInitialPanelSettingsForVariant(currentVariant);
    } else if (appliedPanelLayoutVariant !== currentVariant) {
      // Variant changed - reset all settings to variant defaults.
      console.log(`[App] Variant check: applied="${appliedPanelLayoutVariant}", current="${currentVariant}"`);
      // Variant changed — seed new variant's panels, disable panels not in the new variant
      console.log('[App] Variant changed - seeding new defaults, disabling cross-variant panels');
      // Reset map layers for the new variant (map layers are not user-personalized the same way)
      localStorage.removeItem(STORAGE_KEYS.mapLayers);
      // Write an explicit empty set rather than removing the key: cloud sync
      // now tolerates an ABSENT ownership sidecar (a row that predates it must
      // not delete local ownership), so a genuine variant-reset clear only
      // propagates cross-device when it is an explicit value.
      localStorage.setItem(STORAGE_KEYS.mapLayerGateOwnership, '[]');
      mapLayers = normalizeExclusiveChoropleths(
        sanitizeLayersForVariant({ ...defaultLayers }, currentVariant as MapVariant), null,
      );
      // Load existing panel prefs (if any), disable panels not belonging to the new variant
      const newVariantKeys = new Set(VARIANT_DEFAULTS[currentVariant] ?? []);
      // The floating launcher needs a registered panel even when its grid tile is disabled.
      newVariantKeys.add('chat-analyst');
      const hadLegacyPanelLayoutState = localStorage.getItem(PANEL_ORDER_KEY) !== null
        || localStorage.getItem(PANEL_SPANS_KEY) !== null;
      panelSettings = applyVariantPanelLayoutTransition({
        currentVariant,
        panelSettings: loadFromStorage<Record<string, PanelConfig>>(STORAGE_KEYS.panels, {}),
        variantPanelKeys: newVariantKeys,
        isDynamicPanel,
        getDefaultPanel: (key) => getEffectivePanelConfig(key, currentVariant),
        // Use the throwing primitive here so the transition helper advances
        // the applied-layout marker only after the panel blob is durable.
        persistPanels: (next) => localStorage.setItem(STORAGE_KEYS.panels, JSON.stringify(next)),
        persistAppliedVariant: (variant) => {
          // Both markers advance HERE, inside the helper's success path, and
          // never after a failed panel write. Advancing the legacy key
          // unconditionally used to erase the retry: on the next boot
          // resolveAppliedPanelLayoutVariant would see a null applied marker
          // beside a legacy key already equal to the current variant, take its
          // SEEDING branch, and silently record the failed reset as applied.
          //
          // Order is load-bearing: the legacy key (read by bootstrap/theme and
          // by SITE_VARIANT on desktop) goes first, and the applied-layout
          // marker — the "this layout is durable" flag — goes last.
          localStorage.setItem(STORAGE_KEYS.variant, variant);
          localStorage.setItem(STORAGE_KEYS.panelLayoutVariant, variant);
        },
      });
      if (
        !hadLegacyPanelLayoutState
        && localStorage.getItem(STORAGE_KEYS.panelLayoutVariant) === currentVariant
      ) {
        try {
          localStorage.setItem(PANEL_ORDER_MIGRATION_KEY, 'done');
          localStorage.setItem(LAYOUT_RESET_MIGRATION_KEY, 'done');
        } catch {
          // Blocked storage leaves the legacy migrations eligible for a later retry.
        }
      }
    } else {
      mapLayers = normalizeExclusiveChoropleths(
        sanitizeLayersForVariant(
          loadFromStorage<MapLayers>(STORAGE_KEYS.mapLayers, defaultLayers),
          currentVariant as MapVariant,
        ), null,
      );
      // #6045 — heal stuck locked layers from pre-gate localStorage once free
      // tier is settled. Do not run while Pro status is still resolving.
      // Persist immediately so dirty storage doesn't reintroduce the layer.
      mapLayers = this.sanitizeMapLayersForTier(mapLayers);

      mapLayers = applyCanadaRoadsOptInMigration(
        mapLayers,
        localStorage,
        (layers) => saveToStorage(STORAGE_KEYS.mapLayers, layers),
      );

      panelSettings = loadFromStorage<Record<string, PanelConfig>>(
        STORAGE_KEYS.panels,
        DEFAULT_PANELS
      );

      // One-time migration: preserve user preferences across panel key renames.
      const PANEL_KEY_RENAMES_MIGRATION_KEY = 'worldmonitor-panel-key-renames-v2.6.8';
      if (!localStorage.getItem(PANEL_KEY_RENAMES_MIGRATION_KEY)) {
        let migrated = false;
        const keyRenames: Array<[string, string]> = [
          ['live-youtube', 'live-webcams'],
          ['pinned-webcams', 'windy-webcams'],
          ...(SITE_VARIANT === 'finance' ? [['regulation', 'fin-regulation'] as [string, string]] : []),
        ];
        // In non-finance variants, 'regulation' was dead config (no feeds). Just prune it.
        if (SITE_VARIANT !== 'finance' && panelSettings['regulation']) {
          delete panelSettings['regulation'];
          migrated = true;
        }
        for (const [legacyKey, nextKey] of keyRenames) {
          if (!panelSettings[legacyKey] || panelSettings[nextKey]) continue;
          panelSettings[nextKey] = {
            ...DEFAULT_PANELS[nextKey],
            ...panelSettings[legacyKey],
            name: DEFAULT_PANELS[nextKey]?.name ?? panelSettings[legacyKey].name,
          };
          delete panelSettings[legacyKey];
          migrated = true;
        }
        // Also migrate saved panel order/bottom-set entries for renamed keys
        for (const [legacyKey, nextKey] of keyRenames) {
          for (const orderKey of [PANEL_ORDER_KEY, PANEL_ORDER_KEY + '-bottom-set', PANEL_ORDER_KEY + '-bottom']) {
            try {
              const raw = localStorage.getItem(orderKey);
              if (!raw) continue;
              const arr = JSON.parse(raw);
              if (!Array.isArray(arr)) continue;
              const idx = arr.indexOf(legacyKey);
              if (idx !== -1) { arr[idx] = nextKey; localStorage.setItem(orderKey, JSON.stringify(arr)); migrated = true; }
            } catch { /* corrupt storage, skip */ }
          }
        }
        if (migrated) saveToStorage(STORAGE_KEYS.panels, panelSettings);
        localStorage.setItem(PANEL_KEY_RENAMES_MIGRATION_KEY, 'done');
      }

      // Merge in any panels from ALL_PANELS that didn't exist when settings were saved
      for (const key of Object.keys(ALL_PANELS)) {
        if (!(key in panelSettings)) {
          const config = getEffectivePanelConfig(key, SITE_VARIANT);
          const isInVariant = (VARIANT_DEFAULTS[SITE_VARIANT] ?? []).includes(key);
          panelSettings[key] = { ...config, enabled: isInVariant && config.enabled };
        }
      }

      // One-time migration: expose all panels to existing users (previously variant-gated)
      const UNIFIED_MIGRATION_KEY = 'worldmonitor-unified-panels-v1';
      if (!localStorage.getItem(UNIFIED_MIGRATION_KEY)) {
        const variantDefaults = new Set(VARIANT_DEFAULTS[SITE_VARIANT] ?? []);
        for (const key of Object.keys(ALL_PANELS)) {
          if (!(key in panelSettings)) {
            const config = getEffectivePanelConfig(key, SITE_VARIANT);
            panelSettings[key] = { ...config, enabled: variantDefaults.has(key) && config.enabled };
          }
        }
        saveToStorage(STORAGE_KEYS.panels, panelSettings);
        localStorage.setItem(UNIFIED_MIGRATION_KEY, 'done');
      }

      // One-time migration: fix happy variant sessions that got cross-variant panels enabled
      // (regression from #1911 unified panel registry which failed to disable non-variant panels on variant switch)
      const HAPPY_PANEL_FIX_KEY = 'worldmonitor-happy-panel-fix-v1';
      if (SITE_VARIANT === 'happy' && !localStorage.getItem(HAPPY_PANEL_FIX_KEY)) {
        const happyKeys = new Set(VARIANT_DEFAULTS['happy'] ?? []);
        let fixed = false;
        for (const key of Object.keys(panelSettings)) {
          const config = panelSettings[key];
          if (
            !happyKeys.has(key)
            && !isDynamicPanel(key)
            && config
            && (config.enabled || config.proGated)
          ) {
            userSetPanelEnabled(config, false);
            fixed = true;
          }
        }
        if (fixed) saveToStorage(STORAGE_KEYS.panels, panelSettings);
        localStorage.setItem(HAPPY_PANEL_FIX_KEY, 'done');
      }

      console.log('[App] Loaded panel settings from storage:', Object.entries(panelSettings).filter(([_, v]) => !v.enabled).map(([k]) => k));

      // One-time migration: reorder panels for existing users (v1.9 panel layout)
      if (!localStorage.getItem(PANEL_ORDER_MIGRATION_KEY)) {
        const savedOrder = localStorage.getItem(PANEL_ORDER_KEY);
        if (savedOrder) {
          try {
            const order: string[] = JSON.parse(savedOrder);
            const priorityPanels = ['insights', 'strategic-posture', 'cii', 'strategic-risk'];
            const filtered = order.filter(k => !priorityPanels.includes(k) && k !== 'live-news');
            const liveNewsIdx = order.indexOf('live-news');
            const newOrder = liveNewsIdx !== -1 ? ['live-news'] : [];
            newOrder.push(...priorityPanels.filter(p => order.includes(p)));
            newOrder.push(...filtered);
            localStorage.setItem(PANEL_ORDER_KEY, JSON.stringify(newOrder));
            console.log('[App] Migrated panel order to v1.9 layout');
          } catch {
            // Invalid saved order, will use defaults
          }
        }
        localStorage.setItem(PANEL_ORDER_MIGRATION_KEY, 'done');
      }

      // Tech variant migration: move insights to top (after live-news)
      if (currentVariant === 'tech') {
        const TECH_INSIGHTS_MIGRATION_KEY = 'worldmonitor-tech-insights-top-v1';
        if (!localStorage.getItem(TECH_INSIGHTS_MIGRATION_KEY)) {
          const savedOrder = localStorage.getItem(PANEL_ORDER_KEY);
          if (savedOrder) {
            try {
              const order: string[] = JSON.parse(savedOrder);
              const filtered = order.filter(k => k !== 'insights' && k !== 'live-news');
              const newOrder: string[] = [];
              if (order.includes('live-news')) newOrder.push('live-news');
              if (order.includes('insights')) newOrder.push('insights');
              newOrder.push(...filtered);
              localStorage.setItem(PANEL_ORDER_KEY, JSON.stringify(newOrder));
              console.log('[App] Tech variant: Migrated insights panel to top');
            } catch {
              // Invalid saved order, will use defaults
            }
          }
          localStorage.setItem(TECH_INSIGHTS_MIGRATION_KEY, 'done');
        }
      }
    }

    if (storageAvailable) {
      // One-time migration: prune removed panel keys from stored settings and order
      const PANEL_PRUNE_KEY = 'worldmonitor-panel-prune-v1';
      if (!localStorage.getItem(PANEL_PRUNE_KEY)) {
        const validKeys = new Set(Object.keys(ALL_PANELS));
        let pruned = false;
        for (const key of Object.keys(panelSettings)) {
          if (!validKeys.has(key) && key !== 'runtime-config') {
            delete panelSettings[key];
            pruned = true;
          }
        }
        if (pruned) saveToStorage(STORAGE_KEYS.panels, panelSettings);
        for (const orderKey of [PANEL_ORDER_KEY, PANEL_ORDER_KEY + '-bottom-set', PANEL_ORDER_KEY + '-bottom']) {
          try {
            const raw = localStorage.getItem(orderKey);
            if (!raw) continue;
            const arr = JSON.parse(raw);
            if (!Array.isArray(arr)) continue;
            const filtered = arr.filter((k: string) => validKeys.has(k));
            if (filtered.length !== arr.length) localStorage.setItem(orderKey, JSON.stringify(filtered));
          } catch { localStorage.removeItem(orderKey); }
        }
        localStorage.setItem(PANEL_PRUNE_KEY, 'done');
      }

      // One-time migration: clear stale panel ordering and sizing state
      if (!localStorage.getItem(LAYOUT_RESET_MIGRATION_KEY)) {
        const hadSavedOrder = !!localStorage.getItem(PANEL_ORDER_KEY);
        const hadSavedSpans = !!localStorage.getItem(PANEL_SPANS_KEY);
        if (hadSavedOrder || hadSavedSpans) {
          localStorage.removeItem(PANEL_ORDER_KEY);
          localStorage.removeItem(PANEL_ORDER_KEY + '-bottom');
          localStorage.removeItem(PANEL_ORDER_KEY + '-bottom-set');
          clearPanelSpans();
          console.log('[App] Applied layout reset migration (v2.5): cleared panel order/spans');
        }
        localStorage.setItem(LAYOUT_RESET_MIGRATION_KEY, 'done');
      }
    }

    // Desktop key management panel must always remain accessible in Tauri.
    if (isDesktopApp) {
      if (!panelSettings['runtime-config'] || !panelSettings['runtime-config'].enabled) {
        panelSettings['runtime-config'] = {
          ...panelSettings['runtime-config'],
          name: panelSettings['runtime-config']?.name ?? 'Desktop Configuration',
          enabled: true,
          priority: panelSettings['runtime-config']?.priority ?? 2,
        };
        saveToStorage(STORAGE_KEYS.panels, panelSettings);
      }
    }

    const initialUrlState: ParsedMapUrlState | null = parseMapUrlState(window.location.search, mapLayers);
    if (initialUrlState.layers) {
      mapLayers = normalizeExclusiveChoropleths(
        sanitizeLayersForVariant(initialUrlState.layers, currentVariant as MapVariant), null,
      );
      // #6045 — URL layer deep-links also cannot force locked layers on for free users.
      // Ephemeral: the link is a view, so it must not overwrite the stored
      // preference or touch gate ownership in either direction.
      mapLayers = this.sanitizeMapLayersForTier(mapLayers, undefined, { ephemeralSnapshot: true });
      initialUrlState.layers = mapLayers;
    }
    if (!CYBER_LAYER_ENABLED) {
      mapLayers.cyberThreats = false;
    }
    let sessionDisabledSources: string[] | undefined = currentVariant === 'full' && !storageAvailable
      ? computeDefaultDisabledSources(this.currentSourceCapLanguage())
      : undefined;
    let sourcePreferencesMissing = !storageAvailable;
    const sessionSourceEdits = new Map<string, boolean>();
    const pendingSourceMigrationMarkers: string[] = sessionDisabledSources
      ? [
        'worldmonitor-country-coverage-optin-v1',
        'worldmonitor-brazil-optin-v1',
        'worldmonitor-publisher-direct-optin-v1',
      ]
      : [];
    // One-time migration: reduce default-enabled sources (full variant only)
    if (currentVariant === 'full' && storageAvailable) {
      const baseKey = 'worldmonitor-sources-reduction-v3';
      const userLang = this.currentSourceCapLanguage();
      const frontlineKey = 'worldmonitor-frontline-europe-enable-v1';
      const strategicKey = 'worldmonitor-strategic-defaults-enable-v1';
      const regionalRolloutKey = 'worldmonitor-regional-feed-rollout-reconcile-v1';
      const canadaArcticKey = 'worldmonitor-canada-arctic-optin-v1';
      const canadaDepthKey = 'worldmonitor-canada-depth-optin-v1';
      const crisisDeskOptInKey = 'worldmonitor-crisis-desk-optin-v1';
      const curatedRegionalOptInKey = 'worldmonitor-curated-regional-optin-v1';
      const germanRssKey = 'worldmonitor-german-rss-sources-v1';

      const savedList = repairDisabledFeedList(userLang);
      // The repair could not be saved, so it applies to this session only.
      if (savedList !== null && loadDisabledFeedList(null) === null) sessionDisabledSources = savedList;

      // A brand-new profile has no stored disabledFeeds yet. computeDefaultDisabledSources(userLang)
      // already incorporates every default-on, opt-in, and locale-boosted source in the current
      // catalog, so replaying the v3..v10 returning-user migrations is a ~75ms no-op.
      const needsSourceSeed = savedList === null;
      // A stored list can lack the base marker because storage rejected it, not because the
      // profile predates it. No country-coverage source existed before the base migration, so a
      // list that names one was seeded from a later catalog and holds user choices that the
      // migrations below must not reset, even if their markers are rejected again.
      const lacksBaseMarker = !needsSourceSeed && !safeStorageGet(baseKey);
      const unmarkedList = lacksBaseMarker ? loadDisabledFeedList(null) : null;
      const unmarkedSources = new Set<string>(unmarkedList ?? []);
      const settledMigrations = new Set<string>();
      if (unmarkedList !== null && (safeStorageGet('worldmonitor-country-coverage-optin-v1') !== null
        || COUNTRY_COVERAGE_OPT_IN_SOURCES.some(name => unmarkedSources.has(name)))) {
        settledMigrations.add('worldmonitor-country-coverage-optin-v1');
        // Each later rollout needs its own evidence: the list can predate it.
        if (BRAZIL_OPT_IN_SOURCES.some(name => unmarkedSources.has(name))) {
          settledMigrations.add('worldmonitor-brazil-optin-v1');
        }
        if (PUBLISHER_DIRECT_OPT_IN_SOURCES.some(name => unmarkedSources.has(name))) {
          settledMigrations.add('worldmonitor-publisher-direct-optin-v1');
        }
        // The boost enables all of its sources at once, so most of them being enabled means it ran.
        // Going by one source would let a single manual choice pass for the boost, or undo it.
        const boosted = getLocaleBoostedSources(userLang);
        const boostOnly = userLang === 'en' ? [] : computeDefaultDisabledSources().filter(name => boosted.has(name));
        if (boostOnly.filter(name => !unmarkedSources.has(name)).length > boostOnly.length / 2) {
          settledMigrations.add(`worldmonitor-locale-boost-${userLang}`);
        }
      }
      if (settledMigrations.size > 0 || (needsSourceSeed && !safeStorageGet(baseKey))) {
        // Markers go first because removing them after a failed list save needs no free space.
        // The base marker goes last so that it never claims a migration that is still unmarked.
        const migrationKeys = [
          frontlineKey,
          strategicKey,
          regionalRolloutKey,
          canadaArcticKey,
          canadaDepthKey,
          crisisDeskOptInKey,
          curatedRegionalOptInKey,
          germanRssKey,
          ...(needsSourceSeed && userLang !== 'en' ? [`worldmonitor-locale-boost-${userLang}`] : []),
          ...settledMigrations,
          baseKey,
        ];
        const marked = migrationKeys.every(key => safeStorageSetChecked(key, 'done'));
        if (needsSourceSeed) {
          const defaultDisabled = computeDefaultDisabledSources(userLang);
          if (marked && saveToStorage(STORAGE_KEYS.disabledFeeds, defaultDisabled)) {
            const total = getTotalFeedCount();
            console.log(`[App] Sources reduction: ${defaultDisabled.length} disabled, ${total - defaultDisabled.length} enabled`);
          } else {
            for (const key of migrationKeys) safeStorageRemoveChecked(key);
          }
        }
      } else {
        if (!localStorage.getItem(baseKey)) {
          const defaultDisabled = computeDefaultDisabledSources();
          saveToStorage(STORAGE_KEYS.disabledFeeds, defaultDisabled);
          localStorage.setItem(baseKey, 'done');
          const total = getTotalFeedCount();
          console.log(`[App] Sources reduction: ${defaultDisabled.length} disabled, ${total - defaultDisabled.length} enabled`);
        }
        // #5949 — re-enable Ukraine/Poland frontline sources for profiles that
        // still have the untouched pre-#5949 default disabled set. An exact-set
        // guard is important here: a customized disabledFeeds set is user
        // intent, and must not be rewritten by the startup migration.
        if (!localStorage.getItem(frontlineKey)) {
          const frontline = new Set<string>(FRONTLINE_EUROPE_PROTECTED_SOURCES);
          const legacyDefaultDisabled = new Set(computeLegacyDefaultDisabledSources());
          const legacyCapDisabled = computeCapDisabledSources(
            FEEDS,
            INTEL_SOURCES,
            new Set(computeDefaultDisabledSources()),
            FREE_MAX_SOURCES,
          );
          const current = loadDisabledFeedList([]);
          const migrated = migrateFrontlineEuropeDefaultsV3(
            { [STORAGE_KEYS.disabledFeeds]: JSON.stringify(current) },
            legacyDefaultDisabled,
            frontline,
            legacyCapDisabled,
          );
          const updated = JSON.parse(migrated[STORAGE_KEYS.disabledFeeds] as string) as string[];
          if (updated.length !== current.length) {
            saveToStorage(STORAGE_KEYS.disabledFeeds, updated);
            console.log(
              `[App] Frontline Europe enable (#5949): re-enabled ${current.length - updated.length} source(s)`,
            );
          }
          localStorage.setItem(frontlineKey, 'done');
        }
        // #6000 — re-enable strategic defaults for profiles created before the
        // flag became part of the canonical default set. An exact-set guard is
        // required: a customized disabledFeeds set is user intent and must not
        // be rewritten by a startup migration.
        if (!localStorage.getItem(strategicKey)) {
          const current = loadDisabledFeedList([]);
          const migrated = migrateStrategicDefaultsV4(
            { [STORAGE_KEYS.disabledFeeds]: JSON.stringify(current) },
            new Set(),
            getStrategicDefaultSources(),
            new Set(),
            buildPreStrategicDefaultDisabledStates(FREE_MAX_SOURCES, userLang),
          );
          const updated = JSON.parse(migrated[STORAGE_KEYS.disabledFeeds] as string) as string[];
          if (updated.length !== current.length) {
            saveToStorage(STORAGE_KEYS.disabledFeeds, updated);
            console.log(
              `[App] Strategic defaults enable (#6000): re-enabled ${current.length - updated.length} source(s)`,
            );
          }
          localStorage.setItem(strategicKey, 'done');
        }
        // #5975/#5976/#5977/#5980 — reconcile the regional feed wave for
        // returning denylist profiles. Exact historical default/cap states are
        // the only eligible inputs; any source customization skips the migration.
        if (!localStorage.getItem(regionalRolloutKey)) {
          const current = loadDisabledFeedList([]);
          const migrated = migrateRegionalFeedRolloutDefaultsV5(
            { [STORAGE_KEYS.disabledFeeds]: JSON.stringify(current) },
            buildRegionalFeedRolloutMigrationTargets(FREE_MAX_SOURCES, userLang, new Set(current)),
          );
          const updated = JSON.parse(migrated[STORAGE_KEYS.disabledFeeds] as string) as string[];
          if (JSON.stringify(updated) !== JSON.stringify(current)) {
            saveToStorage(STORAGE_KEYS.disabledFeeds, updated);
            console.log('[App] Regional feed rollout: restored declared defaults and opt-in boundaries for an untouched profile');
          }
          localStorage.setItem(regionalRolloutKey, 'done');
        }
        // #5960 — Canada + Arctic/Nordic pack: denylist is additive-only, so newly
        // cataloged opt-in names would be implicitly enabled for every returner.
        // Insert opt-ins into any existing denylist once. CBC is intentionally
        // omitted so default-on can enable it for returners (not in old denylist).
        if (!localStorage.getItem(canadaArcticKey)) {
          const current = loadDisabledFeedList([]);
          const migrated = migrateCanadaArcticOptInsV6({
            [STORAGE_KEYS.disabledFeeds]: JSON.stringify(current),
          }, CANADA_ARCTIC_OPT_IN_SOURCES);
          const rawUpdated = migrated[STORAGE_KEYS.disabledFeeds];
          if (typeof rawUpdated === 'string') {
            let updated: unknown;
            try { updated = JSON.parse(rawUpdated); } catch { updated = null; }
            if (
              Array.isArray(updated)
              && updated.every((name): name is string => typeof name === 'string')
              && JSON.stringify(updated) !== JSON.stringify(current)
            ) {
              saveToStorage(STORAGE_KEYS.disabledFeeds, updated);
              console.log(
                `[App] Canada/Arctic opt-in (#5960): disabled ${updated.length - current.length} newly cataloged source(s)`,
              );
            }
          }
          localStorage.setItem(canadaArcticKey, 'done');
        }
        // #6604/#6605 — Canada depth pack: new opt-in names need a NEW key.
        // Do not reuse worldmonitor-canada-arctic-optin-v1 (already fired).
        if (!localStorage.getItem(canadaDepthKey)) {
          const current = loadDisabledFeedList([]);
          const migrated = migrateCanadaDepthOptInsV7({
            [STORAGE_KEYS.disabledFeeds]: JSON.stringify(current),
          }, CANADA_DEPTH_OPT_IN_SOURCES);
          const rawUpdated = migrated[STORAGE_KEYS.disabledFeeds];
          if (typeof rawUpdated === 'string') {
            let updated: unknown;
            try { updated = JSON.parse(rawUpdated); } catch { updated = null; }
            if (
              Array.isArray(updated)
              && updated.every((name): name is string => typeof name === 'string')
              && JSON.stringify(updated) !== JSON.stringify(current)
            ) {
              saveToStorage(STORAGE_KEYS.disabledFeeds, updated);
              console.log(
                `[App] Canada depth opt-in (#6604/#6605): disabled ${updated.length - current.length} newly cataloged source(s)`,
              );
            }
          }
          localStorage.setItem(canadaDepthKey, 'done');
        }
        // #6813-#6830 — validated crisis desks: preserve every reviewed depth,
        // backup, and locale-primary source as opt-in for returning profiles.
        if (!localStorage.getItem(crisisDeskOptInKey)) {
          const current = loadDisabledFeedList([]);
          const migrated = migrateCrisisDeskOptInsV8({
            [STORAGE_KEYS.disabledFeeds]: JSON.stringify(current),
          }, CRISIS_FLOOR_OPT_IN_SOURCES);
          const rawUpdated = migrated[STORAGE_KEYS.disabledFeeds];
          if (typeof rawUpdated === 'string') {
            let updated: unknown;
            try { updated = JSON.parse(rawUpdated); } catch { updated = null; }
            if (
              Array.isArray(updated)
              && updated.every((name): name is string => typeof name === 'string')
              && JSON.stringify(updated) !== JSON.stringify(current)
            ) {
              saveToStorage(STORAGE_KEYS.disabledFeeds, updated);
              console.log(
                `[App] Crisis-desk opt-ins (#6813-#6830): disabled ${updated.length - current.length} newly cataloged source(s)`,
              );
            }
          }
          localStorage.setItem(crisisDeskOptInKey, 'done');
        }
        if (!safeStorageGet(curatedRegionalOptInKey)) {
          const current = loadDisabledFeedList([]);
          const migrated = migrateCuratedRegionalOptInsV9({
            [STORAGE_KEYS.disabledFeeds]: JSON.stringify(current),
          }, CURATED_REGIONAL_OPT_IN_SOURCES);
          const rawUpdated = migrated[STORAGE_KEYS.disabledFeeds];
          let persisted = true;
          if (typeof rawUpdated === 'string') {
            let updated: unknown;
            try { updated = JSON.parse(rawUpdated); } catch { updated = null; }
            if (
              Array.isArray(updated)
              && updated.every((name): name is string => typeof name === 'string')
              && JSON.stringify(updated) !== JSON.stringify(current)
            ) {
              persisted = saveToStorage(STORAGE_KEYS.disabledFeeds, updated);
            }
          }
          if (persisted) safeStorageSet(curatedRegionalOptInKey, 'done');
        }
        if (!safeStorageGet(germanRssKey)) {
          // Missing preferences need persisted defaults; a saved [] is an explicit enable-all choice.
          const current = loadDisabledFeedList(null);
          const blob = { [STORAGE_KEYS.disabledFeeds]: JSON.stringify(current ?? computeDefaultDisabledSources(userLang)) };
          const migrated = migrateGermanRssSourcesV10(blob, GERMAN_RSS_SOURCES, userLang);
          const persisted = (current !== null && migrated === blob) || saveToStorage(
            STORAGE_KEYS.disabledFeeds,
            JSON.parse(migrated[STORAGE_KEYS.disabledFeeds] as string) as string[],
          );
          if (persisted) safeStorageSet(germanRssKey, 'done');
        }
      }
      const sourceMigrationBaselineValue = loadDisabledFeedList(null);
      sourcePreferencesMissing = sourceMigrationBaselineValue === null;
      const sourceMigrationBaseline = new Set(sourceMigrationBaselineValue ?? computeDefaultDisabledSources(userLang));
      const countryCoverageOptInKey = 'worldmonitor-country-coverage-optin-v1';
      if (!settledMigrations.has(countryCoverageOptInKey) && !safeStorageGet(countryCoverageOptInKey)) {
        const current = loadDisabledFeedList(null);
        const blob = { [STORAGE_KEYS.disabledFeeds]: JSON.stringify(current ?? computeDefaultDisabledSources(userLang)) };
        const migrated = migrateCountryCoverageOptInsV12(blob, COUNTRY_COVERAGE_OPT_IN_SOURCES);
        const updated = JSON.parse(migrated[STORAGE_KEYS.disabledFeeds] as string) as string[];
        const persisted = (current !== null && migrated === blob) || saveToStorage(
          STORAGE_KEYS.disabledFeeds,
          updated,
        );
        if (!persisted) {
          sessionDisabledSources = updated;
          pendingSourceMigrationMarkers.push(countryCoverageOptInKey);
        }
        if (persisted && !safeStorageSetChecked(countryCoverageOptInKey, 'done')) {
          sessionDisabledSources = updated;
          pendingSourceMigrationMarkers.push(countryCoverageOptInKey);
          if (current === null) safeStorageRemoveChecked(STORAGE_KEYS.disabledFeeds);
          else saveToStorage(STORAGE_KEYS.disabledFeeds, current);
        }
      }
      const brazilOptInKey = 'worldmonitor-brazil-optin-v1';
      if (!settledMigrations.has(brazilOptInKey) && !safeStorageGet(brazilOptInKey)) {
        const current = sessionDisabledSources ?? loadDisabledFeedList(null);
        const blob = { [STORAGE_KEYS.disabledFeeds]: JSON.stringify(current ?? computeDefaultDisabledSources(userLang)) };
        const migrated = migrateBrazilOptInsV11(blob, BRAZIL_OPT_IN_SOURCES);
        const updated = JSON.parse(migrated[STORAGE_KEYS.disabledFeeds] as string) as string[];
        if (sessionDisabledSources) sessionDisabledSources = updated;
        const persisted = (current !== null && migrated === blob) || saveToStorage(
          STORAGE_KEYS.disabledFeeds,
          updated,
        );
        if (!persisted || sessionDisabledSources) {
          sessionDisabledSources = updated;
          pendingSourceMigrationMarkers.push(brazilOptInKey);
        } else if (!safeStorageSetChecked(brazilOptInKey, 'done')) {
          sessionDisabledSources = updated;
          pendingSourceMigrationMarkers.push(brazilOptInKey);
          if (current === null) safeStorageRemoveChecked(STORAGE_KEYS.disabledFeeds);
          else saveToStorage(STORAGE_KEYS.disabledFeeds, current);
        }
      }
      const publisherDirectOptInKey = 'worldmonitor-publisher-direct-optin-v1';
      if (!settledMigrations.has(publisherDirectOptInKey) && !safeStorageGet(publisherDirectOptInKey)) {
        const current = sessionDisabledSources ?? loadDisabledFeedList(null);
        const blob = { [STORAGE_KEYS.disabledFeeds]: JSON.stringify(current ?? computeDefaultDisabledSources(userLang)) };
        const migrated = migratePublisherDirectOptInsV13(blob, PUBLISHER_DIRECT_OPT_IN_SOURCES);
        const updated = JSON.parse(migrated[STORAGE_KEYS.disabledFeeds] as string) as string[];
        if (sessionDisabledSources) sessionDisabledSources = updated;
        const persisted = (current !== null && migrated === blob) || saveToStorage(STORAGE_KEYS.disabledFeeds, updated);
        if (!persisted || sessionDisabledSources) {
          sessionDisabledSources = updated;
          pendingSourceMigrationMarkers.push(publisherDirectOptInKey);
        } else if (!safeStorageSetChecked(publisherDirectOptInKey, 'done')) {
          sessionDisabledSources = updated;
          pendingSourceMigrationMarkers.push(publisherDirectOptInKey);
          if (current === null) safeStorageRemoveChecked(STORAGE_KEYS.disabledFeeds);
          else saveToStorage(STORAGE_KEYS.disabledFeeds, current);
        }
      }
      // Locale boost: additively enable locale-matched sources (runs once per locale).
      // Reads the explicit-choice key (`wm-locale-explicit`, written by Settings →
      // Language) before falling back to navigator. Mirrors the i18n.ts:99
      // `wmExplicit` detector — without this, a user whose browser is en-US who
      // picks Magyar in Settings never gets the locale boost (the migration's
      // first run with `userLang='en'` sets `worldmonitor-locale-boost-en` and
      // the `userLang !== 'en'` short-circuit means the boost block never re-fires
      // for any subsequent locale choice). Direct localStorage read because
      // i18next isn't initialized yet here in the constructor — `initI18n()` is
      // called later inside `init()`.
      const localeKey = `worldmonitor-locale-boost-${userLang}`;
      if (userLang !== 'en' && !settledMigrations.has(localeKey) && !safeStorageGet(localeKey)) {
        const boosted = getLocaleBoostedSources(userLang);
        const stored = safeStorageGet(STORAGE_KEYS.disabledFeeds);
        const current = sessionDisabledSources ?? loadDisabledFeedList([]);
        const updated = current.filter(name => !boosted.has(name));
        // The boost counts only once both the list and its marker are saved. Otherwise a later
        // boot repeats it and re-enables sources the user disabled in between.
        if (boosted.size === 0 || saveToStorage(STORAGE_KEYS.disabledFeeds, updated)) {
          if (safeStorageSetChecked(localeKey, 'done')) {
            if (sessionDisabledSources) sessionDisabledSources = updated;
            console.log(`[App] Locale boost (${userLang}): enabled ${current.length - updated.length} sources`);
          } else if (stored === null) {
            safeStorageRemoveChecked(STORAGE_KEYS.disabledFeeds);
          } else {
            safeStorageSetChecked(STORAGE_KEYS.disabledFeeds, stored);
          }
        }
      }
      if (sessionDisabledSources) {
        const sessionDisabled = new Set(sessionDisabledSources);
        // Default seeding is a replaceable baseline. Only failed opt-in
        // migrations and actual changes are replayed over incoming cloud choices.
        const pendingPacks: Array<[string, readonly string[]]> = [
          [countryCoverageOptInKey, COUNTRY_COVERAGE_OPT_IN_SOURCES],
          [brazilOptInKey, BRAZIL_OPT_IN_SOURCES],
          [publisherDirectOptInKey, PUBLISHER_DIRECT_OPT_IN_SOURCES],
        ];
        for (const [marker, sources] of pendingPacks) {
          if (!pendingSourceMigrationMarkers.includes(marker)) continue;
          for (const name of sources) {
            if (sessionDisabled.has(name)) sessionSourceEdits.set(name, true);
          }
        }
        for (const name of new Set([...sourceMigrationBaseline, ...sessionDisabled])) {
          if (sourceMigrationBaseline.has(name) !== sessionDisabled.has(name)) {
            sessionSourceEdits.set(name, sessionDisabled.has(name));
          }
        }
      }
    }

    const disabledSources = new Set(sessionDisabledSources ?? loadDisabledFeedList([]));

    // Build shared state object
    this.state = {
      map: null,
      isMobile,
      isDesktopApp,
      container: el,
      panels: {},
      newsPanels: {},
      newsCategoryPanelKeys: new Map(),
      panelSettings,
      mapLayers,
      allNews: [],
      newsByCategory: {},
      latestMarkets: [],
      latestCommodities: [],
      latestCrypto: [],
      latestPredictions: [],
      latestTechEvents: [],
      latestClusters: [],
      intelligenceCache: {},
      cyberThreatsCache: null,
      disabledSources,
      pendingSourcePreferences: sessionDisabledSources === undefined ? undefined : {
        gateOwned: null,
        baselineGateOwned: null,
        fallbackDisabledSources: sourcePreferencesMissing ? new Set(sessionDisabledSources) : undefined,
        edits: sessionSourceEdits,
        migrationMarkers: pendingSourceMigrationMarkers,
      },
      currentTimeRange: '7d',
      inFlight: new Set(),
      seenGeoAlerts: new Set(),
      monitors,
      signalModal: null,
      ensureSignalModal: () => this.ensureSignalModal(),
      statusPanel: null,
      digestCoverage: null,
      searchModal: null,
      findingsBadge: null,
      breakingBanner: null,
      playbackControl: null,
      exportPanel: null,
      unifiedSettings: null,
      pizzintIndicator: null,
      pizzintLatest: null,
      correlationEngine: null,
      llmStatusIndicator: null,
      countryBriefPage: null,
      countryTimeline: null,
      positivePanel: null,
      countersPanel: null,
      progressPanel: null,
      breakthroughsPanel: null,
      heroPanel: null,
      digestPanel: null,
      speciesPanel: null,
      renewablePanel: null,
      authModal: null,
      authHeaderWidget: null,
      tvMode: null,
      happyAllItems: [],
      isDestroyed: false,
      isPlaybackMode: false,
      isIdle: false,
      initialLoadComplete: false,
      clustersSettled: false,
      resolvedLocation: 'global',
      activeChokepoint: initialUrlState.chokepoint ?? null,
      activeInvestigationOverlayId: initialUrlState.investigation ?? null,
      pendingCountryBrief: null,
      initialUrlState,
      // Capture arrival URL eligibility before PanelLayoutManager (checkout return)
      // and Phase 3 URL-intent helpers strip query params or #orbital fragments.
      initialMissionPromptUrlEligible: isMissionPromptUrlEligible(window.location.search, {
        pathname: window.location.pathname,
        hash: window.location.hash,
      }),
      initialCheckoutOrProFlow: isCheckoutOrProFlow(window.location),
      PANEL_ORDER_KEY,
      PANEL_SPANS_KEY,
    };

    // Instantiate modules (callbacks wired after all modules exist)
    this.refreshScheduler = new RefreshScheduler(this.state);
    this.countryIntel = new CountryIntelLazyManager(this.state);

    this.dataLoader = new DataLoaderManager(this.state, {
      renderCriticalBanner: (postures) => this.panelLayout.renderCriticalBanner(postures),
      refreshOpenCountryBrief: () => this.countryIntel.refreshOpenBrief(),
      refreshOpenCountryMilitary: () => this.countryIntel.refreshOpenMilitaryActivity(),
      refreshOpenCountryTimeline: () => this.countryIntel.refreshOpenTimeline(),
    });

    this.panelLayout = new PanelLayoutManager(this.state, {
      openCountryStory: (code, name) => {
        void this.countryIntel.openCountryStory(code, name).catch((err) => {
          console.error('[CountryStory] Failed to open story:', err);
          showToast('Country story failed to open. Please try again.');
        });
      },
      openCountryBrief: (code) => {
        const name = resolveCountryName(code);
        void this.countryIntel.openCountryBriefByCode(code, name).catch((err) => {
          console.error('[CountryBrief] Failed to open country brief:', err);
          showToast('Country brief failed to open. Please try again.');
        });
      },
      openSearch: () => {
        track('search-open', { source: 'pro-onboarding' });
        void this.openSearch();
      },
      loadAllData: (forceAll, trigger) => this.dataLoader.loadAllData(forceAll, trigger),
      primeVisiblePanelData: () => {
        if (!this.viewportHydrationReady || this.state.isDestroyed) return;
        void this.primeVisiblePanelData();
      },
      updateMonitorResults: () => this.dataLoader.updateMonitorResults(),
      loadSecurityAdvisories: () => this.dataLoader.loadSecurityAdvisories(),
      loadTelegramIntel: () => this.dataLoader.loadTelegramIntel(),
      loadUkraineAlerts: () => this.dataLoader.loadUkraineAlerts(),
      stopUkraineAlerts: () => this.dataLoader.stopUkraineAlerts(),
      applyMapLayerChange: (layer, enabled, source) => this.eventHandlers.applyMapLayerChange(layer, enabled, source),
      setPanelEnabled: (panelId, enabled) => this.eventHandlers.setPanelEnabledById(panelId, enabled),
      syncUrlState: () => this.eventHandlers.syncUrlStateIfStarted(),
      syncUrlStateNow: () => this.eventHandlers.syncUrlStateNow(),
      isFreeTierFallbackActive: () => this.freeTierGate.authSettleDeadlineExceeded,
    });

    this.eventHandlers = new EventHandlerManager(this.state, {
      openSearch: (options) => { void this.openSearch(options); },
      updateSearchIndex: () => this.updateSearchIndexIfReady(),
      loadAllData: () => this.dataLoader.loadAllData(),
      invalidateNewsHydration: () => this.dataLoader.invalidateNewsHydration(),
      flushStaleRefreshes: () => this.refreshScheduler.flushStaleRefreshes(),
      setHiddenSince: (ts) => this.refreshScheduler.setHiddenSince(ts),
      loadDataForLayer: (layer) => { void this.dataLoader.loadDataForLayer(layer as keyof MapLayers); },
      waitForAisData: () => this.dataLoader.waitForAisData(),
      syncDataFreshnessWithLayers: () => this.dataLoader.syncDataFreshnessWithLayers(),
      applyPanelSettings: () => this.panelLayout.applyPanelSettings(),
      applySavedPanelOrder: (panelOrder?: string[], bottomSet?: readonly string[]) =>
        this.panelLayout.applySavedPanelOrder(panelOrder, bottomSet),
      stopLayerActivity: (layer) => this.dataLoader.stopLayerActivity(layer),
      mountLiveNewsIfReady: () => this.panelLayout.mountLiveNewsIfReady(),
      focusStorageFacility: (facilityId) => this.panelLayout.focusStorageFacility(facilityId),
      focusSupplyChainChokepoint: (chokepointId) => this.panelLayout.focusSupplyChainChokepoint(chokepointId),
      openInvestigation: (investigationId, options) => this.panelLayout.openInvestigationWarRoom(investigationId, options),
      exitInvestigationOverlay: () => this.panelLayout.exitInvestigationOverlay(),
      promoteInvestigationOverlayToPinned: (pinnedInvestigationId) => this.panelLayout.promoteInvestigationOverlayToPinned(pinnedInvestigationId),
      getActiveTabId: () => this.panelLayout.getActiveTabId(),
      pinInvestigation: async (investigationId) => {
        const { setInvestigationPinned } = await import('@/services/investigations');
        return setInvestigationPinned(investigationId, true, SITE_VARIANT);
      },
      canUseFocus: () => this.panelLayout.canFocus(),
      promptForFocus: (onComplete?: () => void) => this.panelLayout.promptForFocus(onComplete),
      getActiveTabFocus: () => this.panelLayout.getActiveTabFocus(),
      restoreActiveTabFocus: (scope) => this.panelLayout.restoreActiveTabFocus(scope),
      showFocusGate: () => this.panelLayout.showFocusGateNotice(),
      openCountryBrief: (code, name) => {
        const resolvedName = name || getCountryNameByCode(code) || code;
        void this.countryIntel.openCountryBriefByCode(code, resolvedName).catch((err) => {
          console.error('[CountryBrief] Failed to open country brief:', err);
        });
      },
      openDigestTrialConfirm: (userId, countryCode, source, beatId) => {
        void this.openDigestTrialConfirm(userId, countryCode, source, beatId);
      },
      updateFlightSource: (adsb, military) => this.updateFlightSourceIfReady(adsb, military),
      isFreeTierFallbackActive: () => this.freeTierGate.authSettleDeadlineExceeded,
    });

    // Wire cross-module callback: DataLoader → SearchManager
    this.dataLoader.updateSearchIndex = () => this.updateSearchIndexIfReady();

    // Track destroy order (reverse of init)
    this.modules = [
      this.panelLayout,
      this.countryIntel,
      this.dataLoader,
      this.refreshScheduler,
      this.eventHandlers,
    ];
  }

  private ensureSignalModal(): Promise<SignalModalInstance> {
    if (this.state.signalModal) return Promise.resolve(this.state.signalModal);
    if (this.signalModalLoad) return this.signalModalLoad;

    this.signalModalLoad = import('@/components/SignalModal')
      .then(({ SignalModal }) => {
        if (this.state.isDestroyed) {
          throw new Error('App destroyed before signal modal loaded');
        }
        const signalModal = new SignalModal();
        signalModal.setLocationClickHandler((lat, lon) => {
          this.state.map?.setCenter(lat, lon, 4);
        });
        this.state.signalModal = signalModal;
        return signalModal;
      })
      .catch((err) => {
        this.signalModalLoad = null;
        throw err;
      });

    return this.signalModalLoad;
  }

  private ensureSearchManager(): Promise<SearchManager> {
    if (this.searchManager) return Promise.resolve(this.searchManager);
    if (this.searchManagerLoad) return this.searchManagerLoad;

    this.searchManagerLoad = import('@/app/search-manager')
      .then(async ({ SearchManager }) => {
        if (this.state.isDestroyed) {
          throw new Error('App destroyed before search manager loaded');
        }

        const manager = new SearchManager(this.state, {
          openCountryBriefByCode: (code, country, options) => (
            this.openCountryBriefWithAcknowledgement(code, country, {
              trackAnalytics: options?.trackDetailedAnalytics !== false,
              signal: options?.signal,
            })
          ),
          enablePanel: (panelId, options) => this.eventHandlers.enablePanelById(panelId, {
            trackAnalytics: options?.trackDetailedAnalytics !== false,
          }),
        });
        manager.init();
        if (this.state.isDestroyed) {
          manager.destroy();
          throw new Error('App destroyed while search manager loaded');
        }
        manager.updateFlightSource(
          this.latestSearchAdsb,
          this.latestSearchMilitary,
          this.latestSearchAdsbUpdatedAt,
        );
        this.searchManager = manager;
        this.modules.push(manager);
        return manager;
      })
      .finally(() => {
        this.searchManagerLoad = null;
      });

    return this.searchManagerLoad;
  }

  private openCountryBriefWithAcknowledgement(
    code: string,
    country: string,
    options: { trackAnalytics: boolean; signal?: AbortSignal; owner?: 'agent' | 'human' },
  ): Promise<boolean> {
    return new Promise<boolean>((resolve, reject) => {
      let acknowledged = false;
      const cleanup = (): void => {
        options.signal?.removeEventListener('abort', handleAbort);
      };
      const finish = (opened: boolean): void => {
        if (acknowledged) return;
        acknowledged = true;
        cleanup();
        resolve(opened);
      };
      const fail = (error: unknown): void => {
        if (acknowledged) return;
        acknowledged = true;
        cleanup();
        if (
          options.signal?.aborted
          || isWebMcpAbortError(error)
        ) {
          reject(error);
          return;
        }
        console.error('[CountryBrief] Failed to open country brief:', error);
        showToast('Country brief failed to open. Please try again.');
        resolve(false);
      };
      const handleAbort = (): void => {
        try {
          throwIfWebMcpAborted(options.signal);
        } catch (error) {
          fail(error);
        }
      };

      try {
        throwIfWebMcpAborted(options.signal);
      } catch (error) {
        fail(error);
        return;
      }
      options.signal?.addEventListener('abort', handleAbort, { once: true });
      void this.countryIntel.openCountryBriefByCode(code, country, {
        trackAnalytics: options.trackAnalytics,
        signal: options.signal,
        owner: options.owner,
        onPresented: () => {
          const page = this.state.countryBriefPage;
          finish(page?.isVisible() === true && page.getCode() === code);
        },
      }).then(() => {
        // A superseded, destroyed, or failed open can settle without ever
        // presenting the requested page.
        finish(false);
      }).catch(fail);
    });
  }

  private async openWebMcpCountryBrief(
    code: string,
    country: string,
    execution?: WebMcpExecutionOptions,
  ): Promise<boolean> {
    await this.waitForUiReady(execution?.signal);
    throwIfWebMcpAborted(execution?.signal);
    return this.openCountryBriefWithAcknowledgement(code, country, {
      trackAnalytics: false,
      signal: execution?.signal,
      // No shipping browser hands WebMCP tools a target-side AbortSignal, so
      // ownership must be stated rather than inferred from execution.signal —
      // otherwise this agent open claims 'human' and skips the arbitration
      // that keeps it from evicting an in-flight human request.
      owner: 'agent',
    });
  }

  private updateSearchIndexIfReady(): void {
    this.searchManager?.updateSearchIndex();
  }

  private updateFlightSourceIfReady(
    adsb: Parameters<SearchManager['updateFlightSource']>[0],
    military: Parameters<SearchManager['updateFlightSource']>[1],
  ): void {
    this.latestSearchAdsb = adsb;
    this.latestSearchMilitary = military;
    // This callback is driven by the DeckGL ADS-B viewport feed. Military
    // tracks are copied from their independent cache and retain freshness via
    // each track's lastSeen; never stamp them with this ADS-B observation time.
    this.latestSearchAdsbUpdatedAt = Date.now();
    this.searchManager?.updateFlightSource(adsb, military, this.latestSearchAdsbUpdatedAt);
  }

  private async openSearch(options: {
    toggle?: boolean;
    throwOnFailure?: boolean;
    replaceOverlayId?: OverlayId;
    historyPending?: boolean;
    signal?: AbortSignal;
    initialQuery?: string;
    scope?: SearchScope;
  } = {}): Promise<boolean> {
    // Concurrency model: each press registers its intent, then claims a
    // monotonic epoch. After the lazy load resolves, only the latest epoch acts
    // — superseded presses bail. This yields one deterministic modal.open() for
    // any Cmd+K / button interleaving during the first load (replacing the prior
    // two-field pending-toggle bookkeeping), while preserving net-toggle parity:
    // the XOR flip happens BEFORE the epoch claim so every rapid Cmd+K still
    // counts (odd → open, even → cancel), even the ones that get superseded.
    let epoch = this.openSearchEpoch;
    const pendingId: OverlayId = 'search-pending';
    const pendingGate = options.historyPending
      ? overlayHistory.beginPending(pendingId, options.replaceOverlayId, () => {
          this.searchToggleDesiredOpen = false;
        })
      : null;
    try {
      await this.waitForUiReady(options.signal);
      throwIfWebMcpAborted(options.signal);
      // A fresh palette intent (human Cmd+K/button or agent open_search)
      // supersedes any older open_search_result presentation before we decide
      // whether to toggle, lazy-load, or open the modal. This cancellation is
      // intentionally limited to agent selection work; it does not clear the
      // palette's query/debounce state or unrelated human actions.
      this.searchManager?.cancelPendingProgrammaticSelection();
      if (pendingGate && !pendingGate.isCurrent()) return false;

      const existingModal = this.state.searchModal;
      if (options.toggle && existingModal?.isOpen()) {
        existingModal.close();
        return false;
      }

      const togglingBeforeLoad = Boolean(options.toggle) && !this.searchManager;
      if (togglingBeforeLoad) {
        this.searchToggleDesiredOpen = !this.searchToggleDesiredOpen;
      }

      epoch = ++this.openSearchEpoch;
      const manager = await raceWebMcpAbort(this.ensureSearchManager(), options.signal);
      throwIfWebMcpAborted(options.signal);
      if (this.openSearchEpoch !== epoch) return false;
      if (pendingGate && !pendingGate.isCurrent()) return false;

      const wantOpen = togglingBeforeLoad ? this.searchToggleDesiredOpen : true;
      if (!wantOpen) return false;

      manager.updateSearchIndex();
      const modal = this.state.searchModal;
      if (!modal) throw new Error('Search modal is not initialised');
      throwIfWebMcpAborted(options.signal);
      modal.open(pendingGate ? pendingId : options.replaceOverlayId);
      // open() starts on the first tab; Cmd+J asks for Flights.
      if (options.scope) modal.setScope(options.scope);
      if (options.initialQuery) modal.applyQuery(options.initialQuery);
      return modal.isOpen();
    } catch (error) {
      const actionWasCancelled = pendingGate !== null && !pendingGate.isCurrent();
      const invocationWasCancelled = options.signal?.aborted === true;
      if (!this.state.isDestroyed && !actionWasCancelled && !invocationWasCancelled) {
        console.warn('[search] Failed to load search manager:', error);
        if (!options.throwOnFailure) showToast('Search failed to load. Please try again.');
      }
      pendingGate?.cancel();
      if (options.throwOnFailure || options.signal?.aborted) throw error;
      return false;
    } finally {
      // Reset the toggle accumulator once the latest press settles.
      if (this.openSearchEpoch === epoch) this.searchToggleDesiredOpen = false;
    }
  }

  private async waitForSlowBootstrapCheckpoint(): Promise<boolean> {
    markLcpDebug('wm:data:slow-tier-wait-start');
    try {
      const settled = await waitForBootstrapSlowTier(isDesktopRuntime() ? 8_500 : 3_500);
      markLcpDebug('wm:data:slow-tier-wait-end', { settled });
      if (this.state.isDestroyed) return settled;
      this.bootstrapHydrationState = getBootstrapHydrationState();
      this.updateConnectivityUi();
      return settled;
    } catch {
      markLcpDebug('wm:data:slow-tier-wait-error');
      return false;
    }
  }

  private completePendingSlowTierFanout(): void {
    if (!this.slowTierWaitTimedOut || this.state.isDestroyed) return;
    this.slowTierWaitTimedOut = false;
    void this.runVisibleDataFanout();
  }

  private async runVisibleDataFanout(): Promise<void> {
    if (this.viewportHydrationReady || this.state.isDestroyed) return;
    this.viewportHydrationReady = true;
    window.addEventListener('scroll', this.handleViewportPrime, {
      passive: true,
      capture: true,
    });
    window.addEventListener('resize', this.handleViewportPrime);
    markLcpDebug('wm:data:initial-fanout-start');
    await Promise.all([
      this.dataLoader.loadAllData(),
      this.primeVisiblePanelData(),
    ]);
    markLcpDebug('wm:data:initial-fanout-complete');
    if (this.state.isDestroyed) return;
    this.viewportHydrationReadyAt = typeof performance !== 'undefined' &&
      typeof performance.now === 'function'
      ? performance.now()
      : Date.now();
    this.viewportTriggersArmed = true;
    void this.primeVisiblePanelData();
    if (import.meta.env.VITE_E2E === '1') {
      document.documentElement.dataset.wmInitialDataReady = 'true';
    }
  }

  private async preloadCountryGeometryForPostLcpWork(): Promise<void> {
    markLcpDebug('wm:data:country-geometry-start');
    try {
      await preloadCountryGeometry();
      markLcpDebug('wm:data:country-geometry-ready');
    } catch {
      markLcpDebug('wm:data:country-geometry-error');
    }
  }

  private startPostLcpIntelligence(countryGeometryReady: Promise<void>, geometryAlreadyApplied: boolean): void {
    void countryGeometryReady.finally(() => {
      if (this.state.isDestroyed) return;
      // Replay geometry-dependent country-detail data only when the fan-out ingested before
      // precision geometry was ready; otherwise the first-pass attribution is
      // already correct and a replay is a redundant compute + repaint (#4512).
      if (!geometryAlreadyApplied) {
        this.dataLoader.refreshGeometryDependentCountryData();
      }
      // Correlation and country-learning use precision geometry/name matching,
      // but they are post-initial-data work and should not hold the LCP path.
      void this.loadInitialCorrelationEngine();
      startLearning();
    });
  }

  private async loadInitialCorrelationEngine(): Promise<void> {
    try {
      const {
        CorrelationEngine,
        militaryAdapter,
        escalationAdapter,
        economicAdapter,
        disasterAdapter,
      } = await import('@/services/correlation-engine');

      if (this.state.isDestroyed) return;
      const engine = new CorrelationEngine();
      engine.registerAdapter(militaryAdapter);
      engine.registerAdapter(escalationAdapter);
      engine.registerAdapter(economicAdapter);
      engine.registerAdapter(disasterAdapter);
      this.state.correlationEngine = engine;
      this.connectCorrelationAssessments();

      await this.runCorrelationEngine();
    } catch (error) {
      console.warn('[CorrelationEngine] Initial lazy load/run failed:', error);
    }
  }

  private connectCorrelationAssessments(): void {
    const engine = this.state.correlationEngine;
    if (!engine) return;
    for (const domain of CORRELATION_DOMAINS) {
      const panel = this.state.panels[`${domain}-correlation`] as CorrelationPanel | undefined;
      panel?.setAssessmentHandler(cards => engine.assessCards(domain, cards));
    }
  }

  private async runCorrelationEngine(): Promise<void> {
    const engine = this.state.correlationEngine;
    if (!engine || this.state.isDestroyed) return;

    const { fetchCorrelationRuntimeMode } = await import('@/services/correlation-runtime-mode');
    const runtimeMode = await fetchCorrelationRuntimeMode();
    if (this.state.isDestroyed) return;

    // run() reports false when it skipped because a run was already in flight.
    // Not reachable today (run() never yields), but this diff put two awaits in
    // front of it, so honour the contract rather than publishing getCards() —
    // which on a first-run overlap would write empty cards into live panels.
    const didRun = await engine.run(this.state, runtimeMode);
    if (!didRun || this.state.isDestroyed) return;
    for (const domain of CORRELATION_DOMAINS) {
      const panel = this.state.panels[`${domain}-correlation`] as CorrelationPanel | undefined;
      panel?.updateCards(engine.getCards(domain));
    }
  }

  private webMcpBindingsPromise: Promise<WebMcpLoadedAppBindings> | null = null;

  private async ensureWebMcpAppBindings(signal?: AbortSignal): Promise<WebMcpLoadedAppBindings> {
    throwIfWebMcpAborted(signal);
    if (this.state.isDestroyed) {
      throw new DashboardBindingError('app_destroyed', 'Dashboard is no longer available.');
    }
    if (!this.webMcpBindingsPromise) {
      this.webMcpBindingsPromise = import('@/app/webmcp-app-bindings')
        .then(({ createWebMcpAppBindings }) => createWebMcpAppBindings({
          state: this.state,
          panelLayout: this.panelLayout,
          eventHandlers: this.eventHandlers,
          dataLoader: this.dataLoader,
          freeTierGate: this.freeTierGate,
          lifecycleSignal: this.lifecycleController.signal,
          getSearchManager: () => this.searchManager,
          ensureSearchManager: () => this.ensureSearchManager(),
          openWebMcpCountryBrief: (code, country, execution) => (
            this.openWebMcpCountryBrief(code, country, execution)
          ),
          openSearch: (options) => this.openSearch(options),
          waitForUiReady: (s) => this.waitForUiReady(s),
          waitForDashboardReady: (requireMap, s) => this.waitForDashboardReady(requireMap, s),
          getMapLayerRuntimeAvailability: this.getMapLayerRuntimeAvailability,
        }))
        .catch((err) => {
          this.webMcpBindingsPromise = null;
          throw err;
        });
    }
    const bindingsPromise = this.webMcpBindingsPromise;
    try {
      await waitForWebMcpUiReady(
        bindingsPromise.then(() => undefined),
        this.appDestroyed,
        WEBMCP_UI_READY_TIMEOUT_MS,
        'WebMCP bindings',
        signal,
      );
    } catch (error) {
      throwIfWebMcpAborted(signal);
      if (this.state.isDestroyed) {
        throw new DashboardBindingError('app_destroyed', 'Dashboard is no longer available.');
      }
      throw error;
    }
    throwIfWebMcpAborted(signal);
    if (this.state.isDestroyed) {
      throw new DashboardBindingError('app_destroyed', 'Dashboard is no longer available.');
    }
    return bindingsPromise;
  }

  public getWebMcpBindings(): WebMcpAppBindings {
    return {
      openCountryBriefByCode: (code, country, execution) => (
        this.openWebMcpCountryBrief(code, country, execution)
      ),
      resolveCountryName: (code) => resolveCountryName(code),
      openSearch: async (execution) => (
        this.openSearch({ throwOnFailure: true, signal: execution?.signal })
      ),
      getDashboardContext: async (execution) => (
        (await this.ensureWebMcpAppBindings(execution?.signal)).getDashboardContext(execution)
      ),
      listMapLayerCatalog: async (execution) => (
        (await this.ensureWebMcpAppBindings(execution?.signal)).listMapLayerCatalog(execution)
      ),
      listDashboardPanels: async (query, execution) => (
        (await this.ensureWebMcpAppBindings(execution?.signal)).listDashboardPanels(query, execution)
      ),
      switchMonitor: async (monitor, execution) => (
        (await this.ensureWebMcpAppBindings(execution?.signal)).switchMonitor(monitor, execution)
      ),
      openSettings: async (execution) => (
        (await this.ensureWebMcpAppBindings(execution?.signal)).openSettings(execution)
      ),
      openAlerts: async (execution) => (
        (await this.ensureWebMcpAppBindings(execution?.signal)).openAlerts(execution)
      ),
      applyDashboardAction: async (action, execution) => {
        const initialMapAuthorityToken = this.state.map?.getViewportAuthorityToken() ?? 0;
        const bindings = await this.ensureWebMcpAppBindings(execution?.signal);
        return bindings.applyDashboardAction(action, execution, initialMapAuthorityToken);
      },
      selectPanelTab: async (panelId, tab, execution) => (
        (await this.ensureWebMcpAppBindings(execution?.signal)).selectPanelTab(panelId, tab, execution)
      ),
      searchDashboard: async (query, scope, limit, execution) => (
        (await this.ensureWebMcpAppBindings(execution?.signal)).searchDashboard(query, scope, limit, execution)
      ),
      openSearchResult: async (resultKey, execution) => (
        (await this.ensureWebMcpAppBindings(execution?.signal)).openSearchResult(resultKey, execution)
      ),
      applyDashboardTabAction: async (action, execution) => (
        (await this.ensureWebMcpAppBindings(execution?.signal)).applyDashboardTabAction(action, execution)
      ),
      setPanelEnabled: async (panelId, enabled, execution) => (
        (await this.ensureWebMcpAppBindings(execution?.signal)).setPanelEnabled(panelId, enabled, execution)
      ),
      listMissionPresets: async (query, execution) => (
        (await this.ensureWebMcpAppBindings(execution?.signal)).listMissionPresets(query, execution)
      ),
      applyMissionPreset: async (presetId, execution) => (
        (await this.ensureWebMcpAppBindings(execution?.signal)).applyMissionPreset(presetId, execution)
      ),
      openMissionPicker: async (execution) => (
        (await this.ensureWebMcpAppBindings(execution?.signal)).openMissionPicker(execution)
      ),
      listFollowedCountries: async (execution) => (
        (await this.ensureWebMcpAppBindings(execution?.signal)).listFollowedCountries(execution)
      ),
      setCountryFollowed: async (iso2, followed, execution) => (
        (await this.ensureWebMcpAppBindings(execution?.signal)).setCountryFollowed(iso2, followed, execution)
      ),
      getPanelLayout: async (execution) => (
        (await this.ensureWebMcpAppBindings(execution?.signal)).getPanelLayout(execution)
      ),
      setPanelCollapsed: async (panelId, collapsed, execution) => (
        (await this.ensureWebMcpAppBindings(execution?.signal)).setPanelCollapsed(panelId, collapsed, execution)
      ),
      movePanel: async (panelId, region, index, execution) => (
        (await this.ensureWebMcpAppBindings(execution?.signal)).movePanel(panelId, region, index, execution)
      ),
      setPanelFullscreen: async (panelId, fullscreen, execution) => (
        (await this.ensureWebMcpAppBindings(execution?.signal)).setPanelFullscreen(panelId, fullscreen, execution)
      ),
      getAccessContext: async (execution) => (
        (await this.ensureWebMcpAppBindings(execution?.signal)).getAccessContext(execution)
      ),
      openSignIn: async (execution) => (
        (await this.ensureWebMcpAppBindings(execution?.signal)).openSignIn(execution)
      ),
      openInvestigation: async (investigationId, execution) => (
        (await this.ensureWebMcpAppBindings(execution?.signal)).openInvestigation(investigationId, execution)
      ),
      pinInvestigationPanel: async (investigationId, pinned, confirmed, execution) => (
        (await this.ensureWebMcpAppBindings(execution?.signal)).pinInvestigationPanel(investigationId, pinned, confirmed, execution)
      ),
      setInvestigationTripwireSubscription: async (investigationId, subscribed, confirmed, execution) => (
        (await this.ensureWebMcpAppBindings(execution?.signal)).setInvestigationTripwireSubscription(investigationId, subscribed, confirmed, execution)
      ),
      voteInvestigation: async (investigationId, verdict, confirmed, reasonCode, execution) => (
        (await this.ensureWebMcpAppBindings(execution?.signal)).voteInvestigation(investigationId, verdict, confirmed, reasonCode, execution)
      ),
    };
  }

  private readonly checkoutLoadRetry = new CheckoutLoadRetryController({
    hasPendingIntent: () => loadPendingCheckoutIntent() !== null,
    isDestroyed: () => this.state.isDestroyed,
    openAuth: () => this.state.authModal?.open(),
  });

  private dismissCheckoutLoadRetryBanner(): void {
    this.checkoutLoadRetry.dismiss();
  }

  private resumePendingCheckoutSafely(): void {
    void this.checkoutLoadRetry.resume();
  }

  /** Sync dashboard tabs with the signed-in account (#11141). */
  private startDashboardTabSync(userId: string): Promise<void> {
    // Runs on a sign-in, before cloud-prefs records it: panel values skipped
    // for the previous account must not be applied when the exclusions lift.
    dropSkippedCloudBlobValues();
    return startTabSyncForUser({
      userId,
      cloudSyncEnabled: isCloudSyncEnabled(),
      host: this.panelLayout.getTabSyncHost(),
      onSyncReady: () => setCloudBlobApplyExclusions(TAB_SYNCED_BLOB_KEYS),
      // When tab sync stops for good (no deployment, an error), the blob's
      // panel keys go back to cloud-prefs so panel sync keeps working.
      onSyncDisabledOrStopped: () => setCloudBlobApplyExclusions([]),
      isCurrent: () => !this.state.isDestroyed && getAuthState().user?.id === userId,
    });
  }

  public async init(webMcpController: AbortController | null): Promise<void> {
    const initStart = performance.now();
    markLcpDebug('wm:boot:app-init-start');

    // src/main.ts registers WebMCP before loading App. Own its controller before
    // the first await so a failed init unregisters those tools through destroy().
    this.webMcpController = webMcpController;

    // Take URL intents out of the address bar before async boot or map URL
    // sync rewrites the query string, and before hosted sign-in recovery can
    // navigate away from this document.
    captureBusinessInviteFromUrl();
    this.accountSettingsIntent.capture();
    this.digestTrialIntent.capture();

    // Self-hosted installs: ask the sidecar for the desktop-key verdict. Never
    // awaited; a no-op on worldmonitor.app and in the desktop app.
    startSelfHostKeyService();

    window.addEventListener(I18N_RESOURCES_LOADED_EVENT, this.handleI18nResourcesLoaded);

    // IndexedDB and the locale bundles are independent (i18n reads only
    // localStorage and the URL), so the locale loads while the database opens.
    // A failed load is still thrown below, where it is awaited.
    const i18nReady = initI18n();
    i18nReady.catch(() => {});
    // initI18n() sets the language synchronously, so the digest the data
    // loader will ask for is known now. Starting it here means the first news
    // panel no longer waits for its own chunk before requesting it.
    primeNewsDigest();
    // On desktop viewports, AI Insights is above the fold alongside World News.
    // Preload the lean panels-core chunk in parallel with i18n/IDB/bootstrap so
    // createPanels() mounts it immediately without a second serial hop. On narrow
    // mobile viewports, keep module evaluation off App.init() to protect TBT.
    if (!this.state.isMobile) {
      void import('@/components/InsightsPanel').catch(() => {});
    }
    await openStorageForBoot();
    enableFlightRuntime();
    // Re-arm the lazy vessel runtime (a no-op on first boot; matters on a
    // same-document re-init after a prior App.destroy() disarmed it). The
    // history-cleanup interval itself still starts lazily on first vessel use.
    enableVesselRuntime();
    await i18nReady;
    markLcpDebug('wm:boot:i18n-ready');
    initDeferredDashboardFonts();
    // Localize the static index.html shell — <title>, meta description, and
    // the accessible <h1> are baked in English before the app boots; once i18n
    // is ready we swap them to the user's locale.
    localizeShellMeta(document, getCurrentLanguage(), t);
    const setMeta = (sel: string, val: string) => {
      const el = document.querySelector(sel);
      if (el) el.setAttribute('content', val);
    };
    // Mirror of OG_LOCALE in pro-test/src/i18n.ts. The two packages have
    // separate Vite roots and bundlers and can't share an import — keep the
    // tables aligned by hand when adding a locale here OR there.
    const ogLocaleMap: Record<string, string> = {
      en: 'en_US', bg: 'bg_BG', cs: 'cs_CZ', fr: 'fr_FR', de: 'de_DE', el: 'el_GR',
      es: 'es_ES', hr: 'hr_HR', hu: 'hu_HU', it: 'it_IT', pl: 'pl_PL', pt: 'pt_BR',
      nl: 'nl_NL', sv: 'sv_SE', ru: 'ru_RU', uk: 'uk_UA', ar: 'ar_SA', fa: 'fa_IR', zh: 'zh_CN',
      'zh-TW': 'zh_TW',
      ja: 'ja_JP', ko: 'ko_KR', ro: 'ro_RO', tr: 'tr_TR', th: 'th_TH', vi: 'vi_VN',
      hi: 'hi_IN', sw: 'sw_TZ',
    };
    // Look the full tag up first: a region-bearing locale (zh-TW) has its own
    // entry above that a region-stripped key would never reach.
    const docLang = document.documentElement.lang || 'en';
    const baseLang = docLang.split('-')[0] || 'en';
    setMeta('meta[property="og:locale"]', ogLocaleMap[docLang] || ogLocaleMap[baseLang] || `${baseLang}_${baseLang.toUpperCase()}`);
    const srH1 = document.querySelector('body > h1');
    if (srH1) srH1.textContent = t('shell.documentTitle');
    const aiFlow = getAiFlowSettings();
    // Optional local AI initializes independently of the dashboard critical
    // path (#7779): boot proceeds to layout, event handlers and basic panels
    // immediately; the worker settles in the background. The epoch guards
    // detached continuations: disable/destroy during capability detection,
    // worker startup or model restoration resolves late continuations as false
    // instead of downloading models or restarting for a dead app generation.
    // destroy() bumps the epoch first, so a stale continuation from a
    // torn-down App can never load a model into the shared worker a fresh
    // same-document App reuses. The failed/unavailable path leaves the
    // dashboard usable; explicit AI operations fail visibly through the
    // manager's readiness promises instead.
    const localAiEpoch = this.localAiInitEpoch;
    // Same authority as before: browserModel on web, unconditional on desktop.
    // Headline Memory needs no extra disjunct — on web its effective gate
    // already requires browserModel, on desktop the runtime check covers it.
    if (aiFlow.browserModel || isDesktopRuntime()) {
      void (async () => {
        try {
          const ready = await mlWorker.init();
          if (this.localAiInitEpoch !== localAiEpoch || this.state.isDestroyed) return;
          if (!ready) return;
          if (!getAiFlowSettings().browserModel && !isDesktopRuntime()) return;
          if (BETA_MODE) mlWorker.loadModel('summarization-beta').catch(() => { });
        } catch {
          // Worker failure must not break boot; explicit AI operations fail
          // visibly through the manager's readiness promises instead.
        }
      })();
    }

    // Headline Memory requires Browser Local Model to be ON — `isHeadlineMemoryEnabled()`
    // ANDs both flags. Without this gate, leaving Headline Memory on while turning
    // Browser Local Model off would silently download/run an embeddings model the user
    // opted out of via the parent toggle. Joins the detached boot continuation
    // above (shared in-flight init, no duplicate worker): on slow workers this
    // waits without blocking layout or panels.
    if (isHeadlineMemoryEnabled()) {
      void mlWorker.whenReady('app-boot:headline-memory').then((ready) => {
        if (!ready) return;
        if (this.localAiInitEpoch !== localAiEpoch || this.state.isDestroyed) return;
        if (!isHeadlineMemoryEnabled()) return;
        mlWorker.loadModel('embeddings').catch(() => { });
      }).catch(() => { });
    }

    this.unsubAiFlow = subscribeAiFlowChange((key) => {
      // Detached continuations re-read current settings and the app lifetime
      // before requesting a model: a toggle that went away while the worker
      // was starting must not leave a model downloading (#7779).
      if (key === 'browserModel') {
        const s = getAiFlowSettings();
        if (s.browserModel) {
          // init(), not whenReady(): cold-boot with the toggle off leaves the
          // manager disabled, and whenReady() on a disabled manager resolves
          // false without starting anything — the enable path must START the
          // worker (#7796 review P1). init() is idempotent over an already
          // running worker, so a racing boot continuation cannot duplicate it.
          const epoch = this.localAiInitEpoch;
          void mlWorker.init().then((ready) => {
            if (!ready) return;
            if (this.localAiInitEpoch !== epoch || this.state.isDestroyed) return;
            // Re-honor Headline Memory's persisted value on parent re-enable.
            if (isHeadlineMemoryEnabled()) {
              mlWorker.loadModel('embeddings').catch(() => { });
            }
          }).catch(() => { });
        } else if (!isDesktopRuntime()) {
          // Browser Local Model is the parent toggle for ALL local-model use,
          // including Headline Memory. Terminate unconditionally on web —
          // any persisted Headline Memory value is now non-effective.
          mlWorker.terminate();
        }
      }
      if (key === 'headlineMemory') {
        if (isHeadlineMemoryEnabled()) {
          // init(), not whenReady(): Headline Memory can be toggled on while
          // the manager was never started (web boot with browserModel off) —
          // waiting would resolve false without starting anything, and its
          // effective gate already implies the parent toggle (#7796 review P1).
          const epoch = this.localAiInitEpoch;
          void mlWorker.init().then((ready) => {
            if (!ready) return;
            if (this.localAiInitEpoch !== epoch || this.state.isDestroyed) return;
            if (!isHeadlineMemoryEnabled()) return;
            mlWorker.loadModel('embeddings').catch(() => { });
          }).catch(() => { });
        } else {
          mlWorker.unloadModel('embeddings').catch(() => { });
          const s = getAiFlowSettings();
          if (!s.browserModel && !isDesktopRuntime()) {
            mlWorker.terminate();
          }
        }
      }
    });

    // Check AIS configuration before init
    if (!isAisConfigured()) {
      this.state.mapLayers.ais = false;
    } else if (this.state.mapLayers.ais) {
      initAisStream();
    }

    // Wait for sidecar readiness on desktop so bootstrap hits a live server.
    // Consume the result: a sidecar that never answered its own health probe
    // should leave a signal rather than being silently treated as ready (#6779).
    if (isDesktopRuntime()) {
      const sidecarReady = await waitForSidecarReady(3000);
      markLcpDebug(sidecarReady ? 'wm:boot:sidecar-ready' : 'wm:boot:sidecar-not-ready');
      if (!sidecarReady) {
        console.warn('[boot] Local sidecar did not report ready within 3s; bootstrap may fall back to cloud.');
      }
    }

    // Anonymous browser session token (issue #3541). Server's validateApiKey
    // no longer trusts header-only signals (Origin / Referer / Sec-Fetch-Site
    // are all forgeable). Install a fetch interceptor ONCE, then mint a
    // wms_-prefixed HMAC token before the first API call. Desktop has its own
    // API key path and doesn't need this; Clerk-authenticated users will pass
    // their JWT in a Bearer header and the interceptor steps aside.
    if (!isDesktopRuntime()) {
      window.addEventListener(WM_SESSION_DEGRADED_EVENT, this.handleWmSessionDegraded);
      installWmSessionFetchInterceptor();
      // Guarded like every other call site (the interceptor's own, and both
      // periodic-refresh handlers). ensureWmSession() genuinely rejects on the
      // old WebView / Smart-TV engines this module targets — `new
      // AbortController()` and the timeout setTimeout sit outside mintSession's
      // try — and init() has no try/catch, so an unguarded await would abort
      // boot: no bootstrap hydration, no auth, no UI. main.ts catches that with
      // `.catch(console.error)`, so it would not even reach Sentry. Session
      // establishment is best-effort at this point; the refresh-on-401 layer is
      // the safety net.
      //
      // Boot does not await the mint. The fast tier is a credential-less public
      // read the interceptor passes straight through, and every session-bound
      // call goes through the interceptor, which awaits the in-flight mint.
      // Awaiting here put a full /api/wm-session round trip in front of the
      // first dashboard data.
      void ensureWmSession()
        .catch(() => false)
        .then(() => markLcpDebug('wm:boot:session-ready'));
    }

    // Hydrate in-memory cache from bootstrap endpoint. Awaits only the fast tier; the slow
    // tier loads in the background (off the first-paint critical path, #4488) and calls back
    // when it lands so the connectivity indicator re-snapshots (no reactive emitter exists).
    await fetchBootstrapData(() => {
      if (this.state.isDestroyed) return;
      this.bootstrapHydrationState = getBootstrapHydrationState();
      this.updateConnectivityUi();
      this.completePendingSlowTierFanout();
    });
    markLcpDebug('wm:boot:fast-bootstrap-ready');
    this.bootstrapHydrationState = getBootstrapHydrationState();

    // Verify OAuth OTT and hydrate auth session BEFORE any UI subscribes to auth state
    await initAuthState();
    initAuthAnalytics();
    installSignUpResume(createSignUpResumeOverlay());
    installCloudPrefsSync(SITE_VARIANT);
    window.addEventListener(CLOUD_PREFS_APPLIED_EVENT, this.handleCloudPrefsApplied);
    window.addEventListener('storage', this.handleSharedPreferenceStorage);
    window.addEventListener(
      CLOUD_PREFS_SIGN_IN_TERMINAL_EVENT,
      this.handleCloudPrefsSignInTerminal,
    );
    // Install the followed-countries auth listener once. Drives the
    // anon→signed-in handoff (mergeAnonymousLocal mutation) and sign-out
    // cleanup. Idempotent.
    installFollowedCountriesAuthListener();
    window.addEventListener(WM_FOLLOWED_COUNTRIES_CAP_DROP, this.handleFollowedCountriesCapDrop);
    this.enforceFreeTierLimits();

    let _prevUserId: string | null = null;
    // Whether the first settled auth state was seen (tab sync, #11141).
    let _authSettledOnce = false;
    let _convexWatchHandoffGeneration = 0;
    // Track the last-seen PRO entitlement so we can re-fire PRO-gated loaders
    // on a false→true transition or an account change while still premium.
    // Without this, loaders gated behind hasPremiumAccess() at init time (e.g.
    // loadTradePolicy) would sit empty until the next scheduled refresh — for
    // trade-policy that's a 10-minute wait post-sign-in. See PR #3295 review.
    let _prevHadPremium = hasPremiumAccess();
    // Pro-loader fan-out runs on EITHER Clerk auth changes OR Convex
    // entitlement changes — Pro can come from either signal (Clerk
    // user.role === 'pro' OR Convex tier >= 1 via Dodo). User-reported
    // on commodity.worldmonitor.app: Trade Policy panel stuck at "Loading…"
    // for a Pro Monthly subscriber because the original listener only
    // watched subscribeAuthState (Clerk-only); Convex Free→Pro transitions
    // never re-fired loadTradePolicy. Same root cause as PR #3409 layer-unlock.
    const firePremiumLoaders = (accountTransition = false): void => {
      // Account sign-in replaces anonymous/local preferences asynchronously.
      // Entitlement callbacks may arrive first; defer every ownership mutation
      // until cloud prefs signals success or error for this same account.
      this.reconcileTierOwnedPreferences();
      const hadPremium = _prevHadPremium;
      const nowPremium = hasPremiumAccess();
      if (nowPremium && (!hadPremium || accountTransition)) {
        // Load panels skipped at boot or cleared for an account change.
        // Each loader early-returns if the panel isn't
        // mounted and re-checks hasPremiumAccess() internally, so these
        // calls are safe and idempotent. Without this, panels would sit empty
        // until the next scheduled refresh (10+ min for trade-policy; FOREVER
        // on the full variant for stock-analysis / stock-backtest / daily-
        // market-brief / market-implications because their schedulers are
        // gated to SITE_VARIANT === 'finance'). The audit-locking regression
        // test in tests/premium-loaders-fan-out-coverage.test.mts asserts
        // every premium gate in data-loader.ts
        // has a matching call here.
        void this.dataLoader.loadPhysicalPremiumComparison();
        void this.dataLoader.loadMineralProduction();
        void this.dataLoader.loadTradePolicy();
        void this.dataLoader.loadStockAnalysis();
        void this.dataLoader.loadStockBacktest();
        void this.dataLoader.loadDailyMarketBrief();
        void this.dataLoader.loadMarketImplications();
        void this.dataLoader.loadWsbTickers();
        void this.dataLoader.loadResilienceRanking();
        void this.dataLoader.loadGlobalTenders();
        this.connectCorrelationAssessments();
      } else if (!nowPremium && hadPremium) {
        // Pro data must not remain visible or available from the client cache
        // after sign-out, expiry, or downgrade.
        this.dataLoader.clearPhysicalPremiumComparison();
        this.dataLoader.clearMineralProduction();
        void this.dataLoader.clearGlobalTenders();
        this.state.correlationEngine?.clearAssessments();
      }
      _prevHadPremium = nowPremium;
    };
    this.unsubEntitlementPremiumLoaders = onEntitlementChange(() => firePremiumLoaders());
    // Tester keys and a self-hosted install's desktop-key verdict are Pro
    // signals that settle after boot, so they re-run the same reconcile.
    this.unsubWidgetAccessPremiumLoaders = subscribeWidgetAccess(() => firePremiumLoaders());
    if (isDesktopRuntime()) {
      // Desktop cloud data rides the Pro credential (#9396). Requests sent
      // before it existed got 401s and tripped panel breakers, so start clean.
      this.unsubDesktopCloudAccess = watchDesktopCloudAccess(() => window.location.reload());
    }
    this.unsubFreeTier = subscribeAuthState((session) => {
      const userId = session.user?.id ?? null;
      const accountTransition = (
        (userId !== null && userId !== _prevUserId) ||
        (userId === null && _prevUserId !== null)
      );
      if (accountTransition) {
        // A cloud snapshot and its recovery version belong to the account that
        // was active when they arrived. Do not let a late Pro reconcile for a
        // different account consume that pending recovery opportunity.
        this.pendingCloudRecoverySyncVersion = undefined;
        this.freeTierGate.resetForAuthTransition();
      }

      if (userId !== null && userId !== _prevUserId) {
        const handoffGeneration = ++_convexWatchHandoffGeneration;
        // Claim dirty-key ownership for `userId` synchronously (and retire any
        // previous account's session on direct A -> B switches) before awaiting
        // the lazy tab-sync chunk, so preference edits made during that wait
        // cannot flush under the previous account and survive reconciliation.
        prepareSignInDirtyKeyOwnership(userId);
        // The token fences a LATE completion from a previous attempt for the
        // same account (sign-in A -> sign-out -> sign-in A): the queue settles
        // that stale attempt before this one runs, and an id-only guard would
        // let it release a handoff it does not own. The expiry callback is the
        // backstop for an attempt that never reaches a terminal outcome.
        const preferenceHandoffGeneration = this.tierPreferenceHandoff.begin(
          userId,
          () => { this.reconcileTierOwnedPreferences(); },
          // A 503 keeps the sign-in legitimately in flight for up to
          // Retry-After, which can outlast one grace window. Waiting beats
          // reconciling against pre-cloud state; the handoff's own ceiling
          // stops that wait from becoming indefinite.
          () => hasPendingCloudPrefsRetry(),
        );
        this.pendingPreferenceHandoffGeneration = preferenceHandoffGeneration;

        // Before cloud-prefs records this sign-in: tab sync reads which
        // account this browser's tabs came from.
        const tabSyncPrepared = this.startDashboardTabSync(userId);

        // Rebind Convex watches to the real Clerk userId (was bound to anon UUID at init)
        // destroyEntitlementSubscription deliberately PRESERVES the last
        // snapshot so a WebSocket reconnect doesn't flash paying users back to
        // locked. That preservation is wrong across an account change: until
        // the new user's first snapshot lands, getEntitlementState() still
        // describes the previous one. Anything reading it then attributes A's
        // plan to B — e.g. premium-denial's clientBelievesPro would read B's
        // legitimate 403 as A's entitlement desync and retry instead of
        // showing the upgrade CTA. Sign-out already resets for this reason;
        // an account switch carries the same hazard.
        void startAccountAuthHandoff({
          userId,
          isCurrent: () => (
            !this.state.isDestroyed &&
            handoffGeneration === _convexWatchHandoffGeneration &&
            getAuthState().user?.id === userId
          ),
          effects: {
            destroyEntitlementSubscription,
            beginEntitlementVerification,
            resetEntitlementState,
            markEntitlementVerificationUnavailable,
            destroySubscriptionWatch,
            rebindConvexAuthForWatchHandoff,
            initEntitlementSubscription,
            initSubscriptionWatch,
            cloudPrefsSignIn: async (nextUserId) => {
              await tabSyncPrepared.catch((err) => console.warn('[tab-sync] prepare failed:', err));
              if (
                this.state.isDestroyed
                || handoffGeneration !== _convexWatchHandoffGeneration
                || getAuthState().user?.id !== nextUserId
              ) {
                return;
              }
              return cloudPrefsSignIn(nextUserId, SITE_VARIANT, {
                handoffGeneration: preferenceHandoffGeneration,
              });
            },
          },
        });

        // Claim any anonymous purchase made before sign-in (anon → real user migration)
        const anonId = getStoredAnonId();
        if (anonId) {
          void (async () => {
            const [client, api] = await Promise.all([getConvexClient(), getConvexApi()]);
            if (!client || !api) return;
            // Wait for ConvexClient WebSocket auth handshake to complete.
            // Without this, mutations arrive at Convex before the server
            // has the JWT → "Authentication required" errors.
            const ready = await waitForConvexAuthForUser(userId, 10_000);
            if (!ready) {
              console.warn('[billing] claimSubscription skipped — Convex auth not ready');
              return;
            }
            const claimToken = getFreshStoredAnonClaimToken() ?? undefined;
            const result = await settleAccountOperation(
              userId,
              'claiming the anonymous subscription',
              () => client.mutation(api.payments.billing.claimSubscription, {
                anonId,
                ...(claimToken ? { claimToken } : {}),
              }),
            );
            assertAccountStillCurrent(userId, 'claiming the anonymous subscription');
            const claimed = result.claimed;
            const totalClaimed = claimed.subscriptions + claimed.entitlements +
                                 claimed.customers + claimed.payments;
            if (totalClaimed > 0) {
              console.log('[billing] Claimed anon subscription on sign-in:', claimed);
            }
            // Always remove after non-throwing completion — mutation is idempotent.
            // Prevents cold Convex init + mutation on every sign-in for non-purchasers.
            clearStoredAnonIdentity();
          })().catch((err: unknown) => {
            if (!isAccountStillCurrent(userId)) return;
            console.warn('[billing] claimSubscription failed:', err);
            // Non-fatal — anon ID preserved for retry on next page load
          });
        }

        // Accept a Business Pro seat invite (mirror of the anon-claim hook).
        // The invite link is /dashboard?accept-business-invite=<id>&token=<t>;
        // older emails used /settings, which vercel.json redirects here.
        // init() captured it before the map URL sync rewrote the query string,
        // so an invitee who signs up after landing still accepts it here.
        // Runs after sign-in so the invitee's Clerk email is available server-side.
        const pendingBusinessInvite = loadPendingBusinessInvite();
        if (pendingBusinessInvite) {
          void (async () => {
            const [client, api] = await Promise.all([getConvexClient(), getConvexApi()]);
            if (!client || !api) return;
            const ready = await waitForConvexAuthForUser(userId, 10_000);
            if (!ready) {
              console.warn('[business-seats] acceptBusinessInvite skipped — Convex auth not ready');
              return;
            }
            // settleAccountOperation also throws when the server accepted but
            // Clerk switched accounts meanwhile, so record acceptance here.
            let acceptedByServer = false;
            let failureKind: string | null = null;
            // Enterprise account invites share this capture and lifecycle;
            // only the mutation and the success copy differ.
            const isEnterpriseInvite = pendingBusinessInvite.kind === 'enterprise';
            const operation = isEnterpriseInvite
              ? 'accepting the Enterprise account invite'
              : 'accepting the Business Pro seat invite';
            try {
              await settleAccountOperation(
                userId,
                operation,
                () => (isEnterpriseInvite
                  ? client.mutation(api.enterpriseSeats.acceptInvite, {
                    memberId: pendingBusinessInvite.grantId as Id<'enterpriseMembers'>,
                    token: pendingBusinessInvite.token,
                  })
                  : client.mutation(api.payments.businessSeats.acceptBusinessInvite, {
                    grantId: pendingBusinessInvite.grantId as Id<'businessProGrants'>,
                    token: pendingBusinessInvite.token,
                  })
                ).then((result) => {
                  acceptedByServer = true;
                  return result;
                }),
              );
              assertAccountStillCurrent(userId, operation);
              this.panelLayout.reloadTeamDashboards();
              showToast(isEnterpriseInvite ? 'You have joined the Enterprise account' : 'Pro seat activated');
            } catch (err) {
              const kind = businessInviteErrorKind(err);
              failureKind = kind;
              if (!isAccountStillCurrent(userId)) return;
              if (kind === 'INVITE_EMAIL_MISMATCH') {
                showToast('This invite is for a different email address');
              } else if (kind === 'INVITEE_EMAIL_UNVERIFIED') {
                showToast('Verify your email address to accept this invite');
              } else if (kind === 'INVITE_EXPIRED') {
                showToast('This invite has expired');
              } else if (kind === 'BUSINESS_NOT_ACTIVE') {
                showToast('The Business plan that sent this invite is no longer active');
              } else if (kind === 'CONTRACT_ENDED') {
                showToast('The Enterprise contract that sent this invite has ended');
              } else if (kind === 'ALREADY_MEMBER_OF_ANOTHER_ACCOUNT') {
                showToast('This account already belongs to another Enterprise account');
              } else if (kind === 'INVITE_ALREADY_USED') {
                showToast('This invite has already been used');
              } else {
                showToast('Could not accept invite');
              }
              console.warn('[business-seats] acceptBusinessInvite failed:', err);
            } finally {
              // Forget the invite once it is settled so a refresh does not retry.
              // A wrong account or an account switch keeps it for the invited
              // account to accept in this tab.
              const keep = keepInviteAfterAttempt({
                accepted: acceptedByServer,
                accountChanged: !isAccountStillCurrent(userId),
                errorKind: failureKind,
              });
              if (!keep) clearPendingBusinessInvite(pendingBusinessInvite);
            }
          })();
        }
        if (loadPendingCheckoutIntent()) {
          this.resumePendingCheckoutSafely();
        }
        void this.resumeBillingPortal();
      } else if (userId === null && _prevUserId !== null) {
        // Clerk's mounted UserButton signs out through the SDK directly, so
        // this observed transition is the authoritative place to invalidate
        // cached/in-flight HTTP tokens and the authenticated Convex socket.
        invalidateConvexAuthForSignOut();
        // Supersede any server-auth wait that was started for the account
        // being signed out before it gets a chance to attach user watches.
        _convexWatchHandoffGeneration++;
        destroyEntitlementSubscription();
        destroySubscriptionWatch();
        signOutTabSync(this.panelLayout.getTabSyncHost(), _prevUserId);
        // After sign-out drops the panel values tab sync skipped, so lifting
        // the exclusion does not apply the departing account's layout.
        cloudPrefsSignOut();
        setCloudBlobApplyExclusions([]);
        resetEntitlementState();
        resetEntitlementVerification();
        this.tierPreferenceHandoff.clear();
        this.pendingPreferenceHandoffGeneration = undefined;
        this.dismissCheckoutLoadRetryBanner();
      }
      if (userId === null && _prevUserId === null && !session.isPending && !_authSettledOnce) {
        // The page loaded signed out: a session that ended with no page open
        // to see it (expiry, a sign-out elsewhere) is a departure too, so tab
        // changes made from here on are not filed under that account.
        signOutTabSync(this.panelLayout.getTabSyncHost());
      }
      if (!session.isPending) _authSettledOnce = true;
      _prevUserId = userId;
      // Run after account handoff/reset so this pass cannot enforce the
      // previous user's entitlement against the new user's panels.
      firePremiumLoaders(accountTransition);
    });


    const geoCoordsPromise: Promise<PreciseCoordinates | null> =
      this.state.isMobile && this.state.initialUrlState?.lat === undefined && this.state.initialUrlState?.lon === undefined
        ? resolvePreciseUserCoordinates(5000)
        : Promise.resolve(null);

    // Readiness must not wait for permission/position work (#7778): seed the
    // initial region synchronously from usable cached region/coordinates, else
    // timezone, else global (desktop map startup stays global because layout
    // reads this value before the background refinement below can land), then
    // let the shared in-flight lookup refine it in the background without
    // gating layout or event-handler setup. Desktop keeps its prior
    // region-ranked predictions via the same background path; only the map
    // view and the precise recenter stay mobile-only.
    this.state.resolvedLocation = initialRegionFromCache(this.state.isMobile);
    void resolveUserRegion().then(
      (region) => {
        if (this.state.isDestroyed) return;
        this.applyLateGeoRegion(region);
      },
      () => { /* failed location keeps the synchronous fallback usable */ },
    );

    // Phase 1: Layout (creates map + panels — they'll find hydrated data).
    // init() is async so the dynamic MapContainer import can resolve before
    // downstream code (e.g. mobileGeoCoords→state.map.setCenter) reads ctx.map.
    markLcpDebug('wm:layout:init-start');
    await this.panelLayout.init();
    markLcpDebug('wm:layout:init-complete');
    this.eventHandlers.setupSearchControls();
    // Mount synchronously before first paint: lazy-loading the top banner shifts
    // #panelsGrid down +45px after paint on mobile (CLS > 0.01).
    showProBanner(this.state.container);
    this.updateConnectivityUi();
    window.addEventListener('online', this.handleConnectivityChange);
    window.addEventListener('offline', this.handleConnectivityChange);

    // The single automatic precise recenter for this startup (mobile only,
    // never desktop) runs as background work so a slow position lookup never
    // blocks layout, event-handler, or data readiness (#7778). It fires only
    // while the app is alive and no explicit URL view/coordinates or
    // user/programmatic navigation has claimed the camera since layout: the
    // authority snapshot below is taken after map construction, and any later
    // pan/zoom (humanViewportInteractionToken), preset, search, or country
    // navigation supersedes it.
    const recenterAuthorityToken = this.state.map?.getViewportAuthorityToken() ?? 0;
    const urlClaimedCamera = this.state.initialUrlState != null && (
      this.state.initialUrlState.view !== undefined ||
      (this.state.initialUrlState.lat !== undefined && this.state.initialUrlState.lon !== undefined)
    );
    void geoCoordsPromise.then((mobileGeoCoords) => {
      if (!mobileGeoCoords || this.state.isDestroyed) return;
      if (!this.state.isMobile || this.autoGeoRecenterApplied || urlClaimedCamera) return;
      const map = this.state.map;
      if (!map || map.getViewportAuthorityToken() !== recenterAuthorityToken) return;
      this.autoGeoRecenterApplied = true;
      map.setCenter(mobileGeoCoords.lat, mobileGeoCoords.lon, 6);
    });

    // Happy variant: pre-populate panels from persistent cache for instant render
    if (SITE_VARIANT === 'happy') {
      await this.dataLoader.hydrateHappyPanelsFromCache();
    }

    // Phase 2: Shared UI components
    if (!this.state.isMobile) {
      void this.initFindingsBadge();
    }

    void this.initBreakingAlerts();

    // Phase 3: UI setup methods
    this.eventHandlers.startHeaderClock();
    this.eventHandlers.setupPlaybackControl();
    this.eventHandlers.setupStatusPanel();
    this.eventHandlers.setupPizzIntIndicator();
    this.eventHandlers.setupLlmStatusIndicator();
    this.eventHandlers.setupExportPanel();
    this.eventHandlers.setupSearchControls();

    // Correlation engine is constructed lazily at its post-loadAllData run site
    // (Phase 6 below) so its bytes + adapters stay off the eager boot graph (#4486).
    this.eventHandlers.setupUnifiedSettings();
    this.disposeReconnectNotice = mountChannelReconnectNotice(this.state.container, () => {
      void this.state.unifiedSettings?.open('notifications');
    });
    this.eventHandlers.setupAuthWidget();
    // Capture any ?ref= / ?wm_referral= from the URL into localStorage
    // and strip from the visible URL. Runs BEFORE the pending-checkout
    // capture so a /dashboard?ref=X&checkoutProduct=Y landing preserves both
    // signals. Pure read of current URL — no-op when neither param is
    // present.
    captureReferralFromUrl();
    // Wire checkout-attempt lifecycle watchers (sign-out clear) before
    // any capture/resume path runs, so a stale session from a prior
    // user can't bleed into the current one.
    initCheckoutWatchers();
    // Stale attempt records are ignored by loadCheckoutAttempt() via
    // the 24h TTL — no separate sweep needed. The attempt record's
    // only consumer (the failure-retry banner) runs handleCheckoutReturn
    // synchronously during panel-layout mount, which is after the
    // captureePendingCheckoutIntentFromUrl repopulates it for any /pro
    // handoff — so no race exists that would want to sweep pre-capture.
    const pendingCheckout = capturePendingCheckoutIntentFromUrl();
    if (pendingCheckout) {
      // Checkout intent from /pro page redirect. Resume immediately if
      // already authenticated, otherwise the auth callback handles it.
      this.resumePendingCheckoutSafely();
    }
    // Payment-email fallback (/dashboard?billing=portal): open the portal
    // now if signed in, else after the sign-in the auth listener observes.
    if (captureBillingPortalIntentFromUrl()) {
      void this.resumeBillingPortal(true);
    }
    // Register the hosted sign-in reload guard only after all URL intents and
    // checkout watchers are in place, so an early redirect cannot strip params.
    this.removeDashboardReloadGuard = registerDashboardReloadGuard(() =>
      this.accountSettingsIntent.canResumeAfterReload()
      && this.digestTrialIntent.canResumeAfterReload()
      && canResumeCheckoutAfterReload(),
    );

    // Phase 4: MapLayerHandlers, CountryIntel. SearchManager is lazy-loaded
    // on first CMD+K/search-button open so its modal catalog stays off startup.
    this.eventHandlers.setupMapLayerHandlers();
    await this.countryIntel.init();
    // Unblock any WebMCP tool invocations that arrived during startup.
    this.resolveUiReady();
    markLcpDebug('wm:boot:webmcp-ui-ready');

    // Phase 5: Event listeners + URL sync
    this.eventHandlers.init();
    // Capture deep link params BEFORE URL sync overwrites them
    const initState = parseMapUrlState(window.location.search, this.state.mapLayers);
    this.pendingDeepLinkCountry = initState.country ?? null;
    this.pendingDeepLinkExpanded = initState.expanded === true;
    this.pendingDeepLinkChokepoint = initState.chokepoint ?? null;
    const earlyParams = new URLSearchParams(window.location.search);
    if (earlyParams.get('settings') === 'notifications') {
      void this.state.unifiedSettings?.open('notifications');
    }
    // ?settings=account, or an intent stored before a sign-in redirect. It
    // waits for the session (Clerk loads on idle), so act on every auth
    // emission until it opens.
    if (this.accountSettingsIntent.isPending()) {
      this.unsubAccountSettingsIntent = subscribeAuthState(() => {
        if (this.accountSettingsIntent.resume() !== 'opened') return;
        // subscribeAuthState emits synchronously, before the assignment below.
        queueMicrotask(() => {
          this.unsubAccountSettingsIntent?.();
          this.unsubAccountSettingsIntent = null;
        });
      });
    }
    if (this.digestTrialIntent.isPending()) {
      this.digestTrialD0Reservation = reserveD0Prompt();
      this.unsubDigestTrialIntent = subscribeAuthState(() => {
        const outcome = this.digestTrialIntent.resume();
        if (outcome === 'none') {
          this.digestTrialD0Reservation?.release();
          this.digestTrialD0Reservation = null;
          queueMicrotask(() => {
            this.unsubDigestTrialIntent?.();
            this.unsubDigestTrialIntent = null;
          });
          return;
        }
        if (outcome !== 'opened') return;
        queueMicrotask(() => {
          this.unsubDigestTrialIntent?.();
          this.unsubDigestTrialIntent = null;
        });
      });
    }
    this.pendingDeepLinkStoryCode = earlyParams.get('c') ?? null;
    this.pendingDeepLinkSearchQuery = readDashboardSearchQuery(window.location.search);
    this.pendingOrbitalShareLink = takeOrbitalShareLink();
    connectOrbitalLookupMap(() => this.state.map);
    this.eventHandlers.setupUrlStateSync();
    if (import.meta.env.VITE_E2E === '1') {
      document.documentElement.dataset.wmEventHandlersReady = 'true';
    }

    this.countryIntel.onBriefStateChange(({ visible }) => {
      // The loading panel opens with a placeholder code; the deep link stays
      // pending until a real country shows or the panel closes.
      const code = this.state.countryBriefPage?.getCode();
      if (!visible || (code && !code.startsWith('__'))) this.state.pendingCountryBrief = null;
      this.eventHandlers.syncUrlState();
    });

    // Start deep link handling early — its retry loop polls hasSufficientData()
    // independently, so it must not be gated behind loadAllData() which can hang.
    this.handleDeepLinks();

    // Phase 6: Data loading
    this.dataLoader.syncDataFreshnessWithLayers();
    const slowTierReady = this.waitForSlowBootstrapCheckpoint();
    if (this.state.isDestroyed) return;
    // forceAll=false at bootstrap: data-loader's existing per-panel
    // viewport gate (shouldLoad(id) = forceAll || isPanelNearViewport(id))
    // now actually fires, cutting the ~80-request fan-out down to the
    // panels currently above the fold. IntersectionObserver wiring in
    // panel-layout.ts plus handleViewportPrime above re-trigger
    // loadAllData() as below-fold panels enter the viewport. (#3990)
    // Slow-tier hydration keys are consume-once (getHydratedData deletes on
    // read) and the visible-data consumers in loadAllData read them at task
    // start. If the fan-out runs before the slow tier settles, those reads miss
    // and fall back to per-panel RPCs that never re-read the late payload —
    // wasting the ~500 KB slow-tier bootstrap. The shell LCP element already
    // painted back in panelLayout.init() (Phase 1), so awaiting here is OFF the
    // LCP critical path; it stays bounded by waitForBootstrapSlowTier's timeout
    // (3.5 s browser / 8.5 s desktop). (#4512)
    const settled = await slowTierReady;
    if (this.state.isDestroyed) return;
    // Snapshot whether precision geometry was already loaded BEFORE the fan-out
    // (the map renderer triggers the memoized fetch early). If so, the fan-out's
    // geometry-dependent CII ingests already attributed correctly and the
    // post-LCP replay would just be a redundant second CII compute + choropleth
    // repaint, so we skip it below. (#4512)
    const geometryReadyBeforeFanout = isCountryGeometryLoaded();
    if (!settled) {
      this.slowTierWaitTimedOut = true;
      // No fan-out mark here: the deferred runVisibleDataFanout() emits the paired
      // start/complete, and a second start would read as a phantom fan-out.
      await this.dataLoader.loadAllData();
    } else {
      await this.runVisibleDataFanout();
    }
    const countryGeometryReady = this.preloadCountryGeometryForPostLcpWork();

    // If bootstrap was served from cache but live data just loaded, promote the status indicator
    markBootstrapAsLive();
    this.bootstrapHydrationState = getBootstrapHydrationState();
    this.updateConnectivityUi();

    // Initial correlation engine run is post-LCP background work. Wait for
    // precision country geometry there instead of before visible data fan-out.
    this.startPostLcpIntelligence(countryGeometryReady, geometryReadyBeforeFanout);

    // Hide unconfigured layers after first data load
    if (!isAisConfigured()) {
      this.state.map?.hideLayerToggle('ais');
    }
    if (isOutagesConfigured() === false) {
      this.state.map?.hideLayerToggle('outages');
    }
    if (!CYBER_LAYER_ENABLED) {
      this.state.map?.hideLayerToggle('cyberThreats');
    }

    // Phase 7: Refresh scheduling
    this.setupRefreshIntervals();
    this.eventHandlers.setupSnapshotSaving();
    cleanOldSnapshots().catch((e) => console.warn('[Storage] Snapshot cleanup failed:', e));

    // Phase 8: Update checks (Tauri desktop only)
    if (isDesktopRuntime()) {
      void import('@/app/desktop-updater')
        .then(({ DesktopUpdater }) => {
          if (this.state.isDestroyed) return;
          const updater = new DesktopUpdater(this.state);
          this.modules.unshift(updater);
          updater.init();
        })
        .catch(() => {});
    }

    // Analytics
    trackEvent('wm_app_loaded', {
      load_time_ms: Math.round(performance.now() - initStart),
      panel_count: Object.keys(this.state.panels).length,
    });
    this.eventHandlers.setupPanelViewTracking();
  }

  /**
   * Apply a late-arriving geolocation region without another network request
   * solely for geolocation (#7778). Updates prediction prioritization from the
   * kept candidate set using the same regional match rules; the failed-location
   * path keeps the synchronous fallback usable without a map jump. Never
   * late-recenters desktop. Guarded on isDestroyed so callbacks from a
   * destroyed (re-initialized) App cannot move the new map or its panels.
   */
  private applyLateGeoRegion(region: string): void {
    if (this.state.isDestroyed) return;
    if (!region || region === 'global') return;
    if (region === this.state.resolvedLocation) return;
    this.state.resolvedLocation = region as AppContext['resolvedLocation'];
    this.dataLoader.reprioritizeLateRegionPredictions(region);
  }

  private shouldDeferTierPreferenceReconciliation(): boolean {
    return this.tierPreferenceHandoff.shouldDefer(getAuthState().user?.id ?? null);
  }

  /** Reconcile all gate-owned preferences against one settled account view. */
  private reconcileTierOwnedPreferences(): boolean {
    if (this.shouldDeferTierPreferenceReconciliation()) return false;
    this.enforceFreeTierLimits();
    // Stored dashboard-tab snapshots have their own panel copies.
    this.panelLayout.healStoredTabSnapshots();
    this.healLockedMapLayers(this.freeTierGate.authSettleDeadlineExceeded);
    return true;
  }

  private persistJsonStorageValue<T>(key: string, value: T): boolean {
    try {
      localStorage.setItem(key, JSON.stringify(value));
      return true;
    } catch (error) {
      if (isQuotaError(error)) markStorageQuotaExceeded();
      else console.warn(`Failed to save ${key} to storage:`, error);
      return false;
    }
  }

  /**
   * Grace-timer state for the free-tier gate. Lives in a collaborator so the
   * backstop can be driven by tests; App itself is not importable from the
   * node:test suites.
   */
  private readonly freeTierGate = new FreeTierGate(() => {
    if (this.shouldDeferTierPreferenceReconciliation()) return;
    this.enforceFreeTierLimits();
    this.panelLayout.healStoredTabSnapshots();
    // Clerk can remain pending forever when its script or key is unavailable.
    // The gate's deadline is the explicit free-tier answer in that case, so
    // heal stale locked map-layer state as well as panel/source state.
    this.healLockedMapLayers(true);
  });

  /**
   * Sanitize a map-layer snapshot only after the entitlement answer is safe to
   * treat as free. The fallback argument is deliberately explicit: pending
   * auth is not evidence that a paying user is free, but the bounded gate is.
   */
  private sanitizeMapLayersForTier(
    layers: MapLayers,
    fallbackActive = this.freeTierGate.authSettleDeadlineExceeded,
    options: { ephemeralSnapshot?: boolean } = {},
  ): MapLayers {
    // A `?layers=` deep link is a VIEW, not the user's saved preference:
    // parseMapUrlState rebuilds every LAYER_KEYS entry from the query string.
    // Treating it as durable state let a shared link overwrite the stored
    // (and cloud-synced) preference and seed gate ownership the user never
    // chose, so an ephemeral snapshot is sanitized for display only.
    const ephemeral = options.ephemeralSnapshot ?? false;
    const premium = hasPremiumAccess();
    // A Pro deep link is already entitled. Preserve the exact URL-derived
    // display snapshot and do not even read durable gate ownership: restoring
    // it here would enable layers the shared link deliberately omitted.
    if (premium && ephemeral) return layers;

    const existingOwnership = new Set(
      loadFromStorage<string[]>(STORAGE_KEYS.mapLayerGateOwnership, []),
    );

    if (premium) {
      if (existingOwnership.size === 0) return layers;
      const restored = sanitizeLayersForVariant(
        restoreGateOwnedLockedLayers(layers, existingOwnership),
        SITE_VARIANT as MapVariant,
      );
      // sanitizeLayersForVariant always returns a fresh object, so `restored
      // === layers` is never true — an identity check here silently persisted
      // on every pass. Compare by value.
      const unchanged = mapLayerStatesEqual(layers, restored);
      const persistence = persistGateOwnershipTransition(
        'pro',
        () => unchanged
          || this.persistJsonStorageValue(STORAGE_KEYS.mapLayers, restored),
        () => this.persistJsonStorageValue(STORAGE_KEYS.mapLayerGateOwnership, []),
      );
      return persistence.preferencePersisted ? restored : layers;
    }

    if (!shouldSanitizeLockedLayers(premium, isProTierResolved(), fallbackActive)) {
      return layers;
    }

    // Strip locked layers from the view without recording ownership: a shared
    // link naming a locked layer must not make that layer auto-enable if the
    // user later subscribes.
    if (ephemeral) return sanitizeLockedLayers(layers, false);

    const reconciled = sanitizeLockedLayersWithOwnership(layers, existingOwnership);
    const ownershipChanged = !stringSetsEqual(existingOwnership, reconciled.gateOwned);
    persistGateOwnershipTransition(
      'free',
      () => reconciled.layers === layers
        || this.persistJsonStorageValue(STORAGE_KEYS.mapLayers, reconciled.layers),
      () => !ownershipChanged
        || this.persistJsonStorageValue(
          STORAGE_KEYS.mapLayerGateOwnership,
          [...reconciled.gateOwned],
        ),
    );
    // Entitlement is a live safety boundary: blocked/quota-limited storage
    // must not leave a locked layer rendered. The ordered writes above retain
    // enough durable state to retry without ever persisting the destructive
    // preference before ownership.
    return reconciled.layers;
  }

  /** Heal the live map and persisted state after a downgrade or free fallback. */
  private healLockedMapLayers(
    fallbackActive = this.freeTierGate.authSettleDeadlineExceeded,
  ): void {
    const initialUrlLayers = this.state.initialUrlState?.layers;
    if (initialUrlLayers) {
      const healedUrlLayers = this.sanitizeMapLayersForTier(
        initialUrlLayers,
        fallbackActive,
        { ephemeralSnapshot: true },
      );
      if (healedUrlLayers !== initialUrlLayers && this.state.initialUrlState) {
        this.state.initialUrlState.layers = healedUrlLayers;
      }
    }
    // When the session booted from a `?layers=` link, state.mapLayers IS that
    // URL-derived view (seeded from the same local in the constructor), so this
    // heal must stay ephemeral too. The boot-time ephemeral pass usually
    // no-ops — shouldSanitizeLockedLayers is false while the tier is still
    // unresolved — which makes THIS the call that actually acts, and a
    // non-ephemeral run here would seed gate ownership from the link and write
    // it to the stored preference, undoing the deep-link fix entirely.
    const healed = this.sanitizeMapLayersForTier(
      this.state.mapLayers,
      fallbackActive,
      initialUrlLayers ? { ephemeralSnapshot: true } : {},
    );
    if (healed === this.state.mapLayers) return;
    this.state.mapLayers = healed;
    this.state.map?.setLayers(healed);
    this.dataLoader.syncDataFreshnessWithLayers();
  }

  /**
   * Put back everything the free-tier gate hid, now that we know the user is
   * Pro: the cw-* custom widgets AND the panels the count cap clamped off past
   * FREE_MAX_PANELS. Both now carry `proGated`, so the targeted restore covers
   * both; only the legacy sweep below stays widget-specific.
   *
   * Covers the free→pro upgrade, and heals users whose widgets were disabled
   * by a pre-fix build (see the one-time recovery below — those entries
   * pre-date the `proGated` marker, so they need the sweep).
   */
  private restoreProGatedPanelsForTier(cloudSyncVersion?: number): boolean {
    const panelSettings = loadLivePanels(this.state);
    let restored = restoreProGatedPanels(panelSettings);

    // ── One-time recovery for pre-`proGated` damage ───────────────────
    // Strictly once per browser. The sweep cannot tell legacy gate damage from
    // a widget the user hid on purpose (both are `enabled: false` with no
    // marker), so re-running it would silently un-hide deliberate hides. It was
    // previously re-armed on every cloud panels snapshot, which fires on
    // effectively every sign-in for a multi-device user — that re-arm is gone.
    //
    // Each device still heals itself on its first post-fix Pro reconcile, and
    // from then on `proGated` travels with the synced blob, so the targeted
    // restore above covers the cross-device case. A panel-bearing cloud
    // generation received before entitlement settles is retained in memory
    // until that Pro reconcile, so the one bounded second chance is not lost.
    //
    // The marker is burned on the first look, not the first repair: widget
    // specs are device-local (`wm-custom-widgets` is not a cloud-sync key), so
    // `loadWidgets()` is fully hydrated here and "found nothing" is a real
    // answer, not a not-yet-loaded one.
    try {
      let ownedWidgetIds: Set<string> | null = null;
      const sweepLegacy = (): void => {
        ownedWidgetIds ??= new Set(loadWidgets().map((w) => w.id));
        restored = sweepLegacyDisabledCustomWidgets(restored, ownedWidgetIds);
      };
      const recoveryMarker = localStorage.getItem(CW_PRO_GATE_RECOVERY_KEY);
      const baselineRaw = localStorage.getItem(CW_PRO_GATE_CLOUD_RECOVERY_BASELINE_KEY);
      const baselineParsed = baselineRaw === null ? Number.NaN : Number.parseInt(baselineRaw, 10);
      const baselineSyncVersion = Number.isFinite(baselineParsed) ? baselineParsed : null;
      const appliedRaw = localStorage.getItem(CW_PRO_GATE_CLOUD_RECOVERY_APPLIED_KEY);
      const appliedParsed = appliedRaw === null ? Number.NaN : Number.parseInt(appliedRaw, 10);
      const appliedSyncVersion = Number.isFinite(appliedParsed) ? appliedParsed : null;
      const effectiveCloudSyncVersion = cloudSyncVersion ?? this.pendingCloudRecoverySyncVersion;

      if (!recoveryMarker) {
        sweepLegacy();
        localStorage.setItem(CW_PRO_GATE_RECOVERY_KEY, 'done');
        // The current cloud snapshot was swept as part of the first recovery,
        // so mark it consumed when this call came from cloud reconciliation.
        const baseline = effectiveCloudSyncVersion ?? getSyncVersion();
        localStorage.setItem(CW_PRO_GATE_CLOUD_RECOVERY_BASELINE_KEY, String(baseline));
        if (effectiveCloudSyncVersion !== undefined) {
          localStorage.setItem(CW_PRO_GATE_CLOUD_RECOVERY_APPLIED_KEY, String(effectiveCloudSyncVersion));
        }
      } else if (baselineSyncVersion === null && effectiveCloudSyncVersion !== undefined) {
        // A browser may have burned the original marker before this bounded
        // cloud-generation guard shipped. Give its first observed cloud
        // snapshot one recovery pass, then never re-arm for later versions.
        sweepLegacy();
        localStorage.setItem(CW_PRO_GATE_CLOUD_RECOVERY_BASELINE_KEY, String(effectiveCloudSyncVersion));
        localStorage.setItem(CW_PRO_GATE_CLOUD_RECOVERY_APPLIED_KEY, String(effectiveCloudSyncVersion));
      } else if (baselineSyncVersion === null) {
        localStorage.setItem(CW_PRO_GATE_CLOUD_RECOVERY_BASELINE_KEY, String(getSyncVersion()));
      } else if (shouldRunCloudLegacyRecovery(baselineSyncVersion, appliedSyncVersion, effectiveCloudSyncVersion)) {
        // One bounded second chance covers a pre-fix snapshot arriving after
        // the local migration marker was already consumed. Deliberate hides
        // are protected from future cloud replays by the applied marker.
        sweepLegacy();
        localStorage.setItem(CW_PRO_GATE_CLOUD_RECOVERY_APPLIED_KEY, String(effectiveCloudSyncVersion));
      }
    } catch {
      // Persistence-only migration; blocked storage already uses defaults.
    }

    if (!panelGateStateChanged(panelSettings, restored)) return false;

    saveLivePanels(this.state, restored);
    this.state.panelSettings = restored;
    this.panelLayout.applyPanelSettings();
    this.state.unifiedSettings?.refreshPanelToggles();
    console.log('[App] Pro: restored custom widget panels hidden by the free-tier gate');
    return true;
  }

  private currentSourceCapLanguage(): string {
    let explicitLocale = '';
    try { explicitLocale = localStorage.getItem('wm-locale-explicit') || ''; } catch { /* private mode */ }
    return ((explicitLocale || navigator.language || 'en').split('-')[0] ?? 'en').toLowerCase();
  }

  private sourceCapProtectedNames(userLang: string): Set<string> {
    const protectedNames = new Set<string>(FREE_CAP_PROTECTED_SOURCES);
    for (const name of getStrategicDefaultSources()) protectedNames.add(name);
    if (userLang !== 'en') {
      for (const name of getLocaleBoostedSources(userLang)) protectedNames.add(name);
    }
    return protectedNames;
  }

  /** Reconcile or restore the persisted 80-source cap without losing user intent. */
  private reconcileSourceLimitForTier(pro: boolean): boolean {
    let ownershipMetadataExists = false;
    try {
      ownershipMetadataExists = localStorage.getItem(STORAGE_KEYS.sourceGateOwnership) !== null;
    } catch { /* optional persistence */ }
    const storedDisabled = SITE_VARIANT === 'full'
      ? repairDisabledFeedList(this.currentSourceCapLanguage())
      : loadDisabledFeedList(null);
    // Read again: a repair that could not be saved must not count as persisted.
    const persistedDisabled = new Set(loadDisabledFeedList(null) ?? []);
    const pending = this.state.pendingSourcePreferences;
    const baselineDisabled = new Set(pending?.fallbackDisabledSources ?? storedDisabled ?? []);
    for (const [name, disabled] of pending?.edits ?? []) {
      if (disabled) baselineDisabled.add(name);
      else baselineDisabled.delete(name);
    }
    const persistedGateOwned = new Set(
      loadFromStorage<string[]>(STORAGE_KEYS.sourceGateOwnership, []),
    );
    let gateOwned = new Set(pending?.baselineGateOwned ?? persistedGateOwned);
    const userLang = this.currentSourceCapLanguage();
    const protectedNames = this.sourceCapProtectedNames(userLang);

    // Heal untouched profiles capped before ownership metadata existed. Exact
    // matching preserves every customized denylist.
    if (!ownershipMetadataExists && !pending?.baselineGateOwned) {
      const defaultUserDisabled = new Set(computeDefaultDisabledSources(userLang));
      const expectedGateOwned = selectSourcesUnderCap(
        FEEDS,
        INTEL_SOURCES,
        defaultUserDisabled,
        FREE_MAX_SOURCES,
        protectedNames,
      ).autoDisabled;
      gateOwned = inferExactSourceGateOwnership(
        baselineDisabled,
        defaultUserDisabled,
        expectedGateOwned,
      ) ?? gateOwned;
    }

    for (const name of pending?.edits.keys() ?? []) gateOwned.delete(name);
    const userDisabled = restoreGateOwnedSources(baselineDisabled, gateOwned);
    let nextDisabled: Set<string>;
    let nextGateOwned: Set<string>;
    if (pro) {
      nextDisabled = userDisabled;
      nextGateOwned = new Set();
    } else {
      const nextAutoDisabled = selectSourcesUnderCap(
        FEEDS,
        INTEL_SOURCES,
        userDisabled,
        FREE_MAX_SOURCES,
        protectedNames,
      ).autoDisabled;
      const reconciled = reconcileSourceGateOwnership(
        userDisabled,
        nextAutoDisabled,
      );
      nextDisabled = reconciled.disabled;
      nextGateOwned = reconciled.gateOwned;
    }

    const disabledChanged = !stringSetsEqual(persistedDisabled, nextDisabled);
    const ownershipChanged = !ownershipMetadataExists
      || !stringSetsEqual(persistedGateOwned, nextGateOwned);
    const persistence = persistGateOwnershipTransition(
      pro ? 'pro' : 'free',
      () => !disabledChanged
        || this.persistJsonStorageValue(STORAGE_KEYS.disabledFeeds, [...nextDisabled]),
      () => !ownershipChanged
        || this.persistJsonStorageValue(
          STORAGE_KEYS.sourceGateOwnership,
          [...nextGateOwned],
        ),
    );
    const disabledPersisted = disabledChanged && persistence.preferencePersisted;
    const ownershipPersisted = ownershipChanged && persistence.ownershipPersisted;
    const migrationMarkers = (pending?.migrationMarkers ?? []).filter(marker =>
      !persistence.preferencePersisted || !safeStorageSetChecked(marker, 'done'));
    this.state.pendingSourcePreferences = persistence.complete && migrationMarkers.length === 0
      ? undefined
      : {
        gateOwned: nextGateOwned,
        // A partial write can leave the stored and live cap on different snapshots.
        baselineGateOwned: persistence.preferencePersisted ? nextGateOwned : gateOwned,
        fallbackDisabledSources: persistence.preferencePersisted ? undefined : pending?.fallbackDisabledSources,
        edits: pending?.edits ?? new Map(),
        migrationMarkers,
      };
    if (!stringSetsEqual(this.state.disabledSources, nextDisabled)) {
      // The live entitlement boundary must not depend on localStorage health.
      // Durable writes remain ordered/retryable above, but free users stay
      // capped and Pro users unlock immediately even when quota is exhausted.
      this.state.disabledSources = new Set(nextDisabled);
    }
    if (disabledPersisted || ownershipPersisted) {
      console.log(pro
        ? `[App] Pro: restored ${gateOwned.size} source(s) disabled by the free-tier gate`
        : `[App] Free tier: reconciled ${nextGateOwned.size} gate-owned source disable(s)`);
    }
    return disabledPersisted || ownershipPersisted;
  }

  /**
   * Enforce free-tier panel and source limits.
   * Reads current values from storage, trims if necessary, and saves back.
   * Safe to call multiple times (idempotent) — e.g. on auth state changes.
   */
  private enforceFreeTierLimits(cloudSyncVersion?: number): boolean {
    // ── One-time v1 cap-bug recovery ──────────────────────────────────
    // Pre-2026-05-01 the source cap was enforced by Array.sort().slice(),
    // which silently auto-disabled every source past alphabetical position
    // FREE_MAX_SOURCES — catastrophically erasing late-alphabet categories
    // (Layoffs, Semiconductors, IPO, Funding, Product Hunt, …). Storage
    // didn't track auto-disabled vs user-disabled, so a heuristic that runs
    // on every load would silently undo a user who legitimately disabled
    // every source in a category — and re-undo it on every refresh forever.
    //
    // Migration approach: run findFullyDisabledCategories ONCE, gated by
    // disabledFeedsSchema version. After the migration completes, bump
    // schema → 1 so subsequent loads skip recovery entirely. Users who
    // explicitly toggle off every source in a category post-migration
    // keep that preference permanently. Trade-off: a user who BEFORE the
    // migration legitimately disabled every source in a category will lose
    // those preferences once. That's acceptable since v1 victims have been
    // suffering silent breakage and the explicit-full-category-disable
    // pattern is rare (users typically hide the whole panel instead).
    const schemaVersion = loadFromStorage<number>(STORAGE_KEYS.disabledFeedsSchema, 0);
    if (schemaVersion < 1) {
      const disabled = new Set(loadDisabledFeedList([]));
      const recoverable = findFullyDisabledCategories(FEEDS, disabled);
      if (recoverable.length > 0) {
        for (const name of recoverable) disabled.delete(name);
        saveToStorage(STORAGE_KEYS.disabledFeeds, Array.from(disabled));
        console.log(`[App] One-time v1-cap-bug migration: re-enabled ${recoverable.length} source(s) from fully-disabled categories. This will not run again.`);
      }
      saveToStorage(STORAGE_KEYS.disabledFeedsSchema, 1);
    }

    if (isProUser()) {
      this.freeTierGate.cancelFallback();
      const panelsChanged = this.restoreProGatedPanelsForTier(cloudSyncVersion);
      this.reconcileSourceLimitForTier(true);
      return panelsChanged;
    }

    // Pro/free is NOT knowable yet on an auth-enabled page load. initAuthState()
    // deliberately does not await Clerk (2.98 MB, loaded on requestIdleCallback
    // with a 4 s timeout) and the Convex entitlement snapshot lands later
    // still, so getAuthState() is `{ user: null, isPending: true }` here — a
    // signed-in Pro user is indistinguishable from an anonymous one at this
    // point. Builds without Clerk settle anonymous synchronously instead.
    //
    // That matters because the clamp below is a PERSISTED write and
    // enforceFreePanelLimit disables every cw-* custom widget on the free
    // tier. Running it against an unresolved session wrote `enabled: false`
    // into STORAGE_KEYS.panels for Pro users' widgets on every single refresh:
    // the specs survived in wm-custom-widgets but the panels never mounted
    // again, so custom widgets appeared to vanish the moment the page
    // reloaded. (The widget e2e suite missed it because it seeds the legacy
    // wm-widget-key, which makes isProUser() true synchronously at boot.)
    //
    // Deferring is free: firePremiumLoaders() re-runs this on the Clerk auth
    // event and on every Convex entitlement snapshot. The fallback timer
    // covers the one case where neither ever arrives — a configured Clerk
    // script fails to load and isPending stays true, so the free-tier caps
    // would otherwise never be enforced.
    //
    // The same blindness recurs after Clerk settles: the auth callback runs
    // firePremiumLoaders() before initEntitlementSubscription() rebinds, so
    // for a signed-in user getEntitlementState() is still null and
    // isEntitled() is deterministically false at that instant — a Convex-only
    // Pro subscriber would be clamped as free on every load. Defer for that
    // window too; the entitlement snapshot re-runs this and the same fallback
    // timer bounds a snapshot that never arrives.
    const session = getAuthState();
    if (
      shouldDeferFreeTierEnforcement(
        session.isPending,
        session.user !== null,
        getEntitlementState() !== null,
        this.freeTierGate.authSettleDeadlineExceeded,
      )
    ) {
      this.freeTierGate.scheduleFallback();
      return false;
    }
    // Tier is known — drop the backstop instead of letting it fire a redundant
    // enforcement pass 8 s into every session.
    this.freeTierGate.cancelFallback();

    // --- Panel limit ---
    // Delegate to the shared enforceFreePanelLimit helper so this boot path and
    // the dashboard-tab add/switch/load paths stay in lockstep (same cw-* and
    // count rules). isPro is false here — the isProUser() early-return above
    // already short-circuited pro users.
    let panelSettings = loadLivePanels(this.state);
    let panelsChanged = false;
    try {
      if (!localStorage.getItem(FREE_MAP_PANEL_ACCESS_KEY)) {
        const restoredPanels = restoreFreeMapPanelAccess(panelSettings);
        if (panelSettings.map?.enabled !== restoredPanels.map?.enabled) {
          panelSettings = restoredPanels;
          panelsChanged = true;
        }
        localStorage.setItem(FREE_MAP_PANEL_ACCESS_KEY, 'done');
      }
    } catch {
      // Persistence-only migration; blocked storage already uses defaults.
    }
    const clampedPanels = enforceFreePanelLimit(panelSettings, false);
    for (const key of Object.keys(panelSettings)) {
      if (panelSettings[key]?.enabled !== clampedPanels[key]?.enabled) {
        panelsChanged = true;
        break;
      }
    }
    if (panelsChanged) {
      saveLivePanels(this.state, clampedPanels);
      this.state.panelSettings = clampedPanels;
      // Auth and entitlement callbacks can reach this path after the layout
      // has mounted. Persisting the clamp is not enough in that case: remove
      // now-ineligible panels from the live dashboard immediately as well.
      this.panelLayout.applyPanelSettings();
      this.state.unifiedSettings?.refreshPanelToggles();
      console.log(`[App] Free tier: enforced ${FREE_MAX_PANELS}-panel limit (disabled over-cap / cw-* panels)`);
    }

    this.reconcileSourceLimitForTier(false);
    return panelsChanged;
  }

  public destroy(): void {
    // Invalidate optional local-AI continuations FIRST: any detached
    // mlWorker.whenReady() callback captured below terminates instead of
    // downloading models or restarting for a destroyed app (#7779).
    this.localAiInitEpoch += 1;
    this.state.isDestroyed = true;
    this.latestSearchAdsb = [];
    this.latestSearchMilitary = [];
    this.latestSearchAdsbUpdatedAt = 0;
    this.autoGeoRecenterApplied = false;
    this.resolveAppDestroyed();
    // Cancel in-flight App-owned waits before DOM teardown can mutate the
    // document and wake a waiter that still closes over this instance.
    this.lifecycleController.abort();
    // Unregister agent entry points before the rest of teardown. In particular,
    // init-failure cleanup may run on a partially initialised App; even if a
    // later module cleanup throws, no WebMCP tool may retain this dead instance.
    this.webMcpController?.abort();
    this.webMcpController = null;
    this.tierPreferenceHandoff.clear();
    this.pendingPreferenceHandoffGeneration = undefined;
    this.dismissCheckoutLoadRetryBanner();
    stopTabSync();
    this.viewportHydrationReady = false;
    this.viewportHydrationReadyAt = 0;
    this.viewportTriggersArmed = false;
    this.slowTierWaitTimedOut = false;
    cancelBootstrapSlowTier();
    cancelPrimedNewsDigest();
    window.removeEventListener('scroll', this.handleViewportPrime, { capture: true });
    window.removeEventListener('resize', this.handleViewportPrime);
    window.removeEventListener('online', this.handleConnectivityChange);
    window.removeEventListener('offline', this.handleConnectivityChange);
    window.removeEventListener(I18N_RESOURCES_LOADED_EVENT, this.handleI18nResourcesLoaded);
    window.removeEventListener(WM_FOLLOWED_COUNTRIES_CAP_DROP, this.handleFollowedCountriesCapDrop);
    window.removeEventListener(CLOUD_PREFS_APPLIED_EVENT, this.handleCloudPrefsApplied);
    window.removeEventListener('storage', this.handleSharedPreferenceStorage);
    window.removeEventListener(
      CLOUD_PREFS_SIGN_IN_TERMINAL_EVENT,
      this.handleCloudPrefsSignInTerminal,
    );
    if (this.visiblePanelPrimeRaf !== null) {
      window.cancelAnimationFrame(this.visiblePanelPrimeRaf);
      this.visiblePanelPrimeRaf = null;
    }
    this.cancelOrbitalShareLink?.();
    this.cancelOrbitalShareLink = null;
    if (this.chokepointDeepLinkTimer !== null) {
      window.clearTimeout(this.chokepointDeepLinkTimer);
      this.chokepointDeepLinkTimer = null;
    }
    if (this.stockDeepLinkTimer !== null) {
      window.clearTimeout(this.stockDeepLinkTimer);
      this.stockDeepLinkTimer = null;
    }

    try {
      // Destroy all modules in reverse order. A single destructor must not skip
      // remaining modules or the map/AIS tail cleanup.
      for (let i = this.modules.length - 1; i >= 0; i--) {
        try {
          this.modules[i]!.destroy();
        } catch {
          // Continue tearing down the rest of the dashboard.
        }
      }
    } finally {
      // Clean up subscriptions, map, AIS, and breaking news
      this.unsubAiFlow?.();
      this.unsubFreeTier?.();
      this.removeDashboardReloadGuard?.();
      this.removeDashboardReloadGuard = undefined;
      this.unsubAccountSettingsIntent?.();
      this.disposeReconnectNotice?.();
      this.unsubDigestTrialIntent?.();
      this.unsubDigestTrialIntent = null;
      this.digestTrialD0Reservation?.release();
      this.digestTrialD0Reservation = null;
      this.disposeDigestTrialOverlay?.();
      this.disposeDigestTrialOverlay = null;
      this.unsubEntitlementPremiumLoaders?.();
      this.unsubWidgetAccessPremiumLoaders?.();
      this.unsubDesktopCloudAccess?.();
      this.freeTierGate.cancelFallback();
      mlWorker.terminate();
      this.state.findingsBadge?.destroy();
      this.state.findingsBadge = null;
      this.detachEarlyBreakingAlertBuffer();
      this.state.breakingBanner?.destroy();
      this.state.breakingBanner = null;
      this.destroyBreakingAlerts?.();
      this.destroyBreakingAlerts = null;
      this.cachedModeBannerEl?.remove();
      this.cachedModeBannerEl = null;
      window.removeEventListener(WM_SESSION_DEGRADED_EVENT, this.handleWmSessionDegraded);
      if (this.followedCountriesCapDropToastTimer !== null) {
        window.clearTimeout(this.followedCountriesCapDropToastTimer);
        this.followedCountriesCapDropToastTimer = null;
      }
      this.state.map?.destroy();
      disconnectAisStream();
      stopLoadedFlightHistoryCleanup();
      stopLoadedVesselHistoryCleanup();
    }
  }

  private destroyBreakingAlerts: (() => void) | null = null;
  private earlyBreakingAlertBuffer: BreakingAlert[] = [];
  private earlyBreakingAlertListener: ((e: Event) => void) | null = null;

  private attachEarlyBreakingAlertBuffer(): void {
    if (this.earlyBreakingAlertListener || this.state.breakingBanner) return;
    this.earlyBreakingAlertListener = (e: Event) => {
      const detail = (e as CustomEvent<BreakingAlert>).detail;
      if (!detail) return;
      if (this.earlyBreakingAlertBuffer.length >= 10) {
        this.earlyBreakingAlertBuffer.shift();
      }
      this.earlyBreakingAlertBuffer.push(detail);
    };
    document.addEventListener('wm:breaking-news', this.earlyBreakingAlertListener);
  }

  private detachEarlyBreakingAlertBuffer(): void {
    if (this.earlyBreakingAlertListener) {
      document.removeEventListener('wm:breaking-news', this.earlyBreakingAlertListener);
      this.earlyBreakingAlertListener = null;
    }
    this.earlyBreakingAlertBuffer = [];
  }

  private async initBreakingAlerts(): Promise<void> {
    this.attachEarlyBreakingAlertBuffer();
    // Initialize the alerts module as soon as its chunk resolves (do not wait
    // for the larger BreakingNewsBanner chunk) so startup grace and dedupe
    // persistence are armed before early news batches arrive.
    const alertsPromise = import('@/services/breaking-news-alerts')
      .then(({ initBreakingNewsAlerts, destroyBreakingNewsAlerts }) => {
        if (this.state.isDestroyed) {
          destroyBreakingNewsAlerts();
          return;
        }
        initBreakingNewsAlerts();
        this.destroyBreakingAlerts = destroyBreakingNewsAlerts;
      });
    const bannerPromise = import('@/components/BreakingNewsBanner')
      .then(({ BreakingNewsBanner }) => {
        if (this.state.isDestroyed) {
          this.detachEarlyBreakingAlertBuffer();
          return;
        }
        const queuedAlerts = this.earlyBreakingAlertBuffer;
        this.detachEarlyBreakingAlertBuffer();
        this.state.breakingBanner = new BreakingNewsBanner();
        for (const alert of queuedAlerts) {
          this.state.breakingBanner.deliverAlert(alert);
        }
      });
    const results = await Promise.allSettled([alertsPromise, bannerPromise]);
    for (const result of results) {
      if (result.status === 'rejected') {
        this.detachEarlyBreakingAlertBuffer();
        console.warn('[BreakingNewsBanner] Failed to initialize:', result.reason);
      }
    }
  }

  private async initFindingsBadge(): Promise<void> {
    try {
      const { IntelligenceGapBadge } = await import('@/components/IntelligenceGapBadge');
      if (this.state.isDestroyed) return;
      this.state.findingsBadge = new IntelligenceGapBadge();
      this.state.findingsBadge.setOnSignalClick((signal) => {
        if (this.state.countryBriefPage?.isVisible()) return;
        if (safeStorageGet('wm-settings-open') === '1') return;
        void this.state.ensureSignalModal()
          .then((signalModal) => {
            if (!this.state.isDestroyed) signalModal.showSignal(signal);
          })
          .catch((err) => {
            console.warn('[SignalModal] Failed to show signal:', err);
          });
      });
      this.state.findingsBadge.setOnAlertClick((alert) => {
        if (this.state.countryBriefPage?.isVisible()) return;
        if (safeStorageGet('wm-settings-open') === '1') return;
        void this.state.ensureSignalModal()
          .then((signalModal) => {
            if (!this.state.isDestroyed) signalModal.showAlert(alert);
          })
          .catch((err) => {
            console.warn('[SignalModal] Failed to show alert:', err);
          });
      });
    } catch (error) {
      console.warn('[IntelligenceGapBadge] Lazy init failed:', error);
    }
  }

  private showFollowedCountriesCapDropToast(kept: number, dropped: number): void {
    if (this.followedCountriesCapDropToastTimer !== null) {
      window.clearTimeout(this.followedCountriesCapDropToastTimer);
      this.followedCountriesCapDropToastTimer = null;
    }
    document.querySelector('.wm-followed-cap-drop-toast')?.remove();

    const toast = document.createElement('div');
    toast.className = 'wm-followed-cap-drop-toast update-toast';
    toast.setAttribute('role', 'status');
    toast.setAttribute('aria-live', 'polite');

    const body = document.createElement('div');
    body.className = 'update-toast-body';

    const title = document.createElement('div');
    title.className = 'update-toast-title';
    title.textContent = 'Follow limit reached';

    const detail = document.createElement('div');
    detail.className = 'update-toast-detail';
    const countryWord = dropped === 1 ? 'country was' : 'countries were';
    detail.textContent = `${kept} kept. ${dropped} ${countryWord} not added because the free plan supports ${FREE_TIER_FOLLOW_LIMIT} followed countries.`;

    body.append(title, detail);

    const action = document.createElement('button');
    action.type = 'button';
    action.className = 'update-toast-action';
    action.dataset.action = 'upgrade';
    action.textContent = 'Upgrade';

    const dismiss = document.createElement('button');
    dismiss.type = 'button';
    dismiss.className = 'update-toast-dismiss';
    dismiss.dataset.action = 'dismiss';
    dismiss.setAttribute('aria-label', 'Dismiss');
    dismiss.textContent = '\u00d7';

    toast.append(body, action, dismiss);

    this.followedCountriesCapDropToastTimer = window.setTimeout(() => {
      toast.remove();
      this.followedCountriesCapDropToastTimer = null;
    }, 8000);
    toast.addEventListener('click', (e) => {
      const clickedAction = closestEventTarget<HTMLElement>(e.target, '[data-action]')
        ?.dataset.action;
      if (clickedAction === 'upgrade') {
        // Absolute + routed: the relative form resolved against
        // tauri://localhost in the desktop WebView (#5911).
        void openExternalUrl(`${WEB_APP_ORIGIN}/pro#pricing`);
        if (this.followedCountriesCapDropToastTimer !== null) {
          window.clearTimeout(this.followedCountriesCapDropToastTimer);
          this.followedCountriesCapDropToastTimer = null;
        }
        toast.remove();
      } else if (clickedAction === 'dismiss') {
        if (this.followedCountriesCapDropToastTimer !== null) {
          window.clearTimeout(this.followedCountriesCapDropToastTimer);
          this.followedCountriesCapDropToastTimer = null;
        }
        toast.remove();
      }
    });

    document.body.appendChild(toast);
    window.requestAnimationFrame(() => toast.classList.add('visible'));
  }

  // Waits for Phase-4 UI modules to finish initialising. WebMCP bindings call
  // this before touching nullable UI
  // state so a tool invoked during startup waits rather than throwing;
  // the timeout guards against a genuinely broken init path hanging the
  // agent forever.
  private async waitForUiReady(
    signal?: AbortSignal,
    timeoutMs = WEBMCP_UI_READY_TIMEOUT_MS,
  ): Promise<void> {
    await waitForWebMcpUiReady(this.uiReady, this.appDestroyed, timeoutMs, 'UI', signal);
  }

  private async waitForDashboardReady(
    requireMapRenderer = true,
    signal?: AbortSignal,
  ): Promise<void> {
    try {
      await this.waitForUiReady(signal);
      if (!requireMapRenderer) return;
      const map = this.state.map;
      if (map) {
        await waitForWebMcpUiReady(
          map.whenRendererReady(),
          this.appDestroyed,
          15_000,
          'Map renderer',
          signal,
        );
      }
    } catch (error) {
      throwIfWebMcpAborted(signal);
      // A dashboard binding that loses the readiness/destroy race must reach
      // the narrow context/applier seam so it can return its closed
      // app_destroyed reason. Genuine readiness timeouts still reject.
      if (!this.state.isDestroyed) throw error;
    }
  }

  private handleDeepLinks(): void {
    const url = new URL(window.location.href);
    const DEEP_LINK_INITIAL_DELAY_MS = 1500;

    // A satellite pass share link lives in the fragment and opens beside any other deep link.
    const orbitalShareLink = this.pendingOrbitalShareLink;
    this.pendingOrbitalShareLink = null;
    if (orbitalShareLink) {
      this.cancelOrbitalShareLink = scheduleOrbitalShareLink(orbitalShareLink, DEEP_LINK_INITIAL_DELAY_MS, () => this.state.isDestroyed, () => this.state.map);
    }

    // SearchAction lands on /dashboard?q=… after URL sync has already rewritten
    // the address bar. Consume the captured term through the same lazy path as
    // Cmd+K so the modal is created only when a query is actually present.
    const searchQuery = this.pendingDeepLinkSearchQuery;
    this.pendingDeepLinkSearchQuery = null;
    if (
      searchQuery
      && isDashboardPath(url.pathname)
    ) {
      void this.openSearch({ initialQuery: searchQuery });
      return;
    }

    // Check for country brief deep link: ?c=IR (captured early before URL sync)
    const storyCode = this.pendingDeepLinkStoryCode ?? url.searchParams.get('c');
    this.pendingDeepLinkStoryCode = null;
    if (isStockResearchPath(url.pathname)) {
      const stockSymbol = stockResearchSymbolFromPath(url.pathname);
      // Return only when the overlay actually takes the navigation. The path
      // regex accepts a leading digit that the symbol pattern rejects, so
      // /stocks/0700.HK parses to null — returning there would open nothing
      // AND cancel the ?c= / ?country= / ?chokepoint= deep links below.
      if (stockSymbol) {
        trackDeeplinkOpened('stock', stockSymbol);
        this.stockDeepLinkTimer = window.setTimeout(() => {
          this.stockDeepLinkTimer = null;
          if (this.state.isDestroyed) return;
          void openStockDeepLink(stockSymbol, () => this.state.isDestroyed, showToast);
        }, DEEP_LINK_INITIAL_DELAY_MS);
        return;
      }
    }

    if (url.pathname === '/story' || storyCode) {
      const countryCode = storyCode;
      if (countryCode) {
        trackDeeplinkOpened('country', countryCode);
        const countryName = getCountryNameByCode(countryCode.toUpperCase()) || countryCode;
        setTimeout(() => {
          void this.countryIntel.openCountryBriefByCode(countryCode.toUpperCase(), countryName, {
            maximize: true,
          }).catch((err) => {
            console.error('[CountryBrief] Failed to open country brief:', err);
            showToast('Country brief failed to open. Please try again.');
          });
          this.eventHandlers.syncUrlState();
        }, DEEP_LINK_INITIAL_DELAY_MS);
        return;
      }
    }

    // Check for country brief deep link: ?country=UA or ?country=UA&expanded=1
    const deepLinkCountry = this.pendingDeepLinkCountry;
    const deepLinkExpanded = this.pendingDeepLinkExpanded;
    this.pendingDeepLinkCountry = null;
    this.pendingDeepLinkExpanded = false;
    if (deepLinkCountry) {
      trackDeeplinkOpened('country', deepLinkCountry);
      const cName = resolveCountryName(deepLinkCountry);
      // Set in the same task as setupUrlStateSync(), before its first debounced
      // write, and only here: search and story links return above and open no
      // ?country brief.
      this.state.pendingCountryBrief = { code: deepLinkCountry, expanded: deepLinkExpanded };
      setTimeout(() => {
        void this.countryIntel.openCountryBriefByCode(deepLinkCountry, cName, {
          maximize: deepLinkExpanded,
        }).catch((err) => {
          console.error('[CountryBrief] Failed to open country brief:', err);
          showToast('Country brief failed to open. Please try again.');
        }).finally(() => {
          // The open also resolves without a brief (a failed chunk import is
          // handled inside it, a stale request returns). Once it settles the
          // panel itself decides the URL.
          this.state.pendingCountryBrief = null;
          this.eventHandlers.syncUrlState();
        });
        this.eventHandlers.syncUrlState();
      }, DEEP_LINK_INITIAL_DELAY_MS);
    }

    // Check for chokepoint deep link: ?chokepoint=bab_el_mandeb — pans the map to
    // the waterway and opens its popup (the chokepoint equivalent of the country
    // brief deep link). openChokepoint no-ops on an unknown id.
    const deepLinkChokepoint = this.pendingDeepLinkChokepoint;
    this.pendingDeepLinkChokepoint = null;
    if (deepLinkChokepoint) {
      trackDeeplinkOpened('chokepoint', deepLinkChokepoint);
      this.state.activeChokepoint = deepLinkChokepoint;
      this.chokepointDeepLinkTimer = window.setTimeout(() => {
        this.chokepointDeepLinkTimer = null;
        if (this.state.isDestroyed) return;
        this.state.mapLayers.waterways = true;
        this.state.map?.enableLayer('waterways');
        this.state.map?.openChokepoint(deepLinkChokepoint);
        this.eventHandlers.syncUrlState();
      }, DEEP_LINK_INITIAL_DELAY_MS);
    }
  }

  private setupRefreshIntervals(): void {
    // Always refresh news for all variants
    this.refreshScheduler.scheduleRefresh(NEWS_REFRESH_LANE, () => this.dataLoader.refreshNews(), REFRESH_INTERVALS.feeds);
    // Registration (and its immediate first hydration) is deferred to
    // post-paint idle: freshness badges are below-the-fold decoration, so the
    // fetch must not compete with the LCP-window requests (#4907, #4890).
    scheduleAfterFirstPaint(() => {
      this.refreshScheduler.scheduleRefresh(
        'health-freshness',
        async (signal) => { await refreshDataFreshnessFromHealth({ signal }); },
        REFRESH_INTERVALS.healthFreshness,
        undefined,
        { runImmediately: true },
      );
    });

    this.refreshScheduler.scheduleRefresh(
      'ukmtoIncidents',
      (signal) => this.dataLoader.loadUkmtoIncidents(signal),
      60_000,
      () => (SITE_VARIANT === 'full' && this.state.mapLayers.ais) || this.state.panelSettings['ukmto-incidents']?.enabled === true,
    );

    this.refreshScheduler.scheduleRefresh(
      'cyberIncidents',
      (signal) => this.dataLoader.loadCyberIncidents(signal),
      REFRESH_INTERVALS.cyberIncidents,
      () => this.state.mapLayers.cyberIncidents === true,
    );

    this.refreshScheduler.scheduleRefresh(
      'reservoirLevels',
      () => this.dataLoader.loadReservoirLevels(),
      REFRESH_INTERVALS.reservoirLevels,
      () => this.state.mapLayers.reservoirLevels === true || this.state.panelSettings['reservoir-levels']?.enabled === true,
    );

    // Other geopolitical, financial and military refreshes exclude Happy.
    if (SITE_VARIANT !== 'happy') {
      this.refreshScheduler.registerAll([
        {
          name: 'markets',
          fn: () => this.dataLoader.loadMarkets(),
          intervalMs: REFRESH_INTERVALS.markets,
          condition: () => this.isAnyPanelNearViewport(['markets', 'heatmap', 'commodities', 'crypto', 'crypto-heatmap', 'defi-tokens', 'ai-tokens', 'other-tokens', 'economic-correlation']),
        },
        {
          name: 'predictions',
          fn: () => this.dataLoader.loadPredictions(),
          intervalMs: REFRESH_INTERVALS.predictions,
          condition: () => this.isPanelNearViewport('polymarket'),
        },
        {
          name: 'forecasts',
          fn: () => this.dataLoader.loadForecasts(),
          intervalMs: REFRESH_INTERVALS.forecasts,
          condition: () => this.isPanelNearViewport('forecast'),
        },
        { name: 'pizzint', fn: () => this.dataLoader.loadPizzInt(), intervalMs: REFRESH_INTERVALS.pizzint, condition: () => SITE_VARIANT === 'full' },
        { name: 'natural', fn: () => this.dataLoader.loadNatural(), intervalMs: REFRESH_INTERVALS.natural, condition: () => this.state.mapLayers.natural },
        { name: 'weather', fn: () => this.dataLoader.loadWeatherAlerts(), intervalMs: REFRESH_INTERVALS.weather, condition: () => this.state.mapLayers.weather },
        { name: 'canadaRoads', fn: () => this.dataLoader.loadCanadaRoads(), intervalMs: REFRESH_INTERVALS.canadaRoads, condition: () => !!this.state.mapLayers.canadaRoads },
        { name: 'pipelineRegistries', fn: () => this.dataLoader.loadPipelineRegistries({ refresh: true }), intervalMs: REFRESH_INTERVALS.pipelineStatus, condition: () => !!this.state.mapLayers.pipelines },
        { name: 'storageFacilities', fn: () => this.dataLoader.loadStorageFacilities({ refresh: true }), intervalMs: REFRESH_INTERVALS.storageFacilityMap, condition: () => !!this.state.mapLayers.storageFacilities },
        { name: 'canadaAlerts', fn: () => this.dataLoader.loadCanadaAlerts(), intervalMs: REFRESH_INTERVALS.canadaAlerts, condition: () => !!this.state.mapLayers.canadaAlerts },
        { name: 'fred', fn: () => this.dataLoader.loadFredData(), intervalMs: REFRESH_INTERVALS.fred, condition: () => this.isPanelNearViewport('economic') },
        { name: 'spending', fn: () => this.dataLoader.loadGovernmentSpending(), intervalMs: REFRESH_INTERVALS.spending, condition: () => this.isPanelNearViewport('economic') },
        { name: 'global-tenders', fn: (signal) => this.dataLoader.loadGlobalTenders(undefined, false, signal), intervalMs: REFRESH_INTERVALS.spending, condition: () => hasPremiumAccess() && this.isPanelNearViewport('global-procurement') },
        { name: 'bis', fn: () => this.dataLoader.loadBisData(), intervalMs: REFRESH_INTERVALS.bis, condition: () => this.isPanelNearViewport('economic') },
        { name: 'oil', fn: () => this.dataLoader.loadOilAnalytics(), intervalMs: REFRESH_INTERVALS.oil, condition: () => this.isPanelNearViewport('energy-complex') },
        // inFlight key 'fires' matches the hydration loader and loadDataForLayer
        // (the map-layer key), like every other layer refresh here — so all three
        // firms call sites one-flight the guard-less loadFirmsData (#6770).
        { name: 'fires', fn: () => this.dataLoader.loadFirmsData(), intervalMs: REFRESH_INTERVALS.firms, condition: () => this.shouldRefreshFirms() },
        { name: 'ais', fn: () => this.dataLoader.loadAisSignals(), intervalMs: REFRESH_INTERVALS.ais, condition: () => this.state.mapLayers.ais },
        { name: 'cables', fn: () => this.dataLoader.loadCableActivity(), intervalMs: REFRESH_INTERVALS.cables, condition: () => this.state.mapLayers.cables },
        { name: 'cableHealth', fn: () => this.dataLoader.loadCableHealth(), intervalMs: REFRESH_INTERVALS.cableHealth, condition: () => this.state.mapLayers.cables },
        { name: 'flights', fn: () => this.dataLoader.loadFlightDelays(), intervalMs: REFRESH_INTERVALS.flights, condition: () => this.state.mapLayers.flights },
        {
          name: 'cyberThreats', fn: () => {
            this.state.cyberThreatsCache = null;
            return this.dataLoader.loadCyberThreats();
          }, intervalMs: REFRESH_INTERVALS.cyberThreats, condition: () => CYBER_LAYER_ENABLED && this.state.mapLayers.cyberThreats
        },
      ]);
    }

    if (SITE_VARIANT === 'finance') {
      this.refreshScheduler.scheduleRefresh(
        // inFlight lock key matches the hydration loader's runGuarded key so
        // boot and refresh one-flight each other (loadStockAnalysis has no
        // internal guard). The panel/viewport key stays kebab below (#6770).
        'stockAnalysis',
        () => this.dataLoader.loadStockAnalysis(),
        REFRESH_INTERVALS.stockAnalysis,
        () => hasPremiumAccess() && this.isPanelNearViewport('stock-analysis'),
      );
      this.refreshScheduler.scheduleRefresh(
        'daily-market-brief',
        () => this.dataLoader.loadDailyMarketBrief(),
        REFRESH_INTERVALS.dailyMarketBrief,
        () => hasPremiumAccess() && this.isPanelNearViewport('daily-market-brief'),
      );
      this.refreshScheduler.scheduleRefresh(
        // inFlight lock key matches the hydration loader's runGuarded key
        // (loadStockBacktest has no internal guard); panel key stays kebab (#6770).
        'stockBacktest',
        () => this.dataLoader.loadStockBacktest(),
        REFRESH_INTERVALS.stockBacktest,
        () => hasPremiumAccess() && this.isPanelNearViewport('stock-backtest'),
      );
      this.refreshScheduler.scheduleRefresh(
        'market-implications',
        () => this.dataLoader.loadMarketImplications(),
        REFRESH_INTERVALS.marketImplications,
        () => hasPremiumAccess() && this.isPanelNearViewport('market-implications'),
      );
    }

    // Panel-level refreshes (moved from panel constructors into scheduler for hidden-tab awareness + jitter)
    this.refreshScheduler.scheduleRefresh(
      'service-status',
      (signal) => (this.state.panels['service-status'] as ServiceStatusPanel).fetchStatus(signal),
      REFRESH_INTERVALS.serviceStatus,
      () => this.isPanelNearViewport('service-status')
    );
    this.refreshScheduler.scheduleRefresh(
      'stablecoins',
      () => (this.state.panels.stablecoins as StablecoinPanel).fetchData(),
      REFRESH_INTERVALS.stablecoins,
      () => this.isPanelNearViewport('stablecoins')
    );
    this.refreshScheduler.scheduleRefresh(
      'energy-crisis',
      () => (this.state.panels['energy-crisis'] as EnergyCrisisPanel).fetchData(),
      REFRESH_INTERVALS.energyCrisis,
      () => this.isPanelNearViewport('energy-crisis')
    );
    this.refreshScheduler.scheduleRefresh(
      'etf-flows',
      () => (this.state.panels['etf-flows'] as ETFFlowsPanel).fetchData(),
      REFRESH_INTERVALS.etfFlows,
      () => this.isPanelNearViewport('etf-flows')
    );
    this.refreshScheduler.scheduleRefresh(
      'macro-signals',
      () => (this.state.panels['macro-signals'] as MacroSignalsPanel).fetchData(),
      REFRESH_INTERVALS.macroSignals,
      () => this.isPanelNearViewport('macro-signals')
    );
    this.refreshScheduler.scheduleRefresh(
      'defense-patents',
      () => { (this.state.panels['defense-patents'] as DefensePatentsPanel).refresh(); return Promise.resolve(); },
      REFRESH_INTERVALS.defensePatents,
      () => this.isPanelNearViewport('defense-patents')
    );
    this.refreshScheduler.scheduleRefresh(
      'fear-greed',
      () => (this.state.panels['fear-greed'] as FearGreedPanel).fetchData(),
      REFRESH_INTERVALS.fearGreed,
      () => this.isPanelNearViewport('fear-greed')
    );
    this.refreshScheduler.scheduleRefresh(
      'hormuz-tracker',
      () => (this.state.panels['hormuz-tracker'] as HormuzPanel).fetchData(),
      REFRESH_INTERVALS.hormuzTracker,
      () => this.isPanelNearViewport('hormuz-tracker')
    );
    this.refreshScheduler.scheduleRefresh(
      'positioning-247',
      () => (this.state.panels['positioning-247'] as PositioningPanel).fetchData(),
      REFRESH_INTERVALS.hyperliquidFlow,
      () => this.isPanelNearViewport('positioning-247')
    );
    this.refreshScheduler.scheduleRefresh(
      'strategic-posture',
      () => (this.state.panels['strategic-posture'] as StrategicPosturePanel).refresh(),
      REFRESH_INTERVALS.strategicPosture,
      () => this.isPanelNearViewport('strategic-posture')
    );
    this.refreshScheduler.scheduleRefresh(
      'strategic-risk',
      () => (this.state.panels['strategic-risk'] as StrategicRiskPanel).refresh(),
      REFRESH_INTERVALS.strategicRisk,
      () => this.isPanelNearViewport('strategic-risk')
    );

    this.refreshScheduler.scheduleRefresh(
      'wsb-tickers',
      () => this.dataLoader.loadWsbTickers(),
      REFRESH_INTERVALS.wsbTickers,
      () => hasPremiumAccess() && this.isPanelNearViewport('wsb-ticker-scanner'),
    );

    // Server-side temporal anomalies (news + satellite_fires)
    if (SITE_VARIANT !== 'happy') {
      this.refreshScheduler.scheduleRefresh('temporalBaseline', () => this.dataLoader.refreshTemporalBaseline(), REFRESH_INTERVALS.temporalBaseline, () => this.shouldRefreshIntelligence());
    }

    // WTO trade policy data — annual data, poll every 10 min to avoid hammering upstream.
    // PRO-gated: the isNearViewport check is a visibility gate, not an entitlement gate,
    // so without hasPremiumAccess() here we'd still hit the 6 WTO RPCs every poll for
    // free users once the panel scrolled into view.
    // Not variant-gated: a user can add these panels to any variant, and each
    // condition already requires the panel on screen (#9396).
    this.refreshScheduler.scheduleRefresh('tradePolicy', () => this.dataLoader.loadTradePolicy(), REFRESH_INTERVALS.tradePolicy, () => hasPremiumAccess() && this.isPanelNearViewport('trade-policy'));
    this.refreshScheduler.scheduleRefresh('supplyChain', () => this.dataLoader.loadSupplyChain(), REFRESH_INTERVALS.supplyChain, () => this.isPanelNearViewport('supply-chain'));
    this.refreshScheduler.scheduleRefresh('chinaCorridors', () => this.dataLoader.loadChinaCorridors(), REFRESH_INTERVALS.chinaCorridors, () => this.isPanelNearViewport('china-corridors'));
    this.refreshScheduler.scheduleRefresh('chinaActivityNowcast', () => this.dataLoader.loadChinaActivityNowcast(), REFRESH_INTERVALS.chinaActivityNowcast, () => this.isPanelNearViewport('china-activity-nowcast'));

    this.refreshScheduler.scheduleRefresh(
      'cross-source-signals',
      () => this.dataLoader.loadCrossSourceSignals(),
      REFRESH_INTERVALS.crossSourceSignals,
      () => this.isPanelNearViewport('cross-source-signals'),
    );

    // Telegram Intel (near real-time, 60s refresh)
    this.refreshScheduler.scheduleRefresh(
      'telegram-intel',
      (signal) => this.dataLoader.loadTelegramIntel(signal),
      REFRESH_INTERVALS.telegramIntel,
      () => this.isPanelNearViewport('telegram-intel')
    );

    this.refreshScheduler.scheduleRefresh(
      'x-intel',
      () => this.dataLoader.loadXIntel(),
      REFRESH_INTERVALS.xIntel,
      () => this.isPanelNearViewport('x-intel')
    );

    this.refreshScheduler.scheduleRefresh(
      'gulf-economies',
      () => (this.state.panels['gulf-economies'] as GulfEconomiesPanel).fetchData(),
      REFRESH_INTERVALS.gulfEconomies,
      () => this.isPanelNearViewport('gulf-economies')
    );

    this.refreshScheduler.scheduleRefresh(
      'grocery-basket',
      () => (this.state.panels['grocery-basket'] as GroceryBasketPanel).fetchData(),
      REFRESH_INTERVALS.groceryBasket,
      () => this.isPanelNearViewport('grocery-basket')
    );

    this.refreshScheduler.scheduleRefresh(
      'bigmac',
      () => (this.state.panels['bigmac'] as BigMacPanel).fetchData(),
      REFRESH_INTERVALS.groceryBasket,
      () => this.isPanelNearViewport('bigmac')
    );

    this.refreshScheduler.scheduleRefresh(
      'fuel-prices',
      () => (this.state.panels['fuel-prices'] as FuelPricesPanel).fetchData(),
      REFRESH_INTERVALS.fuelPrices,
      () => this.isPanelNearViewport('fuel-prices')
    );

    this.refreshScheduler.scheduleRefresh(
      'fx',
      () => (this.state.panels['fx'] as FxPanel).fetchData(),
      REFRESH_INTERVALS.fx,
      () => this.isPanelNearViewport('fx')
    );

    this.refreshScheduler.scheduleRefresh(
      'fao-food-price-index',
      () => (this.state.panels['fao-food-price-index'] as FaoFoodPriceIndexPanel).fetchData(),
      REFRESH_INTERVALS.faoFoodPriceIndex,
      () => this.isPanelNearViewport('fao-food-price-index')
    );

    this.refreshScheduler.scheduleRefresh(
      'oil-inventories',
      () => (this.state.panels['oil-inventories'] as OilInventoriesPanel).fetchData(),
      REFRESH_INTERVALS.oilInventories,
      () => this.isPanelNearViewport('oil-inventories')
    );

    this.refreshScheduler.scheduleRefresh(
      'pipeline-status',
      () => (this.state.panels['pipeline-status'] as PipelineStatusPanel).fetchData(),
      REFRESH_INTERVALS.pipelineStatus,
      () => this.isPanelNearViewport('pipeline-status')
    );

    this.refreshScheduler.scheduleRefresh(
      'investigation-war-room',
      () => (this.state.panels['investigation-war-room'] as InvestigationWarRoomPanel).fetchData(),
      5 * 60 * 1000,
      () => this.isPanelNearViewport('investigation-war-room')
    );

    this.refreshScheduler.scheduleRefresh(
      'storage-facility-map',
      () => (this.state.panels['storage-facility-map'] as StorageFacilityMapPanel).fetchData(),
      REFRESH_INTERVALS.storageFacilityMap,
      () => this.isPanelNearViewport('storage-facility-map')
    );

    this.refreshScheduler.scheduleRefresh(
      'fuel-shortages',
      () => (this.state.panels['fuel-shortages'] as FuelShortagePanel).fetchData(),
      REFRESH_INTERVALS.fuelShortages,
      () => this.isPanelNearViewport('fuel-shortages')
    );

    this.refreshScheduler.scheduleRefresh(
      'energy-disruptions',
      () => (this.state.panels['energy-disruptions'] as EnergyDisruptionsPanel).fetchData(),
      REFRESH_INTERVALS.energyDisruptions,
      () => this.isPanelNearViewport('energy-disruptions')
    );

    this.refreshScheduler.scheduleRefresh(
      'energy-risk-overview',
      () => (this.state.panels['energy-risk-overview'] as EnergyRiskOverviewPanel).fetchData(),
      REFRESH_INTERVALS.energyRiskOverview,
      () => this.isPanelNearViewport('energy-risk-overview')
    );

    this.refreshScheduler.scheduleRefresh(
      'grid-disruption-clock',
      () => (this.state.panels['grid-disruption-clock'] as GridDisruptionClockPanel).fetchData(),
      REFRESH_INTERVALS.gridDisruptionClock,
      () => this.isPanelNearViewport('grid-disruption-clock'),
    );

    this.refreshScheduler.scheduleRefresh(
      'chokepoint-strip',
      () => (this.state.panels['chokepoint-strip'] as ChokepointStripPanel).fetchData(),
      REFRESH_INTERVALS.chokepointStrip,
      () => this.isPanelNearViewport('chokepoint-strip')
    );

    this.refreshScheduler.scheduleRefresh(
      'climate-news',
      () => (this.state.panels['climate-news'] as ClimateNewsPanel).fetchData(),
      REFRESH_INTERVALS.climateNews,
      () => this.isPanelNearViewport('climate-news')
    );

    this.refreshScheduler.scheduleRefresh(
      'macro-tiles',
      () => (this.state.panels['macro-tiles'] as MacroTilesPanel).fetchData(),
      REFRESH_INTERVALS.macroTiles,
      () => this.isPanelNearViewport('macro-tiles')
    );
    this.refreshScheduler.scheduleRefresh(
      'fsi',
      () => (this.state.panels['fsi'] as FSIPanel).fetchData(),
      REFRESH_INTERVALS.fsi,
      () => this.isPanelNearViewport('fsi')
    );
    this.refreshScheduler.scheduleRefresh(
      'nq-pulse',
      () => (this.state.panels['nq-pulse'] as NqPulsePanel).fetchData(),
      REFRESH_INTERVALS.nqPulse,
      () => this.isPanelNearViewport('nq-pulse')
    );
    this.refreshScheduler.scheduleRefresh(
      'nq-catalysts',
      () => (this.state.panels['nq-catalysts'] as NqCatalystsPanel).fetchData(),
      REFRESH_INTERVALS.nqCatalysts,
      () => this.isPanelNearViewport('nq-catalysts')
    );
    this.refreshScheduler.scheduleRefresh(
      'yield-curve',
      () => (this.state.panels['yield-curve'] as YieldCurvePanel).fetchData(),
      REFRESH_INTERVALS.yieldCurve,
      () => this.isPanelNearViewport('yield-curve')
    );
    this.refreshScheduler.scheduleRefresh(
      'earnings-calendar',
      () => (this.state.panels['earnings-calendar'] as EarningsCalendarPanel).fetchData(),
      REFRESH_INTERVALS.earningsCalendar,
      () => this.isPanelNearViewport('earnings-calendar')
    );
    this.refreshScheduler.scheduleRefresh(
      'material-events',
      () => (this.state.panels['material-events'] as MaterialEventsPanel).fetchData(),
      REFRESH_INTERVALS.materialEvents,
      () => this.isPanelNearViewport('material-events')
    );
    this.refreshScheduler.scheduleRefresh(
      'economic-calendar',
      () => (this.state.panels['economic-calendar'] as EconomicCalendarPanel).fetchData(),
      REFRESH_INTERVALS.economicCalendar,
      () => this.isPanelNearViewport('economic-calendar')
    );
    this.refreshScheduler.scheduleRefresh(
      'cot-positioning',
      () => (this.state.panels['cot-positioning'] as CotPositioningPanel).fetchData(),
      REFRESH_INTERVALS.cotPositioning,
      () => this.isPanelNearViewport('cot-positioning')
    );
    this.refreshScheduler.scheduleRefresh(
      'gold-intelligence',
      () => (this.state.panels['gold-intelligence'] as GoldIntelligencePanel).fetchData(),
      REFRESH_INTERVALS.goldIntelligence,
      () => this.isPanelNearViewport('gold-intelligence')
    );
    this.refreshScheduler.scheduleRefresh(
      'aaii-sentiment',
      () => this.dataLoader.loadAaiiSentiment(),
      REFRESH_INTERVALS.aaiiSentiment,
      () => this.isPanelNearViewport('aaii-sentiment')
    );
    this.refreshScheduler.scheduleRefresh(
      'market-breadth',
      () => this.dataLoader.loadMarketBreadth(),
      REFRESH_INTERVALS.marketBreadth,
      () => this.isPanelNearViewport('market-breadth')
    );
    this.refreshScheduler.scheduleRefresh(
      'news-market-correlation',
      () => (this.state.panels['news-market-correlation'] as NewsMarketCorrelationPanel).fetchData(),
      REFRESH_INTERVALS.newsMarketCorrelation,
      () => this.isPanelNearViewport('news-market-correlation')
    );

    // Refresh intelligence signals for CII (geopolitical variant only)
    if (SITE_VARIANT === 'full') {
      this.refreshScheduler.scheduleRefresh('intelligence', () => {
        const { military, iranEvents } = this.state.intelligenceCache;
        this.state.intelligenceCache = {};
        if (military) this.state.intelligenceCache.military = military;
        if (iranEvents) this.state.intelligenceCache.iranEvents = iranEvents;
        return this.dataLoader.loadIntelligenceSignals();
      }, REFRESH_INTERVALS.intelligence, () => this.shouldRefreshIntelligence());
    } else {
      // Other variants have no intelligence refresh, so Internet Disruptions
      // gets its own. Drop the cached outages so loadOutages refetches.
      this.refreshScheduler.scheduleRefresh('internet-disruptions', () => {
        delete this.state.intelligenceCache.outages;
        return this.dataLoader.loadOutages();
      }, REFRESH_INTERVALS.intelligence, () => this.isPanelNearViewport('internet-disruptions'));
    }

    // Correlation engine refresh
    this.refreshScheduler.scheduleRefresh(
      'correlation-engine',
      async () => {
        await this.runCorrelationEngine();
      },
      REFRESH_INTERVALS.correlationEngine,
      () => this.shouldRefreshCorrelation(),
    );
  }
}

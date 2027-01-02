import { observeDashboardFirstInteraction } from '@/components/dashboard-interaction-analytics';
import { enqueueSentryCall } from '@/bootstrap/sentry-defer';
import type {
  AppContext,
  AppModule,
  UnifiedSettingsController,
} from '@/app/app-context';
import type { SettingsSectionId } from '@/config/settings-sections';
import { saveLiveLayout, saveLivePanels } from '@/app/live-layout';
import { applyVisibleMapDimension } from '@/app/map-dimension-control';
import type { UnifiedSettingsConfig } from '@/components/UnifiedSettings';
import type { AirlineIntelPanel } from '@/components/AirlineIntelPanel';
import type { CustomWidgetPanel } from '@/components/CustomWidgetPanel';
import { reportOpenFailure, showOpenFailure } from '@/services/open-failure';
import { deleteWidget, getWidget, saveWidget, isProUser, isProTierResolved } from '@/services/widget-store';
import { hasPremiumAccess } from '@/services/panel-gating';
import { isOrbitalLookupOpen } from '@/services/orbital/lookup-host';
import {
  sanitizeLockedLayers,
  shouldSanitizeLockedLayers,
} from '@/config/map-layer-definitions';
import {
  ALL_PANELS,
  FREE_MAX_PANELS,
  FREE_MAX_SOURCES,
  countFreePanelCapUsage,
  enforceFreePanelLimit,
  getEffectivePanelConfig,
  getInitialPanelSettingsForVariant,
  isFreePanelCapCounted,
  isPanelEntitled,
  isPanelInVariantDefaults,
  userSetPanelEnabled,
} from '@/config/panels';
import { applySetPanelEnabled } from '@/app/panel-enablement';
import type { SetPanelEnabledResult } from '@/config/panel-enablement';
import type { McpDataPanel } from '@/components/McpDataPanel';
import { deleteMcpPanel, getMcpPanel, saveMcpPanel } from '@/services/mcp-store';
import type { PanelConfig, MapLayers, MilitaryFlight } from '@/types';
import type { MapView } from '@/components/MapContainer';
import type { PositionSample } from '@/services/aviation';
import type { ClusteredEvent } from '@/types';
import type { DashboardSnapshot } from '@/services/storage';
import { PlaybackControl } from '@/components/PlaybackControl';
import type { PredictionPanel } from '@/components/PredictionPanel';
import {
  buildMapUrl,
  withMapCentreOf,
  withUrlFragment,
  withoutVariantScopedUrlState,
  debounce,
  loadFromStorage,
  saveToStorage,
  getCurrentTheme,
  showToast,
  urlHasAsyncFlyTo,
} from '@/utils';
import { clearPanelColSpans, clearPanelSpans } from '@/utils/panel-storage';
import {
  IDLE_PAUSE_MS,
  DEFAULT_MAP_LAYERS,
  MOBILE_DEFAULT_MAP_LAYERS,
  STORAGE_KEYS,
  SITE_VARIANT,
  LAYER_TO_SOURCE,
} from '@/config';
import {
  FEEDS_META as FEEDS,
  CANONICAL_FEEDS_META as CANONICAL_FEEDS,
  INTEL_SOURCES_META as INTEL_SOURCES,
} from '@/config/feeds-meta';
import { resolveNewsCategories, enabledNewsCategoryKeys } from '@/config/feed-resolution';
import { VARIANT_META } from '@/config/variant-meta';
import { isDesktopRuntime } from '@/services/runtime';
import {
  getMissionPreset,
  applyMissionPresetToState,
  clearMissionPreset,
  dismissMissionPresetPrompt,
  filterMissionLayersForRenderer,
  isMissionPresetPromptDismissed,
  isMissionPromptUrlEligible,
  loadStoredMissionPreset,
  resetMissionPresetState,
  saveMissionPreset,
  type MissionPreset,
  type MissionPresetId,
} from '@/services/mission-presets';
import { saveSnapshot } from '@/services/storage';
import {
  initAisStream,
  disconnectAisStream,
  isAisConfigured,
} from '@/services/maritime';
import {
  track,
  trackMissionPickerDismissed,
  trackMissionPickerShown,
  type MissionPickerDismissReason,
  type MissionPickerTrigger,
  trackMissionSelected,
  trackPanelView,
  trackVariantSwitch,
  replayPendingDashboardFirstInteraction,
  trackMapViewChange,
  trackMapLayerToggle,
  trackPanelToggled,
  trackDownloadClicked,
  trackGateHit,
  trackLayoutCustomized,
} from '@/services/analytics';
import { canShowD0ProOffer } from '@/services/d0-pro-offer';
import { scheduleD0ModalCloseRetry } from '@/services/signup-lifecycle';
import {
  getLastViewedBeat,
  getLastViewedCountry,
  peekPendingBeatFollow,
  peekPendingCountryFollow,
} from '@/services/soft-wall';
import { FOLLOW_CONFIRM_TOAST_CLASS } from '@/components/FollowConfirmToast';
import { followCountryWithRetry, SoftWallController } from './soft-wall-controller';
import type { BeatId } from '../../shared/beats';
import {
  bindPromptToAccount,
  decideAboutYouPrompt,
  getD0PromptDecision,
  isAboutYouCardPresent,
  isPasskeyOfferPresent,
  isSignupLifecycleOverlayPresent,
  reportD0PromptDecision,
  reserveD0Prompt,
  waitForActivationPromptDecision,
  waitForD0PromptDecision,
} from '@/services/onboarding-prompt';
import { detectPlatform, allButtons, buttonsForPlatform } from '@/components/DownloadBanner';
import type { Platform } from '@/components/DownloadBanner';
import { isOpenableExternalUrl, openExternalUrl } from '@/services/external-navigation';
import { getCachedGpsInterference } from '@/services/gps-interference';
import { dataFreshness } from '@/services/data-freshness';
import { mlWorker } from '@/services/ml-worker';
import { WM_OPEN_NOTIFICATIONS_FOR_COUNTRY } from '@/utils/notify-country-link';
import { AuthLauncher } from '@/components/AuthLauncher';
import { AuthHeaderWidget } from '@/components/AuthHeaderWidget';
import { getCurrentLanguage, getLocale, t } from '@/services/i18n';
import { headerClockFormatter } from '@/utils/header-clock';
import { getPanelDisplayName } from '@/services/panel-display-name';
import { TvModeController } from '@/services/tv-mode';
import { getAuthState, subscribeAuthState } from '@/services/auth-state';
import { hasEmbedAccessForAccount, isEntitled, onEntitlementChange } from '@/services/entitlements';
import { evaluateAvailableExportFormats, evaluateExportGate, exportLockToGateReason } from '@/services/gates/export';
import { primeExportGateActivation } from '@/services/gates/export-resolver';
import type { DataExportFormat } from '@/services/gates/export-resolver';
import { evaluatePlaybackGate } from '@/services/gates/playback';
import { launchWidgetBuilder } from '@/app/widget-builder-launch';
import { resolveGateAction, type PanelGateReason } from '@/services/panel-gating';
import { ExportGateControl } from '@/components/ExportGateControl';
import { h, setTrustedHtml, trustedHtml } from '@/utils/dom-utils';
import { renderCollapseIconSvg, renderExpandIconSvg } from '@/utils/ui-icons';
import { copyText } from '@/utils/copy-text';
import { scheduleAfterFirstPaint } from '@/utils/after-paint';
import { declareOverlay, isModalOpen } from '@/utils/open-modal';
import {
  isAgentAnalyticsSuppressed,
  isAgentPanelViewSuppressed,
  suppressNextAgentPanelView,
} from '@/services/agent-analytics-privacy';
import { escapeHtml } from '@/utils/sanitize';
import {
  buildEmbedIframeSnippet,
  buildEmbedLoaderSnippet,
  buildEmbedMapUrl,
  embedLayerIdsFromMapLayers,
  EMBED_KEY_PLACEHOLDER,
  type EmbedVariant,
} from '@/embed/embed-url';
import { createSettingsButton } from '@/components/settings-button';
import { prefetchOnIntent } from '@/bootstrap/prefetch-on-intent';
import { overlayHistory, type OverlayId } from '@/utils/overlay-history';
import type { SearchScope } from '@/components/search-scope';
import { MobilePrimaryNav } from '@/app/mobile-primary-nav';
import {
  SPLIT_LAYOUT_MIN_WIDTH,
  LEGACY_WEB_SPLIT_LAYOUT_MIN_WIDTH,
  isSplitLayoutViewport,
  MAP_COL_DEFAULT_PERCENT,
  clampMapColWidthPercent,
  getVisualMapSide,
  getMapColWidthBounds,
  mapRightClassForVisualSide,
  type MapVisualSide,
} from '@/app/split-layout';
import {
  addResponsiveZoneListener,
  removeResponsiveZoneListener,
  type ResponsiveZoneListener,
} from '@/app/responsive-zone-listener';
import { stageVariantSelection } from '@/services/variant-panel-ownership';
import { isMapUrlCentreClaimed, publishedMapCentre } from '@/app/orbital-map-focus';
import type { TabScope } from '@/services/tab-focus';
import { transferSourceGateOwnershipToUser as releaseSourceGateOwnership, stringSetsEqual } from '@/services/source-cap';

/** Bound on each wait before the About-you card abstains for this load. */
const ABOUT_YOU_WAIT_MS = 8_000;
// How long Day-0 keeps listening for a Pro activation decision that missed
// ABOUT_YOU_WAIT_MS. Matches the modal-close retry's deadline.
const D0_LATE_ACTIVATION_WAIT_MS = 60_000;

// The longest Day-0 holds for a soft-wall follow that has not landed yet. Day-0
// first sees the intent once the first entitlement snapshot is in; the follow
// lands within seconds of it, retrying for at most 6 s. An intent left behind
// by a stuck follow lives 15 minutes, so the hold must end on its own.
const D0_PENDING_FOLLOW_HOLD_MS = 30_000;

/** The signed-in user id once auth settles, or null (signed out or timeout). */
function waitForSettledUserId(timeoutMs: number): Promise<string | null> {
  return new Promise((resolve) => {
    let done = false;
    let unsubscribe: (() => void) | null = null;
    const finish = (userId: string | null): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      queueMicrotask(() => unsubscribe?.());
      resolve(userId);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    unsubscribe = subscribeAuthState((state) => {
      if (!state.isPending) finish(state.user?.id ?? null);
    });
    if (done) unsubscribe();
  });
}

function readStorageValue(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStorageValue(key: string, value: string): boolean {
  try {
    localStorage.setItem(key, value);
    return true;
  } catch {
    // UI preferences remain in memory for the current page.
    return false;
  }
}

function removeStorageValue(key: string): void {
  try {
    localStorage.removeItem(key);
  } catch {
    // Storage is optional for UI preferences.
  }
}

type RealUnifiedSettings = import('@/components/UnifiedSettings').UnifiedSettings;

class LazyUnifiedSettings implements UnifiedSettingsController {
  private readonly button: HTMLButtonElement;
  private instance: RealUnifiedSettings | null = null;
  private loadPromise: Promise<RealUnifiedSettings> | null = null;
  private destroyed = false;
  private openEpoch = 0;

  constructor(private readonly config: UnifiedSettingsConfig) {
    this.button = createSettingsButton(() => this.open());
    prefetchOnIntent(this.button, () => import('@/components/UnifiedSettings'));
  }

  getButton(): HTMLButtonElement {
    return this.button;
  }

  open(
    section?: SettingsSectionId,
    replaceOverlayId?: OverlayId,
    historyPending = false,
  ): Promise<boolean> {
    const epoch = ++this.openEpoch;
    const pendingId: OverlayId = 'settings-pending';
    const pendingGate = historyPending
      ? overlayHistory.beginPending(pendingId, replaceOverlayId, () => { this.openEpoch += 1; })
      : null;
    return this.load().then((settings) => {
      if (this.destroyed || this.openEpoch !== epoch) return false;
      if (pendingGate && !pendingGate.isCurrent()) return false;
      settings.open(section, pendingGate ? pendingId : replaceOverlayId);
      return true;
    }).catch((error) => {
      // A rejection because the controller was torn down mid-load is a
      // deliberate unmount, not a failure the user should be toasted about.
      // Back can cancel the pending history transition before the lazy chunk
      // rejects; that cancellation is also an expected teardown path.
      const actionWasCancelled = pendingGate !== null && !pendingGate.isCurrent();
      if (this.destroyed || actionWasCancelled) return false;
      pendingGate?.cancel();
      reportOpenFailure('settings')(error);
      return false;
    });
  }

  refreshPanelToggles(): void {
    this.instance?.refreshPanelToggles();
  }

  refreshSourceToggles(): void {
    this.instance?.refreshSourceToggles();
  }

  close(): void {
    this.instance?.close();
  }

  hasPendingChanges(): boolean {
    return this.instance?.hasPendingChanges() ?? false;
  }

  destroy(): void {
    this.destroyed = true;
    this.instance?.destroy();
    this.instance = null;
  }

  private load(): Promise<RealUnifiedSettings> {
    if (this.destroyed) {
      return Promise.reject(new Error('Settings controller destroyed'));
    }
    if (this.instance) return Promise.resolve(this.instance);
    if (this.loadPromise) return this.loadPromise;

    this.loadPromise = import('@/components/UnifiedSettings')
      .then(({ UnifiedSettings }) => {
        const settings = new UnifiedSettings(this.config);
        if (this.destroyed) {
          settings.destroy();
          throw new Error('Settings controller destroyed during load');
        }
        this.instance = settings;
        return settings;
      })
      .finally(() => {
        this.loadPromise = null;
      });

    return this.loadPromise;
  }
}


export interface EventHandlerCallbacks {
  openSearch: (options?: { toggle?: boolean; replaceOverlayId?: OverlayId; historyPending?: boolean; scope?: SearchScope }) => void;
  updateSearchIndex: () => void;
  updateFlightSource?: (adsb: PositionSample[], military: MilitaryFlight[]) => void;
  loadAllData: () => Promise<void>;
  /**
   * Tell the data loader that the rendered news no longer reflects the last
   * load, so the next loadAllData() refetches it even though the category set
   * is unchanged. See DataLoader.invalidateNewsHydration.
   */
  invalidateNewsHydration: () => void;
  flushStaleRefreshes: () => void;
  setHiddenSince: (ts: number) => void;
  loadDataForLayer: (layer: string) => void;
  waitForAisData: () => void;
  syncDataFreshnessWithLayers: () => void;
  /**
   * Push `ctx.panelSettings` onto the live dashboard. Must route to
   * PanelLayoutManager.applyPanelSettings — it owns the deferred-mount
   * bookkeeping a panel needs to appear without a reload, and the map-zone
   * reconciliation the `map` key needs.
   */
  applyPanelSettings: () => void;
  applySavedPanelOrder?: (panelOrder?: string[], bottomSet?: readonly string[]) => void;
  stopLayerActivity?: (layer: keyof MapLayers) => void;
  mountLiveNewsIfReady?: () => void;
  isFreeTierFallbackActive?: () => boolean;
  focusStorageFacility?: (facilityId: string) => void;
  focusSupplyChainChokepoint?: (chokepointId: string) => void;
  openInvestigation?: (investigationId: string, options?: { transient?: boolean }) => void;
  exitInvestigationOverlay?: () => void;
  promoteInvestigationOverlayToPinned?: (pinnedInvestigationId?: string) => void;
  getActiveTabId?: () => string | null;
  pinInvestigation?: (investigationId: string) => Promise<{ pinned: boolean; pinnedInvestigationIds: string[] }>;
  /**
   * Dashboard focus (#10453). `canUseFocus`: this account may set a focus.
   * `promptForFocus`: open the focus editor on the active tab (the presets
   * that ask for countries), invoking `onComplete` after it closes or bails.
   * `showFocusGate`: say a focus needs a plan this account does not have.
   * All three route to PanelLayoutManager, which owns the tabs.
   */
  canUseFocus?: () => boolean;
  promptForFocus?: (onComplete?: () => void) => void;
  getActiveTabFocus?: () => TabScope | null;
  restoreActiveTabFocus?: (scope: TabScope | null) => void;
  showFocusGate?: () => void;
  openCountryBrief?: (code: string, name?: string) => void;
  openDigestTrialConfirm?: (
    userId: string,
    countryCode?: string,
    source?: 's0' | 's1' | 'soft_wall',
    beatId?: BeatId,
  ) => void;
}

interface MissionDashboardSnapshot {
  panelSettings: Record<string, PanelConfig>;
  mapLayers: MapLayers;
  panelOrder: string[];
  bottomPanelIds: string[];
  presetId: string | null;
  mapView: MapView;
  mapZoom: number;
  mapCenter: { lat: number; lon: number } | null;
  timeRange: string;
  hasTabFocus: boolean;
  tabFocus: TabScope | null;
}

export class EventHandlerManager implements AppModule {
  private stopInteractionAnalytics: (() => void) | null = null;
  private ctx: AppContext;
  private callbacks: EventHandlerCallbacks;

  private boundFullscreenHandler: (() => void) | null = null;
  private boundResizeHandler: (() => void) | null = null;
  private boundVisibilityHandler: (() => void) | null = null;
  private boundDesktopExternalLinkHandler: ((e: MouseEvent) => void) | null = null;
  private boundIdleResetHandler: (() => void) | null = null;
  private boundStorageHandler: ((e: StorageEvent) => void) | null = null;
  private boundOpenStorageAtlas: ((ev: Event) => void) | null = null;
  private boundOpenSupplyChainChokepoint: ((ev: Event) => void) | null = null;
  /** Leaves map fullscreen when it is active; set by setupMapFullscreen. */
  private exitMapFullscreen: (() => void) | null = null;
  private boundTvKeydownHandler: ((e: KeyboardEvent) => void) | null = null;
  private boundThemeChangedHandler: (() => void) | null = null;
  private boundDropdownClickHandler: ((e: MouseEvent) => void) | null = null;
  private boundDropdownKeydownHandler: ((e: KeyboardEvent) => void) | null = null;
  private boundMapResizeMoveHandler: ((e: MouseEvent) => void) | null = null;
  private boundMapEndResizeHandler: (() => void) | null = null;
  private boundMapResizeVisChangeHandler: (() => void) | null = null;
  private boundMapWidthResizeMoveHandler: ((e: MouseEvent) => void) | null = null;
  private boundMapWidthTouchMoveHandler: ((e: TouchEvent) => void) | null = null;
  private boundMapWidthTouchEndHandler: ((e: TouchEvent) => void) | null = null;
  private boundMapWidthMouseUpHandler: (() => void) | null = null;
  private boundMapWidthVisChangeHandler: (() => void) | null = null;
  private boundMapWidthWindowResizeHandler: (() => void) & { cancel(): void } | null = null;
  private boundMapWidthEndResizeHandler: (() => void) | null = null;
  private mapSplitZoneListener: ResponsiveZoneListener | null = null;
  private boundMapFullscreenEscHandler: ((e: KeyboardEvent) => void) | null = null;
  private readonly registeredSearchButtons = new Set<string>();
  private boundSearchKeyHandler: ((e: KeyboardEvent) => void) | null = null;
  private pendingKeyboardSearchOpen = false;
  private readonly mobilePrimaryNav: MobilePrimaryNav;
  private boundPanelCloseHandler: ((e: Event) => void) | null = null;
  private boundOpenInvestigationHandler: ((e: Event) => void) | null = null;
  private boundExitInvestigationHandler: (() => void) | null = null;
  private boundInvestigationPinnedHandler: ((e: Event) => void) | null = null;
  private boundPinInvestigationRequestHandler: EventListener | null = null;
  private boundInvestigationAuthPromptHandler: (() => void) | null = null;
  private boundWidgetModifyHandler: ((e: Event) => void) | null = null;
  private boundUndoHandler: ((e: KeyboardEvent) => void) | null = null;
  private boundNotifyForCountryHandler: ((e: Event) => void) | null = null;
  private boundMissionOutsideHandler: ((e: MouseEvent) => void) | null = null;
  private boundEmbedModalKeydownHandler: ((e: KeyboardEvent) => void) | null = null;
  private missionPresetPopover: HTMLElement | null = null;
  private destroyMissionPresetPopover: (() => void) | null = null;
  private missionPopoverOpenToken = 0;
  private missionPopoverOpening = false;
  private missionPresetShownThisLoad = false;
  private missionPresetReturnFocus: HTMLElement | null = null;
  private missionDataRefreshTimer: number | null = null;
  private authStateUnsubscribers: Array<() => void> = [];
  private d0EvaluatedUserIds = new Set<string>();
  private readonly softWallController: SoftWallController;
  private d0InFlightUserIds = new Set<string>();
  private cancelD0ModalDeferRetry: (() => void) | null = null;
  private d0LateActivationUserId: string | null = null;
  private d0PendingFollowHold: { key: string; startedAt: number } | null = null;
  private authSessionGen = 0;
  private lastAuthUserId: string | null = null;
  private proGateUnsubscribers: Array<() => void> = [];
  private exportPanelLoad: Promise<NonNullable<AppContext['exportPanel']>> | null = null;
  private closedPanelStack: string[] = []; // max-items: 20
  private idleTimeoutId: ReturnType<typeof setTimeout> | null = null;
  private snapshotIntervalId: ReturnType<typeof setInterval> | null = null;
  private clockIntervalId: ReturnType<typeof setInterval> | null = null;
  private panelViewObserver: IntersectionObserver | null = null;
  private panelViewMutationObserver: MutationObserver | null = null;

  private readonly idlePauseMs = IDLE_PAUSE_MS;
  private readonly writeUrlState = (): void => {
    const shareUrl = this.getShareUrl();
    if (!shareUrl) return;
    // Preserve the shared mobile-overlay marker while syncing map URL state;
    // replacing it with null makes Android Back skip the open sheet.
    // A satellite lookup centres the map on a picked point that must not reach the URL analytics read.
    const url = isMapUrlCentreClaimed() ? withMapCentreOf(shareUrl, window.location.href) : shareUrl;
    try { history.replaceState(history.state, '', withUrlFragment(url, window.location.hash)); } catch { }
  };
  private readonly debouncedUrlSync = debounce(this.writeUrlState, 250);
  private urlStateSyncReady = false;

  private readonly debouncedWebcamReload = debounce(() => {
    if (this.ctx.mapLayers?.webcams) {
      this.callbacks.loadDataForLayer('webcams');
    }
  }, 350);

  constructor(ctx: AppContext, callbacks: EventHandlerCallbacks) {
    this.ctx = ctx;
    this.callbacks = callbacks;
    this.softWallController = new SoftWallController({
      isDestroyed: () => this.ctx.isDestroyed,
      isDesktopApp: this.ctx.isDesktopApp,
      openDigestTrialConfirm: (userId, countryCode, source, beatId) => {
        this.callbacks.openDigestTrialConfirm?.(userId, countryCode, source, beatId);
      },
    });
    this.mobilePrimaryNav = new MobilePrimaryNav(ctx, {
      openSearch: (options) => this.callbacks.openSearch(options),
      navigateToVariant: async (variant, options) => {
        await this.navigateToVariant(variant, options);
      },
      openMission: (anchor) => this.openMissionPresetPopover(anchor, true),
    });
  }

  init(): void {
    replayPendingDashboardFirstInteraction();
    this.stopInteractionAnalytics?.();
    this.stopInteractionAnalytics = observeDashboardFirstInteraction(this.ctx.container);
    this.setupSearchControls();
    this.setupEventListeners();
    this.mobilePrimaryNav.init();
    this.setupIdleDetection();
    this.setupTvMode();
  }

  private performUndo(): void {
    const panelId = this.closedPanelStack.pop();
    if (!panelId) return;
    this.enablePanelById(panelId);
  }

  /**
   * Enables a registered panel (undo-restore, CMD+K "Add", etc.). Returns
   * false when the panel is unknown or the free-tier cap blocks it. Already
   * enabled → true (no-op). Search-add and undo-restore stay in lockstep
   * here so closing an unentitled or cross-monitor panel can still restore it.
   * WebMCP catalog toggles use `applySetPanelEnabled`, which also enforces
   * monitor compatibility and entitlements on enable.
   */
  enablePanelById(panelId: string, options?: { trackAnalytics?: boolean }): boolean {
    const config = this.ctx.panelSettings[panelId];
    if (!config) return false;
    if (config.enabled) return true;
    if (!hasPremiumAccess(getAuthState()) && isFreePanelCapCounted(panelId, config)) {
      const enabledCount = countFreePanelCapUsage(this.ctx.panelSettings);
      if (enabledCount >= FREE_MAX_PANELS) {
        // Tell the user why nothing happened instead of failing silently.
        // (Undo-restore can't reach this branch — closing a panel frees a
        // slot first — so only the CMD+K "Add" path surfaces the toast.)
        showToast(t('modals.settingsWindow.freePanelLimit', { max: String(FREE_MAX_PANELS) }));
        return false;
      }
    }
    userSetPanelEnabled(config, true);
    if (options?.trackAnalytics !== false) {
      trackPanelToggled(panelId, true);
      this.maybeShowWorkspaceSavePill('toggle');
    }
    this.savePanelsForUser();
    this.applyPanelSettings();
    this.ctx.unifiedSettings?.refreshPanelToggles();

    // Ensure restored panel fetches fresh data (otherwise it may show no content)
    const panel = this.ctx.panels[panelId];
    if (panel && 'fetchData' in panel && typeof (panel as { fetchData: unknown }).fetchData === 'function') {
      (panel as { fetchData: () => void }).fetchData();
    }
    return true;
  }

  /** Saves the panels after a visitor's change, and says so when the browser refuses. */
  private savePanelsForUser(relatedSaved = true): void {
    const saved = saveLivePanels(this.ctx, this.ctx.panelSettings);
    if (!saved || !relatedSaved) this.reportPanelsNotSaved();
  }

  /** Leaves an Undo that is already on screen in place. */
  private reportPanelsNotSaved(): void {
    showToast(t('dashboardTabs.newTabPanelsNotSaved'), undefined, undefined, true);
  }

  /**
   * Enable or disable a catalog panel through the same persist/apply path as
   * settings and search-add. Runtime widgets (`cw-*` / `mcp-*`) are refused;
   * closing those panels still uses the dedicated confirm-and-delete handlers.
   */
  setPanelEnabledById(panelId: unknown, enabled: unknown): SetPanelEnabledResult {
    const isPro = hasPremiumAccess(getAuthState());
    return applySetPanelEnabled(
      {
        panelSettings: this.ctx.panelSettings,
        panels: this.ctx.panels,
        unifiedSettings: this.ctx.unifiedSettings,
      },
      panelId,
      enabled,
      {
        variant: SITE_VARIANT,
        isPro,
        persist: (settings) => saveLivePanels(this.ctx, settings),
        applyPanelSettings: () => this.applyPanelSettings(),
        trackToggle: trackPanelToggled,
        beforeApply: (committedPanelId, committedEnabled) => {
          if (committedEnabled) suppressNextAgentPanelView(committedPanelId);
        },
        showCapToast: () => showToast(
          t('modals.settingsWindow.freePanelLimit', { max: String(FREE_MAX_PANELS) }),
        ),
        isPanelAllowed: (id, config) => isPanelEntitled(id, config, hasPremiumAccess(getAuthState())),
      },
    );
  }

  private setupTvMode(): void {
    if (SITE_VARIANT !== 'happy') return;

    const tvBtn = document.getElementById('tvModeBtn');
    const tvExitBtn = document.getElementById('tvExitBtn');
    if (tvBtn) {
      tvBtn.addEventListener('click', () => this.toggleTvMode());
    }
    if (tvExitBtn) {
      tvExitBtn.addEventListener('click', () => this.toggleTvMode());
    }
    // Keyboard shortcut: Shift+T
    this.boundTvKeydownHandler = (e: KeyboardEvent) => {
      if (e.shiftKey && e.key === 'T' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        const active = document.activeElement;
        if (active?.tagName !== 'INPUT' && active?.tagName !== 'TEXTAREA') {
          e.preventDefault();
          this.toggleTvMode();
        }
      }
    };
    document.addEventListener('keydown', this.boundTvKeydownHandler);
  }

  private toggleTvMode(): void {
    const panelKeys = Object.keys(this.ctx.panelSettings).filter(
      key => this.ctx.panelSettings[key]?.enabled !== false
    );
    if (!this.ctx.tvMode) {
      this.ctx.tvMode = new TvModeController({
        panelKeys,
        onPanelChange: () => {
          document.getElementById('tvModeBtn')?.classList.toggle('active', this.ctx.tvMode?.active ?? false);
        }
      });
    } else {
      this.ctx.tvMode.updatePanelKeys(panelKeys);
    }
    this.ctx.tvMode.toggle();
    document.getElementById('tvModeBtn')?.classList.toggle('active', this.ctx.tvMode.active);
  }

  destroy(): void {
    this.closeEmbedDialog();
    this.stopInteractionAnalytics?.();
    this.stopInteractionAnalytics = null;
    this.debouncedUrlSync.cancel();
    this.debouncedWebcamReload.cancel();
    if (this.boundFullscreenHandler) {
      document.removeEventListener('fullscreenchange', this.boundFullscreenHandler);
      document.removeEventListener('webkitfullscreenchange', this.boundFullscreenHandler);
      this.boundFullscreenHandler = null;
    }
    if (this.boundResizeHandler) {
      window.removeEventListener('resize', this.boundResizeHandler);
      this.boundResizeHandler = null;
    }
    if (this.boundVisibilityHandler) {
      document.removeEventListener('visibilitychange', this.boundVisibilityHandler);
      this.boundVisibilityHandler = null;
    }
    if (this.boundDesktopExternalLinkHandler) {
      document.removeEventListener('click', this.boundDesktopExternalLinkHandler, true);
      this.boundDesktopExternalLinkHandler = null;
    }
    if (this.idleTimeoutId) {
      clearTimeout(this.idleTimeoutId);
      this.idleTimeoutId = null;
    }
    if (this.boundIdleResetHandler) {
      ['mousedown', 'keydown', 'scroll', 'touchstart', 'mousemove'].forEach(event => {
        document.removeEventListener(event, this.boundIdleResetHandler!);
      });
      this.boundIdleResetHandler = null;
    }
    if (this.snapshotIntervalId) {
      clearInterval(this.snapshotIntervalId);
      this.snapshotIntervalId = null;
    }
    if (this.clockIntervalId) {
      clearInterval(this.clockIntervalId);
      this.clockIntervalId = null;
    }
    if (this.panelViewObserver) {
      this.panelViewObserver.disconnect();
      this.panelViewObserver = null;
    }
    if (this.panelViewMutationObserver) {
      this.panelViewMutationObserver.disconnect();
      this.panelViewMutationObserver = null;
    }
    if (this.boundStorageHandler) {
      window.removeEventListener('storage', this.boundStorageHandler);
      this.boundStorageHandler = null;
    }
    if (this.boundOpenStorageAtlas) {
      window.removeEventListener('wm:open-storage-atlas', this.boundOpenStorageAtlas);
      this.boundOpenStorageAtlas = null;
    }
    if (this.boundOpenSupplyChainChokepoint) {
      window.removeEventListener('wm:open-supply-chain-chokepoint', this.boundOpenSupplyChainChokepoint);
      this.boundOpenSupplyChainChokepoint = null;
    }
    if (this.boundOpenInvestigationHandler) {
      window.removeEventListener('wm:open-investigation', this.boundOpenInvestigationHandler);
      this.boundOpenInvestigationHandler = null;
    }
    if (this.boundExitInvestigationHandler) {
      window.removeEventListener('wm:exit-investigation-war-room', this.boundExitInvestigationHandler);
      this.boundExitInvestigationHandler = null;
    }
    if (this.boundInvestigationPinnedHandler) {
      window.removeEventListener('wm:investigation-pinned', this.boundInvestigationPinnedHandler);
      this.boundInvestigationPinnedHandler = null;
    }
    if (this.boundPinInvestigationRequestHandler) {
      window.removeEventListener('wm:pin-investigation-request', this.boundPinInvestigationRequestHandler);
      this.boundPinInvestigationRequestHandler = null;
    }
    if (this.boundInvestigationAuthPromptHandler) {
      window.removeEventListener('wm:investigation-auth-prompt', this.boundInvestigationAuthPromptHandler);
      this.boundInvestigationAuthPromptHandler = null;
    }
    this.exitMapFullscreen = null;
    if (this.boundTvKeydownHandler) {
      document.removeEventListener('keydown', this.boundTvKeydownHandler);
      this.boundTvKeydownHandler = null;
    }
    if (this.boundThemeChangedHandler) {
      window.removeEventListener('theme-changed', this.boundThemeChangedHandler);
      this.boundThemeChangedHandler = null;
    }
    if (this.boundDropdownClickHandler) {
      document.removeEventListener('click', this.boundDropdownClickHandler);
      this.boundDropdownClickHandler = null;
    }
    if (this.boundDropdownKeydownHandler) {
      document.removeEventListener('keydown', this.boundDropdownKeydownHandler);
      this.boundDropdownKeydownHandler = null;
    }
    if (this.boundMapResizeMoveHandler) {
      document.removeEventListener('mousemove', this.boundMapResizeMoveHandler);
      this.boundMapResizeMoveHandler = null;
    }
    if (this.boundMapEndResizeHandler) {
      document.removeEventListener('mouseup', this.boundMapEndResizeHandler);
      window.removeEventListener('blur', this.boundMapEndResizeHandler);
      this.boundMapEndResizeHandler = null;
    }
    if (this.boundMapWidthResizeMoveHandler) {
      document.removeEventListener('mousemove', this.boundMapWidthResizeMoveHandler);
      this.boundMapWidthResizeMoveHandler = null;
    }
    if (this.boundMapWidthTouchMoveHandler) {
      document.removeEventListener('touchmove', this.boundMapWidthTouchMoveHandler);
      this.boundMapWidthTouchMoveHandler = null;
    }
    if (this.boundMapWidthTouchEndHandler) {
      document.removeEventListener('touchend', this.boundMapWidthTouchEndHandler);
      document.removeEventListener('touchcancel', this.boundMapWidthTouchEndHandler);
      this.boundMapWidthTouchEndHandler = null;
    }
    if (this.boundMapWidthMouseUpHandler) {
      document.removeEventListener('mouseup', this.boundMapWidthMouseUpHandler);
      this.boundMapWidthMouseUpHandler = null;
    }
    if (this.boundMapWidthVisChangeHandler) {
      document.removeEventListener('visibilitychange', this.boundMapWidthVisChangeHandler);
      this.boundMapWidthVisChangeHandler = null;
    }
    if (this.boundMapWidthWindowResizeHandler) {
      this.boundMapWidthWindowResizeHandler.cancel();
      window.removeEventListener('resize', this.boundMapWidthWindowResizeHandler);
      this.boundMapWidthWindowResizeHandler = null;
    }
    if (this.boundMapWidthEndResizeHandler) {
      window.removeEventListener('blur', this.boundMapWidthEndResizeHandler);
      this.boundMapWidthEndResizeHandler = null;
    }
    removeResponsiveZoneListener(this.mapSplitZoneListener);
    this.mapSplitZoneListener = null;
    if (this.boundMapResizeVisChangeHandler) {
      document.removeEventListener('visibilitychange', this.boundMapResizeVisChangeHandler);
      this.boundMapResizeVisChangeHandler = null;
    }
    if (this.boundMapFullscreenEscHandler) {
      document.removeEventListener('keydown', this.boundMapFullscreenEscHandler);
      this.boundMapFullscreenEscHandler = null;
    }
    if (this.boundSearchKeyHandler) {
      document.removeEventListener('keydown', this.boundSearchKeyHandler);
      this.boundSearchKeyHandler = null;
    }
    this.mobilePrimaryNav.destroy();
    if (this.boundPanelCloseHandler) {
      this.ctx.container.removeEventListener('wm:panel-close', this.boundPanelCloseHandler);
      this.boundPanelCloseHandler = null;
    }
    if (this.boundWidgetModifyHandler) {
      this.ctx.container.removeEventListener('wm:widget-modify', this.boundWidgetModifyHandler);
      this.boundWidgetModifyHandler = null;
    }
    if (this.boundUndoHandler) {
      document.removeEventListener('keydown', this.boundUndoHandler);
      this.boundUndoHandler = null;
    }
    if (this.boundNotifyForCountryHandler) {
      window.removeEventListener(
        WM_OPEN_NOTIFICATIONS_FOR_COUNTRY,
        this.boundNotifyForCountryHandler,
      );
      this.boundNotifyForCountryHandler = null;
    }
    this.closeMissionPresetPopover();
    if (this.missionDataRefreshTimer) {
      window.clearTimeout(this.missionDataRefreshTimer);
      this.missionDataRefreshTimer = null;
    }
    for (const unsub of this.authStateUnsubscribers) unsub();
    this.authStateUnsubscribers = [];
    this.clearD0ModalDeferTimer();
    this.d0EvaluatedUserIds.clear();
    this.softWallController.destroy();
    this.d0InFlightUserIds.clear();
    for (const unsub of this.proGateUnsubscribers) unsub();
    this.proGateUnsubscribers = [];
    this.ctx.tvMode?.destroy();
    this.ctx.tvMode = null;
    this.ctx.unifiedSettings?.destroy();
    this.ctx.unifiedSettings = null;
    this.ctx.authHeaderWidget?.destroy();
    this.ctx.authHeaderWidget = null;
    this.ctx.authModal?.destroy();
    this.ctx.authModal = null;
    overlayHistory.reset();
  }

  setupSearchControls(): void {
    // Wire each button independently and idempotently. setupSearchControls() is
    // called across several init phases (buttons are injected at different
    // times); tracking registered IDs in a Set means a button absent at an
    // early call still gets wired when it appears, instead of being permanently
    // skipped by a single latched boolean. (#4403 review)
    const wireSearchButton = (id: string, source: string) => {
      if (this.registeredSearchButtons.has(id)) return;
      const el = document.getElementById(id);
      if (!el) return;
      el.addEventListener('click', () => {
        track('search-open', { source });
        this.callbacks.openSearch();
      });
      prefetchOnIntent(el, () => import('@/app/search-manager'));
      this.registeredSearchButtons.add(id);
    };
    wireSearchButton('searchBtn', 'desktop');
    wireSearchButton('mobileSearchBtn', 'mobile');
    if (!this.boundSearchKeyHandler) {
      this.boundSearchKeyHandler = (e: KeyboardEvent) => {
        // !e.shiftKey so Cmd/Ctrl+Shift+K (e.g. Firefox web console) doesn't
        // also toggle search; .toLowerCase() still tolerates CapsLock. (#4403)
        if ((e.metaKey || e.ctrlKey) && !e.shiftKey && e.key.toLowerCase() === 'k') {
          e.preventDefault();
          if (this.ctx.searchModal) {
            this.pendingKeyboardSearchOpen = false;
            if (!this.ctx.searchModal.isOpen()) {
              track('search-open', { source: 'keyboard' });
            }
          } else {
            this.pendingKeyboardSearchOpen = !this.pendingKeyboardSearchOpen;
            if (this.pendingKeyboardSearchOpen) {
              track('search-open', { source: 'keyboard' });
            }
          }
          // A keyboard toggle can arrive while the mobile tab is still
          // loading Search. Reuse that pending marker so the eventual modal
          // replaces it instead of pushing a second history entry.
          this.callbacks.openSearch({
            toggle: true,
            historyPending: overlayHistory.top() === 'search-pending',
          });
          return;
        }
        // Cmd/Ctrl+J: search, on the Flights tab. Like Cmd+K it is a modifier
        // chord, so it works with focus in a text field.
        if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'j') {
          e.preventDefault();
          const modal = this.ctx.searchModal;
          if (modal?.isOpen()) {
            if (modal.getScope() === 'flights') modal.close();
            else modal.setScope('flights');
            return;
          }
          track('search-open', { source: 'keyboard-flights' });
          this.callbacks.openSearch({
            scope: 'flights',
            historyPending: overlayHistory.top() === 'search-pending',
          });
        }
      };
      document.addEventListener('keydown', this.boundSearchKeyHandler);
    }
  }

  private setupEventListeners(): void {
    document.getElementById('copyLinkBtn')?.addEventListener('click', async () => {
      const shareUrl = this.getShareUrl();
      if (!shareUrl) return;
      const button = document.getElementById('copyLinkBtn');
      try {
        await this.copyToClipboard(shareUrl);
        this.setCopyLinkFeedback(button, 'Copied!');
      } catch (error) {
        console.warn('Failed to copy share link:', error);
        this.setCopyLinkFeedback(button, 'Copy failed');
      }
    });

    document.getElementById('embedLinkBtn')?.addEventListener('click', () => {
      this.openEmbedDialog();
    });

    this.initDownloadDropdown();
    this.initFooterDownload();

    this.boundStorageHandler = (e: StorageEvent) => {
      if (e.key === STORAGE_KEYS.liveChannels && e.newValue) {
        const panel = this.ctx.panels['live-news'];
        if (panel) {
          if (typeof (panel as unknown as { refreshChannelsFromStorage?: () => void }).refreshChannelsFromStorage === 'function') {
            (panel as unknown as { refreshChannelsFromStorage: () => void }).refreshChannelsFromStorage();
          }
        } else {
          this.callbacks.mountLiveNewsIfReady?.();
        }
      }
    };
    window.addEventListener('storage', this.boundStorageHandler);

    this.boundOpenStorageAtlas = (ev: Event) => {
      const facilityId = (ev as CustomEvent<{ facilityId?: string }>).detail?.facilityId;
      if (!facilityId) return;
      if (!this.enablePanelById('storage-facility-map')) return;
      // The fullscreen map covers the panel grid; leave it so the atlas can show.
      this.exitMapFullscreen?.();
      this.callbacks.focusStorageFacility?.(facilityId);
    };
    window.addEventListener('wm:open-storage-atlas', this.boundOpenStorageAtlas);

    this.boundOpenSupplyChainChokepoint = (ev: Event) => {
      const chokepointId = (ev as CustomEvent<{ chokepointId?: string }>).detail?.chokepointId;
      if (!chokepointId) return;
      if (!this.enablePanelById('supply-chain')) return;
      this.exitMapFullscreen?.();
      this.callbacks.focusSupplyChainChokepoint?.(chokepointId);
    };
    window.addEventListener('wm:open-supply-chain-chokepoint', this.boundOpenSupplyChainChokepoint);

    this.boundOpenInvestigationHandler = ((e: CustomEvent<{ investigationId?: string; transient?: boolean }>) => {
      const investigationId = e.detail?.investigationId?.trim();
      if (!investigationId) return;
      this.exitMapFullscreen?.();
      this.callbacks.openInvestigation?.(investigationId, { transient: e.detail?.transient !== false });
    }) as EventListener;
    window.addEventListener('wm:open-investigation', this.boundOpenInvestigationHandler);

    this.boundExitInvestigationHandler = () => {
      this.callbacks.exitInvestigationOverlay?.();
    };
    window.addEventListener('wm:exit-investigation-war-room', this.boundExitInvestigationHandler);

    this.boundInvestigationPinnedHandler = ((e: CustomEvent<{
      investigationId?: string;
      pinned?: boolean;
      workspaceTabId?: string | null;
    }>) => {
      if (e.detail?.pinned !== true) return;
      const currentTabId = this.callbacks.getActiveTabId?.() ?? null;
      if (
        e.detail?.workspaceTabId !== undefined
        && e.detail.workspaceTabId !== null
        && currentTabId !== null
        && e.detail.workspaceTabId !== currentTabId
      ) {
        return;
      }
      const pinnedId = e.detail?.investigationId?.trim() || undefined;
      const config = this.ctx.panelSettings['investigation-war-room'];
      if (config && !config.enabled) {
        userSetPanelEnabled(config, true);
        this.savePanelsForUser();
      }
      const matchesActiveOverlay = Boolean(this.ctx.activeInvestigationOverlayId)
        && Boolean(pinnedId)
        && this.ctx.activeInvestigationOverlayId === pinnedId;
      if (matchesActiveOverlay) {
        if (this.callbacks.promoteInvestigationOverlayToPinned) {
          this.callbacks.promoteInvestigationOverlayToPinned(pinnedId);
        } else {
          this.ctx.activeInvestigationOverlayId = null;
          this.applyPanelSettings();
          this.syncUrlStateIfStarted();
        }
      } else {
        this.applyPanelSettings();
      }
      this.ctx.unifiedSettings?.refreshPanelToggles();
    }) as EventListener;
    window.addEventListener('wm:investigation-pinned', this.boundInvestigationPinnedHandler);

    this.lastAuthUserId = getAuthState().user?.id ?? null;
    this.authStateUnsubscribers.push(subscribeAuthState((state) => {
      const nextUserId = state.user?.id ?? null;
      if (nextUserId !== this.lastAuthUserId) {
        this.lastAuthUserId = nextUserId;
        this.authSessionGen += 1;
      }
      if (!state.isPending && state.user?.id) {
        void import('@/services/followed-beats')
          .then((m) => m.mergeAnonymousBeatsOnSignIn(state.user!.id))
          .catch(() => {});
      }
      this.softWallController.handleAuthState(state);
    }));

    this.boundPinInvestigationRequestHandler = ((e: CustomEvent<{
      investigationId?: string;
      onSuccess?: () => void;
      onError?: () => void;
      onCancel?: () => void;
    }>) => {
      const investigationId = e.detail?.investigationId?.trim();
      if (!investigationId || !this.callbacks.pinInvestigation) return;
      const workspaceTabId = this.callbacks.getActiveTabId?.() ?? null;
      const requestUserId = getAuthState().user?.id ?? null;
      if (requestUserId !== this.lastAuthUserId) {
        this.lastAuthUserId = requestUserId;
        this.authSessionGen += 1;
      }
      const requestAuthGen = this.authSessionGen;
      void this.callbacks.pinInvestigation(investigationId)
        .then((res) => {
          if (this.ctx.isDestroyed) return;
          if (this.authSessionGen === requestAuthGen && (getAuthState().user?.id ?? null) === requestUserId) {
            window.dispatchEvent(new CustomEvent('wm:investigation-pinned', {
              detail: {
                investigationId,
                pinned: res.pinned,
                pinnedInvestigationIds: res.pinnedInvestigationIds,
                workspaceTabId,
              },
            }));
          }
          e.detail?.onSuccess?.();
        })
        .catch(() => {
          if (this.ctx.isDestroyed) return;
          if (this.authSessionGen !== requestAuthGen || (getAuthState().user?.id ?? null) !== requestUserId) {
            e.detail?.onCancel?.();
            return;
          }
          e.detail?.onError?.();
        });
    }) as EventListener;
    window.addEventListener('wm:pin-investigation-request', this.boundPinInvestigationRequestHandler);

    this.boundInvestigationAuthPromptHandler = () => {
      this.ctx.authModal?.open();
    };
    window.addEventListener('wm:investigation-auth-prompt', this.boundInvestigationAuthPromptHandler);

    // Handle panel close (X) button clicks
    this.boundPanelCloseHandler = ((e: CustomEvent<{ panelId: string }>) => {
      const { panelId } = e.detail;

      if (panelId === 'investigation-war-room' && this.ctx.activeInvestigationOverlayId) {
        this.callbacks.exitInvestigationOverlay?.();
        return;
      }

      if (panelId.startsWith('cw-')) {
        if (!window.confirm(t('widgets.confirmDelete'))) return;
        const deleted = deleteWidget(panelId);
        const panel = this.ctx.panels[panelId];
        panel?.destroy();
        delete this.ctx.panels[panelId];
        delete this.ctx.panelSettings[panelId];
        this.savePanelsForUser(deleted);
        panel?.getElement()?.remove();
        return;
      }

      if (panelId.startsWith('mcp-')) {
        if (!window.confirm(t('mcp.confirmDelete'))) return;
        const deleted = deleteMcpPanel(panelId);
        const panel = this.ctx.panels[panelId];
        panel?.destroy();
        delete this.ctx.panels[panelId];
        delete this.ctx.panelSettings[panelId];
        this.savePanelsForUser(deleted);
        panel?.getElement()?.remove();
        return;
      }

      const config = this.ctx.panelSettings[panelId];
      if (!config) return;
      userSetPanelEnabled(config, false);
      // Live-media teardown is handled centrally by applyPanelSettings() below, which
      // calls stopLiveMediaForClose() on every now-disabled panel. Calling it here too
      // double-fired the lifecycle hook for live-news / live-webcams.
      trackPanelToggled(panelId, false);
      this.maybeShowWorkspaceSavePill('toggle');
      this.savePanelsForUser();
      this.applyPanelSettings();
      this.ctx.unifiedSettings?.refreshPanelToggles();
      // push to undo stack (cap size for memory safety)
      this.closedPanelStack.push(panelId);
      if (this.closedPanelStack.length > 20) this.closedPanelStack.shift();
    }) as EventListener;
    this.ctx.container.addEventListener('wm:panel-close', this.boundPanelCloseHandler);

    this.boundWidgetModifyHandler = ((e: CustomEvent<{ widgetId: string }>) => {
      const spec = getWidget(e.detail.widgetId);
      if (!spec) return;
      void launchWidgetBuilder({
        mode: 'modify',
        existingSpec: spec,
        onComplete: (updated) => {
          void saveWidget(updated).then(() => {
            (this.ctx.panels[updated.id] as CustomWidgetPanel | undefined)?.updateSpec(updated);
          }).catch((error) => {
            console.error('[widget-chat] failed to save widget', error);
            showToast(t('widgets.saveFailed'));
          });
        },
      }, () => this.ctx.authModal?.open());
    }) as EventListener;
    this.ctx.container.addEventListener('wm:widget-modify', this.boundWidgetModifyHandler);

    this.ctx.container.addEventListener('wm:mcp-configure', ((e: CustomEvent<{ panelId: string }>) => {
      const spec = getMcpPanel(e.detail.panelId);
      if (!spec) return;
      void import('@/components/McpConnectModal').then((m) => m.openMcpConnectModal({
        existingSpec: spec,
        onComplete: (updated) => {
          if (!saveMcpPanel(updated)) showToast(t('dashboardTabs.newTabPanelsNotSaved'));
          (this.ctx.panels[updated.id] as McpDataPanel | undefined)?.updateSpec(updated);
        },
      })).catch(reportOpenFailure('mcp-connect'));
    }) as EventListener);

    // undo via Ctrl/Cmd+Z
    this.boundUndoHandler = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
        const tag = (e.target as HTMLElement)?.tagName ?? '';
        if (tag === 'INPUT' || tag === 'TEXTAREA' || (e.target as HTMLElement)?.isContentEditable) return;
        e.preventDefault();
        this.performUndo();
      }
    };
    document.addEventListener('keydown', this.boundUndoHandler);

    const isLocalDev = location.hostname === 'localhost' || location.hostname === '127.0.0.1';
    this.ctx.container.querySelectorAll<HTMLAnchorElement>('.variant-option').forEach(link => {
      link.addEventListener('click', (e) => {
        const variant = link.dataset.variant;
        if (!variant || variant === SITE_VARIANT) return;
        e.preventDefault();
        void this.navigateToVariant(variant, {
          href: link.href,
          isLocalDev,
        });
      });
    });

    const fullscreenBtn = document.getElementById('fullscreenBtn');
    if (!this.ctx.isDesktopApp && fullscreenBtn) {
      fullscreenBtn.addEventListener('click', () => this.toggleFullscreen());
      this.boundFullscreenHandler = () => {
        const fullscreenDocument = this.getFullscreenDocument();
        const activeFullscreen = Boolean(fullscreenDocument.fullscreenElement ?? fullscreenDocument.webkitFullscreenElement);
        setTrustedHtml(
          fullscreenBtn,
          trustedHtml(
            activeFullscreen ? renderCollapseIconSvg(14) : renderExpandIconSvg(14),
            'header fullscreen toggle icon',
          ),
        );
        fullscreenBtn.classList.toggle('active', activeFullscreen);
        this.syncMapAfterLayoutChange();
      };
      document.addEventListener('fullscreenchange', this.boundFullscreenHandler);
      document.addEventListener('webkitfullscreenchange', this.boundFullscreenHandler);
    }

    const regionSelect = document.getElementById('regionSelect') as HTMLSelectElement;
    regionSelect?.addEventListener('change', () => {
      this.ctx.map?.setView(regionSelect.value as MapView);
      trackMapViewChange(regionSelect.value);
    });

    this.boundResizeHandler = debounce(() => {
      this.ctx.map?.setIsResizing(false);
      this.ctx.map?.render();
    }, 150);
    window.addEventListener('resize', this.boundResizeHandler);

    this.setupMapResize();
    this.setupMapWidthResize();
    this.setupMapSideToggle();
    this.setupMapPin();

    this.boundVisibilityHandler = () => {
      document.body?.classList.toggle('animations-paused', document.hidden);
      if (this.ctx.isDesktopApp) {
        this.ctx.map?.setRenderPaused(document.hidden);
      }
      if (document.hidden) {
        this.callbacks.setHiddenSince(Date.now());
        mlWorker.unloadOptionalModels();
      } else {
        this.resetIdleTimer();
        this.callbacks.flushStaleRefreshes();
      }
    };
    document.addEventListener('visibilitychange', this.boundVisibilityHandler);

    this.boundThemeChangedHandler = () => {
      this.ctx.map?.render();
      this.mobilePrimaryNav.updateThemeItem();
    };
    window.addEventListener('theme-changed', this.boundThemeChangedHandler);

    this.setupMissionPresets();

    if (this.ctx.isDesktopApp) {
      if (this.boundDesktopExternalLinkHandler) {
        document.removeEventListener('click', this.boundDesktopExternalLinkHandler, true);
      }
      this.boundDesktopExternalLinkHandler = (e: MouseEvent) => {
        if (!(e.target instanceof Element)) return;
        const anchor = e.target.closest('a[href]') as HTMLAnchorElement | null;
        if (!anchor) return;
        const href = anchor.href;
        if (!href || href.startsWith('javascript:') || href === '#' || href.startsWith('#')) return;
        // Only handle valid http(s) URLs
        let url: URL;
        try {
          url = new URL(href, window.location.href);
        } catch {
          // Malformed URL, let browser handle
          return;
        }
        if (url.origin === window.location.origin) return;
        // Gate on the SAME predicate the router uses, not a looser one. The
        // native opener takes https anywhere but http only for localhost, so
        // a plain-http link matched by `/^https?:$/` was cancelled here and
        // then refused there — a guaranteed dead click plus a misleading
        // `rejected-scheme` report. Anything the router will not take is left
        // to the WebView's own `target="_blank"` handling instead.
        if (!isOpenableExternalUrl(url.href)) return;
        e.preventDefault();
        e.stopPropagation();
        void openExternalUrl(url);
      };
      document.addEventListener('click', this.boundDesktopExternalLinkHandler, true);
    }
  }

  private hasStoredCustomLayout(): boolean {
    // PanelLayoutManager.initPanelTabs() seeds PANEL_ORDER_KEY on first boot,
    // so panel-order presence alone does not indicate user customization.
    if (
      readStorageValue(this.ctx.PANEL_SPANS_KEY) !== null ||
      readStorageValue('map-side') !== null ||
      readStorageValue('map-col-width') !== null
    ) {
      return true;
    }
    const rawPanels = readStorageValue(STORAGE_KEYS.panels);
    if (!rawPanels) return false;
    try {
      const stored = JSON.parse(rawPanels) as Record<string, Partial<PanelConfig>>;
      const defaults = getInitialPanelSettingsForVariant(SITE_VARIANT);
      for (const [key, def] of Object.entries(defaults)) {
        const saved = stored[key];
        if (!saved || typeof saved.enabled !== 'boolean') continue;
        // Free-tier cap enforcement marks clamped panels with proGated; skip those
        // so only deliberate Settings visibility edits count as user customization.
        if (saved.proGated) continue;
        if (saved.enabled !== def.enabled) return true;
      }
    } catch {
      // Ignore malformed stored panel settings
    }
    return false;
  }

  private canAutoOpenMissionPrompt(): boolean {
    if (this.ctx.isDestroyed) return false;
    if (
      this.missionPresetShownThisLoad ||
      this.missionPresetPopover ||
      loadStoredMissionPreset() ||
      isMissionPresetPromptDismissed() ||
      this.hasStoredCustomLayout()
    ) {
      return false;
    }
    const countryBriefOpen =
      document.getElementById('country-deep-dive-panel')?.classList.contains('active') ?? false;
    const mapPopupOpen = document.querySelector('.map-popup') !== null;
    if (
      isModalOpen(document) ||
      isOrbitalLookupOpen() ||
      isAboutYouCardPresent(document) ||
      isPasskeyOfferPresent(document) ||
      isSignupLifecycleOverlayPresent(document) ||
      countryBriefOpen ||
      mapPopupOpen ||
      overlayHistory.top() !== null
    ) {
      return false;
    }
    if (this.ctx.isMobile) {
      const mobileMenuOpen = document.getElementById('mobileMenu')?.classList.contains('open') ?? false;
      const regionSheetOpen = document.getElementById('regionBottomSheet')?.classList.contains('open') ?? false;
      if (mobileMenuOpen || regionSheetOpen) return false;
    }
    return true;
  }

  private setupMissionPresets(): void {
    this.renderMissionPresetControl();

    const urlEligible =
      this.ctx.initialMissionPromptUrlEligible ??
      isMissionPromptUrlEligible(window.location.search, {
        pathname: window.location.pathname,
        hash: window.location.hash,
      });
    const shouldPrompt =
      urlEligible &&
      !loadStoredMissionPreset() &&
      !isMissionPresetPromptDismissed() &&
      !this.hasStoredCustomLayout();
    const openMissionAuto = (): void => {
      if (this.missionPopoverOpening || !this.canAutoOpenMissionPrompt()) return;
      const mobile = this.ctx.isMobile;
      const anchor = mobile ? null : document.getElementById('missionPresetBtn');
      void this.openMissionPresetPopover(anchor, mobile, 'auto');
    };
    const evaluateD0Prompt = (): Promise<void> =>
      this.maybeOpenD0LifecycleOverlay().catch((err) => {
        reportD0PromptDecision('not-due');
        console.warn('[signup-lifecycle] could not evaluate D0 prompt', err);
      });

    let startupD0Ran = false;
    this.authStateUnsubscribers.push(
      subscribeAuthState((session) => {
        if (!startupD0Ran || this.ctx.isDestroyed || this.ctx.isDesktopApp) return;
        const userId = !session.isPending ? session.user?.id : undefined;
        if (
          !userId ||
          session.user?.role === 'pro' ||
          isEntitled() ||
          this.d0EvaluatedUserIds.has(userId) ||
          this.d0InFlightUserIds.has(userId)
        ) {
          return;
        }
        void evaluateD0Prompt();
      }),
    );

    if (shouldPrompt) {
      // Defer the onboarding auto-open to browser idle after first paint so it
      // never competes with load or first-interaction work. Re-check state at
      // fire time since the idle wait can outlast an early user choice or modal.
      //
      // That includes a modal the user opened first. On a slow machine the
      // idle period lands after it; opening over it would steal focus and
      // swallow the modal's Escape. Skipping costs nothing: an undismissed
      // prompt re-appears on the next load.
      scheduleAfterFirstPaint(() => {
        startupD0Ran = true;
        if (getD0PromptDecision() === 'will-open') return;
        const auth = getAuthState();
        if (
          (!auth.isPending && !auth.user?.id) ||
          auth.user?.role === 'pro' ||
          isEntitled()
        ) {
          openMissionAuto();
          return;
        }
        void evaluateD0Prompt().then(async () => {
          const d0 = await waitForD0PromptDecision(ABOUT_YOU_WAIT_MS);
          if (d0 === 'not-due') openMissionAuto();
        });
      });
    } else {
      scheduleAfterFirstPaint(() => {
        startupD0Ran = true;
        void evaluateD0Prompt();
        this.maybeOpenAboutYouCard().catch((err) => {
          console.warn('[about-you] could not open the card', err);
        });
      });
    }
  }

  private clearD0ModalDeferTimer(): void {
    this.cancelD0ModalDeferRetry?.();
    this.cancelD0ModalDeferRetry = null;
  }

  private scheduleD0RetryAfterModalClose(userId: string): void {
    this.clearD0ModalDeferTimer();
    this.cancelD0ModalDeferRetry = scheduleD0ModalCloseRetry({
      shouldAbort: () =>
        this.ctx.isDestroyed ||
        getAuthState().user?.id !== userId ||
        isEntitled() ||
        getD0PromptDecision() === 'will-open' ||
        this.d0EvaluatedUserIds.has(userId),
      isBlocked: () =>
        isModalOpen(document) ||
        isPasskeyOfferPresent(document) ||
        isSignupLifecycleOverlayPresent(document) ||
        this.isD0HeldBySoftWallFollow(),
      onReady: () => {
        this.cancelD0ModalDeferRetry = null;
        void this.maybeOpenD0LifecycleOverlay().catch((err) => {
          console.warn('[signup-lifecycle] deferred D0 prompt evaluation failed', err);
        });
      },
    });
  }

  /**
   * True while a soft-wall follow is still resolving or its confirmation toast
   * is up. Both it and Day-0 wait on the first entitlement snapshot, so without
   * this they mount together and Day-0 covers the toast. The toast goes first;
   * Day-0 opens once it is gone. The controller consumes the intent and shows
   * the toast in one tick, so there is no gap between the two checks. A retry
   * toast stays until dismissed, so it does not hold Day-0.
   */
  private isD0HeldBySoftWallFollow(): boolean {
    const toast = document.querySelector(`.${FOLLOW_CONFIRM_TOAST_CLASS}`);
    if (toast !== null && toast.querySelector('[data-action^="retry-"]') === null) return true;
    const country = peekPendingCountryFollow();
    const beat = peekPendingBeatFollow();
    if (country === null && beat === null) return false;
    // Each intent, per account, gets its own budget; an unchanged stuck one
    // keeps its clock.
    const key = [
      getAuthState().user?.id ?? '',
      country?.countryCode ?? '',
      country?.savedAt ?? '',
      beat?.beatId ?? '',
      beat?.savedAt ?? '',
    ].join('|');
    if (this.d0PendingFollowHold?.key !== key) {
      this.d0PendingFollowHold = { key, startedAt: Date.now() };
    }
    return Date.now() - this.d0PendingFollowHold.startedAt < D0_PENDING_FOLLOW_HOLD_MS;
  }

  /**
   * The activation controller decides on the first entitlement snapshot, which
   * can land after D0's wait on a slow phone. Re-run D0 when it does, instead of
   * leaving it to the next auth emission about 45 s later.
   */
  private scheduleD0RetryAfterActivationDecision(userId: string): void {
    if (this.d0LateActivationUserId === userId) return;
    this.d0LateActivationUserId = userId;
    void waitForActivationPromptDecision(D0_LATE_ACTIVATION_WAIT_MS).then((decision) => {
      if (this.d0LateActivationUserId === userId) this.d0LateActivationUserId = null;
      if (
        decision !== 'not-due' ||
        this.ctx.isDestroyed ||
        getAuthState().user?.id !== userId ||
        this.d0EvaluatedUserIds.has(userId)
      ) {
        return;
      }
      void this.maybeOpenD0LifecycleOverlay().catch((err) => {
        console.warn('[signup-lifecycle] D0 evaluation after a late activation decision failed', err);
      });
    });
  }

  private async maybeOpenD0LifecycleOverlay(): Promise<void> {
    if (
      this.ctx.isDesktopApp ||
      getD0PromptDecision() === 'will-open' ||
      isEntitled() ||
      isSignupLifecycleOverlayPresent(document)
    ) {
      reportD0PromptDecision('not-due');
      return;
    }
    const userId = await waitForSettledUserId(ABOUT_YOU_WAIT_MS);
    // An in-flight attempt already owns the decision for this account; publish nothing here.
    if (userId && !this.ctx.isDestroyed && this.d0InFlightUserIds.has(userId)) return;
    if (
      !userId ||
      this.ctx.isDestroyed ||
      this.d0EvaluatedUserIds.has(userId)
    ) {
      reportD0PromptDecision('not-due');
      return;
    }
    this.d0InFlightUserIds.add(userId);
    try {
      const lifecycle = await import('@/services/signup-lifecycle');
      if (
        this.ctx.initialCheckoutOrProFlow ||
        lifecycle.isCheckoutOrProFlow(window.location) ||
        isEntitled()
      ) {
        this.d0EvaluatedUserIds.add(userId);
        reportD0PromptDecision('not-due');
        return;
      }
      const [state, activation] = await Promise.all([
        lifecycle.loadD0LifecycleState(userId),
        waitForActivationPromptDecision(ABOUT_YOU_WAIT_MS),
      ]);
      const stillCurrent = (): boolean => !this.ctx.isDestroyed && getAuthState().user?.id === userId;
      const blockedByOverlay =
        isModalOpen(document) ||
        isPasskeyOfferPresent(document) ||
        isSignupLifecycleOverlayPresent(document) ||
        this.isD0HeldBySoftWallFollow();
      if (
        !stillCurrent() ||
        activation !== 'not-due' ||
        !state?.followPromptEligible ||
        isEntitled() ||
        blockedByOverlay
      ) {
        // Keep the account retryable when `state === null` (failed/unavailable load),
        // when the field is missing (Convex not deployed yet, so only an explicit
        // `false` is a refusal),
        // or when activation timed out (`'unknown'`) rather than definitively opening.
        if (
          stillCurrent() &&
          (state?.followPromptEligible === false || isEntitled() || activation === 'will-open')
        ) {
          this.d0EvaluatedUserIds.add(userId);
        } else if (
          stillCurrent() &&
          activation === 'not-due' &&
          state?.followPromptEligible &&
          !isEntitled() &&
          blockedByOverlay
        ) {
          // E.g. user signed up inside a Country Brief soft-wall while the modal is open,
          // or their soft-wall follow toast is still up: retry once it closes instead of
          // silently dropping D0.
          this.scheduleD0RetryAfterModalClose(userId);
          return;
        } else if (
          stillCurrent() &&
          activation === 'unknown' &&
          state?.followPromptEligible &&
          !isEntitled()
        ) {
          this.scheduleD0RetryAfterActivationDecision(userId);
          return;
        }
        // A deferred D0 publishes nothing: About-you and the mission picker read
        // `not-due` as "D0 is not coming" and would open under it.
        reportD0PromptDecision('not-due');
        return;
      }
      const reservation = reserveD0Prompt();
      if (!reservation) {
        return;
      }
      let mountSignupLifecycleOverlay: typeof import('@/components/SignupLifecycleOverlay').mountSignupLifecycleOverlay;
      let addCountry: typeof import('@/services/followed-countries').addCountry;
      let addBeat: typeof import('@/services/followed-beats').addBeat;
      try {
        [{ mountSignupLifecycleOverlay }, { addCountry }, { addBeat }] = await Promise.all([
          import('@/components/SignupLifecycleOverlay'),
          import('@/services/followed-countries'),
          import('@/services/followed-beats'),
        ]);
      } catch (err) {
        reservation.release();
        throw err;
      }
      if (
        !stillCurrent() ||
        isEntitled() ||
        isModalOpen(document) ||
        isPasskeyOfferPresent(document) ||
        isSignupLifecycleOverlayPresent(document) ||
        this.isD0HeldBySoftWallFollow()
      ) {
        if (stillCurrent() && !isEntitled()) {
          // D0 retries, so publish nothing (see D0PromptReservation.defer).
          reservation.defer();
          this.scheduleD0RetryAfterModalClose(userId);
        } else {
          reservation.release();
        }
        return;
      }
      this.d0EvaluatedUserIds.add(userId);
      void lifecycle.markD0Shown(userId);
      const overlay = mountSignupLifecycleOverlay({
        mode: 'd0',
        recentCountryCode: getLastViewedCountry()?.code ?? null,
        recentBeatId: getLastViewedBeat(),
        followedCountryCodes: state.followedCountries,
        followedBeatIds: state.followedBeats,
        deps: {
          followCountry: (code) => followCountryWithRetry(userId, code, {
            isStillActive: stillCurrent,
            loadFollowedCountries: () => Promise.resolve({
              addCountry,
              WM_FOLLOWED_COUNTRIES_CHANGED: 'wm-followed-countries-changed',
            }),
          }),
          followBeat: (beatId) => addBeat(beatId),
          markAction: (action) => lifecycle.markD0Action(userId, action),
          canShowProOffer: () => stillCurrent() && canShowD0ProOffer(userId, state.cohort),
          onProOfferShown: () => trackGateHit('lifecycle-d0-follow-pro'),
          onProOfferVisible: () => trackGateHit('lifecycle-d0-follow-pro-visible'),
          openNotificationsSettings: () => this.ctx.unifiedSettings?.open('notifications'),
        },
      });
      this.authStateUnsubscribers.push(bindPromptToAccount(overlay, userId, subscribeAuthState));
    } finally {
      this.d0InFlightUserIds.delete(userId);
    }
  }

  private async maybeOpenAboutYouCard(): Promise<void> {
    const userId = await waitForSettledUserId(ABOUT_YOU_WAIT_MS);
    if (!userId || this.ctx.isDestroyed) return;
    const profile = await import('@/services/audience-profile');
    const [status, activation, d0] = await Promise.all([
      profile.loadAboutYouStatus(userId),
      waitForActivationPromptDecision(ABOUT_YOU_WAIT_MS),
      waitForD0PromptDecision(ABOUT_YOU_WAIT_MS),
    ]);
    const stillCurrent = (): boolean => !this.ctx.isDestroyed && getAuthState().user?.id === userId;
    if (!stillCurrent()) return;
    const decision = decideAboutYouPrompt({
      signedIn: true,
      status,
      activation,
      d0,
      missionPickerDue: false,
      modalOpen:
        isModalOpen(document) ||
        isPasskeyOfferPresent(document) ||
        isSignupLifecycleOverlayPresent(document),
    });
    if (decision.kind === 'none') return;
    const { mountAboutYouCard } = await import('@/components/AboutYouCard');
    if (!stillCurrent() || isModalOpen(document) || isPasskeyOfferPresent(document)) return;
    const card = mountAboutYouCard({
      mode: decision.mode,
      questions: decision.questions,
      surface: 'dashboard',
      deps: {
        recordAnswer: (questionId, optionId) => profile.recordAboutYouAnswer(userId, questionId, optionId, 'dashboard'),
        recordFreeText: (text) => profile.recordAboutYouFreeText(userId, text, 'dashboard'),
        skip: () => profile.skipAboutYou(userId, 'dashboard'),
        markReturnShown: () => profile.markAboutYouReturnShown(userId),
        track: (event, data) => track(event, data),
      },
    });
    if (!card) return;
    // Its callbacks write against `userId`: remove it on sign-out, an account
    // switch, or teardown.
    this.authStateUnsubscribers.push(bindPromptToAccount(card, userId, subscribeAuthState));
  }

  private renderMissionPresetControl(): void {
    const mount = document.getElementById('missionPresetMount');
    if (!mount) return;

    const active = loadStoredMissionPreset();
    const label = active?.shortLabel ?? 'Mission';
    const icon = active?.icon ?? '◎';
    const activeClass = active ? ' mission-preset-button--active' : '';
    const suggestedClass = !active && !isMissionPresetPromptDismissed() ? ' mission-preset-button--suggested' : '';

    setTrustedHtml(mount, trustedHtml(`
      <button
        id="missionPresetBtn"
        class="mission-preset-button${activeClass}${suggestedClass}"
        type="button"
        aria-haspopup="dialog"
        aria-expanded="false"
        title="${escapeHtml(active ? `Mission: ${active.label}` : 'What do you want to watch?')}"
      >
        <span class="mission-preset-button__icon">${escapeHtml(icon)}</span>
        <span class="mission-preset-button__label">${escapeHtml(label)}</span>
      </button>
    `, 'Mission preset control renders static preset metadata with escaped values'));

    prefetchOnIntent(document.getElementById('missionPresetBtn'), () => import('@/components/mission-picker-popover'));
    document.getElementById('missionPresetBtn')?.addEventListener('click', () => {
      this.toggleMissionPresetPopover(document.getElementById('missionPresetBtn'), false);
    });

    this.updateMobileMissionLabel(active);
  }

  private updateMobileMissionLabel(active: MissionPreset | null = loadStoredMissionPreset()): void {
    const item = document.getElementById('mobileMenuMission');
    const label = item?.querySelector('.mobile-menu-item-label');
    if (label) label.textContent = active ? `Mission: ${active.shortLabel}` : 'Mission';
  }

  private toggleMissionPresetPopover(anchor: HTMLElement | null, mobile: boolean): void {
    if (this.missionPresetPopover || this.missionPopoverOpening) {
      this.closeMissionPresetPopover();
      return;
    }
    void this.openMissionPresetPopover(anchor, mobile);
  }

  private positionDesktopMissionPopover(popover: HTMLElement, anchor: HTMLElement | null): void {
    if (!anchor) return;
    const rect = anchor.getBoundingClientRect();
    const width = 380;
    const left = Math.min(Math.max(12, rect.left), Math.max(12, window.innerWidth - width - 12));
    const height = Math.min(popover.offsetHeight || 620, Math.max(120, window.innerHeight - 24));
    const top = Math.min(
      Math.max(12, rect.bottom + 8),
      Math.max(12, window.innerHeight - height - 12),
    );
    popover.style.left = `${left}px`;
    popover.style.top = `${top}px`;
  }

  private openMissionPresetPopover(
    anchor: HTMLElement | null,
    mobile: boolean,
    trigger: MissionPickerTrigger = 'manual',
  ): Promise<void> {
    this.closeMissionPresetPopover();
    const openToken = ++this.missionPopoverOpenToken;
    this.missionPopoverOpening = true;
    return import('@/components/mission-picker-popover')
      .then(({ createMissionPickerPopover, getMissionCountryJumpOptions, getMissionPickerGroups }) => {
        if (this.ctx.isDestroyed || openToken !== this.missionPopoverOpenToken) return;
        this.missionPopoverOpening = false;
        if (trigger === 'auto' && !this.canAutoOpenMissionPrompt()) return;
        this.missionPresetShownThisLoad = true;
        const surface: 'desktop' | 'mobile' = mobile ? 'mobile' : 'desktop';
        // One emission site covers every path onto the picker: the desktop button,
        // the mobile menu item, the deferred auto-open, and the WebMCP entry
        // (tagged 'agent' so the human funnel reads clean).
        trackMissionPickerShown(trigger, surface);
        // The desktop trigger (#missionPresetBtn) is display:none on mobile, where the
        // popover opens from the menu item or auto-sheet instead, so remember the real opener.
        this.missionPresetReturnFocus = anchor ?? (mobile ? null : document.getElementById('missionPresetBtn'));

        const active = loadStoredMissionPreset();
        const canFocus = this.callbacks.canUseFocus?.() === true;
        const includeFocusLocked = canFocus || (hasPremiumAccess() && trigger !== 'auto');
        const groups = getMissionPickerGroups({
          variant: SITE_VARIANT,
          includeFocusLocked,
        });
        const countryJump = getMissionCountryJumpOptions();

        const dismissPicker = (reason: MissionPickerDismissReason): void => {
          trackMissionPickerDismissed(trigger, surface, reason);
          // Accidental outside clicks to the map must not permanently suppress the
          // first-visit prompt; only explicit closes persist the dismissal flag.
          if (reason !== 'outside') {
            dismissMissionPresetPrompt();
          }
          this.renderMissionPresetControl();
          this.closeMissionPresetPopover();
        };

        const handle = createMissionPickerPopover({
          activePreset: active,
          groups,
          countryJump,
          mobile,
          trigger,
          onSelectPreset: (presetId) => {
            this.applyMissionPreset(presetId);
          },
          onSelectCountry: (code, name) => {
            this.closeMissionPresetPopover();
            this.callbacks.openCountryBrief?.(code, name);
          },
          onReset: () => {
            this.resetMissionPreset();
          },
          onDismiss: dismissPicker,
          onLayoutChange: () => {
            if (!mobile) this.positionDesktopMissionPopover(handle.element, anchor);
          },
        });

        const popover = handle.element;
        document.body.appendChild(popover);
        this.missionPresetPopover = popover;
        this.destroyMissionPresetPopover = handle.destroy;
        document.getElementById('missionPresetBtn')?.setAttribute('aria-expanded', 'true');

        if (!mobile && anchor) {
          this.positionDesktopMissionPopover(popover, anchor);
        }

        const outsideHandler = (e: MouseEvent) => {
          const target = e.target as Node | null;
          if (!target) return;
          if (popover.contains(target) || anchor?.contains(target)) return;
          dismissPicker('outside');
        };
        this.boundMissionOutsideHandler = outsideHandler;
        window.setTimeout(() => {
          if (this.ctx.isDestroyed || this.missionPresetPopover !== popover) return;
          popover.focus({ preventScroll: true });
          if (this.boundMissionOutsideHandler === outsideHandler) {
            document.addEventListener('click', outsideHandler);
          }
        }, 0);
      })
      .catch((err) => {
        const superseded = openToken !== this.missionPopoverOpenToken;
        if (!superseded) this.missionPopoverOpening = false;
        if (superseded || trigger === 'auto' || this.ctx.isDestroyed) {
          console.warn('[mission-picker] failed to load popover module', err);
          return;
        }
        reportOpenFailure('mission-picker')(err);
      });
  }

  private closeMissionPresetPopover(): void {
    this.missionPopoverOpenToken += 1;
    this.missionPopoverOpening = false;
    if (this.boundMissionOutsideHandler) {
      document.removeEventListener('click', this.boundMissionOutsideHandler);
      this.boundMissionOutsideHandler = null;
    }
    const hadFocus = this.missionPresetPopover?.contains(document.activeElement) ?? false;
    this.destroyMissionPresetPopover?.();
    this.destroyMissionPresetPopover = null;
    this.missionPresetPopover = null;
    const trigger = document.getElementById('missionPresetBtn');
    trigger?.setAttribute('aria-expanded', 'false');
    // Removing the popover while focus was inside it drops focus to <body>;
    // hand it back to whichever visible control opened it.
    const opener = this.missionPresetReturnFocus;
    this.missionPresetReturnFocus = null;
    if (hadFocus) {
      const canFocusOpener = Boolean(opener?.isConnected && (opener.getClientRects?.().length ?? 1) > 0);
      if (canFocusOpener) {
        opener?.focus();
      } else if (!this.ctx.isMobile) {
        trigger?.focus();
      }
    }
  }

  private getMissionDefaultLayers(): MapLayers {
    return this.ctx.isMobile ? MOBILE_DEFAULT_MAP_LAYERS : DEFAULT_MAP_LAYERS;
  }

  private filterMissionLayersForCurrentRenderer(layers: MapLayers): MapLayers {
    const isDeckGLActive = this.ctx.map?.isDeckGLActive?.() ?? !this.ctx.isMobile;
    const kind = this.ctx.map?.isGlobeMode?.()
      ? 'globe'
      : (isDeckGLActive ? 'deck' : 'svg');
    let filtered = this.filterMissionLayersForAvailableServices(
      filterMissionLayersForRenderer(layers, kind, this.getMissionDefaultLayers()),
    );
    // #6045 — mission presets (e.g. Supply-Chain Risk) include resilienceScore.
    // Free users must not persist or apply locked layers through this path.
    if (shouldSanitizeLockedLayers(
      hasPremiumAccess(),
      isProTierResolved(),
      this.callbacks.isFreeTierFallbackActive?.() === true,
    )) {
      filtered = sanitizeLockedLayers(filtered, false);
    }
    return filtered;
  }

  private filterMissionLayersForAvailableServices(layers: MapLayers): MapLayers {
    if (layers.ais && !isAisConfigured()) {
      return { ...layers, ais: false };
    }
    return layers;
  }

  /** False when the browser refused the order. */
  private persistMissionPanelOrder(panelOrder: string[], bottomPanelIds: string[] = []): boolean {
    const saved = saveLiveLayout(this.ctx, { order: panelOrder, bottomSet: bottomPanelIds });
    try {
      localStorage.removeItem(this.ctx.PANEL_ORDER_KEY + '-bottom');
    } catch {
      // Storage can be unavailable; the current session still applies the in-memory order.
    }
    return saved;
  }

  private readStoredPanelIds(key: string): string[] | null {
    // Another window's tab: this window's own order is only on its screen.
    if (this.ctx.liveLayout?.isForeign()) return null;
    try {
      const raw = localStorage.getItem(key);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as unknown;
      if (!Array.isArray(parsed)) return null;
      return parsed.filter((value): value is string => typeof value === 'string');
    } catch {
      return null;
    }
  }

  private snapshotEffectiveBottomPanelIds(): string[] {
    const bottomSet = this.readStoredPanelIds(this.ctx.PANEL_ORDER_KEY + '-bottom-set');
    if (bottomSet) return bottomSet;
    const legacyBottom = this.readStoredPanelIds(this.ctx.PANEL_ORDER_KEY + '-bottom');
    if (legacyBottom) return legacyBottom;
    const bottomGrid = document.getElementById('mapBottomGrid');
    if (!bottomGrid) return [];
    return Array.from(bottomGrid.children)
      .map((el) => (el as HTMLElement).dataset?.panel)
      .filter((key): key is string => Boolean(key && key !== 'map'));
  }

  private snapshotLivePanelOrder(): string[] {
    const stored = this.readStoredPanelIds(this.ctx.PANEL_ORDER_KEY);
    if (stored && stored.length > 0) return stored;
    const ids: string[] = [];
    const seen = new Set<string>();
    for (const containerId of ['panelsGrid', 'mapBottomGrid']) {
      const container = document.getElementById(containerId);
      if (!container) continue;
      for (const el of Array.from(container.children)) {
        const key = (el as HTMLElement).dataset?.panel;
        if (!key || key === 'map' || seen.has(key)) continue;
        seen.add(key);
        ids.push(key);
      }
    }
    if (ids.length > 0) return ids;
    return Object.keys(this.ctx.panelSettings).filter((key) => key !== 'map');
  }

  private scheduleMissionDataRefresh(): void {
    if (this.missionDataRefreshTimer) {
      window.clearTimeout(this.missionDataRefreshTimer);
    }
    this.missionDataRefreshTimer = window.setTimeout(() => {
      this.missionDataRefreshTimer = null;
      void this.callbacks.loadAllData();
    }, 150);
  }

  private runMapLayerSideEffects(layer: keyof MapLayers, enabled: boolean): void {
    const sourceIds = LAYER_TO_SOURCE[layer];
    if (sourceIds) {
      for (const sourceId of sourceIds) {
        dataFreshness.setMapLayerEnabled(sourceId, enabled);
      }
    }

    if (layer === 'ais') {
      dataFreshness.setEnabled('ais', isAisConfigured());
      if (enabled) {
        this.ctx.map?.setLayerLoading('ais', true);
        initAisStream();
        this.callbacks.waitForAisData();
      } else {
        disconnectAisStream();
      }
      return;
    }

    if (layer === 'flights') {
      const airlineIntel = this.ctx.panels['airline-intel'] as AirlineIntelPanel | undefined;
      airlineIntel?.setLiveMode(enabled);
    }

    if (enabled) {
      this.callbacks.loadDataForLayer(layer);
    } else {
      this.callbacks.stopLayerActivity?.(layer as keyof MapLayers);
    }
  }

  private applyMissionMapLayerTransitions(previousLayers: MapLayers, nextLayers: MapLayers): void {
    const layerKeys = new Set([
      ...Object.keys(previousLayers),
      ...Object.keys(nextLayers),
    ] as Array<keyof MapLayers>);

    for (const layer of layerKeys) {
      const enabled = !!nextLayers[layer];
      if (!!previousLayers[layer] === enabled) continue;
      trackMapLayerToggle(layer, enabled, 'programmatic');
      this.runMapLayerSideEffects(layer, enabled);
    }
  }

  private limitMissionPanels(panelSettings: Record<string, PanelConfig>): Record<string, PanelConfig> {
    if (isProUser() || (!isProTierResolved() && this.callbacks.isFreeTierFallbackActive?.() !== true)) {
      return panelSettings;
    }
    return enforceFreePanelLimit(panelSettings, false);
  }

  private applyMissionPreset(presetId: MissionPresetId, source: 'user' | 'agent' = 'user'): boolean {
    const focusPreset = getMissionPreset(presetId);
    const canFocus = this.callbacks.canUseFocus?.() === true;
    if (focusPreset?.requiresFocus && !canFocus) {
      // Refused before anything changes: the layout, the stored preset and the
      // picker stay as they were, and the gate says which plans include it.
      this.closeMissionPresetPopover();
      this.callbacks.showFocusGate?.();
      return false;
    }
    let applied: ReturnType<typeof applyMissionPresetToState>;
    try {
      applied = applyMissionPresetToState(
        presetId,
        this.ctx.panelSettings,
        this.getMissionDefaultLayers(),
        SITE_VARIANT,
      );
    } catch {
      showToast('This mission is not available on this dashboard.');
      return false;
    }
    const priorSnapshot = this.snapshotMissionDashboardState();
    const priorTabId = this.callbacks.getActiveTabId?.() ?? null;
    const mapLayers = this.filterMissionLayersForCurrentRenderer(applied.mapLayers);
    const previousMapLayers = { ...this.ctx.mapLayers };

    const panelSettings = this.limitMissionPanels(applied.panelSettings);
    this.ctx.panelSettings = panelSettings;
    this.ctx.mapLayers = mapLayers;
    const panelsSaved = saveLivePanels(this.ctx, panelSettings);
    saveToStorage(STORAGE_KEYS.mapLayers, mapLayers);
    const orderSaved = this.persistMissionPanelOrder(applied.panelOrder);
    saveMissionPreset(applied.preset.id);
    trackMissionSelected(applied.preset.id, source);
    if (source === 'user') {
      this.maybeShowWorkspaceSavePill('mission-preset');
    }
    if (source === 'agent') {
      // An agent-applied preset mounts panels the user never asked to see.
      // Suppress the panel-view records those mounts trigger (same rule the
      // WebMCP search flows apply via search-selection-dispatcher) so the
      // funnel's denominator stays human.
      for (const [key, cfg] of Object.entries(panelSettings)) {
        if (cfg?.enabled) suppressNextAgentPanelView(key);
      }
    }

    this.applyPanelSettings();
    this.callbacks.applySavedPanelOrder?.(applied.panelOrder);
    this.showPanelsFromTop();
    this.ctx.unifiedSettings?.refreshPanelToggles();
    this.ctx.map?.setLayers(mapLayers);
    this.applyMissionMapLayerTransitions(previousMapLayers, mapLayers);
    this.ctx.map?.setView(applied.preset.view as MapView, applied.preset.zoom);
    this.ctx.map?.setTimeRange(applied.preset.timeRange);
    this.callbacks.mountLiveNewsIfReady?.();
    this.callbacks.syncDataFreshnessWithLayers();
    this.scheduleMissionDataRefresh();
    this.syncUrlState();
    const showAppliedUndoToast = () => {
      if (this.ctx.isDestroyed) return;
      this.showMissionUndoToast(`Mission preset applied: ${applied.preset.label}`, priorSnapshot, priorTabId);
      if (!panelsSaved || !orderSaved) this.reportPanelsNotSaved();
    };
    this.renderMissionPresetControl();
    this.closeMissionPresetPopover();
    // A mission about countries asks which ones. Never from an agent (it must
    // not open a dialog the user did not ask for), and never for a plan that
    // cannot set a focus: Track a Country still applies for those. Defer the
    // Undo toast until the focus dialog closes so its timer does not expire
    // behind the modal overlay.
    if (source === 'user' && applied.preset.asksForCountries && canFocus && this.callbacks.promptForFocus) {
      this.callbacks.promptForFocus(showAppliedUndoToast);
    } else {
      showAppliedUndoToast();
    }
    return true;
  }

  private showMissionUndoToast(
    message: string,
    priorSnapshot: MissionDashboardSnapshot,
    priorTabId: string | null,
  ): void {
    const runUndo = () => {
      if (this.ctx.isDestroyed) return;
      if ((this.callbacks.getActiveTabId?.() ?? null) !== priorTabId) {
        showToast('Switch back to the original tab to undo', 8000, { label: 'Undo', onClick: runUndo });
        return;
      }
      if (this.restoreMissionDashboardState(priorSnapshot)) showToast('Previous layout restored');
      else this.reportPanelsNotSaved();
    };
    showToast(message, 8000, {
      label: 'Undo',
      onClick: runUndo,
    });
  }

  /**
   * WebMCP entry: open the mission picker without applying a preset.
   * Anchors to the visible trigger for the current viewport.
   */
  openMissionPresetPickerForWebMcp(): boolean {
    if (this.ctx.isDestroyed) return false;
    const mobile = this.ctx.isMobile;
    const anchor = document.getElementById(mobile ? 'mobileMenuMission' : 'missionPresetBtn');
    void this.openMissionPresetPopover(anchor, mobile, 'agent');
    return this.missionPresetPopover !== null || this.missionPopoverOpening;
  }

  /**
   * WebMCP entry: apply a bundled mission preset through the same path as the
   * visible mission control. Snapshots prior dashboard state and restores it
   * if the commit throws before completion.
   */
  applyMissionPresetForWebMcp(presetId: MissionPresetId): {
    changed: boolean;
    priorPresetId: string | null;
  } {
    if (this.ctx.isDestroyed) {
      throw new Error('Dashboard is no longer available.');
    }

    const snapshot = this.snapshotMissionDashboardState();
    try {
      if (!this.applyMissionPreset(presetId, 'agent')) {
        // Refused (the focus gate, or a variant that lacks it): not a no-op success.
        throw new Error('Mission preset was not applied.');
      }
      const nextPresetId = loadStoredMissionPreset()?.id ?? null;
      const mapState = this.ctx.map?.getState();
      const nextMapCenter = publishedMapCentre(this.ctx.map?.getCenter?.() ?? null, window.location.href);
      const mapCenterChanged = snapshot.mapCenter?.lat !== nextMapCenter?.lat
        || snapshot.mapCenter?.lon !== nextMapCenter?.lon;
      const changed = snapshot.presetId !== nextPresetId
        || JSON.stringify(snapshot.panelSettings) !== JSON.stringify(this.ctx.panelSettings)
        || JSON.stringify(snapshot.mapLayers) !== JSON.stringify(this.ctx.mapLayers)
        || snapshot.mapView !== (mapState?.view ?? snapshot.mapView)
        || snapshot.mapZoom !== (mapState?.zoom ?? snapshot.mapZoom)
        || mapCenterChanged
        || snapshot.timeRange !== (mapState?.timeRange ?? snapshot.timeRange);
      return { changed, priorPresetId: snapshot.presetId };
    } catch (error) {
      this.restoreMissionDashboardState(snapshot);
      throw error;
    }
  }

  private snapshotMissionDashboardState(): MissionDashboardSnapshot {
    const mapState = this.ctx.map?.getState();
    const hasTabFocus = typeof this.callbacks.getActiveTabFocus === 'function';
    const tabFocus = hasTabFocus ? (this.callbacks.getActiveTabFocus?.() ?? null) : null;
    return {
      panelSettings: structuredClone(this.ctx.panelSettings),
      mapLayers: { ...this.ctx.mapLayers },
      panelOrder: this.snapshotLivePanelOrder(),
      bottomPanelIds: this.snapshotEffectiveBottomPanelIds(),
      presetId: loadStoredMissionPreset()?.id ?? null,
      mapView: (mapState?.view ?? 'global') as MapView,
      mapZoom: mapState?.zoom ?? 2,
      mapCenter: publishedMapCentre(this.ctx.map?.getCenter?.() ?? null, window.location.href),
      timeRange: mapState?.timeRange ?? '7d',
      hasTabFocus,
      tabFocus: tabFocus ? structuredClone(tabFocus) : null,
    };
  }

  /** False when the browser refused to save the restored layout. */
  private restoreMissionDashboardState(snapshot: MissionDashboardSnapshot): boolean {
    if (this.missionDataRefreshTimer) {
      window.clearTimeout(this.missionDataRefreshTimer);
      this.missionDataRefreshTimer = null;
    }
    const previousMapLayers = { ...this.ctx.mapLayers };
    this.ctx.panelSettings = this.limitMissionPanels(structuredClone(snapshot.panelSettings));
    this.ctx.mapLayers = { ...snapshot.mapLayers };
    const panelsSaved = saveLivePanels(this.ctx, this.ctx.panelSettings);
    saveToStorage(STORAGE_KEYS.mapLayers, this.ctx.mapLayers);
    const orderSaved = this.persistMissionPanelOrder(snapshot.panelOrder, snapshot.bottomPanelIds);
    if (snapshot.presetId) {
      saveMissionPreset(snapshot.presetId as MissionPresetId);
    } else {
      clearMissionPreset();
    }
    this.applyPanelSettings();
    this.callbacks.applySavedPanelOrder?.(snapshot.panelOrder, snapshot.bottomPanelIds);
    this.ctx.unifiedSettings?.refreshPanelToggles();
    this.ctx.map?.setLayers(this.ctx.mapLayers);
    this.applyMissionMapLayerTransitions(previousMapLayers, this.ctx.mapLayers);
    this.ctx.map?.setView(snapshot.mapView, snapshot.mapZoom);
    if (snapshot.mapCenter) {
      this.ctx.map?.setCenter?.(snapshot.mapCenter.lat, snapshot.mapCenter.lon, snapshot.mapZoom);
    }
    this.ctx.map?.setTimeRange(snapshot.timeRange as '1h' | '6h' | '24h' | '48h' | '7d' | 'all');
    this.callbacks.mountLiveNewsIfReady?.();
    this.callbacks.syncDataFreshnessWithLayers();
    if (snapshot.hasTabFocus) {
      this.callbacks.restoreActiveTabFocus?.(snapshot.tabFocus ? structuredClone(snapshot.tabFocus) : null);
    }
    this.syncUrlState();
    this.renderMissionPresetControl();
    return panelsSaved && orderSaved;
  }

  /**
   * A mission apply or reset replaces the panel layout, so the old scroll
   * position points into a different list. Start the new layout at its first
   * panel: the grid scrolls on desktop. On mobile the main column scrolls and
   * the sticky category bar covers its top, so when the user is scrolled into
   * the panels, the first panel the bar's filter shows is brought up to just
   * below the bar (the second half of MobilePanelNav.scrollToPanels). When the
   * bar isn't stuck yet, the user is above the panels, which a layout change
   * doesn't move, so the view stays where it is rather than scrolling the map
   * out of sight.
   */
  private showPanelsFromTop(): void {
    const grid = document.getElementById('panelsGrid');
    if (!grid) return;
    grid.scrollTop = 0;
    const first = grid.querySelector<HTMLElement>(':scope > [data-panel]:not(.hidden):not(.mobile-cat-hidden)');
    if (!first) return;
    const bar = document.querySelector<HTMLElement>('.mobile-panel-nav');
    const scroller = bar?.parentElement;
    if (!bar || !scroller) {
      if (first.getBoundingClientRect().top < 0) first.scrollIntoView({ block: 'start' });
      return;
    }
    const target = scroller.scrollTop + first.getBoundingClientRect().top
      - scroller.getBoundingClientRect().top - bar.getBoundingClientRect().height;
    if (scroller.scrollTop > target) scroller.scrollTop = Math.max(0, target);
  }

  private resetMissionPreset(): void {
    const priorSnapshot = this.snapshotMissionDashboardState();
    const priorTabId = this.callbacks.getActiveTabId?.() ?? null;
    const reset = resetMissionPresetState(
      this.ctx.panelSettings,
      this.getMissionDefaultLayers(),
      SITE_VARIANT,
    );
    const mapLayers = this.filterMissionLayersForCurrentRenderer(reset.mapLayers);
    const previousMapLayers = { ...this.ctx.mapLayers };

    const panelSettings = this.limitMissionPanels(reset.panelSettings);
    this.ctx.panelSettings = panelSettings;
    this.ctx.mapLayers = mapLayers;
    const panelsSaved = saveLivePanels(this.ctx, panelSettings);
    saveToStorage(STORAGE_KEYS.mapLayers, mapLayers);
    const orderSaved = this.persistMissionPanelOrder(reset.panelOrder);
    clearMissionPreset();

    this.applyPanelSettings();
    this.callbacks.applySavedPanelOrder?.(reset.panelOrder);
    this.showPanelsFromTop();
    this.ctx.unifiedSettings?.refreshPanelToggles();
    this.ctx.map?.setLayers(mapLayers);
    this.applyMissionMapLayerTransitions(previousMapLayers, mapLayers);
    this.ctx.map?.setView('global');
    this.ctx.map?.setTimeRange('7d');
    this.callbacks.mountLiveNewsIfReady?.();
    this.callbacks.syncDataFreshnessWithLayers();
    this.scheduleMissionDataRefresh();
    this.syncUrlState();
    this.showMissionUndoToast('Mission preset reset', priorSnapshot, priorTabId);
    if (!panelsSaved || !orderSaved) this.reportPanelsNotSaved();
    this.renderMissionPresetControl();
    this.closeMissionPresetPopover();
  }

  private setupIdleDetection(): void {
    this.boundIdleResetHandler = () => {
      if (this.ctx.isIdle) {
        this.ctx.isIdle = false;
        document.body?.classList.remove('animations-paused');
      }
      this.resetIdleTimer();
    };

    ['mousedown', 'keydown', 'scroll', 'touchstart', 'mousemove'].forEach(event => {
      document.addEventListener(event, this.boundIdleResetHandler!, { passive: true });
    });

    this.resetIdleTimer();
  }

  resetIdleTimer(): void {
    if (this.idleTimeoutId) {
      clearTimeout(this.idleTimeoutId);
    }
    this.idleTimeoutId = setTimeout(() => {
      if (!document.hidden) {
        this.ctx.isIdle = true;
        document.body?.classList.add('animations-paused');
        console.log('[App] User idle - pausing animations to save resources');
      }
    }, this.idlePauseMs);
  }

  setupUrlStateSync(): void {
    if (!this.ctx.map) return;

    this.ctx.map.onStateChanged(() => {
      this.debouncedUrlSync();
      const regionSelect = document.getElementById('regionSelect') as HTMLSelectElement;
      if (regionSelect && this.ctx.map) {
        const state = this.ctx.map.getState();
        if (regionSelect.value !== state.view) {
          regionSelect.value = state.view;
        }
      }
      this.debouncedWebcamReload();
    });

    // Skip the immediate sync only when applyInitialUrlState() will start an
    // async flyTo that makes getCenter() return stale intermediate coordinates.
    // The cases, and why `view` alone is not one, are documented on the
    // predicate in src/utils/urlState.ts.
    if (urlHasAsyncFlyTo(this.ctx.initialUrlState)) {
      // Keep the deep-link coordinates out of the URL until an animated
      // renderer has reached them. SVG applies viewport changes synchronously,
      // and may finish before this listener is attached, so this settled write
      // is also what preserves its initial lat/lon URL state.
      void this.ctx.map.whenViewportSettled().then(() => {
        this.urlStateSyncReady = true;
        if (!this.ctx.isDestroyed) this.debouncedUrlSync();
      }).catch(() => {
        // A superseding interaction or renderer switch owns the newer state;
        // its normal state-change listener will sync that viewport.
        this.urlStateSyncReady = true;
      });
    } else {
      this.debouncedUrlSync();
      this.urlStateSyncReady = true;
    }
  }

  syncUrlState(): void {
    this.debouncedUrlSync();
  }

  /**
   * For map changes that also fire during boot, such as the deep link's time
   * range. Until setupUrlStateSync() has run and any deep-link flyTo has
   * settled, a write would record the map mid-flight; the settled write then
   * carries the current state, time range included.
   */
  syncUrlStateIfStarted(): void {
    if (this.urlStateSyncReady) this.debouncedUrlSync();
  }

  syncUrlStateNow(): void {
    this.debouncedUrlSync.cancel();
    this.writeUrlState();
  }

  private layerStorageFailed = false;

  applyMapLayerChange(layer: keyof MapLayers, enabled: boolean, source: 'user' | 'programmatic'): void {
    console.log(`[App.onLayerChange] ${layer}: ${enabled} (${source})`);
    if (!isAgentAnalyticsSuppressed()) {
      trackMapLayerToggle(layer, enabled, source);
      if (source === 'user') {
        this.maybeShowWorkspaceSavePill('toggle');
      }
    }
    this.ctx.mapLayers[layer] = enabled;
    const saved = saveToStorage(STORAGE_KEYS.mapLayers, this.ctx.mapLayers);
    if (source === 'user' || this.layerStorageFailed) {
      const persisted = saved && loadFromStorage<Partial<MapLayers>>(STORAGE_KEYS.mapLayers, {})[layer] === enabled;
      if (source === 'user' && !persisted && !this.layerStorageFailed) {
        showToast(t('components.intelligenceFindings.breakingAlertsNotSaved', {
          defaultValue: "Couldn't save. Allow site data for this site or free up browser storage, then try again.",
        }));
        enqueueSentryCall(s => s.captureMessage('Map layer preference not saved', {
          level: 'warning', tags: { stage: saved ? 'readback' : 'write' },
        }));
      }
      this.layerStorageFailed = !persisted;
    }
    this.syncUrlState();

    const sourceIds = LAYER_TO_SOURCE[layer];
    if (sourceIds) {
      for (const sourceId of sourceIds) {
        dataFreshness.setMapLayerEnabled(sourceId, enabled);
      }
    }

    if (layer === 'ais') {
      dataFreshness.setEnabled('ais', isAisConfigured());
      if (enabled) {
        this.ctx.map?.setLayerLoading('ais', true);
        initAisStream();
        this.callbacks.waitForAisData();
      } else {
        disconnectAisStream();
      }
      return;
    }

    if (layer === 'flights') {
      const airlineIntel = this.ctx.panels['airline-intel'] as AirlineIntelPanel | undefined;
      airlineIntel?.setLiveMode(enabled);
    }

    if (enabled) {
      this.callbacks.loadDataForLayer(layer);
    } else {
      this.callbacks.stopLayerActivity?.(layer);
    }
  }

  getShareUrl(): string | null {
    if (!this.ctx.map) return null;
    const state = this.ctx.map.getState();
    const center = this.ctx.map.getCenter();
    const baseUrl = `${window.location.origin}${window.location.pathname}`;
    const briefPage = this.ctx.countryBriefPage;
    // A loading or error panel is visible with a placeholder code such as
    // `__loading__`, which is not a country.
    const code = briefPage?.getCode();
    const isCountryVisible = (briefPage?.isVisible() ?? false) && !!code && !code.startsWith('__');
    // A deep-linked brief loads a lazy chunk and its data first; until it
    // shows, keep its country in the URL so a refresh or copied link keeps it.
    const pending = isCountryVisible ? null : this.ctx.pendingCountryBrief;
    return buildMapUrl(baseUrl, {
      view: state.view,
      zoom: state.zoom,
      // A claimed centre (a satellite lookup's point, or the located device position) stays out of copied links.
      center: isOrbitalLookupOpen() ? null : publishedMapCentre(center, window.location.href),
      timeRange: state.timeRange,
      layers: state.layers,
      country: isCountryVisible ? code : pending?.code,
      expanded: (isCountryVisible ? briefPage?.getIsMaximized?.() : pending?.expanded) ? true : undefined,
      chokepoint: !isCountryVisible && !pending ? (this.ctx.activeChokepoint ?? undefined) : undefined,
      investigation: this.ctx.activeInvestigationOverlayId ?? undefined,
    });
  }

  private getEmbedUrl(): string | null {
    if (!this.ctx.map) return null;
    const state = this.ctx.map.getState();
    return buildEmbedMapUrl(`${window.location.origin}/embed`, {
      layers: state.layers,
      center: publishedMapCentre(this.ctx.map.getCenter(), window.location.href),
      zoom: state.zoom,
      theme: getCurrentTheme(),
      variant: SITE_VARIANT as EmbedVariant,
    });
  }

  private openEmbedDialog(): void {
    const embedUrl = this.getEmbedUrl();
    if (!embedUrl) return;
    const snippet = buildEmbedIframeSnippet(embedUrl);
    this.closeEmbedDialog();

    const overlay = document.createElement('div');
    overlay.className = 'embed-modal-overlay active';
    overlay.id = 'embedModalOverlay';
    overlay.setAttribute('role', 'presentation');

    const dialog = document.createElement('div');
    dialog.className = 'embed-modal';
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');
    // Generated snippets only; nothing is typed here, so a reload loses nothing.
    // The outer overlay is role="presentation"; this inner element is the one
    // the reload guard sees.
    declareOverlay(dialog, { reload: 'safe' });
    dialog.setAttribute('aria-labelledby', 'embedModalTitle');

    const header = document.createElement('div');
    header.className = 'embed-modal-header';
    const title = document.createElement('h2');
    title.id = 'embedModalTitle';
    title.textContent = 'Embed this map';
    const closeButton = document.createElement('button');
    closeButton.className = 'embed-modal-close';
    closeButton.type = 'button';
    closeButton.setAttribute('aria-label', 'Close embed dialog');
    closeButton.textContent = 'x';
    header.append(title, closeButton);

    const preview = document.createElement('iframe');
    preview.className = 'embed-preview-frame';
    preview.title = 'World Monitor live map preview';
    preview.loading = 'lazy';
    preview.referrerPolicy = 'strict-origin-when-cross-origin';
    preview.src = embedUrl;

    const tiers = document.createElement('div');
    tiers.className = 'embed-modal-tiers';

    // The free tier stays available to everyone, signed out included: it is a
    // supported product surface, not a trial, so it is never gated here.
    tiers.appendChild(this.buildEmbedTier({
      id: 'embedSnippetTextarea',
      title: 'Free — no key needed',
      detail: 'Conflicts, earthquakes and weather, refreshed hourly. Anyone can publish this, '
        + 'signed in or not.',
      snippet,
    }));

    // The keyed tier is offered only to an account that can actually mint a
    // key. Showing it to everyone else would be an upsell wearing a snippet.
    if (hasEmbedAccessForAccount(getAuthState().user?.role)) {
      const state = this.ctx.map?.getState();
      tiers.appendChild(this.buildEmbedTier({
        id: 'embedKeyedSnippetTextarea',
        title: 'With your embed key',
        detail: 'All fourteen layers at this exact view, refreshed every 10 minutes instead of '
          + `hourly. Replace ${EMBED_KEY_PLACEHOLDER} with a key from Settings → Embeds; it is `
          + 'meant to sit in your page HTML, unlike an API key.',
        snippet: buildEmbedLoaderSnippet({
          src: `${window.location.origin}/embed.js`,
          panel: 'map',
          layerIds: state ? embedLayerIdsFromMapLayers(state.layers) : undefined,
          center: this.ctx.map?.getCenter(),
          zoom: state?.zoom,
          theme: getCurrentTheme(),
          variant: SITE_VARIANT as EmbedVariant,
        }),
        manageKeysLabel: 'Manage embed keys',
      }));
    }

    dialog.append(header, preview, tiers);
    overlay.appendChild(dialog);
    document.body.appendChild(overlay);

    closeButton.addEventListener('click', () => this.closeEmbedDialog());
    overlay.addEventListener('click', (event) => {
      if (event.target === overlay) this.closeEmbedDialog();
    });
    this.boundEmbedModalKeydownHandler = (event: KeyboardEvent) => {
      if (event.key === 'Escape') this.closeEmbedDialog();
    };
    document.addEventListener('keydown', this.boundEmbedModalKeydownHandler);
    const firstSnippet = dialog.querySelector<HTMLTextAreaElement>('.embed-snippet-textarea');
    firstSnippet?.focus();
    firstSnippet?.select();
  }

  /**
   * One snippet block: label, one-line explanation of what this tier gives,
   * the textarea, and its own copy button.
   *
   * Built per tier rather than once because the two forms are not variants of
   * each other — a keyless iframe and a keyed script loader differ in what
   * they render, how often, and whether they carry a credential. Presenting
   * them side by side with their differences spelled out is the point.
   */
  private buildEmbedTier(options: {
    id: string;
    title: string;
    detail: string;
    snippet: string;
    manageKeysLabel?: string;
  }): HTMLElement {
    const section = document.createElement('section');
    section.className = 'embed-modal-tier';

    const label = document.createElement('label');
    label.className = 'embed-snippet-label';
    label.htmlFor = options.id;
    label.textContent = options.title;

    const detail = document.createElement('p');
    detail.className = 'embed-tier-detail';
    detail.textContent = options.detail;

    const textarea = document.createElement('textarea');
    textarea.className = 'embed-snippet-textarea';
    textarea.id = options.id;
    textarea.readOnly = true;
    textarea.value = options.snippet;

    const actions = document.createElement('div');
    actions.className = 'embed-modal-actions';

    if (options.manageKeysLabel) {
      const manageButton = document.createElement('button');
      manageButton.className = 'embed-manage-keys-btn';
      manageButton.type = 'button';
      manageButton.textContent = options.manageKeysLabel;
      manageButton.addEventListener('click', () => {
        // Closing first keeps two overlays off the screen at once, and the
        // settings modal owns its own history entry on mobile.
        this.closeEmbedDialog();
        void this.ctx.unifiedSettings?.open('embeds');
      });
      actions.appendChild(manageButton);
    }

    const copyButton = document.createElement('button');
    copyButton.className = 'embed-copy-btn';
    copyButton.type = 'button';
    copyButton.textContent = 'Copy snippet';
    copyButton.addEventListener('click', async () => {
      try {
        await this.copyToClipboard(options.snippet);
        copyButton.textContent = 'Copied!';
      } catch (error) {
        console.warn('Failed to copy embed snippet:', error);
        copyButton.textContent = 'Copy failed';
      }
    });
    actions.appendChild(copyButton);

    section.append(label, detail, textarea, actions);
    return section;
  }

  private closeEmbedDialog(): void {
    document.getElementById('embedModalOverlay')?.remove();
    if (this.boundEmbedModalKeydownHandler) {
      document.removeEventListener('keydown', this.boundEmbedModalKeydownHandler);
      this.boundEmbedModalKeydownHandler = null;
    }
  }

  private async copyToClipboard(text: string): Promise<void> {
    const copied = await copyText(text);
    if (!copied) throw new Error('Copy failed');
  }

  private platformLabel(p: Platform): string {
    switch (p) {
      case 'macos-arm64': return '\uF8FF Silicon';
      case 'macos-x64': return '\uF8FF Intel';
      case 'macos': return '\uF8FF macOS';
      case 'windows': return 'Windows';
      case 'linux': return 'Linux';
      default: return t('header.downloadApp');
    }
  }

  private initDownloadDropdown(): void {
    const btn = document.getElementById('downloadBtn');
    const dropdown = document.getElementById('downloadDropdown');
    const label = document.getElementById('downloadBtnLabel');
    if (!btn || !dropdown) return;

    const platform = detectPlatform();
    if (label) label.textContent = this.platformLabel(platform);

    const primary = buttonsForPlatform(platform);
    const all = allButtons();
    const others = all.filter(b => !primary.some(p => p.href === b.href));

    const renderDropdown = () => {
      const primaryHtml = primary.map(b =>
        `<a class="dl-dd-btn ${b.cls} primary" href="${b.href}">${b.label}</a>`
      ).join('');
      const othersHtml = others.map(b =>
        `<a class="dl-dd-btn ${b.cls}" href="${b.href}">${b.label}</a>`
      ).join('');

      setTrustedHtml(dropdown, trustedHtml(`
        <div class="dl-dd-tagline">${t('modals.downloadBanner.description')}</div>
        <div class="dl-dd-buttons">${primaryHtml}</div>
        ${others.length ? `<button class="dl-dd-toggle" id="dlDdToggle">${t('modals.downloadBanner.showAllPlatforms')}</button>
        <div class="dl-dd-others" id="dlDdOthers">${othersHtml}</div>` : ''}
      `, "legacy direct innerHTML migration"));

      dropdown.querySelectorAll<HTMLAnchorElement>('.dl-dd-btn').forEach(a => {
        a.addEventListener('click', (e) => {
          e.preventDefault();
          const plat = new URLSearchParams(a.search).get('platform') || 'unknown';
          trackDownloadClicked(plat);
          window.open(a.href, '_blank', 'noopener,noreferrer');
          dropdown.classList.remove('open');
        });
      });

      const toggle = dropdown.querySelector('#dlDdToggle');
      const othersEl = dropdown.querySelector('#dlDdOthers') as HTMLElement | null;
      if (toggle && othersEl) {
        toggle.addEventListener('click', () => {
          const showing = othersEl.classList.toggle('show');
          toggle.textContent = showing
            ? t('modals.downloadBanner.showLess')
            : t('modals.downloadBanner.showAllPlatforms');
        });
      }
    };

    renderDropdown();

    // Keep the trigger's aria-expanded in sync however the dropdown closes
    // (toggle click, outside click, Escape).
    btn.setAttribute('aria-haspopup', 'true');
    btn.setAttribute('aria-expanded', 'false');
    const syncExpanded = () => btn.setAttribute('aria-expanded', String(dropdown.classList.contains('open')));

    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      dropdown.classList.toggle('open');
      syncExpanded();
    });

    this.boundDropdownClickHandler = (e: MouseEvent) => {
      if (!dropdown.contains(e.target as Node) && !btn.contains(e.target as Node)) {
        dropdown.classList.remove('open');
        syncExpanded();
      }
    };
    document.addEventListener('click', this.boundDropdownClickHandler);

    this.boundDropdownKeydownHandler = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        dropdown.classList.remove('open');
        syncExpanded();
      }
    };
    document.addEventListener('keydown', this.boundDropdownKeydownHandler);
  }

  private initFooterDownload(): void {
    const mount = document.getElementById('footerDownloadMount');
    if (!mount) return;
    const platform = detectPlatform();
    const primary = buttonsForPlatform(platform);
    const btn = primary[0];
    if (!btn) return;
    const a = document.createElement('a');
    a.href = btn.href;
    a.textContent = t('header.downloadApp');
    a.className = 'site-footer-download-link';
    a.target = '_blank';
    a.rel = 'noopener';
    a.addEventListener('click', (e) => {
      e.preventDefault();
      const plat = new URLSearchParams(a.search).get('platform') || 'unknown';
      trackDownloadClicked(plat);
      window.open(btn.href, '_blank', 'noopener,noreferrer');
    });
    mount.replaceWith(a);
  }

  private setCopyLinkFeedback(button: HTMLElement | null, message: string): void {
    if (!button) return;
    const originalText = button.textContent ?? '';
    button.textContent = message;
    button.classList.add('copied');
    window.setTimeout(() => {
      button.textContent = originalText;
      button.classList.remove('copied');
    }, 1500);
  }

  private getFullscreenDocument(): Document & {
    webkitFullscreenElement?: Element | null;
    webkitExitFullscreen?: () => Promise<void> | void;
  } {
    return document as Document & {
      webkitFullscreenElement?: Element | null;
      webkitExitFullscreen?: () => Promise<void> | void;
    };
  }

  private syncMapAfterLayoutChange(delayMs = 320): void {
    const sync = () => {
      this.ctx.map?.setIsResizing(false);
      this.ctx.map?.resize();
    };

    requestAnimationFrame(sync);
    window.setTimeout(sync, delayMs);
  }

  private async exitFullscreenForNavigation(): Promise<void> {
    const fullscreenDocument = this.getFullscreenDocument();
    if (!fullscreenDocument.fullscreenElement && !fullscreenDocument.webkitFullscreenElement) return;
    try {
      if (typeof fullscreenDocument.exitFullscreen === 'function') {
        await fullscreenDocument.exitFullscreen();
        return;
      }
      await fullscreenDocument.webkitExitFullscreen?.();
    } catch { /* proceed with navigation regardless */ }
  }

  private async navigateToVariant(
    variant: string,
    options: { href?: string; isLocalDev: boolean },
  ): Promise<'reload' | 'assign' | 'blocked'> {
    trackVariantSwitch(SITE_VARIANT, variant);
    await this.exitFullscreenForNavigation();

    if (this.ctx.isDesktopApp || options.isLocalDev) {
      if (stageVariantSelection(SITE_VARIANT, variant, writeStorageValue)) {
        window.history.replaceState(
          window.history.state,
          '',
          withoutVariantScopedUrlState(window.location.href),
        );
        window.location.reload();
        return 'reload';
      }
      return 'blocked';
    }

    const target = options.href || VARIANT_META[variant]?.url;
    if (!target) return 'blocked';
    try {
      const parsed = new URL(target, window.location.href);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return 'blocked';
      window.location.href = parsed.toString();
      return 'assign';
    } catch {
      return 'blocked';
    }
  }

  public async navigateToVisibleVariant(
    variant: string,
  ): Promise<'none' | 'reload' | 'assign' | 'blocked' | 'unavailable'> {
    if (variant === SITE_VARIANT) return 'none';
    const link = this.ctx.container.querySelector<HTMLAnchorElement>(
      `.variant-option[data-variant="${variant}"]`,
    );
    if (!link) return 'unavailable';
    const isLocalDev = location.hostname === 'localhost' || location.hostname === '127.0.0.1';
    return this.navigateToVariant(variant, {
      href: link.href,
      isLocalDev,
    });
  }

  toggleFullscreen(): void {
    const fullscreenDocument = this.getFullscreenDocument();
    if (fullscreenDocument.fullscreenElement || fullscreenDocument.webkitFullscreenElement) {
      try {
        const exitResult = typeof fullscreenDocument.exitFullscreen === 'function'
          ? fullscreenDocument.exitFullscreen()
          : fullscreenDocument.webkitExitFullscreen?.();
        void Promise.resolve(exitResult).catch(() => { });
      } catch { }
    } else {
      const el = document.documentElement as HTMLElement & { webkitRequestFullscreen?: () => void };
      if (el.requestFullscreen) {
        try { void el.requestFullscreen()?.catch(() => { }); } catch { }
      } else if (el.webkitRequestFullscreen) {
        try { el.webkitRequestFullscreen(); } catch { }
      }
    }
  }

  startHeaderClock(): void {
    const el = document.getElementById('headerClock');
    if (!el) return;
    const format = headerClockFormatter(getCurrentLanguage(), getLocale());
    const tick = () => {
      el.textContent = format(new Date());
    };
    tick();
    this.clockIntervalId = setInterval(tick, 1000);
  }

  setupStatusPanel(): void {
    void import('@/components/StatusPanel')
      .then(({ StatusPanel }) => {
        if (this.ctx.isDestroyed) return;
        this.ctx.statusPanel = new StatusPanel();
        // A digest that landed before this chunk loaded reported to nobody.
        if (this.ctx.digestCoverage) this.ctx.statusPanel.updateDigestCoverage(this.ctx.digestCoverage);
      })
      .catch((err) => {
        console.error('[status-panel] failed to lazy-load StatusPanel', err);
      });
  }

  setupPizzIntIndicator(): void {
    if (SITE_VARIANT !== 'full') return;

    void import('@/components/PizzIntIndicator')
      .then(({ PizzIntIndicator }) => {
        if (this.ctx.isDestroyed) return;
        this.ctx.pizzintIndicator = new PizzIntIndicator();
        const headerLeft = this.ctx.container.querySelector('.header-left');
        if (headerLeft) {
          headerLeft.appendChild(this.ctx.pizzintIndicator.getElement());
        }
        // Replay any PizzINT reading that completed before the indicator chunk loaded.
        const latest = this.ctx.pizzintLatest;
        if (latest?.kind === 'data') {
          this.ctx.pizzintIndicator.show();
          this.ctx.pizzintIndicator.updateStatus(latest.status);
          this.ctx.pizzintIndicator.updateTensions(latest.tensions);
        } else if (latest?.kind === 'error') {
          this.ctx.pizzintIndicator.hide();
        }
      })
      .catch((err) => {
        console.warn('[PizzIntIndicator] Failed to load:', err);
      });
  }

  setupLlmStatusIndicator(): void {
    if (!isDesktopRuntime()) return;
    void import('@/components/LlmStatusIndicator')
      .then(({ LlmStatusIndicator }) => {
        if (this.ctx.isDestroyed) return;
        this.ctx.llmStatusIndicator = new LlmStatusIndicator();
        const headerRight = this.ctx.container.querySelector('.header-right');
        if (headerRight) {
          headerRight.appendChild(this.ctx.llmStatusIndicator.getElement());
        }
      })
      .catch((err) => {
        console.warn('[LlmStatusIndicator] Failed to load:', err);
      });
  }

  setupExportPanel(): void {
    const getExportData = () => {
      const allCards = this.ctx.correlationEngine?.getAllCards() ?? [];
      const disabledCount = this.ctx.disabledSources.size;
      return {
        meta: {
          exportedAt: new Date().toISOString(),
          note: disabledCount > 0
            ? `Export reflects currently enabled sources only. ${disabledCount} source(s) are disabled and not included.`
            : 'Export reflects all active sources.',
        },
        timestamp: Date.now(),
        news: this.ctx.allNews,
        newsClusters: this.ctx.latestClusters.length > 0 ? this.ctx.latestClusters : undefined,
        newsByCategory: this.ctx.newsByCategory,
        markets: this.ctx.latestMarkets,
        predictions: this.ctx.latestPredictions,
        intelligence: this.ctx.intelligenceCache,
        cyberThreats: this.ctx.cyberThreatsCache ?? undefined,
        gpsJamming: getCachedGpsInterference() ?? undefined,
        convergenceCards: allCards.map(({ assessment: _a, ...card }) => card),
        monitors: this.ctx.monitors.length > 0 ? this.ctx.monitors : undefined,
      };
    };

    const attachExportPanel = (panel: NonNullable<AppContext['exportPanel']>): void => {
      const el = panel.getElement();
      if (el.parentElement) return;
      const headerRight = this.ctx.container.querySelector('.header-right');
      if (headerRight) {
        headerRight.insertBefore(el, headerRight.firstChild);
      }
    };

    let currentExportFormats: readonly DataExportFormat[] = [];

    const ensureExportPanel = (): Promise<NonNullable<AppContext['exportPanel']>> => {
      if (this.ctx.exportPanel) {
        this.ctx.exportPanel.setAvailableFormats(currentExportFormats);
        attachExportPanel(this.ctx.exportPanel);
        return Promise.resolve(this.ctx.exportPanel);
      }
      if (this.exportPanelLoad) return this.exportPanelLoad;

      this.exportPanelLoad = import('@/utils/export')
        .then(({ ExportPanel }) => {
          if (this.ctx.isDestroyed) {
            throw new Error('EventHandlerManager destroyed before export panel loaded');
          }
          const panel = new ExportPanel(getExportData, currentExportFormats);
          this.ctx.exportPanel = panel;
          attachExportPanel(panel);
          return panel;
        })
        .catch((err) => {
          this.exportPanelLoad = null;
          throw err;
        });

      return this.exportPanelLoad;
    };

    // --- Data-export gate (plan 2026-07-25-001, U5) -------------------------
    // Replaces the old Clerk-role check plus display:none toggle. The `role`
    // field is written by nothing in our webhook pipeline, so that check hid
    // the export button from every paying subscriber. The control is now
    // visible to everyone and only its MENU changes: format rows when
    // entitled, a single locked row (reason + CTA) otherwise.
    let lockedControl: ExportGateControl | null = null;
    let lockedReason: PanelGateReason | null = null;
    let isUnlocked = false;

    // Created up front and empty: an aria-live region only announces content
    // injected AFTER it is in the accessibility tree.
    const liveRegion = h('span', { className: 'wm-visually-hidden', role: 'status' });
    liveRegion.setAttribute('aria-live', 'polite');
    const initialHeaderRight = this.ctx.container.querySelector('.header-right');
    initialHeaderRight?.appendChild(liveRegion);

    const removeLockedControl = (): void => {
      lockedControl?.destroy();
      lockedControl = null;
      lockedReason = null;
    };

    const showLocked = (reason: PanelGateReason): void => {
      isUnlocked = false;
      const panelEl = this.ctx.exportPanel?.getElement();
      if (panelEl) panelEl.style.display = 'none';
      lockedReason = reason;
      if (lockedControl) {
        lockedControl.update(reason);
        return;
      }
      lockedControl = new ExportGateControl({
        reason,
        onOpen: () => trackGateHit('export'),
        onAction: () => {
          if (lockedReason === null) return;
          resolveGateAction(lockedReason, { openAuthModal: () => this.ctx.authModal?.open() })();
        },
      });
      const headerRight = this.ctx.container.querySelector('.header-right');
      headerRight?.insertBefore(lockedControl.getElement(), headerRight.firstChild);
    };

    const unlock = (formats: readonly DataExportFormat[]): void => {
      currentExportFormats = formats;
      const wasLocked = lockedControl !== null;
      // Change-detection guard: gating re-fires on every auth AND entitlement
      // emission, most with an unchanged verdict — skip the re-import/DOM
      // write when already unlocked (same pattern as Panel.showGatedCta's
      // repeat-verdict skip).
      if (!wasLocked && isUnlocked) {
        this.ctx.exportPanel?.setAvailableFormats(currentExportFormats);
        return;
      }
      isUnlocked = true;
      removeLockedControl();
      void ensureExportPanel()
        .then((panel) => {
          if (this.ctx.isDestroyed) return;
          // The verdict can flip back while the chunk is in flight (sign-out
          // mid-load); the locked control winning is the safe resolution.
          if (lockedControl) {
            panel.getElement().style.display = 'none';
            return;
          }
          panel.setAvailableFormats(currentExportFormats);
          panel.getElement().style.display = '';
          if (wasLocked) liveRegion.textContent = t('components.exportGate.unlockedAnnouncement');
        })
        .catch((err) => {
          // Allow the next emission to retry the import — the guard above
          // must not latch an unlocked state the chunk never delivered.
          isUnlocked = false;
          console.warn('[export-panel] Failed to lazy-load ExportPanel:', err);
        });
    };
    const applyGate = (): void => {
      if (this.ctx.isDestroyed) return;
      const authState = getAuthState();
      const verdict = evaluateExportGate(authState);
      if (verdict.locked) {
        showLocked(exportLockToGateReason(verdict.reason));
        return;
      }
      // Only a would-be-locked user pays for the catalog probe; the gate stays
      // inactive (export available) until it proves Pro Business is
      // purchasable, so the takeaway and the tier flip together (R10).
      if (verdict.pendingActivation) {
        void primeExportGateActivation().then((active) => {
          if (active) applyGate();
        });
      }
      unlock(evaluateAvailableExportFormats(authState));
    };

    applyGate();
    // BOTH subscriptions: auth alone misses the entitlement snapshot landing
    // after sign-in (documented at src/app/panel-layout.ts:2470-2485), which is
    // exactly the post-checkout unlock path.
    this.proGateUnsubscribers.push(subscribeAuthState(() => applyGate()));
    this.proGateUnsubscribers.push(onEntitlementChange(() => applyGate()));
    this.proGateUnsubscribers.push(() => {
      removeLockedControl();
      liveRegion.remove();
    });
  }

  setupUnifiedSettings(): void {
    this.ctx.unifiedSettings = new LazyUnifiedSettings({
      getPanelSettings: () => this.ctx.panelSettings,
      savePanelSettings: (panels: Record<string, PanelConfig>) => {
        let enabledChangedCount = 0;
        Object.entries(panels).forEach(([key, nextConfig]) => {
          const current = this.ctx.panelSettings[key];
          if (!current) {
            this.ctx.panelSettings[key] = { ...nextConfig };
            const defaultEnabled =
              Boolean(ALL_PANELS[key])
              && isPanelInVariantDefaults(key)
              && getEffectivePanelConfig(key, SITE_VARIANT).enabled;
            if (nextConfig.enabled !== defaultEnabled) {
              trackPanelToggled(key, nextConfig.enabled);
              enabledChangedCount += 1;
            }
            return;
          }
          const enabledChanged = current.enabled !== nextConfig.enabled;
          if (enabledChanged) {
            trackPanelToggled(key, nextConfig.enabled);
            enabledChangedCount += 1;
          }
          Object.assign(current, nextConfig);
          if (nextConfig.fontScale === undefined) delete current.fontScale;
          // Object.assign cannot DELETE a key, so a stale gate marker would
          // survive a settings-driven toggle. Re-apply through the owner helper.
          if (enabledChanged) userSetPanelEnabled(current, nextConfig.enabled);
        });
        this.savePanelsForUser();
        this.applyPanelSettings();
        this.callbacks.updateSearchIndex();
        for (let i = 0; i < enabledChangedCount; i += 1) {
          this.maybeShowWorkspaceSavePill('toggle');
        }
      },
      getDisabledSources: () => this.ctx.disabledSources,
      toggleSource: (name: string) => {
        const reenabling = this.ctx.disabledSources.has(name);
        if (reenabling && !isProUser()) {
          const allSources = this.getAllSourceNames();
          const currentlyEnabled = allSources.filter(n => !this.ctx.disabledSources.has(n)).length;
          if (currentlyEnabled + 1 > FREE_MAX_SOURCES) {
            showToast(t('modals.settingsWindow.freeSourceLimit', { max: String(FREE_MAX_SOURCES) }), 3000);
            return;
          }
        }
        if (reenabling) {
          this.ctx.disabledSources.delete(name);
        } else {
          this.ctx.disabledSources.add(name);
        }
        this.persistSourcePreferences([name]);
      },
      setSourcesEnabled: (names: string[], enabled: boolean) => {
        if (enabled && !isProUser()) {
          const allSources = this.getAllSourceNames();
          const currentlyEnabled = allSources.filter(n => !this.ctx.disabledSources.has(n)).length;
          const wouldEnable = names.filter(n => this.ctx.disabledSources.has(n) && allSources.includes(n)).length;
          if (currentlyEnabled + wouldEnable > FREE_MAX_SOURCES) {
            showToast(t('modals.settingsWindow.freeSourceLimit', { max: String(FREE_MAX_SOURCES) }), 3000);
            return;
          }
        }
        for (const name of names) {
          if (enabled) this.ctx.disabledSources.delete(name);
          else this.ctx.disabledSources.add(name);
        }
        this.persistSourcePreferences(names);
      },
      getAllSourceNames: () => this.getAllSourceNames(),
      // Sources are applied to ctx.disabledSources on click, but DataLoader
      // only re-reads that set when a load runs — so before this, a source
      // toggle first showed up at RefreshScheduler's `news` tick,
      // the next REFRESH_INTERVALS.feeds tick, or on reload (#6380).
      //
      // No invalidateNewsHydration() here, deliberately: DataLoader's news gate
      // keys its work-list signature on ctx.disabledSources
      // (data-loader.ts shouldHydrateNews / newsWorkListSignature), so a real
      // change re-arms the load on its own. Dropping the signature as well
      // would ALSO refetch when the net change is nil — the toggled-off-and-
      // back-on case UnifiedSettings already declines to report — and spending
      // a digest request on a work-list that did not move is precisely what the
      // #5376 budget guard exists to prevent.
      onSourcesChanged: () => { void this.callbacks.loadAllData(); },
      getLocalizedPanelName: (key: string, fallback: string) => this.getLocalizedPanelName(key, fallback),
      resetLayout: () => {
        const reset = resetMissionPresetState(
          this.ctx.panelSettings,
          this.getMissionDefaultLayers(),
          SITE_VARIANT,
        );
        for (const panel of Object.values(reset.panelSettings)) delete panel.fontScale;
        // First: the reload below would bring the old panels back without their order and sizes.
        if (!saveLivePanels(this.ctx, reset.panelSettings)) {
          this.reportPanelsNotSaved();
          return;
        }
        clearPanelSpans();
        clearPanelColSpans();
        this.ctx.panelSettings = reset.panelSettings;
        this.ctx.mapLayers = reset.mapLayers;
        saveToStorage(STORAGE_KEYS.mapLayers, reset.mapLayers);
        saveToStorage(STORAGE_KEYS.mapLayerGateOwnership, []);
        clearMissionPreset();
        // A refused save leaves another tab's order in these keys.
        if (!this.ctx.liveLayout?.isForeign()) {
          removeStorageValue(this.ctx.PANEL_ORDER_KEY);
          removeStorageValue(this.ctx.PANEL_ORDER_KEY + '-bottom');
          removeStorageValue(this.ctx.PANEL_ORDER_KEY + '-bottom-set');
        }
        removeStorageValue('map-height');
        removeStorageValue('map-height-mode');
        removeStorageValue('map-split-height');
        removeStorageValue('map-col-width');
        removeStorageValue('map-side');
        window.history.replaceState(null, '', withoutVariantScopedUrlState(window.location.href));
        window.location.reload();
      },
      isDesktopApp: this.ctx.isDesktopApp,
      onMapProviderChange: () => {
        this.ctx.map?.reloadBasemap();
      },
    });

    const mount = document.getElementById('unifiedSettingsMount');
    if (mount) {
      mount.appendChild(this.ctx.unifiedSettings.getButton());
    }

    const mobileBtn = document.getElementById('mobileSettingsBtn');
    if (mobileBtn) {
      mobileBtn.addEventListener('click', () => this.ctx.unifiedSettings?.open());
    }

    // U8 (degraded path) — listen for the deep-dive "Notify me about this
    // country" sub-action and open the notifications tab. Today the
    // event detail.country is informational only; when the alertRules
    // schema PR lands, the future PR will read it here and forward to
    // a pre-filled create-form open. See plan U8 R9 + the TODO inside
    // src/utils/notify-country-link.ts.
    //
    // Stored on a bound handler field so `destroy()` can remove it.
    // Same-document reinit (HMR, test harnesses, multiple App instances)
    // would otherwise accumulate anonymous listeners that retain the
    // stale AppContext closure — every click would fire all of them.
    this.boundNotifyForCountryHandler = (_e: Event) => {
      this.ctx.unifiedSettings?.open('notifications');
    };
    window.addEventListener(
      WM_OPEN_NOTIFICATIONS_FOR_COUNTRY,
      this.boundNotifyForCountryHandler,
    );
  }

  setupAuthWidget(): void {
    const modal = new AuthLauncher();
    this.ctx.authModal = modal;

    // The standalone gear remains available to every user. Signed-in users
    // also get explicit Settings and Plan & billing destinations inside the
    // avatar menu, keeping account and subscription actions in one place.
    const widget = new AuthHeaderWidget(
      () => modal.open(),
      () => this.ctx.unifiedSettings?.open(),
      () => this.ctx.unifiedSettings?.open('account'),
    );
    this.ctx.authHeaderWidget = widget;
    const mount = document.getElementById('authWidgetMount');
    if (mount) {
      mount.appendChild(widget.getElement());
    }

    this.mobilePrimaryNav.setupAuth(modal);
  }

  setupPlaybackControl(): void {
    // Always create — show/hide reactively via auth state subscription below.
    this.ctx.playbackControl = new PlaybackControl();
    this.ctx.playbackControl.onSnapshot((snapshot) => {
      if (snapshot) {
        this.ctx.isPlaybackMode = true;
        this.restoreSnapshot(snapshot);
      } else {
        this.ctx.isPlaybackMode = false;
        void this.callbacks.loadAllData();
      }
    });

    const el = this.ctx.playbackControl.getElement();
    const headerRight = this.ctx.container.querySelector('.header-right');
    if (headerRight) {
      headerRight.insertBefore(el, headerRight.firstChild);
    }

    // #5632: gate on the entitlement chain, NOT `user.role === 'pro'` — nothing
    // writes Clerk publicMetadata, so that field read 'free' for paying
    // subscribers and the control rendered for nobody.
    let gateHitTracked = false;
    const applyGate = (): void => {
      if (this.ctx.isDestroyed) return;
      const verdict = evaluatePlaybackGate(getAuthState());
      const visible = verdict === 'visible';
      el.style.display = visible ? '' : 'none';
      // Losing access mid-replay must also LEAVE playback. `display: none`
      // alone strands the dashboard on historical data — the "Live" button is
      // inside the element we just hid. No-ops unless playback is active.
      if (!visible) this.ctx.playbackControl?.exitPlayback();
      // Affirmative denials only, once per session. 'pending' also hides, but
      // counting it would tick the funnel on every page load — including for
      // subscribers whose control appears a moment later.
      if (verdict === 'denied' && !gateHitTracked) {
        gateHitTracked = true;
        trackGateHit('playback');
      }
    };
    applyGate();
    // BOTH subscriptions, same as setupExportPanel above: the Convex
    // entitlement watcher (services/entitlements.ts) is a separate emitter from
    // Clerk's, so an auth-only subscription never re-runs when a snapshot lands
    // after sign-in — exactly the post-checkout unlock path.
    this.proGateUnsubscribers.push(subscribeAuthState(() => applyGate()));
    this.proGateUnsubscribers.push(onEntitlementChange(() => applyGate()));
  }

  setupSnapshotSaving(): void {
    const saveCurrentSnapshot = async () => {
      if (this.ctx.isPlaybackMode || this.ctx.isDestroyed) return;

      const marketPrices: Record<string, number> = {};
      this.ctx.latestMarkets.forEach(m => {
        if (m.price !== null) marketPrices[m.symbol] = m.price;
      });

      await saveSnapshot({
        timestamp: Date.now(),
        events: this.ctx.latestClusters,
        marketPrices,
        predictions: this.ctx.latestPredictions.map(p => ({
          title: p.title,
          yesPrice: p.yesPrice
        })),
        hotspotLevels: this.ctx.map?.getHotspotLevels() ?? {}
      });
    };

    void saveCurrentSnapshot().catch((e) => console.warn('[Snapshot] save failed:', e));
    this.snapshotIntervalId = setInterval(() => void saveCurrentSnapshot().catch((e) => console.warn('[Snapshot] save failed:', e)), 15 * 60 * 1000);
  }

  restoreSnapshot(snapshot: DashboardSnapshot): void {
    // Replay parks every news panel on a loading state and never refills it —
    // leaving playback calls loadAllData() to do that. Its news task is skipped
    // when the category set is unchanged (#5376), which replay does not touch,
    // so drop the record here and the exit reload happens.
    this.callbacks.invalidateNewsHydration();
    for (const panel of Object.values(this.ctx.newsPanels)) {
      panel.showLoading();
    }

    const events = snapshot.events as ClusteredEvent[];
    this.ctx.latestClusters = events;

    const predictions = snapshot.predictions.map((p, i) => ({
      id: `snap-${i}`,
      title: p.title,
      yesPrice: p.yesPrice,
      noPrice: 100 - p.yesPrice,
      volume24h: 0,
      liquidity: 0,
    }));
    this.ctx.latestPredictions = predictions;
    (this.ctx.panels.polymarket as PredictionPanel | undefined)?.renderPredictions(predictions);

    this.ctx.map?.setHotspotLevels(snapshot.hotspotLevels);
  }

  setupMapLayerHandlers(): void {
    this.ctx.map?.setOnLayerChange((layer, enabled, source) => {
      this.applyMapLayerChange(layer, enabled, source);
    });

    // Forward live aircraft positions from map to AirlineIntelPanel + cache + search index
    this.ctx.map?.setOnAircraftPositionsUpdate((positions) => {
      this.ctx.intelligenceCache.aircraftPositions = positions;
      const airlineIntel = this.ctx.panels['airline-intel'] as AirlineIntelPanel | undefined;
      airlineIntel?.updateLivePositions(positions);
      const military = this.ctx.intelligenceCache.military?.flights ?? [];
      this.callbacks.updateFlightSource?.(positions, military);
    });
  }

  setupPanelViewTracking(): void {
    this.panelViewObserver?.disconnect();
    this.panelViewMutationObserver?.disconnect();
    const viewedPanels = new Set<string>();
    const observer = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting && entry.intersectionRatio >= 0.3) {
          const id = (entry.target as HTMLElement).dataset.panel;
          if (id && !viewedPanels.has(id)) {
            if (isAgentPanelViewSuppressed(id)) continue;
            viewedPanels.add(id);
            trackPanelView(id);
          }
        }
      }
    }, { threshold: 0.3 });
    this.panelViewObserver = observer;

    const grid = document.getElementById('panelsGrid');
    if (grid) {
      const observeGridPanels = () => {
        for (const child of Array.from(grid.children)) {
          if ((child as HTMLElement).dataset.panel) {
            observer.observe(child);
          }
        }
      };
      observeGridPanels();
      // Panels mounted after boot (mission apply, add-panel, tab switch) must
      // join the funnel denominator too; observe() is idempotent, so a bulk
      // re-scan per childList change is cheap and cannot double-count.
      const lateMounts = new MutationObserver(() => observeGridPanels());
      lateMounts.observe(grid, { childList: true });
      this.panelViewMutationObserver = lateMounts;
    }
  }

  shouldShowIntelligenceNotifications(): boolean {
    return !this.ctx.isMobile && !!this.ctx.findingsBadge?.isPopupEnabled();
  }

  setupMapResize(): void {
    const mapSection = document.getElementById('mapSection');
    const mapContainer = document.getElementById('mapContainer');
    const resizeHandle = document.getElementById('mapResizeHandle');
    if (!mapSection || !resizeHandle || !mapContainer) return;

    const isSplit = () => isSplitLayoutViewport(window);
    // Split mode sizes #mapContainer, stacked mode sizes #mapSection — two
    // different elements, so each mode keeps its own storage key (#6417).
    const getHeightKey = () => (isSplit() ? 'map-split-height' : 'map-height');
    const saveHeight = (key: string, value: string) => {
      // New stacked edits must never be mistaken for pre-split-key preferences.
      if (key === 'map-height') writeStorageValue('map-height-mode', 'stacked');
      writeStorageValue(key, value);
    };
    const readSavedHeight = (): { value: string | null; sourceKey: string } => {
      const key = getHeightKey();
      const value = readStorageValue(key);
      // Before the keys were mode-scoped both modes overwrote 'map-height';
      // fall back to it so existing split-mode users keep their height. The
      // restore below completes the migration by writing the split key.
      const canUseLegacySplitHeight = this.ctx.isDesktopApp
        || window.innerWidth >= LEGACY_WEB_SPLIT_LAYOUT_MIN_WIDTH;
      if (value === null && isSplit() && canUseLegacySplitHeight
        && readStorageValue('map-height-mode') !== 'stacked') {
        return { value: readStorageValue('map-height'), sourceKey: 'map-height' };
      }
      return { value, sourceKey: key };
    };
    const getMinHeight = () => (isSplit() ? 280 : 350);
    const getMaxHeight = () => {
      if (!isSplit()) return Math.max(getMinHeight(), window.innerHeight - 150);

      const bottomGrid = document.getElementById('mapBottomGrid');
      const isEmpty = !bottomGrid || bottomGrid.children.length === 0;
      const headerHeight = 60;
      const totalAvailable = window.innerHeight - headerHeight;

      if (isEmpty) {
        return totalAvailable - 25;
      } else {
        return totalAvailable - 300;
      }
    };

    const getTarget = () => (isSplit() ? mapContainer : mapSection);
    const getCurrentHeight = () => {
      const target = getTarget();
      const inlineHeight = Number.parseFloat(target.style.height);
      return Number.isFinite(inlineHeight) ? inlineHeight : target.offsetHeight;
    };
    const syncHeightSeparatorAria = () => {
      const target = getTarget();
      const minHeight = getMinHeight();
      const maxHeight = getMaxHeight();
      const currentHeight = Math.max(minHeight, Math.min(getCurrentHeight(), maxHeight));
      resizeHandle.setAttribute('aria-controls', target.id);
      resizeHandle.setAttribute('aria-valuemin', String(Math.round(minHeight)));
      resizeHandle.setAttribute('aria-valuemax', String(Math.round(maxHeight)));
      resizeHandle.setAttribute('aria-valuenow', String(Math.round(currentHeight)));
      resizeHandle.setAttribute('aria-valuetext', `${Math.round(currentHeight)} pixels`);
    };

    resizeHandle.tabIndex = 0;
    resizeHandle.setAttribute('role', 'separator');
    resizeHandle.setAttribute('aria-orientation', 'horizontal');
    resizeHandle.setAttribute('aria-label', t('components.panel.dragToResize'));

    const applySavedHeight = () => {
      const { value: savedHeight, sourceKey } = readSavedHeight();
      if (!savedHeight) return;
      const numeric = Number.parseInt(savedHeight, 10);
      if (Number.isFinite(numeric)) {
        const clamped = Math.max(getMinHeight(), Math.min(numeric, getMaxHeight()));
        if (isSplit()) {
          mapContainer.style.flex = 'none';
          mapContainer.style.height = `${clamped}px`;
        } else {
          mapSection.style.height = `${clamped}px`;
        }
        // Persist when the value was clamped, or when it came from the
        // legacy shared key — writing the mode key completes the migration
        // so stacked-mode edits stop steering split restores.
        if (clamped !== numeric || sourceKey !== getHeightKey()) {
          saveHeight(getHeightKey(), `${clamped}px`);
        }
      } else {
        removeStorageValue(sourceKey);
      }
    };
    applySavedHeight();
    syncHeightSeparatorAria();

    let isResizing = false;
    let startY = 0;
    let startHeight = 0;
    // Captured at mousedown so a viewport crossing the breakpoint mid-drag cannot
    // switch the resized element or the storage key under the drag.
    let dragTarget: HTMLElement | null = null;
    let dragKey = 'map-height';

    this.boundMapEndResizeHandler = () => {
      if (!isResizing) return;
      isResizing = false;
      this.ctx.map?.setIsResizing(false);
      this.ctx.map?.resize();
      mapSection.classList.remove('resizing');
      document.body.style.cursor = '';
      saveHeight(dragKey, (dragTarget ?? getTarget()).style.height);
      dragTarget = null;
      syncHeightSeparatorAria();
    };
    const endResize = this.boundMapEndResizeHandler;

    // Crossing the split threshold moves the height target between
    // #mapContainer (split) and #mapSection (stacked). Finish an active drag
    // before clearing the departing element so its captured key receives the
    // last numeric height, then restore the arriving mode's preference.
    this.mapSplitZoneListener = addResponsiveZoneListener(window, SPLIT_LAYOUT_MIN_WIDTH, () => {
      endResize();
      if (isSplit()) {
        mapSection.style.height = '';
      } else {
        mapContainer.style.height = '';
        mapContainer.style.flex = '';
      }
      applySavedHeight();
      syncHeightSeparatorAria();
      this.ctx.map?.resize();
    });

    resizeHandle.addEventListener('mousedown', (e) => {
      isResizing = true;
      startY = e.clientY;
      dragTarget = getTarget();
      dragKey = getHeightKey();
      startHeight = dragTarget.offsetHeight;
      this.ctx.map?.setIsResizing(true);
      mapSection.classList.add('resizing');
      document.body.style.cursor = 'ns-resize';
      e.preventDefault();
    });

    resizeHandle.addEventListener('dblclick', () => {
      const isWide = isSplit();
      const target = isWide ? mapContainer : mapSection;
      const heightKey = getHeightKey();

      const targetHeight = window.innerHeight * 0.5;
      const finalHeight = Math.max(getMinHeight(), Math.min(targetHeight, getMaxHeight()));

      this.ctx.map?.setIsResizing(true);
      target.classList.add('map-section-smooth');

      if (isWide) target.style.flex = 'none';
      target.style.height = `${finalHeight}px`;
      syncHeightSeparatorAria();

      let fired = false;
      const onEnd = () => {
        if (fired) return;
        fired = true;

        target.classList.remove('map-section-smooth');
        target.removeEventListener('transitionend', onEnd);
        saveHeight(heightKey, `${finalHeight}px`);
        this.ctx.map?.setIsResizing(false);
        this.ctx.map?.resize();
        syncHeightSeparatorAria();
      };

      target.addEventListener('transitionend', onEnd);
      this.ctx.map?.resize();
      setTimeout(onEnd, 500);
    });

    // Keyboard path (WAI-ARIA window-splitter): the drag strip is a focusable
    // separator; arrow keys step the height and persist like a finished drag.
    resizeHandle.addEventListener('keydown', (e: KeyboardEvent) => {
      const step = e.key === 'ArrowUp' ? -40 : e.key === 'ArrowDown' ? 40 : 0;
      if (step === 0) return;
      e.preventDefault();
      const target = getTarget();
      const newHeight = Math.max(getMinHeight(), Math.min(target.offsetHeight + step, getMaxHeight()));
      if (isSplit()) target.style.flex = 'none';
      target.style.height = `${newHeight}px`;
      this.ctx.map?.resize();
      saveHeight(getHeightKey(), `${newHeight}px`);
      syncHeightSeparatorAria();
    });

    this.boundMapResizeMoveHandler = (e: MouseEvent) => {
      if (!isResizing) return;
      const target = dragTarget ?? getTarget();

      const deltaY = e.clientY - startY;
      const newHeight = Math.max(getMinHeight(), Math.min(startHeight + deltaY, getMaxHeight()));

      if (target === mapContainer) target.style.flex = 'none';
      target.style.height = `${newHeight}px`;

      this.ctx.map?.resize();
      syncHeightSeparatorAria();
    };
    document.addEventListener('mousemove', this.boundMapResizeMoveHandler);

    document.addEventListener('mouseup', endResize);
    window.addEventListener('blur', endResize);
    this.boundMapResizeVisChangeHandler = () => {
      if (document.hidden) endResize();
    };
    document.addEventListener('visibilitychange', this.boundMapResizeVisChangeHandler);
  }

  setupMapWidthResize(): void {
    const mainContent = document.querySelector<HTMLElement>('.main-content');
    const widthHandle = document.getElementById('mapWidthResizeHandle');
    if (!mainContent || !widthHandle) return;

    const isMapRight = () => mainContent.classList.contains('map-right');
    const isRtl = () => getComputedStyle(mainContent).direction === 'rtl';
    // Under RTL the grid mirrors, so grid column 1 sits on the visual right:
    // drag and arrow-key directions must follow the VISUAL side, not the class.
    const isMapVisuallyRight = () => getVisualMapSide(isMapRight(), isRtl()) === 'right';
    const getCurrentWidthPercent = () => {
      const raw = mainContent.style.getPropertyValue('--map-col-width') || `${MAP_COL_DEFAULT_PERCENT}%`;
      return clampMapColWidthPercent(Number.parseFloat(raw), mainContent.offsetWidth);
    };
    // The centered header clock overlaps the action buttons in a narrow map
    // column; .map-col-narrow hides it (styles/main.css).
    const syncMapColNarrowState = () => {
      const mapSection = document.getElementById('mapSection');
      if (!mapSection) return;
      const sectionWidth = mapSection.offsetWidth;
      mapSection.classList.toggle('map-col-narrow', sectionWidth > 0 && sectionWidth < 360);
    };
    const syncWidthSeparatorAria = () => {
      const current = getCurrentWidthPercent();
      const { minPct, maxPct } = getMapColWidthBounds(mainContent.offsetWidth);
      const mapSection = document.getElementById('mapSection');
      if (mapSection) widthHandle.setAttribute('aria-controls', mapSection.id);
      widthHandle.setAttribute('aria-valuemin', String(Math.round(minPct)));
      widthHandle.setAttribute('aria-valuemax', String(Math.round(maxPct)));
      widthHandle.setAttribute('aria-valuenow', String(Math.round(current)));
      widthHandle.setAttribute('aria-valuetext', `${Math.round(current)}%`);
    };

    widthHandle.tabIndex = 0;
    widthHandle.setAttribute('role', 'separator');
    widthHandle.setAttribute('aria-orientation', 'vertical');
    widthHandle.setAttribute('aria-label', t('components.panel.dragToResize'));
    widthHandle.title = t('components.panel.dragToResize');

    // Re-derive the applied width from storage, clamped for the CURRENT
    // container: a 75% saved on an ultrawide would otherwise crush the
    // panels below their pixel floor in a narrow window. Storage keeps the
    // user's raw preference — only the applied CSS var is clamped — so the
    // wide value comes back when the window grows again.
    const applyStoredWidth = () => {
      const stored = readStorageValue('map-col-width') || mainContent.style.getPropertyValue('--map-col-width');
      if (stored) {
        const clamped = clampMapColWidthPercent(Number.parseFloat(stored), mainContent.offsetWidth);
        mainContent.style.setProperty('--map-col-width', `${clamped.toFixed(1)}%`);
      }
      syncMapColNarrowState();
      syncWidthSeparatorAria();
    };
    applyStoredWidth();

    let isResizing = false;
    let startX = 0;
    let startTotalWidth = 0;
    let startColPx = 0;
    // Captured at drag start so a mid-gesture side toggle cannot invert the
    // direction, and so a second input (mouse vs touch) cannot steal the drag.
    let dragSign = 1;
    let activeTouchId: number | null = null;
    let activeDragSource: 'mouse' | 'touch' | null = null;
    // Set only by applyDrag: a zero-movement press/tap must not persist the
    // container-clamped application back over the raw stored preference.
    let dragMoved = false;
    let dragStartPct = '';

    this.boundMapWidthEndResizeHandler = () => {
      activeTouchId = null;
      activeDragSource = null;
      if (!isResizing) return;
      isResizing = false;
      this.ctx.map?.setIsResizing(false);
      this.ctx.map?.resize();
      document.body.classList.remove('map-width-resizing');
      widthHandle.classList.remove('resizing');
      const current = mainContent.style.getPropertyValue('--map-col-width');
      if (current && dragMoved) {
        writeStorageValue('map-col-width', current);
        if (Number.parseFloat(current).toFixed(1) !== dragStartPct) trackLayoutCustomized('map-divider');
      }
      dragMoved = false;
      syncMapColNarrowState();
      syncWidthSeparatorAria();
    };

    const beginDrag = (clientX: number, source: 'mouse' | 'touch'): boolean => {
      if (isResizing) return false;
      isResizing = true;
      dragMoved = false;
      activeDragSource = source;
      startX = clientX;
      startTotalWidth = mainContent.offsetWidth;
      dragStartPct = getCurrentWidthPercent().toFixed(1);
      startColPx = startTotalWidth * (Number(dragStartPct) / 100);
      dragSign = isMapVisuallyRight() ? -1 : 1;
      this.ctx.map?.setIsResizing(true);
      document.body.classList.add('map-width-resizing');
      widthHandle.classList.add('resizing');
      return true;
    };
    // With the map visually on the right, moving the divider left grows it.
    const applyDrag = (clientX: number) => {
      const delta = (clientX - startX) * dragSign;
      const newPct = clampMapColWidthPercent(((startColPx + delta) / startTotalWidth) * 100, startTotalWidth);
      mainContent.style.setProperty('--map-col-width', `${newPct.toFixed(1)}%`);
      dragMoved = true;
      this.ctx.map?.resize();
      syncMapColNarrowState();
      syncWidthSeparatorAria();
    };

    widthHandle.addEventListener('mousedown', (e) => {
      if (beginDrag(e.clientX, 'mouse')) e.preventDefault();
    });

    widthHandle.addEventListener('touchstart', (e: TouchEvent) => {
      const touch = e.changedTouches[0];
      if (!touch || !beginDrag(touch.clientX, 'touch')) return;
      activeTouchId = touch.identifier;
      e.preventDefault();
    }, { passive: false });

    // Keyboard path, mirroring the height handle above. Arrows move the
    // DIVIDER, so ArrowRight shrinks a visually-right map.
    widthHandle.addEventListener('keydown', (e: KeyboardEvent) => {
      const arrow = e.key === 'ArrowLeft' ? -5 : e.key === 'ArrowRight' ? 5 : 0;
      if (arrow === 0) return;
      e.preventDefault();
      const step = isMapVisuallyRight() ? -arrow : arrow;
      const currentPct = getCurrentWidthPercent();
      const newPct = clampMapColWidthPercent(currentPct + step, mainContent.offsetWidth);
      const value = `${newPct.toFixed(1)}%`;
      mainContent.style.setProperty('--map-col-width', value);
      this.ctx.map?.resize();
      writeStorageValue('map-col-width', value);
      if (newPct.toFixed(1) !== currentPct.toFixed(1)) trackLayoutCustomized('map-divider');
      syncMapColNarrowState();
      syncWidthSeparatorAria();
    });

    this.boundMapWidthResizeMoveHandler = (e: MouseEvent) => {
      if (!isResizing || activeDragSource !== 'mouse') return;
      applyDrag(e.clientX);
    };
    this.boundMapWidthTouchMoveHandler = (e: TouchEvent) => {
      if (!isResizing || activeDragSource !== 'touch' || activeTouchId === null) return;
      const touch = Array.from(e.touches).find(t => t.identifier === activeTouchId);
      if (!touch) return;
      applyDrag(touch.clientX);
    };
    // Only the tracked finger ends a touch drag — another finger lifting
    // elsewhere on the page must not cut the resize short.
    this.boundMapWidthTouchEndHandler = (e: TouchEvent) => {
      if (activeDragSource !== 'touch' || activeTouchId === null) return;
      if (!Array.from(e.changedTouches).some(t => t.identifier === activeTouchId)) return;
      this.boundMapWidthEndResizeHandler?.();
    };
    this.boundMapWidthMouseUpHandler = () => {
      if (activeDragSource === 'mouse') this.boundMapWidthEndResizeHandler?.();
    };
    // Mirror the height handle: a hidden tab must not leave a drag latched.
    this.boundMapWidthVisChangeHandler = () => {
      if (document.hidden) this.boundMapWidthEndResizeHandler?.();
    };
    // Window resizes change the container the stored percentage resolves
    // against: re-clamp the applied width and refresh the narrow state.
    this.boundMapWidthWindowResizeHandler = debounce(() => {
      if (isResizing) return;
      applyStoredWidth();
    }, 150);

    document.addEventListener('mousemove', this.boundMapWidthResizeMoveHandler);
    document.addEventListener('mouseup', this.boundMapWidthMouseUpHandler);
    document.addEventListener('touchmove', this.boundMapWidthTouchMoveHandler);
    document.addEventListener('touchend', this.boundMapWidthTouchEndHandler);
    document.addEventListener('touchcancel', this.boundMapWidthTouchEndHandler);
    document.addEventListener('visibilitychange', this.boundMapWidthVisChangeHandler);
    window.addEventListener('resize', this.boundMapWidthWindowResizeHandler);
    window.addEventListener('blur', this.boundMapWidthEndResizeHandler);
  }

  setupMapSideToggle(): void {
    const mainContent = document.querySelector<HTMLElement>('.main-content');
    const sideBtn = document.getElementById('mapSideBtn');
    if (!mainContent || !sideBtn) return;

    const isRtl = () => getComputedStyle(mainContent).direction === 'rtl';
    const getVisualSide = () => getVisualMapSide(
      mainContent.classList.contains('map-right'),
      isRtl(),
    );
    const syncSideButton = () => {
      const visualSide = getVisualSide();
      const label = visualSide === 'right' ? 'Move map to the left side' : 'Move map to the right side';
      sideBtn.title = label;
      sideBtn.setAttribute('aria-label', label);
      sideBtn.classList.toggle('active', visualSide === 'right');
    };

    const storedSide = readStorageValue('map-side');
    if (storedSide === 'left' || storedSide === 'right') {
      mainContent.classList.toggle(
        'map-right',
        mapRightClassForVisualSide(storedSide as MapVisualSide, isRtl()),
      );
    }
    syncSideButton();

    sideBtn.addEventListener('click', () => {
      mainContent.classList.toggle('map-right');
      writeStorageValue('map-side', getVisualSide());
      syncSideButton();
      this.ctx.map?.resize();
    });
  }

  setupMapPin(): void {
    const mapSection = document.getElementById('mapSection');
    const pinBtn = document.getElementById('mapPinBtn');
    if (!mapSection || !pinBtn) return;

    const isPinned = readStorageValue('map-pinned') === 'true';
    if (isPinned) {
      mapSection.classList.add('pinned');
      pinBtn.classList.add('active');
    }

    pinBtn.addEventListener('click', () => {
      const nowPinned = mapSection.classList.toggle('pinned');
      pinBtn.classList.toggle('active', nowPinned);
      writeStorageValue('map-pinned', String(nowPinned));
    });

    this.setupMapFullscreen(mapSection);
    this.setupMapDimensionToggle();
  }

  private setupMapDimensionToggle(): void {
    const toggle = document.getElementById('mapDimensionToggle');
    if (!toggle) return;
    let latestSwitch = 0;
    toggle.querySelectorAll<HTMLButtonElement>('.map-dim-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const mode = btn.dataset.mode;
        if (!mode) return;
        const isGlobe = mode === 'globe';
        const alreadyGlobe = this.ctx.map?.isGlobeMode() ?? false;
        if (isGlobe === alreadyGlobe) return;
        const thisSwitch = ++latestSwitch;
        void applyVisibleMapDimension(this.ctx, isGlobe ? '3d' : '2d').then((result) => {
          if (thisSwitch !== latestSwitch || this.ctx.isDestroyed || !result.fellBack) return;
          showOpenFailure(result.fallbackError);
        });
      });
    });
  }

  private setupMapFullscreen(mapSection: HTMLElement): void {
    const btn = document.getElementById('mapFullscreenBtn');
    if (!btn) return;
    const expandSvg = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M8 3H5a2 2 0 0 0-2 2v3"/><path d="M21 8V5a2 2 0 0 0-2-2h-3"/><path d="M3 16v3a2 2 0 0 0 2 2h3"/><path d="M16 21h3a2 2 0 0 0 2-2v-3"/></svg>';
    const shrinkSvg = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M4 14h6v6"/><path d="M20 10h-6V4"/><path d="M14 10l7-7"/><path d="M3 21l7-7"/></svg>';
    let isFullscreen = false;

    const toggle = () => {
      isFullscreen = !isFullscreen;
      mapSection.classList.toggle('live-news-fullscreen', isFullscreen);
      document.body.classList.toggle('live-news-fullscreen-active', isFullscreen);
      document.body.classList.toggle('map-fullscreen-active', isFullscreen);
      setTrustedHtml(btn, trustedHtml(isFullscreen ? shrinkSvg : expandSvg, "legacy direct innerHTML migration"));
      btn.title = isFullscreen ? 'Exit fullscreen' : 'Fullscreen';
      this.mobilePrimaryNav.syncMapFullscreen(isFullscreen);
      this.syncMapAfterLayoutChange();
    };

    btn.addEventListener('click', toggle);
    this.exitMapFullscreen = () => {
      if (isFullscreen) toggle();
    };
    this.boundMapFullscreenEscHandler = (e: KeyboardEvent) => {
      // The orbital full view raises the map and owns Escape while it is open; it lowers the map itself on leaving.
      // Overlays opened over the fullscreen map close on the same Escape, so the map stays fullscreen.
      if (e.key !== 'Escape' || !isFullscreen || document.body.classList.contains('orbital-full-view')) return;
      if (document.querySelector('.map-context-menu, .imagery-evidence-sheet, .country-deep-dive.active, .layer-help-popup')) return;
      toggle();
    };
    document.addEventListener('keydown', this.boundMapFullscreenEscHandler);
  }

  getLocalizedPanelName(panelKey: string, fallback: string): string {
    return getPanelDisplayName(panelKey, fallback);
  }

  private persistSourcePreferences(names: Iterable<string>): void {
    const persistedGateOwned = new Set(
      loadFromStorage<string[]>(STORAGE_KEYS.sourceGateOwnership, []),
    );
    const pending = this.ctx.pendingSourcePreferences;
    const gateOwned = pending?.gateOwned ?? persistedGateOwned;
    const edits = new Map(pending?.edits);
    const editedNames = [...names];
    for (const name of editedNames) edits.set(name, this.ctx.disabledSources.has(name));
    const nextGateOwned = releaseSourceGateOwnership(gateOwned, editedNames);
    this.ctx.pendingSourcePreferences = {
      gateOwned: nextGateOwned,
      baselineGateOwned: pending?.baselineGateOwned ?? persistedGateOwned,
      fallbackDisabledSources: pending?.fallbackDisabledSources,
      edits,
      migrationMarkers: pending?.migrationMarkers ?? [],
    };
    if (!stringSetsEqual(persistedGateOwned, nextGateOwned)
      && !writeStorageValue(STORAGE_KEYS.sourceGateOwnership, JSON.stringify([...nextGateOwned]))) return;
    if (!saveToStorage(STORAGE_KEYS.disabledFeeds, [...this.ctx.disabledSources])) return;
    this.ctx.pendingSourcePreferences.baselineGateOwned = nextGateOwned;
    this.ctx.pendingSourcePreferences.fallbackDisabledSources = undefined;
    for (const marker of pending?.migrationMarkers ?? []) {
      if (!writeStorageValue(marker, 'done')) return;
    }
    this.ctx.pendingSourcePreferences = undefined;
  }

  getAllSourceNames(): string[] {
    const sources = new Set<string>();
    // Preset feeds + sources from any custom news panels the user added, so
    // the source manager stays in sync with what loadNews() actually fetches.
    const categories = resolveNewsCategories(FEEDS, CANONICAL_FEEDS, enabledNewsCategoryKeys(this.ctx.newsCategoryPanelKeys, this.ctx.panelSettings));
    categories.forEach(({ feeds }) => feeds.forEach(f => sources.add(f.name)));
    INTEL_SOURCES.forEach(f => sources.add(f.name));
    return Array.from(sources).sort((a, b) => a.localeCompare(b));
  }

  /**
   * Delegates to PanelLayoutManager, which owns panel visibility.
   *
   * This class used to carry its own copy of the toggle loop. That copy could
   * only re-toggle panels already present in `ctx.panels`, and since #4367 a
   * panel that boots disabled has no DOM node at all — just an unobserved,
   * shell-less entry in `deferredPanelMounts`. So every caller here that
   * ENABLES a panel (settings save, CMD+K add, undo-restore, mission preset,
   * cross-tab storage sync) silently did nothing until the next reload
   * re-ran createPanels(). The layout manager's version mounts the deferred
   * panel and refreshes the mobile panel nav.
   */
  applyPanelSettings(): void {
    this.callbacks.applyPanelSettings();
  }

  private maybeShowWorkspaceSavePill(kind: 'toggle' | 'mission-preset'): void {
    this.softWallController.maybeShowWorkspaceSavePill(kind);
  }
}

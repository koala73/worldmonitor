import {
  isChunkReloadSpent,
  readChunkModule,
  reloadIfServerAnswers,
  restoreFailedStylesheets,
  serverAnswers,
} from '@/bootstrap/chunk-reload';
import { fillDeferredHeadlines } from '@/bootstrap/shell-headlines';
import { reportOpenFailure } from '@/services/open-failure';
import { FIRST_HEADLINES_CATEGORY, primedFirstHeadlines } from '@/services/first-headlines-prefetch';
import { whenDashboardStylesReady } from '@/bootstrap/dashboard-styles';
import { launchWidgetBuilder, type WidgetBuilderLaunchOutcome } from '@/app/widget-builder-launch';
import { clearTelegramIntelCache } from '@/services/telegram-intel-generation';
import { subscribeRuntimeConfig } from '@/services/runtime-config';
import type { AppContext, AppModule } from '@/app/app-context';
import type { LoadAllDataTrigger } from '@/app/viewport-hydration-ledger';
import { CORRELATION_DOMAINS } from '@/types/correlation';
import type { CorrelationPanel } from '@/components/CorrelationPanel';
import { normalizeExclusiveChoropleths } from '@/components/exclusive-choropleths';
import { replayPendingCalls, clearAllPendingCalls } from '@/app/pending-panel-data';
import { hasPanelSettingEntry, newsPanelKeyForCategory, newsPanelKeyLookupsFor } from '@/app/news-panel-keys';
import {
  createDeferredPanelShell,
  getDeferredPanelShellFootprint as resolveDeferredPanelShellFootprint,
  shouldDeferInitialPanelMount,
  type DeferredPanelShellFootprint,
} from '@/app/panel-mount-deferral';
import {
  SPLIT_LAYOUT_MIN_WIDTH,
  isSplitLayoutViewport,
  clampMapColWidthPercent,
  mapRightClassForVisualSide,
  type MapVisualSide,
} from '@/app/split-layout';
import {
  addResponsiveZoneListener,
  removeResponsiveZoneListener,
  type ResponsiveZoneListener,
} from '@/app/responsive-zone-listener';
import { getLoadedAlertsNearLocation } from '@/services/geo-convergence-lazy';
import { effectivePubDateMs } from '@/services/feed-date';
import type { ClusteredEvent, MapLayers, NewsItem, PanelConfig } from '@/types';
import type { RelatedAsset } from '@/types';
import type { TheaterPostureSummary } from '@/services/military-surge';
import type { NewsPanel } from '@/components/NewsPanel';
import type { AviationCommandBar } from '@/components/AviationCommandBar';
import { MobilePanelNav } from '@/components/MobilePanelNav';
import type { AnalystFloatingHud, AnalystPanelHandle } from '@/components/AnalystFloatingHud';
import { debounce, loadFromStorage, saveToStorage } from '@/utils';
import { escapeHtml } from '@/utils/sanitize';
import { renderExpandIconSvg } from '@/utils/ui-icons';
import { TIME_RANGE_MS } from '@/utils/time-range';
import {
  DASHBOARD_EXTERNAL_SITE_LINKS,
  resolveDashboardSiteOrigin,
} from '@/config/dashboard-reference-links';
import { dashboardReferenceAnchorsHtml } from '@/utils/dashboard-site-links';
import { safeStorageGet } from '@/utils/safe-storage';
import { LIVE_LAYOUT_TAB_KEY } from '@/utils/sync-keys';
import {
  STORAGE_KEYS,
  SITE_VARIANT,
  ALL_PANELS,
  VARIANT_DEFAULTS,
  isPanelInVariantDefaults,
  getEffectivePanelConfig,
  isPanelEntitled,
  countAvailableHiddenPanels,
  enforceFreePanelLimit,
} from '@/config';
import { CANONICAL_FEEDS_META as CANONICAL_FEEDS, FEEDS_META as FEEDS } from '@/config/feeds-meta';
import { BETA_MODE } from '@/config/beta';
import {
  DYNAMIC_PANEL_NATURAL_FOOTPRINTS,
  PANEL_NATURAL_FOOTPRINTS,
} from '@/config/panel-footprints';
import { NQ_PULSE_DISCLOSURE } from '@/config/nq-context';
import { isDesktopRuntime } from '@/services/desktop-runtime';
import { getCurrentLanguage, t } from '@/services/i18n';
import { protoItemToNewsItem } from '@/services/news-digest-items';
import { getPanelDisplayName } from '@/services/panel-display-name';
import { getCurrentTheme } from '@/utils';
import { safeHostedCheckoutUrl } from '@/services/hosted-checkout-url';
import { trackHostedCheckoutReturn, trackCriticalBannerAction, trackCheckoutSuccess, trackCheckoutFailed, trackGateHit, trackMapViewChange, trackLayoutCustomized, replayPendingCheckoutSuccess, replayPendingProFunnelEvents, replayPendingConversionEvents, replayPendingMissionReturn, bucketAnalystTier, trackAnalystDiscoveryAvailable, type AnalystEntrySurface } from '@/services/analytics';
import type { ProPreviewSection } from '@/components/ProPreviewSection';
import { resolveMissionPreview, syncPanelPreview } from '@/services/mission-preview-registry';
import { loadStoredMissionPreset } from '@/services/mission-presets';
import { peekPendingMissionAttribution } from '@/services/analytics';
import { getStoredMapModePreference } from '@/services/map-mode-preference';
import { loadWidgets, saveWidget, isProUser, isProTierResolved, subscribeWidgetAccess } from '@/services/widget-store';
import { LAYER_REGISTRY, getAllowedLayerKeys, sanitizeLockedLayers, shouldSanitizeLockedLayers, type MapVariant } from '@/config/map-layer-definitions';
import type { CustomWidgetSpec } from '@/services/widget-store';
import {
  panelGateStateChanged,
  sweepLegacyDisabledCustomWidgets,
} from '@/app/free-tier-gate';
import { initEntitlementSubscription, destroyEntitlementSubscription, markEntitlementVerificationUnavailable, isEntitlementActive, hasTier, getEntitlementState, onEntitlementChange, hasTravelRiskAssessmentForAccount } from '@/services/entitlements';
import { createEntitlementReloadController } from '@/services/entitlement-reload-controller';
import { initSubscriptionWatch, destroySubscriptionWatch, getSubscription, hasSubscriptionSnapshotForUser, isSubscriptionLoaded, onSubscriptionChange } from '@/services/billing';
import {
  BILLING_BANNER_DISMISS_KEYS,
  deriveBillingUxState,
  getBillingBannerVariant,
} from '@/services/billing-state';
import {
  handleCheckoutReturn,
  resolveCheckoutReturnRouting,
} from '@/services/checkout-return';
import { consumePostCheckoutFlag } from '@/services/checkout-boot-state';
import { createCheckoutAccessCheck, showCheckoutSuccessSafely } from '@/app/checkout-load-retry';
import { clearCheckoutAttempt, loadCheckoutAttempt } from '@/services/checkout-attempt';
import {
  markProActivationPending,
  ProActivationBoot,
} from '@/app/pro-activation-boot';
import { PasskeyOfferBoot } from '@/app/passkey-offer-boot';
import { bootGitHubStarPrompt } from '@/app/github-star-prompt-boot';
import { PanelTabBar, tabCapGateCopy } from '@/components/PanelTabBar';
import type { FocusBar } from '@/components/FocusBar';
import { FocusMapSync } from '@/app/focus-map-sync';
import {
  canSetFocus,
  getActiveScope,
  getResolvedScope,
  restoreActiveScope,
  setActiveScope,
  subscribeScope,
  type ResolvedScope,
  type TabScope,
} from '@/services/tab-focus';
import { planPanelFilterApply, setPanelFilter, type PanelFilters } from '@/services/panel-filters';
import {
  loadTabsState,
  readStoredTabs,
  saveTabsState as storeTabsState,
  storeTabLayout,
  TABS_STORAGE_KEY,
  generateTabId,
  buildNewTabPanels,
  clearNewTabPanels,
  hasNewTabPanels,
  saveNewTabPanels,
} from '@/services/tab-store';
import { TeamDashboardsStore, publishOrShareAsNew } from '@/services/team-dashboards-store';
import {
  canPublishTeamDashboardScope,
  captureTeamDashboardLayout,
  loadTeamDashboards,
  publishTeamDashboard,
  removeTeamDashboard,
  teamDashboardErrorKind,
  teamDashboardFailureKey,
  toTeamDashboardTab,
  type PanelSize,
  type TeamDashboardMap,
} from '@/services/team-dashboards';
import type { PanelTab, TabsPersistReceipt, TabsState } from '@/services/tab-store';
import {
  DASHBOARD_TAB_UNAVAILABLE_RESULT,
  applyPersistReceipt,
  describeDashboardTabs,
  mutationApplied,
  mutationDenied,
  resolveCreateDashboardTab,
  resolveDeleteDashboardTab,
  resolveRenameDashboardTab,
  resolveSelectDashboardTab,
  type DashboardTabAction,
  type DashboardTabActionResult,
} from '@/services/dashboard-tab-actions';
import {
  PANEL_LAYOUT_PERSIST_FAILED_MESSAGE,
  PANEL_LAYOUT_UNAVAILABLE_RESULT,
  applyLayoutPersistReceipt,
  describePanelLayout,
  mutationApplied as layoutMutationApplied,
  mutationDenied as layoutMutationDenied,
  applyExclusiveFullscreenEnter,
  resolveMovePanel,
  resolveSetPanelCollapsed,
  resolveSetPanelFullscreen,
  type PanelLayoutEntry,
  type PanelLayoutMutationResult,
  type PanelLayoutRegion,
  type PanelLayoutSnapshot,
} from '@/services/panel-layout-actions';
import { showToast } from '@/utils';
import { loadMcpPanels, saveMcpPanel } from '@/services/mcp-store';
import type { McpPanelSpec } from '@/services/mcp-store';
import { getAuthState, subscribeAuthState } from '@/services/auth-state';
import type { AuthSession } from '@/services/auth-state';
import { PanelGateReason, getPanelGateReason, hasPremiumAccess, readPremiumAccessGrant, resolveBillingAwareGateReason, resolveGateAction } from '@/services/panel-gating';
import { evaluateTabCap, exportLockToGateReason } from '@/services/gates/export';
import { primeExportGateActivation } from '@/services/gates/export-resolver';
import type { TabCapVerdict } from '@/services/gates/export-resolver';
import { markLcpDebug } from '@/utils/lcp-debug';
import type { Panel } from '@/components/Panel';
import type { SupplyChainPanel } from '@/components/SupplyChainPanel';
import { h, setTrustedHtml, trustedHtml } from '@/utils/dom-utils';
import { panelErrorState } from '@/utils/panel-error-state';
import { retryBackoffSeconds } from '@/utils/retry-backoff';
import {
  clearPanelColSpanEntry,
  clearPanelSpanEntry,
  loadPanelCollapsed,
  loadPanelColSpans,
  loadPanelSpans,
  savePanelColSpan,
  savePanelSpan,
} from '@/utils/panel-storage';
import { observePanelGridColumns } from '@/utils/panel-grid';
import { registerSettingsExportFlush } from '@/utils/settings-persistence';
import { measure, mutate } from '@/utils/layout-batch';
import { applyPanelFontScale } from '@/services/font-scale-settings';
import {
  hydrateGeoHubPanelFromClusters,
  hydrateTechHubPanelFromClusters,
} from '@/app/hub-activity-hydration';
import { movePanelToKeyboardZone } from '@/app/panel-keyboard-reorder';
import { isCatalogPanelLive, waitUntilPanelLive } from '@/app/panel-enablement';
import {
  armCheckoutReturnState,
  loadCheckoutReturnState,
  settleCheckoutReturnFocus,
} from '@/services/checkout-return-state';
import { resolveCheckoutContext, type CheckoutContext } from '../../shared/checkout-attribution';
import { notePageTabsLoaded, notifyTabsChangedLocally, recordTabDeleted, tabsBelongToAccount, type TabSyncHost } from '@/services/tab-cloud-sync-lazy';
import { LiveLayout, saveLiveLayout, saveLivePanels } from './live-layout';

/** The last save was refused: this window's tabs are newer than the stored ones. */
let tabsUnsaved = false;

/** Every tab save is a possible edit to push to the account's synced tabs (#11141). */
function saveTabsState(state: TabsState): TabsPersistReceipt {
  const receipt = storeTabsState(state);
  tabsUnsaved = !receipt.persisted;
  notifyTabsChangedLocally();
  return receipt;
}

const tabLayoutJson = ({ panelSettings, panelOrder, bottomSet }: PanelTab): string =>
  JSON.stringify([panelSettings, panelOrder, bottomSet]);

function readSessionStorageValue(key: string): string | null {
  try {
    return window.sessionStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeSessionStorageValue(key: string, value: string): void {
  try {
    window.sessionStorage.setItem(key, value);
  } catch {
    // Banner dismissal remains functional for this render even without persistence.
  }
}

/**
 * Panels that require premium access on web. Auth-based gating applies to
 * these — `updatePanelGating()` calls `Panel.showGatedCta()` to render
 * "Sign In to Unlock" / "Upgrade to Pro" for non-premium users.
 *
 * INVARIANT: every panel listed in `apiKeyPanels` (src/config/panels.ts
 * `isPanelEntitled`) MUST appear here. If it's API-key-entitled but missing
 * from this set, anonymous/free-Clerk users see the panel mount and run
 * its loader (which writes empty/loading/error UI directly into the body)
 * instead of the lock CTA. The PRO badge in the title still renders, so
 * the symptom is "PRO badge + panel-internal loading or empty copy"
 * which looks broken (e.g. Regional Intelligence rendering its empty-state
 * "is being refreshed" message to anonymous users — see todo #257 item 8).
 *
 * The static test in tests/panel-config-guardrails.test.mjs enforces
 * `apiKeyPanels ⊆ WEB_PREMIUM_PANELS` so this drift can't recur silently.
 */
const WEB_PREMIUM_PANELS = new Set([
  'stock-analysis',
  'stock-backtest',
  'daily-market-brief',
  'market-implications',
  'deduction',
  'chat-analyst',
  'wsb-ticker-scanner',
  'latest-brief',
  'regional-intelligence',
  'trade-policy',
  'global-procurement',
]);

/**
 * Panels that require a Clerk-authenticated PRO account specifically.
 * Desktop API key / browser tester keys do NOT satisfy the gate because
 * these panels are bound to a Clerk userId server-side (e.g. the Brief
 * is stored at brief:{clerkUserId}:{date} in Redis — no Clerk user, no
 * brief to fetch).
 *
 * Without this extra gate, API-key + free-Clerk users would see the
 * panel "unlocked" by hasPremiumAccess() and then hit a 403 when the
 * server re-checks entitlement from the JWT. This set promotes the
 * inconsistency to the layout gating layer so the user sees the
 * correct "Upgrade to Pro" CTA instead of a doomed fetch.
 */
const WEB_CLERK_PRO_ONLY_PANELS = new Set([
  'latest-brief',
]);

/**
 * Panel keys a dedicated panel owns but registers for AFTER the CANONICAL_FEEDS
 * NewsPanel pass — the one thing that pass cannot derive for itself.
 *
 * Everything else it needs is live by the time it runs: `ctx.panels` and
 * `lazyPanelRegistrations` already hold every panel registered above it, which is
 * what lets the news/data key collision be derived instead of enumerated (#5871).
 * A registration BELOW it is invisible to both.
 *
 * `live-news` is the only one. CANONICAL_FEEDS['live-news'] exists to seed the
 * energy variant's headline sources, not to render a panel; the key belongs to
 * LiveNewsPanel (24/7 video), registered near the end of createPanels(). Letting
 * the pass claim it registers a generic NewsPanel first, and lazyPanel()'s dedup
 * guard then blocks the real video panel — regression #4382, which shipped
 * "LIVE NEWS / No items in the last 7 days" to the live dashboard. Declaring it
 * claimed remaps it to `live-news-news`, which has no settings entry, so no panel
 * is created on any variant. Guarded by tests/live-news-panel-guard.test.mts, and
 * tests/news-panel-key-reachability.test.mts fails if a SECOND feed-category panel
 * ever moves below the pass without being listed here.
 */
const LATE_REGISTERED_PANEL_KEYS = new Set(['live-news']);
const CW_PRO_GATE_TAB_RECOVERY_KEY = 'worldmonitor-cw-pro-gate-tab-recovery-v1';
const STORAGE_ATLAS_PANEL_KEY = 'storage-facility-map';
const SUPPLY_CHAIN_PANEL_KEY = 'supply-chain';
import { captureQueuedOpenRequest, isQueuedOpenStale, type QueuedOpenRequest } from '@/utils/queued-open';
import { noteInvestigationOpenRequested, setActiveInvestigationSnapshot } from '@/services/investigation-state';
const INVESTIGATION_WAR_ROOM_PANEL_KEY = 'investigation-war-room';


export const VARIANT_SWITCHER_DASHBOARD_URLS = {
  full: 'https://www.worldmonitor.app/dashboard',
  tech: 'https://tech.worldmonitor.app/dashboard',
  finance: 'https://finance.worldmonitor.app/dashboard',
  commodity: 'https://commodity.worldmonitor.app/dashboard',
  energy: 'https://energy.worldmonitor.app/dashboard',
  happy: 'https://happy.worldmonitor.app/dashboard',
} as const;

export function variantSwitcherHref(
  targetVariant: keyof typeof VARIANT_SWITCHER_DASHBOARD_URLS,
  currentVariant: string,
  isLocal: boolean,
): string {
  return isLocal || currentVariant === targetVariant ? '#' : VARIANT_SWITCHER_DASHBOARD_URLS[targetVariant];
}

const DEFERRED_PANEL_RETRY_DELAY_MS = 1_000;
const DEFERRED_PANEL_MAX_RETRY_ATTEMPTS = 3;

function scrollElementTo(element: HTMLElement, top: number): void {
  if (typeof element.scrollTo === 'function') {
    element.scrollTo({ top, behavior: 'smooth' });
  } else {
    element.scrollTop = top;
  }
}

/** The desktop app reads its code from disk, so it needs no connection. */
function browserReportsNoPanelCode(): boolean {
  return navigator.onLine === false && !isDesktopRuntime();
}

/** The browser can report offline by mistake, so a server that answers overrules it. */
async function canDownloadPanelCode(): Promise<boolean> {
  return !browserReportsNoPanelCode()
    || await serverAnswers()
    // The connection can return while the server is being asked.
    || !browserReportsNoPanelCode();
}

function readRowSpanClass(element: HTMLElement): number {
  if (element.classList.contains('span-4')) return 4;
  if (element.classList.contains('span-3')) return 3;
  if (element.classList.contains('span-2')) return 2;
  return 1;
}

function readColSpanFootprint(element: HTMLElement): number {
  if (element.classList.contains('col-span-3')) return 3;
  if (element.classList.contains('col-span-2')) return 2;
  if (element.classList.contains('col-span-1')) return 1;
  return element.classList.contains('panel-wide') ? 2 : 1;
}

// Dev-only guard: if a hydrated panel ends up taller/wider than the shell we
// reserved for it, the registry above drifted from the panel constructor and
// the deferred shell just caused the layout shift it exists to prevent. Surface
// it in the app (CI also catches drift via panel-config-guardrails).
function warnOnDeferredFootprintDrift(key: string, placeholder: HTMLElement, real: HTMLElement): void {
  const reservedRows = readRowSpanClass(placeholder);
  const reservedCols = readColSpanFootprint(placeholder);
  const realRows = readRowSpanClass(real);
  const realCols = readColSpanFootprint(real);
  if (realRows > reservedRows || realCols > reservedCols) {
      console.warn(
        `[PanelLayoutManager] Deferred shell footprint drift for "${key}": reserved ` +
          `${reservedCols}x${reservedRows} (col x row) but panel hydrated to ${realCols}x${realRows}. ` +
          'Update PANEL_NATURAL_FOOTPRINTS in src/config/panel-footprints.ts to match the panel constructor.',
      );
  }
}

type BootShellFootprintKey = 'header' | 'tabs' | 'main' | 'map' | 'grid';

type BootShellFootprintBox = {
  height: number;
  width: number;
  x: number;
  y: number;
};

type BootShellFootprintSnapshot = Partial<Record<BootShellFootprintKey, BootShellFootprintBox>>;

const BOOT_SHELL_FOOTPRINT_TARGETS: ReadonlyArray<{
  key: BootShellFootprintKey;
  shellSelector: string;
  appSelector: string;
}> = [
  { key: 'header', shellSelector: '.skeleton-header', appSelector: '.header' },
  { key: 'tabs', shellSelector: '.skeleton-tabs', appSelector: '#panelTabsMount' },
  { key: 'main', shellSelector: '.skeleton-main', appSelector: '#main' },
  { key: 'map', shellSelector: '.skeleton-map', appSelector: '#mapSection' },
  { key: 'grid', shellSelector: '.skeleton-grid', appSelector: '#panelsGrid' },
];

function readFootprintBox(root: ParentNode, selector: string): BootShellFootprintBox | null {
  const el = root.querySelector<Element>(selector);
  if (!el) return null;
  const rect = el.getBoundingClientRect();
  return {
    height: rect.height,
    width: rect.width,
    x: rect.x,
    y: rect.y,
  };
}

function captureBootShellFootprint(root: ParentNode): BootShellFootprintSnapshot | null {
  if (!root.querySelector('.skeleton-shell')) return null;
  const snapshot: BootShellFootprintSnapshot = {};
  for (const target of BOOT_SHELL_FOOTPRINT_TARGETS) {
    const box = readFootprintBox(root, target.shellSelector);
    if (box) snapshot[target.key] = box;
  }
  return Object.keys(snapshot).length > 0 ? snapshot : null;
}

function formatFootprintDelta(before: BootShellFootprintBox, after: BootShellFootprintBox): string {
  const delta = (field: keyof BootShellFootprintBox) => Math.round((after[field] - before[field]) * 10) / 10;
  return `dx=${delta('x')}, dy=${delta('y')}, dw=${delta('width')}, dh=${delta('height')}`;
}

function warnOnBootShellFootprintDrift(snapshot: BootShellFootprintSnapshot): void {
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      const drifts: string[] = [];
      for (const target of BOOT_SHELL_FOOTPRINT_TARGETS) {
        const before = snapshot[target.key];
        const after = readFootprintBox(document, target.appSelector);
        if (!before || !after) continue;
        const maxDelta = Math.max(
          Math.abs(after.x - before.x),
          Math.abs(after.y - before.y),
          Math.abs(after.width - before.width),
          Math.abs(after.height - before.height),
        );
        if (maxDelta > 2) {
          drifts.push(`${target.key} ${formatFootprintDelta(before, after)}`);
        }
      }
      if (drifts.length === 0) return;
      console.warn(
        '[PanelLayoutManager] Boot shell footprint drift during skeleton->app swap: ' +
          `${drifts.join('; ')}. Keep index.html skeleton dimensions in parity with the first hydrated dashboard frame.`,
      );
    });
  });
}

export interface PanelLayoutManagerCallbacks {
  openCountryStory: (code: string, name: string) => void;
  openCountryBrief: (code: string) => void;
  openSearch: () => void;
  loadAllData: (forceAll?: boolean, trigger?: LoadAllDataTrigger) => Promise<void>;
  primeVisiblePanelData: () => void;
  updateMonitorResults: () => void;
  loadSecurityAdvisories?: () => Promise<void>;
  loadTelegramIntel?: () => Promise<void>;
  loadUkraineAlerts?: () => Promise<void>;
  stopUkraineAlerts?: () => void;
  applyMapLayerChange?: (layer: keyof MapLayers, enabled: boolean, source: 'programmatic') => void;
  setPanelEnabled?: (
    panelId: string,
    enabled: boolean,
  ) => import('@/config/panel-enablement').SetPanelEnabledResult | Promise<import('@/config/panel-enablement').SetPanelEnabledResult>;
  isFreeTierFallbackActive?: () => boolean;
  syncUrlState?: () => void;
  syncUrlStateNow?: () => void;
}

interface DeferredPanelMount {
  panel: Panel | null;
  placeholder: HTMLElement | null;
  observer: IntersectionObserver | null;
  mounted: boolean;
  loading: Promise<void> | null;
  retryTimer: ReturnType<typeof setTimeout> | null;
  onlineListener?: (() => void) | null;
  retryAttempts: number;
  /** Times the quick retries ran out; sets the wait before the next try. */
  failures: number;
  /** The code loaded and chose to show nothing, such as Live News without channels. */
  empty?: boolean;
  failed: boolean;
}

interface LazyPanelRegistration {
  load: () => Promise<Panel | null>;
  loading: Promise<Panel | null> | null;
}

type AnyPanelConstructor = new (...args: any[]) => Panel;
type PanelExport<M, K extends keyof M> = M[K] extends AnyPanelConstructor ? M[K] : never;
type ImportedPanel<M, K extends keyof M> = InstanceType<PanelExport<M, K>>;

type HydrationSchedulePhase = 'visible' | 'near';

type FocusUi = typeof import('@/components/focus-ui');

// Dashboard focus (#10453). The focus UI (bar, gate copy, per-panel notices)
// is a separate chunk most visitors never load; it arrives the first time a
// tab is focused or Focus is pressed. Module-level because afterPanelMounted
// runs with a stand-in `this` in tests.
let focusUi: FocusUi | null = null;
let focusUiLoad: Promise<FocusUi> | null = null;

function loadFocusUi(): Promise<FocusUi> {
  focusUiLoad ??= readChunkModule(import('@/components/focus-ui')).then(
    (mod) => {
      focusUi = mod;
      return mod;
    },
    (err: unknown) => {
      focusUiLoad = null; // A later focus change retries.
      throw err;
    },
  );
  return focusUiLoad;
}

/**
 * Hand the active focus to one panel and, once the focus UI is loaded, label
 * it when it does not follow the focus. Runs for every live panel on a focus
 * change, and for each panel as it mounts. The scope itself is dispatched
 * synchronously; only the label waits for the chunk.
 */
function applyScopeToPanel(key: string, panel: Panel): void {
  if (typeof panel.applyScope !== 'function') return;
  const resolved = getResolvedScope();
  try {
    panel.applyScope(resolved);
  } catch (err) {
    console.error(`[focus] ${key} failed to apply the focus`, err);
  }
  focusUi?.applyScopeNotice(key, panel, resolved);
}

export class PanelLayoutManager implements AppModule {
  private ctx: AppContext;
  private callbacks: PanelLayoutManagerCallbacks;
  private panelDragCleanupHandlers: Array<() => void> = [];
  private variantPlacementCleanup: (() => void) | null = null;
  private deferredPanelMounts: Map<string, DeferredPanelMount> = new Map();
  private dashboardScrolled = false;
  private loadsAhead = false;
  private lazyPanelRegistrations: Map<string, LazyPanelRegistration> = new Map();
  private observedHydrationPanels = new WeakSet<Panel>();
  private initiallyMountedEnabledPanelCount = 0;
  private resolvedPanelOrder: string[] = [];
  /** The order before any panel was moved: see firstRunPanelOrder. */
  private firstRunOrder: string[] = [];
  private bottomSetMemory: Set<string> = new Set();
  private criticalBannerEl: HTMLElement | null = null;
  private addPanelBlockBtn: HTMLButtonElement | null = null;
  private addPanelLabelEl: HTMLSpanElement | null = null;
  private mobilePanelNav: MobilePanelNav | null = null;
  private analystFloatingHud: AnalystFloatingHud | null = null;
  private analystMobileStripPlaceholder: HTMLElement | null = null;
  private analystHudInitGeneration = 0;
  private analystHudOpenEpoch = 0;
  private analystHudReadyPromise: Promise<AnalystFloatingHud | null> | null = null;
  private loadAnalystFloatingHud: (() => Promise<AnalystFloatingHud | null>) | null = null;
  private restoreInvestigationReveal: { sessionToken: number; restore: () => void } | null = null;
  private boundOpenAnalystHandler: ((e: Event) => void) | null = null;
  private boundRevealPanelHandler: ((e: Event) => void) | null = null;
  private mobileMapCollapseBtn: HTMLButtonElement | null = null;
  private panelTabBar: PanelTabBar | null = null;
  private tabsState: TabsState | null = null;
  // Dashboard focus (#10453): the bar above the grid, the active-scope
  // subscription, and the editor while it is open.
  private focusBar: FocusBar | null = null;
  private unsubscribeScope: (() => void) | null = null;
  private unsubscribeFocusEntitlement: (() => void) | null = null;
  private focusEditor: { close(): void } | null = null;
  // Panels the active tab has a filter choice for; see planPanelFilterApply.
  private appliedPanelFilters = new Set<string>();
  // Map outline and fit for the focus; see FocusMapSync for when it moves.
  // Created on first use, like the other focus state, so a manager built
  // without its constructor (test harnesses) still dispatches scopes.
  private focusMapSync: FocusMapSync | null = null;
  private unregisterExportFlush: (() => void) | null = null;
  private boundTabsStorageHandler: ((event: StorageEvent) => void) | null = null;
  private aviationCommandBar: AviationCommandBar | null = null;
  private readonly applyTimeRangeFilterDebounced: (() => void) & { cancel(): void };
  private unsubscribeRuntimeConfig: (() => void) | null = null;
  private unsubscribeAuth: (() => void) | null = null;
  private unsubscribeWidgetAccess: (() => void) | null = null;
  private proBlockUnsubscribe: (() => void) | null = null;
  private proBlockEntitlementUnsubscribe: (() => void) | null = null;
  private proBlockAccessUnsubscribe: (() => void) | null = null;
  private boundWidgetCreatorHandler: ((e: Event) => void) | null = null;
  private unsubscribeEntitlementChange: (() => void) | null = null;
  private gatingPrincipal: string | null | undefined = undefined;
  // Team dashboards for the signed-in user: null until loaded, and for anyone
  // without an API Business or Enterprise team.
  private readonly team = new TeamDashboardsStore({
    load: loadTeamDashboards,
    onChange: () => {
      if (!this.ctx.isDestroyed) this.panelTabBar?.refresh();
    },
  });
  private teamBusy = false;
  private premiumPanelsUnlocked = new Set<string>();
  /** Lazy panels registered with lockedFeatures: they load locked, outside the gating pass. */
  private staticallyLockedPanels = new Set<string>();
  private unsubscribeSubscriptionChange: (() => void) | null = null;
  private unsubscribePaymentFailureBanner: (() => void) | null = null;
  private scheduledLoadAllRaf: number | null = null;
  private scheduledLoadAllIdle: number | null = null;
  private responsiveZoneListener: ResponsiveZoneListener | null = null;
  private readonly proActivationController: ProActivationBoot;
  private readonly passkeyOfferController: PasskeyOfferBoot;
  private destroyGitHubStarPrompt: (() => void) | null = null;
  private readonly checkoutReturnFocusController = new AbortController();
  private pendingStorageFacilityId: string | null = null;
  private pendingSupplyChainChokepointId: string | null = null;
  private pendingSupplyChainOpenRequest: QueuedOpenRequest | null = null;
  private pendingInvestigationDelivery: { investigationId: string; transient: boolean } | null = null;
  private investigationOverlaySnapshot: {
    camera: { view: import('@/components/Map').MapView; zoom: number; center: { lat: number; lon: number } | null } | null;
    layers: import('@/types').MapLayers;
    scope: TabScope | null;
    panelWasEnabled: boolean;
  } | null = null;

  constructor(ctx: AppContext, callbacks: PanelLayoutManagerCallbacks) {
    this.ctx = ctx;
    this.callbacks = callbacks;
    this.applyTimeRangeFilterDebounced = debounce(() => {
      this.applyTimeRangeFilterToNewsPanels();
    }, 120);

    // Dodo Payments: entitlement subscription + billing watch for ALL users.
    // Free users need the subscription active so they receive real-time
    // entitlement updates after purchasing (P1: newly upgraded users must
    // see their premium access without a manual page reload).
    //
    // Two account-bound return paths need to seed the transition detector as
    // post-checkout:
    //   1. Full-page Dodo redirect — handleCheckoutReturn() reads
    //      subscription_id/status URL params and cleans them.
    //   2. A legacy overlay-success flag left by an older tab.
    const hostedReturn = new URLSearchParams(window.location.search).get('wm_checkout') === 'return';
    const returnResult = handleCheckoutReturn();
    const returnedFromOverlayFlag = consumePostCheckoutFlag();
    const routing = resolveCheckoutReturnRouting(returnResult, returnedFromOverlayFlag);
    const returnedFromDesktopBrowser = routing.kind === 'desktop';
    const returnedFromCheckout = routing.kind !== 'none';
    const returnedFromAccountCheckout = routing.kind === 'overlay' || routing.kind === 'account';
    this.proActivationController = new ProActivationBoot(ctx, {
      reloadPending: returnedFromAccountCheckout,
      openAiAnalyst: () => this.revealAnalystPanel(),
      openSearch: callbacks.openSearch,
    });
    // Boot shim only — the controller, prompt, and passkey services load on
    // demand, keeping ~12 KB out of the first-paint chunk (see #7353 follow-up).
    this.passkeyOfferController = new PasskeyOfferBoot(ctx);
    let purchaseActive: (() => boolean) | undefined;
    let checkoutAccountKey: string | undefined;
    if (returnedFromCheckout) {
      const attempt = loadCheckoutAttempt();
      if (returnedFromAccountCheckout && attempt?.buyerKey) {
        checkoutAccountKey = attempt.buyerKey;
        purchaseActive = createCheckoutAccessCheck(attempt.productId, checkoutAccountKey, userId => {
          if (!this.ctx.isDestroyed) entitlementReloadController.handleSnapshot(true, userId);
        });
      }
      const pendingAttribution = peekPendingMissionAttribution();
      const checkoutContext: CheckoutContext | null = attempt?.context ?? (
        pendingAttribution
          ? resolveCheckoutContext({
            surface: pendingAttribution.surface,
            attribution: pendingAttribution.panelKey
              ? { missionId: pendingAttribution.missionId, panelKey: pendingAttribution.panelKey }
              : undefined,
            ambientMissionId: pendingAttribution.missionId,
          })
          : null
      );
      if (checkoutContext) {
        armCheckoutReturnState(
          checkoutContext,
          returnedFromDesktopBrowser
            ? 'desktop-return'
            : returnResult.kind === 'success'
              ? 'url-return'
              : 'overlay-flag',
        );
      }
      // Funnel (#4931): the purchase-complete signal on the client side.
      // Queued by the analytics facade until Umami loads after first paint.
      trackCheckoutSuccess(returnResult.kind === 'success' ? 'url-return' : 'overlay-flag');
      // Mission return leg (plan U4/R1): a checkout that started from a
      // mission preview lands the buyer back on the originating mission and
      // panel. The stored preset re-applies itself on boot; here we finish
      // the leg — scroll+focus the originating panel and emit the
      // completion-side attribution event.
      // The durable carrier is the CheckoutAttempt (still present here — the
      // clearCheckoutAttempt('success') below runs after this branch). The
      // pending-conversion peek is only a fallback: the collector usually
      // confirms and clears that entry BEFORE the Dodo redirect.
      if (returnedFromAccountCheckout) {
        // Pro Activation Onboarding: capture the plan identity from the attempt
        // record and write the durable pending-onboarding marker BEFORE the
        // clear below wipes the attempt. Success branch only (the `failed`
        // branch structurally cannot reach here). An overlay-only return may
        // carry no attempt record → the marker omits productId and the boot
        // hook falls back to the live entitlement snapshot for plan identity
        // (never a write-time frozen fallback — see decideActivationMount).
        markProActivationPending(attempt?.productId ?? null, Date.now(), checkoutAccountKey);
        // Full-page return cleared its URL params; belt-and-braces clear
        // of the attempt record here catches the success path where the
        // overlay handler never ran (direct Dodo redirect).
        clearCheckoutAttempt('success');
      }
      // waitForEntitlement: true keeps the banner mounted across the
      // entitlement-watcher reload (post-PR-4 the watcher is the single
      // reload source). If the user is already entitled on mount the
      // banner goes straight to the "active" state; otherwise it waits
      // up to 30s for the transition before surfacing a manual-refresh
      // CTA. `email` is read from auth-state (authoritative on the main
      // app) and masked in the banner before rendering to keep the raw
      // address out of screenshots / screen-shares of the banner.
      const currentEmail = getAuthState().user?.email ?? null;
      void showCheckoutSuccessSafely({
        checkoutSuccess: {
          // The desktop marker acknowledges payment in an arbitrary browser;
          // it cannot prove that browser is signed into the purchasing Clerk
          // account. Keep that path informational instead of waiting on (or
          // displaying) another browser identity's entitlement.
          waitForEntitlement: !returnedFromDesktopBrowser,
          productId: returnedFromDesktopBrowser ? undefined : attempt?.productId,
          buyerKey: checkoutAccountKey,
          accountAgnostic: returnedFromDesktopBrowser,
          email: returnedFromDesktopBrowser ? null : currentEmail,
          returnTrigger: returnResult.kind === 'success' ? returnResult.trigger : 'overlay-flag',
          hadCheckoutAttempt: attempt !== null,
        },
        isDestroyed: () => this.ctx.isDestroyed,
        showFallbackToast: (message) => showToast(message),
      });
    } else if (returnResult.kind === 'failed' || returnResult.kind === 'pending') {
      // A new checkout can start while the banner chunk is loading.
      const attempt = returnResult.unmatchedAttempt ? null : loadCheckoutAttempt();
      if (returnResult.kind === 'failed') trackCheckoutFailed(returnResult.rawStatus);
      void import('@/components/checkout-failure-banner')
        .then(banners => {
          if (returnResult.kind === 'failed') banners.showCheckoutFailureBanner(returnResult.rawStatus, attempt);
          else banners.showCheckoutPendingBanner(returnResult.missingAttempt || returnResult.unmatchedAttempt, attempt);
        })
        .catch(() => showToast(t('components.checkoutPendingBanner.message')));
    }
    if (!returnedFromCheckout) {
      // #4934 round-2 F2: the entitlement watcher reloads the page the
      // moment Pro lands — often before the deferred Umami queue flushes,
      // which would silently drop the terminal checkout-success event.
      // This boot-time replay re-queues it from the durable marker the
      // pre-reload track left behind (no-op on ordinary loads).
      replayPendingCheckoutSuccess();
    }
    // #4934 round-5: /pro checkout-start events that died with the Dodo
    // redirect are mirrored in sessionStorage; the buyer lands back here
    // in the same tab — on BOTH the checkout-return and ordinary branches —
    // so this replay is unconditional (no-op when nothing is pending).
    replayPendingProFunnelEvents();

    // Dashboard checkout-start / checkout-failed have the same exposure: both
    // are followed by a navigation (the Dodo redirect) that outlives any
    // in-page retry, so their durable markers replay here too.
    replayPendingConversionEvents();
    // Write the new marker after replay so this boot cannot enqueue it twice.
    if (hostedReturn) trackHostedCheckoutReturn(returnResult.kind, Boolean(safeHostedCheckoutUrl(document.referrer)));
    replayPendingMissionReturn();

    // Always register the payment-failure-banner listener — onSubscriptionChange
    // is an in-memory listener registry, doesn't open any network connection,
    // and survives the destroy/reinit cycle on auth transitions (see
    // billing.ts:124-126). Load the banner component lazily only once a billing
    // state actually requires a banner so healthy/anonymous loads skip it.
    this.unsubscribePaymentFailureBanner = this.installLazyPaymentFailureBanner();

    // Defer Convex subscriptions until a real Clerk identity exists.
    //
    // The old browser getUserId() helper always returned truthy for browser
    // users. It fell back to an auto-generated `wm-anon-id` UUID, so the
    // previous `if (userId)` gate never short-circuited. That meant every
    // anonymous visitor opened a Convex WebSocket via getConvexClient()
    // with `setAuth(getClerkToken)` returning null, which the Convex SDK
    // could not authenticate, producing a constant
    //   `WebSocket connection to wss://…/api/1.34.0/sync failed`
    // reconnect loop in DevTools (todo #257 item 4). The subscriptions
    // themselves never delivered useful state for anon users either:
    //   - getEntitlementsForUser returns FREE_TIER_DEFAULTS without auth
    //   - getSubscriptionForUser returns null without auth
    // — so the loop was pure noise.
    //
    // For users who sign in mid-session, App.ts:1003-1006 destroys and
    // re-initializes both subscriptions against the real Clerk userId, so
    // skipping here is a no-op for the signed-in path.
    //
    // Note: PanelLayoutManager is constructed before initAuthState() awaits
    // Clerk, so getAuthState().user is null even for users who will silently
    // restore a Clerk session on this page load. Those users are picked up
    // by subscribeAuthState a few hundred ms later via the same App.ts
    // rebind path. Constructor-time anon is the common case.
    if (getAuthState().user) {
      const userId = getAuthState().user!.id;
      initEntitlementSubscription(userId).catch(() => {});
      initSubscriptionWatch(userId).catch(() => {});
    }

    // Reload at most once per account and browser tab on a free→pro
    // transition. Legacy-pro users whose first snapshot is already pro must
    // not reload, while a newly upgraded user gets one clean boot with every
    // premium panel initialized against the paid entitlement.
    //
    // When we just returned from a Dodo full-page redirect checkout, seed
    // lastEntitled = false instead of null. The webhook may have already
    // landed by the time the user's browser comes back, so the first
    // entitlement snapshot can arrive as pro. Without this seed the
    // transition detector would swallow that snapshot as "legacy-pro" and
    // the user would see locked panels until a manual refresh — exactly the
    // symptom that caused the 2026-04-17/18 duplicate-subscription incident.
    //
    // The guard is persisted and verified BEFORE navigation. If storage is
    // blocked, we fail closed to updatePanelGating() without reloading. This
    // prevents the customer-visible failure where each new page boot receives
    // another transient free→pro sequence and reloads again every ~500ms.
    //
    // REQUIRES_SKIP_INITIAL_SNAPSHOT_BEHAVIOR — this remains the sole
    // automatic reload source for post-checkout success. Regression guards:
    // tests/entitlement-transition.test.mts locks the raw transition semantics;
    // tests/entitlement-reload-controller.test.mts locks the cross-boot
    // one-navigation invariant from the daypesta customer recording.
    const entitlementReloadController = createEntitlementReloadController({
      returnedFromCheckout: returnedFromAccountCheckout,
      checkoutAccountKey,
      purchaseActive,
      onSnapshot: () => this.updatePanelGating(getAuthState()),
      reload: () => {
        console.log('[entitlements] Subscription activated — reloading once to unlock panels');
        window.location.reload();
      },
    });
    this.unsubscribeEntitlementChange = onEntitlementChange((state) => {
      // Desktop checkout is handed to the OS browser, so the app itself never
      // receives the Dodo return URL. Once its Clerk-bound entitlement becomes
      // active, retire the app-local retry/referral state here instead. This
      // is scoped to the desktop app; an anonymous or mismatched browser must
      // never clear its own unrelated local checkout state.
      // Preserve null for unavailable auth-handoff snapshots: isEntitlementActive
      // collapses null→false, which would invent a free→pro edge and re-trigger
      // the daypesta reload loop (see createEntitlementReloadController).
      const entitlementActive =
        state === null ? null : isEntitlementActive(state, Date.now());
      if (
        this.ctx.isDesktopApp &&
        entitlementActive === true &&
        loadCheckoutAttempt()
      ) {
        clearCheckoutAttempt('success');
      }
      entitlementReloadController.handleSnapshot(
        entitlementActive,
        getAuthState().user?.id ?? null,
      );
    });

    // #4771: billing-state transitions can arrive on the SUBSCRIPTION row
    // alone (webhook flips to on_hold, renewal verification records a
    // verdict) with no entitlement snapshot change. Re-run gating so the
    // billing-aware CTA copy tracks the current state, not just the banner.
    this.unsubscribeSubscriptionChange = onSubscriptionChange(() => {
      this.updatePanelGating(getAuthState());
    });
  }

  async init(): Promise<void> {
    // The skeleton is styled inline and the dashboard is not: swapping before
    // the deferred stylesheet lands paints the whole dashboard unstyled, then
    // moves all of it when the sheet applies.
    await whenDashboardStylesReady();
    if (this.ctx.isDestroyed) return;
    await this.renderLayout();
    if (this.ctx.isDestroyed) return;
    void this.reconcileCheckoutReturnFocus();

    // Subscribe to auth state for reactive panel gating on web
    this.unsubscribeAuth = subscribeAuthState((state) => {
      this.updatePanelGating(state);
    });

    this.unsubscribeRuntimeConfig = subscribeRuntimeConfig(() => {
      this.updatePanelGating(getAuthState());
    });

    // Tester keys and the self-host desktop-key verdict change isProUser()
    // without an auth or entitlement event.
    this.unsubscribeWidgetAccess = subscribeWidgetAccess(() => {
      this.updatePanelGating(getAuthState());
    });

    // Handle analyst action chip "Create chart widget →" click
    this.boundWidgetCreatorHandler = ((e: CustomEvent<{
      initialMessage?: string;
      launch?: Promise<WidgetBuilderLaunchOutcome>;
    } | null>) => {
      const launch = this.openProWidgetCreator(e.detail?.initialMessage);
      if (e.detail) e.detail.launch = launch;
    }) as EventListener;
    this.ctx.container.addEventListener('wm:open-widget-creator', this.boundWidgetCreatorHandler);

    // Mount deferred panels immediately when a surface (Cmd+K, breaking banner,
    // mobile alerts tab) explicitly reveals them instead of waiting for smooth
    // scrolling to trip IntersectionObserver.
    if (typeof window !== 'undefined') {
      this.boundRevealPanelHandler = (event: Event) => {
        const panelId = (event as CustomEvent<{ panelId?: string }>).detail?.panelId;
        if (!panelId) return;
        const deferred = this.deferredPanelMounts.get(panelId);
        if (deferred?.failed) {
          deferred.failed = false;
          deferred.retryAttempts = 0;
        }
        this.mountDeferredPanel(panelId);
      };
      window.addEventListener('wm:reveal-panel', this.boundRevealPanelHandler);
    }

    // Pro Activation Onboarding: after the dashboard settles, evaluate whether
    // a pending-onboarding marker should open the interstitial (or surface the
    // finish-setup chip). Deferred off the boot critical path like the panel
    // hydration scheduler above.
    this.proActivationController.init();
    // Passkey offer: subscribes to auth and evaluates on a genuine sign-in.
    // Registered after the Pro controller so the activation interstitial —
    // which is a focus trap — wins the crowded post-sign-in moment; the offer
    // hides behind it and restores when it closes.
    this.passkeyOfferController.init();
    // Ask-once GitHub star toast: counts visit days, loads its chunk only when eligible.
    this.destroyGitHubStarPrompt = bootGitHubStarPrompt().destroy;
  }

  /**
   * Open WM Analyst (chat-analyst) in place via the floating HUD window/sheet,
   * awaiting or retrying the lazy HUD chunk when needed, and falling back to
   * scrolling the grid slot when the HUD cannot mount.
   */
  private revealAnalystPanel(
    attemptsLeft = 12,
    surface: AnalystEntrySurface = 'activation',
  ): void {
    if (this.ctx.isDestroyed || typeof document === 'undefined') return;
    if (this.analystFloatingHud) {
      void this.analystFloatingHud.open({ surface, angle: 'open' });
      return;
    }
    const hudLoader = this.analystHudReadyPromise
      ?? (this.loadAnalystFloatingHud ? this.loadAnalystFloatingHud() : null);
    if (hudLoader) {
      const initGen = this.analystHudInitGeneration;
      const openEpoch = this.analystHudOpenEpoch;
      void hudLoader.then((hud) => {
        if (this.ctx.isDestroyed || initGen !== this.analystHudInitGeneration || openEpoch !== this.analystHudOpenEpoch) return;
        if (hud) {
          void hud.open({ surface, angle: 'open' });
          return;
        }
        this.scrollToAnalystGridSlot(attemptsLeft);
      });
      return;
    }
    this.scrollToAnalystGridSlot(attemptsLeft);
  }

  private scrollToAnalystGridSlot(attemptsLeft: number): void {
    if (this.ctx.isDestroyed || typeof document === 'undefined') return;
    const key = 'chat-analyst';
    this.ctx.panels[key]?.show();
    const el = document.querySelector(`[data-panel="${key}"]`);
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      return;
    }
    if (attemptsLeft <= 0) return;
    window.setTimeout(() => this.scrollToAnalystGridSlot(attemptsLeft - 1), 80);
  }

  private async ensureAnalystPanelInstance(): Promise<AnalystPanelHandle | null> {
    if (this.ctx.isDestroyed) return null;
    const key = 'chat-analyst';
    const existing = this.ctx.panels[key];
    if (existing) return existing as unknown as AnalystPanelHandle;

    const deferred = this.deferredPanelMounts.get(key);
    if (deferred) {
      if (deferred.failed) {
        deferred.failed = false;
        deferred.retryAttempts = 0;
      }
      this.mountDeferredPanel(key);
      if (deferred.loading) {
        await deferred.loading;
      }
      if (this.ctx.panels[key]) {
        return this.ctx.panels[key] as unknown as AnalystPanelHandle;
      }
      // Keep deferred mount recovery single-path so deferred.placeholder is never stranded.
      return null;
    }

    const loaded = await this.loadRegisteredPanel(key);
    if (loaded) {
      const grid = this.getPanelMountGrid(key);
      if (grid && !loaded.getElement().parentNode) {
        if (this.mountPanelElement(grid, key, loaded)) {
          this.afterPanelMounted(key, loaded);
        }
      }
      return loaded as unknown as AnalystPanelHandle;
    }
    return null;
  }

  private setupAnalystFloatingHud(): void {
    if (this.ctx.isDestroyed || typeof document === 'undefined') return;
    const generation = ++this.analystHudInitGeneration;
    this.analystHudOpenEpoch += 1;
    this.analystHudReadyPromise = null;
    this.analystMobileStripPlaceholder?.remove();
    this.analystMobileStripPlaceholder = null;
    this.analystFloatingHud?.destroy();
    this.analystFloatingHud = null;
    if (this.boundOpenAnalystHandler) {
      window.removeEventListener('wm:open-analyst', this.boundOpenAnalystHandler);
      this.boundOpenAnalystHandler = null;
    }

    // Reserve the 45px mobile briefing strip slot before first paint so
    // lazy-loading AnalystFloatingHud never shifts #panelsGrid on mobile
    // (CLS budget < 0.01). On desktop (> 768px) .analyst-mobile-strip is
    // display:none so the reservation takes zero layout space.
    const placeholder = document.createElement('div');
    placeholder.className = 'analyst-mobile-strip';
    placeholder.setAttribute('aria-hidden', 'true');
    placeholder.dataset.analystMobileStripPlaceholder = 'true';
    const placeholderInner = document.createElement('div');
    placeholderInner.className = 'analyst-mobile-strip-btn';
    placeholderInner.setAttribute('aria-hidden', 'true');
    placeholder.appendChild(placeholderInner);
    const initialPanelsGrid = this.ctx.container.querySelector('#panelsGrid');
    const initialHeader = this.ctx.container.querySelector('.header');
    if (initialPanelsGrid) {
      initialPanelsGrid.insertAdjacentElement('beforebegin', placeholder);
      this.analystMobileStripPlaceholder = placeholder;
    } else if (initialHeader) {
      initialHeader.insertAdjacentElement('afterend', placeholder);
      this.analystMobileStripPlaceholder = placeholder;
    }

    const clearPlaceholder = (): void => {
      placeholder.remove();
      if (this.analystMobileStripPlaceholder === placeholder) {
        this.analystMobileStripPlaceholder = null;
      }
    };

    let hudLoadError: unknown;
    const loadHud = (): Promise<AnalystFloatingHud | null> => {
      if (this.analystFloatingHud) return Promise.resolve(this.analystFloatingHud);
      if (this.analystHudReadyPromise) return this.analystHudReadyPromise;
      const loadPromise = import('@/components/AnalystFloatingHud')
        .then(({ AnalystFloatingHud }) => {
          if (this.ctx.isDestroyed || generation !== this.analystHudInitGeneration) {
            clearPlaceholder();
            return null;
          }
          const hud = new AnalystFloatingHud({
            getVariant: () => SITE_VARIANT,
            isPro: () => hasPremiumAccess(getAuthState()),
            getTier: () => {
              const auth = getAuthState();
              const entitlement = getEntitlementState();
              return bucketAnalystTier({
                planKey: isEntitlementActive(entitlement, Date.now()) ? (entitlement?.planKey ?? null) : null,
                accessGrant: readPremiumAccessGrant(auth),
                hasUser: Boolean(auth.user),
              });
            },
            resolvePanel: () => this.ensureAnalystPanelInstance(),
            onLauncherAvailabilityChange: () => this.trackAnalystDiscovery(getAuthState()),
            onBeforeOpen: () => {
              const mapSection = document.getElementById('mapSection');
              if (mapSection?.classList.contains('live-news-fullscreen')) {
                document.getElementById('mapFullscreenBtn')?.click();
              }
              // Exit any other fullscreen panel (Live News / Live Webcams) so the floating window is never hidden behind it.
              document.querySelectorAll<HTMLElement>('.panel.live-news-fullscreen').forEach((fsPanel) => {
                const fsBtn = fsPanel.querySelector<HTMLButtonElement>(
                  '.live-news-fullscreen-btn, .webcam-fullscreen-btn, [data-action="fullscreen"]',
                );
                if (fsBtn) {
                  fsBtn.click();
                } else {
                  fsPanel.classList.remove('live-news-fullscreen');
                  document.body.classList.remove('live-news-fullscreen-active');
                }
              });
            },
            onAfterRestore: (panelEl) => {
              const enabled = Boolean(this.ctx.panelSettings['chat-analyst']?.enabled);
              this.ctx.panels['chat-analyst']?.toggle(enabled);
              this.mobilePanelNav?.applyToNewPanel(panelEl);
            },
          });
          this.analystFloatingHud = hud;

          if (placeholder.isConnected) {
            placeholder.replaceWith(hud.getMobileStripElement());
            if (this.analystMobileStripPlaceholder === placeholder) {
              this.analystMobileStripPlaceholder = null;
            }
          } else {
            const panelsGrid = this.ctx.container.querySelector('#panelsGrid');
            const header = this.ctx.container.querySelector('.header');
            if (panelsGrid) {
              // Mount directly below #mapSection on phones so the live map and first-visit
              // mobile mission sheet keep their exact vertical geometry without overlap.
              panelsGrid.insertAdjacentElement('beforebegin', hud.getMobileStripElement());
            } else if (header) {
              header.insertAdjacentElement('afterend', hud.getMobileStripElement());
            }
          }
          this.ctx.container.querySelector('.site-footer')?.append(hud.getDockElement());
          this.ctx.container.append(
            hud.getBackdropElement(),
            hud.getWindowElement(),
          );
          this.trackAnalystDiscovery(getAuthState());
          return hud;
        })
        .catch((err) => {
          clearPlaceholder();
          if (this.analystHudReadyPromise === loadPromise) {
            this.analystHudReadyPromise = null;
          }
          console.warn('[AnalystFloatingHud] Failed to initialize:', err);
          hudLoadError = err;
          return null;
        });
      this.analystHudReadyPromise = loadPromise;
      return loadPromise;
    };
    this.loadAnalystFloatingHud = loadHud;

    void loadHud();

    this.boundOpenAnalystHandler = (event: Event) => {
      event.preventDefault();
      const detail = (event as CustomEvent<{
        surface?: AnalystEntrySurface;
        signal?: AbortSignal;
        presentation?: Promise<boolean>;
      }>).detail;
      const surface: AnalystEntrySurface = detail?.surface ?? 'command-palette';
      const openEpoch = this.analystHudOpenEpoch;
      const ready = this.analystFloatingHud
        ? null
        : (this.ctx.isDestroyed || generation !== this.analystHudInitGeneration ? null : loadHud());
      void ready?.then((hud) => {
        if (hud || this.ctx.isDestroyed || generation !== this.analystHudInitGeneration || openEpoch !== this.analystHudOpenEpoch) return;
        reportOpenFailure('analyst')(hudLoadError);
      });
      const presentation = this.analystFloatingHud
        ? this.analystFloatingHud.open({ surface, angle: 'open', signal: detail?.signal })
        : (ready?.then((hud) => (
            hud && !this.ctx.isDestroyed && generation === this.analystHudInitGeneration && openEpoch === this.analystHudOpenEpoch
              ? hud.open({ surface, angle: 'open', signal: detail?.signal })
              : false
          )) ?? Promise.resolve(false));
      if (detail) {
        detail.presentation = presentation;
      }
    };
    window.addEventListener('wm:open-analyst', this.boundOpenAnalystHandler);
  }

  private async reconcileCheckoutReturnFocus(): Promise<void> {
    const state = loadCheckoutReturnState();
    if (!state || state.delivery.panelFocus !== 'pending') return;
    if (state.context.origin.kind !== 'mission-preview') return;

    const panelKey = state.context.origin.panelKey;
    const escaped = typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
      ? CSS.escape(panelKey)
      : panelKey.replace(/["\\]/g, '\\$&');
    document.querySelector<HTMLElement>(`[data-panel="${escaped}"]`)?.scrollIntoView({
      block: 'start',
      behavior: 'smooth',
    });

    try {
      const outcome = await waitUntilPanelLive({
        isLive: () => isCatalogPanelLive(panelKey, this.ctx.panels),
        signal: this.checkoutReturnFocusController.signal,
      });
      if (outcome !== 'live' || this.ctx.isDestroyed) return;
      const panel = this.ctx.panels[panelKey] as { getElement?: () => HTMLElement | null } | undefined;
      const instanceElement = panel?.getElement?.();
      const element = instanceElement?.isConnected
        ? instanceElement
        : document.querySelector<HTMLElement>(
          `[data-panel="${escaped}"]:not([data-deferred-panel])`,
        );
      if (!element?.isConnected || element.hasAttribute('data-deferred-panel')) return;
      element.scrollIntoView({ block: 'start', behavior: 'smooth' });
      element.tabIndex = -1;
      element.focus({ preventScroll: true });
      settleCheckoutReturnFocus();
    } catch (error) {
      if ((error as { name?: string }).name !== 'AbortError') {
        console.warn('[checkout] Failed to restore preview panel focus', error);
      }
    }
  }

  /**
   * Open one facility in the Strategic Storage Atlas ("Open in Storage Atlas"
   * from the map popup). The atlas is a deferred panel, so its element may not
   * exist yet: the request is parked in `pendingStorageFacilityId` and
   * delivered by `afterPanelMounted` once the chunk mounts, however long that
   * takes. A newer request replaces an older one; destroy() drops it.
   */
  public focusStorageFacility(facilityId: string): void {
    const key = STORAGE_ATLAS_PANEL_KEY;
    this.pendingStorageFacilityId = facilityId;
    this.mountDeferredPanel(key);
    const panel = this.ctx.panels[key];
    if (panel?.getElement().isConnected) {
      this.deliverPendingStorageFacility(panel);
      return;
    }
    // Still loading: bring the deferred shell into view so the user sees the
    // atlas arrive where the drawer will open.
    document.querySelector(`[data-panel="${key}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  private deliverPendingStorageFacility(panel: Panel): void {
    const facilityId = this.pendingStorageFacilityId;
    if (!facilityId || this.ctx.isDestroyed) return;
    this.pendingStorageFacilityId = null;
    // The atlas claims the detail event only while the user can see it
    // (Panel.isVisibleToUser), so make it visible first: expand a collapsed
    // panel and lift a mobile category filter that excludes it.
    panel.setCollapsed(false);
    window.dispatchEvent(new CustomEvent('wm:reveal-panel', { detail: { panelId: STORAGE_ATLAS_PANEL_KEY } }));
    window.dispatchEvent(new CustomEvent('energy:open-storage-facility-detail', {
      cancelable: true,
      detail: { facilityId },
    }));
    panel.getElement().scrollIntoView({ behavior: 'smooth', block: 'center' });
  }

  public focusSupplyChainChokepoint(chokepointId: string): void {
    const key = SUPPLY_CHAIN_PANEL_KEY;
    this.pendingSupplyChainChokepointId = chokepointId;
    this.pendingSupplyChainOpenRequest = captureQueuedOpenRequest();
    window.dispatchEvent(new CustomEvent('wm:reveal-panel', { detail: { panelId: key } }));
    const panel = this.ctx.panels[key];
    if (panel?.getElement().isConnected) {
      this.deliverPendingSupplyChainChokepoint(panel);
      return;
    }
    document.querySelector(`[data-panel="${key}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  private deliverPendingSupplyChainChokepoint(panel: Panel): void {
    const chokepointId = this.pendingSupplyChainChokepointId;
    if (!chokepointId || this.ctx.isDestroyed) return;
    const request = this.pendingSupplyChainOpenRequest ?? captureQueuedOpenRequest();
    this.pendingSupplyChainChokepointId = null;
    this.pendingSupplyChainOpenRequest = null;
    if (!panel.setCollapsed(false).ok) {
      panel.setCollapsed(false, { persist: false });
    }
    // Judge focus and scroll against the chip click, not this (possibly late) delivery.
    const stale = isQueuedOpenStale(request, panel.getElement());
    (panel as Partial<SupplyChainPanel>).openChokepoint?.(chokepointId, request);
    if (!stale) panel.getElement().scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    this.callbacks.primeVisiblePanelData();
  }

  /**
   * Open the Investigation War Room for a specific investigation.
   * When `transient` is true (e.g. from `?investigation=<id>` deep link),
   * snapshots the user's pre-investigation camera, layers, TabScope, and panel
   * enabled state in memory without mutating `panelSettings`, `STORAGE_KEYS.panels`,
   * `STORAGE_KEYS.mapLayers`, or `PanelTab.scope`.
   */
  public openInvestigationWarRoom(
    investigationId: string,
    options: { transient?: boolean } = {},
  ): void {
    if (this.ctx.isDestroyed) return;
    noteInvestigationOpenRequested();
    const key = INVESTIGATION_WAR_ROOM_PANEL_KEY;
    const transient = options.transient === true;

    if (transient) {
      if (!this.investigationOverlaySnapshot) {
        const mapState = this.ctx.map?.getState?.();
        const mapCenter = this.ctx.map?.getCenter?.() ?? null;
        this.investigationOverlaySnapshot = {
          camera: mapState
            ? { view: mapState.view, zoom: mapState.zoom, center: mapCenter }
            : null,
          layers: { ...this.ctx.mapLayers },
          scope: getActiveScope(),
          panelWasEnabled: Boolean(this.ctx.panelSettings[key]?.enabled),
        };
      }
      this.ctx.activeInvestigationOverlayId = investigationId;
    }

    this.pendingInvestigationDelivery = { investigationId, transient };
    this.ensureTransientWarRoomPlaceholder(key);
    this.applyPanelSettings();
    this.mountDeferredPanel(key);

    const panel = this.ctx.panels[key];
    if (panel?.getElement().isConnected) {
      this.deliverPendingInvestigation(panel);
    } else if (transient) {
      document.querySelector(`[data-panel="${key}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
    this.callbacks.syncUrlState?.();
  }

  private ensureTransientWarRoomPlaceholder(key: string): void {
    const deferred = this.deferredPanelMounts.get(key);
    if (!deferred || deferred.mounted) return;
    if (deferred.failed) {
      deferred.failed = false;
      deferred.retryAttempts = 0;
    }
    this.ensureDeferredPanelShell(key, deferred);
  }

  private ensureDeferredPanelShell(key: string, deferred: DeferredPanelMount): void {
    if (deferred.placeholder) return;
    const grid = this.getPanelMountGrid(key);
    if (!grid) return;
    deferred.placeholder = this.insertDeferredPanelShell(key, grid);
  }

  private insertDeferredPanelShell(key: string, grid: HTMLElement): HTMLElement {
    const placeholder = createDeferredPanelShell(
      key,
      this.ctx.panelSettings[key]?.name ?? key,
      this.getDeferredPanelShellFootprint(key),
    );
    // Match the lock footprint the panel will mount with: a static lock, or
    // the verdict of the last gating pass.
    if (this.staticallyLockedPanels.has(key)) {
      placeholder.classList.add('panel-is-locked');
    } else if (this.gatingPrincipal !== undefined) {
      const { reason } = this.gateReasonFor(key, getAuthState(), resolveBillingAwareGateReason(PanelGateReason.FREE_TIER));
      placeholder.classList.toggle('panel-is-locked', reason !== PanelGateReason.NONE);
    }
    applyPanelFontScale(placeholder, this.ctx.panelSettings[key]?.fontScale);
    this.insertByOrder(grid, placeholder, key);
    this.mobilePanelNav?.applyToNewPanel(placeholder);
    return placeholder;
  }

  private renderDeferredWarRoomFailureRecovery(key: string, deferred: DeferredPanelMount): void {
    if (key !== INVESTIGATION_WAR_ROOM_PANEL_KEY || !this.ctx.activeInvestigationOverlayId) return;
    const placeholder = deferred.placeholder;
    if (!placeholder) return;
    placeholder.removeAttribute('aria-hidden');
    placeholder.classList.remove('panel-collapsed');
    const content = placeholder.querySelector('.panel-content') ?? placeholder;
    content.replaceChildren();
    const wrap = document.createElement('div');
    wrap.className = 'wm-war-room-load-error';
    // The shell around it ignores the pointer.
    wrap.style.cssText = 'pointer-events:auto;padding:16px;display:flex;flex-direction:column;gap:10px;';
    const msg = document.createElement('p');
    msg.textContent = 'Unable to load the Investigation War Room module. Check your connection and retry, or exit back to your workspace.';
    msg.style.cssText = 'margin:0;font-size:12px;opacity:0.85;';
    const actions = document.createElement('div');
    actions.style.cssText = 'display:flex;gap:8px;flex-wrap:wrap;';
    const retryBtn = document.createElement('button');
    retryBtn.type = 'button';
    retryBtn.className = 'panel-action-btn';
    retryBtn.textContent = 'Retry';
    retryBtn.addEventListener('click', () => {
      if (this.deferredPanelMounts.get(key) !== deferred || deferred.mounted || this.ctx.isDestroyed) return;
      this.clearDeferredOnlineListener(deferred);
      deferred.failed = false;
      deferred.retryAttempts = 0;
      this.mountDeferredPanel(key);
    });
    const exitBtn = document.createElement('button');
    exitBtn.type = 'button';
    exitBtn.className = 'panel-action-btn';
    exitBtn.textContent = 'Exit War Room';
    exitBtn.addEventListener('click', () => {
      this.exitInvestigationOverlay();
    });
    actions.append(retryBtn, exitBtn);
    wrap.append(msg, actions);
    content.append(wrap);
    this.offerReload(actions);
  }

  public getActiveTabId(): string | null {
    return this.tabsState?.activeTabId ?? null;
  }

  /**
   * Exit transient `?investigation=<id>` War Room mode and restore the
   * pre-investigation snapshot in memory with zero persistence writes.
   */
  public exitInvestigationOverlay(): void {
    if (this.ctx.isDestroyed) return;
    const key = INVESTIGATION_WAR_ROOM_PANEL_KEY;
    const snap = this.investigationOverlaySnapshot;
    this.investigationOverlaySnapshot = null;
    this.pendingInvestigationDelivery = null;
    this.ctx.activeInvestigationOverlayId = null;
    const restoreReveal = this.restoreInvestigationReveal;
    this.restoreInvestigationReveal = null;

    if (snap) {
      this.ctx.mapLayers = { ...snap.layers };
      this.ctx.map?.setLayers(snap.layers);
      restoreActiveScope(snap.scope);
      if (snap.camera && this.ctx.map) {
        this.ctx.map.setView(snap.camera.view, snap.camera.zoom);
        if (snap.camera.center) {
          this.ctx.map.setCenter(snap.camera.center.lat, snap.camera.center.lon, snap.camera.zoom);
        }
      }
    }

    const panel = this.ctx.panels[key] as (Panel & {
      setTransientOverlayActive?: (active: boolean) => void;
      cancelPendingOverlayFetch?: () => void;
    }) | undefined;
    if (!this.ctx.panelSettings[key]?.enabled) {
      panel?.cancelPendingOverlayFetch?.();
      setActiveInvestigationSnapshot(null);
    } else {
      panel?.setTransientOverlayActive?.(false);
      panel?.setCollapsed(Boolean(loadPanelCollapsed()[key]), { persist: false });
    }
    this.applyPanelSettings();
    restoreReveal?.restore();
    if (this.callbacks.syncUrlStateNow) {
      this.callbacks.syncUrlStateNow();
    } else {
      this.callbacks.syncUrlState?.();
    }
  }

  /**
   * Promote an active transient `?investigation=<id>` overlay into a persisted
   * workspace panel after the user pins it. Restores the pre-overlay TabScope
   * and clears the transient snapshot so future transient overlays capture a
   * fresh baseline.
   */
  public promoteInvestigationOverlayToPinned(pinnedInvestigationId?: string): void {
    if (this.ctx.isDestroyed) return;
    const key = INVESTIGATION_WAR_ROOM_PANEL_KEY;
    const activeOverlayId = this.ctx.activeInvestigationOverlayId;
    const shouldPromoteOverlay = Boolean(activeOverlayId)
      && (!pinnedInvestigationId || activeOverlayId === pinnedInvestigationId);
    if (shouldPromoteOverlay) {
      const snap = this.investigationOverlaySnapshot;
      this.investigationOverlaySnapshot = null;
      this.restoreInvestigationReveal = null;
      this.pendingInvestigationDelivery = null;
      this.ctx.activeInvestigationOverlayId = null;
      if (snap) {
        restoreActiveScope(snap.scope);
      }
      const panel = this.ctx.panels[key] as (Panel & { setTransientOverlayActive?: (active: boolean) => void }) | undefined;
      panel?.setTransientOverlayActive?.(false);
    }
    this.applyPanelSettings();
    if (shouldPromoteOverlay) {
      if (this.callbacks.syncUrlStateNow) {
        this.callbacks.syncUrlStateNow();
      } else {
        this.callbacks.syncUrlState?.();
      }
    }
  }

  private deliverPendingInvestigation(panel: Panel): void {
    const pending = this.pendingInvestigationDelivery;
    if (!pending || this.ctx.isDestroyed) return;
    this.pendingInvestigationDelivery = null;

    panel.toggle(true);
    panel.setCollapsed(false, { persist: !pending.transient });
    window.dispatchEvent(new CustomEvent('wm:reveal-panel', { detail: { panelId: INVESTIGATION_WAR_ROOM_PANEL_KEY } }));
    const warRoom = panel as Panel & {
      openInvestigation?: (id: string, opts?: { transient?: boolean }) => Promise<void>;
    };
    if (typeof warRoom.openInvestigation === 'function') {
      void warRoom.openInvestigation(pending.investigationId, { transient: pending.transient });
    } else {
      window.dispatchEvent(new CustomEvent('wm:investigation-panel-deliver', {
        detail: { investigationId: pending.investigationId, transient: pending.transient },
      }));
    }
    if (panel.isVisibleToUser()) {
      const reveal = this.analystFloatingHud?.revealActionTarget(panel.getElement(), 'panel');
      if (
        pending.transient
        && reveal?.restore
        && (!this.restoreInvestigationReveal || this.restoreInvestigationReveal.sessionToken !== reveal.sessionToken)
      ) {
        this.restoreInvestigationReveal = { sessionToken: reveal.sessionToken, restore: reveal.restore };
      }
      panel.getElement().scrollIntoView({ behavior: 'smooth', block: reveal?.peeked ? 'start' : 'center' });
    }
  }

  /** Retire panel resources and watches, then settle pending entitlement verification. */
  destroy(): void {
    this.variantPlacementCleanup?.();
    this.variantPlacementCleanup = null;
    this.pendingStorageFacilityId = null;
    this.pendingSupplyChainChokepointId = null;
    this.pendingSupplyChainOpenRequest = null;
    this.pendingInvestigationDelivery = null;
    this.investigationOverlaySnapshot = null;
    this.restoreInvestigationReveal = null;
    this.checkoutReturnFocusController.abort();
    clearAllPendingCalls();
    this.applyTimeRangeFilterDebounced.cancel();
    this.unsubscribeRuntimeConfig?.();
    this.unsubscribeRuntimeConfig = null;
    this.unsubscribeAuth?.();
    this.unsubscribeAuth = null;
    this.unsubscribeWidgetAccess?.();
    this.unsubscribeWidgetAccess = null;
    this.proBlockUnsubscribe?.();
    this.proBlockUnsubscribe = null;
    this.proBlockEntitlementUnsubscribe?.();
    this.proBlockEntitlementUnsubscribe = null;
    this.proBlockAccessUnsubscribe?.();
    this.proBlockAccessUnsubscribe = null;
    this.addPanelBlockBtn = null;
    this.addPanelLabelEl = null;

    const destroyedTargets = new Set<{ destroy?: () => void }>();
    const destroyOnce = (target: { destroy?: () => void } | null | undefined): void => {
      if (!target || destroyedTargets.has(target)) return;
      destroyedTargets.add(target);
      // Isolate each destroy(): teardown runs over every registered panel, so a
      // single panel throwing must not abort the remaining panel/subscription/
      // overlay cleanup below (nor the rest of App.destroy(), which iterates
      // modules without its own try/catch).
      try {
        target.destroy?.();
      } catch (err) {
        console.error('[panel] destroy() threw during teardown', err);
      }
    };
    if (this.boundWidgetCreatorHandler) {
      this.ctx.container.removeEventListener('wm:open-widget-creator', this.boundWidgetCreatorHandler);
      this.boundWidgetCreatorHandler = null;
    }
    this.panelDragCleanupHandlers.forEach((cleanup) => cleanup());
    this.panelDragCleanupHandlers = [];
    for (const deferred of this.deferredPanelMounts.values()) {
      deferred.observer?.disconnect();
      if (deferred.retryTimer !== null) {
        clearInterval(deferred.retryTimer);
        deferred.retryTimer = null;
      }
      this.clearDeferredOnlineListener(deferred);
    }
    this.deferredPanelMounts.clear();
    this.lazyPanelRegistrations.clear();
    this.initiallyMountedEnabledPanelCount = 0;
    this.cancelScheduledLoadAllIdle();
    if (this.scheduledLoadAllRaf !== null) {
      cancelAnimationFrame(this.scheduledLoadAllRaf);
      this.scheduledLoadAllRaf = null;
    }
    if (this.criticalBannerEl) {
      this.criticalBannerEl.remove();
      this.criticalBannerEl = null;
    }
    this.mobilePanelNav?.destroy();
    this.mobilePanelNav = null;
    if (this.boundOpenAnalystHandler) {
      window.removeEventListener('wm:open-analyst', this.boundOpenAnalystHandler);
      this.boundOpenAnalystHandler = null;
    }
    if (this.boundRevealPanelHandler) {
      window.removeEventListener('wm:reveal-panel', this.boundRevealPanelHandler);
      this.boundRevealPanelHandler = null;
    }
    this.analystHudInitGeneration += 1;
    this.analystHudOpenEpoch += 1;
    this.analystHudReadyPromise = null;
    this.loadAnalystFloatingHud = null;
    this.analystMobileStripPlaceholder?.remove();
    this.analystMobileStripPlaceholder = null;
    this.analystFloatingHud?.destroy();
    this.analystFloatingHud = null;
    this.mobileMapCollapseBtn = null;
    this.panelTabBar?.destroy();
    this.panelTabBar = null;
    this.unsubscribeScope?.();
    this.unsubscribeScope = null;
    this.unsubscribeFocusEntitlement?.();
    this.unsubscribeFocusEntitlement = null;
    this.focusEditor?.close();
    this.focusEditor = null;
    this.focusBar?.destroy();
    this.focusBar = null;
    this.unregisterExportFlush?.();
    this.unregisterExportFlush = null;
    if (this.boundTabsStorageHandler) {
      window.removeEventListener('storage', this.boundTabsStorageHandler);
      this.boundTabsStorageHandler = null;
    }
    // Clean up happy variant panels
    destroyOnce(this.ctx.tvMode);
    this.ctx.tvMode = null;
    destroyOnce(this.ctx.countersPanel);
    this.ctx.countersPanel = null;
    destroyOnce(this.ctx.progressPanel);
    this.ctx.progressPanel = null;
    destroyOnce(this.ctx.breakthroughsPanel);
    this.ctx.breakthroughsPanel = null;
    destroyOnce(this.ctx.heroPanel);
    this.ctx.heroPanel = null;
    destroyOnce(this.ctx.digestPanel);
    this.ctx.digestPanel = null;
    destroyOnce(this.ctx.speciesPanel);
    this.ctx.speciesPanel = null;
    destroyOnce(this.ctx.positivePanel);
    this.ctx.positivePanel = null;
    destroyOnce(this.ctx.renewablePanel);
    this.ctx.renewablePanel = null;

    // Clean up aviation components
    destroyOnce(this.aviationCommandBar);
    this.aviationCommandBar = null;

    // Destroy every registered panel exactly once, including lazy-created
    // and self-fetching panels that own subscriptions, intervals, or aborts.
    for (const preview of this.missionPreviews.values()) {
      preview.destroy();
    }
    this.missionPreviews.clear();
    for (const panel of Object.values(this.ctx.panels)) {
      destroyOnce(panel);
    }
    for (const key of Object.keys(this.ctx.panels)) {
      delete this.ctx.panels[key];
    }
    // News panels are the same instances just destroyed above; drop the
    // secondary index so it never hands out a torn-down panel post-destroy.
    for (const key of Object.keys(this.ctx.newsPanels)) {
      delete this.ctx.newsPanels[key];
    }
    // lazyPanelRegistrations was cleared above, so the category→panel-key registry
    // must reset too: a re-init re-registers from scratch and would otherwise skip
    // recording keys it believes are already mapped.
    this.ctx.newsCategoryPanelKeys.clear();

    // Clean up billing subscription watch + entitlement subscription
    destroySubscriptionWatch();
    destroyEntitlementSubscription();
    // Final teardown owns the terminal verdict; account rebinds keep verification pending.
    markEntitlementVerificationUnavailable();

    // Clean up entitlement change listener
    this.unsubscribeEntitlementChange?.();
    this.unsubscribeEntitlementChange = null;

    // Clean up subscription-change gating listener (#4771)
    this.unsubscribeSubscriptionChange?.();
    this.unsubscribeSubscriptionChange = null;

    // Clean up payment failure banner subscription
    this.unsubscribePaymentFailureBanner?.();
    this.unsubscribePaymentFailureBanner = null;

    this.proActivationController.destroy();
    this.passkeyOfferController.destroy();
    this.destroyGitHubStarPrompt?.();
    this.destroyGitHubStarPrompt = null;

    removeResponsiveZoneListener(this.responsiveZoneListener);
    this.responsiveZoneListener = null;
  }

  /** Ask again at once: this tab just joined a team. */
  reloadTeamDashboards(): void {
    void this.team.reload({ fresh: true });
  }

  /** Reactively update premium panel gating based on auth state. */
  private updatePanelGating(state: AuthSession): void {
    // Also invalidate requests and queued calls when Telegram has not mounted yet.
    if (this.ctx.isDesktopApp && !hasPremiumAccess(state)) clearTelegramIntelCache();
    // #4771: resolve the billing-aware refinement of FREE_TIER once per pass
    // — the inputs (subscription/entitlement snapshots, now) are invariant
    // across the panel loop, and a single Date.now() keeps every panel on
    // the same verdict at a period-end boundary.
    const billingAwareFreeTier = resolveBillingAwareGateReason(PanelGateReason.FREE_TIER);
    for (const [key, panel] of Object.entries(this.ctx.panels)) {
      // A static lock (lazyPanel lockedFeatures) is decided at boot and holds
      // until reload. These panels are not gated, so their verdict is NONE and
      // unlocking them here would open a locked panel whose setup never ran.
      if (this.staticallyLockedPanels.has(key)) continue;
      const { isPremium, reason } = this.gateReasonFor(key, state, billingAwareFreeTier);

      const gatedPanel = panel as Panel;
      const principal = state.user?.id ?? null;
      const principalChanged = this.gatingPrincipal !== undefined && this.gatingPrincipal !== principal;
      const hadUnlockedPayload = isPremium && this.premiumPanelsUnlocked.has(key);
      if (hadUnlockedPayload && (principalChanged || reason !== PanelGateReason.NONE)) {
        gatedPanel.clearSensitiveContent();
      }

      if (reason === PanelGateReason.NONE) {
        // Bind before unlock so a snapshot taken under another user is refused.
        gatedPanel.bindContentPrincipal(principal);
        gatedPanel.unlockPanel();
        if (isPremium) this.premiumPanelsUnlocked.add(key);
      } else {
        // Snapshot while the previous principal is still bound, then record
        // the user who is now locked out.
        const onAction = resolveGateAction(reason, {
          panelKey: key,
          openAuthModal: () => this.ctx.authModal?.open(),
        });
        gatedPanel.showGatedCta(reason, onAction);
        gatedPanel.bindContentPrincipal(principal);
        this.premiumPanelsUnlocked.delete(key);
      }
    }
    // A locked panel takes one grid row (main.css, .panel-is-locked). Give a
    // deferred shell the same footprint now, so a panel that mounts locked
    // into it does not shrink and pull the panels below it up.
    for (const [key, deferred] of this.deferredPanelMounts) {
      if (!deferred.placeholder) continue;
      const { reason } = this.gateReasonFor(key, state, billingAwareFreeTier);
      deferred.placeholder.classList.toggle('panel-is-locked', this.staticallyLockedPanels.has(key) || reason !== PanelGateReason.NONE);
    }
    this.gatingPrincipal = state.user?.id ?? null;
    // Also retries a failed team load for the same user.
    this.team.setPrincipal(state.user?.id ?? null, getEntitlementState()?.planKey ?? null);

    // KTD8: the tab cap rides the SAME pass, so it re-evaluates on both
    // subscribeAuthState and onEntitlementChange (plus onSubscriptionChange).
    // An auth-only subscription would miss the post-checkout snapshot — the
    // bug documented at the proBlock wiring below.
    this.updateTabCapLock();
    this.analystFloatingHud?.refresh();
    this.trackAnalystDiscovery(state);
  }

  private trackAnalystDiscovery(state: AuthSession): void {
    if (state.isPending) return;
    const surface = this.analystFloatingHud?.getLauncherSurface();
    if (!surface) return;
    const reason = getPanelGateReason(state, true);
    if (reason === PanelGateReason.ANONYMOUS) {
      trackAnalystDiscoveryAvailable('anonymous', surface);
    } else if (reason === PanelGateReason.FREE_TIER && state.user && hasSubscriptionSnapshotForUser(state.user.id)) {
      const entitlement = getEntitlementState();
      if (entitlement && deriveBillingUxState(getSubscription(), entitlement, Date.now()) === 'free') {
        trackAnalystDiscoveryAvailable('free', surface);
      }
    }
  }

  private gateReasonFor(
    key: string,
    state: AuthSession,
    billingAwareFreeTier: PanelGateReason,
  ): { isPremium: boolean; reason: PanelGateReason } {
    const isPremium = WEB_PREMIUM_PANELS.has(key)
      || (this.ctx.isDesktopApp && key === 'telegram-intel');
    let reason = getPanelGateReason(state, isPremium);

    // Clerk-pro-only panels: even when hasPremiumAccess() returns
    // true via API/tester key, these panels need a Clerk userId
    // bound to a PRO entitlement. We DO NOT trust client-side
    // entitlement state as an authoritative gate — the server-side
    // /api/latest-brief check is authoritative. We only downgrade
    // the gate reason here as AFFIRMATIVE DENIAL: when we KNOW
    // (snapshot loaded AND tier < 1) the user is free. In every
    // other case — snapshot not yet loaded, Convex subscription
    // skipped, transient failure — we leave the panel unlocked
    // and let the server 403 path drive the upgrade CTA inside
    // the panel's refresh() catch block.
    //
    // Prior iterations of this code tried the opposite — gating
    // positively on hasTier(1) — and locked legitimate Pro users
    // out whenever the Convex snapshot was late, skipped, or
    // failed. Affirmative-denial-only is the right shape: never
    // over-gate, accept the one-doomed-fetch-per-session cost
    // for API-key-only + free-Clerk users as the lesser harm.
    if (
      reason === PanelGateReason.NONE &&
      WEB_CLERK_PRO_ONLY_PANELS.has(key) &&
      getEntitlementState() !== null &&
      !hasTier(1)
    ) {
      reason = state.user ? PanelGateReason.FREE_TIER : PanelGateReason.ANONYMOUS;
    }

    // #4771: a FREE_TIER verdict for a customer with stale paid evidence
    // becomes a billing-state reason (verifying renewal / update payment /
    // resubscribe) so we never push a paying user toward duplicate checkout.
    if (reason === PanelGateReason.FREE_TIER) reason = billingAwareFreeTier;

    return { isPremium, reason };
  }

  /** #5159/#5205/#5201: storage access can throw (blocked cookies, sandboxed
   *  iframe) and this runs BEFORE the shell installs — an uncaught throw would
   *  strand users on the boot skeleton. loadFromStorage is try/catch-guarded;
   *  first-time mobile visitors see the map; it stays collapsed only for a
   *  viewer who collapsed it (the control or the Today tab saves 'true').
   *  Wire format stays 'true'/'false' (JSON booleans). */
  private static isMobileMapCollapsedPreferred(): boolean {
    return loadFromStorage<boolean>('mobile-map-collapsed', false) === true;
  }

  async renderLayout(): Promise<void> {
    const isGlobeMode = getStoredMapModePreference() === 'globe';
    // #5159: the collapsed-map cohort's #mapSection must be CREATED with
    // .collapsed — main.css sets the expanded mobile height with !important
    // inside a cascade layer, and layered !important beats any unlayered
    // pre-paint override (inverse of the normal-declaration rule), so the
    // html.wm-map-collapsed critical CSS can only cover the boot SKELETON.
    // Seeding the class here makes the runtime collapsed rule apply from the
    // section's first frame instead of ~150ms later via setupMobileMapToggle
    // (which shoved #panelsGrid up 698px, field CLS ~0.62 for this cohort).
    const mapStartsCollapsed = this.ctx.isMobile && PanelLayoutManager.isMobileMapCollapsedPreferred();
    // Render the persisted map side into the markup so a right-side map does
    // not flash on the left before EventHandlerManager.init() runs (#6417).
    const mapRightClassActive = (() => {
      try {
        const storedSide = localStorage.getItem('map-side');
        if (storedSide !== 'left' && storedSide !== 'right') return false;
        return mapRightClassForVisualSide(
          storedSide as MapVisualSide,
          document.documentElement.dir === 'rtl',
        );
      } catch {
        return false;
      }
    })();
    // Render the saved map width the same way: EventHandlerManager.init() runs
    // after the first paint, and applying it there moved the map, the sidebar
    // and every panel span. It re-clamps against the measured width later.
    const mapColWidthStyle = (() => {
      const stored = Number.parseFloat(safeStorageGet('map-col-width') ?? '');
      if (!Number.isFinite(stored)) return '';
      return ` style="--map-col-width: ${clampMapColWidthPercent(stored, window.innerWidth).toFixed(1)}%"`;
    })();
    const bootShellFootprint = import.meta.env.DEV ? captureBootShellFootprint(this.ctx.container) : null;
    const referenceOrigin = resolveDashboardSiteOrigin({
      isDesktopApp: this.ctx.isDesktopApp,
      hostname: window.location.hostname,
    });
    const referenceLinksHtml = dashboardReferenceAnchorsHtml(referenceOrigin);
    const pricingHref = `${referenceOrigin}/pro#pricing`;
    const externalSiteLinksHtml = DASHBOARD_EXTERNAL_SITE_LINKS.map(({ label, href }) => (
      `<a href="${href}" target="_blank" rel="noopener">${label}</a>`
    )).join('');

    markLcpDebug('wm:layout:render-start');
    document.documentElement.classList.add('wm-layout-hydrated');
    setTrustedHtml(this.ctx.container, trustedHtml(`
      <a href="#main" class="skip-link">Skip to main content</a>
      <div id="proBannerSlot" class="pro-banner-slot" aria-live="polite"></div>
      <div class="header" role="banner">
        <div class="header-left">
          <div class="variant-switcher">${(() => {
        const local = this.ctx.isDesktopApp || location.hostname === 'localhost' || location.hostname === '127.0.0.1';
        const inIframe = window.self !== window.top;
        const vHref = (v: keyof typeof VARIANT_SWITCHER_DASHBOARD_URLS) =>
          variantSwitcherHref(v, SITE_VARIANT, local);
        const vTarget = (v: string) => !local && SITE_VARIANT !== v && inIframe ? 'target="_blank" rel="noopener"' : '';
        return `
            <a href="${vHref('full')}"
               class="variant-option ${SITE_VARIANT === 'full' ? 'active' : ''}"
               data-variant="full"
               ${vTarget('full')}
               title="${t('header.world')}${SITE_VARIANT === 'full' ? ` ${t('common.currentVariant')}` : ''}">
              <span class="variant-icon">🌍</span>
              <span class="variant-label">${t('header.world')}</span>
            </a>
            <span class="variant-divider"></span>
            <a href="${vHref('tech')}"
               class="variant-option ${SITE_VARIANT === 'tech' ? 'active' : ''}"
               data-variant="tech"
               ${vTarget('tech')}
               title="${t('header.tech')}${SITE_VARIANT === 'tech' ? ` ${t('common.currentVariant')}` : ''}">
              <span class="variant-icon">💻</span>
              <span class="variant-label">${t('header.tech')}</span>
            </a>
            <span class="variant-divider"></span>
            <a href="${vHref('finance')}"
               class="variant-option ${SITE_VARIANT === 'finance' ? 'active' : ''}"
               data-variant="finance"
               ${vTarget('finance')}
               title="${t('header.finance')}${SITE_VARIANT === 'finance' ? ` ${t('common.currentVariant')}` : ''}">
              <span class="variant-icon">📈</span>
              <span class="variant-label">${t('header.finance')}</span>
            </a>
            <span class="variant-divider"></span>
            <a href="${vHref('commodity')}"
               class="variant-option ${SITE_VARIANT === 'commodity' ? 'active' : ''}"
               data-variant="commodity"
               ${vTarget('commodity')}
               title="${t('header.commodity')}${SITE_VARIANT === 'commodity' ? ` ${t('common.currentVariant')}` : ''}">
              <span class="variant-icon">⛏️</span>
              <span class="variant-label">${t('header.commodity')}</span>
            </a>
            <span class="variant-divider"></span>
            <a href="${vHref('energy')}"
               class="variant-option ${SITE_VARIANT === 'energy' ? 'active' : ''}"
               data-variant="energy"
               ${vTarget('energy')}
               title="${t('header.energy')}${SITE_VARIANT === 'energy' ? ` ${t('common.currentVariant')}` : ''}">
              <span class="variant-icon">⚡</span>
              <span class="variant-label">${t('header.energy')}</span>
            </a>
            <span class="variant-divider"></span>
            <a href="${vHref('happy')}"
               class="variant-option ${SITE_VARIANT === 'happy' ? 'active' : ''}"
               data-variant="happy"
               ${vTarget('happy')}
               title="Good News${SITE_VARIANT === 'happy' ? ` ${t('common.currentVariant')}` : ''}">
              <span class="variant-icon">☀️</span>
              <span class="variant-label">Good News</span>
            </a>`;
      })()}</div>
          <span class="logo">MONITOR</span><span class="logo-mobile">World Monitor</span><span class="version">v${__APP_VERSION__}</span>${BETA_MODE ? '<span class="beta-badge">BETA</span>' : ''}
          <a href="https://x.com/eliehabib" target="_blank" rel="noopener" class="credit-link">
            <svg class="x-logo" width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z"/></svg>
            <span class="credit-text">@eliehabib</span>
          </a>
          <a href="https://github.com/koala73/worldmonitor" target="_blank" rel="noopener" class="github-link" title="${t('header.viewOnGitHub')}" aria-label="${t('header.viewOnGitHub')}">
            <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z"/></svg>
          </a>
          <button class="mobile-settings-btn" id="mobileSettingsBtn" title="${t('header.settings')}" aria-label="${t('header.settings')}">
            <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>
          </button>
          <div class="status-indicator">
            <span class="status-dot"></span>
            <span>${t('header.live')}</span>
          </div>
          <div class="region-selector">
            <select id="regionSelect" class="region-select" aria-label="${t('header.selectRegion')}">
              <option value="global">${t('components.deckgl.views.global')}</option>
              <option value="america">${t('components.deckgl.views.americas')}</option>
              <option value="mena">${t('components.deckgl.views.mena')}</option>
              <option value="eu">${t('components.deckgl.views.europe')}</option>
              <option value="asia">${t('components.deckgl.views.asia')}</option>
              <option value="latam">${t('components.deckgl.views.latam')}</option>
              <option value="africa">${t('components.deckgl.views.africa')}</option>
              <option value="oceania">${t('components.deckgl.views.oceania')}</option>
            </select>
          </div>
          <span id="missionPresetMount" class="mission-preset-mount"></span>
          <button class="mobile-search-btn" id="mobileSearchBtn" type="button" aria-label="${t('header.searchMobilePlaceholder', { defaultValue: 'Search country, topic…' })}">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
            <span class="mobile-search-placeholder">${t('header.searchMobilePlaceholder', { defaultValue: 'Search country, topic…' })}</span>
          </button>
        </div>
        <div class="header-right">
          <button class="search-btn" id="searchBtn" type="button" aria-label="${t('header.searchPlaceholder', { defaultValue: 'Search country, topic, ticker, panel…' })}">
            <svg class="search-btn-icon" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
            <span class="search-btn-placeholder">${t('header.searchPlaceholder', { defaultValue: 'Search country, topic, ticker, panel…' })}</span>
            <kbd>⌘K</kbd>
          </button>
          ${this.ctx.isDesktopApp ? '' : `<button class="copy-link-btn" id="copyLinkBtn">${t('header.copyLink')}</button>`}
          ${this.ctx.isDesktopApp ? '' : `<button class="copy-link-btn embed-link-btn" id="embedLinkBtn">${t('header.embed')}</button>`}
          ${this.ctx.isDesktopApp ? '' : `<button class="fullscreen-btn" id="fullscreenBtn" title="${t('header.fullscreen')}" aria-label="${t('header.fullscreen')}">${renderExpandIconSvg(14)}</button>`}
          ${SITE_VARIANT === 'happy' ? `<button class="tv-mode-btn" id="tvModeBtn" title="TV Mode (Shift+T)" aria-label="TV Mode"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="3" width="20" height="14" rx="2" ry="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/></svg></button>` : ''}
          <span id="unifiedSettingsMount"></span>
          <span id="authWidgetMount" class="auth-widget-mount"></span>
        </div>
      </div>
      <div class="mobile-menu-overlay" id="mobileMenuOverlay"></div>
      <nav class="mobile-menu" id="mobileMenu" aria-label="Menu">
        <div class="mobile-menu-header">
          <span class="mobile-menu-title">WORLD MONITOR</span>
          <button class="mobile-menu-close" id="mobileMenuClose" aria-label="Close menu">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
          </button>
        </div>
        <div class="mobile-menu-divider"></div>
        <div class="mobile-menu-account" aria-label="Account">
          <span class="mobile-menu-account-icon" aria-hidden="true">◯</span>
          <div id="mobileAuthWidgetMount"></div>
          <button class="mobile-auth-fallback" id="mobileAuthFallback" type="button">Sign In</button>
        </div>
        <div class="mobile-menu-divider"></div>
        ${(() => {
        const variants = [
          { key: 'full', icon: '🌍', label: t('header.world') },
          { key: 'tech', icon: '💻', label: t('header.tech') },
          { key: 'finance', icon: '📈', label: t('header.finance') },
          { key: 'commodity', icon: '⛏️', label: t('header.commodity') },
          { key: 'energy', icon: '⚡', label: t('header.energy') },
          { key: 'happy', icon: '☀️', label: 'Good News' },
        ];
        return variants.map(v =>
          `<button class="mobile-menu-item mobile-menu-variant ${v.key === SITE_VARIANT ? 'active' : ''}" data-variant="${v.key}">
            <span class="mobile-menu-item-icon">${v.icon}</span>
            <span class="mobile-menu-item-label">${v.label}</span>
            ${v.key === SITE_VARIANT ? '<span class="mobile-menu-check">✓</span>' : ''}
          </button>`
        ).join('');
      })()}
        <div class="mobile-menu-divider"></div>
        <button class="mobile-menu-item" id="mobileMenuRegion">
          <span class="mobile-menu-item-icon">🌐</span>
          <span class="mobile-menu-item-label">${t('components.deckgl.views.global')}</span>
          <span class="mobile-menu-chevron">▸</span>
        </button>
        <button class="mobile-menu-item" id="mobileMenuMission">
          <span class="mobile-menu-item-icon">◎</span>
          <span class="mobile-menu-item-label">Mission</span>
          <span class="mobile-menu-chevron">▸</span>
        </button>
        <div class="mobile-menu-divider"></div>
        <button class="mobile-menu-item" id="mobileMenuSettings">
          <span class="mobile-menu-item-icon">⚙️</span>
          <span class="mobile-menu-item-label">${t('header.settings')}</span>
        </button>
        <button class="mobile-menu-item" id="mobileMenuTheme">
          <span class="mobile-menu-item-icon">${getCurrentTheme() === 'dark' ? '☀️' : '🌙'}</span>
          <span class="mobile-menu-item-label">${getCurrentTheme() === 'dark' ? 'Light Mode' : 'Dark Mode'}</span>
        </button>
        <a class="mobile-menu-item" href="https://x.com/eliehabib" target="_blank" rel="noopener">
          <span class="mobile-menu-item-icon"><svg class="x-logo" width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z"/></svg></span>
          <span class="mobile-menu-item-label">@eliehabib</span>
        </a>
        <div class="mobile-menu-divider"></div>
        <div class="mobile-menu-footer-links">
          ${referenceLinksHtml}
          <a href="${pricingHref}" target="_blank" rel="noopener">Pricing</a>
          ${externalSiteLinksHtml}
        </div>
        <div class="mobile-menu-version">v${__APP_VERSION__}</div>
      </nav>
      <div class="region-sheet-backdrop" id="regionSheetBackdrop"></div>
      <div class="region-bottom-sheet" id="regionBottomSheet">
        <div class="region-sheet-header">${t('header.selectRegion')}</div>
        <div class="region-sheet-divider"></div>
        ${[
        { value: 'global', label: t('components.deckgl.views.global') },
        { value: 'america', label: t('components.deckgl.views.americas') },
        { value: 'mena', label: t('components.deckgl.views.mena') },
        { value: 'eu', label: t('components.deckgl.views.europe') },
        { value: 'asia', label: t('components.deckgl.views.asia') },
        { value: 'latam', label: t('components.deckgl.views.latam') },
        { value: 'africa', label: t('components.deckgl.views.africa') },
        { value: 'oceania', label: t('components.deckgl.views.oceania') },
      ].map(r =>
        `<button class="region-sheet-option ${r.value === 'global' ? 'active' : ''}" data-region="${r.value}">
          <span>${r.label}</span>
          <span class="region-sheet-check">${r.value === 'global' ? '✓' : ''}</span>
        </button>`
      ).join('')}
      </div>
      <div class="dashboard-navigation-row">
        <div class="dashboard-tabs-mount" id="panelTabsMount"></div>
        <div class="tablet-variant-mount"></div>
      </div>
      <main id="main" tabindex="-1" class="main-content${mapRightClassActive ? ' map-right' : ''}"${mapColWidthStyle}>
        <div class="map-section${mapStartsCollapsed ? ' collapsed' : ''}" id="mapSection">
          <div class="panel-header">
            <div class="panel-header-left">
              <span class="panel-title">${escapeHtml(getPanelDisplayName('map'))}</span>
            </div>
            <span class="header-clock" id="headerClock" translate="no"></span>
            <div class="map-header-actions">
              <div class="map-dimension-toggle" id="mapDimensionToggle">
                <button class="map-dim-btn${isGlobeMode ? '' : ' active'}" data-mode="flat" title="2D Map">2D</button>
                <button class="map-dim-btn${isGlobeMode ? ' active' : ''}" data-mode="globe" title="3D Globe">3D</button>
              </div>
              <button class="map-pin-btn map-side-btn" id="mapSideBtn" title="Move map to the right side">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2"/><path d="M15 3v18"/></svg>
              </button>
              <button class="map-pin-btn" id="mapFullscreenBtn" title="Fullscreen">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M8 3H5a2 2 0 0 0-2 2v3"/><path d="M21 8V5a2 2 0 0 0-2-2h-3"/><path d="M3 16v3a2 2 0 0 0 2 2h3"/><path d="M16 21h3a2 2 0 0 0 2-2v-3"/></svg>
              </button>
              <button class="map-pin-btn" id="mapPinBtn" title="${t('header.pinMap')}">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
                  <path d="M12 17v5M9 10.76a2 2 0 01-1.11 1.79l-1.78.9A2 2 0 005 15.24V16a1 1 0 001 1h12a1 1 0 001-1v-.76a2 2 0 00-1.11-1.79l-1.78-.9A2 2 0 0115 10.76V7a1 1 0 011-1 1 1 0 001-1V4a1 1 0 00-1-1H8a1 1 0 00-1 1v1a1 1 0 001 1 1 1 0 011 1v3.76z"/>
                </svg>
              </button>
            </div>
          </div>
          <div class="map-container" id="mapContainer"></div>
          ${SITE_VARIANT === 'happy' ? '<button class="tv-exit-btn" id="tvExitBtn">Exit TV Mode</button>' : ''}
          <div class="map-resize-handle" id="mapResizeHandle"></div>
          <div class="map-bottom-grid" id="mapBottomGrid"></div>
        </div>
        <div class="map-width-resize-handle" id="mapWidthResizeHandle"></div>
        <div class="panels-grid" id="panelsGrid" role="tabpanel" aria-label="Dashboard panels"></div>
      </main>
      <nav class="mobile-tab-bar" id="mobileTabBar" aria-label="Primary">
        <button class="mobile-tab active" type="button" data-mobile-tab="today" aria-current="page">
          <span class="mobile-tab-icon" aria-hidden="true">◉</span><span>Today</span>
        </button>
        <button class="mobile-tab" type="button" data-mobile-tab="map">
          <span class="mobile-tab-icon" aria-hidden="true">◎</span><span>Map</span>
        </button>
        <button class="mobile-tab" type="button" data-mobile-tab="search">
          <span class="mobile-tab-icon" aria-hidden="true">⌕</span><span>Search</span>
        </button>
        <button class="mobile-tab" type="button" data-mobile-tab="alerts">
          <span class="mobile-tab-icon" aria-hidden="true">△</span><span>Alerts</span>
        </button>
        <button class="mobile-tab" type="button" data-mobile-tab="more">
          <span class="mobile-tab-icon" aria-hidden="true">•••</span><span>More</span>
        </button>
      </nav>
      <footer class="site-footer" aria-label="World Monitor status">
        <span class="site-footer-meta">
          <span class="site-footer-version">v${__APP_VERSION__}</span>
          <span class="site-footer-copy">&copy; ${new Date().getFullYear()} World Monitor</span>
          ${this.ctx.isDesktopApp ? '' : `<span id="footerDownloadMount"></span>`}
        </span>
      </footer>
    `, "legacy direct innerHTML migration"));
    // Move the same links so navigation, analytics and focus targets stay shared.
    this.variantPlacementCleanup?.();
    const switcher = this.ctx.container.querySelector('.variant-switcher');
    const headerLeft = this.ctx.container.querySelector('.header-left');
    const tabletMount = this.ctx.container.querySelector('.tablet-variant-mount');
    const tabletWidth = window.matchMedia('(min-width: 768px) and (max-width: 980px)');
    const placeSwitcher = () => {
      if (!switcher || !headerLeft || !tabletMount) return;
      if (tabletWidth.matches) tabletMount.append(switcher);
      else headerLeft.prepend(switcher);
    };
    placeSwitcher();
    tabletWidth.addEventListener('change', placeSwitcher);
    this.variantPlacementCleanup = () => tabletWidth.removeEventListener('change', placeSwitcher);
    // Mark AFTER the innerHTML swap so the timestamp reflects when the new shell
    // DOM is actually live — placing it before setTrustedHtml recorded a time
    // earlier than any LCP candidate in the new shell, making it useless for
    // ordering the LCP element against the shell swap (PR #4512 review).
    markLcpDebug('wm:layout:shell-replaced');
    const panelsGrid = document.getElementById('panelsGrid');
    if (panelsGrid) observePanelGridColumns(panelsGrid);

    // Skip link: explicitly move focus to <main> on activation. Native
    // fragment focus on a tabindex="-1" target is inconsistent across
    // browsers, so drive it directly to guarantee keyboard users land in the
    // main content (WCAG 2.4.1).
    this.ctx.container.querySelector('.skip-link')?.addEventListener('click', (e) => {
      e.preventDefault();
      const main = document.getElementById('main');
      if (main) {
        main.focus();
        main.scrollIntoView({ block: 'start' });
      }
    });

    // Mount the chip nav and persistent analyst briefing strip before createPanels() yields
    // so mobile layout paints without a post-await shift.
    this.setupAnalystFloatingHud();
    if (this.ctx.isMobile) this.setupMobilePanelNav();

    await this.createPanels();

    this.initPanelTabs();
    const deepLinkInvestigation = this.ctx.initialUrlState?.investigation;
    if (deepLinkInvestigation) {
      this.openInvestigationWarRoom(deepLinkInvestigation, { transient: true });
    }
    if (import.meta.env.DEV && bootShellFootprint) warnOnBootShellFootprintDrift(bootShellFootprint);

    if (this.ctx.isMobile) {
      this.setupMobileMapToggle();
      this.mobilePanelNav?.refresh();
    }
  }

  // ============================================
  // Dashboard tabs — named, persistent panel workspaces
  // ============================================

  /** Dashboard workspaces always include at least one tab. */
  public getDashboardTabCount(): number {
    if (this.tabsState) return Math.max(1, this.tabsState.tabs.length);
    const stored = loadTabsState();
    return stored?.tabs.length ?? 1;
  }

  /**
   * The stored tabs, opened on the tab the live panel keys describe. Another
   * window can have written those keys last, for a tab other than the one
   * stored as active; showing them under the stored tab would save one tab's
   * layout as another's.
   */
  private loadInitialTabs(): TabsState | null {
    const state = loadTabsState();
    const owner = safeStorageGet(LIVE_LAYOUT_TAB_KEY);
    if (state && owner && state.tabs.some((tab) => tab.id === owner)) state.activeTabId = owner;
    return state;
  }

  /** Another window wrote a key this one also keeps in memory. */
  private handleTabsStorage(event: Pick<StorageEvent, 'key' | 'newValue' | 'oldValue'>): void {
    if (this.ctx.isDestroyed || !this.tabsState || !event.newValue) return;
    if (event.key === TABS_STORAGE_KEY) {
      this.adoptStoredTabs();
      return;
    }
    const isPanels = event.key === STORAGE_KEYS.panels;
    if (!isPanels && event.key !== this.ctx.PANEL_ORDER_KEY && event.key !== `${this.ctx.PANEL_ORDER_KEY}-bottom-set`) return;
    this.ctx.liveLayout?.noteOtherWindowWrote(event.key, event.oldValue);
    if (this.ctx.liveLayout?.isForeign()) {
      this.adoptStoredTabs();
      // Account sync carries the layouts; a copy from here could be the older one.
      if (tabsBelongToAccount()) return;
      // The stored tab did not change, so this window's layout is the latest.
      const active = this.captureTabsForSync()?.tabs.find((tab) => tab.id === this.tabsState!.activeTabId);
      if (active) {
        const { panelSettings, panelOrder, bottomSet } = active;
        storeTabLayout(active.id, { panelSettings, panelOrder, bottomSet });
      }
      return;
    }
    if (!isPanels) {
      this.applySavedPanelOrder();
      return;
    }
    // Not the event's value: a delayed event can carry another tab's panels.
    const panels = loadFromStorage<Record<string, PanelConfig>>(STORAGE_KEYS.panels, {});
    if (Object.keys(panels).length === 0) return;
    this.ctx.panelSettings = panels;
    this.applyPanelSettings();
    this.ctx.unifiedSettings?.refreshPanelToggles();
  }

  /**
   * Take the tabs another window stored. Every save writes all tabs, so a
   * window that kept its own copy would erase the other's new tabs and bring
   * back its deleted ones. Also called before each change here, because a
   * frozen window gets no storage events.
   *
   * While the live keys hold another tab, this window's stored tab is newer
   * than its screen if it changed since this window last read it.
   *
   * Not while account sync runs: it merges the windows, and a delete taken
   * from storage without its record would read as a tab lost.
   */
  private adoptStoredTabs(): void {
    const mine = this.tabsState;
    if (!mine || tabsUnsaved || tabsBelongToAccount()) return;
    const read = readStoredTabs();
    if (!read.ok || !read.state) return;
    const next = read.state;
    const before = mine.tabs.find((tab) => tab.id === mine.activeTabId);
    let active = next.tabs.find((tab) => tab.id === mine.activeTabId);
    const removed = !active;
    if (!active) {
      const index = mine.tabs.findIndex((tab) => tab.id === mine.activeTabId);
      const left = mine.tabs.slice(0, Math.max(0, index)).reverse();
      active = left.map((tab) => next.tabs.find((candidate) => candidate.id === tab.id)).find(Boolean) ?? next.tabs[0]!;
      if (this.ctx.activeInvestigationOverlayId) this.exitInvestigationOverlay();
    }
    next.activeTabId = active.id;
    if (removed) this.readLiveLayoutInto(active);
    this.tabsState = next;
    if (removed || JSON.stringify(before?.scope) !== JSON.stringify(active.scope)) restoreActiveScope(active.scope ?? null);
    if (removed || JSON.stringify(before?.panelFilters) !== JSON.stringify(active.panelFilters)) this.applyTabPanelFilters(active.panelFilters);
    if (removed) {
      this.applyTabPanelState(active.panelSettings, active.panelOrder, active.bottomSet);
      if (before) showToast(t('dashboardTabs.tabDeleted', { name: before.name }));
    } else if (this.ctx.liveLayout?.isForeign() && before && tabLayoutJson(before) !== tabLayoutJson(active)) {
      this.applyTabPanelState(active.panelSettings, active.panelOrder, active.bottomSet, false);
    }
    this.panelTabBar?.refresh();
    this.updateTabCapLock();
  }

  /** A tab another window has open is newer in the live keys than in its snapshot. */
  private readLiveLayoutInto(tab: PanelTab): void {
    if (this.ctx.liveLayout?.owner() !== tab.id) return;
    const panelSettings = loadFromStorage<Record<string, PanelConfig>>(STORAGE_KEYS.panels, {});
    if (Object.keys(panelSettings).length === 0) return;
    const [panelsStale, orderStale, bottomSetStale] = this.ctx.liveLayout.stale(tab.id);
    if (!panelsStale) tab.panelSettings = panelSettings;
    if (!orderStale) tab.panelOrder = this.getSavedPanelOrder();
    if (!bottomSetStale) tab.bottomSet = [...this.getSavedBottomSet()];
  }

  private createLiveLayout(): LiveLayout {
    return new LiveLayout(
      () => this.tabsState?.activeTabId ?? null,
      this.ctx.PANEL_ORDER_KEY,
      () => ({
        panels: this.ctx.panelSettings,
        order: this.livePanelOrder() ?? this.resolvedPanelOrder,
        bottomSet: Array.from(this.bottomSetMemory),
      }),
      (tabId) => {
        const stored = readStoredTabs();
        const tab = stored.ok ? stored.state?.tabs.find((candidate) => candidate.id === tabId) : undefined;
        if (!tab) return stored.ok;
        // This window's next save writes every tab from memory.
        const mine = this.tabsState?.tabs.find((candidate) => candidate.id === tabId);
        const [panelsStale, orderStale, bottomSetStale] = this.ctx.liveLayout!.stale(tabId);
        if (mine && panelsStale) tab.panelSettings = mine.panelSettings;
        if (mine && orderStale) tab.panelOrder = mine.panelOrder;
        if (mine && bottomSetStale) tab.bottomSet = mine.bottomSet;
        this.readLiveLayoutInto(tab);
        const { panelSettings, panelOrder, bottomSet } = tab;
        const layout = { panelSettings, panelOrder, bottomSet };
        if (mine) Object.assign(mine, structuredClone(layout));
        return storeTabLayout(tabId, layout);
      },
    );
  }

  private initPanelTabs(): void {
    const mount = document.getElementById('panelTabsMount');
    if (!mount) return;

    let state = this.loadInitialTabs();
    // Tab sync tells this page's tabs from another account's work by the
    // account they were loaded under; a first-run tab is no account's.
    const loadedFromStorage = state !== null;
    if (!state) {
      // First run — wrap the user's current layout in an initial tab so
      // nothing changes visually until they create a second tab.
      const initial: PanelTab = {
        id: generateTabId(),
        name: t('dashboardTabs.defaultName'),
        ...this.captureCurrentTabState().snapshot,
      };
      state = { activeTabId: initial.id, tabs: [initial] };
      saveTabsState(state);
    }
    this.tabsState = state;
    this.ctx.liveLayout = this.createLiveLayout();
    if (!this.boundTabsStorageHandler) {
      this.boundTabsStorageHandler = (event) => this.handleTabsStorage(event);
      window.addEventListener('storage', this.boundTabsStorageHandler);
    }
    if (loadedFromStorage) notePageTabsLoaded(this.captureTabsForSync());
    // A settings export reads storage, where the active tab's snapshot is only
    // refreshed on switch-away. Write the live layout into it first so the
    // backup carries the tab as it is now, not as it was at the last switch.
    this.unregisterExportFlush?.();
    this.unregisterExportFlush = registerSettingsExportFlush(() => {
      if (!this.tabsState) return;
      this.adoptStoredTabs();
      if (!this.snapshotActiveTab().persisted || !saveTabsState(this.tabsState).persisted) {
        throw new Error('Settings export could not save the current dashboard layout');
      }
    }, [
      `worldmonitor-tabs-v1:${SITE_VARIANT}`,
      STORAGE_KEYS.panels,
      this.ctx.PANEL_ORDER_KEY,
      this.ctx.PANEL_ORDER_KEY + '-bottom-set',
    ]);
    // Clamp stored snapshots to the current free-tier cap so a workspace saved
    // while Pro (or persisted before the cap existed) can't re-enable an
    // over-cap layout when the user later switches to it. Skips itself while
    // the tier is unresolved; the App-owned fallback counts as a settled free
    // answer and also re-runs this method for tabs not yet opened.
    this.healStoredTabSnapshots();

    this.panelTabBar = new PanelTabBar(() => this.tabsState!, {
      onSelect: (id) => { if (!this.switchToTab(id).persisted) this.reportNotSaved(); },
      onAdd: () => this.addTab(),
      onRename: (id, name) => { if (!this.renameTab(id, name).persisted) this.reportNotSaved(); },
      onDelete: (id) => { if (!this.deleteTab(id).persisted) this.reportNotSaved(); },
      hasNewTabPanels,
      onSaveNewTabPanels: () => this.saveActiveTabAsNewTabPanels(),
      onClearNewTabPanels: () => this.useDefaultNewTabPanels(),
      team: {
        view: () => this.teamDashboardsView(),
        onOpenMenu: () => { void this.team.reload(); },
        onOpen: (id) => this.openTeamDashboard(id),
        onShareTab: () => { void this.shareActiveTabWithTeam(); },
        onUpdateTab: () => this.updateActiveTabFromTeam(),
        onStopSharing: (id) => { void this.stopSharingTeamDashboard(id); },
      },
      focus: {
        isFocused: () => !!this.activeTab()?.scope,
        onClick: () => this.openFocusEditor('tabs'),
      },
    });
    mount.appendChild(this.panelTabBar.getElement());
    this.updateTabCapLock();
    this.initFocus();
  }

  // ============================================
  // Dashboard focus (#10453): countries a tab is about
  // ============================================

  private initFocus(): void {
    this.unsubscribeScope?.();
    this.focusBar?.destroy();
    this.focusBar = null;
    this.unsubscribeScope = subscribeScope((resolved) => this.onScopeChanged(resolved));
    // The bar's report action follows the plan, which can hydrate or lapse
    // after the bar is drawn.
    this.unsubscribeFocusEntitlement?.();
    this.unsubscribeFocusEntitlement = onEntitlementChange(() => this.focusBar?.render(getResolvedScope()));
    // Reload: the stored tab's focus becomes the active one. Not gated; see
    // restoreActiveScope.
    restoreActiveScope(this.activeTab()?.scope ?? null);
    this.seedAppliedPanelFilters();
    // createPanels() runs before the tabs load, so a panel that mounted
    // eagerly found no active tab and kept its default.
    this.applyTabPanelFilters(this.activeTab()?.panelFilters);
    this.onScopeChanged(getResolvedScope());
  }

  private focusMap(): FocusMapSync {
    return (this.focusMapSync ??= new FocusMapSync());
  }

  private onScopeChanged(resolved: ResolvedScope | null): void {
    if (this.ctx.isDestroyed) return;
    this.focusMap().onScopeChanged(resolved);
    for (const [key, panel] of Object.entries(this.ctx.panels ?? {})) {
      if (panel) applyScopeToPanel(key, panel);
    }
    this.panelTabBar?.refresh();
    if (focusUi) {
      this.renderFocusChrome(focusUi);
    } else if (resolved) {
      loadFocusUi().then(
        (ui) => this.renderFocusChrome(ui),
        (err: unknown) => console.error('[focus] focus UI failed to load', err),
      );
    }
  }

  /** The bar and every panel's "Not filtered" chip, for the focus active now. */
  private renderFocusChrome(ui: FocusUi): void {
    if (this.ctx.isDestroyed || !this.panelTabBar) return;
    const resolved = getResolvedScope();
    if (!this.focusBar) {
      this.focusBar = new ui.FocusBar({
        onEdit: () => this.openFocusEditor('bar'),
        onClear: () => this.setActiveTabFocus(null),
        canDraftAssessment: () => hasTravelRiskAssessmentForAccount(),
        onDraftAssessment: () => {
          const scope = getActiveScope();
          if (scope) void ui.openTripAssessmentForScope(scope);
        },
      });
      // Above the map and the grid, so it reads as a statement about the
      // whole tab and stays visible however the grid scrolls.
      document.getElementById('main')?.before(this.focusBar.getElement());
    }
    this.focusBar.render(resolved);
    for (const [key, panel] of Object.entries(this.ctx.panels ?? {})) {
      if (panel) ui.applyScopeNotice(key, panel, resolved);
    }
  }

  /**
   * Whether this account may set or edit a focus. The plan's own grant, or
   * the server's word that this teammate may publish focused dashboards: an
   * API Business seat holds a Pro snapshot locally, but its team plan
   * includes focus. Client-side only: a personal focus narrows data the plan
   * already receives, so this protects nothing (see src/services/tab-focus.ts).
   */
  private focusAllowed(): boolean {
    return canSetFocus() || this.team.dashboards?.team.focus === true;
  }

  /** Whether this account may set a focus; the mission presets that ask for countries read it. */
  public canFocus(): boolean {
    return this.focusAllowed();
  }

  /** Open the focus editor on the active tab (a mission preset asks for its countries). */
  public promptForFocus(onComplete?: () => void): void {
    this.openFocusEditor('tabs', onComplete);
  }

  public getActiveTabFocus(): TabScope | null {
    const scope = this.activeTab()?.scope;
    return scope ? structuredClone(scope) : null;
  }

  public restoreActiveTabFocus(scope: TabScope | null): void {
    this.focusMap().keepMapView(() => {
      this.setActiveTabFocus(scope, { suppressSuccessToast: true });
    });
  }

  /** Say a focus needs a plan this account lacks (a gated mission preset). */
  public showFocusGateNotice(): void {
    this.showFocusGate('tabs');
  }

  private showFocusGate(from: 'tabs' | 'bar'): void {
    trackGateHit('tab-focus');
    const auth = getAuthState();
    const reason = auth.user
      ? resolveBillingAwareGateReason(PanelGateReason.FREE_TIER)
      : PanelGateReason.ANONYMOUS;
    const onAction = resolveGateAction(reason, { openAuthModal: () => this.ctx.authModal?.open() });
    loadFocusUi().then((ui) => {
      if (this.ctx.isDestroyed) return;
      const copy = ui.focusGateCopy(reason);
      if (from === 'bar' && this.focusBar) this.focusBar.showGate(copy, onAction);
      else this.panelTabBar?.showFocusGateNotice(copy, onAction);
    }).catch(reportOpenFailure('focus'));
  }

  private openFocusEditor(from: 'tabs' | 'bar', onComplete?: () => void): void {
    const finish = (): void => {
      if (!onComplete) return;
      const cb = onComplete;
      onComplete = undefined;
      cb();
    };
    if (!this.tabsState || this.focusEditor) {
      finish();
      return;
    }
    if (!this.focusAllowed()) {
      this.showFocusGate(from);
      finish();
      return;
    }
    const tabId = this.tabsState.activeTabId;
    void readChunkModule(import('@/components/FocusEditor')).then(({ openFocusEditor }) => {
      // The tab can change while the chunk loads; edit only the tab it was opened for.
      if (this.ctx.isDestroyed || this.focusEditor || this.tabsState?.activeTabId !== tabId) {
        if (!this.ctx.isDestroyed) finish();
        return;
      }
      let handledByAction = false;
      this.focusEditor = openFocusEditor({
        initial: getActiveScope(),
        onSave: (scope) => {
          handledByAction = true;
          if (this.tabsState?.activeTabId === tabId) {
            this.setActiveTabFocus(scope, { suppressSuccessToast: Boolean(onComplete) });
          }
          finish();
        },
        onClear: () => {
          handledByAction = true;
          if (this.tabsState?.activeTabId === tabId) {
            this.setActiveTabFocus(null, { suppressSuccessToast: Boolean(onComplete) });
          }
          finish();
        },
        onClose: () => {
          this.focusEditor = null;
          queueMicrotask(() => {
            if (!handledByAction && !this.ctx.isDestroyed) finish();
          });
        },
      });
    }).catch((err) => {
      if (onComplete) {
        console.error('[focus] editor failed to load', err);
        if (!this.ctx.isDestroyed) finish();
      } else {
        reportOpenFailure('focus')(err);
      }
    });
  }

  // ============================================
  // Panel filter choices (#10453, phase 2): saved with the tab
  // ============================================

  /**
   * Hand the active tab's choice to a panel that owns one, and save the
   * user's own changes to it back to the tab. Runs as each panel mounts.
   */
  private bindPanelFilterChoice(key: string, panel: Panel): void {
    if (typeof panel.hasFilterChoice !== 'function' || !panel.hasFilterChoice()) return;
    panel.onFilterChoiceChange((value) => this.onPanelFilterChanged(key, value));
    const value = this.activeTab()?.panelFilters?.[key];
    if (value !== undefined) {
      panel.setFilterChoice(value);
      // A panel that mounts after a reload restores its saved choice here, so
      // the next tab switch must know to reset it.
      this.appliedPanelFilters.add(key);
    }
  }

  /** At startup the active tab's choices count as applied, whether or not their panels have mounted. */
  private seedAppliedPanelFilters(): void {
    this.appliedPanelFilters = new Set(Object.keys(this.activeTab()?.panelFilters ?? {}));
  }

  /** Give every mounted panel the choice the now-active tab holds, or reset it. */
  private applyTabPanelFilters(filters: PanelFilters | undefined): void {
    const panels = this.ctx.panels ?? {};
    const plan = planPanelFilterApply(Object.keys(panels), filters, this.appliedPanelFilters);
    for (const { key, value } of plan.updates) {
      const panel = panels[key];
      if (panel && typeof panel.setFilterChoice === 'function') panel.setFilterChoice(value);
    }
    this.appliedPanelFilters = plan.applied;
  }

  private onPanelFilterChanged(key: string, value: string | null): void {
    this.adoptStoredTabs();
    const tab = this.activeTab();
    if (!tab || !this.tabsState) return;
    // Taking another window's filters puts the stored choice on screen over this newer one.
    this.ctx.panels?.[key]?.setFilterChoice?.(value);
    const next = setPanelFilter(tab.panelFilters, key, value);
    if (next) tab.panelFilters = next;
    else delete tab.panelFilters;
    this.appliedPanelFilters = new Set(Object.keys(next ?? {}));
    saveTabsState(this.tabsState);
  }

  /** Set (or with null, clear) the active tab's focus and persist it with the tab. */
  private setActiveTabFocus(scope: TabScope | null, options?: { suppressSuccessToast?: boolean }): void {
    this.adoptStoredTabs();
    const tab = this.activeTab();
    if (!tab || !this.tabsState) return;
    if (!setActiveScope(scope, scope === null || this.focusAllowed())) {
      if (scope) this.showFocusGate('bar');
      return;
    }
    const active = getActiveScope();
    if (active) tab.scope = active;
    else delete tab.scope;
    const { persisted } = saveTabsState(this.tabsState);
    this.panelTabBar?.refresh();
    if (!persisted) showToast(t('focus.notSaved'));
    else if (options?.suppressSuccessToast) return;
    else if (!active) showToast(t('focus.cleared'));
    else {
      // A focus was just applied, so onScopeChanged has the focus UI loading.
      loadFocusUi().then(
        (ui) => showToast(t('focus.saved', { countries: ui.formatCountryList(active.countries) })),
        () => showToast(t('focus.saved', { countries: active.countries.join(', ') })),
      );
    }
  }

  private saveActiveTabAsNewTabPanels(): void {
    // The same capture a tab snapshot uses, so unsaved drags and toggles count.
    const { persisted } = saveNewTabPanels(this.captureCurrentTabState().snapshot);
    this.panelTabBar?.refresh();
    showToast(t(persisted ? 'dashboardTabs.newTabStartsSaved' : 'dashboardTabs.newTabPanelsNotSaved'));
  }

  private useDefaultNewTabPanels(): void {
    clearNewTabPanels();
    this.panelTabBar?.refresh();
    showToast(t('dashboardTabs.newTabStartsDefault'));
  }

  // ============================================
  // Team dashboards — tabs shared within an API Business or Enterprise team
  // ============================================

  private activeTab(): PanelTab | null {
    const state = this.tabsState;
    return state?.tabs.find((tab) => tab.id === state.activeTabId) ?? null;
  }

  private teamDashboardsView() {
    const team = this.team.dashboards;
    if (!team) return null;
    const link = this.activeTab()?.team;
    const linked = link ? team.dashboards.find((d) => d.id === link.id) : undefined;
    return {
      dashboards: team.dashboards.map((d) => ({ id: d.id, name: d.name })),
      active: linked && link ? { id: linked.id, behind: linked.version > link.version } : null,
      busy: this.teamBusy,
    };
  }

  private openTeamDashboard(id: string): void {
    const dashboard = this.team.dashboards?.dashboards.find((d) => d.id === id);
    if (!dashboard || !this.tabsState) return;

    // Already open here: go to that tab rather than stacking copies.
    const existing = this.tabsState.tabs.find((tab) => tab.team?.id === id);
    if (existing) {
      this.switchToTab(existing.id);
      return;
    }

    const verdict = this.updateTabCapLock();
    if (!verdict.allowed) {
      trackGateHit('dashboard-tab');
      this.panelTabBar?.showAddLockNotice();
      return;
    }

    const built = toTeamDashboardTab(dashboard.layout, this.ctx.panelSettings);
    if (built.scopeInvalid) {
      // Opened without its focus it would pass for the whole world.
      showToast(t('teamDashboards.focusUnreadable', { name: dashboard.name }));
      return;
    }
    // A stored map view wins over the focus fit; the outline still draws.
    let persisted = false;
    const open = () => {
      ({ persisted } = this.createAndActivateTab(dashboard.name, {
        panelSettings: built.panelSettings,
        panelOrder: built.panelOrder,
        bottomSet: built.bottomSet,
        team: { id: dashboard.id, version: dashboard.version },
        ...(built.scope ? { scope: built.scope } : {}),
        ...(built.panelFilters ? { panelFilters: built.panelFilters } : {}),
      }));
      this.applyTeamPanelSizes(built.sizes);
      this.applyTeamMap(built.map);
    };
    if (built.map) this.focusMap().keepMapView(open);
    else open();
    if (persisted) showToast(t('teamDashboards.opened', { name: dashboard.name }));
    else this.reportNotSaved();
  }

  private updateActiveTabFromTeam(): void {
    this.adoptStoredTabs();
    const tab = this.activeTab();
    const dashboard = tab?.team && this.team.dashboards?.dashboards.find((d) => d.id === tab.team!.id);
    if (!tab || !dashboard || !this.tabsState) return;

    const built = toTeamDashboardTab(dashboard.layout, this.ctx.panelSettings);
    if (built.scopeInvalid) {
      showToast(t('teamDashboards.focusUnreadable', { name: dashboard.name }));
      return;
    }
    // The shared focus (and its neighbours switch) is part of the version.
    if (built.scope) tab.scope = built.scope;
    else delete tab.scope;
    if (built.panelFilters) tab.panelFilters = built.panelFilters;
    else delete tab.panelFilters;
    this.applyTabPanelFilters(tab.panelFilters);
    // A stored map view wins over the focus fit; the outline still draws.
    if (built.map) this.focusMap().keepMapView(() => restoreActiveScope(built.scope));
    else restoreActiveScope(built.scope);
    const panelsSaved = this.applyTabPanelState(built.panelSettings, built.panelOrder, built.bottomSet);
    this.applyTeamPanelSizes(built.sizes);
    this.applyTeamMap(built.map);
    const { persisted: layoutSaved } = this.snapshotActiveTab();
    tab.team = { id: dashboard.id, version: dashboard.version };
    const { persisted: tabSaved } = saveTabsState(this.tabsState);
    this.panelTabBar?.refresh();
    if (panelsSaved && layoutSaved && tabSaved) showToast(t('teamDashboards.updated'));
    else this.reportNotSaved();
  }

  private async shareActiveTabWithTeam(): Promise<void> {
    const userId = this.team.userId;
    const tab = this.activeTab();
    const team = this.team.dashboards;
    if (!userId || !tab || !team || this.teamBusy) return;
    // Refused before the round trip; `publish` enforces the same rule.
    if (!canPublishTeamDashboardScope(team.team, tab.scope, tab.panelFilters)) {
      showToast(t('teamDashboards.focusNotEntitled'));
      return;
    }

    const mapState = this.ctx.map?.getState();
    const layout = captureTeamDashboardLayout({
      ...this.captureCurrentTabState().snapshot,
      scope: tab.scope ?? null,
      panelFilters: tab.panelFilters,
      rowSpans: loadPanelSpans(),
      colSpans: loadPanelColSpans(),
      map: this.ctx.map && mapState
        ? {
          view: mapState.view,
          zoom: mapState.zoom,
          center: this.ctx.map.getCenter(),
          timeRange: mapState.timeRange,
          layers: mapState.layers as unknown as Record<string, boolean | undefined>,
        }
        : null,
    });
    // Update the linked dashboard from the version this browser last saw. The
    // list can lag a publish this tab just made, so fall back to the tab's own
    // version. A link to a removed dashboard shares as a new one
    // (publishOrShareAsNew); a newer teammate version is refused until seen.
    const linkedId = tab.team?.id;
    const baseVersion = linkedId
      ? team.dashboards.find((d) => d.id === linkedId)?.version ?? tab.team!.version
      : undefined;

    this.teamBusy = true;
    this.panelTabBar?.refresh();
    try {
      const link = await publishOrShareAsNew(
        (args) => publishTeamDashboard(userId, args),
        { name: tab.name, layout, dashboardId: linkedId, baseVersion },
      );
      if (this.team.userId !== userId || this.ctx.isDestroyed) return;
      // Tab sync or another window can replace the tab objects during the round trip.
      this.adoptStoredTabs();
      const current = this.tabsState?.tabs.find((candidate) => candidate.id === tab.id);
      if (current) current.team = link;
      const saved = this.tabsState ? saveTabsState(this.tabsState).persisted : true;
      if (saved) showToast(t('teamDashboards.shared', { name: tab.name }));
      else this.reportNotSaved();
      await this.team.reload({ fresh: true });
    } catch (err) {
      const kind = teamDashboardErrorKind(err);
      if (kind === 'VERSION_CONFLICT') {
        // Show the newer version; sharing again from the menu replaces it.
        showToast(t('teamDashboards.behind'));
        if (this.team.userId === userId) void this.team.reload({ fresh: true });
        return;
      }
      showToast(t(teamDashboardFailureKey(kind), {
        limit: String((err as { data?: { limit?: number } }).data?.limit ?? 25),
      }));
    } finally {
      this.teamBusy = false;
      this.panelTabBar?.refresh();
    }
  }

  private async stopSharingTeamDashboard(id: string): Promise<void> {
    const userId = this.team.userId;
    const dashboard = this.team.dashboards?.dashboards.find((d) => d.id === id);
    if (!userId || !dashboard || this.teamBusy) return;
    if (!window.confirm(t('teamDashboards.confirmStop', { name: dashboard.name }))) return;

    this.teamBusy = true;
    this.panelTabBar?.refresh();
    try {
      await removeTeamDashboard(userId, id);
      if (this.team.userId !== userId || this.ctx.isDestroyed) return;
      // Tabs opened from it keep their panels; they are just no longer linked.
      this.adoptStoredTabs();
      let unlinked = false;
      for (const tab of this.tabsState?.tabs ?? []) {
        if (tab.team?.id !== id) continue;
        delete tab.team;
        unlinked = true;
      }
      const saved = unlinked && this.tabsState ? saveTabsState(this.tabsState).persisted : true;
      if (saved) showToast(t('teamDashboards.stopped', { name: dashboard.name }));
      else this.reportNotSaved();
      await this.team.reload({ fresh: true });
    } catch {
      showToast(t('teamDashboards.failed'));
    } finally {
      this.teamBusy = false;
      this.panelTabBar?.refresh();
    }
  }

  /**
   * Panel sizes are kept per panel, not per tab, so a shared layout's sizes
   * become this browser's sizes for those panels. Mounted panels resize now;
   * the rest read the saved size when they mount.
   */
  private applyTeamPanelSizes(sizes: readonly PanelSize[]): void {
    for (const { key, rows, cols } of sizes) {
      const panel = this.ctx.panels[key] as Panel | undefined;
      if (panel && typeof panel.applySharedSize === 'function') {
        panel.applySharedSize(rows, cols);
        continue;
      }
      if (rows === undefined) clearPanelSpanEntry(key);
      else savePanelSpan(key, rows);
      if (cols === undefined) clearPanelColSpanEntry(key);
      else savePanelColSpan(key, cols);
    }
  }

  /** Same order and safeguards as a shared link's map state (applyInitialUrlState). */
  private applyTeamMap(map: TeamDashboardMap | null): void {
    if (!map || !this.ctx.map) return;
    this.ctx.map.setView(map.view as import('@/components/MapContainer').MapView, map.zoom);
    this.ctx.map.setTimeRange(map.timeRange);

    const requested = new Set(map.layers);
    const next = { ...this.ctx.mapLayers };
    for (const layer of Object.keys(LAYER_REGISTRY) as Array<keyof MapLayers>) {
      next[layer] = requested.has(layer);
    }
    let normalized = normalizeExclusiveChoropleths(next, this.ctx.mapLayers);
    if (normalized.resilienceScore && !this.ctx.map.isDeckGLActive?.()) {
      normalized = { ...normalized, resilienceScore: false };
    }
    if (shouldSanitizeLockedLayers(
      hasPremiumAccess(getAuthState()),
      isProTierResolved(),
      this.callbacks.isFreeTierFallbackActive?.() === true,
    )) {
      normalized = sanitizeLockedLayers(normalized, false);
    }
    const previous = { ...this.ctx.mapLayers };
    this.ctx.mapLayers = normalized;
    this.ctx.map.setLayers(normalized);
    // Opening a team dashboard is the user's choice, so its layers persist
    // and load their data like a toggle would.
    saveToStorage(STORAGE_KEYS.mapLayers, normalized);
    for (const layer of Object.keys(normalized) as Array<keyof MapLayers>) {
      if (!!previous[layer] !== !!normalized[layer]) {
        this.callbacks.applyMapLayerChange?.(layer, !!normalized[layer], 'programmatic');
      }
    }
    this.ctx.map.setCenter(map.lat, map.lon, map.zoom);
  }

  /**
   * Apply a WebMCP dashboard-tab action through the same persistence and
   * panel-snapshot paths as the visible tab bar.
   */
  public applyWebMcpTabAction(action: DashboardTabAction): DashboardTabActionResult {
    if (!this.tabsState) {
      return { ...DASHBOARD_TAB_UNAVAILABLE_RESULT, actionType: action.type };
    }

    const cap = this.updateTabCapLock();
    switch (action.type) {
      case 'list':
        return describeDashboardTabs(this.tabsState, cap);
      case 'select': {
        const resolved = resolveSelectDashboardTab(this.tabsState, action.tabId);
        if (!resolved.ok) {
          return mutationDenied('select', resolved.reason, resolved.message);
        }
        const persist = resolved.unchanged
          ? { persisted: true }
          : this.switchToTab(resolved.tab.id);
        return this.tabMutationResult(
          'select',
          resolved.unchanged ? 'Dashboard tab already selected.' : 'Selected dashboard tab.',
          resolved.tab,
          resolved.unchanged,
          persist,
        );
      }
      case 'create': {
        const resolved = resolveCreateDashboardTab(this.tabsState, cap, action.name);
        if (!resolved.ok) {
          if (resolved.reason === 'tab_cap') trackGateHit('dashboard-tab');
          return mutationDenied('create', resolved.reason, resolved.message, {
            ...(resolved.lockReason ? { lockReason: resolved.lockReason } : {}),
            cap: cap.cap,
            canCreate: cap.allowed,
            tabCount: this.tabsState.tabs.length,
          });
        }
        if ('alreadyExisted' in resolved) {
          const switched = resolved.tab.id !== this.tabsState.activeTabId;
          const persist = switched ? this.switchToTab(resolved.tab.id) : { persisted: true };
          return this.tabMutationResult(
            'create',
            'Dashboard tab already exists.',
            resolved.tab,
            !switched,
            { alreadyExisted: true, ...persist },
          );
        }
        const created = this.createAndActivateTab(
          resolved.name || t('dashboardTabs.newTabName'),
        );
        showToast(t('dashboardTabs.newTabCreated'));
        return this.tabMutationResult(
          'create',
          'Created dashboard tab.',
          created.tab,
          false,
          created,
        );
      }
      case 'rename': {
        const resolved = resolveRenameDashboardTab(this.tabsState, action.tabId, action.name);
        if (!resolved.ok) {
          return mutationDenied('rename', resolved.reason, resolved.message);
        }
        const persist = resolved.unchanged
          ? { persisted: true }
          : this.renameTab(resolved.tab.id, resolved.name);
        const tab = this.tabsState.tabs.find((candidate) => candidate.id === resolved.tab.id)
          ?? resolved.tab;
        return this.tabMutationResult(
          'rename',
          resolved.unchanged ? 'Dashboard tab already has that name.' : 'Renamed dashboard tab.',
          tab,
          resolved.unchanged,
          persist,
        );
      }
      case 'delete': {
        const resolved = resolveDeleteDashboardTab(this.tabsState, action.tabId, action.confirm);
        if (!resolved.ok) {
          return mutationDenied('delete', resolved.reason, resolved.message, {
            tabCount: this.tabsState.tabs.length,
            canCreate: cap.allowed,
            cap: cap.cap,
          });
        }
        const removedName = resolved.tab.name;
        const persist = this.deleteTab(resolved.tab.id);
        const nextCap = this.updateTabCapLock();
        return applyPersistReceipt(persist, mutationApplied('delete', {
          message: `Deleted dashboard tab "${removedName}".`,
          tabId: resolved.tab.id,
          name: removedName,
          activeTabId: this.tabsState.activeTabId,
          unchanged: false,
          tabCount: this.tabsState.tabs.length,
          canCreate: nextCap.allowed,
          cap: nextCap.cap,
        }));
      }
    }
  }

  /** Read the effective panel layout without inspecting the DOM from the agent. */
  public getPanelLayoutSnapshot(): PanelLayoutSnapshot {
    const entries = this.collectPanelLayoutEntries();
    if (!entries) {
      return describePanelLayout([], false);
    }
    return describePanelLayout(entries.panels, entries.bottomAvailable);
  }

  public applyWebMcpSetPanelCollapsed(
    panelId: unknown,
    collapsed: unknown,
  ): PanelLayoutMutationResult {
    const entries = this.collectPanelLayoutEntries();
    if (!entries) {
      return { ...PANEL_LAYOUT_UNAVAILABLE_RESULT, actionType: 'set_collapsed' };
    }
    const resolved = resolveSetPanelCollapsed(entries.panels, panelId, collapsed);
    if (!resolved.ok) {
      return layoutMutationDenied('set_collapsed', resolved.reason, resolved.message, {
        panelId: resolved.panelId,
        requestedCollapsed: collapsed === true,
        effectiveCollapsed: false,
        changed: false,
      });
    }
    const savedCollapsed = Boolean(loadPanelCollapsed()[resolved.panelId]);
    if (resolved.unchanged && savedCollapsed === resolved.requestedCollapsed) {
      return layoutMutationApplied('set_collapsed', {
        message: resolved.requestedCollapsed ? 'Panel already collapsed.' : 'Panel already expanded.',
        panelId: resolved.panelId,
        requestedCollapsed: resolved.requestedCollapsed,
        effectiveCollapsed: resolved.effectiveCollapsed,
        changed: false,
        unchanged: true,
        persisted: true,
      });
    }
    const panel = this.ctx.panels[resolved.panelId];
    if (!panel?.supportsCollapse()) {
      return layoutMutationDenied(
        'set_collapsed',
        'collapse_unsupported',
        'That panel does not expose a collapse control.',
        {
          panelId: resolved.panelId,
          requestedCollapsed: resolved.requestedCollapsed,
          effectiveCollapsed: panel?.isCollapsed() === true,
          changed: false,
        },
      );
    }
    const applied = panel.setCollapsed(resolved.requestedCollapsed);
    if (!applied.ok && applied.persisted === false) {
      return layoutMutationDenied(
        'set_collapsed',
        'persist_failed',
        PANEL_LAYOUT_PERSIST_FAILED_MESSAGE,
        {
          panelId: resolved.panelId,
          requestedCollapsed: resolved.requestedCollapsed,
          effectiveCollapsed: panel.isCollapsed(),
          changed: false,
          persisted: false,
        },
      );
    }
    if (!applied.ok) {
      return layoutMutationDenied(
        'set_collapsed',
        'collapse_unsupported',
        'That panel does not expose a collapse control.',
        {
          panelId: resolved.panelId,
          requestedCollapsed: resolved.requestedCollapsed,
          effectiveCollapsed: panel.isCollapsed() === true,
          changed: false,
        },
      );
    }
    return layoutMutationApplied('set_collapsed', {
      message: resolved.requestedCollapsed ? 'Panel collapsed.' : 'Panel expanded.',
      panelId: resolved.panelId,
      requestedCollapsed: resolved.requestedCollapsed,
      effectiveCollapsed: panel.isCollapsed(),
      changed: true,
      unchanged: false,
      persisted: true,
    });
  }

  public applyWebMcpSetPanelFullscreen(
    panelId: unknown,
    fullscreen: unknown,
  ): PanelLayoutMutationResult {
    const entries = this.collectPanelLayoutEntries();
    if (!entries) {
      return { ...PANEL_LAYOUT_UNAVAILABLE_RESULT, actionType: 'set_fullscreen' };
    }
    const resolved = resolveSetPanelFullscreen(entries.panels, panelId, fullscreen);
    if (!resolved.ok) {
      return layoutMutationDenied('set_fullscreen', resolved.reason, resolved.message, {
        panelId: resolved.panelId,
        requestedFullscreen: fullscreen === true,
        effectiveFullscreen: false,
        changed: false,
      });
    }
    if (resolved.unchanged) {
      return layoutMutationApplied('set_fullscreen', {
        message: resolved.requestedFullscreen
          ? 'Panel already fullscreen.'
          : 'Panel already exited fullscreen.',
        panelId: resolved.panelId,
        requestedFullscreen: resolved.requestedFullscreen,
        effectiveFullscreen: resolved.effectiveFullscreen,
        changed: false,
        unchanged: true,
      });
    }
    const panel = this.ctx.panels[resolved.panelId];
    if (!panel?.supportsFullscreen()) {
      return layoutMutationDenied(
        'set_fullscreen',
        'fullscreen_unsupported',
        'That panel does not expose a fullscreen control.',
        {
          panelId: resolved.panelId,
          requestedFullscreen: resolved.requestedFullscreen,
          effectiveFullscreen: panel?.isFullscreenActive() === true,
          changed: false,
        },
      );
    }
    if (resolved.requestedFullscreen) {
      const { entered } = applyExclusiveFullscreenEnter(
        entries.panels,
        (id) => this.ctx.panels[id],
        resolved.panelId,
      );
      if (!entered) {
        return layoutMutationDenied(
          'set_fullscreen',
          'fullscreen_unsupported',
          'That panel does not expose a fullscreen control.',
          {
            panelId: resolved.panelId,
            requestedFullscreen: true,
            effectiveFullscreen: panel.isFullscreenActive(),
            changed: false,
          },
        );
      }
    } else if (!panel.setFullscreen(false)) {
      return layoutMutationDenied(
        'set_fullscreen',
        'fullscreen_unsupported',
        'That panel does not expose a fullscreen control.',
        {
          panelId: resolved.panelId,
          requestedFullscreen: false,
          effectiveFullscreen: panel.isFullscreenActive(),
          changed: false,
        },
      );
    }
    return layoutMutationApplied('set_fullscreen', {
      message: resolved.requestedFullscreen ? 'Panel entered fullscreen.' : 'Panel exited fullscreen.',
      panelId: resolved.panelId,
      requestedFullscreen: resolved.requestedFullscreen,
      effectiveFullscreen: panel.isFullscreenActive(),
      changed: true,
      unchanged: false,
    });
  }

  public applyWebMcpMovePanel(
    panelId: unknown,
    region: unknown,
    index: unknown,
  ): PanelLayoutMutationResult {
    const entries = this.collectPanelLayoutEntries();
    if (!entries) {
      return { ...PANEL_LAYOUT_UNAVAILABLE_RESULT, actionType: 'move' };
    }
    const resolved = resolveMovePanel({
      panels: entries.panels,
      panelId,
      region,
      index,
      bottomAvailable: entries.bottomAvailable,
    });
    if (!resolved.ok) {
      return layoutMutationDenied('move', resolved.reason, resolved.message, {
        panelId: resolved.panelId,
        region: resolved.region,
        index: resolved.index,
        changed: false,
      });
    }
    if (resolved.unchanged) {
      return layoutMutationApplied('move', {
        message: 'Panel already at that layout position.',
        panelId: resolved.panelId,
        region: resolved.region,
        index: resolved.index,
        changed: false,
        unchanged: true,
        persisted: true,
      });
    }

    const moved = this.movePanelToRegionIndex(resolved.panelId, resolved.region, resolved.index);
    if (!moved.ok) {
      return layoutMutationDenied('move', moved.reason, moved.message, {
        panelId: resolved.panelId,
        region: resolved.region,
        index: resolved.index,
        changed: false,
      });
    }
    return applyLayoutPersistReceipt(this.savePanelOrder(), layoutMutationApplied('move', {
      message: 'Moved panel.',
      panelId: resolved.panelId,
      region: resolved.region,
      index: resolved.index,
      changed: true,
      unchanged: false,
      persisted: true,
    }));
  }

  private isPanelLayoutSlot(el: Element): el is HTMLElement {
    return el instanceof HTMLElement
      && (el.classList.contains('panel') || el.dataset.analystDockMarker === 'true');
  }

  private collectPanelLayoutEntries(): {
    panels: PanelLayoutEntry[];
    bottomAvailable: boolean;
  } | null {
    const sidebarGrid = document.getElementById('panelsGrid');
    const bottomGrid = document.getElementById('mapBottomGrid');
    if (!sidebarGrid || !bottomGrid) return null;

    const bottomAvailable = this.getEffectiveUltraWide();
    const panels: PanelLayoutEntry[] = [];

    const collectFromGrid = (grid: HTMLElement, region: PanelLayoutRegion): void => {
      let index = 0;
      for (const child of Array.from(grid.children)) {
        if (!this.isPanelLayoutSlot(child)) continue;
        const id = child.dataset.panel;
        if (!id) continue;
        const instance = this.ctx.panels[id];
        panels.push({
          id,
          region,
          index,
          collapsed: instance?.isCollapsed() === true
            || child.classList.contains('panel-collapsed'),
          fullscreen: instance?.isFullscreenActive() === true
            || child.classList.contains('live-news-fullscreen'),
          collapsible: instance?.supportsCollapse() === true,
          fullscreenCapable: instance?.supportsFullscreen() === true,
          fixed: false,
        });
        index += 1;
      }
    };

    collectFromGrid(sidebarGrid, 'sidebar');
    if (bottomAvailable) collectFromGrid(bottomGrid, 'bottom');
    return { panels, bottomAvailable };
  }

  private movePanelToRegionIndex(
    panelId: string,
    region: PanelLayoutRegion,
    index: number,
  ): { ok: true } | { ok: false; reason: NonNullable<PanelLayoutMutationResult['reason']>; message: string } {
    const sidebarGrid = document.getElementById('panelsGrid');
    const bottomGrid = document.getElementById('mapBottomGrid');
    if (!sidebarGrid || !bottomGrid) {
      return {
        ok: false,
        reason: 'layout_unavailable',
        message: 'Dashboard panel layout is not available.',
      };
    }

    const panelEl = this.getPanelElementForOrdering(panelId);
    if (!panelEl || !this.isPanelLayoutSlot(panelEl)) {
      return {
        ok: false,
        reason: 'panel_not_mounted',
        message: 'That panel is not mounted in the current layout.',
      };
    }

    const targetGrid = region === 'bottom' ? bottomGrid : sidebarGrid;
    const peers = Array.from(targetGrid.children).filter(
      (child): child is HTMLElement =>
        this.isPanelLayoutSlot(child)
        && child.dataset.panel !== panelId,
    );

    const reference = peers[index] ?? (
      region === 'sidebar' ? sidebarGrid.querySelector('.add-panel-block') : null
    );
    targetGrid.insertBefore(panelEl, reference);

    if (region === 'bottom') this.bottomSetMemory.add(panelId);
    else this.bottomSetMemory.delete(panelId);

    return { ok: true };
  }

  private tabMutationResult(
    actionType: 'select' | 'create' | 'rename',
    message: string,
    tab: PanelTab,
    unchanged: boolean,
    extra: { alreadyExisted?: boolean; persisted?: boolean } = {},
  ): DashboardTabActionResult {
    const cap = this.updateTabCapLock();
    const persist = { persisted: extra.persisted !== false };
    return applyPersistReceipt(persist, mutationApplied(actionType, {
      message,
      tabId: tab.id,
      name: tab.name,
      activeTabId: this.tabsState?.activeTabId ?? tab.id,
      unchanged,
      ...(extra.alreadyExisted ? { alreadyExisted: true } : {}),
      tabCount: this.tabsState?.tabs.length ?? 0,
      canCreate: cap.allowed,
      cap: cap.cap,
    }));
  }

  private createAndActivateTab(
    name: string,
    preset?: Pick<PanelTab, 'panelSettings' | 'panelOrder' | 'bottomSet' | 'team' | 'scope' | 'panelFilters'>,
  ): { tab: PanelTab; persisted: boolean } {
    if (!this.tabsState) {
      throw new Error('Dashboard tabs are not available.');
    }
    if (this.ctx.activeInvestigationOverlayId) {
      this.exitInvestigationOverlay();
    }
    this.adoptStoredTabs();
    this.snapshotActiveTab();
    const defaults = preset ?? buildNewTabPanels(this.ctx.panelSettings);
    const tab: PanelTab = {
      id: generateTabId(),
      name,
      // Same unresolved-tier caveat as applyTabPanelState: clamping a new tab
      // before the entitlement is known bakes a free-tier layout into a Pro
      // user's workspace before its ownership marker can be safely reconciled.
      // The variant default set can also exceed FREE_MAX_PANELS.
      panelSettings: this.isProTierResolvedOrFallback()
        ? enforceFreePanelLimit(defaults.panelSettings, isProUser())
        : defaults.panelSettings,
      panelOrder: defaults.panelOrder,
      bottomSet: preset?.bottomSet ?? [],
      ...(preset?.team ? { team: preset.team } : {}),
      ...(preset?.scope ? { scope: preset.scope } : {}),
      ...(preset?.panelFilters ? { panelFilters: preset.panelFilters } : {}),
    };
    this.tabsState.tabs.push(tab);
    this.tabsState.activeTabId = tab.id;
    const persist = saveTabsState(this.tabsState);
    restoreActiveScope(tab.scope ?? null);
    this.applyTabPanelFilters(tab.panelFilters);
    const panelsStored = this.applyTabPanelState(tab.panelSettings, tab.panelOrder, tab.bottomSet);
    this.panelTabBar?.refresh();
    this.updateTabCapLock();
    return { tab, persisted: persist.persisted && panelsStored };
  }

  /**
   * Reconcile every stored tab snapshot against the current entitlement.
   *
   * Persisting a free-tier clamp while the tier is still unknown is the same
   * bug App.enforceFreeTierLimits defers around: a Pro user's custom widgets
   * would be written out of their saved workspaces on every load. Bail out
   * until the answer is real or the bounded free fallback fires; App calls
   * this again from the auth and entitlement callbacks, and
   * applyTabPanelState re-clamps on switch.
   */
  public healStoredTabSnapshots(): void {
    this.adoptStoredTabs();
    const state = this.tabsState;
    if (!state || !this.isProTierResolvedOrFallback()) return;

    const pro = isProUser();
    let healedSnapshots = pro ? this.restoreLegacyCustomWidgetTabs(state) : false;
    for (const tab of state.tabs) {
      const clamped = enforceFreePanelLimit(tab.panelSettings, pro);
      if (this.panelSettingsEnabledStateChanged(tab.panelSettings, clamped)) {
        healedSnapshots = true;
      }
      tab.panelSettings = clamped;
    }
    if (healedSnapshots) saveTabsState(state);
  }

  private isProTierResolvedOrFallback(): boolean {
    return isProTierResolved() || this.callbacks.isFreeTierFallbackActive?.() === true;
  }

  /**
   * Repair pre-`proGated` widget damage in saved tabs once per browser.
   *
   * App's global recovery can run before panel tabs initialize, so tabs own a
   * separate marker. The same ambiguity applies here: markerless disabled
   * widgets may be deliberate hides, which is why this sweep is bounded to one
   * migration pass rather than being re-run on every entitlement refresh.
   */
  private restoreLegacyCustomWidgetTabs(state: TabsState): boolean {
    try {
      if (localStorage.getItem(CW_PRO_GATE_TAB_RECOVERY_KEY)) return false;

      const ownedWidgetIds = new Set(loadWidgets().map((widget) => widget.id));
      let changed = false;
      for (const tab of state.tabs) {
        const restored = sweepLegacyDisabledCustomWidgets(tab.panelSettings, ownedWidgetIds);
        if (panelGateStateChanged(tab.panelSettings, restored)) changed = true;
        tab.panelSettings = restored;
      }
      localStorage.setItem(CW_PRO_GATE_TAB_RECOVERY_KEY, 'done');
      return changed;
    } catch {
      // Persistence-only migration; blocked storage leaves the tab usable.
      return false;
    }
  }

  private panelSettingsEnabledStateChanged(
    before: Record<string, PanelConfig>,
    after: Record<string, PanelConfig>,
  ): boolean {
    return panelGateStateChanged(before, after);
  }

  /** Capture the live panel state (settings + order) for a tab snapshot. */
  private captureCurrentTabState(): {
    snapshot: Pick<PanelTab, 'panelSettings' | 'panelOrder' | 'bottomSet'>;
    persisted: boolean;
  } {
    // Persist the live DOM order first so the snapshot reflects any drags.
    const { persisted } = this.savePanelOrder();
    return {
      snapshot: {
        panelSettings: JSON.parse(JSON.stringify(this.ctx.panelSettings)) as Record<string, PanelConfig>,
        panelOrder: [...this.resolvedPanelOrder],
        bottomSet: Array.from(this.bottomSetMemory),
      },
      persisted,
    };
  }

  /**
   * The tabs with the active tab read from live state, for tab sync. Unlike
   * captureCurrentTabState it writes nothing: the panel order keys are
   * cloud-synced preferences, and a background read must not edit them.
   */
  private captureTabsForSync(): TabsState | null {
    if (!this.tabsState) return null;
    const state = JSON.parse(JSON.stringify(this.tabsState)) as TabsState;
    const active = state.tabs.find((t) => t.id === state.activeTabId);
    if (active) {
      active.panelSettings = JSON.parse(JSON.stringify(this.ctx.panelSettings)) as Record<string, PanelConfig>;
      active.panelOrder = this.panelOrderForSync();
      active.bottomSet = Array.from(this.bottomSetMemory);
    }
    return state;
  }

  /**
   * The live order, with panels not mounted yet placed where insertByOrder
   * will mount them. Without that, a lazy panel mounting later would read as
   * an edit to the tab.
   */
  private panelOrderForSync(): string[] {
    const resolved = this.resolvedPanelOrder;
    const live = this.livePanelOrder();
    if (!live) return [...resolved];
    const order = [...live];
    const placed = new Set(live);
    resolved.forEach((key, i) => {
      if (placed.has(key)) return;
      let at = order.length;
      for (let j = i + 1; j < resolved.length; j++) {
        if (!placed.has(resolved[j]!)) continue;
        at = order.indexOf(resolved[j]!);
        break;
      }
      order.splice(at, 0, key);
      placed.add(key);
    });
    return order;
  }

  /**
   * Store and show tabs merged with the account's synced tabs. False when
   * they could not be stored; nothing is shown then either, so the tabs on
   * screen and the tabs kept for the next load never disagree. Also false
   * when the active tab's layout is shown but its panel writes failed: the
   * next load builds the old layout, so the sync pass must not record this
   * one as applied (it would read the old layout back as a local edit).
   */
  private applySyncedTabs(next: TabsState, activeChanged: boolean): boolean {
    if (!this.tabsState || this.ctx.isDestroyed) return false;
    if (!storeTabsState(next).persisted) return false;
    tabsUnsaved = false;
    this.tabsState = next;
    let panelsStored = true;
    if (activeChanged) {
      const active = next.tabs.find((t) => t.id === next.activeTabId);
      if (active) {
        restoreActiveScope(active.scope ?? null);
        this.applyTabPanelFilters(active.panelFilters);
        panelsStored = this.applyTabPanelState(active.panelSettings, active.panelOrder, active.bottomSet);
      }
    }
    // The tabs are stored and shown either way. Tabs from another device can
    // hold a layout over this account's cap.
    this.healStoredTabSnapshots();
    this.panelTabBar?.refresh();
    this.updateTabCapLock();
    return panelsStored;
  }

  /**
   * The panel order a device shows before anyone moves a panel. Tab sync
   * compares a lone tab against it to tell a first-run tab from a customized one.
   */
  private firstRunPanelOrder(defaultOrder: string[]): string[] {
    const allOrder = [...defaultOrder];

    if (SITE_VARIANT !== 'happy' && SITE_VARIANT !== 'full') {
      const liveNewsIdx = allOrder.indexOf('live-news');
      if (liveNewsIdx > 0) {
        allOrder.splice(liveNewsIdx, 1);
        allOrder.unshift('live-news');
      }

      const webcamsIdx = allOrder.indexOf('live-webcams');
      if (webcamsIdx !== -1 && webcamsIdx !== allOrder.indexOf('live-news') + 1) {
        allOrder.splice(webcamsIdx, 1);
        const afterNews = allOrder.indexOf('live-news') + 1;
        allOrder.splice(afterNews, 0, 'live-webcams');
      }
    }

    if (this.ctx.isDesktopApp) {
      const runtimeIdx = allOrder.indexOf('runtime-config');
      if (runtimeIdx > 1) {
        allOrder.splice(runtimeIdx, 1);
        allOrder.splice(1, 0, 'runtime-config');
      } else if (runtimeIdx === -1) {
        allOrder.splice(1, 0, 'runtime-config');
      }
    }
    return allOrder;
  }

  /** The layout side of tab sync, for App to hand to startTabSync. */
  public getTabSyncHost(): TabSyncHost {
    return {
      captureTabs: () => this.captureTabsForSync(),
      applyTabs: (next, activeChanged) => this.applySyncedTabs(next, activeChanged),
      currentPanelSettings: () => this.ctx.panelSettings,
      defaultTabName: () => t('dashboardTabs.defaultName'),
      defaultPanelOrder: () => this.firstRunOrder,
      newTabId: () => generateTabId(),
    };
  }

  /** Refresh the active tab's snapshot from live state (called on switch-away). */
  private snapshotActiveTab(): TabsPersistReceipt {
    if (!this.tabsState) return { persisted: false };
    const active = this.tabsState.tabs.find((t) => t.id === this.tabsState!.activeTabId);
    if (!active) return { persisted: false };
    const { snapshot, persisted } = this.captureCurrentTabState();
    Object.assign(active, snapshot);
    return { persisted };
  }

  private switchToTab(tabId: string): TabsPersistReceipt {
    this.adoptStoredTabs();
    if (!this.tabsState || tabId === this.tabsState.activeTabId) return { persisted: true };
    const target = this.tabsState.tabs.find((t) => t.id === tabId);
    if (!target) return { persisted: true };

    if (this.ctx.activeInvestigationOverlayId) {
      this.exitInvestigationOverlay();
    }
    // Before the snapshot below writes this window's tab over the live keys.
    this.readLiveLayoutInto(target);
    this.snapshotActiveTab();
    this.tabsState.activeTabId = tabId;
    const persist = saveTabsState(this.tabsState);

    restoreActiveScope(target.scope ?? null);
    this.applyTabPanelFilters(target.panelFilters);
    const panelsStored = this.applyTabPanelState(target.panelSettings, target.panelOrder, target.bottomSet);
    this.panelTabBar?.refresh();
    return { persisted: persist.persisted && panelsStored };
  }

  /**
   * Tab-cap state for the CURRENT tab count (plan 2026-07-25-001, KTD8).
   * Pushes the locked/unlocked state into the tab bar and returns the verdict
   * so `addTab` can enforce it without resolving twice.
   *
   * CREATION-ONLY: nothing here removes a tab. A user sitting above their cap
   * (downgrade, lowered allowance, tabs created during a null-snapshot window)
   * keeps every tab they have — only the "+" locks.
   */
  private updateTabCapLock(): TabCapVerdict {
    const verdict = evaluateTabCap(getAuthState(), this.tabsState?.tabs.length ?? 0);
    if (verdict.allowed) {
      // Only a would-be-capped user pays for the catalog probe; the cap stays
      // inactive until Pro Business is provably purchasable, so the limit and
      // the tier flip together (R10). Single-flight and shared with U5.
      if (verdict.pendingActivation) {
        void primeExportGateActivation().then((active) => {
          if (active && !this.ctx.isDestroyed) this.updateTabCapLock();
        });
      }
      this.panelTabBar?.setAddLock(null);
      return verdict;
    }
    const reason = exportLockToGateReason(verdict.reason);
    this.panelTabBar?.setAddLock({
      copy: tabCapGateCopy(reason, verdict.cap),
      onAction: resolveGateAction(reason, { openAuthModal: () => this.ctx.authModal?.open() }),
    });
    return verdict;
  }

  private addTab(): void {
    if (!this.tabsState) return;

    const verdict = this.updateTabCapLock();
    if (!verdict.allowed) {
      // The metric fires on a blocked CLICK, never on render — a control
      // nobody reached for is not a gate hit.
      trackGateHit('dashboard-tab');
      this.panelTabBar?.showAddLockNotice();
      return;
    }

    if (this.createAndActivateTab(t('dashboardTabs.newTabName')).persisted) showToast(t('dashboardTabs.newTabCreated'));
    else this.reportNotSaved();
  }

  private renameTab(tabId: string, name: string): TabsPersistReceipt {
    this.adoptStoredTabs();
    if (!this.tabsState) return { persisted: true };
    const tab = this.tabsState.tabs.find((t) => t.id === tabId);
    if (!tab) return { persisted: true };
    tab.name = name;
    const persist = saveTabsState(this.tabsState);
    this.panelTabBar?.refresh();
    return persist;
  }

  private deleteTab(tabId: string): TabsPersistReceipt {
    this.adoptStoredTabs();
    if (!this.tabsState || this.tabsState.tabs.length <= 1) return { persisted: true };
    const idx = this.tabsState.tabs.findIndex((t) => t.id === tabId);
    if (idx === -1) return { persisted: true };
    // Before the save below: the sync pass it triggers must see the delete
    // as intended, or it would restore the tab from the account.
    recordTabDeleted(tabId);
    const wasActive = this.tabsState.activeTabId === tabId;
    if (wasActive && this.ctx.activeInvestigationOverlayId) {
      this.exitInvestigationOverlay();
    }
    const [removed] = this.tabsState.tabs.splice(idx, 1);

    let persisted: boolean;
    if (wasActive) {
      const fallback = this.tabsState.tabs[Math.max(0, idx - 1)]!;
      this.readLiveLayoutInto(fallback);
      this.tabsState.activeTabId = fallback.id;
      const persist = saveTabsState(this.tabsState);
      restoreActiveScope(fallback.scope ?? null);
      this.applyTabPanelFilters(fallback.panelFilters);
      const panelsStored = this.applyTabPanelState(fallback.panelSettings, fallback.panelOrder, fallback.bottomSet);
      persisted = persist.persisted && panelsStored;
    } else {
      persisted = saveTabsState(this.tabsState).persisted;
    }
    this.panelTabBar?.refresh();
    // Deleting frees a slot: a capped user drops back under the limit.
    this.updateTabCapLock();
    if (persisted) showToast(t('dashboardTabs.tabDeleted', { name: removed!.name }));
    return { persisted };
  }

  /**
   * Load a tab's panel snapshot into the live global state and re-apply
   * the layout. Mirrors the mission-preset apply pipeline (panels only —
   * map layers, view, and time range stay global across tabs).
   */
  private applyTabPanelState(
    panelSettings: Record<string, PanelConfig>,
    panelOrder: string[],
    bottomSet: string[],
    store = true,
  ): boolean {
    this.analystHudOpenEpoch += 1;
    this.analystFloatingHud?.close('control');
    const isDynamicPanel = (k: string) =>
      !ALL_PANELS[k] && (k === 'runtime-config' || k.startsWith('cw-') || k.startsWith('mcp-'));

    const next: Record<string, PanelConfig> = {};
    for (const [key, config] of Object.entries(panelSettings)) {
      next[key] = { ...config };
    }
    // Carry over panels missing from the snapshot: dynamic panels (custom
    // widgets / MCP / desktop config created after the snapshot) keep their
    // current config so they don't get orphaned visible-but-untracked;
    // panels added to the app since the snapshot seed from variant defaults
    // (same formula as the App.ts settings merge).
    for (const [key, config] of Object.entries(this.ctx.panelSettings)) {
      if (next[key]) continue;
      if (isDynamicPanel(key)) {
        next[key] = { ...config };
      } else {
        const effective = getEffectivePanelConfig(key, SITE_VARIANT);
        next[key] = { ...effective, enabled: isPanelInVariantDefaults(key) && effective.enabled };
      }
    }

    // Final free-tier guarantee: this is the only path that writes a tab's
    // panel selection into STORAGE_KEYS.panels, so clamping here means no tab
    // operation (add / switch / delete-fallback) can ever persist an over-cap
    // workspace, regardless of how the snapshot was produced.
    //
    // Unless the tier isn't known yet and the bounded fallback has not fired —
    // a tab click can land inside the same unresolved-session window the boot
    // clamp defers around. Skipping the clamp leaves an over-cap workspace
    // live for at most that window; App re-runs enforcement (and
    // healStoredTabSnapshots) when the entitlement resolves or the fallback
    // settles the account as free.
    const capped = this.isProTierResolvedOrFallback()
      ? enforceFreePanelLimit(next, isProUser())
      : next;

    this.ctx.panelSettings = capped;
    // Whether the next load builds this layout.
    const stored = !store || saveLiveLayout(this.ctx, { panels: capped, order: panelOrder, bottomSet });

    this.applyPanelSettings();
    // The tab's own order, not a read-back: a failed write must not leave the old order on screen.
    this.applySavedPanelOrder(panelOrder, bottomSet);
    this.ctx.unifiedSettings?.refreshPanelToggles();
    this.mountLiveNewsIfReady();
    this.scheduleLoadAllData();
    return stored;
  }

  private setupMobilePanelNav(): void {
    const grid = document.getElementById('panelsGrid');
    if (!grid) return;
    this.mobilePanelNav = new MobilePanelNav(() => this.ctx.panelSettings);
    grid.before(this.mobilePanelNav.getElement());
    this.mobilePanelNav.refresh();
  }

  private updateMobileMapCollapseBtn(isCollapsed: boolean): void {
    if (!this.mobileMapCollapseBtn) return;
    this.mobileMapCollapseBtn.textContent = isCollapsed
      ? `▶ ${t('components.map.showMap')}`
      : `▼ ${t('components.map.hideMap')}`;
  }

  private setupMobileMapToggle(): void {
    // This is a boot-shell-only marker. The hydrated map owns the persistent
    // collapsed state on #mapSection, so do not leak it into runtime styling.
    document.documentElement.classList.remove('wm-map-collapsed');
    const mapSection = document.getElementById('mapSection');
    const headerLeft = mapSection?.querySelector('.panel-header-left');
    if (!mapSection || !headerLeft) return;

    const collapsed = PanelLayoutManager.isMobileMapCollapsedPreferred();
    if (collapsed) mapSection.classList.add('collapsed');

    const btn = document.createElement('button');
    btn.className = 'map-collapse-btn';
    headerLeft.after(btn);
    this.mobileMapCollapseBtn = btn;
    this.updateMobileMapCollapseBtn(collapsed);

    btn.addEventListener('click', () => {
      const isCollapsed = mapSection.classList.toggle('collapsed');
      this.updateMobileMapCollapseBtn(isCollapsed);
      saveToStorage('mobile-map-collapsed', isCollapsed);
      if (!isCollapsed) window.dispatchEvent(new Event('resize'));
    });
  }

  private setMobileMapCollapsed(mapSection: HTMLElement, collapsed: boolean): void {
    mapSection.classList.toggle('collapsed', collapsed);
    saveToStorage('mobile-map-collapsed', collapsed);
    this.updateMobileMapCollapseBtn(collapsed);
    window.dispatchEvent(new Event('resize'));
  }

  private isAnalystMobileViewport(): boolean {
    return Boolean(this.ctx.isMobile) || (typeof window !== 'undefined' && window.innerWidth <= 768);
  }

  /**
   * Settings handoff from WM Analyst. On phones the Analyst sheet stays open
   * underneath Settings (focus trap suspended) so closing Settings returns to
   * the conversation instead of discarding it (#11637).
   */
  private openSettingsFromAnalyst(section?: Parameters<NonNullable<AppContext['unifiedSettings']>['open']>[0]) {
    if (this.isAnalystMobileViewport()) this.analystFloatingHud?.suspendMobileFocusTrap();
    return this.ctx.unifiedSettings?.open(section);
  }

  private openBillingFromAnalyst(): boolean | void | Promise<boolean | void> {
    if (this.ctx.unifiedSettings && getAuthState().user) {
      if (this.isAnalystMobileViewport()) this.analystFloatingHud?.suspendMobileFocusTrap();
      return this.ctx.unifiedSettings.open('account');
    }
    if (typeof window !== 'undefined') {
      window.open('https://www.worldmonitor.app/pro#pricing', '_blank', 'noopener,noreferrer');
      return true;
    }
    return false;
  }

  /**
   * Make room for a WM Analyst map action: on phones the sheet peeks and a
   * collapsed map is expanded and scrolled into view. Returns the Undo hook
   * that puts the map, the #main scroll offset, and the window placement back.
   */
  private revealMapForAnalystAction(): (() => void) | undefined {
    const mapSection = document.getElementById('mapSection');
    const revealed = this.analystFloatingHud?.revealActionTarget(mapSection, 'map');
    let prevMainScrollTop: number | null = null;
    let expandedCollapsedMap = false;
    if (revealed?.peeked && mapSection && !mapSection.classList.contains('hidden')) {
      const main = document.getElementById('main');
      // Read the offset before expanding: the resize can re-anchor #main's scroll.
      if (main) prevMainScrollTop = main.scrollTop;
      if (mapSection.classList.contains('collapsed')) {
        expandedCollapsedMap = true;
        this.setMobileMapCollapsed(mapSection, false);
      }
      if (main) scrollElementTo(main, 0);
    }
    if (!revealed?.restore && prevMainScrollTop === null && !expandedCollapsedMap) return undefined;
    return () => {
      revealed?.restore();
      if (expandedCollapsedMap) {
        const currentMapSection = document.getElementById('mapSection');
        if (currentMapSection && !currentMapSection.classList.contains('collapsed')) {
          this.setMobileMapCollapsed(currentMapSection, true);
        }
      }
      if (prevMainScrollTop !== null) {
        const main = document.getElementById('main');
        if (main) scrollElementTo(main, prevMainScrollTop);
      }
    };
  }

  /** Expand the mobile map (no-op if already expanded) so a banner's
   *  "View Region" fly-to is actually visible, then scroll it into view. */
  private revealMobileMap(): void {
    const mapSection = document.getElementById('mapSection');
    if (!mapSection) return;
    // Map panel disabled in settings — nothing to reveal; scrolling to an
    // empty top would read as the tap doing nothing.
    if (mapSection.classList.contains('hidden')) return;
    if (mapSection.classList.contains('collapsed')) this.setMobileMapCollapsed(mapSection, false);
    document.querySelector('.main-content')?.scrollTo({ top: 0 });
  }

  renderCriticalBanner(postures: TheaterPostureSummary[]): void {
    const dismissedAt = readSessionStorageValue('banner-dismissed');
    if (dismissedAt && Date.now() - parseInt(dismissedAt, 10) < 30 * 60 * 1000) {
      return;
    }

    const critical = postures.filter(
      (p) => p.postureLevel === 'critical' || (p.postureLevel === 'elevated' && p.strikeCapable)
    );

    if (critical.length === 0) {
      if (this.criticalBannerEl) {
        this.criticalBannerEl.remove();
        this.criticalBannerEl = null;
        document.body.classList.remove('has-critical-banner');
      }
      return;
    }

    const top = critical[0]!;
    const isCritical = top.postureLevel === 'critical';

    if (!this.criticalBannerEl) {
      this.criticalBannerEl = document.createElement('div');
      this.criticalBannerEl.className = 'critical-posture-banner';
      const header = document.querySelector('.header');
      if (header) header.insertAdjacentElement('afterend', this.criticalBannerEl);
    }

    document.body.classList.add('has-critical-banner');
    this.criticalBannerEl.className = `critical-posture-banner ${isCritical ? 'severity-critical' : 'severity-elevated'}`;
    setTrustedHtml(this.criticalBannerEl, trustedHtml(`
      <div class="banner-content">
        <span class="banner-icon">${isCritical ? '🚨' : '⚠️'}</span>
        <span class="banner-headline">${escapeHtml(top.headline)}</span>
        <span class="banner-stats">${top.totalAircraft} aircraft • ${escapeHtml(top.summary)}</span>
        ${top.strikeCapable ? '<span class="banner-strike">STRIKE CAPABLE</span>' : ''}
      </div>
      <button class="banner-view" data-lat="${top.centerLat}" data-lon="${top.centerLon}">View Region</button>
      <button class="banner-dismiss" aria-label="${t('common.dismiss')}">×</button>
    `, "legacy direct innerHTML migration"));

    this.criticalBannerEl.querySelector('.banner-view')?.addEventListener('click', () => {
      console.log('[Banner] View Region clicked:', top.theaterId, 'lat:', top.centerLat, 'lon:', top.centerLon);
      trackCriticalBannerAction('view', top.theaterId);
      if (typeof top.centerLat === 'number' && typeof top.centerLon === 'number') {
        if (this.ctx.isMobile) this.revealMobileMap();
        this.ctx.map?.setCenter(top.centerLat, top.centerLon, 4);
      } else {
        console.error('[Banner] Missing coordinates for', top.theaterId);
      }
    });

    this.criticalBannerEl.querySelector('.banner-dismiss')?.addEventListener('click', () => {
      trackCriticalBannerAction('dismiss', top.theaterId);
      this.criticalBannerEl?.classList.add('dismissed');
      document.body.classList.remove('has-critical-banner');
      writeSessionStorageValue('banner-dismissed', Date.now().toString());
    });
  }

  applyPanelSettings(): void {
    Object.entries(this.ctx.panelSettings).forEach(([key, config]) => {
      if (key === 'map') {
        const mapSection = document.getElementById('mapSection');
        if (mapSection) {
          mapSection.classList.toggle('hidden', !config.enabled);
          const mainContent = document.querySelector('.main-content');
          if (mainContent) {
            mainContent.classList.toggle('map-hidden', !config.enabled);
          }
          this.ensureCorrectZones();
        }
        return;
      }
      const effectiveEnabled = this.isPanelEffectivelyEnabled(key);
      const deferred = this.deferredPanelMounts.get(key);
      const placeholderWasHidden = deferred?.placeholder?.classList.contains('hidden') ?? false;
      let mountedFromDeferred = false;
      if (effectiveEnabled && deferred && !deferred.mounted && (!deferred.placeholder || placeholderWasHidden)) {
        mountedFromDeferred = this.mountDeferredPanel(key);
      }
      // Reconcile placeholder visibility even when the mount attempt no-ops
      // (an in-flight load sets deferred.loading, so mountDeferredPanel
      // returns false): a re-enable during that window must unhide the shell
      // or the panel vanishes until the chunk resolves — and forever if the
      // load then fails, since a hidden shell can never intersect the retry
      // observer.
      if (!mountedFromDeferred && deferred?.placeholder) {
        deferred.placeholder.classList.toggle('hidden', !effectiveEnabled);
      }
      const panel = this.ctx.panels[key];
      if (deferred?.placeholder?.isConnected) applyPanelFontScale(deferred.placeholder, config.fontScale);
      if (panel) applyPanelFontScale(panel.getElement(), config.fontScale);
      const liveMediaPanel = panel as { stopLiveMediaForClose?: () => void; resumeLiveMediaForShow?: () => void } | undefined;
      if (!effectiveEnabled) {
        liveMediaPanel?.stopLiveMediaForClose?.();
      }
      if (!mountedFromDeferred) {
        panel?.toggle(config.enabled);
      }
      if (!mountedFromDeferred && effectiveEnabled !== config.enabled) {
        panel?.toggle(effectiveEnabled);
      }
      if (effectiveEnabled) {
        liveMediaPanel?.resumeLiveMediaForShow?.();
      }
    });
    this.updateAddPanelBlockLabel();
    this.mobilePanelNav?.refresh();
    this.analystFloatingHud?.refresh();
    this.syncAllMissionPreviews();
  }

  private updateAddPanelBlockLabel(): void {
    if (!this.addPanelBlockBtn || !this.addPanelLabelEl) return;
    const hiddenCount = countAvailableHiddenPanels(this.ctx.panelSettings, {
      isDesktopApp: this.ctx.isDesktopApp,
    });
    this.addPanelBlockBtn.dataset.hiddenPanelCount = String(hiddenCount);
    const label = hiddenCount > 0
      ? t('components.panel.addPanelsMore', { count: hiddenCount })
      : t('components.panel.addPanel');
    this.addPanelLabelEl.textContent = label;
    this.addPanelBlockBtn.setAttribute('aria-label', label);
  }

  /**
   * Lazily instantiates and mounts LiveNewsPanel when channels become available
   * mid-session (e.g. user adds channels via the standalone manager on a variant
   * whose defaults are empty). No-op if the panel already exists or still has no
   * channels. Called from the liveChannels storage event handler.
   */
  mountLiveNewsIfReady(): void {
    if (this.ctx.panels['live-news']) return;
    // The deferred mount owns the retries, so a failed download is not dropped here.
    const deferred = this.deferredPanelMounts.get('live-news');
    if (deferred) {
      deferred.failed = false;
      deferred.retryAttempts = 0;
      this.mountDeferredPanel('live-news');
      return;
    }
    const grid = document.getElementById('panelsGrid');
    if (this.lazyPanelRegistrations.has('live-news') && grid) {
      this.mountLazyPanel('live-news', grid);
      return;
    }
    void this.importPanel(
      'live-news',
      () => import('@/components/LiveNewsPanel'),
      'LiveNewsPanel',
      (LiveNewsPanel, module) => {
        const liveNewsModule = module as typeof import('@/components/LiveNewsPanel');
        if (liveNewsModule.getDefaultLiveChannels().length === 0 && liveNewsModule.loadChannelsFromStorage().length === 0) return null;
        return new LiveNewsPanel();
      },
    ).then((panel) => {
      if (this.ctx.isDestroyed) return;
      if (this.ctx.panels['live-news'] || !panel) return;
      this.ctx.panels['live-news'] = panel;
      const el = panel.getElement();
      this.makeDraggable(el, 'live-news');
      if (grid) {
        const addBlock = grid.querySelector('.add-panel-block');
        if (addBlock) grid.insertBefore(el, addBlock);
        else grid.appendChild(el);
      }
      this.applyPanelSettings();
      this.afterPanelMounted('live-news', panel);
    }).catch((err) => {
      console.error('[panel] failed to lazy-load "live-news"', err);
    });
  }

  private shouldCreatePanel(key: string): boolean {
    return hasPanelSettingEntry(this.ctx.panelSettings, key);
  }

  private static readonly NEWS_PANEL_TOOLTIPS: Record<string, string> = {
    centralbanks: t('components.centralBankWatch.infoTooltip'),
    'nq-news': NQ_PULSE_DISCLOSURE,
  };

  private createNewsPanel(key: string, labelKey: string): void {
    this.createNewsPanelWithLabel(key, t(labelKey), PanelLayoutManager.NEWS_PANEL_TOOLTIPS[key], key);
  }

  private createNewsPanelWithLabel(
    panelKey: string,
    label: string,
    tooltip?: string,
    categoryKey = panelKey,
  ): void {
    if (!this.shouldCreatePanel(panelKey)) return;
    // Record the category→panel-key mapping ONLY when the lazy registration
    // actually took `panelKey`. A key already claimed by a non-news panel
    // (CommoditiesPanel, SupplyChainPanel, LiveNewsPanel …) makes lazyPanel a
    // no-op, and the category must then stay out of the registry so the data
    // layer never resolves it as a news category — there is no NewsPanel to
    // render into and every feed it fetches is waste (#5376).
    const registered = this.lazyImportedPanel(panelKey, () => import('@/components/NewsPanel'), 'NewsPanel', (NewsPanel) => {
      const panel = new NewsPanel(panelKey, label, tooltip);
      this.attachRelatedAssetHandlers(panel);
      panel.setRiskScoreGetter(PanelLayoutManager.computeEventRisk);
      this.ctx.newsPanels[categoryKey] = panel;
      // Backfill on PRESENCE, not length. A category that resolved to `[]` is a
      // routine outcome — the digest simply carried no bucket for it — and this is
      // the only chance a late-mounting panel gets to clear the skeleton its
      // constructor installed. Skipping a cached `[]` used to be harmless because
      // the second news load re-rendered every category; now that the load runs
      // once per work-list that second chance is gone and the panel spins until the
      // 20-minute refresh (#5376). `renderNews([])` is what shows the empty state.
      const existingItems = this.ctx.newsByCategory[categoryKey] ?? this.firstHeadlinesPreviewItems(categoryKey);
      if (existingItems) {
        const filteredItems = this.filterItemsByTimeRange(existingItems);
        if (filteredItems.length === 0 && existingItems.length > 0) {
          panel.renderFilteredEmpty(`No items in ${this.getTimeRangeLabel()}`);
        } else {
          panel.renderNews(filteredItems);
        }
      }
      return panel;
    });
    if (registered) this.ctx.newsCategoryPanelKeys.set(categoryKey, panelKey);
  }

  // 0-100 event risk score: 0.40×severity + 0.30×geoConvergence + 0.30×CII
  // CII component omitted until lat/lon→country lookup is added; weights rebalanced to 0.57+0.43
  private static computeEventRisk(cluster: ClusteredEvent): number | null {
    if (!cluster.threat) return null;
    const levelScore: Record<string, number> = { critical: 95, high: 75, medium: 50, low: 25, info: 10 };
    const severity = (levelScore[cluster.threat.level] ?? 10) * (cluster.threat.confidence ?? 1);

    const geoAlert = (cluster.lat != null && cluster.lon != null)
      ? getLoadedAlertsNearLocation(cluster.lat, cluster.lon, 500)
      : null;
    const geoScore = geoAlert?.score ?? 0;

    // Rebalanced (CII pending): 0.57×severity + 0.43×geoConvergence
    return Math.round(0.57 * severity + 0.43 * geoScore);
  }

  private shouldMountPanelImmediately(key: string): boolean {
    const config = this.ctx.panelSettings[key];
    if (!config?.enabled) return false;
    if (shouldDeferInitialPanelMount({
      enabled: config.enabled,
      mountedEnabledCount: this.initiallyMountedEnabledPanelCount,
      isMobile: this.ctx.isMobile,
    })) {
      return false;
    }
    this.initiallyMountedEnabledPanelCount += 1;
    return true;
  }

  private insertInitialPanel(grid: HTMLElement, key: string, panel: Panel): void {
    if (this.shouldMountPanelImmediately(key)) {
      if (this.mountPanelElement(grid, key, panel)) {
        this.afterPanelMounted(key, panel);
      }
      return;
    }

    this.deferPanelMount(key, panel, grid, this.ctx.panelSettings[key]?.enabled === true);
  }

  private insertInitialPanelByKey(grid: HTMLElement, key: string): void {
    const panel = this.ctx.panels[key];
    if (panel && !panel.getElement().parentElement) {
      this.insertInitialPanel(grid, key, panel);
      return;
    }
    if (panel || !this.lazyPanelRegistrations.has(key)) return;
    // Immediate-tier lazy panels go through the same slot-reserving shell
    // contract as deferred ones (#5332): the shell occupies the panel's grid
    // slot during this synchronous boot pass and the async chunk arrival
    // replaces it in place. The previous placeholder-less mountLazyPanel path
    // inserted a brand-new grid item whenever the import resolved — field
    // mover data named those insertions as the dominant desktop CLS source.
    this.deferPanelMount(key, null, grid, this.ctx.panelSettings[key]?.enabled === true);
    if (this.shouldMountPanelImmediately(key)) {
      this.mountDeferredPanel(key);
    }
  }

  private missionPreviews = new Map<string, ProPreviewSection>();
  private missionPreviewGeneration = 0;

  private installLazyPaymentFailureBanner(): () => void {
    let disposed = false;
    let loading = false;
    let realUnsub: (() => void) | null = null;
    let subUnsub: (() => void) | null = null;
    let entUnsub: (() => void) | null = null;

    const check = (): void => {
      if (disposed || loading || realUnsub) return;
      const sub = getSubscription();
      const state = deriveBillingUxState(sub, getEntitlementState(), Date.now());
      if (!getBillingBannerVariant(state, sub?.billingEmailBounced === true)) {
        // Mirror initPaymentFailureBanner(): clear session dismissal flags when
        // billing is confirmed healthy so a future billing episode in this tab
        // still shows. Wait until the subscription watch has settled so an early
        // entitlement event on reload cannot wipe a dismissal before an on_hold
        // or bounced-email subscription snapshot arrives.
        if (isSubscriptionLoaded()) {
          try {
            for (const key of BILLING_BANNER_DISMISS_KEYS) sessionStorage.removeItem(key);
          } catch { /* noop */ }
        }
        return;
      }
      loading = true;
      void import('@/components/payment-failure-banner')
        .then(({ initPaymentFailureBanner }) => {
          if (disposed || this.ctx.isDestroyed) return;
          realUnsub = initPaymentFailureBanner();
          subUnsub?.();
          entUnsub?.();
          subUnsub = null;
          entUnsub = null;
        })
        .catch(() => {
          loading = false;
        });
    };

    subUnsub = onSubscriptionChange(() => check());
    entUnsub = onEntitlementChange(() => check());

    return () => {
      disposed = true;
      subUnsub?.();
      entUnsub?.();
      subUnsub = null;
      entUnsub = null;
      realUnsub?.();
      realUnsub = null;
    };
  }

  /**
   * Keep each mounted panel's Pro preview in sync with the ACTIVE mission
   * (plan U5). The registry is the only authority: a preview exists exactly
   * when the active mission's entry targets this panel, so a mission switch,
   * a reset, or a registry rollback all converge through this one seam.
   * Attached inside `panel.getContentHost()` and registered via
   * `panel.setProPreviewElement()`, so it scrolls with the panel's free
   * content and survives the panel's own content re-renders.
   */
  private syncMissionPreview(key: string, panel: Panel, activeMissionId?: string | null): void {
    const missionId = activeMissionId !== undefined ? activeMissionId : (loadStoredMissionPreset()?.id ?? null);
    const spec = resolveMissionPreview(missionId, key);
    if (!spec) {
      const existing = this.missionPreviews.get(key);
      if (existing) {
        panel.setProPreviewElement(null);
        existing.destroy();
        this.missionPreviews.delete(key);
      }
      return;
    }
    const existing = this.missionPreviews.get(key);
    if (existing && existing.getPreviewId() === spec.previewId) return;
    const gen = this.missionPreviewGeneration;
    void import('@/components/ProPreviewSection')
      .then(({ ProPreviewSection }) => {
        if (this.ctx.isDestroyed || gen !== this.missionPreviewGeneration) return;
        if (this.ctx.panels[key] !== panel || !panel.getElement().isConnected) return;
        const currentMissionId = loadStoredMissionPreset()?.id ?? null;
        if (currentMissionId !== missionId) return;
        syncPanelPreview(
          this.missionPreviews,
          key,
          panel.getContentHost(),
          missionId,
          (s) => new ProPreviewSection(s),
        );
        panel.setProPreviewElement(this.missionPreviews.get(key)?.getElement() ?? null);
      })
      .catch(() => {});
  }

  private syncAllMissionPreviews(): void {
    this.missionPreviewGeneration += 1;
    // One preset read for the whole board — this runs on every
    // applyPanelSettings call, mission or not (hot-path rule).
    const missionId = loadStoredMissionPreset()?.id ?? null;
    for (const [key, panel] of Object.entries(this.ctx.panels)) {
      if (panel) this.syncMissionPreview(key, panel, missionId);
    }
  }

  private mountPanelElement(grid: HTMLElement, key: string, panel: Panel, placeholder?: HTMLElement | null): boolean {
    const el = panel.getElement();
    if (el.parentElement) return false;
    applyPanelFontScale(el, this.ctx.panelSettings[key]?.fontScale);
    this.makeDraggable(el, key);
    if (placeholder?.parentNode) {
      if (import.meta.env.DEV) warnOnDeferredFootprintDrift(key, placeholder, el);
      placeholder.parentNode.replaceChild(el, placeholder);
    } else {
      this.insertByOrder(grid, el, key);
    }
    this.mobilePanelNav?.applyToNewPanel(el);
    panel.notifyConnected();
    this.syncMissionPreview(key, panel);
    return true;
  }

  private getDeferredPanelShellFootprint(key: string): DeferredPanelShellFootprint {
    return resolveDeferredPanelShellFootprint({
      panelId: key,
      naturalFootprints: PANEL_NATURAL_FOOTPRINTS,
      dynamicFootprints: DYNAMIC_PANEL_NATURAL_FOOTPRINTS,
      savedRowSpans: loadPanelSpans(),
      savedColSpans: loadPanelColSpans(),
      savedCollapsed: loadPanelCollapsed(),
    });
  }

  /** The first panel's sources NewsPanel will show: its feeds the visitor has not turned off (as loadNewsCategory filters). */
  private firstHeadlinesSourceFilter(): (source: string) => boolean {
    const feeds = FEEDS[FIRST_HEADLINES_CATEGORY] ?? CANONICAL_FEEDS[FIRST_HEADLINES_CATEGORY] ?? [];
    const feedNames = new Set(feeds.map((feed) => feed.name));
    return (source) => feedNames.has(source) && !this.ctx.disabledSources.has(source);
  }

  /**
   * The headlines the deferred shell was showing, for a NewsPanel that mounts
   * before the news load has delivered its category. Rendered only: the data
   * loader still owns `newsByCategory`, so these never count as loaded news.
   */
  private firstHeadlinesPreviewItems(categoryKey: string): NewsItem[] | undefined {
    if (categoryKey !== FIRST_HEADLINES_CATEGORY) return undefined;
    const items = primedFirstHeadlines(SITE_VARIANT, getCurrentLanguage())?.categories[categoryKey]?.items;
    if (!items) return undefined;
    const isEnabled = this.firstHeadlinesSourceFilter();
    const shown = items.map(protoItemToNewsItem).filter((item) => isEnabled(item.source));
    return shown.length > 0 ? shown : undefined;
  }

  private deferPanelMount(key: string, panel: Panel | null, grid: HTMLElement | null, withShell: boolean): void {
    const placeholder = withShell && grid ? this.insertDeferredPanelShell(key, grid) : null;
    if (placeholder) {
      // Keep the headlines the boot skeleton was showing on screen until
      // NewsPanel mounts, narrowed to the sources it will show: the category's
      // feeds the visitor has not turned off (as loadNewsCategory filters).
      if (key === FIRST_HEADLINES_CATEGORY) fillDeferredHeadlines(placeholder, this.firstHeadlinesSourceFilter());
    }
    const existing = this.deferredPanelMounts.get(key);
    existing?.observer?.disconnect();
    if (existing?.retryTimer !== null && existing?.retryTimer !== undefined) {
      clearTimeout(existing.retryTimer);
    }
    if (existing) {
      this.clearDeferredOnlineListener(existing);
    }
    if (existing?.placeholder && existing.placeholder !== placeholder) {
      existing.placeholder.remove();
    }
    const deferred: DeferredPanelMount = {
      panel,
      placeholder,
      observer: null,
      mounted: false,
      loading: null,
      retryTimer: null,
      onlineListener: null,
      retryAttempts: 0,
      failures: 0,
      failed: false,
    };
    this.deferredPanelMounts.set(key, deferred);
    if (placeholder) {
      this.observeDeferredPanelShell(key, deferred);
    }
  }

  private observeDeferredPanelShell(key: string, deferred: DeferredPanelMount): void {
    const { placeholder } = deferred;
    if (!placeholder) return;
    deferred.observer?.disconnect();
    if (deferred.retryTimer !== null) {
      clearInterval(deferred.retryTimer);
      deferred.retryTimer = null;
    }
    if (typeof window === 'undefined' || typeof IntersectionObserver === 'undefined') {
      const ric = typeof window !== 'undefined'
        ? (window as unknown as { requestIdleCallback?: (cb: () => void) => number }).requestIdleCallback
        : undefined;
      if (typeof ric === 'function') ric(() => this.mountDeferredPanel(key));
      else setTimeout(() => this.mountDeferredPanel(key), 0);
      return;
    }

    // rootMargin grows only the viewport, but the dashboard scrolls inside an
    // element that clips the shell first; scrollMargin grows that element. It
    // waits for the first scroll so start-up mounts and requests nothing extra.
    // 450px, not 900: more panels at once made each load later on a cold cache.
    const rootMargin = this.ctx.isMobile ? '700px 0px' : '900px 0px';
    deferred.observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        this.mountDeferredPanel(key);
      }
    }, this.loadsAhead ? { rootMargin, scrollMargin: '450px 0px' } : { rootMargin });
    deferred.observer.observe(placeholder);
  }

  /**
   * Load shells before they are on screen, from the first dashboard scroll on.
   * Offline a panel cannot load, so only one on screen needs to say so.
   */
  updatePanelLookahead(scrolled = false): void {
    this.dashboardScrolled ||= scrolled;
    const ahead = this.dashboardScrolled && navigator.onLine;
    if (this.loadsAhead === ahead) return;
    this.loadsAhead = ahead;
    for (const [key, deferred] of this.deferredPanelMounts) {
      // No observer means the panel is loading, waiting to retry or given up.
      if (!deferred.observer) continue;
      this.observeDeferredPanelShell(key, deferred);
    }
  }

  private getPanelMountGrid(key: string): HTMLElement | null {
    const bottomGrid = document.getElementById('mapBottomGrid');
    if (bottomGrid && this.getEffectiveUltraWide() && this.bottomSetMemory.has(key)) {
      return bottomGrid;
    }
    return document.getElementById('panelsGrid');
  }

  private clearDeferredOnlineListener(deferred: DeferredPanelMount): void {
    if (deferred.onlineListener && typeof window !== 'undefined') {
      window.removeEventListener('online', deferred.onlineListener);
    }
    deferred.onlineListener = null;
  }

  /** On in the settings, or the War Room of an open investigation. */
  private isPanelEffectivelyEnabled(key: string): boolean {
    return Boolean(this.ctx.panelSettings[key]?.enabled)
      || (key === INVESTIGATION_WAR_ROOM_PANEL_KEY && Boolean(this.ctx.activeInvestigationOverlayId));
  }

  private scheduleDeferredPanelRetry(key: string, deferred: DeferredPanelMount): void {
    if (this.ctx.isDestroyed || deferred.mounted || deferred.failed || deferred.retryTimer !== null) return;
    if (!deferred.panel && !this.lazyPanelRegistrations.has(key)) return;
    // A panel turned on after start-up has no shell to show the error or to retry from.
    if (this.ctx.panelSettings[key]?.enabled) this.ensureDeferredPanelShell(key, deferred);
    if (!deferred.placeholder?.parentNode) return;
    // A panel turned off and on again can still have a hidden shell here. A hidden
    // shell never intersects, so its retries would never run.
    if (this.isPanelEffectivelyEnabled(key)) deferred.placeholder.classList.remove('hidden');
    if (deferred.retryAttempts >= DEFERRED_PANEL_MAX_RETRY_ATTEMPTS) {
      // Stop the 1s retries after a bounded number of attempts, so a permanently
      // failing dynamic import (offline, stale chunk) cannot spin forever. The
      // shell shows the panel error with a growing countdown to the next try,
      // which also covers a connection that returns without an 'online' event.
      // An 'online' event re-arms the retry budget at once.
      deferred.failed = true;
      this.renderDeferredPanelFailure(key, deferred);
      this.renderDeferredWarRoomFailureRecovery(key, deferred);
      if (typeof window !== 'undefined') {
        this.clearDeferredOnlineListener(deferred);
        const onOnline = () => {
          if (deferred.onlineListener === onOnline) {
            deferred.onlineListener = null;
          }
          if (this.deferredPanelMounts.get(key) !== deferred || deferred.mounted || this.ctx.isDestroyed) return;
          deferred.failed = false;
          deferred.retryAttempts = 0;
          deferred.failures = 0;
          this.observeDeferredPanelShell(key, deferred);
        };
        deferred.onlineListener = onOnline;
        window.addEventListener('online', onOnline, { once: true });
      }
      return;
    }
    deferred.retryAttempts += 1;
    deferred.retryTimer = setTimeout(() => {
      deferred.retryTimer = null;
      if (this.deferredPanelMounts.get(key) !== deferred || deferred.mounted || this.ctx.isDestroyed) return;
      this.observeDeferredPanelShell(key, deferred);
    }, DEFERRED_PANEL_RETRY_DELAY_MS);
  }

  /** Panel.showError(), for a panel whose code never arrived. */
  private renderDeferredPanelFailure(key: string, deferred: DeferredPanelMount): void {
    const { placeholder } = deferred;
    const content = placeholder?.querySelector<HTMLElement>('.panel-content');
    if (!placeholder || !content) return;
    let remaining = retryBackoffSeconds(deferred.failures);
    deferred.failures += 1;
    const countdown = h('div', { className: 'panel-error-countdown' });
    const showRemaining = () => { countdown.textContent = `${t('common.retrying')} (${remaining}s)`; };
    // Headlines carried over from the boot skeleton are worth more than an error.
    if (content.dataset.shellHeadlines === undefined) {
      placeholder.removeAttribute('aria-hidden');
      showRemaining();
      const state = panelErrorState(t('common.failedToLoad'), countdown);
      content.replaceChildren(state);
      this.offerReload(state);
    }
    if (deferred.retryTimer !== null) {
      clearInterval(deferred.retryTimer);
      deferred.retryTimer = null;
    }
    deferred.retryTimer = setInterval(() => {
      if (this.ctx.isDestroyed) {
        if (deferred.retryTimer !== null) {
          clearInterval(deferred.retryTimer);
          deferred.retryTimer = null;
        }
        return;
      }
      remaining -= 1;
      showRemaining();
      if (remaining > 0) return;
      deferred.failed = false;
      deferred.retryAttempts = 0;
      this.observeDeferredPanelShell(key, deferred);
    }, 1_000);
  }

  /**
   * Older Chromium cannot request a failed file again until the page reloads, and
   * the automatic reload runs once per build. After that, only the user can
   * reload, and only while the server answers: offline it would lose the page.
   */
  private offerReload(container: HTMLElement): void {
    if (!isChunkReloadSpent()) return;
    void serverAnswers().then((answers) => {
      if (!answers || !container.isConnected || this.ctx.isDestroyed) return;
      const button = h('button', { type: 'button', className: 'panel-error-reload' }, t('components.settings.reloadNow'));
      button.addEventListener('click', () => {
        void reloadIfServerAnswers().then((reloading) => { if (!reloading) button.remove(); });
      });
      // A short panel has no room for both.
      container.querySelector('.panel-error-radar')?.remove();
      container.append(button);
    });
  }

  private mountDeferredPanel(key: string): boolean {
    const deferred = this.deferredPanelMounts.get(key);
    if (!deferred || deferred.mounted || deferred.loading || deferred.failed) return false;
    const grid = this.getPanelMountGrid(key);
    if (!grid && !deferred.placeholder?.parentNode) return false;

    deferred.observer?.disconnect();
    deferred.observer = null;
    if (deferred.retryTimer !== null) {
      clearTimeout(deferred.retryTimer);
      deferred.retryTimer = null;
    }
    this.clearDeferredOnlineListener(deferred);
    const targetGrid = grid ?? (deferred.placeholder!.parentNode as HTMLElement);
    // Older Chromium never requests a module again once its import failed, so an
    // import that cannot succeed would cost this panel until the next page load.
    if (!deferred.panel && browserReportsNoPanelCode()) {
      deferred.loading = canDownloadPanelCode().then((can) => {
        if (this.deferredPanelMounts.get(key) !== deferred || deferred.mounted || this.ctx.isDestroyed) return;
        if (can) return this.loadDeferredPanel(key, deferred, targetGrid);
        deferred.loading = null;
        deferred.retryAttempts = DEFERRED_PANEL_MAX_RETRY_ATTEMPTS;
        this.scheduleDeferredPanelRetry(key, deferred);
      });
      return false;
    }
    void this.loadDeferredPanel(key, deferred, targetGrid);
    return true;
  }

  private loadDeferredPanel(key: string, deferred: DeferredPanelMount, targetGrid: HTMLElement): Promise<void> {
    markLcpDebug('wm:panel:deferred-mount-start', { panel: key });
    const finish = (panel: Panel | null): void => {
      const current = this.deferredPanelMounts.get(key);
      if (current !== deferred || deferred.mounted) return;
      deferred.loading = null;
      if (deferred.empty) {
        // Not a failed download: no error and no retries. mountLiveNewsIfReady() asks again.
        deferred.empty = false;
        deferred.failed = true;
        deferred.placeholder?.remove();
        deferred.placeholder = null;
        return;
      }
      if (!panel || this.ctx.isDestroyed) {
        markLcpDebug('wm:panel:deferred-mount-unavailable', { panel: key });
        this.scheduleDeferredPanelRetry(key, deferred);
        return;
      }
      const placeholder = deferred.placeholder;
      const mounted = this.mountPanelElement(targetGrid, key, panel, placeholder);
      if (mounted) {
        this.afterPanelMounted(key, panel);
      }
      deferred.mounted = true;
      deferred.placeholder = null;
      this.deferredPanelMounts.delete(key);
      markLcpDebug('wm:panel:deferred-mount-ready', { mounted, panel: key });
    };

    if (deferred.panel) {
      finish(deferred.panel);
      return Promise.resolve();
    }
    deferred.loading = this.loadRegisteredPanel(key).then(finish, () => finish(null));
    return deferred.loading;
  }

  private mountLazyPanel(key: string, grid: HTMLElement): void {
    void this.loadRegisteredPanel(key).then((panel) => {
      if (!panel || this.ctx.isDestroyed) return;
      if (this.mountPanelElement(grid, key, panel)) {
        this.afterPanelMounted(key, panel);
      }
    });
  }

  private scheduleHydrationForPanelElement(element: HTMLElement, fallbackPhase: HydrationSchedulePhase = 'near'): void {
    if (typeof window === 'undefined') {
      this.scheduleLoadAllData(fallbackPhase);
      return;
    }

    measure(() => {
      const rect = element.getBoundingClientRect();
      const viewportHeight = window.innerHeight || document.documentElement.clientHeight || 0;
      const phase: HydrationSchedulePhase = rect.top < viewportHeight && rect.bottom > 0 ? 'visible' : 'near';
      mutate(() => {
        if (this.ctx.isDestroyed) return;
        this.scheduleLoadAllData(phase);
      });
    });
  }

  private observePanelForHydration(panel: Panel): void {
    if (this.observedHydrationPanels.has(panel)) return;
    this.observedHydrationPanels.add(panel);
    panel.observeNearViewport(() => {
      this.scheduleHydrationForPanelElement(panel.getElement(), 'near');
    }, 200);
  }

  private afterPanelMounted(key: string, panel: Panel): void {
    const domain = CORRELATION_DOMAINS.find(domain => key === `${domain}-correlation`);
    const engine = this.ctx.correlationEngine;
    if (domain && engine) {
      (panel as CorrelationPanel).setAssessmentHandler(cards => engine.assessCards(domain, cards));
    }
    const config = this.ctx.panelSettings[key];
    const effectiveEnabled = Boolean(config?.enabled)
      || (key === INVESTIGATION_WAR_ROOM_PANEL_KEY && Boolean(this.ctx.activeInvestigationOverlayId));
    if (config) panel.toggle(config.enabled);
    if (key === INVESTIGATION_WAR_ROOM_PANEL_KEY && this.ctx.activeInvestigationOverlayId) {
      panel.toggle(true);
    }
    applyScopeToPanel(key, panel);
    this.bindPanelFilterChoice(key, panel);
    if (key === STORAGE_ATLAS_PANEL_KEY) this.deliverPendingStorageFacility(panel);
    if (key === SUPPLY_CHAIN_PANEL_KEY) this.deliverPendingSupplyChainChokepoint(panel);
    if (key === INVESTIGATION_WAR_ROOM_PANEL_KEY) this.deliverPendingInvestigation(panel);
    this.observePanelForHydration(panel);
    if (effectiveEnabled) {
      this.scheduleHydrationForPanelElement(panel.getElement(), 'near');
      // Deferred App-owned panels (Stablecoins, ETF flows, Gulf economies,
      // etc.) are absent when the scroll frame first scans state. Hand off
      // again after mounting so their panel-specific loader can run without a
      // second user scroll. App gates this callback until slow-tier readiness.
      this.callbacks.primeVisiblePanelData();
    }
  }

  private getPanelElementForOrdering(key: string): HTMLElement | null {
    if (key === 'chat-analyst') {
      const marker = this.analystFloatingHud?.getDockedHomeMarker();
      if (marker) return marker;
    }
    const deferred = this.deferredPanelMounts.get(key);
    if (deferred && !deferred.mounted) {
      if (deferred.placeholder) return deferred.placeholder;
      if (!this.ctx.panelSettings[key]?.enabled) return null;
      this.mountDeferredPanel(key);
    }
    return this.ctx.panels[key]?.getElement() ?? null;
  }

  private async createPanels(): Promise<void> {
    const panelsGrid = document.getElementById('panelsGrid')!;
    this.initiallyMountedEnabledPanelCount = 0;

    const mapContainer = document.getElementById('mapContainer') as HTMLElement;
    const preferGlobe = getStoredMapModePreference() === 'globe';
    // Dynamic import: keeps maplibre-gl + @deck.gl/* + @loaders.gl + @luma.gl out of
    // the entry chunk.
    //
    // U3 (#4459): kick off the map chunk fetch HERE but await it only after the ~730
    // lines of panel registration below, so registration runs concurrently with the
    // fetch instead of serialized behind it. This is the restructure the prior canary
    // comment called for: panel setup is map-tolerant: callback uses are `?.`-guarded,
    // and the one eager bridge (SupplyChainPanel -> MapContainer) is replayed below.
    // ctx.currentTimeRange already defaults to '7d' (App.ts:899). The map's direct
    // uses — construction, the supply-chain bridge replay, the resilienceScore tweak,
    // initEscalationGetters/getTimeRange and onTimeRangeChanged — are grouped together
    // after the registration block (just before the onTimeRangeChanged wiring).
    // Failed-fetch reload guard: src/main.ts:285-290 (installChunkReloadGuard).
    const mapModulePromise = readChunkModule(import('@/components/MapContainer'));
    // Suppress unhandled rejection if panel registration throws before awaiting mapModulePromise.
    mapModulePromise.catch(() => {});

    this.createNewsPanel('politics', 'panels.politics');
    this.createNewsPanel('tech', 'panels.tech');
    this.createNewsPanel('finance', 'panels.finance');

    this.lazyDefaultPanel('heatmap', () => import('@/components/MarketPanel'), 'HeatmapPanel');
    this.lazyDefaultPanel('markets', () => import('@/components/MarketPanel'), 'MarketPanel');
    this.lazyDefaultPanel('stock-analysis', () => import('@/components/StockAnalysisPanel'), 'StockAnalysisPanel');
    this.lazyDefaultPanel('stock-backtest', () => import('@/components/StockBacktestPanel'), 'StockBacktestPanel');
    // Web premium gating for stock-analysis and stock-backtest is handled
    // reactively by updatePanelGating() via auth state subscription.

    this.lazyImportedPanel('monitors', () => import('@/components/MonitorPanel'), 'MonitorPanel', (MonitorPanel) => {
      const monitorPanel = new MonitorPanel(this.ctx.monitors);
      monitorPanel.onChanged((monitors) => {
        this.ctx.monitors = monitors;
        const saved = saveToStorage(STORAGE_KEYS.monitors, monitors);
        this.callbacks.updateMonitorResults();
        return saved;
      });
      return monitorPanel;
    });

    // Latest Brief — reads /api/latest-brief and opens the hosted
    // magazine on click. Self-fetching (no data-loader integration);
    // PRO gating handled by the base Panel class via premium: 'locked'.
    this.lazyDefaultPanel('latest-brief', () => import('@/components/LatestBriefPanel'), 'LatestBriefPanel');

    this.lazyDefaultPanel('commodities', () => import('@/components/MarketPanel'), 'CommoditiesPanel');
    this.lazyDefaultPanel('energy-complex', () => import('@/components/EnergyComplexPanel'), 'EnergyComplexPanel');
    this.lazyDefaultPanel('grid-disruption-clock', () => import('@/components/GridDisruptionClockPanel'), 'GridDisruptionClockPanel');
    this.lazyDefaultPanel('oil-inventories', () => import('@/components/OilInventoriesPanel'), 'OilInventoriesPanel');
    this.lazyDefaultPanel('energy-crisis', () => import('@/components/EnergyCrisisPanel'), 'EnergyCrisisPanel');
    this.lazyDefaultPanel('chokepoint-strip', () => import('@/components/ChokepointStripPanel'), 'ChokepointStripPanel');
    this.lazyPanel('pipeline-status', () =>
      this.importPanel('pipeline-status', () => import('@/components/PipelineStatusPanel'), 'PipelineStatusPanel', (PipelineStatusPanel) => new PipelineStatusPanel()),
    );
    this.lazyPanel('storage-facility-map', () =>
      this.importPanel('storage-facility-map', () => import('@/components/StorageFacilityMapPanel'), 'StorageFacilityMapPanel', (StorageFacilityMapPanel) => new StorageFacilityMapPanel()),
    );
    this.lazyPanel(INVESTIGATION_WAR_ROOM_PANEL_KEY, () =>
      this.importPanel(
        INVESTIGATION_WAR_ROOM_PANEL_KEY,
        () => import('@/components/InvestigationWarRoomPanel'),
        'InvestigationWarRoomPanel',
        (InvestigationWarRoomPanel) => new InvestigationWarRoomPanel({
          getActiveTabId: () => this.getActiveTabId(),
          onRequestSignIn: () => this.ctx.authModal?.open(),
          onExitTransient: () => this.exitInvestigationOverlay(),
          onInvestigationLoaded: (record) => {
            if (this.ctx.activeInvestigationOverlayId && record?.investigationId) {
              if (this.ctx.activeInvestigationOverlayId !== record.investigationId) {
                this.ctx.activeInvestigationOverlayId = record.investigationId;
                this.callbacks.syncUrlStateNow?.();
              }
            }
            if (this.ctx.activeInvestigationOverlayId) {
              if (record?.countryIso2) {
                // Transient read-only scope narrowing for system investigations;
                // bypasses hasTabFocus() and never persists to PanelTab.scope.
                restoreActiveScope({
                  countries: [record.countryIso2],
                  includeNeighbours: false,
                });
              } else {
                restoreActiveScope(this.investigationOverlaySnapshot?.scope ?? null);
              }
            }
          },
        }),
      ),
    );
    this.lazyPanel('fuel-shortages', () =>
      this.importPanel('fuel-shortages', () => import('@/components/FuelShortagePanel'), 'FuelShortagePanel', (FuelShortagePanel) => new FuelShortagePanel()),
    );
    this.lazyPanel('energy-disruptions', () =>
      this.importPanel('energy-disruptions', () => import('@/components/EnergyDisruptionsPanel'), 'EnergyDisruptionsPanel', (EnergyDisruptionsPanel) => new EnergyDisruptionsPanel()),
    );
    this.lazyPanel('energy-risk-overview', () =>
      this.importPanel('energy-risk-overview', () => import('@/components/EnergyRiskOverviewPanel'), 'EnergyRiskOverviewPanel', (EnergyRiskOverviewPanel) => new EnergyRiskOverviewPanel()),
    );
    this.lazyDefaultPanel('polymarket', () => import('@/components/PredictionPanel'), 'PredictionPanel');

    this.createNewsPanel('gov', 'panels.gov');
    this.createNewsPanel('intel', 'panels.intel');

    this.lazyDefaultPanel('crypto', () => import('@/components/MarketPanel'), 'CryptoPanel');
    this.lazyDefaultPanel('crypto-heatmap', () => import('@/components/MarketPanel'), 'CryptoHeatmapPanel');
    this.lazyDefaultPanel('defi-tokens', () => import('@/components/MarketPanel'), 'DefiTokensPanel');
    this.lazyDefaultPanel('ai-tokens', () => import('@/components/MarketPanel'), 'AiTokensPanel');
    this.lazyDefaultPanel('other-tokens', () => import('@/components/MarketPanel'), 'OtherTokensPanel');
    this.createNewsPanel('middleeast', 'panels.middleeast');
    this.createNewsPanel('layoffs', 'panels.layoffs');
    this.createNewsPanel('ai', 'panels.ai');
    this.createNewsPanel('startups', 'panels.startups');
    this.createNewsPanel('vcblogs', 'panels.vcblogs');
    this.createNewsPanel('regionalStartups', 'panels.regionalStartups');
    this.createNewsPanel('unicorns', 'panels.unicorns');
    this.createNewsPanel('accelerators', 'panels.accelerators');
    this.createNewsPanel('funding', 'panels.funding');
    this.createNewsPanel('producthunt', 'panels.producthunt');
    this.createNewsPanel('security', 'panels.security');
    this.createNewsPanel('policy', 'panels.policy');
    this.createNewsPanel('hardware', 'panels.hardware');
    this.createNewsPanel('cloud', 'panels.cloud');
    this.createNewsPanel('dev', 'panels.dev');
    this.createNewsPanel('github', 'panels.github');
    this.createNewsPanel('ipo', 'panels.ipo');
    this.createNewsPanel('thinktanks', 'panels.thinktanks');
    this.createNewsPanel('science', 'panels.science');
    this.lazyDefaultPanel('economic', () => import('@/components/EconomicPanel'), 'EconomicPanel');
    this.lazyDefaultPanel('global-procurement', () => import('@/components/GlobalProcurementPanel'), 'GlobalProcurementPanel');
    this.lazyDefaultPanel('consumer-prices', () => import('@/components/ConsumerPricesPanel'), 'ConsumerPricesPanel');

    this.lazyDefaultPanel('trade-policy', () => import('@/components/TradePolicyPanel'), 'TradePolicyPanel');
    this.lazyDefaultPanel('sanctions-pressure', () => import('@/components/SanctionsPressurePanel'), 'SanctionsPressurePanel');
    this.lazyImportedPanel('supply-chain', () => import('@/components/SupplyChainPanel'), 'SupplyChainPanel', (SupplyChainPanel) => {
      const supplyChainPanel = new SupplyChainPanel();
      supplyChainPanel.setOnScenarioActivate((id, result) => {
        this.ctx.map?.activateScenario(id, result);
      });
      supplyChainPanel.setOnDismissScenario(() => {
        this.ctx.map?.deactivateScenario();
      });
      this.ctx.map?.setSupplyChainPanel(supplyChainPanel);
      return supplyChainPanel;
    });
    this.lazyImportedPanel('china-corridors', () => import('@/components/ChinaCorridorPanel'), 'ChinaCorridorPanel', (ChinaCorridorPanel) => {
      const panel = new ChinaCorridorPanel();
      panel.setOnCorridorSelect((corridor) => {
        const rendererSupportsOverlay = this.ctx.map?.setChinaCorridorSelection(corridor);
        if (this.ctx.isMobile) this.revealMobileMap();
        return rendererSupportsOverlay;
      });
      this.ctx.map?.setOnChinaCorridorRendererCapabilityChange((supported) => {
        panel.setRendererSupportsOverlay(supported);
      });
      return panel;
    });
    this.lazyDefaultPanel(
      'china-activity-nowcast',
      () => import('@/components/ChinaActivityNowcastPanel'),
      'ChinaActivityNowcastPanel',
    );

    this.createNewsPanel('africa', 'panels.africa');
    this.createNewsPanel('latam', 'panels.latam');
    this.createNewsPanel('asia', 'panels.asia');
    this.createNewsPanel('energy', 'panels.energy');

    // Iterate CANONICAL_FEEDS (union of all variants), not just the active
    // variant's FEEDS preset — so a news panel the user customized in from
    // another variant (e.g. Finance `forex` added to a `full` session) still
    // gets a NewsPanel created. The panelSettings gate inside
    // newsPanelKeyForCategory ensures only panels the user actually has an entry
    // for are instantiated.
    //
    // Every registration above has already run, so `isPanelKeyClaimed` is the
    // live answer to "does a data panel already own this feed-category key?" —
    // the fact the collision remap is derived from, instead of the hardcoded
    // `markets`/`crypto`/`economic` set that silently omitted `commodities`
    // (#5871). See src/app/news-panel-keys.ts.
    const newsPanelKeyLookups = newsPanelKeyLookupsFor({
      canonicalFeeds: CANONICAL_FEEDS,
      panels: this.ctx.panels,
      lazyPanelRegistrations: this.lazyPanelRegistrations,
      newsCategoryPanelKeys: this.ctx.newsCategoryPanelKeys,
      panelSettings: this.ctx.panelSettings,
      lateRegisteredPanelKeys: LATE_REGISTERED_PANEL_KEYS,
    });
    for (const key of Object.keys(CANONICAL_FEEDS)) {
      const panelKey = newsPanelKeyForCategory(key, newsPanelKeyLookups);
      if (!panelKey) continue;
      const panelConfig = this.ctx.panelSettings[panelKey];
      const label = panelConfig?.name ?? key.charAt(0).toUpperCase() + key.slice(1);
      const tooltip = PanelLayoutManager.NEWS_PANEL_TOOLTIPS[panelKey] ?? PanelLayoutManager.NEWS_PANEL_TOOLTIPS[key];
      this.createNewsPanelWithLabel(panelKey, label, tooltip, key);
    }

    this.lazyDefaultPanel('gdelt-intel', () => import('@/components/GdeltIntelPanel'), 'GdeltIntelPanel');

    this.lazyPanel('deduction', () =>
      this.importPanel(
        'deduction',
        () => import('@/components/DeductionPanel'),
        'DeductionPanel',
        (DeductionPanel) => new DeductionPanel(() => this.ctx.allNews),
      ),
    );
    this.lazyPanel('media-perspective', () =>
      this.importPanel(
        'media-perspective',
        () => import('@/components/MediaPerspectivePanel'),
        'MediaPerspectivePanel',
        (MediaPerspectivePanel) => new MediaPerspectivePanel(),
      ),
    );
    this.lazyPanel('regional-intelligence', () =>
      this.importPanel(
        'regional-intelligence',
        () => import('@/components/RegionalIntelligenceBoard'),
        'RegionalIntelligenceBoard',
        (RegionalIntelligenceBoard) => new RegionalIntelligenceBoard(),
      ),
    );

    this.lazyImportedPanel('cii', () => import('@/components/CIIPanel'), 'CIIPanel', (CIIPanel) => {
      const ciiPanel = new CIIPanel();
      ciiPanel.setShareStoryHandler((code, name) => {
        this.callbacks.openCountryStory(code, name);
      });
      ciiPanel.setCountryClickHandler((code) => {
        this.callbacks.openCountryBrief(code);
      });
      return ciiPanel;
    });

    this.lazyDefaultPanel('cascade', () => import('@/components/CascadePanel'), 'CascadePanel');
    this.lazyDefaultPanel('satellite-fires', () => import('@/components/SatelliteFiresPanel'), 'SatelliteFiresPanel');

    this.lazyDefaultPanel('defense-patents', () => import('@/components/DefensePatentsPanel'), 'DefensePatentsPanel');
    this.lazyDefaultPanel('toronto-safety', () => import('@/components/TorontoSafetyPanel'), 'TorontoSafetyPanel');

    // Correlation engine panels
    this.lazyImportedPanel('military-correlation', () => import('@/components/MilitaryCorrelationPanel'), 'MilitaryCorrelationPanel', (MilitaryCorrelationPanel) => {
      const p = new MilitaryCorrelationPanel();
      p.setMapNavigateHandler((lat, lon) => { this.ctx.map?.setCenter(lat, lon, 6); });
      return p;
    });
    this.lazyImportedPanel('escalation-correlation', () => import('@/components/EscalationCorrelationPanel'), 'EscalationCorrelationPanel', (EscalationCorrelationPanel) => {
      const p = new EscalationCorrelationPanel();
      p.setMapNavigateHandler((lat, lon) => { this.ctx.map?.setCenter(lat, lon, 4); });
      return p;
    });
    this.lazyImportedPanel('economic-correlation', () => import('@/components/EconomicCorrelationPanel'), 'EconomicCorrelationPanel', (EconomicCorrelationPanel) => {
      const p = new EconomicCorrelationPanel();
      p.setMapNavigateHandler((lat, lon) => { this.ctx.map?.setCenter(lat, lon, 4); });
      return p;
    });
    this.lazyImportedPanel('disaster-correlation', () => import('@/components/DisasterCorrelationPanel'), 'DisasterCorrelationPanel', (DisasterCorrelationPanel) => {
      const p = new DisasterCorrelationPanel();
      p.setMapNavigateHandler((lat, lon) => { this.ctx.map?.setCenter(lat, lon, 5); });
      return p;
    });

    this.lazyImportedPanel('strategic-risk', () => import('@/components/StrategicRiskPanel'), 'StrategicRiskPanel', (StrategicRiskPanel) => {
      const strategicRiskPanel = new StrategicRiskPanel();
      strategicRiskPanel.setLocationClickHandler((lat, lon) => {
        this.ctx.map?.setCenter(lat, lon, 4);
      });
      return strategicRiskPanel;
    });

    this.lazyImportedPanel('strategic-posture', () => import('@/components/StrategicPosturePanel'), 'StrategicPosturePanel', (StrategicPosturePanel) => {
      const strategicPosturePanel = new StrategicPosturePanel(() => this.ctx.allNews);
      strategicPosturePanel.setLocationClickHandler((lat, lon) => {
        this.ctx.map?.setCenter(lat, lon, 4);
      });
      return strategicPosturePanel;
    });

    this.lazyImportedPanel('ucdp-events', () => import('@/components/UcdpEventsPanel'), 'UcdpEventsPanel', (UcdpEventsPanel) => {
      const ucdpEventsPanel = new UcdpEventsPanel();
      ucdpEventsPanel.setEventClickHandler((lat, lon) => {
        this.ctx.map?.setCenter(lat, lon, 5);
      });
      return ucdpEventsPanel;
    });

    this.lazyDefaultPanel('disease-outbreaks', () => import('@/components/DiseaseOutbreaksPanel'), 'DiseaseOutbreaksPanel');
    this.lazyDefaultPanel('social-velocity', () => import('@/components/SocialVelocityPanel'), 'SocialVelocityPanel');
    this.lazyDefaultPanel('wsb-ticker-scanner', () => import('@/components/WsbTickerScannerPanel'), 'WsbTickerScannerPanel');

    this.lazyImportedPanel('displacement', () => import('@/components/DisplacementPanel'), 'DisplacementPanel', (DisplacementPanel) => {
      const p = new DisplacementPanel();
      p.setCountryClickHandler((lat: number, lon: number) => { this.ctx.map?.setCenter(lat, lon, 4); });
      return p;
    });

    this.lazyImportedPanel('ukmto-incidents', () => import('@/components/UkmtoIncidentsPanel'), 'UkmtoIncidentsPanel', (UkmtoIncidentsPanel) => {
      const panel = new UkmtoIncidentsPanel();
      panel.setLocationClickHandler((lat: number, lon: number) => {
        if (this.ctx.isMobile) this.revealMobileMap();
        this.ctx.map?.setCenter(lat, lon, 6);
      });
      return panel;
    });

    this.lazyImportedPanel('reservoir-levels', () => import('@/components/ReservoirLevelsPanel'), 'ReservoirLevelsPanel', (ReservoirLevelsPanel) => {
      const panel = new ReservoirLevelsPanel();
      panel.setSelectHandler((reservoir) => {
        const map = this.ctx.map;
        if (!map) return;
        if (this.ctx.isMobile) this.revealMobileMap();
        if (!this.ctx.mapLayers.reservoirLevels && getAllowedLayerKeys(SITE_VARIANT as MapVariant).has('reservoirLevels')) {
          map.enableLayer('reservoirLevels');
          this.ctx.mapLayers.reservoirLevels = true;
          saveToStorage(STORAGE_KEYS.mapLayers, this.ctx.mapLayers);
        }
        map.openReservoir(reservoir);
      });
      return panel;
    });

    this.lazyImportedPanel('climate', () => import('@/components/ClimateAnomalyPanel'), 'ClimateAnomalyPanel', (ClimateAnomalyPanel) => {
      const p = new ClimateAnomalyPanel();
      p.setZoneClickHandler((lat: number, lon: number) => { this.ctx.map?.setCenter(lat, lon, 4); });
      return p;
    });

    this.lazyDefaultPanel('population-exposure', () => import('@/components/PopulationExposurePanel'), 'PopulationExposurePanel');

    this.lazyImportedPanel('security-advisories', () => import('@/components/SecurityAdvisoriesPanel'), 'SecurityAdvisoriesPanel', (SecurityAdvisoriesPanel) => {
      const p = new SecurityAdvisoriesPanel();
      p.setRefreshHandler(() => { void this.callbacks.loadSecurityAdvisories?.(); });
      return p;
    });

    this.lazyImportedPanel('radiation-watch', () => import('@/components/RadiationWatchPanel'), 'RadiationWatchPanel', (RadiationWatchPanel) => {
      const p = new RadiationWatchPanel();
      p.setLocationClickHandler((lat: number, lon: number) => { this.ctx.map?.setCenter(lat, lon, 4); });
      return p;
    });

    this.lazyImportedPanel('thermal-escalation', () => import('@/components/ThermalEscalationPanel'), 'ThermalEscalationPanel', (ThermalEscalationPanel) => {
      const p = new ThermalEscalationPanel();
      p.setLocationClickHandler((lat: number, lon: number) => { this.ctx.map?.setCenter(lat, lon, 4); });
      return p;
    });

    const _lockPanels = this.ctx.isDesktopApp && !hasPremiumAccess();

    this.lazyDefaultPanel('daily-market-brief', () => import('@/components/DailyMarketBriefPanel'), 'DailyMarketBriefPanel');

    this.lazyDefaultPanel('market-implications', () => import('@/components/MarketImplicationsPanel'), 'MarketImplicationsPanel');
    // Gating for daily-market-brief, market-implications, and chat-analyst is handled
    // reactively by updatePanelGating() via auth state subscription (all in WEB_PREMIUM_PANELS).

    this.lazyImportedPanel('chat-analyst', () => import('@/components/ChatAnalystPanel'), 'ChatAnalystPanel', (ChatAnalystPanel) => {
      // agent-bus-applier (and its zod-backed shared/agent-bus-actions schemas, ~69KB)
      // is only reachable through this lazy panel's action handler. Start loading it
      // here so it stays off the eager main entry, but do not make plain chat depend
      // on the optional dashboard-control chunk being available.
      const panel = new ChatAnalystPanel();
      // The country brief open on the dashboard (a map click opens one) is the
      // country the user is looking at (#12010).
      panel.setGeoContextProvider(() => {
        const brief = this.ctx.countryBriefPage;
        return brief?.isVisible() ? brief.getCode() : null;
      });
      void import('@/app/agent-bus-applier')
        .then(({ applyAnalystActionWithUndo }) => {
          panel.setDashboardActionHandler((action) => applyAnalystActionWithUndo(this.ctx, action, {
            getPanelConfig: (panelId) => getEffectivePanelConfig(panelId, SITE_VARIANT),
            isPanelAllowed: (panelId, config) => isPanelEntitled(panelId, config, hasPremiumAccess(getAuthState())),
            hasPremiumAccess: () => hasPremiumAccess(getAuthState()),
            applyViewChange: (viewAction) => {
              if (viewAction.view) trackMapViewChange(viewAction.view);
              this.callbacks.syncUrlStateNow?.();
            },
            applyLayerChange: this.callbacks.applyMapLayerChange,
            setPanelEnabled: this.callbacks.setPanelEnabled,
            waitForPanelLive: (panelId) => waitUntilPanelLive({
              isLive: () => isCatalogPanelLive(panelId, this.ctx.panels),
            }),
            openSettings: (section) => this.openSettingsFromAnalyst(section),
            closeSettings: () => this.ctx.unifiedSettings?.close(),
            openBilling: () => this.openBillingFromAnalyst(),
            getActiveTabId: () => this.getActiveTabId(),
            exitInvestigationOverlay: () => this.exitInvestigationOverlay(),
            syncUrlStateNow: this.callbacks.syncUrlStateNow,
            onRevealPanel: (element) => this.analystFloatingHud?.revealActionTarget(element, 'panel') ?? undefined,
            onRevealMap: () => this.revealMapForAnalystAction(),
          }));
        })
        .catch((err) => {
          console.error('[panel] failed to lazy-load "chat-analyst" dashboard action handler', err);
        });
      return panel;
    });

    this.lazyDefaultPanel(
      'forecast',
      () => import('@/components/ForecastPanel'),
      'ForecastPanel',
      undefined,
      _lockPanels ? ['AI-powered geopolitical forecasts', 'Cross-domain cascade predictions', 'Prediction market calibration'] : undefined,
    );

    this.lazyDefaultPanel(
      'oref-sirens',
      () => import('@/components/OrefSirensPanel'),
      'OrefSirensPanel',
      undefined,
      _lockPanels ? [t('premium.features.orefSirens1'), t('premium.features.orefSirens2')] : undefined,
    );

    this.lazyDefaultPanel(
      'ukraine-sirens',
      () => import('@/components/UkraineSirensPanel'),
      'UkraineSirensPanel',
      (panel) => {
        panel.setLifecycleHandlers({
          onFetch: () => this.callbacks.loadUkraineAlerts?.() ?? Promise.resolve(),
          onShow: () => { void this.callbacks.loadUkraineAlerts?.(); },
          onHide: () => { this.callbacks.stopUkraineAlerts?.(); },
          onDestroy: () => { this.callbacks.stopUkraineAlerts?.(); },
        });
        void this.callbacks.loadUkraineAlerts?.();
      },
      _lockPanels ? [t('premium.features.ukraineSirens1'), t('premium.features.ukraineSirens2')] : undefined,
    );

    this.lazyDefaultPanel(
      'telegram-intel',
      () => import('@/components/TelegramIntelPanel'),
      'TelegramIntelPanel',
      (panel) => panel.setAccessGrantedHandler(() => { void this.callbacks.loadTelegramIntel?.(); }),
    );

    this.lazyDefaultPanel(
      'x-intel',
      () => import('@/components/XIntelPanel'),
      'XIntelPanel',
      undefined,
      _lockPanels ? [t('premium.features.xIntel1'), t('premium.features.xIntel2')] : undefined,
    );

    this.lazyPanel('gcc-investments', async () => {
      const { focusInvestmentOnMap } = await readChunkModule(import('@/services/investments-focus'), { retries: true });
      return this.importPanel('gcc-investments', () => import('@/components/InvestmentsPanel'), 'InvestmentsPanel', (InvestmentsPanel) =>
        new InvestmentsPanel((inv) => {
          focusInvestmentOnMap(this.ctx.map, this.ctx.mapLayers, inv.lat, inv.lon);
        }),
      );
    });

    this.lazyDefaultPanel('world-clock', () => import('@/components/WorldClockPanel'), 'WorldClockPanel');

    this.lazyImportedPanel('airline-intel', () => import('@/components/AirlineIntelPanel'), 'AirlineIntelPanel', (AirlineIntelPanel) => {
      const panel = new AirlineIntelPanel();
      void import('@/components/AviationCommandBar')
        .then(({ AviationCommandBar }) => {
          if (!this.ctx.isDestroyed) this.aviationCommandBar = new AviationCommandBar();
        })
        .catch((err) => {
          console.error('[panel] failed to lazy-load "airline-intel" command bar', err);
        });
      return panel;
    });

    this.lazyPanel('gulf-economies', () =>
      this.importPanel('gulf-economies', () => import('@/components/GulfEconomiesPanel'), 'GulfEconomiesPanel', (GulfEconomiesPanel) => new GulfEconomiesPanel()),
    );
    this.lazyPanel('grocery-basket', () =>
      this.importPanel('grocery-basket', () => import('@/components/GroceryBasketPanel'), 'GroceryBasketPanel', (GroceryBasketPanel) => new GroceryBasketPanel()),
    );
    this.lazyPanel('bigmac', () =>
      this.importPanel('bigmac', () => import('@/components/BigMacPanel'), 'BigMacPanel', (BigMacPanel) => new BigMacPanel()),
    );
    this.lazyPanel('fx', () =>
      this.importPanel('fx', () => import('@/components/FxPanel'), 'FxPanel', (FxPanel) => new FxPanel()),
    );
    this.lazyPanel('fuel-prices', () =>
      this.importPanel('fuel-prices', () => import('@/components/FuelPricesPanel'), 'FuelPricesPanel', (FuelPricesPanel) => new FuelPricesPanel()),
    );
    this.lazyPanel('fao-food-price-index', () =>
      this.importPanel('fao-food-price-index', () => import('@/components/FaoFoodPriceIndexPanel'), 'FaoFoodPriceIndexPanel', (FaoFoodPriceIndexPanel) => new FaoFoodPriceIndexPanel()),
    );
    this.lazyPanel('climate-news', () =>
      this.importPanel('climate-news', () => import('@/components/ClimateNewsPanel'), 'ClimateNewsPanel', (ClimateNewsPanel) => new ClimateNewsPanel()),
    );

    this.lazyImportedPanel('live-news', () => import('@/components/LiveNewsPanel'), 'LiveNewsPanel', (LiveNewsPanel, module) => {
      const liveNewsModule = module as typeof import('@/components/LiveNewsPanel');
      if (liveNewsModule.getDefaultLiveChannels().length === 0 && liveNewsModule.loadChannelsFromStorage().length === 0) return null;
      return new LiveNewsPanel();
    });

    this.lazyDefaultPanel('live-webcams', () => import('@/components/LiveWebcamsPanel'), 'LiveWebcamsPanel');
    this.lazyDefaultPanel('windy-webcams', () => import('@/components/PinnedWebcamsPanel'), 'PinnedWebcamsPanel');

    this.lazyPanel('events', () =>
      this.importPanel(
        'events',
        () => import('@/components/TechEventsPanel'),
        'TechEventsPanel',
        (TechEventsPanel) => {
          const panel = new TechEventsPanel('events', () => this.ctx.allNews);
          panel.setMapNavigateHandler((lat, lng) => { this.ctx.map?.setCenter(lat, lng, 10); });
          return panel;
        },
      ),
    );
    this.lazyDefaultPanel('internet-disruptions', () => import('@/components/InternetDisruptionsPanel'), 'InternetDisruptionsPanel');
    this.lazyDefaultPanel('service-status', () => import('@/components/ServiceStatusPanel'), 'ServiceStatusPanel');

    this.lazyImportedPanel('tech-readiness', () => import('@/components/TechReadinessPanel'), 'TechReadinessPanel', (TechReadinessPanel) => {
      const p = new TechReadinessPanel();
      // Auto-refresh where the variant ships the panel (full + tech) or the
      // user enabled it. The seed is global, so it loads on every edition.
      if (isPanelInVariantDefaults('tech-readiness') || this.ctx.panelSettings['tech-readiness']?.enabled === true) {
        void p.refresh();
      }
      return p;
    });

    this.lazyImportedPanel('national-debt', () => import('@/components/NationalDebtPanel'), 'NationalDebtPanel', (NationalDebtPanel) => {
      const p = new NationalDebtPanel();
      void p.refresh();
      return p;
    });

    this.lazyDefaultPanel('cross-source-signals', () => import('@/components/CrossSourceSignalsPanel'), 'CrossSourceSignalsPanel');

    // Hub panels pull retained clusters at mount rather than going through
    // callPanel()/replayPendingCalls(). That queue would have to be fed the
    // computed activities on every clustering pass, and computing tech activities
    // requires the tech-activity → tech-hub-index → ~62KB tech-geo chain — which
    // applyTechHubActivities() deliberately loads only when the panel is already
    // mounted (#4404). Pulling on mount keeps that chunk off the critical path.
    this.lazyImportedPanel('geo-hubs', () => import('@/components/GeoHubsPanel'), 'GeoHubsPanel', (GeoHubsPanel) => {
      const p = new GeoHubsPanel();
      p.setOnHubClick((hub) => { this.ctx.map?.setCenter(hub.lat, hub.lon, 4); });
      void hydrateGeoHubPanelFromClusters(p, this.ctx.latestClusters, {
        allowEmpty: this.ctx.clustersSettled,
      }).catch((err) => {
        console.error('[App] geo-hub activity hydration failed:', err);
      });
      return p;
    });

    this.lazyImportedPanel('tech-hubs', () => import('@/components/TechHubsPanel'), 'TechHubsPanel', (TechHubsPanel) => {
      const p = new TechHubsPanel();
      p.setOnHubClick((hub) => { this.ctx.map?.setCenter(hub.lat, hub.lon, 4); });
      void hydrateTechHubPanelFromClusters(p, this.ctx.latestClusters, {
        allowEmpty: this.ctx.clustersSettled,
      }).catch((err) => {
        console.error('[panel] failed to lazy-load "tech-hubs" activity data', err);
      });
      return p;
    });

    this.lazyImportedPanel('ai-regulation', () => import('@/components/RegulationPanel'), 'RegulationPanel', (RegulationPanel) => new RegulationPanel('ai-regulation'));

    this.lazyPanel('macro-signals', () =>
      this.importPanel('macro-signals', () => import('@/components/MacroSignalsPanel'), 'MacroSignalsPanel', (MacroSignalsPanel) => new MacroSignalsPanel()),
    );
    this.lazyDefaultPanel('fear-greed', () => import('@/components/FearGreedPanel'), 'FearGreedPanel');
    this.lazyDefaultPanel('aaii-sentiment', () => import('@/components/AAIISentimentPanel'), 'AAIISentimentPanel');
    this.lazyDefaultPanel('market-breadth', () => import('@/components/MarketBreadthPanel'), 'MarketBreadthPanel');
    this.lazyDefaultPanel('news-market-correlation', () => import('@/components/NewsMarketCorrelationPanel'), 'NewsMarketCorrelationPanel');
    this.lazyDefaultPanel('macro-tiles', () => import('@/components/MacroTilesPanel'), 'MacroTilesPanel');
    this.lazyDefaultPanel('fsi', () => import('@/components/FSIPanel'), 'FSIPanel');
    this.lazyDefaultPanel('nq-pulse', () => import('@/components/NqPulsePanel'), 'NqPulsePanel');
    this.lazyDefaultPanel('nq-catalysts', () => import('@/components/NqCatalystsPanel'), 'NqCatalystsPanel');
    this.lazyDefaultPanel('yield-curve', () => import('@/components/YieldCurvePanel'), 'YieldCurvePanel');
    this.lazyDefaultPanel('earnings-calendar', () => import('@/components/EarningsCalendarPanel'), 'EarningsCalendarPanel');
    this.lazyDefaultPanel('material-events', () => import('@/components/MaterialEventsPanel'), 'MaterialEventsPanel');
    this.lazyDefaultPanel('economic-calendar', () => import('@/components/EconomicCalendarPanel'), 'EconomicCalendarPanel');
    this.lazyDefaultPanel('cot-positioning', () => import('@/components/CotPositioningPanel'), 'CotPositioningPanel');
    this.lazyDefaultPanel('liquidity-shifts', () => import('@/components/LiquidityShiftsPanel'), 'LiquidityShiftsPanel');
    this.lazyDefaultPanel('positioning-247', () => import('@/components/PositioningPanel'), 'PositioningPanel');
    this.lazyDefaultPanel('gold-intelligence', () => import('@/components/GoldIntelligencePanel'), 'GoldIntelligencePanel');
    this.lazyDefaultPanel('hormuz-tracker', () => import('@/components/HormuzPanel'), 'HormuzPanel');
    this.lazyDefaultPanel('etf-flows', () => import('@/components/ETFFlowsPanel'), 'ETFFlowsPanel');
    this.lazyDefaultPanel('stablecoins', () => import('@/components/StablecoinPanel'), 'StablecoinPanel');

    if (this.ctx.isDesktopApp) {
      this.lazyImportedPanel('runtime-config', () => import('@/components/RuntimeConfigPanel'), 'RuntimeConfigPanel', (RuntimeConfigPanel) => new RuntimeConfigPanel({ mode: 'alert' }));
    }

    this.lazyDefaultPanel('insights', () => import('@/components/InsightsPanel'), 'InsightsPanel');
    if (isPanelInVariantDefaults('threat-timeline')) {
      this.lazyDefaultPanel('threat-timeline', () => import('@/components/ThreatTimelinePanel'), 'ThreatTimelinePanel');
    }

    // Global Giving panel (all variants)
    this.lazyDefaultPanel('giving', () => import('@/components/GivingPanel'), 'GivingPanel');

    // Happy variant panels (lazy-loaded — only relevant for happy variant)
    if (SITE_VARIANT === 'happy') {
      this.lazyImportedPanel('positive-feed', () => import('@/components/PositiveNewsFeedPanel'), 'PositiveNewsFeedPanel', (PositiveNewsFeedPanel) => {
        const p = new PositiveNewsFeedPanel();
        this.ctx.positivePanel = p;
        return p;
      });

      this.lazyImportedPanel('counters', () => import('@/components/CountersPanel'), 'CountersPanel', (CountersPanel) => {
        const p = new CountersPanel();
        p.startTicking();
        this.ctx.countersPanel = p;
        return p;
      });

      this.lazyImportedPanel('progress', () => import('@/components/ProgressChartsPanel'), 'ProgressChartsPanel', (ProgressChartsPanel) => {
        const p = new ProgressChartsPanel();
        this.ctx.progressPanel = p;
        return p;
      });

      this.lazyImportedPanel('breakthroughs', () => import('@/components/BreakthroughsTickerPanel'), 'BreakthroughsTickerPanel', (BreakthroughsTickerPanel) => {
        const p = new BreakthroughsTickerPanel();
        this.ctx.breakthroughsPanel = p;
        return p;
      });

      this.lazyImportedPanel('spotlight', () => import('@/components/HeroSpotlightPanel'), 'HeroSpotlightPanel', (HeroSpotlightPanel) => {
        const p = new HeroSpotlightPanel();
        p.onLocationRequest = (lat: number, lon: number) => {
          this.ctx.map?.setCenter(lat, lon, 4);
          this.ctx.map?.flashLocation(lat, lon, 3000);
        };
        this.ctx.heroPanel = p;
        return p;
      });

      this.lazyImportedPanel('digest', () => import('@/components/GoodThingsDigestPanel'), 'GoodThingsDigestPanel', (GoodThingsDigestPanel) => {
        const p = new GoodThingsDigestPanel();
        this.ctx.digestPanel = p;
        return p;
      });

      this.lazyImportedPanel('species', () => import('@/components/SpeciesComebackPanel'), 'SpeciesComebackPanel', (SpeciesComebackPanel) => {
        const p = new SpeciesComebackPanel();
        this.ctx.speciesPanel = p;
        return p;
      });

    }

    // Renewable Energy is shared by happy and energy variants.
    if (this.shouldCreatePanel('renewable')) {
      this.lazyImportedPanel('renewable', () => import('@/components/RenewableEnergyPanel'), 'RenewableEnergyPanel', (RenewableEnergyPanel) => {
        const p = new RenewableEnergyPanel();
        this.ctx.renewablePanel = p;
        return p;
      });
    }

    // Always load custom widgets — Pro gating is handled reactively by auth state.
    for (const spec of loadWidgets()) {
      if (!this.ctx.panelSettings[spec.id]) {
        this.ctx.panelSettings[spec.id] = { name: spec.title, enabled: true, priority: 3 };
      }
      const capturedSpec = spec;
      this.lazyPanel(spec.id, () =>
        this.importPanel(
          spec.id,
          () => import('@/components/CustomWidgetPanel'),
          'CustomWidgetPanel',
          (CustomWidgetPanel) => new CustomWidgetPanel(capturedSpec),
        ),
      );
    }

    for (const spec of loadMcpPanels()) {
      if (!this.ctx.panelSettings[spec.id]) {
        this.ctx.panelSettings[spec.id] = { name: spec.title, enabled: true, priority: 3 };
      }
      const capturedSpec = spec;
      this.lazyPanel(spec.id, () =>
        this.importPanel(
          spec.id,
          () => import('@/components/McpDataPanel'),
          'McpDataPanel',
          (McpDataPanel) => new McpDataPanel(capturedSpec),
        ),
      );
    }

    const variantOrder = (VARIANT_DEFAULTS[SITE_VARIANT] ?? VARIANT_DEFAULTS['full'] ?? []).filter(k => k !== 'map');
    const activePanelSet = new Set(Object.keys(this.ctx.panelSettings));
    const crossVariantKeys = Object.keys(this.ctx.panelSettings).filter(k => !variantOrder.includes(k) && k !== 'map');
    const defaultOrder = [...variantOrder.filter(k => activePanelSet.has(k)), ...crossVariantKeys];
    const activePanelKeys = Object.keys(this.ctx.panelSettings).filter(k => k !== 'map');
    const bottomSet = this.getSavedBottomSet();
    const savedOrder = this.getSavedPanelOrder();
    this.bottomSetMemory = bottomSet;
    const effectiveUltraWide = this.getEffectiveUltraWide();
    this.wasUltraWide = effectiveUltraWide;

    const hasSavedOrder = savedOrder.length > 0;
    let allOrder: string[];

    if (hasSavedOrder) {
      const valid = savedOrder.filter(k => activePanelKeys.includes(k) && (SITE_VARIANT !== 'happy' || k !== 'monitors'));
      const missing = activePanelKeys.filter(k => !valid.includes(k));

      missing.forEach(k => {
        if (k === 'monitors') return;
        const defaultIdx = defaultOrder.indexOf(k);
        if (defaultIdx === -1) { valid.push(k); return; }
        let inserted = false;
        for (let i = defaultIdx + 1; i < defaultOrder.length; i++) {
          const afterIdx = valid.indexOf(defaultOrder[i]!);
          if (afterIdx !== -1) { valid.splice(afterIdx, 0, k); inserted = true; break; }
        }
        if (!inserted) valid.push(k);
      });

      if (SITE_VARIANT !== 'happy' && !valid.includes('monitors')) valid.push('monitors');
      allOrder = valid;
    } else {
      allOrder = this.firstRunPanelOrder(defaultOrder);
    }
    this.firstRunOrder = this.firstRunPanelOrder(defaultOrder);

    this.resolvedPanelOrder = allOrder;

    const sidebarOrder = effectiveUltraWide
      ? allOrder.filter(k => !this.bottomSetMemory.has(k))
      : allOrder;
    const bottomOrder = effectiveUltraWide
      ? allOrder.filter(k => this.bottomSetMemory.has(k))
      : [];

    sidebarOrder.forEach((key: string) => {
      this.insertInitialPanelByKey(panelsGrid, key);
    });

    // "+ Add panels (N more)" footer bar at the end of the grid
    const addPanelBlock = document.createElement('button');
    addPanelBlock.type = 'button';
    addPanelBlock.className = 'add-panel-block add-panel-bar';
    addPanelBlock.dataset.clsMover = 'add-panel';
    const addIcon = document.createElement('span');
    addIcon.className = 'add-panel-block-icon';
    addIcon.setAttribute('aria-hidden', 'true');
    addIcon.textContent = '+';
    const addLabel = document.createElement('span');
    addLabel.className = 'add-panel-block-label';
    addPanelBlock.appendChild(addIcon);
    addPanelBlock.appendChild(addLabel);
    this.addPanelBlockBtn = addPanelBlock;
    this.addPanelLabelEl = addLabel;
    this.updateAddPanelBlockLabel();
    addPanelBlock.addEventListener('click', () => {
      this.ctx.unifiedSettings?.open('panels');
    });
    panelsGrid.appendChild(addPanelBlock);

    // Always create Pro and MCP add-panel blocks — show/hide reactively via auth state.
    const proBlock = document.createElement('button');
    proBlock.className = 'add-panel-block ai-widget-block ai-widget-block-pro';
    proBlock.dataset.clsMover = 'pro-widget-cta';
    proBlock.setAttribute('aria-label', t('widgets.createInteractive'));
    const proIcon = document.createElement('span');
    proIcon.className = 'add-panel-block-icon';
    proIcon.textContent = '\u26a1';
    const proLabel = document.createElement('span');
    proLabel.className = 'add-panel-block-label';
    proLabel.textContent = t('widgets.createInteractive');
    const proBadge = document.createElement('span');
    proBadge.className = 'widget-pro-badge';
    proBadge.textContent = t('widgets.proBadge');
    proBlock.appendChild(proIcon);
    proBlock.appendChild(proLabel);
    proBlock.appendChild(proBadge);
    proBlock.addEventListener('click', () => void this.openProWidgetCreator());
    panelsGrid.appendChild(proBlock);

    const mcpBlock = document.createElement('button');
    mcpBlock.className = 'add-panel-block mcp-panel-block';
    mcpBlock.dataset.clsMover = 'mcp-cta';
    mcpBlock.setAttribute('aria-label', t('mcp.connectPanel'));
    const mcpIcon = document.createElement('span');
    mcpIcon.className = 'add-panel-block-icon';
    mcpIcon.textContent = '\u26a1';
    const mcpLabel = document.createElement('span');
    mcpLabel.className = 'add-panel-block-label';
    mcpLabel.textContent = t('mcp.connectPanel');
    const mcpBadge = document.createElement('span');
    mcpBadge.className = 'widget-pro-badge';
    mcpBadge.textContent = t('widgets.proBadge');
    mcpBlock.appendChild(mcpIcon);
    mcpBlock.appendChild(mcpLabel);
    mcpBlock.appendChild(mcpBadge);
    mcpBlock.addEventListener('click', () => {
      void import('@/components/McpConnectModal').then((m) => m.openMcpConnectModal({
        onComplete: (spec) => this.addMcpPanel(spec),
      })).catch(reportOpenFailure('mcp-connect'));
    });
    panelsGrid.appendChild(mcpBlock);

    // Reactively show/hide Pro-only UI blocks ("Create Interactive Widget" +
    // "Connect MCP" CTAs) based on premium access.
    //
    // hasPremiumAccess() folds in isEntitled() (Convex Dodo entitlement) per
    // panel-gating.ts:11-27 — so a paying subscriber whose Clerk publicMetadata
    // is never written by the webhook still resolves to true once the Convex
    // snapshot lands. BUT: the snapshot lands AFTER auth state stabilises, and
    // Convex updates do NOT necessarily fire a fresh subscribeAuthState event.
    // Subscribing only to subscribeAuthState meant these CTAs stayed
    // display:none for the whole page lifetime for paying users — exactly the
    // shape PR #3505 chased on the server side, repeated here on the client.
    //
    // Subscribe to BOTH auth state and entitlement changes; whichever fires
    // last (typically entitlements) is the one that flips the CTAs visible.
    // Mirrors the same dual-subscription wiring used by updatePanelGating
    // for existing panels (see lines ~259 and ~282).
    const proBlocks = [proBlock, mcpBlock];
    const applyProBlockGating = (isPro: boolean) => {
      for (const block of proBlocks) {
        block.style.display = isPro ? '' : 'none';
      }
    };
    const reapply = () => applyProBlockGating(hasPremiumAccess(getAuthState()));
    reapply();
    this.proBlockUnsubscribe = subscribeAuthState(reapply);
    this.proBlockEntitlementUnsubscribe = onEntitlementChange(reapply);
    // A tester-key session or self-host key verdict can land after both of those settle.
    this.proBlockAccessUnsubscribe = subscribeWidgetAccess(reapply);

    const bottomGrid = document.getElementById('mapBottomGrid');
    if (bottomGrid) {
      bottomOrder.forEach(key => {
        this.insertInitialPanelByKey(bottomGrid, key);
      });
    }

    removeResponsiveZoneListener(this.responsiveZoneListener);
    this.responsiveZoneListener = addResponsiveZoneListener(
      window,
      this.getUltraWideMinWidth(),
      () => this.ensureCorrectZones(),
    );

    // Map's direct-deref block (kept here, after panel registration, by U3 #4459):
    // awaited only after registration so the chunk fetch overlaps it. Everything above
    // that touches the map does so via `?.` at mount/click time, so the map can be
    // constructed here without breaking registration. The responsive zone listener is
    // wired above (before this await) so a destroy() during the fetch tears it down;
    // the isDestroyed guard below also stops a destroyed manager from building a map.
    const { MapContainer } = await mapModulePromise;
    if (this.ctx.isDestroyed) return;
    markLcpDebug('wm:map:container-construct');
    this.ctx.map = new MapContainer(mapContainer, {
      zoom: this.ctx.isMobile ? 2.5 : 1.0,
      pan: { x: 0, y: 0 },
      view: this.ctx.isMobile ? this.ctx.resolvedLocation : 'global',
      layers: this.ctx.mapLayers,
      timeRange: '7d',
    }, preferGlobe, {
      isFreeTierFallbackActive: this.callbacks.isFreeTierFallbackActive,
    });

    const eagerSupplyChainPanel = this.ctx.panels['supply-chain'] as SupplyChainPanel | undefined;
    if (eagerSupplyChainPanel) {
      this.ctx.map.setSupplyChainPanel(eagerSupplyChainPanel);
    }

    if (this.ctx.mapLayers.resilienceScore && !this.ctx.map.isDeckGLActive?.()) {
      this.ctx.mapLayers = { ...this.ctx.mapLayers, resilienceScore: false };
      saveToStorage(STORAGE_KEYS.mapLayers, this.ctx.mapLayers);
    }

    this.ctx.map.initEscalationGetters();
    this.ctx.currentTimeRange = this.ctx.map.getTimeRange();
    markLcpDebug('wm:map:container-ready');

    this.ctx.map.onTimeRangeChanged((range) => {
      this.ctx.currentTimeRange = range;
      this.applyTimeRangeFilterDebounced();
      // The URL otherwise follows map movement only, so a reload or shared
      // link restored the previous range.
      this.callbacks.syncUrlState?.();
    });

    this.applyPanelSettings();
    this.applyInitialUrlState();
    // After the URL's view, so a focused tab's fit is the later command.
    this.focusMap().attachMap(this.ctx.map);

    // Observe each panel for viewport entry. As soon as a panel scrolls
    // within ~200px of the viewport it fires loadAllData() once
    // (debounced via rAF to coalesce above-the-fold panels that all
    // intersect on the first tick), so below-fold panels get their
    // viewport-gated data without waiting on the scroll listener.
    // Bootstrap already ran loadAllData() with forceAll=false, so this
    // is purely the lazy-scroll trigger. (#3990)
    this.observePanelsForViewport();

    if (import.meta.env.DEV) {
      const configured = new Set(Object.keys(ALL_PANELS).filter(k => k !== 'map'));
      const created = new Set(Object.keys(this.ctx.panels));
      const extra = [...created].filter(k => !configured.has(k) && k !== 'runtime-config' && !k.startsWith('cw-') && !k.startsWith('mcp-'));
      if (extra.length) console.warn('[PanelLayoutManager] Panels created but not in ALL_PANELS:', extra);
    }
  }

  private cancelScheduledLoadAllIdle(): void {
    if (this.scheduledLoadAllIdle === null || typeof window === 'undefined') return;
    const cancelIdle = window.cancelIdleCallback as ((handle: number) => void) | undefined;
    cancelIdle?.(this.scheduledLoadAllIdle);
    this.scheduledLoadAllIdle = null;
  }

  private scheduleLoadAllData(phase: HydrationSchedulePhase = 'near'): void {
    if (typeof window === 'undefined') {
      void this.callbacks.loadAllData(false, 'viewport');
      return;
    }
    const mark = (label: string) => {
      if (typeof performance !== 'undefined' && typeof performance.mark === 'function') {
        performance.mark(label);
      }
    };
    if (phase === 'near') {
      if (this.scheduledLoadAllIdle !== null || this.scheduledLoadAllRaf !== null) return;
      const idle = window.requestIdleCallback as ((cb: IdleRequestCallback, opts?: IdleRequestOptions) => number) | undefined;
      if (idle) {
        this.scheduledLoadAllIdle = idle(() => {
          this.scheduledLoadAllIdle = null;
          mark('wm:hydration:near-trigger');
          void this.callbacks.loadAllData(false, 'viewport');
        }, { timeout: 300 });
        return;
      }
    } else {
      this.cancelScheduledLoadAllIdle();
      if (this.scheduledLoadAllRaf !== null) return;
    }
    if (this.scheduledLoadAllRaf !== null) {
      return;
    }
    this.scheduledLoadAllRaf = window.requestAnimationFrame(() => {
      this.scheduledLoadAllRaf = null;
      mark(`wm:hydration:${phase}-trigger`);
      void this.callbacks.loadAllData(false, 'viewport');
    });
  }

  private observePanelsForViewport(): void {
    for (const panel of Object.values(this.ctx.panels)) {
      this.observePanelForHydration(panel);
    }
  }

  private applyTimeRangeFilterToNewsPanels(): void {
    const byCategory = Object.entries(this.ctx.newsByCategory);
    // A panel that mounted from the primed first headlines has no loaded
    // category yet; it follows the range from the same preview rows.
    if (!(FIRST_HEADLINES_CATEGORY in this.ctx.newsByCategory)) {
      const preview = this.firstHeadlinesPreviewItems(FIRST_HEADLINES_CATEGORY);
      if (preview) byCategory.push([FIRST_HEADLINES_CATEGORY, preview]);
    }
    byCategory.forEach(([category, items]) => {
      const panel = this.ctx.newsPanels[category];
      if (!panel) return;
      const filtered = this.filterItemsByTimeRange(items);
      if (filtered.length === 0 && items.length > 0) {
        panel.renderFilteredEmpty(`No items in ${this.getTimeRangeLabel()}`);
        return;
      }
      panel.renderNews(filtered);
    });
  }

  private filterItemsByTimeRange(items: import('@/types').NewsItem[], range: import('@/components/MapContainer').TimeRange = this.ctx.currentTimeRange): import('@/types').NewsItem[] {
    if (range === 'all') return items;
    const cutoff = Date.now() - (TIME_RANGE_MS[range] ?? Infinity);
    return items.filter((item) => {
      // Recency gate routed through effectivePubDateMs so pubDateMissing
      // items fail the cutoff check rather than falsely claiming freshness.
      // Items with NaN/Infinity/Invalid Date pubDates are ALSO excluded
      // (the helper sanitizes them to 0); previous behavior fell through
      // to `true` on non-finite, which included corrupt-stamp items in
      // narrow time windows. Treating untrustworthy timestamps uniformly
      // is the intentional shift — see data-loader.filterItemsByTimeRange.
      return effectivePubDateMs(item) >= cutoff;
    });
  }

  private getTimeRangeLabel(): string {
    const labels: Record<string, string> = {
      '1h': 'the last hour', '6h': 'the last 6 hours',
      '24h': 'the last 24 hours', '48h': 'the last 48 hours',
      '7d': 'the last 7 days', 'all': 'all time',
    };
    return labels[this.ctx.currentTimeRange] ?? 'the last 7 days';
  }

  private applyInitialUrlState(): void {
    if (!this.ctx.initialUrlState || !this.ctx.map) return;

    const { view, zoom, lat, lon, timeRange, layers } = this.ctx.initialUrlState;

    if (view) {
      // Pass URL zoom so the preset's default zoom doesn't overwrite it.
      this.ctx.map.setView(view, zoom);
    }

    if (timeRange) {
      this.ctx.map.setTimeRange(timeRange);
    }

    if (layers) {
      let normalized = normalizeExclusiveChoropleths(layers, this.ctx.mapLayers);
      if (normalized.resilienceScore && !this.ctx.map.isDeckGLActive?.()) {
        normalized = { ...normalized, resilienceScore: false };
      }
      // MapContainer also sanitizes at the renderer boundary, but update the
      // URL-derived context with the effective display state first. A shared
      // link is not a user preference, so it must never overwrite the saved
      // (and cloud-synced) map-layer selection.
      if (shouldSanitizeLockedLayers(
        hasPremiumAccess(getAuthState()),
        isProTierResolved(),
        this.callbacks.isFreeTierFallbackActive?.() === true,
      )) {
        normalized = sanitizeLockedLayers(normalized, false);
      }
      this.ctx.initialUrlState.layers = normalized;
      this.ctx.mapLayers = normalized;
      this.ctx.map.setLayers(normalized);
    }

    if (lat !== undefined && lon !== undefined) {
      // Always honour URL lat/lon regardless of zoom level.
      this.ctx.map.setCenter(lat, lon, zoom);
    } else if (!view && zoom !== undefined) {
      // zoom-only without a view preset: apply directly.
      this.ctx.map.setZoom(zoom);
    }

    const regionSelect = document.getElementById('regionSelect') as HTMLSelectElement;
    const currentView = this.ctx.map.getState().view;
    if (regionSelect && currentView) {
      regionSelect.value = currentView;
    }
  }

  private addDynamicPanel(key: string, panel: Panel): void {
    this.ctx.panels[key] = panel;
    const el = panel.getElement();
    this.makeDraggable(el, key);
    const grid = document.getElementById('panelsGrid');
    if (grid) {
      const addBlock = grid.querySelector('.add-panel-block');
      if (addBlock) {
        grid.insertBefore(el, addBlock);
      } else {
        grid.appendChild(el);
      }
      this.mobilePanelNav?.applyToNewPanel(el);
      panel.notifyConnected();
      this.afterPanelMounted(key, panel);
    }
    this.savePanelOrder();
    this.applyPanelSettings();
  }

  private openProWidgetCreator(initialMessage?: string): Promise<WidgetBuilderLaunchOutcome> {
    return launchWidgetBuilder({
      mode: 'create',
      tier: 'pro',
      initialMessage,
      onComplete: (spec) => {
        void this.addCustomWidget(spec).catch((error) => {
          console.error('[widget-builder] failed to add widget', error);
          showToast(t('widgets.saveFailed'));
        });
      },
    }, () => this.ctx.authModal?.open(), {
      onBeforeOpen: () => {
        this.analystHudOpenEpoch += 1;
        this.analystFloatingHud?.close('control');
      },
      shouldOpen: () => !this.ctx.isDestroyed,
    });
  }

  async addCustomWidget(spec: CustomWidgetSpec): Promise<void> {
    await saveWidget(spec);
    this.ctx.panelSettings[spec.id] = { name: spec.title, enabled: true, priority: 3 };
    if (!saveLivePanels(this.ctx, this.ctx.panelSettings)) showToast(t('dashboardTabs.newTabPanelsNotSaved'));
    void this.importPanel(
      spec.id,
      () => import('@/components/CustomWidgetPanel'),
      'CustomWidgetPanel',
      (CustomWidgetPanel) => new CustomWidgetPanel(spec),
    ).then((panel) => {
      if (panel) this.addDynamicPanel(spec.id, panel);
    });
  }

  addMcpPanel(spec: McpPanelSpec): void {
    const specSaved = saveMcpPanel(spec);
    this.ctx.panelSettings[spec.id] = { name: spec.title, enabled: true, priority: 3 };
    const panelsSaved = saveLivePanels(this.ctx, this.ctx.panelSettings);
    if (!specSaved || !panelsSaved) showToast(t('dashboardTabs.newTabPanelsNotSaved'));
    void this.importPanel(
      spec.id,
      () => import('@/components/McpDataPanel'),
      'McpDataPanel',
      (McpDataPanel) => new McpDataPanel(spec),
    ).then((panel) => {
      if (panel) this.addDynamicPanel(spec.id, panel);
    });
  }

  private getSavedPanelOrder(): string[] {
    try {
      const saved = localStorage.getItem(this.ctx.PANEL_ORDER_KEY);
      if (!saved) return [];
      const parsed = JSON.parse(saved);
      if (!Array.isArray(parsed)) return [];
      return parsed.filter((v: unknown) => typeof v === 'string') as string[];
    } catch {
      return [];
    }
  }

  public applySavedPanelOrder(panelOrder?: string[], bottomSet?: readonly string[]): void {
    const grid = document.getElementById('panelsGrid');
    const bottomGrid = document.getElementById('mapBottomGrid');
    if (!grid || !bottomGrid) return;

    const activePanelKeys = Object.keys(this.ctx.panelSettings).filter(k => k !== 'map');
    const savedOrder = (panelOrder ?? this.getSavedPanelOrder()).filter(k => activePanelKeys.includes(k));
    if (savedOrder.length === 0) return;

    const seen = new Set<string>();
    const allOrder: string[] = [];
    const appendUnique = (key: string) => {
      if (seen.has(key) || !activePanelKeys.includes(key)) return;
      seen.add(key);
      allOrder.push(key);
    };
    savedOrder.forEach(appendUnique);
    this.resolvedPanelOrder.forEach(appendUnique);
    activePanelKeys.forEach(appendUnique);

    this.bottomSetMemory = bottomSet ? new Set(bottomSet) : panelOrder ? new Set<string>() : this.getSavedBottomSet();
    this.resolvedPanelOrder = allOrder;

    const effectiveUltraWide = this.getEffectiveUltraWide();
    this.wasUltraWide = effectiveUltraWide;
    const sidebarOrder = effectiveUltraWide
      ? allOrder.filter(k => !this.bottomSetMemory.has(k))
      : allOrder;
    const bottomOrder = effectiveUltraWide
      ? allOrder.filter(k => this.bottomSetMemory.has(k))
      : [];

    const firstAddBlock = grid.querySelector('.add-panel-block');
    sidebarOrder.forEach((key) => {
      const el = this.getPanelElementForOrdering(key);
      if (!el) return;
      if (firstAddBlock) grid.insertBefore(el, firstAddBlock);
      else grid.appendChild(el);
    });

    bottomOrder.forEach((key) => {
      const el = this.getPanelElementForOrdering(key);
      if (el) bottomGrid.appendChild(el);
    });
  }

  /** The panel order the grids show now, or null before they exist. Reads only. */
  private livePanelOrder(): string[] | null {
    const grid = document.getElementById('panelsGrid');
    const bottomGrid = document.getElementById('mapBottomGrid');
    if (!grid || !bottomGrid) return null;

    const sidebarIds = Array.from(grid.children)
      .map((el) => (el as HTMLElement).dataset.panel)
      .filter((key): key is string => !!key);

    const bottomIds = Array.from(bottomGrid.children)
      .map((el) => (el as HTMLElement).dataset.panel)
      .filter((key): key is string => !!key);

    return this.buildUnifiedOrder(sidebarIds, bottomIds);
  }

  savePanelOrder(): { persisted: boolean } {
    const allOrder = this.livePanelOrder();
    if (!allOrder) return { persisted: false };
    this.resolvedPanelOrder = allOrder;
    return { persisted: saveLiveLayout(this.ctx, { order: allOrder, bottomSet: Array.from(this.bottomSetMemory) }) };
  }

  /** Saves the order after a visitor moved a panel, and says so when the browser refuses. */
  private savePanelMove(): void {
    if (!this.savePanelOrder().persisted) this.reportNotSaved();
  }

  /** Leaves an Undo that is already on screen in place. */
  private reportNotSaved(): void {
    showToast(t('dashboardTabs.newTabPanelsNotSaved'), undefined, undefined, true);
  }

  private buildUnifiedOrder(sidebarIds: string[], bottomIds: string[]): string[] {
    const presentIds = [...sidebarIds, ...bottomIds];
    const uniqueIds: string[] = [];
    const seen = new Set<string>();

    presentIds.forEach((id) => {
      if (seen.has(id)) return;
      seen.add(id);
      uniqueIds.push(id);
    });

    const previousOrder = new Map<string, number>();
    this.resolvedPanelOrder.forEach((id, index) => {
      if (seen.has(id) && !previousOrder.has(id)) {
        previousOrder.set(id, index);
      }
    });
    uniqueIds.forEach((id, index) => {
      if (!previousOrder.has(id)) {
        previousOrder.set(id, this.resolvedPanelOrder.length + index);
      }
    });

    const edges = new Map<string, Set<string>>();
    const indegree = new Map<string, number>();
    uniqueIds.forEach((id) => {
      edges.set(id, new Set());
      indegree.set(id, 0);
    });

    const addConstraints = (ids: string[]) => {
      for (let i = 1; i < ids.length; i++) {
        const prev = ids[i - 1]!;
        const next = ids[i]!;
        if (prev === next || !seen.has(prev) || !seen.has(next)) continue;
        const nextIds = edges.get(prev);
        if (!nextIds || nextIds.has(next)) continue;
        nextIds.add(next);
        indegree.set(next, (indegree.get(next) ?? 0) + 1);
      }
    };

    addConstraints(sidebarIds);
    addConstraints(bottomIds);

    const compareIds = (a: string, b: string) =>
      (previousOrder.get(a) ?? Number.MAX_SAFE_INTEGER) - (previousOrder.get(b) ?? Number.MAX_SAFE_INTEGER);

    const available = uniqueIds
      .filter((id) => (indegree.get(id) ?? 0) === 0)
      .sort(compareIds);
    const merged: string[] = [];

    while (available.length > 0) {
      const current = available.shift()!;
      merged.push(current);

      edges.get(current)?.forEach((next) => {
        const nextIndegree = (indegree.get(next) ?? 0) - 1;
        indegree.set(next, nextIndegree);
        if (nextIndegree === 0) {
          available.push(next);
        }
      });
      available.sort(compareIds);
    }

    return merged.length === uniqueIds.length
      ? merged
      : uniqueIds.sort(compareIds);
  }

  private getSavedBottomSet(): Set<string> {
    try {
      const saved = localStorage.getItem(this.ctx.PANEL_ORDER_KEY + '-bottom-set');
      if (saved) {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed)) {
          return new Set(parsed.filter((v: unknown) => typeof v === 'string'));
        }
      }
    } catch { /* ignore */ }
    try {
      const legacy = localStorage.getItem(this.ctx.PANEL_ORDER_KEY + '-bottom');
      if (legacy) {
        const parsed = JSON.parse(legacy);
        if (Array.isArray(parsed)) {
          const bottomIds = parsed.filter((v: unknown) => typeof v === 'string') as string[];
          const set = new Set(bottomIds);
          // Merge old sidebar + bottom into unified PANEL_ORDER_KEY
          const sidebarOrder = this.getSavedPanelOrder();
          const seen = new Set(sidebarOrder);
          const unified = [...sidebarOrder];
          for (const id of bottomIds) {
            if (!seen.has(id)) { unified.push(id); seen.add(id); }
          }
          localStorage.setItem(this.ctx.PANEL_ORDER_KEY, JSON.stringify(unified));
          localStorage.setItem(this.ctx.PANEL_ORDER_KEY + '-bottom-set', JSON.stringify([...set]));
          localStorage.removeItem(this.ctx.PANEL_ORDER_KEY + '-bottom');
          return set;
        }
      }
    } catch { /* ignore */ }
    return new Set();
  }

  private getUltraWideMinWidth(): number {
    return SPLIT_LAYOUT_MIN_WIDTH;
  }

  private getEffectiveUltraWide(): boolean {
    const mapSection = document.getElementById('mapSection');
    const mapEnabled = !mapSection?.classList.contains('hidden');
    return isSplitLayoutViewport(window) && mapEnabled;
  }

  private insertByOrder(grid: HTMLElement, el: HTMLElement, key: string): void {
    const idx = this.resolvedPanelOrder.indexOf(key);
    const laterKeys = idx === -1 ? [] : this.resolvedPanelOrder.slice(idx + 1);
    for (const nextKey of laterKeys) {
      const nextEl = grid.querySelector(`[data-panel="${CSS.escape(nextKey)}"]`);
      // `parentNode === grid` guard: querySelector returns nodes that match
      // ANY descendant, but a concurrent DOM mutation (browser extension,
      // overlapping resize event mid-iteration) can move/remove nextEl
      // between this read and the insertBefore call below — at which point
      // insertBefore throws `NotFoundError: The node before which the new
      // node is to be inserted is not a child of this node.`
      // (WORLDMONITOR-Q6). If the reference moved, fall through to the
      // end-of-grid path so the panel still lands in the grid.
      if (nextEl && nextEl.parentNode === grid) { grid.insertBefore(el, nextEl); return; }
    }
    grid.insertBefore(el, grid.querySelector(':scope > .add-panel-block'));
  }

  private wasUltraWide = false;

  public ensureCorrectZones(): void {
    const effectiveUltraWide = this.getEffectiveUltraWide();

    if (effectiveUltraWide === this.wasUltraWide) return;
    this.wasUltraWide = effectiveUltraWide;

    const grid = document.getElementById('panelsGrid');
    const bottomGrid = document.getElementById('mapBottomGrid');
    if (!grid || !bottomGrid) return;

    if (!effectiveUltraWide) {
      const panelsInBottom = Array.from(
        bottomGrid.querySelectorAll('.panel, [data-analyst-dock-marker="true"]'),
      ) as HTMLElement[];
      panelsInBottom.forEach(panelEl => {
        const id = panelEl.dataset.panel;
        if (!id) return;
        this.insertByOrder(grid, panelEl, id);
      });
    } else {
      this.bottomSetMemory.forEach(id => {
        const el = grid.querySelector(`[data-panel="${CSS.escape(id)}"]`);
        if (el) {
          this.insertByOrder(bottomGrid, el as HTMLElement, id);
        }
      });
    }
  }

  private attachRelatedAssetHandlers(panel: NewsPanel): void {
    panel.setRelatedAssetHandlers({
      onRelatedAssetClick: (asset) => this.handleRelatedAssetClick(asset),
      onRelatedAssetsFocus: (assets) => this.ctx.map?.highlightAssets(assets),
      onRelatedAssetsClear: () => this.ctx.map?.highlightAssets(null),
    });
  }

  private handleRelatedAssetClick(asset: RelatedAsset): void {
    if (!this.ctx.map) return;

    switch (asset.type) {
      case 'pipeline':
        this.ctx.map.enableLayer('pipelines');
        this.ctx.mapLayers.pipelines = true;
        saveToStorage(STORAGE_KEYS.mapLayers, this.ctx.mapLayers);
        this.ctx.map.triggerPipelineClick(asset.id);
        break;
      case 'cable':
        this.ctx.map.enableLayer('cables');
        this.ctx.mapLayers.cables = true;
        saveToStorage(STORAGE_KEYS.mapLayers, this.ctx.mapLayers);
        this.ctx.map.triggerCableClick(asset.id);
        break;
      case 'datacenter':
        this.ctx.map.enableLayer('datacenters');
        this.ctx.mapLayers.datacenters = true;
        saveToStorage(STORAGE_KEYS.mapLayers, this.ctx.mapLayers);
        this.ctx.map.triggerDatacenterClick(asset.id);
        break;
      case 'base':
        this.ctx.map.enableLayer('bases');
        this.ctx.mapLayers.bases = true;
        saveToStorage(STORAGE_KEYS.mapLayers, this.ctx.mapLayers);
        this.ctx.map.triggerBaseClick(asset.id);
        break;
      case 'nuclear':
        this.ctx.map.enableLayer('nuclear');
        this.ctx.mapLayers.nuclear = true;
        saveToStorage(STORAGE_KEYS.mapLayers, this.ctx.mapLayers);
        this.ctx.map.triggerNuclearClick(asset.id);
        break;
    }
  }

  private importPanel<M extends object, K extends keyof M & string>(
    key: string,
    importer: () => Promise<M>,
    exportName: K,
    createPanel: (PanelClass: PanelExport<M, K>, module: M) => ImportedPanel<M, K> | null,
  ): Promise<ImportedPanel<M, K> | null> {
    // Only a panel with a deferred shell, or one that gets a shell when it fails,
    // retries. A widget or MCP panel is added once.
    const deferred = this.deferredPanelMounts.get(key);
    const retries = Boolean(deferred && (deferred.placeholder || this.ctx.panelSettings[key]?.enabled));
    return readChunkModule(importer(), { retries }).then((module) => {
      const PanelClass = module[exportName];
      if (typeof PanelClass !== 'function') {
        console.error(`[panel] ${exportName} export unavailable for "${key}"`);
        return null;
      }
      const panel = createPanel(PanelClass as PanelExport<M, K>, module);
      if (!panel && deferred) deferred.empty = true;
      return panel;
    }, (err) => {
      console.error(`[panel] failed to lazy-load "${key}"`, err);
      return null;
    });
  }

  private lazyImportedPanel<M extends object, K extends keyof M & string>(
    key: string,
    importer: () => Promise<M>,
    exportName: K,
    createPanel: (PanelClass: PanelExport<M, K>, module: M) => ImportedPanel<M, K> | null,
    setup?: (panel: ImportedPanel<M, K>) => void,
    lockedFeatures?: string[],
  ): boolean {
    return this.lazyPanel(
      key,
      () => this.importPanel(key, importer, exportName, createPanel),
      setup,
      lockedFeatures,
    );
  }

  private lazyDefaultPanel<M extends object, K extends keyof M & string>(
    key: string,
    importer: () => Promise<M>,
    exportName: K,
    setup?: (panel: ImportedPanel<M, K>) => void,
    lockedFeatures?: string[],
  ): boolean {
    return this.lazyImportedPanel(key, importer, exportName, (PanelClass) => new PanelClass() as ImportedPanel<M, K>, setup, lockedFeatures);
  }

  /**
   * Register a lazily-loaded panel under `key`.
   *
   * Returns whether THIS call claimed the key: `false` means the key is unknown
   * to `panelSettings`, or some earlier registration (often a non-news data
   * panel) already owns it and this registration is a no-op. Callers that index
   * a panel by something other than its panel key rely on that signal — see
   * `createNewsPanelWithLabel`.
   */
  private lazyPanel<T extends Panel>(
    key: string,
    loader: () => Promise<T | null>,
    setup?: (panel: T) => void,
    lockedFeatures?: string[],
  ): boolean {
    if (!this.shouldCreatePanel(key)) return false;
    if (this.ctx.panels[key] || this.lazyPanelRegistrations.has(key)) return false;
    if (lockedFeatures) this.staticallyLockedPanels.add(key);
    this.lazyPanelRegistrations.set(key, {
      loading: null,
      load: async () => {
        if (this.ctx.isDestroyed) return null;
        const panel = await loader();
        if (!panel) return null;
        const basePanel = panel;
        if (this.ctx.isDestroyed) {
          basePanel.destroy?.();
          return null;
        }
        this.ctx.panels[key] = basePanel;
        if (lockedFeatures) {
          basePanel.showLocked(lockedFeatures);
        } else {
          // Re-apply auth gating for panels that load after the initial auth state fire.
          this.updatePanelGating(getAuthState());
          await replayPendingCalls(key, panel);
          if (this.ctx.isDestroyed) {
            basePanel.destroy?.();
            return null;
          }
          if (setup) setup(panel);
        }
        return basePanel;
      },
    });
    return true;
  }

  private async loadRegisteredPanel(key: string): Promise<Panel | null> {
    const existing = this.ctx.panels[key];
    if (existing) return existing;
    const registration = this.lazyPanelRegistrations.get(key);
    if (!registration) return null;
    if (!registration.loading) {
      const restoredStyles = restoreFailedStylesheets();
      registration.loading = (restoredStyles
        // The connection can drop during the wait.
        ? restoredStyles.then(canDownloadPanelCode).then((can) => (can ? registration.load() : null))
        : registration.load())
        .then((panel) => {
          if (panel) {
            this.lazyPanelRegistrations.delete(key);
          } else {
            registration.loading = null;
          }
          return panel;
        })
        .catch((err) => {
          registration.loading = null;
          console.error(`[panel] failed to lazy-load "${key}"`, err);
          return null;
        });
    }
    return registration.loading;
  }

  private makeDraggable(el: HTMLElement, key: string): void {
    type DropPosition = {
      grid: HTMLElement;
      panel: HTMLElement | null;
      insertBefore: boolean;
    };

    el.dataset.panel = key;
    let isDragging = false;
    let dragStarted = false;
    let startX = 0;
    let startY = 0;
    let rafId = 0;
    let ghostEl: HTMLElement | null = null;
    let dropIndicator: HTMLElement | null = null;
    let originalParent: HTMLElement | null = null;
    let dragOffsetX = 0;
    let dragOffsetY = 0;
    let originalIndex = -1;
    let originalRect: DOMRect | null = null;
    let onKeyDown: ((e: KeyboardEvent) => void) | null = null;
    const DRAG_THRESHOLD = 8;

    const onMouseDown = (e: MouseEvent) => {
      if (e.button !== 0) return;
      if (el.classList.contains('analyst-panel-docked')) return;
      // A script can dispatch on a Text node, which has no closest().
      const target = e.target instanceof Element ? e.target : (e.target instanceof Node ? e.target.parentElement : null);
      if (!target) return;
      if (el.dataset.resizing === 'true') return;
      if (
        target.classList?.contains('panel-resize-handle') ||
        target.closest?.('.panel-resize-handle') ||
        target.classList?.contains('panel-col-resize-handle') ||
        target.closest?.('.panel-col-resize-handle')
      ) return;
      if (target.closest('button:not(.panel-move-btn), a, input, select, textarea')) return;

      isDragging = true;
      dragStarted = false;
      startX = e.clientX;
      startY = e.clientY;
      
      // Calculate offset within the element for smooth dragging
      const rect = el.getBoundingClientRect();
      dragOffsetX = e.clientX - rect.left;
      dragOffsetY = e.clientY - rect.top;
      
      e.preventDefault();
    };

    const createGhostElement = (): HTMLElement => {
      const ghost = el.cloneNode(true) as HTMLElement;
      // Strip iframes to prevent duplicate network requests and postMessage handlers
      ghost.querySelectorAll('iframe').forEach(ifr => ifr.remove());
      ghost.classList.add('panel-drag-ghost');
      ghost.style.position = 'fixed';
      ghost.style.pointerEvents = 'none';
      ghost.style.zIndex = '10000';
      ghost.style.opacity = '0.8';
      ghost.style.boxShadow = '0 10px 40px rgba(0, 0, 0, 0.3)';
      ghost.style.transform = 'scale(1.02)';
      
      // Copy dimensions from original
      const rect = el.getBoundingClientRect();
      ghost.style.width = rect.width + 'px';
      ghost.style.height = rect.height + 'px';
      
      document.body.appendChild(ghost);
      return ghost;
    };

    const createDropIndicator = (): HTMLElement => {
      const indicator = document.createElement('div');
      indicator.classList.add('panel-drop-indicator');
      // overlay on body so it doesn't shift grid children
      indicator.style.position = 'fixed';
      indicator.style.pointerEvents = 'none';
      indicator.style.zIndex = '9999';
      document.body.appendChild(indicator);
      return indicator;
    };

    const isWithinOriginalRect = (clientX: number, clientY: number) =>
      !!originalRect &&
      clientX >= originalRect.left &&
      clientX <= originalRect.right &&
      clientY >= originalRect.top &&
      clientY <= originalRect.bottom;

    const getAppendReference = (grid: HTMLElement): ChildNode | null => {
      if (grid.id !== 'panelsGrid') return null;
      return grid.querySelector('.add-panel-block');
    };

    const canAppendToGrid = (grid: HTMLElement, clientY: number): boolean => {
      if (grid !== originalParent) return true;
      const panelBottoms = Array.from(grid.children)
        .filter((child): child is HTMLElement =>
          child instanceof HTMLElement &&
          child !== el &&
          child.classList.contains('panel') &&
          !child.classList.contains('hidden'),
        )
        .map((panel) => panel.getBoundingClientRect().bottom);
      if (panelBottoms.length === 0) return false;
      return clientY > Math.max(...panelBottoms);
    };

    const commitDrop = (dropPos: DropPosition, clientX: number, clientY: number): boolean => {
      const { grid, panel, insertBefore } = dropPos;

      if (panel) {
        if (panel === el || panel.parentElement !== grid) return false;

        if (insertBefore) {
          if (el.nextSibling === panel) return false;
        } else {
          if (panel.nextSibling === el) return false;
        }

        const referenceNode = insertBefore ? panel : panel.nextSibling;
        if (referenceNode && referenceNode.parentNode !== grid) return false;

        grid.insertBefore(el, referenceNode);
        return true;
      }

      if (grid === originalParent && isWithinOriginalRect(clientX, clientY)) {
        return false;
      }
      if (!canAppendToGrid(grid, clientY)) return false;

      const referenceNode = getAppendReference(grid);
      if (referenceNode && referenceNode.parentNode !== grid) return false;
      if (referenceNode === el) return false;
      if (el.parentElement === grid && el.nextSibling === referenceNode) return false;

      grid.insertBefore(el, referenceNode);
      return true;
    };

    const updateGhostPosition = (clientX: number, clientY: number) => {
      if (!ghostEl) return;
      ghostEl.style.left = (clientX - dragOffsetX) + 'px';
      ghostEl.style.top = (clientY - dragOffsetY) + 'px';
    };

    const findDropPosition = (clientX: number, clientY: number): DropPosition | null => {
      const grid = document.getElementById('panelsGrid');
      const bottomGrid = document.getElementById('mapBottomGrid');
      if (!grid || !bottomGrid) return null;

      // Temporarily hide the ghost to get accurate hit detection
      const prevPointerEvents = ghostEl?.style.pointerEvents;
      if (ghostEl) ghostEl.style.pointerEvents = 'none';
      const target = document.elementFromPoint(clientX, clientY);
      if (ghostEl && typeof prevPointerEvents === 'string') ghostEl.style.pointerEvents = prevPointerEvents;

      if (!target) return null;

      const targetGrid = (target.closest('.panels-grid') || target.closest('.map-bottom-grid')) as HTMLElement | null;
      const targetPanel = target.closest('.panel') as HTMLElement | null;

      if (!targetGrid && !targetPanel) return null;

      const currentTargetGrid = targetGrid || (targetPanel ? targetPanel.parentElement as HTMLElement : null);
      if (!currentTargetGrid || (currentTargetGrid !== grid && currentTargetGrid !== bottomGrid)) return null;
      const panel = targetPanel && targetPanel !== el ? targetPanel : null;
      let insertBefore = false;
      if (panel) {
        const panelRect = panel.getBoundingClientRect();
        insertBefore = clientY < panelRect.top + panelRect.height / 2;
      }

      return {
        grid: currentTargetGrid,
        panel,
        insertBefore,
      };
    };

    let lastTargetPanel: HTMLElement | null = null;

    const updateDropIndicator = (clientX: number, clientY: number) => {
      const dropPos = findDropPosition(clientX, clientY);
      if (!dropPos) {
        if (dropIndicator) dropIndicator.style.opacity = '0';
        if (lastTargetPanel) {
          lastTargetPanel.classList.remove('panel-drop-target');
          lastTargetPanel = null;
        }
        return;
      }

      const { grid, panel, insertBefore } = dropPos;
      if (!dropIndicator) return;

      const noOpEmptyDrop = !panel &&
        ((grid === originalParent && isWithinOriginalRect(clientX, clientY)) || !canAppendToGrid(grid, clientY));
      if (noOpEmptyDrop) {
        dropIndicator.style.opacity = '0';
        if (lastTargetPanel) {
          lastTargetPanel.classList.remove('panel-drop-target');
          lastTargetPanel = null;
        }
        return;
      }

      // highlight hovered panel
      if (panel !== lastTargetPanel) {
        if (lastTargetPanel) lastTargetPanel.classList.remove('panel-drop-target');
        if (panel) panel.classList.add('panel-drop-target');
        lastTargetPanel = panel;
      }

      // compute absolute coordinates for the indicator
      let top = 0;
      let left = 0;
      let width = 0;

      if (panel) {
        const panelRect = panel.getBoundingClientRect();
        width = panelRect.width;
        left = panelRect.left;
        top = insertBefore ? panelRect.top - 4 : panelRect.bottom;
      } else {
        // dropping into empty grid: position at grid bottom
        const gridRect = grid.getBoundingClientRect();
        width = gridRect.width;
        left = gridRect.left;
        top = gridRect.bottom;
      }

      dropIndicator.style.width = width + 'px';
      dropIndicator.style.left = left + 'px';
      dropIndicator.style.top = top + 'px';
      dropIndicator.style.opacity = '0.8';
    };

    let lastX = 0;
    let lastY = 0;

    const onMouseMove = (e: MouseEvent) => {
      if (!isDragging) return;
      if (!dragStarted) {
        const dx = Math.abs(e.clientX - startX);
        const dy = Math.abs(e.clientY - startY);
        if (dx < DRAG_THRESHOLD && dy < DRAG_THRESHOLD) return;
        dragStarted = true;
        
        // Initialize drag visualization
        document.body.classList.add('panel-drag-active');
        el.classList.add('dragging-source');
        originalParent = el.parentElement as HTMLElement;
        originalIndex = Array.from(originalParent.children).indexOf(el);
        originalRect = el.getBoundingClientRect();
        ghostEl = createGhostElement();
        dropIndicator = createDropIndicator();
        onKeyDown = (e: KeyboardEvent) => {
          if (e.key === 'Escape') {
            // Cancel drag and restore original position
            document.body.classList.remove('panel-drag-active');
            el.classList.remove('dragging-source');
            if (ghostEl) {
              ghostEl.style.opacity = '0';
              const g = ghostEl;
              setTimeout(() => g.remove(), 200);
              ghostEl = null;
            }
            if (dropIndicator) {
              dropIndicator.style.opacity = '0';
              const d = dropIndicator;
              setTimeout(() => d.remove(), 200);
              dropIndicator = null;
            }
            if (lastTargetPanel) {
              lastTargetPanel.classList.remove('panel-drop-target');
              lastTargetPanel = null;
            }

            if (originalParent && originalIndex >= 0) {
              const children = Array.from(originalParent.children);
              const insertBefore = children[originalIndex];
              if (insertBefore) {
                originalParent.insertBefore(el, insertBefore);
              } else {
                originalParent.appendChild(el);
              }
            }

            document.removeEventListener('keydown', onKeyDown!, true);
            onKeyDown = null;
            isDragging = false;
            dragStarted = false;
            originalRect = null;
            if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
          }
        };
        document.addEventListener('keydown', onKeyDown, true);
      }

      lastX = e.clientX;
      lastY = e.clientY;
      const cx = e.clientX;
      const cy = e.clientY;
      if (rafId) cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(() => {
        if (dragStarted) {
          updateGhostPosition(cx, cy);
          updateDropIndicator(cx, cy);
        }
        rafId = 0;
      });
    };

    const onMouseUp = () => {
      if (!isDragging) return;
      isDragging = false;
      if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
      
      if (dragStarted) {
        // Find final drop position using most recent cursor coords
        const dropPos = findDropPosition(lastX, lastY);
        const moved = dropPos ? commitDrop(dropPos, lastX, lastY) : false;
        
        // Clean up drag visualization (panel-drag-active is cleared unconditionally below)
        el.classList.remove('dragging-source');
        if (ghostEl) {
          ghostEl.style.opacity = '0';
          const g = ghostEl;
          setTimeout(() => g.remove(), 200);
          ghostEl = null;
        }
        if (dropIndicator) {
          dropIndicator.style.opacity = '0';
          const d = dropIndicator;
          setTimeout(() => d.remove(), 200);
          dropIndicator = null;
        }
        if (lastTargetPanel) {
          lastTargetPanel.classList.remove('panel-drop-target');
          lastTargetPanel = null;
        }
        
        if (moved) {
          const isInBottom = !!el.closest('.map-bottom-grid');
          if (isInBottom) {
            this.bottomSetMemory.add(key);
          } else {
            this.bottomSetMemory.delete(key);
          }
          this.savePanelMove();
          trackLayoutCustomized('panel-reorder');
        }
      }
      dragStarted = false;
      document.body.classList.remove('panel-drag-active');
      originalRect = null;
      if (onKeyDown) {
        document.removeEventListener('keydown', onKeyDown, true);
        onKeyDown = null;
      }
    };

    el.addEventListener('mousedown', onMouseDown);
    document.addEventListener('mousemove', onMouseMove);
    document.addEventListener('mouseup', onMouseUp);

    // Keyboard path for reordering: the mouse drag above has no keyboard
    // equivalent, so layout customization was impossible without a pointer.
    // A visually-hidden-until-focused button in the header moves the panel
    // one slot per arrow press and persists through the same savePanelOrder()
    // path as a completed drag. Page Up/Page Down move between the sidebar
    // and below-map grids when both zones are active on an ultra-wide layout.
    const header = el.querySelector<HTMLElement>('.panel-header');
    if (header && !header.querySelector('.panel-move-btn')) {
      const moveBtn = document.createElement('button');
      moveBtn.type = 'button';
      moveBtn.className = 'panel-move-btn';
      const panelTitle = el.querySelector('.panel-title')?.textContent?.trim() || key;
      moveBtn.setAttribute(
        'aria-label',
        `Move ${panelTitle} panel; arrow keys reorder, Page Up moves to sidebar, Page Down moves below map`,
      );
      moveBtn.setAttribute(
        'aria-keyshortcuts',
        'ArrowLeft ArrowRight ArrowUp ArrowDown PageUp PageDown',
      );
      moveBtn.textContent = '⇅';
      moveBtn.addEventListener('keydown', (e: KeyboardEvent) => {
        const targetZone = e.key === 'PageUp'
          ? 'sidebar'
          : e.key === 'PageDown'
            ? 'bottom'
            : null;
        if (targetZone) {
          if (!this.getEffectiveUltraWide()) return;
          e.preventDefault();
          e.stopPropagation();
          const sidebarGrid = document.getElementById('panelsGrid');
          const bottomGrid = document.getElementById('mapBottomGrid');
          if (!sidebarGrid || !bottomGrid) return;
          const moved = movePanelToKeyboardZone({
            panel: el,
            panelKey: key,
            targetZone,
            sidebarGrid,
            bottomGrid,
            bottomSet: this.bottomSetMemory,
          });
          if (moved) {
            this.savePanelMove();
            trackLayoutCustomized('panel-reorder');
          }
          moveBtn.focus();
          return;
        }

        const back = e.key === 'ArrowLeft' || e.key === 'ArrowUp';
        const fwd = e.key === 'ArrowRight' || e.key === 'ArrowDown';
        if (!back && !fwd) return;
        e.preventDefault();
        e.stopPropagation();
        const parent = el.parentElement;
        if (!parent) return;
        const sibling = back ? el.previousElementSibling : el.nextElementSibling;
        if (!(sibling instanceof HTMLElement) || !sibling.classList.contains('panel')) return;
        if (back) parent.insertBefore(el, sibling);
        else parent.insertBefore(el, sibling.nextElementSibling);
        this.savePanelMove();
        trackLayoutCustomized('panel-reorder');
        // The button travels with the panel; keep focus on it so repeated
        // presses keep moving the same panel.
        moveBtn.focus();
      });
      header.prepend(moveBtn);
    }

    this.panelDragCleanupHandlers.push(() => {
      el.removeEventListener('mousedown', onMouseDown);
      document.removeEventListener('mousemove', onMouseMove);
      document.removeEventListener('mouseup', onMouseUp);
      if (onKeyDown) {
        document.removeEventListener('keydown', onKeyDown, true);
        onKeyDown = null;
      }
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
      if (ghostEl) ghostEl.remove();
      if (dropIndicator) dropIndicator.remove();
      isDragging = false;
      dragStarted = false;
      document.body.classList.remove('panel-drag-active');
      originalRect = null;
      el.classList.remove('dragging-source');
    });
  }

  getLocalizedPanelName(panelKey: string, fallback: string): string {
    return getPanelDisplayName(panelKey, fallback);
  }

}

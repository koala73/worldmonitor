// WebMCP — in-page agent tool surface.
//
// Registers a small set of tools via `document.modelContext.registerTool`
// so browsers implementing the current WebMCP API can drive the site the same
// way a human does. Tools MUST route through existing UI code paths so agents
// inherit every auth/entitlement gate a browser user is subject to — they are
// not a backdoor around the paywall.
//
// Current tools mirror the static Agent Skills set (#3310) and add bounded
// live-dashboard context/actions through the existing agent-bus seam (#6211):
//   1. openCountryBrief({ iso2 }) — opens the country deep-dive panel.
//   2. openSearch()               — opens the global command palette.
//   3. get_dashboard_context()    — reads bounded visible dashboard state.
//   4. list_map_layers()          — pages the canonical map-layer catalog.
//   5. list_dashboard_panels()    — pages the canonical panel catalog.
//   6. switch_monitor()           — switches World/Tech/Finance/Commodity/Energy/Good News.
//   7. open_settings()            — opens the settings overlay.
//   8. open_alerts()              — opens the alerts/notifications tab.
//   9. open_dashboard_panel()     — opens an already-live panel.
//  10. set_panel_enabled()        — enables or disables a catalog panel.
//  11. get_panel_layout()         — reads region order, collapse, fullscreen.
//  12. set_panel_collapsed()      — collapses or expands a collapsible panel.
//  13. move_panel()               — moves a panel by region and index.
//  14. set_panel_fullscreen()     — toggles panel fullscreen when supported.
//  15. set_map_view()             — moves the visible map.
//  16. set_map_layers()           — changes allowed visible map layers.
//  17. set_time_range()           — sets the visible map time range.
//  18. focus_country()            — focuses a country bbox without a briefing.
//  19. set_map_mode()             — switches the visible 2D/3D map renderer.
//  20. search_dashboard()         — searches the live dashboard index.
//  21. open_search_result()       — selects an opaque, revalidated result.
//  22. list_dashboard_tabs()      — enumerates persistent workspace tabs.
//  23. select_dashboard_tab()     — switches the active workspace tab.
//  24. create_dashboard_tab()     — creates a workspace, or returns one by name.
//  25. rename_dashboard_tab()     — renames a workspace tab by stable ID.
//  26. delete_dashboard_tab()     — deletes a workspace tab after confirm=true.
//  27. list_mission_presets()     — lists bundled mission presets for this monitor.
//  28. apply_mission_preset()     — applies a bundled preset atomically.
//  29. open_mission_picker()      — opens the mission preset picker.
//  30. list_followed_countries()  — reads the current followed-country list.
//  31. set_country_followed()     — follows or unfollows one country.
//  32. get_access_context()       — reads signed-out / loading / signed-in access.
//  33. open_sign_in()             — opens the existing Clerk sign-in dialog.
//
// No tool is conditionally registered. Live controls re-check auth and
// entitlement through the agent-bus applier on every invocation, so a single
// registration remains correct across sign-in/sign-out.
//
// Scanner compatibility: WebMCP scanners probe for
// `document.modelContext.registerTool` invocations during initial page load.
// Register synchronously from the dashboard entry before loading App. Tool
// callbacks await App bindings, so discovery does not wait for the UI bundle.

import type { UmamiEvent } from './analytics';
import { markLcpDebug } from '../utils/lcp-debug';
import {
  WEBMCP_SPA_TOOL,
  WEBMCP_SPA_TOOL_NAMES,
  WEBMCP_TOOL_BUDGETS,
  type WebMcpSpaToolName,
} from '../config/webmcp';
import { SITE_VARIANTS, type SiteVariant } from '../config/variant';
import {
  DASHBOARD_PANEL_CATALOG_CATEGORY_KEYS,
  DASHBOARD_PANEL_CATALOG_DEFAULT_LIMIT,
  DASHBOARD_PANEL_CATALOG_MAX_LIMIT,
  DASHBOARD_PANEL_ID_MAX_CHARS,
  DASHBOARD_PANEL_ID_PATTERN,
  DASHBOARD_TAB_ID_PATTERN,
  DASHBOARD_TAB_NAME_MAX_LENGTH,
  DEFAULT_MAP_LAYER_PAGE_SIZE,
  MAX_MAP_LAYER_PAGE_SIZE,
  PANEL_LAYOUT_ID_MAX_CHARS,
  PANEL_LAYOUT_REGIONS,
  WEBMCP_MAP_LAYER_MONITORS,
  WEBMCP_MAP_LAYER_RENDERERS,
  WEBMCP_MAP_LAYER_STATES,
  type DashboardPanelCatalogPage,
  type DashboardPanelCatalogQuery,
  type DashboardTabAction,
  type DashboardTabActionResult,
} from './webmcp-catalog-contracts';
import {
  DASHBOARD_MAP_MAX_LATITUDE,
  DASHBOARD_MAP_MODES,
  DASHBOARD_MAP_VIEWS,
  DASHBOARD_TIME_RANGES,
  DASHBOARD_COUNTRY_CODE_PATTERN,
  DASHBOARD_LAYER_ACTION_TARGET_ID_PATTERN,
  MAX_LAYER_ACTION_TARGET_ID_LENGTH,
  MAX_LAYER_ACTION_TARGETS,
} from '../../shared/agent-bus-contract';
import type { MapLayerCatalogSnapshot } from './webmcp-map-layer-catalog';
import { SET_PANEL_ENABLED_ID_PATTERN } from '../config/panel-enablement-pattern';
import type { SetPanelEnabledResult } from '../config/panel-enablement';
import type {
  MissionPresetApplyDenyReason,
  MissionPresetCatalogQuery,
  MissionPresetCatalogResult,
} from './webmcp-mission-preset-catalog';
import type {
  PanelLayoutMutationResult,
  PanelLayoutSnapshot,
} from './panel-layout-actions';

let cachedTrackPrivacyRestricted: WebMcpAnalytics | null = null;
const trackPrivacyRestrictedDeferred: WebMcpAnalytics = (event, data) => {
  if (cachedTrackPrivacyRestricted) {
    cachedTrackPrivacyRestricted(event, data);
    return;
  }
  void import('./analytics')
    .then((m) => {
      cachedTrackPrivacyRestricted = m.trackPrivacyRestricted;
      m.trackPrivacyRestricted(event, data);
    })
    .catch(() => {});
};

export interface WebMcpAppBindings {
  openCountryBriefByCode(
    code: string,
    country: string,
    options?: WebMcpExecutionOptions,
  ): boolean | Promise<boolean>;
  resolveCountryName(code: string): string;
  // Returns a Promise because implementations may await a readiness signal
  // (e.g. waiting for the search modal to exist during startup) before
  // dispatching. Tool executes must `await` it so rejections surface to
  // withInvocationLogging's catch path.
  openSearch(options?: WebMcpExecutionOptions): boolean | Promise<boolean>;
  getDashboardContext(
    options?: WebMcpExecutionOptions,
  ): DashboardContextSnapshot | Promise<DashboardContextSnapshot>;
  listMapLayerCatalog(
    options?: WebMcpExecutionOptions,
  ): MapLayerCatalogSnapshot | Promise<MapLayerCatalogSnapshot>;
  listDashboardPanels(
    query: DashboardPanelCatalogQuery,
    options?: WebMcpExecutionOptions,
  ): DashboardPanelCatalogPage | Promise<DashboardPanelCatalogPage>;
  switchMonitor(
    monitor: SiteVariant,
    options?: WebMcpExecutionOptions,
  ): WebMcpNavigationResult | Promise<WebMcpNavigationResult>;
  openSettings(
    options?: WebMcpExecutionOptions,
  ): WebMcpNavigationResult | Promise<WebMcpNavigationResult>;
  openAlerts(
    options?: WebMcpExecutionOptions,
  ): WebMcpNavigationResult | Promise<WebMcpNavigationResult>;
  applyDashboardAction(
    action: unknown,
    options?: WebMcpExecutionOptions,
  ): DashboardActionResult | Promise<DashboardActionResult>;
  selectPanelTab(
    panelId: string,
    tab: string,
    options?: WebMcpExecutionOptions,
  ): PanelTabSelectionResult | Promise<PanelTabSelectionResult>;
  searchDashboard(
    query: string,
    scope: DashboardSearchScope,
    limit: number,
    options?: WebMcpExecutionOptions,
  ): DashboardSearchResponse | Promise<DashboardSearchResponse>;
  openSearchResult(
    resultKey: string,
    options?: WebMcpExecutionOptions,
  ): DashboardSearchOpenResult | Promise<DashboardSearchOpenResult>;
  applyDashboardTabAction(
    action: DashboardTabAction,
    options?: WebMcpExecutionOptions,
  ): DashboardTabActionResult | Promise<DashboardTabActionResult>;
  setPanelEnabled(
    panelId: unknown,
    enabled: unknown,
    options?: WebMcpExecutionOptions,
  ): SetPanelEnabledResult | Promise<SetPanelEnabledResult>;
  listMissionPresets(
    query: MissionPresetCatalogQuery,
    options?: WebMcpExecutionOptions,
  ): MissionPresetCatalogResult | Promise<MissionPresetCatalogResult>;
  applyMissionPreset(
    presetId: unknown,
    options?: WebMcpExecutionOptions,
  ): ApplyMissionPresetResult | Promise<ApplyMissionPresetResult>;
  openMissionPicker(
    options?: WebMcpExecutionOptions,
  ): WebMcpNavigationResult | Promise<WebMcpNavigationResult>;
  listFollowedCountries(
    options?: WebMcpExecutionOptions,
  ): FollowedCountryListResult | Promise<FollowedCountryListResult>;
  setCountryFollowed(
    iso2: unknown,
    followed: unknown,
    options?: WebMcpExecutionOptions,
  ): FollowedCountryMutationResult | Promise<FollowedCountryMutationResult>;
  getPanelLayout(
    options?: WebMcpExecutionOptions,
  ): PanelLayoutSnapshot | Promise<PanelLayoutSnapshot>;
  setPanelCollapsed(
    panelId: unknown,
    collapsed: unknown,
    options?: WebMcpExecutionOptions,
  ): PanelLayoutMutationResult | Promise<PanelLayoutMutationResult>;
  movePanel(
    panelId: unknown,
    region: unknown,
    index: unknown,
    options?: WebMcpExecutionOptions,
  ): PanelLayoutMutationResult | Promise<PanelLayoutMutationResult>;
  setPanelFullscreen(
    panelId: unknown,
    fullscreen: unknown,
    options?: WebMcpExecutionOptions,
  ): PanelLayoutMutationResult | Promise<PanelLayoutMutationResult>;
  getAccessContext(
    options?: WebMcpExecutionOptions,
  ): AccessContextSnapshot | Promise<AccessContextSnapshot>;
  openSignIn(
    options?: WebMcpExecutionOptions,
  ): OpenSignInResult | Promise<OpenSignInResult>;
  openInvestigation?(
    investigationId: unknown,
    options?: WebMcpExecutionOptions,
  ): WebMcpInvestigationResult | Promise<WebMcpInvestigationResult>;
  pinInvestigationPanel?(
    investigationId: unknown,
    pinned: unknown,
    confirmed: unknown,
    options?: WebMcpExecutionOptions,
  ): WebMcpInvestigationResult | Promise<WebMcpInvestigationResult>;
  setInvestigationTripwireSubscription?(
    investigationId: unknown,
    subscribed: unknown,
    confirmed: unknown,
    options?: WebMcpExecutionOptions,
  ): WebMcpInvestigationResult | Promise<WebMcpInvestigationResult>;
  voteInvestigation?(
    investigationId: unknown,
    verdict: unknown,
    confirmed: unknown,
    reasonCode?: unknown,
    options?: WebMcpExecutionOptions,
  ): WebMcpInvestigationResult | Promise<WebMcpInvestigationResult>;
}

export interface WebMcpInvestigationResult {
  ok: boolean;
  status: 'applied' | 'denied' | 'invalid' | 'confirmation_required';
  investigationId?: string;
  pinned?: boolean;
  subscribed?: boolean;
  verdict?: 'signal' | 'slop';
  reason?: string;
  message: string;
}

export interface DashboardActiveInvestigationContext {
  id: string;
  title: string;
  domain: string;
  status: string;
  countryIso2?: string;
  forecastProbability: number;
  baseRateBaseline: number;
  tripwireStatus: string;
  tripwireDeadline: number;
  sensorStatus?: string;
  transient: boolean;
  pinned: boolean;
  following: boolean;
}

export interface ApplyMissionPresetResult {
  ok: boolean;
  status: 'applied' | 'unchanged' | 'denied' | 'invalid';
  presetId?: string;
  label?: string;
  changed?: boolean;
  monitor?: string;
  map?: {
    view: string;
    zoom: number;
    timeRange: string;
    enabledLayers: string[];
  };
  panels?: {
    enabled: string[];
  };
  reason?: MissionPresetApplyDenyReason;
  message: string;
}

export interface FollowedCountryListResult {
  ok: true;
  enabled: boolean;
  countries: string[];
  count: number;
  access: 'free' | 'pro' | 'loading';
  limit: number | null;
}

export const FOLLOWED_COUNTRY_MUTATION_REASONS = [
  'malformed_arguments',
  'disabled',
  'invalid_country',
  'free_cap',
  'entitlement_loading',
  'handoff_pending',
  'storage_full',
] as const;

export type FollowedCountryMutationReason = typeof FOLLOWED_COUNTRY_MUTATION_REASONS[number];

export interface FollowedCountryMutationResult {
  ok: boolean;
  status: 'accepted' | 'unchanged' | 'denied' | 'invalid';
  iso2?: string;
  followed?: boolean;
  reason?: FollowedCountryMutationReason;
  limit?: number;
  message: string;
}

export interface WebMcpExecutionOptions {
  signal?: AbortSignal;
}

export type DashboardSearchScope = 'all' | 'signals' | 'map' | 'panels' | 'actions';

export interface DashboardSearchDescriptor {
  key: string;
  type: string;
  title: string;
  subtitle?: string;
  executable: boolean;
}

export interface DashboardSearchResponse {
  queryLength: number;
  results: DashboardSearchDescriptor[];
  resultCount: number;
  truncated: boolean;
}

export type DashboardSearchOpenReason =
  | 'malformed_arguments'
  | 'invalid_or_expired_key'
  | 'search_state_changed'
  | 'result_no_longer_available'
  | 'result_no_longer_executable'
  | 'target_cancellation_unsupported';

export interface DashboardSearchOpenResult {
  ok: boolean;
  status: 'opened' | 'denied';
  type?: string;
  reason?: DashboardSearchOpenReason;
  message?: string;
}

export interface DashboardContextSnapshot {
  variant: string;
  map: {
    view: string;
    center: { lat: number; lon: number } | null;
    zoom: number;
    mode?: '2d' | '3d';
    timeRange: string;
    enabledLayers: string[];
  };
  panels: {
    mounted: string[];
    enabled: string[];
    activeTabs?: Record<string, string>;
  };
  activeInvestigation?: DashboardActiveInvestigationContext;
}

export interface PanelTabSelectionResult {
  ok: boolean;
  status: 'applied' | 'skipped' | 'denied' | 'invalid';
  panelId: string;
  requestedTab: string;
  effectiveTab?: string;
  reason?: 'panel_not_live' | 'panel_unsupported' | 'unknown_tab' | 'tab_unavailable';
  message: string;
}

export type WebMcpMonitorKey = SiteVariant;
export type WebMcpNavDestination = WebMcpMonitorKey | 'settings' | 'alerts' | 'mission_picker';
export type WebMcpMonitorNavigation = 'none' | 'reload' | 'assign';

export interface WebMcpNavigationResult {
  ok: boolean;
  status: 'applied' | 'denied' | 'invalid';
  destination?: WebMcpNavDestination;
  navigation?: WebMcpMonitorNavigation;
  overlay?: 'open' | 'closed';
  tab?: string;
  reason?: string;
  message: string;
  context: DashboardContextSnapshot;
}

export type WebMcpAccountState = 'signed_out' | 'loading' | 'signed_in';
export type WebMcpClerkState = 'unavailable' | 'loading' | 'ready';
export type WebMcpProductTier = 'anonymous' | 'free' | 'pro' | 'unknown';

export interface AccessContextSnapshot {
  accountState: WebMcpAccountState;
  clerk: WebMcpClerkState;
  productTier: WebMcpProductTier;
  capabilities: {
    premiumAccess: boolean;
    apiAccess: boolean;
    mcpAccess: boolean;
    dataExport: boolean;
  };
  limits: {
    enabledPanels: { used: number; cap: number | null };
    dashboardTabs: { used: number; cap: number | null; canCreate: boolean };
  };
}

export type OpenSignInResult =
  | { ok: true; status: 'opened' }
  | { ok: true; status: 'already_open'; reason: 'already_open' }
  | { ok: false; status: 'denied'; reason: 'clerk_unavailable' };

export type DashboardActionStatus = 'applied' | 'denied' | 'invalid' | 'skipped';

export interface DashboardActionTargetResult {
  target: string;
  status: DashboardActionStatus;
  reason?: string;
}

export interface DashboardActionViewState {
  timeRange?: string;
  iso2?: string;
  mode?: string;
  renderer?: string;
  lat?: number;
  lon?: number;
  zoom?: number;
}

export interface DashboardActionCompatibility {
  adjusted: boolean;
  layers?: Array<{
    layer: string;
    from: boolean;
    to: boolean;
    reason: string;
  }>;
}

export interface DashboardActionResult {
  ok: boolean;
  status: DashboardActionStatus;
  actionType?: 'open_panel' | 'enable_panel' | 'set_view' | 'set_layers' | 'set_time_range' | 'focus_country' | 'set_map_mode' | 'open_settings' | 'open_billing' | 'open_investigation';
  reason?: string;
  message: string;
  targets: DashboardActionTargetResult[];
  requested?: DashboardActionViewState;
  effective?: DashboardActionViewState;
  compatibility?: DashboardActionCompatibility;
}

export type DashboardBindingFailureReason = 'app_destroyed' | 'map_unavailable';

export class DashboardBindingError extends Error {
  public constructor(
    public readonly reason: DashboardBindingFailureReason,
    message: string,
  ) {
    super(message);
    this.name = 'DashboardBindingError';
  }
}

export type WebMcpAnalytics = (event: UmamiEvent, data?: Record<string, unknown>) => void;
export type WebMcpInvocationOutcome = 'success' | 'denied' | 'failure';
export type WebMcpInvocationReason =
  | 'completed'
  | 'validation'
  | 'entitlement'
  | 'unavailable'
  | 'stale'
  | 'cancelled'
  | 'internal';
type RegistrationFailureReason =
  | 'invalid-state'
  | 'security'
  | 'not-allowed'
  | 'invalid-tool'
  | 'unknown';

export interface WebMcpToolExecutionContext {
  signal?: AbortSignal;
}

export type DashboardWebMcpTool = Omit<WebMCP.ModelContextTool, 'execute'> & {
  name: WebMcpSpaToolName;
  execute: (
    input: Record<string, unknown>,
    context?: WebMcpToolExecutionContext,
  ) => Promise<unknown> | unknown;
};

interface LegacyWebMcpProvider {
  registerTool?: (tool: DashboardWebMcpTool) => void | Promise<void>;
  unregisterTool?: (name: string) => void;
  provideContext?: (context: { tools: DashboardWebMcpTool[] }) => void | Promise<void>;
  clearContext?: () => void;
}

interface WebMcpRegistrationRuntime {
  document?: Pick<Document, 'modelContext' | 'addEventListener'>;
  navigator?: { modelContext?: LegacyWebMcpProvider };
  window?: Pick<Window, 'addEventListener'>;
  track?: WebMcpAnalytics;
}


//     history.replaceState — visible in the address bar and overwritten by the
//     next human map move.
//   - 'read-only': nothing to undo.
//
// Keyed by WebMcpSpaToolName, so adding a tool without a policy entry is
// a TypeScript error. That is the forcing function: nothing ships unclassified.
export const WEBMCP_TOOL_CANCELLATION_POLICY: Readonly<
  Record<
    WebMcpSpaToolName,
    'read-only' | 'view-state' | 'cancellation-required' | 'result-dependent'
  >
> = Object.freeze({
  [WEBMCP_SPA_TOOL.getDashboardContext]: 'read-only',
  [WEBMCP_SPA_TOOL.getAccessContext]: 'read-only',
  [WEBMCP_SPA_TOOL.listMapLayers]: 'read-only',
  [WEBMCP_SPA_TOOL.listDashboardPanels]: 'read-only',
  [WEBMCP_SPA_TOOL.searchDashboard]: 'read-only',
  [WEBMCP_SPA_TOOL.getPanelLayout]: 'read-only',
  [WEBMCP_SPA_TOOL.openSearch]: 'view-state',
  [WEBMCP_SPA_TOOL.switchMonitor]: 'cancellation-required',
  [WEBMCP_SPA_TOOL.openSettings]: 'view-state',
  [WEBMCP_SPA_TOOL.openAlerts]: 'view-state',
  [WEBMCP_SPA_TOOL.openSignIn]: 'view-state',
  [WEBMCP_SPA_TOOL.openDashboardPanel]: 'view-state',
  [WEBMCP_SPA_TOOL.setPanelEnabled]: 'cancellation-required',
  [WEBMCP_SPA_TOOL.setPanelCollapsed]: 'cancellation-required',
  [WEBMCP_SPA_TOOL.movePanel]: 'cancellation-required',
  [WEBMCP_SPA_TOOL.setPanelFullscreen]: 'view-state',
  [WEBMCP_SPA_TOOL.setMapView]: 'view-state',
  [WEBMCP_SPA_TOOL.setTimeRange]: 'view-state',
  [WEBMCP_SPA_TOOL.focusCountry]: 'view-state',
  [WEBMCP_SPA_TOOL.openCountryBrief]: 'cancellation-required',
  [WEBMCP_SPA_TOOL.setMapLayers]: 'cancellation-required',
  [WEBMCP_SPA_TOOL.setMapMode]: 'cancellation-required',
  [WEBMCP_SPA_TOOL.openSearchResult]: 'result-dependent',
  [WEBMCP_SPA_TOOL.listDashboardTabs]: 'read-only',
  [WEBMCP_SPA_TOOL.selectDashboardTab]: 'cancellation-required',
  [WEBMCP_SPA_TOOL.createDashboardTab]: 'cancellation-required',
  [WEBMCP_SPA_TOOL.renameDashboardTab]: 'cancellation-required',
  [WEBMCP_SPA_TOOL.deleteDashboardTab]: 'cancellation-required',
  [WEBMCP_SPA_TOOL.listMissionPresets]: 'read-only',
  [WEBMCP_SPA_TOOL.applyMissionPreset]: 'cancellation-required',
  [WEBMCP_SPA_TOOL.openMissionPicker]: 'view-state',
  [WEBMCP_SPA_TOOL.listFollowedCountries]: 'read-only',
  [WEBMCP_SPA_TOOL.setCountryFollowed]: 'cancellation-required',
  [WEBMCP_SPA_TOOL.openInvestigation]: 'view-state',
  [WEBMCP_SPA_TOOL.pinInvestigationPanel]: 'cancellation-required',
  [WEBMCP_SPA_TOOL.setInvestigationTripwireSubscription]: 'cancellation-required',
  [WEBMCP_SPA_TOOL.voteInvestigation]: 'cancellation-required',
});

/** Tools the page refuses to run without a target-side AbortSignal. */
export const CANCELLATION_REQUIRED_WEBMCP_TOOLS: ReadonlySet<WebMcpSpaToolName> = new Set(
  Object.entries(WEBMCP_TOOL_CANCELLATION_POLICY)
    .filter(([, policy]) => policy === 'cancellation-required')
    .map(([name]) => name as WebMcpSpaToolName),
);

export const DASHBOARD_SEARCH_SCOPES = new Set<DashboardSearchScope>([
  'all', 'signals', 'map', 'panels', 'actions',
]);
export const MAX_SEARCH_QUERY_CHARS = 160;
export const MAX_SEARCH_RESULTS = 10;
export const DEFAULT_SEARCH_RESULTS = 8;
export const DASHBOARD_SEARCH_OUTPUT_TARGET_CHARS = 1_400;
export const DASHBOARD_SEARCH_TYPE_MAX_CHARS = 32;
export const DASHBOARD_SEARCH_TITLE_MAX_CHARS = 160;
export const DASHBOARD_SEARCH_SUBTITLE_MAX_CHARS = 180;

export const WEBMCP_UNSUPPORTED_CANCELLATION_MESSAGE =
  'This browser cannot cancel work already running in the page, so World Monitor '
  + 'will not run tools whose effects can outlive cancellation. Read-only and '
  + 'reversible view-state dashboard tools still work.';

export function reportWebMcpEvent(
  trackEvent: WebMcpAnalytics,
  event: UmamiEvent,
  data: Record<string, unknown>,
): void {
  try {
    trackEvent(event, data);
  } catch {
    // Optional telemetry must never affect registration or tool execution.
  }
}

function errorName(error: unknown): string {
  try {
    return error && typeof error === 'object' && 'name' in error
      ? String((error as { name?: unknown }).name ?? '')
      : '';
  } catch {
    return '';
  }
}

export function isWebMcpAbortError(error: unknown): boolean {
  return errorName(error) === 'AbortError';
}

export function isAbortSignal(value: unknown): value is AbortSignal {
  if (!value || typeof value !== 'object') return false;
  try {
    const signal = value as Partial<AbortSignal>;
    return typeof signal.aborted === 'boolean'
      && typeof signal.addEventListener === 'function'
      && typeof signal.removeEventListener === 'function'
      && typeof signal.throwIfAborted === 'function';
  } catch {
    return false;
  }
}

export function throwIfWebMcpAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  signal.throwIfAborted();
  throw new DOMException('Tool execution was aborted.', 'AbortError');
}

export async function raceWebMcpAbort<T>(
  source: PromiseLike<T> | T,
  signal?: AbortSignal,
): Promise<T> {
  throwIfWebMcpAborted(signal);
  if (!signal) return await source;

  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const cleanup = (): void => signal.removeEventListener('abort', handleAbort);
    const finish = (callback: (value: T) => void, value: T): void => {
      if (settled) return;
      settled = true;
      cleanup();
      callback(value);
    };
    const fail = (error: unknown): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };
    const handleAbort = (): void => {
      try {
        throwIfWebMcpAborted(signal);
      } catch (error) {
        fail(error);
      }
    };

    signal.addEventListener('abort', handleAbort, { once: true });
    Promise.resolve(source).then(
      (value) => finish(resolve, value),
      fail,
    );
    // Close the race between the entry check and listener installation.
    if (signal.aborted) handleAbort();
  });
}

export const VALIDATION_DENIAL_REASONS = new Set([
  'malformed_arguments',
  'invalid_action',
  'not_dashboard_control',
  'invalid_name',
  'confirmation_required',
  'last_tab',
  'invalid_monitor',
  'invalid_renderer',
  'invalid_state',
  'invalid_limit',
  'invalid_cursor',
  'unknown_monitor',
  'unknown_panel',
  'unknown_country',
  'invalid_country',
]);
export const ENTITLEMENT_DENIAL_REASONS = new Set([
  'panel_not_entitled',
  'panel_cap_exceeded',
  'layer_not_entitled',
  'tab_cap',
  'preset_not_entitled',
  'free_cap',
]);
export const STALE_DENIAL_REASONS = new Set([
  'invalid_or_expired_key',
  'search_state_changed',
  'result_no_longer_available',
  'result_no_longer_executable',
  'tab_not_found',
]);

export function boundedText(value: unknown, maxLength: number): string {
  return typeof value === 'string' ? value.slice(0, maxLength) : '';
}

export function boundedNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}


const ACCOUNT_STATES = new Set<WebMcpAccountState>(['signed_out', 'loading', 'signed_in']);
const CLERK_STATES = new Set<WebMcpClerkState>(['unavailable', 'loading', 'ready']);
const PRODUCT_TIERS = new Set<WebMcpProductTier>(['anonymous', 'free', 'pro', 'unknown']);

function oneOf<T extends string>(value: unknown, allowed: ReadonlySet<T>, fallback: T): T {
  return typeof value === 'string' && allowed.has(value as T) ? value as T : fallback;
}

function optionalCap(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : null;
}

export function boundWebMcpAccessContext(
  snapshot: AccessContextSnapshot,
  targetCancellationSupported: boolean,
): Record<string, unknown> {
  const enabledPanels = snapshot.limits?.enabledPanels;
  const dashboardTabs = snapshot.limits?.dashboardTabs;
  return {
    accountState: oneOf(snapshot.accountState, ACCOUNT_STATES, 'loading'),
    clerk: oneOf(snapshot.clerk, CLERK_STATES, 'unavailable'),
    productTier: oneOf(snapshot.productTier, PRODUCT_TIERS, 'unknown'),
    capabilities: {
      premiumAccess: snapshot.capabilities?.premiumAccess === true,
      apiAccess: snapshot.capabilities?.apiAccess === true,
      mcpAccess: snapshot.capabilities?.mcpAccess === true,
      dataExport: snapshot.capabilities?.dataExport === true,
    },
    limits: {
      enabledPanels: {
        used: Math.max(0, Math.floor(boundedNumber(enabledPanels?.used))),
        cap: optionalCap(enabledPanels?.cap),
      },
      dashboardTabs: {
        used: Math.max(0, Math.floor(boundedNumber(dashboardTabs?.used))),
        cap: optionalCap(dashboardTabs?.cap),
        canCreate: dashboardTabs?.canCreate === true,
      },
    },
    targetCancellationSupported: targetCancellationSupported === true,
  };
}

export const WEBMCP_APP_LOAD_TIMEOUT_MS = 30_000;

export interface WebMcpBindingsGate {
  wait(signal?: AbortSignal): Promise<WebMcpAppBindings>;
  // Calls still waiting for an unsettled App load.
  readonly pendingWaiters: number;
}

// Dashboard tools register before App loads, so every call waits here first.
// The wait is bounded, and a canceled or timed-out call detaches its waiter and
// timer so a stalled load retains nothing per abandoned call.
export function createWebMcpBindingsGate(
  bindings: WebMcpAppBindings | PromiseLike<WebMcpAppBindings>,
): WebMcpBindingsGate {
  type BindingsResult = { value: WebMcpAppBindings } | { error: unknown };
  let settled: BindingsResult | undefined;
  const waiters = new Set<(result: BindingsResult) => void>();
  const settle = (result: BindingsResult): void => {
    settled = result;
    for (const resolve of waiters) resolve(result);
    waiters.clear();
  };
  // Observe the shared load once. Per-call waiters can detach even if it stalls.
  void Promise.resolve(bindings).then(
    (value) => settle({ value }),
    (error: unknown) => settle({ error }),
  );
  const unwrap = (result: BindingsResult): WebMcpAppBindings => {
    if ('value' in result) return result.value;
    // A failed load never serves the call, even when registration teardown
    // aborted the load first. Report it like a destroyed App rather than as the
    // caller's cancellation, and keep startup details out of the tool error.
    throw new DashboardBindingError('app_destroyed', 'Dashboard application did not load.');
  };
  return {
    get pendingWaiters() {
      return waiters.size;
    },
    async wait(signal) {
      if (settled) return unwrap(settled);
      let waiter!: (result: BindingsResult) => void;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return unwrap(await raceWebMcpAbort(new Promise<BindingsResult>((resolve, reject) => {
          waiter = resolve;
          waiters.add(resolve);
          timer = setTimeout(
            () => reject(new Error('Dashboard application did not load.')),
            WEBMCP_APP_LOAD_TIMEOUT_MS,
          );
        }), signal));
      } finally {
        waiters.delete(waiter);
        clearTimeout(timer);
      }
    },
  };
}

export const TOOL_FAILURE_MESSAGES: Record<WebMcpSpaToolName, string> = {
  openCountryBrief: 'World Monitor could not open that country brief.',
  openSearch: 'World Monitor could not open search.',
  get_dashboard_context: 'World Monitor could not read dashboard context.',
  list_map_layers: 'World Monitor could not list map layers.',
  list_dashboard_panels: 'World Monitor could not list dashboard panels.',
  switch_monitor: 'World Monitor could not switch monitors.',
  open_settings: 'World Monitor could not open settings.',
  open_alerts: 'World Monitor could not open alerts.',
  open_dashboard_panel: 'World Monitor could not open that dashboard panel.',
  set_panel_enabled: 'World Monitor could not update that dashboard panel.',
  get_panel_layout: 'World Monitor could not read the panel layout.',
  set_panel_collapsed: 'World Monitor could not update that panel collapse state.',
  move_panel: 'World Monitor could not move that panel.',
  set_panel_fullscreen: 'World Monitor could not update that panel fullscreen state.',
  set_map_view: 'World Monitor could not move the map.',
  set_map_layers: 'World Monitor could not update map layers.',
  set_time_range: 'World Monitor could not set the map time range.',
  focus_country: 'World Monitor could not focus that country.',
  set_map_mode: 'World Monitor could not switch the map mode.',
  search_dashboard: 'World Monitor could not search the dashboard.',
  open_search_result: 'World Monitor could not open that search result.',
  list_dashboard_tabs: 'World Monitor could not list dashboard tabs.',
  select_dashboard_tab: 'World Monitor could not select that dashboard tab.',
  create_dashboard_tab: 'World Monitor could not create that dashboard tab.',
  rename_dashboard_tab: 'World Monitor could not rename that dashboard tab.',
  delete_dashboard_tab: 'World Monitor could not delete that dashboard tab.',
  list_mission_presets: 'World Monitor could not list mission presets.',
  apply_mission_preset: 'World Monitor could not apply that mission preset.',
  open_mission_picker: 'World Monitor could not open the mission picker.',
  list_followed_countries: 'World Monitor could not list followed countries.',
  set_country_followed: 'World Monitor could not update that followed country.',
  get_access_context: 'World Monitor could not read access context.',
  open_sign_in: 'World Monitor could not open sign-in.',
  open_investigation: 'World Monitor could not open that investigation War Room.',
  pin_investigation_panel: 'World Monitor could not update that pinned investigation.',
  set_investigation_tripwire: 'World Monitor could not update that tripwire subscription.',
  vote_investigation: 'World Monitor could not submit that investigation vote.',
};

export class SafeWebMcpError extends Error {
  public constructor(
    message: string,
    public readonly analyticsReason: WebMcpInvocationReason = 'internal',
  ) {
    super(message.slice(0, WEBMCP_TOOL_BUDGETS.errorMessageChars));
    this.name = 'WebMcpToolError';
  }
}

export function buildWebMcpTools(
  bindings: WebMcpAppBindings | Promise<WebMcpAppBindings>,
  trackEvent: WebMcpAnalytics = trackPrivacyRestrictedDeferred,
  loadExecutorsModule: () => Promise<Pick<typeof import('./webmcp-executors'), 'createWebMcpToolExecutors'>> = () => import('./webmcp-executors'),
): DashboardWebMcpTool[] {
  const bindingsGate = createWebMcpBindingsGate(bindings);
  type LazyExecutor = (
    args: Record<string, unknown>,
    context?: WebMcpToolExecutionContext,
    bindingsWait?: Promise<WebMcpAppBindings>,
  ) => Promise<unknown>;
  type ExecutorMap = Record<WebMcpSpaToolName, LazyExecutor>;
  type ExecutorResult = { value: ExecutorMap } | { error: unknown };
  let loadedExecutors: ExecutorMap | null = null;
  let executorsLoading = false;
  const executorWaiters = new Set<(result: ExecutorResult) => void>();

  // Observe the shared executor import once; per-call waiters detach on cancel
  // or timeout without interrupting the shared import or leaking reactions.
  const ensureExecutorsLoading = (): void => {
    if (loadedExecutors || executorsLoading) return;
    executorsLoading = true;
    void loadExecutorsModule()
      .then((mod) => mod.createWebMcpToolExecutors(bindingsGate, trackEvent))
      .then(
        (value) => {
          loadedExecutors = value;
          executorsLoading = false;
          for (const notify of executorWaiters) notify({ value });
          executorWaiters.clear();
        },
        (error: unknown) => {
          executorsLoading = false;
          for (const notify of executorWaiters) notify({ error });
          executorWaiters.clear();
        },
      );
  };

  const waitForExecutors = (signal?: AbortSignal): Promise<ExecutorMap> => {
    if (loadedExecutors) return Promise.resolve(loadedExecutors);
    ensureExecutorsLoading();
    let waiter!: (result: ExecutorResult) => void;
    let timer: ReturnType<typeof setTimeout> | undefined;
    return raceWebMcpAbort(
      new Promise<ExecutorResult>((resolve, reject) => {
        waiter = resolve;
        executorWaiters.add(resolve);
        timer = setTimeout(
          () => reject(new Error('Dashboard tool runtime did not load.')),
          WEBMCP_APP_LOAD_TIMEOUT_MS,
        );
      }),
      signal,
    ).then((result) => {
      if ('value' in result) return result.value;
      throw result.error;
    }).finally(() => {
      executorWaiters.delete(waiter);
      clearTimeout(timer);
    });
  };

  const lazyExecute = (name: WebMcpSpaToolName): DashboardWebMcpTool['execute'] =>
    async (args, context) => {
      const signal = isAbortSignal(context?.signal) ? context.signal : undefined;
      if (signal?.aborted) {
        reportWebMcpEvent(trackEvent, 'webmcp-tool-invoked', {
          tool: name,
          outcome: 'failure',
          reason: 'cancelled',
        });
        throwIfWebMcpAborted(signal);
      }
      // Per-call controller lets an executor import failure or timeout detach
      // this call's bindings waiter immediately without affecting other calls.
      const waitController = new AbortController();
      const forwardAbort = (): void => waitController.abort(signal?.reason);
      signal?.addEventListener('abort', forwardAbort, { once: true });
      // Arm bindings wait synchronously before awaiting the lazy executor chunk
      // so the 30s load timeout and abort listeners attach immediately.
      const bindingsWait = bindingsGate.wait(waitController.signal);
      // Race bounded chunk loading against cancellation and bindings failure so
      // a stalled chunk cannot hold a canceled, timed-out, or signal-less call.
      let executors: ExecutorMap;
      try {
        executors = await raceWebMcpAbort(
          new Promise<ExecutorMap>((resolve, reject) => {
            void waitForExecutors(waitController.signal).then(resolve, reject);
            void bindingsWait.then(undefined, reject);
          }),
          signal,
        );
      } catch (error) {
        waitController.abort();
        signal?.removeEventListener('abort', forwardAbort);
        const reason: WebMcpInvocationReason = signal?.aborted || isWebMcpAbortError(error)
          ? 'cancelled'
          : error instanceof DashboardBindingError
            ? 'unavailable'
            : error instanceof SafeWebMcpError
              ? error.analyticsReason
              : 'internal';
        reportWebMcpEvent(trackEvent, 'webmcp-tool-invoked', {
          tool: name,
          outcome: 'failure',
          reason,
        });
        if (signal?.aborted) throwIfWebMcpAborted(signal);
        if (error instanceof SafeWebMcpError) throw error;
        if (isWebMcpAbortError(error)) throw error;
        if (error instanceof DashboardBindingError) {
          throw new SafeWebMcpError(
            `Dashboard unavailable: ${boundedText(error.message, 160)} Reason: ${error.reason}.`,
            'unavailable',
          );
        }
        throw new SafeWebMcpError(TOOL_FAILURE_MESSAGES[name]);
      }
      try {
        return await executors[name](args, context, bindingsWait);
      } finally {
        signal?.removeEventListener('abort', forwardAbort);
      }
    };
  const tools: DashboardWebMcpTool[] = [
    {
      name: WEBMCP_SPA_TOOL.openCountryBrief,
      title: 'Open Country Brief',
      description:
        'Open the intelligence brief panel for a country by ISO 3166-1 alpha-2 code (e.g. "DE", "IR"). Routes the user to the country deep-dive view; the brief itself is fetched by the same path a click would take. This can consume daily briefing quota. To only pan the map, use focus_country.',
      inputSchema: {
        type: 'object',
        properties: {
          iso2: {
            type: 'string',
            description: 'ISO 3166-1 alpha-2 country code, uppercase.',
            pattern: '^[A-Z]{2}$',
          },
        },
        required: ['iso2'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false },
      execute: lazyExecute(WEBMCP_SPA_TOOL.openCountryBrief),
    },
    {
      name: WEBMCP_SPA_TOOL.openSearch,
      title: 'Open Search',
      description:
        'Open the global search command palette so the user can find countries, signals, alerts, and other entities tracked by World Monitor.',
      inputSchema: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false },
      execute: lazyExecute(WEBMCP_SPA_TOOL.openSearch),
    },
    {
      name: WEBMCP_SPA_TOOL.getDashboardContext,
      title: 'Get Dashboard Context',
      description:
        'Read a bounded snapshot of the visible dashboard: active variant, map view, center, zoom, map mode (2d or 3d), time range, enabled layers, and mounted or enabled panel IDs.',
      inputSchema: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true },
      execute: lazyExecute(WEBMCP_SPA_TOOL.getDashboardContext),
    },
    {
      name: WEBMCP_SPA_TOOL.listMapLayers,
      title: 'List Map Layers',
      description:
        'Page the canonical map-layer catalog, including disabled layers. Omit monitor for every registered layer; world lists only that variant. Each result has the stable ID, label, enabled state, monitor availability, renderer compatibility, entitlement, and a reason when the current page cannot enable it with set_map_layers. Does not load map datasets.',
      inputSchema: {
        type: 'object',
        properties: {
          monitor: {
            type: 'string',
            description: 'Omit for every non-sunset registered layer; world lists only that variant.',
            enum: [...WEBMCP_MAP_LAYER_MONITORS],
          },
          renderer: {
            type: 'string',
            description: 'Optional 2d or 3d renderer compatibility filter.',
            enum: [...WEBMCP_MAP_LAYER_RENDERERS],
          },
          state: {
            type: 'string',
            description: 'Filter to enabled layers, or layers the current page can enable.',
            enum: [...WEBMCP_MAP_LAYER_STATES],
          },
          cursor: {
            type: 'string',
            description: 'Previous page last layer ID; reuse only with the same filters.',
            minLength: 1,
            maxLength: MAX_LAYER_ACTION_TARGET_ID_LENGTH,
            pattern: DASHBOARD_LAYER_ACTION_TARGET_ID_PATTERN,
          },
          limit: {
            type: 'integer',
            description: `Page size from 1 to ${MAX_MAP_LAYER_PAGE_SIZE}.`,
            minimum: 1,
            maximum: MAX_MAP_LAYER_PAGE_SIZE,
            default: DEFAULT_MAP_LAYER_PAGE_SIZE,
          },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true },
      execute: lazyExecute(WEBMCP_SPA_TOOL.listMapLayers),
    },
    {
      name: WEBMCP_SPA_TOOL.listDashboardPanels,
      title: 'List Dashboard Panels',
      description:
        'Page the canonical dashboard panel catalog for this tab, including disabled and unmounted panels. Optional variant, category, enabled, and available filters. Follow nextCursor until hasMore is false. Does not return panel data or enable panels. Gated panels include a stable unavailableReason.',
      inputSchema: {
        type: 'object',
        properties: {
          variant: {
            type: 'string',
            description: 'Monitor variant to list. Omit to include every canonical panel ID.',
            enum: [...SITE_VARIANTS],
          },
          category: {
            type: 'string',
            description: 'Settings category key, such as core or marketsFinance.',
            enum: [...DASHBOARD_PANEL_CATALOG_CATEGORY_KEYS],
          },
          enabled: {
            type: 'boolean',
            description: 'If set, keep panels whose enabled state matches.',
          },
          available: {
            type: 'boolean',
            description: 'If set, keep panels the current session can open.',
          },
          cursor: {
            type: 'string',
            description: 'Catalog cursor from the previous page nextCursor.',
            minLength: 1,
            maxLength: DASHBOARD_PANEL_ID_MAX_CHARS,
            pattern: DASHBOARD_PANEL_ID_PATTERN,
          },
          limit: {
            type: 'integer',
            description: 'Maximum panels in this page, from 1 to 8.',
            minimum: 1,
            maximum: DASHBOARD_PANEL_CATALOG_MAX_LIMIT,
            default: DASHBOARD_PANEL_CATALOG_DEFAULT_LIMIT,
          },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true },
      execute: lazyExecute(WEBMCP_SPA_TOOL.listDashboardPanels),
    },
    {
      name: WEBMCP_SPA_TOOL.switchMonitor,
      title: 'Switch Monitor',
      description:
        'Switch the visible dashboard to World (full), Tech (tech), Finance (finance), Commodity (commodity), Energy (energy), or Good News (happy) through the header variant switcher. Use those stable keys, not display labels. Returns the selected destination and effective dashboard state.',
      inputSchema: {
        type: 'object',
        properties: {
          monitor: {
            type: 'string',
            description: 'Stable monitor key: full, tech, finance, commodity, energy, or happy.',
            enum: [...SITE_VARIANTS],
          },
        },
        required: ['monitor'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false },
      execute: lazyExecute(WEBMCP_SPA_TOOL.switchMonitor),
    },
    {
      name: WEBMCP_SPA_TOOL.openSettings,
      title: 'Open Settings',
      description:
        'Open the dashboard settings overlay through the same header gear path a person uses. Opening settings does not change its contents. Returns the selected destination and effective dashboard state.',
      inputSchema: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false },
      execute: lazyExecute(WEBMCP_SPA_TOOL.openSettings),
    },
    {
      name: WEBMCP_SPA_TOOL.openAlerts,
      title: 'Open Alerts',
      description:
        'Open the alerts notifications tab through the same settings path the visible UI uses. Opening alerts does not change their contents. Unavailable dashboards return a stable reason without account details.',
      inputSchema: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false },
      execute: lazyExecute(WEBMCP_SPA_TOOL.openAlerts),
    },
    {
      name: WEBMCP_SPA_TOOL.openDashboardPanel,
      title: 'Open Dashboard Panel',
      description:
        'Open and scroll to an already-live, currently enabled dashboard panel through the same entitlement-aware control path used by World Monitor. For the commodities panel, tab can also select commodities, physical, fx, or xau through the same tab path used by a person. Disabled panels return panel_disabled. Use set_panel_enabled to change whether a catalog panel is enabled; this tool does not enable panels itself.',
      inputSchema: {
        type: 'object',
        properties: {
          panelId: {
            type: 'string',
            description: 'Dashboard panel ID, such as "markets" or "strategic-risk".',
            minLength: 1,
            maxLength: 96,
            pattern: DASHBOARD_PANEL_ID_PATTERN,
          },
          tab: {
            type: 'string',
            enum: ['commodities', 'physical', 'fx', 'xau'],
            description: 'Optional commodities-panel subtab. Other panels reject this field.',
          },
        },
        required: ['panelId'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false },
      execute: lazyExecute(WEBMCP_SPA_TOOL.openDashboardPanel),
    },
    {
      name: WEBMCP_SPA_TOOL.setPanelEnabled,
      title: 'Set Panel Enabled',
      description:
        'Enable or disable a dashboard panel by its stable ID through the same settings path a person uses. Returns the requested state, effective state, and whether anything changed. Enabling unknown, incompatible, unentitled, or free-tier-capped panels is denied; disabling a live catalog panel still succeeds. Requires target-side cancellation because it persists dashboard settings.',
      inputSchema: {
        type: 'object',
        properties: {
          panelId: {
            type: 'string',
            description: 'Dashboard panel ID, such as "markets" or "giving".',
            minLength: 1,
            maxLength: 96,
            pattern: SET_PANEL_ENABLED_ID_PATTERN.source,
          },
          enabled: {
            type: 'boolean',
            description: 'True to enable the panel, false to disable it.',
          },
        },
        required: ['panelId', 'enabled'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false },
      execute: lazyExecute(WEBMCP_SPA_TOOL.setPanelEnabled),
    },
    {
      name: WEBMCP_SPA_TOOL.getPanelLayout,
      title: 'Get Panel Layout',
      description:
        'Read the effective dashboard panel layout: stable panel IDs, named regions (sidebar or bottom), order index, collapsed state, and fullscreen state. When panelsTruncated is true, pass nextCursor to continue. Use before collapse, move, or fullscreen tools.',
      inputSchema: {
        type: 'object',
        properties: {
          cursor: {
            type: 'string',
            description: 'Optional panel ID cursor from a previous truncated get_panel_layout page.',
            minLength: 1,
            maxLength: PANEL_LAYOUT_ID_MAX_CHARS,
            pattern: DASHBOARD_PANEL_ID_PATTERN,
          },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true },
      execute: lazyExecute(WEBMCP_SPA_TOOL.getPanelLayout),
    },
    {
      name: WEBMCP_SPA_TOOL.setPanelCollapsed,
      title: 'Set Panel Collapsed',
      description:
        'Collapse or expand a mounted panel by stable ID through the same control and persistence path as the visible collapse button. Idempotent when the state already matches. Requires target-side cancellation because collapsed state persists.',
      inputSchema: {
        type: 'object',
        properties: {
          panelId: {
            type: 'string',
            description: 'Dashboard panel ID from get_panel_layout.',
            minLength: 1,
            maxLength: PANEL_LAYOUT_ID_MAX_CHARS,
            pattern: DASHBOARD_PANEL_ID_PATTERN,
          },
          collapsed: {
            type: 'boolean',
            description: 'True to collapse the panel, false to expand it.',
          },
        },
        required: ['panelId', 'collapsed'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false },
      execute: lazyExecute(WEBMCP_SPA_TOOL.setPanelCollapsed),
    },
    {
      name: WEBMCP_SPA_TOOL.movePanel,
      title: 'Move Panel',
      description:
        'Move a mounted panel to a named layout region (sidebar or bottom) at a 0-based index through the same persistence path as keyboard reorder. Do not use pointer coordinates. Requires target-side cancellation because order persists.',
      inputSchema: {
        type: 'object',
        properties: {
          panelId: {
            type: 'string',
            description: 'Dashboard panel ID from get_panel_layout.',
            minLength: 1,
            maxLength: PANEL_LAYOUT_ID_MAX_CHARS,
            pattern: DASHBOARD_PANEL_ID_PATTERN,
          },
          region: {
            type: 'string',
            description: 'Target layout region.',
            enum: [...PANEL_LAYOUT_REGIONS],
          },
          index: {
            type: 'integer',
            description: '0-based destination index in the target region after the move.',
            minimum: 0,
            maximum: 200,
          },
        },
        required: ['panelId', 'region', 'index'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false },
      execute: lazyExecute(WEBMCP_SPA_TOOL.movePanel),
    },
    {
      name: WEBMCP_SPA_TOOL.setPanelFullscreen,
      title: 'Set Panel Fullscreen',
      description:
        'Enter or exit panel fullscreen by stable ID through the same visible fullscreen control as Live News and Live Webcams. Idempotent when the state already matches. Session view-state only; it does not persist across reload.',
      inputSchema: {
        type: 'object',
        properties: {
          panelId: {
            type: 'string',
            description: 'Dashboard panel ID from get_panel_layout.',
            minLength: 1,
            maxLength: PANEL_LAYOUT_ID_MAX_CHARS,
            pattern: DASHBOARD_PANEL_ID_PATTERN,
          },
          fullscreen: {
            type: 'boolean',
            description: 'True to enter fullscreen, false to exit.',
          },
        },
        required: ['panelId', 'fullscreen'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false },
      execute: lazyExecute(WEBMCP_SPA_TOOL.setPanelFullscreen),
    },
    {
      name: WEBMCP_SPA_TOOL.setMapView,
      title: 'Set Map View',
      description:
        'Move the visible map to a named world region or a bounded latitude/longitude pair, with an optional zoom level.',
      inputSchema: {
        type: 'object',
        properties: {
          view: {
            type: 'string',
            description: 'Named map region.',
            enum: [...DASHBOARD_MAP_VIEWS],
          },
          lat: {
            type: 'number',
            description: 'Web Mercator latitude; provide with lon.',
            minimum: -DASHBOARD_MAP_MAX_LATITUDE,
            maximum: DASHBOARD_MAP_MAX_LATITUDE,
          },
          lon: {
            type: 'number',
            description: 'Longitude from -180 to 180; provide with lat.',
            minimum: -180,
            maximum: 180,
          },
          zoom: {
            type: 'number',
            description: 'Optional map zoom from 1 to 10.',
            minimum: 1,
            maximum: 10,
          },
        },
        oneOf: [
          {
            properties: { view: {} },
            required: ['view'],
            not: {
              anyOf: [
                { properties: { lat: {} }, required: ['lat'] },
                { properties: { lon: {} }, required: ['lon'] },
              ],
            },
          },
          {
            properties: { lat: {}, lon: {} },
            required: ['lat', 'lon'],
            not: { properties: { view: {} }, required: ['view'] },
          },
        ],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false },
      execute: lazyExecute(WEBMCP_SPA_TOOL.setMapView),
    },
    {
      name: WEBMCP_SPA_TOOL.setMapLayers,
      title: 'Set Map Layers',
      description:
        'Enable or disable explicit visible map layers through World Monitor’s variant, renderer, and entitlement-aware control path.',
      inputSchema: {
        type: 'object',
        properties: {
          layers: {
            type: 'object',
            description: 'Map layer IDs mapped to true (enable) or false (disable).',
            minProperties: 1,
            maxProperties: MAX_LAYER_ACTION_TARGETS,
            propertyNames: {
              type: 'string',
              minLength: 1,
              maxLength: MAX_LAYER_ACTION_TARGET_ID_LENGTH,
              pattern: DASHBOARD_LAYER_ACTION_TARGET_ID_PATTERN,
            },
            additionalProperties: { type: 'boolean' },
          },
        },
        required: ['layers'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false },
      execute: lazyExecute(WEBMCP_SPA_TOOL.setMapLayers),
    },
    {
      name: WEBMCP_SPA_TOOL.setTimeRange,
      title: 'Set Map Time Range',
      description:
        'Set the visible map time range through the same 1h, 6h, 24h, 48h, 7d, or all control used by the dashboard. Returns the requested and effective range.',
      inputSchema: {
        type: 'object',
        properties: {
          timeRange: {
            type: 'string',
            description: 'Dashboard time-range control value.',
            enum: [...DASHBOARD_TIME_RANGES],
          },
        },
        required: ['timeRange'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false },
      execute: lazyExecute(WEBMCP_SPA_TOOL.setTimeRange),
    },
    {
      name: WEBMCP_SPA_TOOL.focusCountry,
      title: 'Focus Country On Map',
      description:
        'Focus the visible map on a country bounding box by ISO 3166-1 alpha-2 code without opening a country brief or consuming briefing quota.',
      inputSchema: {
        type: 'object',
        properties: {
          iso2: {
            type: 'string',
            description: 'ISO 3166-1 alpha-2 country code, uppercase.',
            pattern: DASHBOARD_COUNTRY_CODE_PATTERN,
          },
        },
        required: ['iso2'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false },
      execute: lazyExecute(WEBMCP_SPA_TOOL.focusCountry),
    },
    {
      name: WEBMCP_SPA_TOOL.setMapMode,
      title: 'Set Map Mode',
      description:
        'Switch the visible map between 2d (flat) and 3d (globe) through the same dashboard control, including renderer layer compatibility.',
      inputSchema: {
        type: 'object',
        properties: {
          mode: {
            type: 'string',
            description: 'Visible map mode: 2d or 3d.',
            enum: [...DASHBOARD_MAP_MODES],
          },
        },
        required: ['mode'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false },
      execute: lazyExecute(WEBMCP_SPA_TOOL.setMapMode),
    },
    {
      name: WEBMCP_SPA_TOOL.searchDashboard,
      title: 'Search Dashboard',
      description:
        'Search the current World Monitor country, signal, map, panel, finance, and action indexes without opening the command palette or changing the dashboard. executable is true only when live dashboard state and this host’s cancellation support both allow the bound effect.',
      inputSchema: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: 'Search text. It is never included in analytics.',
            minLength: 1,
            maxLength: MAX_SEARCH_QUERY_CHARS,
          },
          scope: {
            type: 'string',
            description: 'Optional dashboard surface to search.',
            enum: [...DASHBOARD_SEARCH_SCOPES],
            default: 'all',
          },
          limit: {
            type: 'integer',
            description: 'Maximum number of concise results to return.',
            minimum: 1,
            maximum: MAX_SEARCH_RESULTS,
            default: DEFAULT_SEARCH_RESULTS,
          },
        },
        required: ['query'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, untrustedContentHint: true },
      execute: lazyExecute(WEBMCP_SPA_TOOL.searchDashboard),
    },
    {
      name: WEBMCP_SPA_TOOL.openSearchResult,
      title: 'Open Search Result',
      description:
        'Open one result previously issued by search_dashboard after rechecking that it is still live, allowed, compatible, and entitled. Cancellation uses the bound effect class, which callers cannot supply or downgrade. View-state results run without a target-side AbortSignal; persistent, quota-consuming, and external-navigation results require one and may return target_cancellation_unsupported.',
      inputSchema: {
        type: 'object',
        properties: {
          resultKey: {
            type: 'string',
            description: 'Opaque key returned by search_dashboard on this page.',
            pattern: '^sr_[a-f0-9]{32}$',
          },
        },
        required: ['resultKey'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false },
      execute: lazyExecute(WEBMCP_SPA_TOOL.openSearchResult),
    },
    {
      name: WEBMCP_SPA_TOOL.listDashboardTabs,
      title: 'List Dashboard Tabs',
      description:
        'List dashboard tabs as named persistent panel workspaces. Returns each tab id, name, active flag, plus whether another tab can be created and why add is locked. Use tab ids, not display names, for select, rename, and delete. When tabsTruncated is true, tabCount is the total persisted workspace count and this page omitted later tabs; pass nextCursor to list the rest. Call list_dashboard_tabs again after mutations.',
      inputSchema: {
        type: 'object',
        properties: {
          cursor: {
            type: 'string',
            minLength: 1,
            maxLength: 64,
            pattern: DASHBOARD_TAB_ID_PATTERN,
            description: 'Inclusive start tab id from a previous nextCursor. Omit to start at the first workspace.',
          },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true },
      execute: lazyExecute(WEBMCP_SPA_TOOL.listDashboardTabs),
    },
    {
      name: WEBMCP_SPA_TOOL.selectDashboardTab,
      title: 'Select Dashboard Tab',
      description:
        'Activate a dashboard tab by stable tab id from list_dashboard_tabs. Selecting the already-active tab is a successful no-op. Unavailable without target-side cancellation because tab changes persist to worldmonitor-tabs-v1 and the live panel workspace (same class as openCountryBrief/set_map_layers).',
      inputSchema: {
        type: 'object',
        properties: {
          tabId: {
            type: 'string',
            minLength: 1,
            maxLength: 64,
            pattern: DASHBOARD_TAB_ID_PATTERN,
            description: 'Stable dashboard tab id from list_dashboard_tabs.',
          },
        },
        required: ['tabId'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false },
      execute: lazyExecute(WEBMCP_SPA_TOOL.selectDashboardTab),
    },
    {
      name: WEBMCP_SPA_TOOL.createDashboardTab,
      title: 'Create Dashboard Tab',
      description:
        'Create a dashboard tab as a named persistent panel workspace, then activate it. Omit name to use the dashboard default. Creating a tab whose trimmed name already exists returns that tab without duplicating it. Honors the same tab cap and entitlement lock as the dashboard tab bar. Unavailable without target-side cancellation because tab changes persist to worldmonitor-tabs-v1 and the live panel workspace (same class as openCountryBrief/set_map_layers).',
      inputSchema: {
        type: 'object',
        properties: {
          name: {
            type: 'string',
            minLength: 1,
            maxLength: DASHBOARD_TAB_NAME_MAX_LENGTH,
            description: 'Optional display name. Omit to use the dashboard default.',
          },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false },
      execute: lazyExecute(WEBMCP_SPA_TOOL.createDashboardTab),
    },
    {
      name: WEBMCP_SPA_TOOL.renameDashboardTab,
      title: 'Rename Dashboard Tab',
      description:
        'Rename a dashboard tab by stable tab id. Names are trimmed and capped at 40 characters, matching the dashboard tab bar. Renaming to the current name is a successful no-op. Unavailable without target-side cancellation because tab changes persist to worldmonitor-tabs-v1 and the live panel workspace (same class as openCountryBrief/set_map_layers).',
      inputSchema: {
        type: 'object',
        properties: {
          tabId: {
            type: 'string',
            minLength: 1,
            maxLength: 64,
            pattern: DASHBOARD_TAB_ID_PATTERN,
            description: 'Stable dashboard tab id from list_dashboard_tabs.',
          },
          name: {
            type: 'string',
            minLength: 1,
            maxLength: DASHBOARD_TAB_NAME_MAX_LENGTH,
            description: 'New display name for the tab.',
          },
        },
        required: ['tabId', 'name'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false },
      execute: lazyExecute(WEBMCP_SPA_TOOL.renameDashboardTab),
    },
    {
      name: WEBMCP_SPA_TOOL.deleteDashboardTab,
      title: 'Delete Dashboard Tab',
      description:
        'Delete a dashboard tab by stable tab id. Requires confirm=true. Refuses to delete the last remaining tab. Unavailable without target-side cancellation because tab changes persist to worldmonitor-tabs-v1 and the live panel workspace (same class as openCountryBrief/set_map_layers).',
      inputSchema: {
        type: 'object',
        properties: {
          tabId: {
            type: 'string',
            minLength: 1,
            maxLength: 64,
            pattern: DASHBOARD_TAB_ID_PATTERN,
            description: 'Stable dashboard tab id from list_dashboard_tabs.',
          },
          confirm: {
            type: 'boolean',
            description: 'Must be true. Delete is a destructive persistent mutation.',
          },
        },
        required: ['tabId', 'confirm'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false },
      execute: lazyExecute(WEBMCP_SPA_TOOL.deleteDashboardTab),
    },
    {
      name: WEBMCP_SPA_TOOL.listMissionPresets,
      title: 'List Mission Presets',
      description:
        'List every bundled mission preset for the current monitor. Each item uses a stable preset ID and panel/layer counts without premium payloads. Available rows include intended view and time range. Includes active, monitorCompatible, entitled, and available flags with a stable unavailableReason when gated.',
      inputSchema: {
        type: 'object',
        properties: {
          available: {
            type: 'boolean',
            description: 'If set, keep only presets the current session can apply.',
          },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true },
      execute: lazyExecute(WEBMCP_SPA_TOOL.listMissionPresets),
    },
    {
      name: WEBMCP_SPA_TOOL.applyMissionPreset,
      title: 'Apply Mission Preset',
      description:
        'Apply a bundled mission preset by stable ID through the same mission-control path a person uses. Reports entitlement and monitor compatibility before writing. Requires target-side cancellation because it persists panels, layers, map view, and time range. On failure, restores the prior dashboard state.',
      inputSchema: {
        type: 'object',
        properties: {
          presetId: {
            type: 'string',
            description: 'Bundled mission preset ID from list_mission_presets.',
            minLength: 1,
            maxLength: 48,
            pattern: '^[a-z][a-z0-9-]*$',
          },
        },
        required: ['presetId'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false },
      execute: lazyExecute(WEBMCP_SPA_TOOL.applyMissionPreset),
    },
    {
      name: WEBMCP_SPA_TOOL.openMissionPicker,
      title: 'Open Mission Picker',
      description:
        'Open the mission preset picker through the same mission-control path a person uses. Opening the picker does not apply a preset. Returns the destination and effective dashboard state.',
      inputSchema: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false },
      execute: lazyExecute(WEBMCP_SPA_TOOL.openMissionPicker),
    },
    {
      name: WEBMCP_SPA_TOOL.listFollowedCountries,
      title: 'List Followed Countries',
      description:
        'Read the current followed-country list through the same anonymous or signed-in state used by the dashboard. Returns only ISO 3166-1 alpha-2 codes, access state, and the free-tier limit.',
      inputSchema: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true },
      execute: lazyExecute(WEBMCP_SPA_TOOL.listFollowedCountries),
    },
    {
      name: WEBMCP_SPA_TOOL.setCountryFollowed,
      title: 'Set Country Followed',
      description:
        'Follow or unfollow one country through the dashboard service that owns ISO validation, access state, the free-tier cap, sign-in handoff, and storage. Idempotent for the requested state. Requires target-side cancellation because it persists state or writes to the signed-in account.',
      inputSchema: {
        type: 'object',
        properties: {
          iso2: {
            type: 'string',
            pattern: '^[A-Z]{2}$',
            description: 'ISO 3166-1 alpha-2 country code, uppercase.',
          },
          followed: {
            type: 'boolean',
            description: 'True to follow the country; false to unfollow it.',
          },
        },
        required: ['iso2', 'followed'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false },
      execute: lazyExecute(WEBMCP_SPA_TOOL.setCountryFollowed),
    },
    {
      name: WEBMCP_SPA_TOOL.getAccessContext,
      title: 'Get Access Context',
      description:
        'Read whether this tab is signed out, still loading account state, or signed in. Returns product tier, capability flags, panel and dashboard-tab limits, and whether the host can cancel tools. Contains no names, emails, account IDs, tokens, or session details.',
      inputSchema: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true },
      execute: lazyExecute(WEBMCP_SPA_TOOL.getAccessContext),
    },
    {
      name: WEBMCP_SPA_TOOL.openSignIn,
      title: 'Open Sign In',
      description:
        'Open the existing Clerk sign-in dialog on this page. Does not accept credentials, one-time codes, or provider choices. Returns a stable reason when Clerk is unavailable or the dialog is already open.',
      inputSchema: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false },
      execute: lazyExecute(WEBMCP_SPA_TOOL.openSignIn),
    },
    {
      name: WEBMCP_SPA_TOOL.openInvestigation,
      title: 'Open Investigation War Room',
      description:
        'Open a public living investigation in the transient scoped Investigation War Room panel without mutating saved workspace tabs or map layers.',
      inputSchema: {
        type: 'object',
        properties: {
          investigation_id: {
            type: 'string',
            pattern: '^[a-z0-9][a-z0-9_-]{2,127}$',
            description: 'Public investigation identifier to open.',
          },
        },
        required: ['investigation_id'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false },
      execute: lazyExecute(WEBMCP_SPA_TOOL.openInvestigation),
    },
    {
      name: WEBMCP_SPA_TOOL.pinInvestigationPanel,
      title: 'Pin Investigation Panel',
      description:
        'Pin or unpin a living investigation to the signed-in Pro workspace. Requires confirmed: true after explicit user confirmation and target-side cancellation.',
      inputSchema: {
        type: 'object',
        properties: {
          investigation_id: {
            type: 'string',
            pattern: '^[a-z0-9][a-z0-9_-]{2,127}$',
            description: 'Public investigation identifier.',
          },
          pinned: {
            type: 'boolean',
            description: 'True to pin; false to unpin.',
          },
          confirmed: {
            type: 'boolean',
            description: 'Must be true after explicit user confirmation.',
          },
        },
        required: ['investigation_id', 'pinned', 'confirmed'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false },
      execute: lazyExecute(WEBMCP_SPA_TOOL.pinInvestigationPanel),
    },
    {
      name: WEBMCP_SPA_TOOL.setInvestigationTripwireSubscription,
      title: 'Set Investigation Tripwire Subscription',
      description:
        'Subscribe or unsubscribe the signed-in Pro account to threshold-crossing tripwire alerts for an investigation. Requires confirmed: true after explicit user confirmation and target-side cancellation.',
      inputSchema: {
        type: 'object',
        properties: {
          investigation_id: {
            type: 'string',
            pattern: '^[a-z0-9][a-z0-9_-]{2,127}$',
            description: 'Public investigation identifier.',
          },
          subscribed: {
            type: 'boolean',
            description: 'True to follow tripwire alerts; false to unfollow.',
          },
          confirmed: {
            type: 'boolean',
            description: 'Must be true after explicit user confirmation.',
          },
        },
        required: ['investigation_id', 'subscribed', 'confirmed'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false },
      execute: lazyExecute(WEBMCP_SPA_TOOL.setInvestigationTripwireSubscription),
    },
    {
      name: WEBMCP_SPA_TOOL.voteInvestigation,
      title: 'Vote on Investigation',
      description:
        'Submit a Signal or Slop quality vote for a public investigation on behalf of the signed-in Pro user. Requires confirmed: true after explicit user confirmation and target-side cancellation.',
      inputSchema: {
        type: 'object',
        properties: {
          investigation_id: {
            type: 'string',
            pattern: '^[a-z0-9][a-z0-9_-]{2,127}$',
            description: 'Public investigation identifier.',
          },
          verdict: {
            type: 'string',
            enum: ['signal', 'slop'],
            description: 'Quality verdict: signal or slop.',
          },
          reason_code: {
            type: 'string',
            pattern: '^[a-zA-Z0-9_-]{1,64}$',
            description: 'Optional short reason tag.',
          },
          confirmed: {
            type: 'boolean',
            description: 'Must be true after explicit user confirmation.',
          },
        },
        required: ['investigation_id', 'verdict', 'confirmed'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false },
      execute: lazyExecute(WEBMCP_SPA_TOOL.voteInvestigation),
    },
  ];
  const registered = new Set(tools.map((tool) => tool.name));
  for (const name of WEBMCP_SPA_TOOL_NAMES) {
    if (!registered.has(name)) {
      throw new Error(`WebMCP SPA inventory is missing ${name}.`);
    }
  }
  return tools;
}

function registrationFailureReason(error: unknown): RegistrationFailureReason | 'aborted' {
  let name = '';
  try {
    name = error && typeof error === 'object' && 'name' in error
      ? String((error as { name?: unknown }).name ?? '')
      : '';
  } catch {
    return 'unknown';
  }
  switch (name) {
    case 'AbortError':
      return 'aborted';
    case 'InvalidStateError':
      return 'invalid-state';
    case 'SecurityError':
      return 'security';
    case 'NotAllowedError':
      return 'not-allowed';
    case 'TypeError':
      return 'invalid-tool';
    default:
      return 'unknown';
  }
}

function observeRegistration(
  provider: Pick<WebMCP.ModelContext, 'registerTool'>,
  tool: DashboardWebMcpTool,
  controller: AbortController,
  trackEvent: WebMcpAnalytics,
): Promise<boolean> {
  let registration: Promise<void>;
  try {
    registration = provider.registerTool(tool, { signal: controller.signal });
  } catch (error) {
    registration = Promise.reject(error);
  }

  return Promise.resolve(registration).then(
    () => !controller.signal.aborted,
    (error: unknown) => {
      const reason = registrationFailureReason(error);
      if (!controller.signal.aborted) {
        reportWebMcpEvent(trackEvent, 'webmcp-registration-failed', {
          tool: tool.name,
          reason,
        });
      }
      return false;
    },
  );
}

function startRegistration(
  provider: Pick<WebMCP.ModelContext, 'registerTool'>,
  tools: DashboardWebMcpTool[],
  controller: AbortController,
  trackEvent: WebMcpAnalytics,
  api = 'document-current',
): void {
  const registrations = tools.map((tool) => (
    observeRegistration(provider, tool, controller, trackEvent)
  ));

  void Promise.all(registrations).then((accepted) => {
    if (controller.signal.aborted) return;
    const toolCount = accepted.filter(Boolean).length;
    // EVERY settled registration pass emits a mark, so a probe waiting on one
    // never hangs: a probe that polls getTools() before this point observes an
    // empty inventory, and on the Chrome origin-trial path that empty read
    // wedges every later getTools() call for the lifetime of the page.
    // The zero-tool pass gets its OWN mark, though — 'wm:webmcp:registered'
    // means "the inventory is there to read", and firing it with nothing
    // registered would authorize the probe to read the empty inventory this
    // mark exists to keep it away from.
    if (toolCount === 0) {
      markLcpDebug('wm:webmcp:registration-empty', { toolCount: 0 });
      return;
    }
    markLcpDebug('wm:webmcp:registered', { toolCount });
    reportWebMcpEvent(trackEvent, 'webmcp-registered', {
      toolCount,
      pageSurface: 'dashboard',
      api,
    });
  });
}

// Registers tools with the browser's current WebMCP provider, if present.
// Registration calls begin synchronously so discovery probes can observe them.
// A provider installed after head parsing gets one DOM-ready/load retry. The
// returned AbortController tears down accepted tools, pending registrations,
// and retry listeners. Unsupported runtimes remain a no-op.
export function registerWebMcpTools(
  app: WebMcpAppBindings | Promise<WebMcpAppBindings>,
  runtime: WebMcpRegistrationRuntime = {},
): AbortController | null {
  const runtimeDocument = runtime.document
    ?? (typeof document === 'undefined' ? null : document);
  if (!runtimeDocument) return null;

  const runtimeWindow = runtime.window
    ?? (typeof window === 'undefined' ? null : window);
  const trackEvent = runtime.track ?? trackPrivacyRestrictedDeferred;
  const controller = new AbortController();
  const guardedApp = raceWebMcpAbort(app, controller.signal);
  guardedApp.catch(() => {});
  let tools: DashboardWebMcpTool[] | null = null;
  const getTools = (): DashboardWebMcpTool[] => (tools ??= buildWebMcpTools(guardedApp, trackEvent));
  let registrationStarted = false;

  const registerAvailableProvider = (): boolean => {
    if (registrationStarted || controller.signal.aborted) return registrationStarted;
    let provider: WebMCP.ModelContext | undefined;
    try {
      provider = runtimeDocument.modelContext;
    } catch {
      return false;
    }
    if (provider && typeof provider.registerTool === 'function') {
      registrationStarted = true;
      startRegistration(provider, getTools(), controller, trackEvent);
      return true;
    }
    let legacy: LegacyWebMcpProvider | undefined;
    try {
      const runtimeNavigator = runtime.navigator
        ?? (typeof navigator === 'undefined' ? undefined : navigator as Navigator & { modelContext?: LegacyWebMcpProvider });
      legacy = runtimeNavigator?.modelContext;
    } catch {
      return false;
    }
    if (!legacy || (typeof legacy.registerTool !== 'function' && typeof legacy.provideContext !== 'function')) return false;
    registrationStarted = true;
    const legacyTools = getTools().map((tool) => ({
      ...tool,
      execute: (input: Record<string, unknown>, context?: WebMcpToolExecutionContext) => {
        throwIfWebMcpAborted(controller.signal);
        return tool.execute(input, context);
      },
    }));
    const batch = typeof legacy.registerTool !== 'function';
    const cleanup = (): void => {
      try {
        if (batch) legacy.clearContext?.();
        else for (const tool of legacyTools) legacy.unregisterTool?.(tool.name);
      } catch {
        // Old hosts may have no usable unregister API. Callbacks still reject after teardown.
      }
    };
    controller.signal.addEventListener('abort', cleanup, { once: true });
    let batchRegistration: Promise<void> | undefined;
    const adapter = {
      registerTool(tool: DashboardWebMcpTool): Promise<void> {
        throwIfWebMcpAborted(controller.signal);
        if (batch) {
          batchRegistration ??= new Promise<void>((resolve) => resolve(legacy.provideContext!({ tools: legacyTools })))
            .then(() => { if (controller.signal.aborted) cleanup(); });
          return batchRegistration;
        }
        return Promise.resolve(legacy.registerTool!(tool)).then(() => {
          if (controller.signal.aborted) {
            try { legacy.unregisterTool?.(tool.name); } catch { /* The callback remains disabled. */ }
          }
        });
      },
    };
    startRegistration(adapter, legacyTools, controller, trackEvent, batch ? 'navigator-batch' : 'navigator-register');
    return true;
  };

  if (!registerAvailableProvider()) {
    const retry = (): void => { registerAvailableProvider(); };
    try {
      runtimeDocument.addEventListener('DOMContentLoaded', retry, {
        once: true,
        signal: controller.signal,
      });
    } catch {
      // Unsupported listener options must not break page initialization.
    }
    try {
      runtimeWindow?.addEventListener('load', retry, {
        once: true,
        signal: controller.signal,
      });
    } catch {
      // Unsupported listener options must not break page initialization.
    }
  }

  return controller;
}

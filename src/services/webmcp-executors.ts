// Lazy-loaded WebMCP tool execution & output-bounding implementation.
// Loaded on first tool invocation so non-WebMCP page loads do not parse or
// download tool execution logic in the initial dashboard bundle.

import { markLcpDebug } from "../utils/lcp-debug";
import {
  WEBMCP_SPA_TOOL,
  WEBMCP_TOOL_BUDGETS,
  type WebMcpSpaToolName,
} from "../config/webmcp";
import { isSiteVariant, type SiteVariant } from "../config/variant";
import {
  DASHBOARD_PANEL_CATALOG_OUTPUT_TARGET_CHARS,
  DASHBOARD_PANEL_CATEGORY_MAX_CHARS,
  DASHBOARD_PANEL_ID_MAX_CHARS,
  DASHBOARD_PANEL_LABEL_MAX_CHARS,
  DASHBOARD_TAB_NAME_MAX_LENGTH,
  MISSION_PRESET_APPLY_DENY_REASONS,
  PANEL_LAYOUT_DENIAL_REASONS,
  PANEL_LAYOUT_ID_MAX_CHARS,
  DashboardPanelCatalogError,
  MissionPresetCatalogError,
  isDashboardTabId,
  isDashboardTabListSnapshot,
  isMissionPresetId,
  mutationDenied,
  type DashboardPanelCatalogItem,
  type DashboardPanelCatalogPage,
  type DashboardPanelCatalogQuery,
  type DashboardPanelUnavailableReason,
  type DashboardTabAction,
  type DashboardTabActionResult,
  type DashboardTabListSnapshot,
  type DashboardTabMutationResult,
} from "./webmcp-catalog-contracts";
import {
  MAX_LAYER_ACTION_TARGETS,
} from "../../shared/agent-bus-contract";
import type { SetPanelEnabledResult } from "../config/panel-enablement";
import type {
  MissionPresetCatalogQuery,
  MissionPresetCatalogResult,
} from "./webmcp-mission-preset-catalog";
import type { MissionPresetId } from "../../shared/mission-domain";
import type {
  PanelLayoutMutationResult,
  PanelLayoutSnapshot,
} from "./panel-layout-actions";
import {
  CANCELLATION_REQUIRED_WEBMCP_TOOLS,
  DASHBOARD_SEARCH_OUTPUT_TARGET_CHARS,
  DASHBOARD_SEARCH_SCOPES,
  DASHBOARD_SEARCH_SUBTITLE_MAX_CHARS,
  DASHBOARD_SEARCH_TITLE_MAX_CHARS,
  DASHBOARD_SEARCH_TYPE_MAX_CHARS,
  DEFAULT_SEARCH_RESULTS,
  DashboardBindingError,
  ENTITLEMENT_DENIAL_REASONS,
  FOLLOWED_COUNTRY_MUTATION_REASONS,
  MAX_SEARCH_QUERY_CHARS,
  MAX_SEARCH_RESULTS,
  STALE_DENIAL_REASONS,
  VALIDATION_DENIAL_REASONS,
  WEBMCP_UNSUPPORTED_CANCELLATION_MESSAGE,
  boundWebMcpAccessContext,
  boundedNumber,
  boundedText,
  isAbortSignal,
  isWebMcpAbortError,
  reportWebMcpEvent,
  throwIfWebMcpAborted,
  type ApplyMissionPresetResult,
  type DashboardActionCompatibility,
  type DashboardActionResult,
  type DashboardActionStatus,
  type DashboardActionViewState,
  type DashboardContextSnapshot,
  type DashboardSearchOpenReason,
  type DashboardSearchOpenResult,
  type DashboardSearchResponse,
  type DashboardSearchScope,
  type FollowedCountryListResult,
  type FollowedCountryMutationResult,
  type OpenSignInResult,
  type PanelTabSelectionResult,
  type WebMcpAnalytics,
  type WebMcpAppBindings,
  type WebMcpBindingsGate,
  type WebMcpExecutionOptions,
  type WebMcpInvocationOutcome,
  type WebMcpInvocationReason,
  type WebMcpNavigationResult,
  type WebMcpToolExecutionContext,
} from "./webmcp";

const ISO2 = /^[A-Z]{2}$/;
const SEARCH_RESULT_KEY = /^sr_[a-f0-9]{32}$/;
const DASHBOARD_SEARCH_OPEN_REASONS = new Set<DashboardSearchOpenReason>([
  'malformed_arguments',
  'invalid_or_expired_key',
  'search_state_changed',
  'result_no_longer_available',
  'result_no_longer_executable',
  'target_cancellation_unsupported',
]);
// Cancellation policy per tool. Chrome documents the callback as
// `execute(input, { signal })`, but shipped builds through 151 invoke it with
// the input alone — true even when the caller passes `{ signal }` to
// `executeTool()`. A cancelled invocation rejects on the agent side while the
// page work runs on: a phantom completion.
//
// Gate a tool when its effect can outlive caller cancellation. The policy name
// describes the runtime requirement instead of one particular reason for it.
//   - 'cancellation-required' (gated): set_map_layers writes
//     STORAGE_KEYS.mapLayers to local storage (and for `ais` opens a network
//     stream). Putting the map back by hand restores neither. openCountryBrief
//     can start server-side LLM generation that consumes the caller's daily
//     allowance. The gateway cannot refund a request merely because
//     browser-side execution was cancelled.
//   - 'result-dependent': open_search_result is a selector. Cancellation is
//     evaluated for the issued result's bound effect class, not the tool as a
//     whole. View-state results (opening an already-enabled panel with no tab
//     deep-link, moving the map) run without a target-side signal; persistent,
//     quota-consuming, and external-navigation results stay blocked.
//   - 'cancellation-required': switch_monitor can persist a desktop variant
//     selection and reload, or navigate the tab to another origin. Neither
//     effect is a reversible dashboard-only view change.
//   - 'view-state': set_map_view also writes share-URL state via

const MAX_OUTPUT_CHARS = WEBMCP_TOOL_BUDGETS.outputJsonChars;
const TARGET_OUTPUT_CHARS = 1_400;
// Navigation results fill leftover dashboard context into a tighter envelope
// than the catalog ceiling. Raising `outputJsonChars` for list_mission_presets
// must not let a hostile 200-id context grow toward that larger cap.
const NAVIGATION_MAX_OUTPUT_CHARS = 1_500;

const SEARCH_RESULT_TYPE_BUCKETS = new Set([
  'command',
  'country',
  'news',
  'hotspot',
  'market',
  'prediction',
  'conflict',
  'base',
  'pipeline',
  'cable',
  'datacenter',
  'earthquake',
  'outage',
  'nuclear',
  'irradiator',
  'techcompany',
  'ailab',
  'startup',
  'techevent',
  'techhq',
  'accelerator',
  'exchange',
  'financialcenter',
  'centralbank',
  'commodityhub',
  'flight',
]);
const TOOL_FAILURE_MESSAGES: Record<WebMcpSpaToolName, string> = {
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

function unsupportedCancellationResult(): Record<string, unknown> {
  return {
    ok: false,
    status: 'denied',
    reason: 'target_cancellation_unsupported',
    message: WEBMCP_UNSUPPORTED_CANCELLATION_MESSAGE,
  };
}

class SafeWebMcpError extends Error {
  public constructor(
    message: string,
    public readonly analyticsReason: WebMcpInvocationReason = 'internal',
  ) {
    super(message.slice(0, WEBMCP_TOOL_BUDGETS.errorMessageChars));
    this.name = 'WebMcpToolError';
  }
}

interface WebMcpInvocationHooks {
  preflight?: (
    args: Record<string, unknown>,
    extra?: WebMcpToolExecutionContext,
    bindingsWait?: Promise<WebMcpAppBindings>,
  ) => Promise<unknown | undefined> | unknown | undefined;
  successMetadata?: (
    args: Record<string, unknown>,
    result: unknown,
  ) => Record<string, unknown>;
}

type LazyWebMcpExecutor = (
  args: Record<string, unknown>,
  extra?: WebMcpToolExecutionContext,
  bindingsWait?: Promise<WebMcpAppBindings>,
) => Promise<unknown>;

function withInvocationLogging(
  name: WebMcpSpaToolName,
  fn: (
    input: Record<string, unknown>,
    extra?: { signal?: AbortSignal },
  ) => Promise<unknown> | unknown,
  trackEvent: WebMcpAnalytics,
  hooks: WebMcpInvocationHooks = {},
): LazyWebMcpExecutor {
  return async (args, extra?: WebMcpToolExecutionContext, bindingsWait?: Promise<WebMcpAppBindings>) => {
    const signal = isAbortSignal(extra?.signal) ? extra.signal : undefined;
    const execution = signal ? { signal } : undefined;
    markLcpDebug('wm:webmcp:tool-start', {
      tool: name,
      targetCancellationSupported: Boolean(signal),
    });
    try {
      throwIfWebMcpAborted(signal);
      const preflightResult = await hooks.preflight?.(args, execution, bindingsWait);
      throwIfWebMcpAborted(signal);
      let result: unknown;
      if (preflightResult !== undefined) {
        result = preflightResult;
      } else if (CANCELLATION_REQUIRED_WEBMCP_TOOLS.has(name) && !signal) {
        // This tool declared that a phantom completion would be unsafe, and
        // the host cannot deliver the target-side signal. Return a structured
        // denial because some hosts erase the name and message of errors
        // raised by the page callback.
        result = unsupportedCancellationResult();
      } else {
        result = await fn(args, execution);
        // Browser cancellation rejects executeTool independently of this
        // callback. Re-check here so late work cannot publish success telemetry
        // after the host has already cancelled the invocation.
        throwIfWebMcpAborted(signal);
      }
      enforceOutputBudget(result);
      const invocation = classifyInvocationResult(result);
      reportWebMcpEvent(trackEvent, 'webmcp-tool-invoked', {
        tool: name,
        ...invocation,
        ...(hooks.successMetadata?.(args, result) ?? {}),
      });
      return result;
    } catch (error) {
      const reason = signal?.aborted
        ? 'cancelled'
        : classifyInvocationError(error);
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
      if (error instanceof DashboardPanelCatalogError) {
        throw new SafeWebMcpError(error.message, 'validation');
      }
      if (error instanceof MissionPresetCatalogError) {
        throw new SafeWebMcpError(error.message, 'validation');
      }
      throw new SafeWebMcpError(TOOL_FAILURE_MESSAGES[name]);
    }
  };
}

function enforceOutputBudget(value: unknown): void {
  const serialized = JSON.stringify(value);
  if (typeof serialized !== 'string' || serialized.length > MAX_OUTPUT_CHARS) {
    throw new SafeWebMcpError('Tool output exceeded the safe output limit.');
  }
}

function structuredResultReasons(result: Record<string, unknown>): string[] {
  const reasons = typeof result.reason === 'string' ? [result.reason] : [];
  if (!Array.isArray(result.targets)) return reasons;
  for (const target of result.targets) {
    if (target && typeof target === 'object' && 'reason' in target) {
      const reason = (target as { reason?: unknown }).reason;
      if (typeof reason === 'string') reasons.push(reason);
    }
  }
  return reasons;
}

function classifyStructuredDenial(result: Record<string, unknown>): WebMcpInvocationReason {
  if (result.status === 'invalid') return 'validation';
  const reasons = structuredResultReasons(result);
  if (reasons.some((reason) => VALIDATION_DENIAL_REASONS.has(reason))) return 'validation';
  if (reasons.some((reason) => ENTITLEMENT_DENIAL_REASONS.has(reason))) return 'entitlement';
  if (reasons.some((reason) => STALE_DENIAL_REASONS.has(reason))) return 'stale';
  return 'unavailable';
}

function classifyInvocationResult(result: unknown): {
  outcome: WebMcpInvocationOutcome;
  reason: WebMcpInvocationReason;
} {
  if (result && typeof result === 'object') {
    const record = result as Record<string, unknown>;
    if (record.ok === false || ['denied', 'invalid', 'skipped'].includes(String(record.status))) {
      return { outcome: 'denied', reason: classifyStructuredDenial(record) };
    }
  }
  return { outcome: 'success', reason: 'completed' };
}

function classifyInvocationError(error: unknown): WebMcpInvocationReason {
  if (error instanceof SafeWebMcpError) return error.analyticsReason;
  if (error instanceof DashboardBindingError) return 'unavailable';
  if (error instanceof DashboardPanelCatalogError) return 'validation';
  if (error instanceof MissionPresetCatalogError) return 'validation';
  if (isWebMcpAbortError(error)) return 'cancelled';
  return 'internal';
}

function searchResultTypeBucket(value: unknown): string {
  return typeof value === 'string' && SEARCH_RESULT_TYPE_BUCKETS.has(value)
    ? value
    : 'other';
}


function normalizeIdentifiers(values: unknown, maxLength: number): string[] {
  if (!Array.isArray(values)) return [];
  return [...new Set(values
    .filter((value): value is string => typeof value === 'string')
    .map((value) => value.slice(0, maxLength))
    .filter(Boolean))]
    .sort();
}

function boundDashboardContext(
  snapshot: DashboardContextSnapshot,
  maxChars = TARGET_OUTPUT_CHARS,
): Record<string, unknown> {
  const enabledLayers = normalizeIdentifiers(snapshot.map?.enabledLayers, 80);
  const mounted = normalizeIdentifiers(snapshot.panels?.mounted, 96);
  const enabled = normalizeIdentifiers(snapshot.panels?.enabled, 96);
  const activeTabs = Object.fromEntries(Object.entries(snapshot.panels?.activeTabs ?? {})
    .filter(([panelId, tab]) => typeof panelId === 'string' && typeof tab === 'string')
    .slice(0, 8)
    .map(([panelId, tab]) => [panelId.slice(0, 96), tab.slice(0, 48)]));
  const result = {
    variant: boundedText(snapshot.variant, 32),
    map: {
      view: boundedText(snapshot.map?.view, 32),
      center: snapshot.map?.center
        ? {
            lat: boundedNumber(snapshot.map.center.lat),
            lon: boundedNumber(snapshot.map.center.lon),
          }
        : null,
      zoom: boundedNumber(snapshot.map?.zoom),
      ...(snapshot.map?.mode === '3d' || snapshot.map?.mode === '2d'
        ? { mode: snapshot.map.mode }
        : {}),
      timeRange: boundedText(snapshot.map?.timeRange, 32),
      enabledLayers,
      enabledLayerCount: enabledLayers.length,
      layersTruncated: false,
    },
    panels: {
      mounted,
      enabled,
      mountedCount: mounted.length,
      enabledCount: enabled.length,
      mountedTruncated: false,
      enabledTruncated: false,
      ...(Object.keys(activeTabs).length > 0 ? { activeTabs } : {}),
    },
    ...(snapshot.activeInvestigation
      ? {
          activeInvestigation: {
            id: boundedText(snapshot.activeInvestigation.id, 64),
            title: boundedText(snapshot.activeInvestigation.title, 72),
            domain: boundedText(snapshot.activeInvestigation.domain, 24),
            status: boundedText(snapshot.activeInvestigation.status, 24),
            ...(snapshot.activeInvestigation.countryIso2
              ? { countryIso2: boundedText(snapshot.activeInvestigation.countryIso2, 4) }
              : {}),
            forecastProbability: boundedNumber(snapshot.activeInvestigation.forecastProbability),
            baseRateBaseline: boundedNumber(snapshot.activeInvestigation.baseRateBaseline),
            tripwireStatus: boundedText(snapshot.activeInvestigation.tripwireStatus, 24),
            tripwireDeadline: boundedNumber(snapshot.activeInvestigation.tripwireDeadline),
            ...(snapshot.activeInvestigation.sensorStatus
              ? { sensorStatus: boundedText(snapshot.activeInvestigation.sensorStatus, 24) }
              : {}),
            transient: Boolean(snapshot.activeInvestigation.transient),
            pinned: Boolean(snapshot.activeInvestigation.pinned),
            following: Boolean(snapshot.activeInvestigation.following),
          },
        }
      : {}),
  };

  const collections = [enabled, mounted, enabledLayers];
  while (JSON.stringify(result).length > maxChars) {
    const candidate = collections
      .filter((collection) => collection.length > 0)
      .sort((left, right) => (
        right.reduce((sum, item) => sum + item.length, 0)
        - left.reduce((sum, item) => sum + item.length, 0)
      ))[0];
    if (!candidate) break;
    candidate.pop();
  }

  result.map.layersTruncated = enabledLayers.length < result.map.enabledLayerCount;
  result.panels.mountedTruncated = mounted.length < result.panels.mountedCount;
  result.panels.enabledTruncated = enabled.length < result.panels.enabledCount;
  return result;
}

function boundUnavailableReason(value: unknown): DashboardPanelUnavailableReason | undefined {
  if (value === 'panel_not_entitled' || value === 'panel_disabled' || value === 'panel_not_live') {
    return value;
  }
  return undefined;
}

function boundDashboardPanelCatalog(result: DashboardPanelCatalogPage): DashboardPanelCatalogPage {
  const panels = (Array.isArray(result.panels) ? result.panels : []).map((panel) => {
    const available = panel?.available === true;
    const unavailableReason = available ? undefined : boundUnavailableReason(panel?.unavailableReason);
    const bounded: DashboardPanelCatalogItem = {
      id: boundedText(panel?.id, DASHBOARD_PANEL_ID_MAX_CHARS),
      label: boundedText(panel?.label, DASHBOARD_PANEL_LABEL_MAX_CHARS),
      category: boundedText(panel?.category, DASHBOARD_PANEL_CATEGORY_MAX_CHARS),
      variants: Array.isArray(panel?.variants)
        ? panel.variants
          .filter((value): value is string => typeof value === 'string')
          .map((value) => value.slice(0, 32))
        : [],
      enabled: panel?.enabled === true,
      mounted: panel?.mounted === true,
      entitled: panel?.entitled === true,
      available,
      ...(unavailableReason ? { unavailableReason } : {}),
    };
    return bounded;
  });
  const bounded: DashboardPanelCatalogPage = {
    variant: boundedText(result.variant, 32),
    total: Math.max(0, Math.floor(boundedNumber(result.total))),
    hasMore: result.hasMore === true,
    nextCursor: result.nextCursor ? boundedText(result.nextCursor, DASHBOARD_PANEL_ID_MAX_CHARS) : null,
    panels,
  };
  while (
    JSON.stringify(bounded).length > DASHBOARD_PANEL_CATALOG_OUTPUT_TARGET_CHARS
    && bounded.panels.length > 1
  ) {
    bounded.panels.pop();
    bounded.hasMore = true;
    bounded.nextCursor = bounded.panels[bounded.panels.length - 1]?.id ?? null;
  }
  if (JSON.stringify(bounded).length > MAX_OUTPUT_CHARS) {
    throw new SafeWebMcpError('Dashboard panel catalog exceeded the safe output limit.');
  }
  return bounded;
}

function boundDashboardViewState(
  value: DashboardActionViewState | undefined,
): DashboardActionViewState | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const bounded: DashboardActionViewState = {};
  if (typeof value.timeRange === 'string' && value.timeRange) {
    bounded.timeRange = boundedText(value.timeRange, 32);
  }
  if (typeof value.iso2 === 'string' && value.iso2) {
    bounded.iso2 = boundedText(value.iso2, 2);
  }
  if (typeof value.mode === 'string' && value.mode) {
    bounded.mode = boundedText(value.mode, 8);
  }
  if (typeof value.renderer === 'string' && value.renderer) {
    bounded.renderer = boundedText(value.renderer, 16);
  }
  if (typeof value.lat === 'number' && Number.isFinite(value.lat)) bounded.lat = value.lat;
  if (typeof value.lon === 'number' && Number.isFinite(value.lon)) bounded.lon = value.lon;
  if (typeof value.zoom === 'number' && Number.isFinite(value.zoom)) bounded.zoom = value.zoom;
  return Object.keys(bounded).length > 0 ? bounded : undefined;
}

function boundDashboardCompatibility(
  value: DashboardActionCompatibility | undefined,
): DashboardActionCompatibility | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const layers = Array.isArray(value.layers)
    ? value.layers.slice(0, MAX_LAYER_ACTION_TARGETS).map((layer) => ({
      layer: boundedText(layer?.layer, 32),
      from: layer?.from === true,
      to: layer?.to === true,
      reason: boundedText(layer?.reason, 64),
    }))
    : [];
  return {
    adjusted: value.adjusted === true,
    ...(layers.length > 0 ? { layers } : {}),
  };
}

function boundDashboardActionResult(result: DashboardActionResult): Record<string, unknown> & {
  ok: boolean;
  status: DashboardActionStatus;
} {
  const targets = (Array.isArray(result.targets) ? result.targets : []).map((target) => ({
    target: boundedText(target?.target, 96),
    status: target?.status,
    ...(target?.reason ? { reason: boundedText(target.reason, 64) } : {}),
  }));
  const requested = boundDashboardViewState(result.requested);
  const effective = boundDashboardViewState(result.effective);
  const compatibility = boundDashboardCompatibility(result.compatibility);
  const bounded = {
    ok: result.ok === true,
    status: result.status,
    ...(result.actionType ? { actionType: result.actionType } : {}),
    ...(result.reason ? { reason: boundedText(result.reason, 64) } : {}),
    message: boundedText(result.message, 240),
    targets,
    targetCount: targets.length,
    targetsTruncated: false,
    ...(requested ? { requested } : {}),
    ...(effective ? { effective } : {}),
    ...(compatibility ? { compatibility } : {}),
  };

  if (JSON.stringify(bounded).length > MAX_OUTPUT_CHARS) {
    throw new SafeWebMcpError('Dashboard action result exceeded the safe output limit.');
  }
  return bounded;
}

function boundDashboardSearchResult(result: DashboardSearchResponse): DashboardSearchResponse {
  const sourceResults = Array.isArray(result.results) ? result.results : [];
  const results = sourceResults
    .filter((match) => typeof match?.key === 'string' && SEARCH_RESULT_KEY.test(match.key))
    .slice(0, MAX_SEARCH_RESULTS)
    .map((match) => ({
      key: match.key,
      type: boundedText(match?.type, DASHBOARD_SEARCH_TYPE_MAX_CHARS),
      title: boundedText(match?.title, DASHBOARD_SEARCH_TITLE_MAX_CHARS),
      ...(match?.subtitle ? {
        subtitle: boundedText(match.subtitle, DASHBOARD_SEARCH_SUBTITLE_MAX_CHARS),
      } : {}),
      executable: match?.executable === true,
    }));
  let truncated = result.truncated === true || results.length < sourceResults.length;
  const bounded: DashboardSearchResponse = {
    queryLength: Math.max(0, Math.floor(boundedNumber(result.queryLength))),
    results,
    resultCount: results.length,
    truncated,
  };

  while (
    JSON.stringify(bounded).length > DASHBOARD_SEARCH_OUTPUT_TARGET_CHARS
    && results.length > 0
  ) {
    results.pop();
    truncated = true;
    bounded.resultCount = results.length;
    bounded.truncated = truncated;
  }
  if (JSON.stringify(bounded).length > MAX_OUTPUT_CHARS) {
    throw new SafeWebMcpError('Dashboard search result exceeded the safe output limit.');
  }
  return bounded;
}

function boundOpenSignInResult(result: OpenSignInResult): OpenSignInResult {
  if (result?.ok === true && result.status === 'already_open') {
    return { ok: true, status: 'already_open', reason: 'already_open' };
  }
  if (result?.ok === true && result.status === 'opened') {
    return { ok: true, status: 'opened' };
  }
  return { ok: false, status: 'denied', reason: 'clerk_unavailable' };
}

function boundSearchOpenResult(result: DashboardSearchOpenResult): DashboardSearchOpenResult {
  const opened = result.ok === true && result.status === 'opened';
  const reason = result.reason && DASHBOARD_SEARCH_OPEN_REASONS.has(result.reason)
    ? result.reason
    : 'invalid_or_expired_key';
  const message = !opened && typeof result.message === 'string' && result.message.trim()
    ? boundedText(result.message, WEBMCP_TOOL_BUDGETS.errorMessageChars)
    : '';
  return {
    ok: opened,
    status: opened ? 'opened' : 'denied',
    ...(result.type ? { type: boundedText(result.type, 32) } : {}),
    ...(!opened ? { reason } : {}),
    ...(message ? { message } : {}),
  };
}

const SET_PANEL_ENABLED_REASONS = new Set([
  'malformed_arguments',
  'unknown_panel',
  'panel_incompatible',
  'panel_not_entitled',
  'panel_cap_exceeded',
  'panel_required',
  'persist_failed',
]);

function boundSetPanelEnabledResult(result: SetPanelEnabledResult): SetPanelEnabledResult {
  const status = result.status === 'applied' || result.status === 'denied' || result.status === 'invalid'
    ? result.status
    : 'denied';
  const ok = result.ok === true && status === 'applied';
  const reason = result.reason && SET_PANEL_ENABLED_REASONS.has(result.reason)
    ? result.reason
    : undefined;
  return {
    ok,
    status: ok ? 'applied' : status === 'invalid' ? 'invalid' : 'denied',
    panelId: boundedText(result.panelId, 96),
    requestedEnabled: result.requestedEnabled === true,
    effectiveEnabled: result.effectiveEnabled === true,
    changed: ok && result.changed === true,
    ...(!ok && reason ? { reason } : {}),
    message: boundedText(result.message, 160) || (ok ? 'Panel updated.' : 'Panel change denied.'),
  };
}

const MISSION_PRESET_APPLY_REASON_SET: ReadonlySet<string> = new Set(
  MISSION_PRESET_APPLY_DENY_REASONS,
);

function boundMissionPresetCatalog(result: MissionPresetCatalogResult): MissionPresetCatalogResult {
  const presets = (Array.isArray(result.presets) ? result.presets : []).map((preset) => {
    const available = preset.available === true;
    return {
      id: boundedText(preset.id, 48) as MissionPresetId,
      label: boundedText(preset.label, 48),
      ...(available && preset.view
        ? { view: boundedText(preset.view, 24) as NonNullable<MissionPresetCatalogResult['presets'][number]['view']> }
        : {}),
      ...(available && preset.timeRange
        ? {
          timeRange: boundedText(preset.timeRange, 8) as NonNullable<
            MissionPresetCatalogResult['presets'][number]['timeRange']
          >,
        }
        : {}),
      panelCount: Math.max(0, Math.floor(boundedNumber(preset.panelCount))),
      layerCount: Math.max(0, Math.floor(boundedNumber(preset.layerCount))),
      active: preset.active === true,
      monitorCompatible: preset.monitorCompatible === true,
      entitled: preset.entitled === true,
      available,
      ...(preset.unavailableReason
        ? { unavailableReason: preset.unavailableReason }
        : {}),
    };
  });
  return {
    ok: true,
    variant: boundedText(result.variant, 24),
    activePresetId: result.activePresetId && isMissionPresetId(result.activePresetId)
      ? result.activePresetId
      : null,
    presets,
    count: presets.length,
  };
}

function boundApplyMissionPresetResult(result: ApplyMissionPresetResult): ApplyMissionPresetResult {
  const status = result.status === 'applied'
    || result.status === 'unchanged'
    || result.status === 'denied'
    || result.status === 'invalid'
    ? result.status
    : 'denied';
  const ok = result.ok === true && (status === 'applied' || status === 'unchanged');
  const reason = result.reason && MISSION_PRESET_APPLY_REASON_SET.has(result.reason)
    ? result.reason
    : undefined;
  const map = result.map && typeof result.map === 'object'
    ? {
      view: boundedText(result.map.view, 24),
      zoom: boundedNumber(result.map.zoom),
      timeRange: boundedText(result.map.timeRange, 8),
      enabledLayers: normalizeIdentifiers(result.map.enabledLayers, 64),
    }
    : undefined;
  const panels = result.panels && typeof result.panels === 'object'
    ? { enabled: normalizeIdentifiers(result.panels.enabled, 96) }
    : undefined;
  return {
    ok,
    status: ok ? status : status === 'invalid' ? 'invalid' : 'denied',
    ...(result.presetId ? { presetId: boundedText(result.presetId, 48) } : {}),
    ...(result.label ? { label: boundedText(result.label, 80) } : {}),
    ...(ok ? { changed: result.changed === true } : { changed: false }),
    ...(result.monitor ? { monitor: boundedText(result.monitor, 24) } : {}),
    ...(map ? { map } : {}),
    ...(panels ? { panels } : {}),
    ...(!ok && reason ? { reason } : {}),
    message: boundedText(result.message, 160)
      || (ok ? 'Mission preset applied.' : 'Mission preset change denied.'),
  };
}

const FOLLOWED_COUNTRY_MUTATION_REASON_SET = new Set(FOLLOWED_COUNTRY_MUTATION_REASONS);

function boundFollowedCountryList(result: FollowedCountryListResult): FollowedCountryListResult {
  const countries = normalizeIdentifiers(result.countries, 2)
    .filter((country) => /^[A-Z]{2}$/.test(country))
    .slice(0, 249);
  const access = result.access === 'pro' || result.access === 'loading'
    ? result.access
    : 'free';
  return {
    ok: true,
    enabled: result.enabled === true,
    countries,
    count: countries.length,
    access,
    limit: typeof result.limit === 'number'
      ? Math.max(0, Math.floor(boundedNumber(result.limit)))
      : null,
  };
}

function boundFollowedCountryMutation(
  result: FollowedCountryMutationResult,
): FollowedCountryMutationResult {
  const status = result.status === 'accepted'
    || result.status === 'unchanged'
    || result.status === 'invalid'
    ? result.status
    : 'denied';
  const ok = result.ok === true && (status === 'accepted' || status === 'unchanged');
  const reason = result.reason && FOLLOWED_COUNTRY_MUTATION_REASON_SET.has(result.reason)
    ? result.reason
    : undefined;
  return {
    ok,
    status: ok ? status : status === 'invalid' ? 'invalid' : 'denied',
    ...(typeof result.iso2 === 'string' && /^[A-Z]{2}$/.test(result.iso2)
      ? { iso2: result.iso2 }
      : {}),
    ...(typeof result.followed === 'boolean' ? { followed: result.followed } : {}),
    ...(!ok && reason ? { reason } : {}),
    ...(!ok && typeof result.limit === 'number'
      ? { limit: Math.max(0, Math.floor(boundedNumber(result.limit))) }
      : {}),
    message: boundedText(result.message, 200)
      || (ok ? 'Followed-country preference accepted.' : 'Followed-country change denied.'),
  };
}

const PANEL_LAYOUT_DENIAL_REASON_SET: ReadonlySet<string> = new Set(
  PANEL_LAYOUT_DENIAL_REASONS,
);

function boundPanelLayoutSnapshot(
  snapshot: PanelLayoutSnapshot,
  cursor?: string,
): PanelLayoutSnapshot | PanelLayoutMutationResult {
  const panels = (Array.isArray(snapshot.panels) ? snapshot.panels : []).map((panel, index) => {
    const rawIndex = panel?.index;
    const resolvedIndex = typeof rawIndex === 'number' && Number.isFinite(rawIndex)
      ? rawIndex
      : index;
    return {
      id: boundedText(panel?.id, PANEL_LAYOUT_ID_MAX_CHARS),
      region: panel?.region === 'bottom' ? 'bottom' as const : 'sidebar' as const,
      // Preserve regional index 0; `||` would coerce it to the flatten fallback.
      index: Math.max(0, Math.floor(resolvedIndex)),
      collapsed: panel?.collapsed === true,
      fullscreen: panel?.fullscreen === true,
      collapsible: panel?.collapsible === true,
      fullscreenCapable: panel?.fullscreenCapable === true,
      fixed: panel?.fixed === true,
    };
  }).filter((panel) => panel.id);

  let startIndex = 0;
  if (cursor !== undefined) {
    if (typeof cursor !== 'string' || !cursor) {
      return boundPanelLayoutMutationResult({
        ok: false,
        status: 'invalid',
        actionType: 'move',
        reason: 'malformed_arguments',
        message: 'cursor must be a stable panel ID from get_panel_layout.',
      });
    }
    startIndex = panels.findIndex((panel) => panel.id === cursor);
    if (startIndex < 0) {
      return boundPanelLayoutMutationResult({
        ok: false,
        status: 'denied',
        actionType: 'move',
        reason: 'panel_not_found',
        message: 'That panel layout cursor is no longer available.',
        panelId: cursor,
      });
    }
  }

  const remaining = panels.slice(startIndex);
  const page: typeof panels = [];
  let nextCursor: string | undefined;
  const resolvePanelCount = (raw: unknown, fallback: number): number => {
    if (typeof raw === 'number' && Number.isFinite(raw)) {
      return Math.max(0, Math.floor(raw));
    }
    return Math.max(0, fallback);
  };
  const regionMeta = {
    sidebar: {
      available: snapshot.regions?.sidebar?.available !== false,
      panelCount: resolvePanelCount(
        snapshot.regions?.sidebar?.panelCount,
        panels.filter((panel) => panel.region === 'sidebar').length,
      ),
    },
    bottom: {
      available: snapshot.regions?.bottom?.available === true,
      panelCount: resolvePanelCount(
        snapshot.regions?.bottom?.panelCount,
        panels.filter((panel) => panel.region === 'bottom').length,
      ),
    },
  };
  const panelCount = Math.max(
    resolvePanelCount(snapshot.panelCount, panels.length),
    panels.length,
  );

  for (let index = 0; index < remaining.length; index += 1) {
    const panel = remaining[index];
    if (!panel) continue;
    const candidate = [...page, panel];
    const envelope = {
      regions: regionMeta,
      panels: candidate,
      panelCount,
      panelsTruncated: true,
      nextCursor: remaining[index + 1]?.id,
    };
    if (JSON.stringify(envelope).length > TARGET_OUTPUT_CHARS && page.length > 0) {
      nextCursor = panel.id;
      break;
    }
    page.push(panel);
  }

  return {
    regions: regionMeta,
    panels: page,
    panelCount,
    ...(nextCursor || snapshot.panelsTruncated
      ? {
        panelsTruncated: true,
        ...(nextCursor ? { nextCursor: boundedText(nextCursor, PANEL_LAYOUT_ID_MAX_CHARS) } : {}),
      }
      : {}),
  };
}

function boundPanelLayoutMutationResult(
  result: PanelLayoutMutationResult,
): PanelLayoutMutationResult {
  const actionType = result.actionType === 'set_collapsed'
    || result.actionType === 'move'
    || result.actionType === 'set_fullscreen'
    ? result.actionType
    : 'move';
  const status = result.status === 'applied' || result.status === 'denied' || result.status === 'invalid'
    ? result.status
    : 'denied';
  const ok = result.ok === true && status === 'applied';
  const reason = result.reason && PANEL_LAYOUT_DENIAL_REASON_SET.has(result.reason)
    ? result.reason
    : undefined;
  const region = result.region === 'sidebar' || result.region === 'bottom'
    ? result.region
    : undefined;
  return {
    ok,
    status: ok ? 'applied' : status === 'invalid' ? 'invalid' : 'denied',
    actionType,
    ...(result.panelId !== undefined
      ? { panelId: boundedText(result.panelId, PANEL_LAYOUT_ID_MAX_CHARS) }
      : {}),
    ...(region ? { region } : {}),
    ...(typeof result.index === 'number' ? { index: Math.max(0, Math.floor(result.index)) } : {}),
    ...(typeof result.requestedCollapsed === 'boolean'
      ? { requestedCollapsed: result.requestedCollapsed }
      : {}),
    ...(typeof result.effectiveCollapsed === 'boolean'
      ? { effectiveCollapsed: result.effectiveCollapsed }
      : {}),
    ...(typeof result.requestedFullscreen === 'boolean'
      ? { requestedFullscreen: result.requestedFullscreen }
      : {}),
    ...(typeof result.effectiveFullscreen === 'boolean'
      ? { effectiveFullscreen: result.effectiveFullscreen }
      : {}),
    ...(ok ? { changed: result.changed === true } : { changed: false }),
    ...(result.unchanged === true ? { unchanged: true } : {}),
    ...(typeof result.persisted === 'boolean' ? { persisted: result.persisted } : {}),
    ...(!ok && reason ? { reason } : {}),
    message: boundedText(result.message, 160) || (ok ? 'Panel layout updated.' : 'Panel layout change denied.'),
  };
}

function boundDashboardTabList(
  snapshot: DashboardTabListSnapshot,
  cursor?: string,
): DashboardTabActionResult {
  const sourceTabs = Array.isArray(snapshot.tabs) ? snapshot.tabs : [];
  const tabs = sourceTabs.map((tab) => ({
    id: boundedText(tab?.id, 64),
    name: boundedText(tab?.name, DASHBOARD_TAB_NAME_MAX_LENGTH),
    active: tab?.active === true,
    canDelete: tab?.canDelete === true,
  })).filter((tab) => tab.id);
  const tabCount = Math.max(
    Math.max(0, Math.floor(boundedNumber(snapshot.tabCount)) || tabs.length),
    tabs.length,
  );
  const activeTabId = boundedText(snapshot.activeTabId, 64);
  const canCreate = snapshot.canCreate === true;
  const cap = snapshot.cap === null || typeof snapshot.cap === 'number' ? snapshot.cap : null;
  const createBlockReason = snapshot.createBlockReason
    ? boundedText(snapshot.createBlockReason, 32) as DashboardTabListSnapshot['createBlockReason']
    : undefined;

  let startIndex = 0;
  if (cursor !== undefined) {
    if (!isDashboardTabId(cursor)) {
      return boundDashboardTabMutation(mutationDenied(
        'list',
        'malformed_arguments',
        'cursor must be a stable dashboard tab ID from list_dashboard_tabs.',
      ));
    }
    startIndex = tabs.findIndex((tab) => tab.id === cursor);
    if (startIndex < 0) {
      return boundDashboardTabMutation(mutationDenied(
        'list',
        'tab_not_found',
        'That dashboard tab cursor is no longer available.',
      ));
    }
  }

  const buildPage = (
    pageTabs: typeof tabs,
    nextCursor: string | undefined,
  ): DashboardTabListSnapshot => ({
    activeTabId,
    tabs: pageTabs,
    tabCount,
    tabsTruncated: nextCursor !== undefined || snapshot.tabsTruncated === true,
    canCreate,
    cap,
    ...(createBlockReason ? { createBlockReason } : {}),
    ...(nextCursor ? { nextCursor: boundedText(nextCursor, 64) } : {}),
  });

  const remaining = tabs.slice(startIndex);
  const page: typeof tabs = [];
  for (let index = 0; index < remaining.length; index += 1) {
    const tab = remaining[index];
    if (!tab) continue;
    const candidate = [...page, tab];
    const following = remaining[index + 1];
    if (JSON.stringify(buildPage(candidate, following?.id)).length > TARGET_OUTPUT_CHARS) {
      break;
    }
    page.push(tab);
  }
  if (page.length === 0 && remaining[0]) page.push(remaining[0]);

  const consumed = startIndex + page.length;
  const nextCursor = consumed < tabs.length ? tabs[consumed]?.id : undefined;
  const result = buildPage(page, nextCursor);
  if (JSON.stringify(result).length > MAX_OUTPUT_CHARS) {
    throw new SafeWebMcpError('Dashboard tab list exceeded the safe output limit.');
  }
  return result;
}

function boundDashboardTabMutation(result: DashboardTabMutationResult): DashboardTabMutationResult {
  const bounded: DashboardTabMutationResult = {
    ok: result.ok === true,
    status: result.status,
    actionType: result.actionType,
    message: boundedText(result.message, 240),
    ...(result.reason ? { reason: boundedText(result.reason, 64) as DashboardTabMutationResult['reason'] } : {}),
    ...(result.tabId ? { tabId: boundedText(result.tabId, 64) } : {}),
    ...(result.name ? { name: boundedText(result.name, DASHBOARD_TAB_NAME_MAX_LENGTH) } : {}),
    ...(result.activeTabId ? { activeTabId: boundedText(result.activeTabId, 64) } : {}),
    ...(result.unchanged === true ? { unchanged: true } : {}),
    ...(result.alreadyExisted === true ? { alreadyExisted: true } : {}),
    ...(typeof result.persisted === 'boolean' ? { persisted: result.persisted } : {}),
    ...(typeof result.tabCount === 'number' ? { tabCount: Math.max(0, Math.floor(result.tabCount)) } : {}),
    ...(typeof result.canCreate === 'boolean' ? { canCreate: result.canCreate } : {}),
    ...(result.cap === null || typeof result.cap === 'number' ? { cap: result.cap } : {}),
    ...(result.lockReason ? { lockReason: boundedText(result.lockReason, 32) as DashboardTabMutationResult['lockReason'] } : {}),
  };
  if (JSON.stringify(bounded).length > MAX_OUTPUT_CHARS) {
    throw new SafeWebMcpError('Dashboard tab result exceeded the safe output limit.');
  }
  return bounded;
}

const EMPTY_NAV_CONTEXT: DashboardContextSnapshot = {
  variant: '',
  map: {
    view: '',
    center: null,
    zoom: 0,
    timeRange: '',
    enabledLayers: [],
  },
  panels: {
    mounted: [],
    enabled: [],
  },
};

async function currentNavigationContext(
  app: WebMcpAppBindings,
  options?: WebMcpExecutionOptions,
): Promise<DashboardContextSnapshot> {
  try {
    return await app.getDashboardContext(options);
  } catch {
    return EMPTY_NAV_CONTEXT;
  }
}

function boundDashboardNavigationResult(result: WebMcpNavigationResult): Record<string, unknown> {
  const envelope = {
    ok: result.ok === true,
    status: result.status,
    ...(result.destination ? { destination: boundedText(result.destination, 32) } : {}),
    ...(result.navigation ? { navigation: boundedText(result.navigation, 16) } : {}),
    ...(result.overlay ? { overlay: boundedText(result.overlay, 16) } : {}),
    ...(result.tab ? { tab: boundedText(result.tab, 32) } : {}),
    ...(result.reason ? { reason: boundedText(result.reason, 64) } : {}),
    message: boundedText(result.message, 240),
    context: {},
  };
  const envelopeChars = JSON.stringify(envelope).length;
  // `"context":{}` is already in the envelope; the empty object is 2 chars.
  const contextBudget = Math.max(0, NAVIGATION_MAX_OUTPUT_CHARS - envelopeChars + 2);
  const bounded = {
    ...envelope,
    context: boundDashboardContext(result.context ?? EMPTY_NAV_CONTEXT, contextBudget),
  };
  if (JSON.stringify(bounded).length > NAVIGATION_MAX_OUTPUT_CHARS) {
    throw new SafeWebMcpError('Dashboard navigation result exceeded the safe output limit.');
  }
  return bounded;
}

async function applyDashboardTabAction(
  action: DashboardTabAction,
  app: WebMcpAppBindings,
  options?: WebMcpExecutionOptions,
): Promise<DashboardTabActionResult> {
  const result = await app.applyDashboardTabAction(action, options);
  return isDashboardTabListSnapshot(result)
    ? boundDashboardTabList(result, action.type === 'list' ? action.cursor : undefined)
    : boundDashboardTabMutation(result);
}

function hasOnlyOwnKeys(
  value: Record<string, unknown>,
  allowedKeys: readonly string[],
): boolean {
  const allowed = new Set(allowedKeys);
  return Object.keys(value).every((key) => allowed.has(key));
}

type SwitchMonitorInput =
  | { ok: true; monitor: SiteVariant }
  | {
    ok: false;
    reason: 'malformed_arguments' | 'unknown_monitor';
    message: string;
  };

function validateSwitchMonitorInput(args: Record<string, unknown>): SwitchMonitorInput {
  if (!hasOnlyOwnKeys(args, ['monitor'])) {
    return {
      ok: false,
      reason: 'malformed_arguments',
      message: 'switch_monitor accepts only a monitor key.',
    };
  }
  const monitor = typeof args.monitor === 'string' ? args.monitor : '';
  if (!isSiteVariant(monitor)) {
    return {
      ok: false,
      reason: 'unknown_monitor',
      message: 'Unknown monitor.',
    };
  }
  return { ok: true, monitor };
}

async function applyDashboardAction(
  action: unknown,
  app: WebMcpAppBindings,
  options?: WebMcpExecutionOptions,
): Promise<Record<string, unknown>> {
  // Denied and invalid actions are expected, structured control outcomes—not
  // transport failures. Preserve the narrow applier result so agents can branch
  // on stable reasons and per-target statuses. Runtime/binding faults still
  // reject through withInvocationLogging's safe error boundary.
  return boundDashboardActionResult(await app.applyDashboardAction(action, options));
}

function boundPanelTabResult(result: PanelTabSelectionResult): Record<string, unknown> {
  return {
    ok: result.ok === true,
    status: result.status,
    panelId: boundedText(result.panelId, 96),
    requestedTab: boundedText(result.requestedTab, 48),
    ...(result.effectiveTab ? { effectiveTab: boundedText(result.effectiveTab, 48) } : {}),
    ...(result.reason ? { reason: boundedText(result.reason, 64) } : {}),
    message: boundedText(result.message, 240),
  };
}

export function createWebMcpToolExecutors(
  bindingsGate: WebMcpBindingsGate,
  trackEvent: WebMcpAnalytics,
): Record<WebMcpSpaToolName, LazyWebMcpExecutor> {
  let app: WebMcpAppBindings;
  const withBindings = (...[name, fn, track, hooks = {}]: Parameters<typeof withInvocationLogging>) => (
    withInvocationLogging(name, fn, track, {
      ...hooks,
      // Every binding-dependent hook and callback runs after this bounded wait.
      preflight: async (args, extra, bindingsWait) => {
        app = await (bindingsWait ?? bindingsGate.wait(extra?.signal));
        return hooks.preflight?.(args, extra);
      },
    })
  );
  return {
    [WEBMCP_SPA_TOOL.openCountryBrief]: withBindings(WEBMCP_SPA_TOOL.openCountryBrief, async (args, extra) => {
        const iso2 = typeof args.iso2 === 'string' ? args.iso2.toUpperCase() : '';
        if (!ISO2.test(iso2)) {
          throw new SafeWebMcpError(
            'iso2 must be an ISO 3166-1 alpha-2 code, such as "DE" or "IR".',
            'validation',
          );
        }
        const name = boundedText(app.resolveCountryName(iso2), 160) || iso2;
        const opened = await app.openCountryBriefByCode(iso2, name, extra);
        if (opened !== true) {
          throw new SafeWebMcpError(
            'The requested country brief did not become visible.',
            'unavailable',
          );
        }
        return `Opened intelligence brief for ${name} (${iso2}).`;
      }, trackEvent),
    [WEBMCP_SPA_TOOL.openSearch]: withBindings(WEBMCP_SPA_TOOL.openSearch, async (_args, extra) => {
        const opened = await app.openSearch(extra);
        if (opened !== true) {
          throw new SafeWebMcpError(
            'The search palette did not become visible.',
            'unavailable',
          );
        }
        return 'Opened search palette.';
      }, trackEvent),
    [WEBMCP_SPA_TOOL.getDashboardContext]: withBindings(WEBMCP_SPA_TOOL.getDashboardContext, async (_args, extra) => (
        boundDashboardContext(await app.getDashboardContext(extra))
      ), trackEvent),
    [WEBMCP_SPA_TOOL.listMapLayers]: withBindings(WEBMCP_SPA_TOOL.listMapLayers, async (args, extra) => {
        const { listMapLayerCatalog, parseMapLayerCatalogArgs } = await import('./webmcp-map-layer-catalog');
        const parsed = parseMapLayerCatalogArgs(args);
        if (!parsed.ok) return parsed;
        return listMapLayerCatalog(
          {
            ...await app.listMapLayerCatalog(extra),
            targetCancellationSupported: Boolean(extra?.signal),
          },
          parsed.query,
          { targetOutputChars: TARGET_OUTPUT_CHARS },
        );
      }, trackEvent),
    [WEBMCP_SPA_TOOL.listDashboardPanels]: withBindings(WEBMCP_SPA_TOOL.listDashboardPanels, async (args, extra) => {
        if (!hasOnlyOwnKeys(args, ['variant', 'category', 'enabled', 'available', 'cursor', 'limit'])) {
          throw new SafeWebMcpError(
            'list_dashboard_panels accepts only variant, category, enabled, available, cursor, and limit.',
            'validation',
          );
        }
        const query: DashboardPanelCatalogQuery = {};
        if (args.variant !== undefined) query.variant = args.variant as string;
        if (args.category !== undefined) query.category = args.category as string;
        if (args.enabled !== undefined) query.enabled = args.enabled as boolean;
        if (args.available !== undefined) query.available = args.available as boolean;
        if (args.cursor !== undefined) query.cursor = args.cursor as string;
        if (args.limit !== undefined) query.limit = args.limit as number;
        return boundDashboardPanelCatalog(await app.listDashboardPanels(query, extra));
      }, trackEvent, {
        successMetadata: (_args, value) => {
          const result = value as DashboardPanelCatalogPage;
          return {
            resultCount: result.panels.length,
            hasMore: result.hasMore === true,
          };
        },
      }),
    [WEBMCP_SPA_TOOL.switchMonitor]: withBindings(WEBMCP_SPA_TOOL.switchMonitor, async (args, extra) => {
        const input = validateSwitchMonitorInput(args);
        if (!input.ok) {
          throw new SafeWebMcpError('switch_monitor input preflight did not run.');
        }
        return boundDashboardNavigationResult(await app.switchMonitor(input.monitor, extra));
      }, trackEvent, {
        preflight: async (args, extra) => {
          const input = validateSwitchMonitorInput(args);
          if (input.ok) return undefined;
          return boundDashboardNavigationResult({
            ok: false,
            status: 'invalid',
            reason: input.reason,
            message: input.message,
            context: await currentNavigationContext(app, extra),
          });
        },
      }),
    [WEBMCP_SPA_TOOL.openSettings]: withBindings(WEBMCP_SPA_TOOL.openSettings, async (args, extra) => {
        if (!hasOnlyOwnKeys(args, [])) {
          return boundDashboardNavigationResult({
            ok: false,
            status: 'invalid',
            reason: 'malformed_arguments',
            message: 'open_settings does not accept arguments.',
            context: await currentNavigationContext(app, extra),
          });
        }
        return boundDashboardNavigationResult(await app.openSettings(extra));
      }, trackEvent),
    [WEBMCP_SPA_TOOL.openAlerts]: withBindings(WEBMCP_SPA_TOOL.openAlerts, async (args, extra) => {
        if (!hasOnlyOwnKeys(args, [])) {
          return boundDashboardNavigationResult({
            ok: false,
            status: 'invalid',
            reason: 'malformed_arguments',
            message: 'open_alerts does not accept arguments.',
            context: await currentNavigationContext(app, extra),
          });
        }
        return boundDashboardNavigationResult(await app.openAlerts(extra));
      }, trackEvent),
    [WEBMCP_SPA_TOOL.openDashboardPanel]: withBindings(WEBMCP_SPA_TOOL.openDashboardPanel, async (args, extra) => {
        if (!hasOnlyOwnKeys(args, ['panelId', 'tab'])) {
          return applyDashboardAction({ type: 'invalid_open_panel_arguments' }, app, extra);
        }
        if (args.tab != null && args.panelId !== 'commodities') {
          return boundDashboardActionResult({
            ok: false,
            status: 'invalid',
            reason: 'panel_unsupported',
            message: 'Panel tabs are supported only for the commodities panel.',
            targets: [],
          });
        }
        const opened = await applyDashboardAction({
          type: 'open_panel',
          panelId: args.panelId,
        }, app, extra);
        if (opened.ok !== true || args.tab == null) return opened;
        const selected = await app.selectPanelTab(
          typeof args.panelId === 'string' ? args.panelId : '',
          typeof args.tab === 'string' ? args.tab : '',
          extra,
        );
        const panelTab = boundPanelTabResult(selected);
        return selected.ok
          ? { ...opened, panelTab }
          : {
              ...opened,
              ok: false,
              status: selected.status,
              ...(selected.reason ? { reason: selected.reason } : {}),
              message: selected.message,
              panelTab,
            };
      }, trackEvent),
    [WEBMCP_SPA_TOOL.setPanelEnabled]: withBindings(WEBMCP_SPA_TOOL.setPanelEnabled, async (args, extra) => {
        if (!hasOnlyOwnKeys(args, ['panelId', 'enabled'])) {
          return boundSetPanelEnabledResult({
            ok: false,
            status: 'invalid',
            panelId: typeof args.panelId === 'string' ? args.panelId : '',
            requestedEnabled: args.enabled === true,
            effectiveEnabled: false,
            changed: false,
            reason: 'malformed_arguments',
            message: 'panelId must be a stable dashboard panel ID and enabled must be a boolean.',
          });
        }
        return boundSetPanelEnabledResult(
          await app.setPanelEnabled(args.panelId, args.enabled, extra),
        );
      }, trackEvent),
    [WEBMCP_SPA_TOOL.getPanelLayout]: withBindings(WEBMCP_SPA_TOOL.getPanelLayout, async (args, extra) => {
        if (!hasOnlyOwnKeys(args, ['cursor'])) {
          return boundPanelLayoutMutationResult({
            ok: false,
            status: 'invalid',
            actionType: 'move',
            reason: 'malformed_arguments',
            message: 'get_panel_layout accepts only an optional cursor.',
          });
        }
        if (args.cursor !== undefined && typeof args.cursor !== 'string') {
          return boundPanelLayoutMutationResult({
            ok: false,
            status: 'invalid',
            actionType: 'move',
            reason: 'malformed_arguments',
            message: 'cursor must be a stable panel ID from get_panel_layout.',
          });
        }
        const cursor = typeof args.cursor === 'string' ? args.cursor : undefined;
        return boundPanelLayoutSnapshot(await app.getPanelLayout(extra), cursor);
      }, trackEvent),
    [WEBMCP_SPA_TOOL.setPanelCollapsed]: withBindings(WEBMCP_SPA_TOOL.setPanelCollapsed, async (args, extra) => {
        if (!hasOnlyOwnKeys(args, ['panelId', 'collapsed'])) {
          return boundPanelLayoutMutationResult({
            ok: false,
            status: 'invalid',
            actionType: 'set_collapsed',
            reason: 'malformed_arguments',
            message: 'panelId must be a stable dashboard panel ID and collapsed must be a boolean.',
            panelId: typeof args.panelId === 'string' ? args.panelId : '',
            requestedCollapsed: args.collapsed === true,
            effectiveCollapsed: false,
            changed: false,
          });
        }
        return boundPanelLayoutMutationResult(
          await app.setPanelCollapsed(args.panelId, args.collapsed, extra),
        );
      }, trackEvent),
    [WEBMCP_SPA_TOOL.movePanel]: withBindings(WEBMCP_SPA_TOOL.movePanel, async (args, extra) => {
        if (!hasOnlyOwnKeys(args, ['panelId', 'region', 'index'])) {
          return boundPanelLayoutMutationResult({
            ok: false,
            status: 'invalid',
            actionType: 'move',
            reason: 'malformed_arguments',
            message: 'move_panel requires panelId, region, and index.',
            panelId: typeof args.panelId === 'string' ? args.panelId : '',
            changed: false,
          });
        }
        return boundPanelLayoutMutationResult(
          await app.movePanel(args.panelId, args.region, args.index, extra),
        );
      }, trackEvent),
    [WEBMCP_SPA_TOOL.setPanelFullscreen]: withBindings(WEBMCP_SPA_TOOL.setPanelFullscreen, async (args, extra) => {
        if (!hasOnlyOwnKeys(args, ['panelId', 'fullscreen'])) {
          return boundPanelLayoutMutationResult({
            ok: false,
            status: 'invalid',
            actionType: 'set_fullscreen',
            reason: 'malformed_arguments',
            message: 'panelId must be a stable dashboard panel ID and fullscreen must be a boolean.',
            panelId: typeof args.panelId === 'string' ? args.panelId : '',
            requestedFullscreen: args.fullscreen === true,
            effectiveFullscreen: false,
            changed: false,
          });
        }
        return boundPanelLayoutMutationResult(
          await app.setPanelFullscreen(args.panelId, args.fullscreen, extra),
        );
      }, trackEvent),
    [WEBMCP_SPA_TOOL.setMapView]: withBindings(WEBMCP_SPA_TOOL.setMapView, async (args, extra) => (
        applyDashboardAction({
          type: 'set_view',
          view: args.view,
          lat: args.lat,
          lon: args.lon,
          zoom: args.zoom,
        }, app, extra)
      ), trackEvent),
    [WEBMCP_SPA_TOOL.setMapLayers]: withBindings(WEBMCP_SPA_TOOL.setMapLayers, async (args, extra) => (
        applyDashboardAction({
          type: 'set_layers',
          layers: args.layers,
        }, app, extra)
      ), trackEvent),
    [WEBMCP_SPA_TOOL.setTimeRange]: withBindings(WEBMCP_SPA_TOOL.setTimeRange, async (args, extra) => (
        applyDashboardAction({
          type: 'set_time_range',
          timeRange: args.timeRange,
        }, app, extra)
      ), trackEvent),
    [WEBMCP_SPA_TOOL.focusCountry]: withBindings(WEBMCP_SPA_TOOL.focusCountry, async (args, extra) => {
        const iso2 = typeof args.iso2 === 'string' ? args.iso2.toUpperCase() : '';
        if (!ISO2.test(iso2)) {
          throw new SafeWebMcpError(
            'iso2 must be an ISO 3166-1 alpha-2 code, such as "DE" or "IR".',
            'validation',
          );
        }
        return applyDashboardAction({
          type: 'focus_country',
          iso2,
        }, app, extra);
      }, trackEvent),
    [WEBMCP_SPA_TOOL.setMapMode]: withBindings(WEBMCP_SPA_TOOL.setMapMode, async (args, extra) => (
        applyDashboardAction({
          type: 'set_map_mode',
          mode: args.mode,
        }, app, extra)
      ), trackEvent),
    [WEBMCP_SPA_TOOL.searchDashboard]: withBindings(WEBMCP_SPA_TOOL.searchDashboard, async (args, extra) => {
        if (!hasOnlyOwnKeys(args, ['query', 'scope', 'limit'])) {
          throw new SafeWebMcpError(
            'search_dashboard accepts only query, scope, and limit.',
            'validation',
          );
        }
        if (typeof args.query !== 'string') {
          throw new SafeWebMcpError('query must be a string.', 'validation');
        }
        if (args.query.length > MAX_SEARCH_QUERY_CHARS) {
          throw new SafeWebMcpError(
            `query must be at most ${MAX_SEARCH_QUERY_CHARS} characters.`,
            'validation',
          );
        }
        const query = args.query.trim();
        if (!query) throw new SafeWebMcpError('query must not be empty.', 'validation');

        const scope = args.scope === undefined ? 'all' : args.scope;
        if (typeof scope !== 'string' || !DASHBOARD_SEARCH_SCOPES.has(scope as DashboardSearchScope)) {
          throw new SafeWebMcpError(
            'scope must be one of: all, signals, map, panels, actions.',
            'validation',
          );
        }
        const limit = args.limit === undefined ? DEFAULT_SEARCH_RESULTS : args.limit;
        if (!Number.isInteger(limit) || Number(limit) < 1 || Number(limit) > MAX_SEARCH_RESULTS) {
          throw new SafeWebMcpError(
            `limit must be an integer from 1 to ${MAX_SEARCH_RESULTS}.`,
            'validation',
          );
        }

        return boundDashboardSearchResult(await app.searchDashboard(
          query,
          scope as DashboardSearchScope,
          Number(limit),
          extra,
        ));
      }, trackEvent, {
        successMetadata: (args, value) => {
          const result = value as DashboardSearchResponse;
          return {
            queryLength: typeof args.query === 'string' ? args.query.trim().length : 0,
            resultCount: result.resultCount,
            resultTypes: [...new Set(
              result.results.map((match) => searchResultTypeBucket(match.type)),
            )].sort(),
          };
        },
      }),
    [WEBMCP_SPA_TOOL.openSearchResult]: withBindings(WEBMCP_SPA_TOOL.openSearchResult, async (args, extra) => {
        if (!hasOnlyOwnKeys(args, ['resultKey'])) {
          return boundSearchOpenResult({
            ok: false,
            status: 'denied',
            reason: 'malformed_arguments',
          });
        }
        const resultKey = typeof args.resultKey === 'string' ? args.resultKey : '';
        if (!SEARCH_RESULT_KEY.test(resultKey)) {
          return boundSearchOpenResult({
            ok: false,
            status: 'denied',
            reason: 'malformed_arguments',
          });
        }
        return boundSearchOpenResult(await app.openSearchResult(resultKey, extra));
      }, trackEvent),
    [WEBMCP_SPA_TOOL.listDashboardTabs]: withBindings(WEBMCP_SPA_TOOL.listDashboardTabs, async (args, extra) => {
        if (!hasOnlyOwnKeys(args, ['cursor'])) {
          return boundDashboardTabMutation(mutationDenied(
            'list',
            'malformed_arguments',
            'list_dashboard_tabs accepts only an optional cursor.',
          ));
        }
        if (args.cursor !== undefined && typeof args.cursor !== 'string') {
          return boundDashboardTabMutation(mutationDenied(
            'list',
            'malformed_arguments',
            'cursor must be a stable dashboard tab ID from list_dashboard_tabs.',
          ));
        }
        const cursor = typeof args.cursor === 'string' ? args.cursor : undefined;
        return applyDashboardTabAction(
          cursor ? { type: 'list', cursor } : { type: 'list' },
          app,
          extra,
        );
      }, trackEvent),
    [WEBMCP_SPA_TOOL.selectDashboardTab]: withBindings(WEBMCP_SPA_TOOL.selectDashboardTab, async (args, extra) => {
        if (!hasOnlyOwnKeys(args, ['tabId'])) {
          return boundDashboardTabMutation(mutationDenied(
            'select',
            'malformed_arguments',
            'select_dashboard_tab accepts only tabId.',
          ));
        }
        return applyDashboardTabAction(
          { type: 'select', tabId: typeof args.tabId === 'string' ? args.tabId : '' },
          app,
          extra,
        );
      }, trackEvent),
    [WEBMCP_SPA_TOOL.createDashboardTab]: withBindings(WEBMCP_SPA_TOOL.createDashboardTab, async (args, extra) => {
        if (!hasOnlyOwnKeys(args, ['name'])) {
          return boundDashboardTabMutation(mutationDenied(
            'create',
            'malformed_arguments',
            'create_dashboard_tab accepts only an optional name.',
          ));
        }
        const name = args.name;
        if (name !== undefined && typeof name !== 'string') {
          return boundDashboardTabMutation(mutationDenied(
            'create',
            'invalid_name',
            `Tab names must be 1–${DASHBOARD_TAB_NAME_MAX_LENGTH} visible characters.`,
          ));
        }
        return applyDashboardTabAction({ type: 'create', name }, app, extra);
      }, trackEvent),
    [WEBMCP_SPA_TOOL.renameDashboardTab]: withBindings(WEBMCP_SPA_TOOL.renameDashboardTab, async (args, extra) => {
        if (!hasOnlyOwnKeys(args, ['tabId', 'name'])) {
          return boundDashboardTabMutation(mutationDenied(
            'rename',
            'malformed_arguments',
            'rename_dashboard_tab accepts only tabId and name.',
          ));
        }
        return applyDashboardTabAction(
          {
            type: 'rename',
            tabId: typeof args.tabId === 'string' ? args.tabId : '',
            name: typeof args.name === 'string' ? args.name : '',
          },
          app,
          extra,
        );
      }, trackEvent),
    [WEBMCP_SPA_TOOL.deleteDashboardTab]: withBindings(WEBMCP_SPA_TOOL.deleteDashboardTab, async (args, extra) => {
        if (!hasOnlyOwnKeys(args, ['tabId', 'confirm'])) {
          return boundDashboardTabMutation(mutationDenied(
            'delete',
            'malformed_arguments',
            'delete_dashboard_tab accepts only tabId and confirm.',
          ));
        }
        return applyDashboardTabAction(
          {
            type: 'delete',
            tabId: typeof args.tabId === 'string' ? args.tabId : '',
            confirm: args.confirm === true,
          },
          app,
          extra,
        );
      }, trackEvent),
    [WEBMCP_SPA_TOOL.listMissionPresets]: withBindings(WEBMCP_SPA_TOOL.listMissionPresets, async (args, extra) => {
        if (!hasOnlyOwnKeys(args, ['available'])) {
          throw new SafeWebMcpError(
            'list_mission_presets accepts only available.',
            'validation',
          );
        }
        const query: MissionPresetCatalogQuery = {};
        if (args.available !== undefined) query.available = args.available as boolean;
        return boundMissionPresetCatalog(await app.listMissionPresets(query, extra));
      }, trackEvent, {
        successMetadata: (_args, value) => {
          const result = value as MissionPresetCatalogResult;
          return { resultCount: result.presets.length };
        },
      }),
    [WEBMCP_SPA_TOOL.applyMissionPreset]: withBindings(WEBMCP_SPA_TOOL.applyMissionPreset, async (args, extra) => {
        if (!hasOnlyOwnKeys(args, ['presetId'])) {
          return boundApplyMissionPresetResult({
            ok: false,
            status: 'invalid',
            reason: 'malformed_arguments',
            message: 'presetId must be a stable bundled mission preset ID.',
          });
        }
        return boundApplyMissionPresetResult(
          await app.applyMissionPreset(args.presetId, extra),
        );
      }, trackEvent),
    [WEBMCP_SPA_TOOL.openMissionPicker]: withBindings(WEBMCP_SPA_TOOL.openMissionPicker, async (args, extra) => {
        if (!hasOnlyOwnKeys(args, [])) {
          return boundDashboardNavigationResult({
            ok: false,
            status: 'invalid',
            reason: 'malformed_arguments',
            message: 'open_mission_picker does not accept arguments.',
            context: await currentNavigationContext(app, extra),
          });
        }
        return boundDashboardNavigationResult(await app.openMissionPicker(extra));
      }, trackEvent),
    [WEBMCP_SPA_TOOL.listFollowedCountries]: withBindings(WEBMCP_SPA_TOOL.listFollowedCountries, async (args, extra) => {
        if (!hasOnlyOwnKeys(args, [])) {
          throw new SafeWebMcpError(
            'list_followed_countries does not accept arguments.',
            'validation',
          );
        }
        return boundFollowedCountryList(await app.listFollowedCountries(extra));
      }, trackEvent, {
        successMetadata: (_args, value) => ({
          resultCount: (value as FollowedCountryListResult).countries.length,
        }),
      }),
    [WEBMCP_SPA_TOOL.setCountryFollowed]: withBindings(WEBMCP_SPA_TOOL.setCountryFollowed, async (args, extra) => {
        if (!hasOnlyOwnKeys(args, ['iso2', 'followed'])) {
          return boundFollowedCountryMutation({
            ok: false,
            status: 'invalid',
            reason: 'malformed_arguments',
            message: 'set_country_followed accepts only iso2 and followed.',
          });
        }
        return boundFollowedCountryMutation(
          await app.setCountryFollowed(args.iso2, args.followed, extra),
        );
      }, trackEvent),
    [WEBMCP_SPA_TOOL.getAccessContext]: withBindings(WEBMCP_SPA_TOOL.getAccessContext, async (_args, extra) => (
        boundWebMcpAccessContext(await app.getAccessContext(extra), Boolean(extra?.signal))
      ), trackEvent),
    [WEBMCP_SPA_TOOL.openSignIn]: withBindings(WEBMCP_SPA_TOOL.openSignIn, async (args, extra) => {
        if (!hasOnlyOwnKeys(args, [])) {
          throw new SafeWebMcpError(
            'open_sign_in does not accept credentials or other arguments.',
            'validation',
          );
        }
        return boundOpenSignInResult(await app.openSignIn(extra));
      }, trackEvent),
    [WEBMCP_SPA_TOOL.openInvestigation]: withBindings(WEBMCP_SPA_TOOL.openInvestigation, async (args, extra) => {
        if (!hasOnlyOwnKeys(args, ['investigation_id'])) {
          return {
            ok: false,
            status: 'invalid',
            reason: 'malformed_arguments',
            message: 'open_investigation accepts only investigation_id.',
          };
        }
        if (!app.openInvestigation) {
          return {
            ok: false,
            status: 'denied',
            reason: 'unavailable',
            message: 'Investigation War Room is unavailable in this view.',
          };
        }
        return await app.openInvestigation(args.investigation_id, extra);
      }, trackEvent),
    [WEBMCP_SPA_TOOL.pinInvestigationPanel]: withBindings(WEBMCP_SPA_TOOL.pinInvestigationPanel, async (args, extra) => {
        if (!hasOnlyOwnKeys(args, ['investigation_id', 'pinned', 'confirmed'])) {
          return {
            ok: false,
            status: 'invalid',
            reason: 'malformed_arguments',
            message: 'pin_investigation_panel accepts only investigation_id, pinned, and confirmed.',
          };
        }
        if (args.confirmed !== true) {
          return {
            ok: false,
            status: 'confirmation_required',
            reason: 'user_confirmation_required',
            message: 'Confirm with the user and pass confirmed: true before pinning or unpinning an investigation.',
          };
        }
        if (!app.pinInvestigationPanel) {
          return {
            ok: false,
            status: 'denied',
            reason: 'unavailable',
            message: 'Investigation pinning is unavailable in this view.',
          };
        }
        return await app.pinInvestigationPanel(args.investigation_id, args.pinned, args.confirmed, extra);
      }, trackEvent),
    [WEBMCP_SPA_TOOL.setInvestigationTripwireSubscription]: withBindings(WEBMCP_SPA_TOOL.setInvestigationTripwireSubscription, async (args, extra) => {
        if (!hasOnlyOwnKeys(args, ['investigation_id', 'subscribed', 'confirmed'])) {
          return {
            ok: false,
            status: 'invalid',
            reason: 'malformed_arguments',
            message: 'set_investigation_tripwire accepts only investigation_id, subscribed, and confirmed.',
          };
        }
        if (args.confirmed !== true) {
          return {
            ok: false,
            status: 'confirmation_required',
            reason: 'user_confirmation_required',
            message: 'Confirm with the user and pass confirmed: true before changing tripwire alert subscriptions.',
          };
        }
        if (!app.setInvestigationTripwireSubscription) {
          return {
            ok: false,
            status: 'denied',
            reason: 'unavailable',
            message: 'Tripwire subscriptions are unavailable in this view.',
          };
        }
        return await app.setInvestigationTripwireSubscription(args.investigation_id, args.subscribed, args.confirmed, extra);
      }, trackEvent),
    [WEBMCP_SPA_TOOL.voteInvestigation]: withBindings(WEBMCP_SPA_TOOL.voteInvestigation, async (args, extra) => {
        if (!hasOnlyOwnKeys(args, ['investigation_id', 'verdict', 'reason_code', 'confirmed'])) {
          return {
            ok: false,
            status: 'invalid',
            reason: 'malformed_arguments',
            message: 'vote_investigation accepts only investigation_id, verdict, reason_code, and confirmed.',
          };
        }
        if (args.confirmed !== true) {
          return {
            ok: false,
            status: 'confirmation_required',
            reason: 'user_confirmation_required',
            message: 'Confirm with the user and pass confirmed: true before voting on an investigation.',
          };
        }
        if (!app.voteInvestigation) {
          return {
            ok: false,
            status: 'denied',
            reason: 'unavailable',
            message: 'Investigation voting is unavailable in this view.',
          };
        }
        return await app.voteInvestigation(args.investigation_id, args.verdict, args.confirmed, args.reason_code, extra);
      }, trackEvent),
  };
}

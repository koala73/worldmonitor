import { SITE_VARIANT } from '@/config/variant';
import { normalizeExclusiveChoropleths } from '@/components/resilience-choropleth-utils';
import {
  getAllowedLayerKeys,
  isLayerEntitled,
  isLayerExecutable,
  LAYER_REGISTRY,
  type RendererKind,
  type MapVariant,
} from '@/config/map-layer-definitions';
import {
  ALL_MAP_LAYERS_RUNTIME_AVAILABLE,
  resolveMapLayerRuntimeUnavailableReason,
  type MapLayerRuntimeAvailability,
} from '@/services/map-layer-runtime-availability';
import type { AppContext } from './app-context';
import type { MapLayers, PanelConfig } from '@/types';
import {
  isDashboardControlAction,
  parseAgentBusAction,
  type AgentBusAction,
  type DashboardControlAction,
  type DashboardControlActionType,
  type AnalystUndoOutcome,
} from '../../shared/agent-bus-actions';
import { isCountryGeometryLoaded, preloadCountryGeometry } from '@/services/country-geometry';
import { getCountryMapFocus, type CountryMapFocus } from './country-map-focus';
import { applyVisibleMapDimension } from './map-dimension-control';
import type { SettingsSectionId } from '@/config/settings-sections';
import { WEB_APP_ORIGIN } from '@/config/web-origin';
import { openExternalUrl, type ExternalNavOutcome } from '@/services/external-navigation';
import type { SetPanelEnabledResult } from '@/config/panel-enablement';
import { getActiveInvestigationSnapshot, getInvestigationOpenRequestCount } from '@/services/investigation-state';
import type { DashboardBillingIntent } from '../../shared/agent-bus-contract';

export type AgentBusApplyStatus = 'applied' | 'denied' | 'invalid' | 'skipped';

export interface AgentBusApplyTargetResult {
  target: string;
  status: AgentBusApplyStatus;
  reason?: string;
}

export interface AgentBusActionViewState {
  timeRange?: string;
  iso2?: string;
  mode?: string;
  renderer?: string;
  lat?: number;
  lon?: number;
  zoom?: number;
}

export interface AgentBusActionCompatibility {
  adjusted: boolean;
  layers?: Array<{
    layer: string;
    from: boolean;
    to: boolean;
    reason: string;
  }>;
}

export interface AgentBusApplyResult {
  ok: boolean;
  status: AgentBusApplyStatus;
  actionType?: DashboardControlActionType;
  label?: string;
  reason?: string;
  message: string;
  targets: AgentBusApplyTargetResult[];
  viewportActionToken?: number;
  requested?: AgentBusActionViewState;
  effective?: AgentBusActionViewState;
  compatibility?: AgentBusActionCompatibility;
}

export type PanelRevealResult =
  | { peeked?: boolean; restore?: () => void }
  | (() => void)
  | void;

export interface AgentBusApplierOptions {
  getPanelConfig?: (panelId: string) => PanelConfig;
  isPanelAllowed?: (panelId: string, config: PanelConfig) => boolean;
  hasPremiumAccess?: () => boolean;
  getRenderer?: (ctx: AppContext) => RendererKind;
  getVariant?: () => MapVariant;
  applyViewChange?: (
    action: Extract<AgentBusAction, { type: 'set_view' }>,
    source: 'programmatic',
  ) => void;
  applyLayerChange?: (layer: keyof MapLayers, enabled: boolean, source: 'programmatic') => void;
  getMapLayerRuntimeAvailability?: () => MapLayerRuntimeAvailability;
  getCountryMapFocus?: (iso2: string) => CountryMapFocus | null;
  isCountryGeometryLoaded?: () => boolean;
  loadCountryGeometry?: () => Promise<unknown>;
  lookupInvestigation?: (investigationId: string) => Promise<InvestigationLookup>;
  requireMapModePersistence?: boolean;
  setPanelEnabled?: (
    panelId: string,
    enabled: boolean,
  ) => SetPanelEnabledResult | Promise<SetPanelEnabledResult>;
  waitForPanelLive?: (panelId: string) => Promise<unknown>;
  openSettings?: (section?: SettingsSectionId) => boolean | void | Promise<boolean | void>;
  closeSettings?: () => void;
  /** Opens a web-app page outside the desktop WebView. Defaults to openExternalUrl. */
  openExternalUrl?: (url: string) => Promise<ExternalNavOutcome>;
  openBilling?: (intent?: DashboardBillingIntent) => boolean | void | Promise<boolean | void>;
  getActiveTabId?: () => string | null;
  getActiveInvestigation?: () => { investigationId: string; transient: boolean } | null;
  exitInvestigationOverlay?: () => void;
  syncUrlStateNow?: () => void;
  /** focus_country only: runs after geometry loads, right before the camera moves, so Undo snapshots the camera it replaces. */
  onBeforeViewportChange?: () => void;
  /** Called right before scrolling a panel into view so floating overlays (e.g. WM Analyst) can move out of the way. */
  onRevealPanel?: (element: HTMLElement, panelId: string) => PanelRevealResult;
  /** Called after a map action applies so a full-screen mobile overlay can peek and show the live map. */
  onRevealMap?: () => (() => void) | void;
}

export type InvestigationLookup = 'found' | 'missing' | 'unknown';

export interface AnalystActionApplyResult extends AgentBusApplyResult {
  undo?: () => Promise<AnalystUndoOutcome>;
}

interface UndoPlan {
  /** False while the user is on a different tab from the action's; unlike isCurrent, this can become true again. */
  isOnActionTab?: () => boolean;
  isCurrent: () => boolean;
  restore: () => boolean | Promise<boolean>;
}

const DEFAULT_LAYER_RESULT: AgentBusApplyTargetResult[] = [];
const MAP_VARIANTS = new Set<MapVariant>(['full', 'tech', 'finance', 'happy', 'commodity', 'energy']);

function denied(
  message: string,
  reason: string,
  targets = DEFAULT_LAYER_RESULT,
  action?: DashboardControlAction,
  extras: Pick<AgentBusApplyResult, 'requested' | 'effective' | 'compatibility'> = {},
): AgentBusApplyResult {
  return {
    ok: false,
    status: 'denied',
    actionType: action?.type,
    label: action?.label,
    reason,
    message,
    targets,
    ...extras,
  };
}

function invalid(issues: string[]): AgentBusApplyResult {
  return {
    ok: false,
    status: 'invalid',
    reason: 'invalid_action',
    message: issues.join('; ') || 'Invalid dashboard action.',
    targets: [],
  };
}

function applied(
  action: DashboardControlAction,
  message: string,
  targets: AgentBusApplyTargetResult[],
  extras: Pick<AgentBusApplyResult, 'requested' | 'effective' | 'compatibility' | 'viewportActionToken'> = {},
): AgentBusApplyResult {
  return {
    ok: true,
    status: 'applied',
    actionType: action.type,
    label: action.label,
    message,
    targets,
    ...extras,
  };
}

function defaultPanelAllowed(panelId: string, config: PanelConfig): boolean {
  void panelId;
  return !config.premium;
}

function getPanelConfig(
  panelId: string,
  options: AgentBusApplierOptions,
  fallback?: PanelConfig,
): PanelConfig {
  return options.getPanelConfig?.(panelId) ?? fallback ?? { name: panelId, enabled: true };
}

function isPanelAllowed(panelId: string, config: PanelConfig, options: AgentBusApplierOptions): boolean {
  // User-created widget and MCP panels are dynamic, so they have no canonical
  // ALL_PANELS entry carrying premium metadata. Enforce their product rule here
  // instead of trusting persisted config, which can predate or be tampered
  // around the free-tier clamp.
  if ((panelId.startsWith('cw-') || panelId.startsWith('mcp-')) && !premiumAccess(options)) {
    return false;
  }
  return options.isPanelAllowed?.(panelId, config) ?? defaultPanelAllowed(panelId, config);
}

function premiumAccess(options: AgentBusApplierOptions): boolean {
  return options.hasPremiumAccess?.() ?? false;
}

function currentRendererKind(ctx: AppContext, options: AgentBusApplierOptions): RendererKind {
  if (options.getRenderer) return options.getRenderer(ctx);
  if (ctx.map?.isGlobeMode?.()) return 'globe';
  return ctx.map?.isDeckGLActive?.() ? 'deck' : 'svg';
}

function currentMapVariant(options: AgentBusApplierOptions): MapVariant {
  if (options.getVariant) return options.getVariant();
  return MAP_VARIANTS.has(SITE_VARIANT as MapVariant) ? SITE_VARIANT as MapVariant : 'full';
}

function isMapLayerKey(key: string): key is keyof MapLayers {
  return Object.prototype.hasOwnProperty.call(LAYER_REGISTRY, key);
}

interface ScrollSnapshot {
  windowY: number | null;
  containers: Array<{
    el: { scrollTop: number; scrollTo?: (opts: ScrollToOptions) => void };
    scrollTop: number;
  }>;
}

function captureScrollPositions(targetEl: unknown): ScrollSnapshot {
  const windowY = typeof window !== 'undefined' && typeof window.scrollY === 'number'
    ? window.scrollY
    : null;
  const containers: ScrollSnapshot['containers'] = [];
  let parent = (targetEl as { parentElement?: unknown } | null | undefined)?.parentElement ?? null;
  while (parent && typeof parent === 'object') {
    const node = parent as {
      scrollTop?: number;
      scrollHeight?: number;
      clientHeight?: number;
      parentElement?: unknown;
      scrollTo?: (opts: ScrollToOptions) => void;
    };
    const top = typeof node.scrollTop === 'number' ? node.scrollTop : 0;
    const scrollableBySize = typeof node.scrollHeight === 'number'
      && typeof node.clientHeight === 'number'
      && node.scrollHeight > node.clientHeight;
    let scrollableByStyle = false;
    if (!scrollableBySize && typeof getComputedStyle === 'function' && typeof Element !== 'undefined' && parent instanceof Element) {
      const overflowY = getComputedStyle(parent).overflowY;
      scrollableByStyle = overflowY === 'auto' || overflowY === 'scroll';
    }
    if (scrollableBySize || scrollableByStyle || top > 0) {
      containers.push({
        el: node as { scrollTop: number; scrollTo?: (opts: ScrollToOptions) => void },
        scrollTop: top,
      });
    }
    parent = node.parentElement ?? null;
  }
  return { windowY, containers };
}

function restoreScrollPositions(snapshot: ScrollSnapshot | null): void {
  if (!snapshot) return;
  for (const { el, scrollTop } of snapshot.containers) {
    if (typeof el.scrollTo === 'function') {
      el.scrollTo({ top: scrollTop, behavior: 'smooth' });
    } else {
      el.scrollTop = scrollTop;
    }
  }
  if (snapshot.windowY !== null && typeof window !== 'undefined' && typeof window.scrollTo === 'function') {
    window.scrollTo({ top: snapshot.windowY, behavior: 'smooth' });
  }
}

function normalizePanelReveal(result: PanelRevealResult): { peeked: boolean; restore?: () => void } {
  if (typeof result === 'function') return { peeked: false, restore: result };
  if (result && typeof result === 'object') {
    return { peeked: Boolean(result.peeked), restore: result.restore };
  }
  return { peeked: false };
}

function revealPanelElement(
  element: HTMLElement,
  panelId: string,
  options: AgentBusApplierOptions,
): void {
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
    window.dispatchEvent(new CustomEvent('wm:reveal-panel', { detail: { panelId } }));
  }
  const { peeked } = normalizePanelReveal(options.onRevealPanel?.(element, panelId));
  if (typeof element.scrollIntoView === 'function') {
    element.scrollIntoView({ behavior: 'smooth', block: peeked ? 'start' : 'center' });
  }
}

function applyOpenPanel(ctx: AppContext, action: Extract<AgentBusAction, { type: 'open_panel' }>, options: AgentBusApplierOptions): AgentBusApplyResult {
  const hasSavedConfig = Object.prototype.hasOwnProperty.call(ctx.panelSettings, action.panelId);
  const savedConfig = hasSavedConfig ? ctx.panelSettings[action.panelId] : undefined;
  if (savedConfig && savedConfig.enabled !== true) {
    return denied(`Panel is disabled: ${savedConfig.name || action.panelId}.`, 'panel_disabled', [
      { target: action.panelId, status: 'denied', reason: 'panel_disabled' },
    ], action);
  }

  const panel = ctx.panels[action.panelId];
  if (!panel) {
    return denied(`Panel is not available: ${action.panelId}.`, 'panel_not_live', [], action);
  }

  const effectiveConfig = getPanelConfig(action.panelId, options, savedConfig);
  const config = savedConfig ?? effectiveConfig;
  if (config.enabled !== true) {
    return denied(`Panel is disabled: ${config.name || action.panelId}.`, 'panel_disabled', [
      { target: action.panelId, status: 'denied', reason: 'panel_disabled' },
    ], action);
  }
  if (!isPanelAllowed(action.panelId, effectiveConfig, options)) {
    return denied(`Panel is not available on this plan: ${config.name || action.panelId}.`, 'panel_not_entitled', [
      { target: action.panelId, status: 'denied', reason: 'panel_not_entitled' },
    ], action);
  }

  panel.show();
  revealPanelElement(panel.getElement(), action.panelId, options);
  return applied(action, `Opened ${config.name || action.panelId}.`, [
    { target: action.panelId, status: 'applied' },
  ]);
}

function applySetView(
  ctx: AppContext,
  action: Extract<AgentBusAction, { type: 'set_view' }>,
  options: AgentBusApplierOptions,
): AgentBusApplyResult {
  if (!ctx.map) {
    return denied('Map is not available.', 'map_unavailable', [], action);
  }

  if (action.lat != null && action.lon != null) {
    const viewportActionToken = ctx.map.setCenter(action.lat, action.lon, action.zoom);
    options.applyViewChange?.(action, 'programmatic');
    return { ...applied(action, 'Moved the map.', [
      { target: `${action.lat},${action.lon}`, status: 'applied' },
    ]), viewportActionToken };
  }

  if (action.view) {
    const viewportActionToken = ctx.map.setView(action.view, action.zoom);
    options.applyViewChange?.(action, 'programmatic');
    return { ...applied(action, `Moved the map to ${action.view}.`, [
      { target: action.view, status: 'applied' },
    ]), viewportActionToken };
  }

  return invalid(['set_view requires either a named view or a lat/lon pair']);
}

function applySetLayers(ctx: AppContext, action: Extract<AgentBusAction, { type: 'set_layers' }>, options: AgentBusApplierOptions): AgentBusApplyResult {
  if (!ctx.map) {
    return denied('Map is not available.', 'map_unavailable', [], action);
  }

  const allowed = getAllowedLayerKeys(currentMapVariant(options));
  const kind = currentRendererKind(ctx, options);
  const isDeckGLActive = Boolean(ctx.map.isDeckGLActive?.());
  const isPremium = premiumAccess(options);
  const runtimeAvailability = options.getMapLayerRuntimeAvailability?.()
    ?? ALL_MAP_LAYERS_RUNTIME_AVAILABLE;
  const nextLayers = { ...ctx.mapLayers };
  const targets: AgentBusApplyTargetResult[] = [];
  let changed = false;

  for (const [rawKey, enabled] of Object.entries(action.layers)) {
    if (!isMapLayerKey(rawKey)) {
      targets.push({ target: rawKey, status: 'denied', reason: 'unknown_layer' });
      continue;
    }
    const runtimeReason = resolveMapLayerRuntimeUnavailableReason(
      rawKey,
      Object.prototype.hasOwnProperty.call(ctx.mapLayers, rawKey),
      runtimeAvailability,
    );
    if (runtimeReason) {
      targets.push({ target: rawKey, status: 'denied', reason: runtimeReason });
      continue;
    }
    if (!allowed.has(rawKey)) {
      targets.push({ target: rawKey, status: 'denied', reason: 'variant_disallowed' });
      continue;
    }

    if (enabled && !isLayerEntitled(rawKey, isPremium)) {
      targets.push({ target: rawKey, status: 'denied', reason: 'layer_not_entitled' });
      continue;
    }
    if (enabled && rawKey === 'resilienceScore' && !isDeckGLActive) {
      targets.push({ target: rawKey, status: 'denied', reason: 'layer_not_executable' });
      continue;
    }
    if (enabled && !isLayerExecutable(rawKey, kind)) {
      targets.push({ target: rawKey, status: 'denied', reason: 'layer_not_executable' });
      continue;
    }

    nextLayers[rawKey] = enabled;
    targets.push({ target: rawKey, status: 'applied' });
    changed = true;
  }

  if (!changed) {
    return denied('No requested layers can be applied.', 'no_allowed_layers', targets, action);
  }

  const normalized = normalizeExclusiveChoropleths(nextLayers, ctx.mapLayers);
  for (const target of targets) {
    if (target.status !== 'applied' || !isMapLayerKey(target.target)) continue;
    const requested = action.layers[target.target];
    if (typeof requested === 'boolean' && normalized[target.target] !== requested) {
      target.status = 'denied';
      target.reason = 'exclusive_layer_conflict';
    }
  }
  if (!targets.some((target) => target.status === 'applied')) {
    return denied('No requested layers can be applied.', 'no_allowed_layers', targets, action);
  }
  const changedLayers = (Object.keys(normalized) as Array<keyof MapLayers>)
    .filter((layer) => (normalized[layer] === true) !== (ctx.mapLayers[layer] === true));
  if (changedLayers.length === 0) {
    return applied(action, 'Map layers already match.', targets);
  }
  if (!options.applyLayerChange) {
    return denied(
      'Layer controls are unavailable.',
      'layer_change_unavailable',
      targets.map((target) => target.status === 'applied'
        ? { ...target, status: 'denied', reason: 'layer_change_unavailable' }
        : target),
      action,
    );
  }

  ctx.mapLayers = normalized;
  ctx.map.setLayers(normalized);
  for (const layer of changedLayers) {
    options.applyLayerChange(layer, normalized[layer] === true, 'programmatic');
  }
  return applied(action, 'Updated map layers.', targets);
}

function applySetTimeRange(
  ctx: AppContext,
  action: Extract<AgentBusAction, { type: 'set_time_range' }>,
): AgentBusApplyResult {
  if (!ctx.map) {
    return denied('Map is not available.', 'map_unavailable', [], action);
  }

  ctx.map.setTimeRange(action.timeRange);
  const effective = ctx.map.getTimeRange?.() ?? action.timeRange;
  return applied(action, `Set the map time range to ${effective}.`, [
    { target: effective, status: 'applied' },
  ], {
    requested: { timeRange: action.timeRange },
    effective: { timeRange: effective },
    compatibility: { adjusted: effective !== action.timeRange },
  });
}

async function applyFocusCountry(
  ctx: AppContext,
  action: Extract<AgentBusAction, { type: 'focus_country' }>,
  options: AgentBusApplierOptions,
): Promise<AgentBusApplyResult> {
  if (!ctx.map) {
    return denied('Map is not available.', 'map_unavailable', [], action);
  }

  const resolveFocus = options.getCountryMapFocus ?? getCountryMapFocus;
  const geometryLoaded = options.isCountryGeometryLoaded
    ?? (options.getCountryMapFocus ? () => true : isCountryGeometryLoaded);
  const loadGeometry = options.loadCountryGeometry
    ?? (options.isCountryGeometryLoaded || options.getCountryMapFocus ? null : preloadCountryGeometry);
  if (!geometryLoaded() && loadGeometry) {
    await loadGeometry().catch(() => undefined);
    if (!ctx.map) return denied('Map is not available.', 'map_unavailable', [], action);
  }
  if (!geometryLoaded()) {
    return denied(
      'Country geometry is not available yet.',
      'geometry_unavailable',
      [{ target: action.iso2, status: 'denied', reason: 'geometry_unavailable' }],
      action,
      {
        requested: { iso2: action.iso2 },
        compatibility: { adjusted: false },
      },
    );
  }
  const focus = resolveFocus(action.iso2);
  if (!focus) {
    return denied(`Unknown country code: ${action.iso2}.`, 'unknown_country', [
      { target: action.iso2, status: 'denied', reason: 'unknown_country' },
    ], action, {
      requested: { iso2: action.iso2 },
      compatibility: { adjusted: false },
    });
  }

  options.onBeforeViewportChange?.();
  ctx.map.setView('global');
  const viewportActionToken = ctx.map.setCenter(focus.lat, focus.lon, focus.zoom);
  return applied(action, `Focused the map on ${focus.iso2}.`, [
    { target: focus.iso2, status: 'applied' },
  ], {
    viewportActionToken,
    requested: { iso2: action.iso2 },
    effective: {
      iso2: focus.iso2,
      lat: focus.lat,
      lon: focus.lon,
      zoom: focus.zoom,
    },
    compatibility: { adjusted: false },
  });
}

async function applySetMapMode(
  ctx: AppContext,
  action: Extract<AgentBusAction, { type: 'set_map_mode' }>,
  options: AgentBusApplierOptions,
): Promise<AgentBusApplyResult> {
  if (!ctx.map) {
    return denied('Map is not available.', 'map_unavailable', [], action);
  }

  const result = await applyVisibleMapDimension(ctx, action.mode, {
    requirePersistence: options.requireMapModePersistence,
  });
  const compatibility = {
    adjusted: result.adjustedLayers.length > 0 || result.fellBack,
    ...(result.adjustedLayers.length > 0 ? { layers: result.adjustedLayers } : {}),
  };
  if (options.requireMapModePersistence && !result.persisted) {
    return denied(
      'Map mode change could not be saved.',
      'persist_failed',
      [{ target: result.effective, status: 'denied', reason: 'persist_failed' }],
      action,
      {
        requested: { mode: result.requested },
        effective: { mode: result.effective, renderer: result.renderer },
        compatibility,
      },
    );
  }
  if (result.rendererFailed) {
    return denied(
      'The map renderer could not load.',
      'map_unavailable',
      [{ target: result.requested, status: 'denied', reason: 'map_unavailable' }],
      action,
      {
        requested: { mode: result.requested },
        effective: { mode: result.effective, renderer: result.renderer },
        compatibility,
      },
    );
  }
  if (result.fellBack) {
    return denied(
      'Globe startup fell back to the 2D map.',
      'globe_unavailable',
      [{ target: result.effective, status: 'denied', reason: 'globe_unavailable' }],
      action,
      {
        requested: { mode: result.requested },
        effective: { mode: result.effective, renderer: result.renderer },
        compatibility,
      },
    );
  }
  return applied(action, result.alreadyActive
    ? `Map mode is already ${result.effective}.`
    : `Set the map mode to ${result.effective}.`, [
    { target: result.effective, status: 'applied' },
  ], {
    requested: { mode: result.requested },
    effective: { mode: result.effective, renderer: result.renderer },
    compatibility,
  });
}

async function applyEnablePanel(
  ctx: AppContext,
  action: Extract<AgentBusAction, { type: 'enable_panel' }>,
  options: AgentBusApplierOptions,
): Promise<AgentBusApplyResult> {
  if (ctx.isDestroyed) {
    return denied('Dashboard is no longer available.', 'app_destroyed', [], action);
  }
  if (!options.setPanelEnabled) {
    return denied('Panel enablement controls are unavailable.', 'panel_enable_unavailable', [
      { target: action.panelId, status: 'denied', reason: 'panel_enable_unavailable' },
    ], action);
  }

  const originatingTabId = options.getActiveTabId?.() ?? null;
  const enableResult = await options.setPanelEnabled(action.panelId, true);
  if (!enableResult.ok) {
    return denied(
      enableResult.message || `Could not enable panel: ${action.panelId}.`,
      enableResult.reason || 'panel_enable_denied',
      [{ target: action.panelId, status: 'denied', reason: enableResult.reason || 'panel_enable_denied' }],
      action,
    );
  }

  let didOpen = false;
  if (action.openAfter !== false) {
    if (options.waitForPanelLive) {
      try {
        await options.waitForPanelLive(action.panelId);
      } catch {
        // Panel was persisted enabled; report enablement accurately without claiming it opened.
      }
    }
    const stillOnOriginatingTab = originatingTabId === null
      || !options.getActiveTabId
      || options.getActiveTabId() === originatingTabId;
    const stillEnabled = ctx.panelSettings[action.panelId]?.enabled === true;
    const panel = (!ctx.isDestroyed && stillOnOriginatingTab && stillEnabled)
      ? ctx.panels[action.panelId]
      : undefined;
    if (panel) {
      panel.show();
      revealPanelElement(panel.getElement(), action.panelId, options);
      didOpen = true;
    }
  }

  const panelName = ctx.panelSettings[action.panelId]?.name
    || options.getPanelConfig?.(action.panelId)?.name
    || action.panelId;
  return applied(
    action,
    didOpen ? `Enabled and opened ${panelName}.` : `Enabled ${panelName}.`,
    [{ target: action.panelId, status: 'applied' }],
  );
}

function isWebOnlySettings(ctx: AppContext, section: SettingsSectionId | undefined): boolean {
  return section === 'notifications' && ctx.isDesktopApp;
}

async function applyOpenSettings(
  ctx: AppContext,
  action: Extract<AgentBusAction, { type: 'open_settings' }>,
  options: AgentBusApplierOptions,
): Promise<AgentBusApplyResult> {
  if (ctx.isDestroyed) {
    return denied('Dashboard is no longer available.', 'app_destroyed', [], action);
  }
  if (isWebOnlySettings(ctx, action.section)) {
    // The desktop app has no Notifications section (settings-sections.ts), so
    // the button opens it on the web app, which reads ?settings=notifications.
    const outcome = await (options.openExternalUrl ?? openExternalUrl)(`${WEB_APP_ORIGIN}/dashboard?settings=notifications`);
    if (outcome === 'failed') {
      return denied('Notification settings could not be opened on the web.', 'settings_unavailable', [], action);
    }
    return applied(action, 'Opened Notification settings on the web.', [{ target: 'notifications', status: 'applied' }]);
  }
  const opener = options.openSettings
    ?? (ctx.unifiedSettings ? (section?: SettingsSectionId) => ctx.unifiedSettings?.open(section) : undefined);
  if (!opener) {
    return denied('Settings are not available on this dashboard.', 'settings_unavailable', [], action);
  }
  const opened = await opener(action.section);
  if (opened === false) {
    return denied('Settings could not be opened.', 'settings_unavailable', [], action);
  }
  const target = action.section ?? 'settings';
  return applied(
    action,
    action.section ? `Opened ${action.section} settings.` : 'Opened Settings.',
    [{ target, status: 'applied' }],
  );
}

async function applyOpenBilling(
  ctx: AppContext,
  action: Extract<AgentBusAction, { type: 'open_billing' }>,
  options: AgentBusApplierOptions,
): Promise<AgentBusApplyResult> {
  if (ctx.isDestroyed) {
    return denied('Dashboard is no longer available.', 'app_destroyed', [], action);
  }
  const opener = options.openBilling
    ?? (ctx.unifiedSettings ? () => ctx.unifiedSettings?.open('account') : undefined);
  if (!opener) {
    return denied('Account & Plans settings are not available on this dashboard.', 'billing_unavailable', [], action);
  }
  const opened = await opener(action.intent);
  if (opened === false) {
    return denied('Account & Plans could not be opened.', 'billing_unavailable', [], action);
  }
  return applied(
    action,
    action.intent === 'manage' ? 'Opened Account & Billing.' : 'Opened Account & Plans.',
    [{ target: action.intent ?? 'upgrade', status: 'applied' }],
  );
}

export function applyAgentBusAction(
  ctx: AppContext,
  input: unknown,
  options: AgentBusApplierOptions = {},
): AgentBusApplyResult | Promise<AgentBusApplyResult> {
  const parsed = parseAgentBusAction(input);
  if (!parsed.ok) return invalid(parsed.issues);
  if (!isDashboardControlAction(parsed.action)) {
    return {
      ok: false,
      status: 'skipped',
      actionType: undefined,
      label: parsed.action.label,
      reason: 'not_dashboard_control',
      message: 'Action is handled outside the dashboard control applier.',
      targets: [],
    };
  }

  switch (parsed.action.type) {
    case 'open_panel':
      return applyOpenPanel(ctx, parsed.action, options);
    case 'enable_panel':
      return applyEnablePanel(ctx, parsed.action, options);
    case 'set_view':
      return applySetView(ctx, parsed.action, options);
    case 'set_layers':
      return applySetLayers(ctx, parsed.action, options);
    case 'set_time_range':
      return applySetTimeRange(ctx, parsed.action);
    case 'focus_country':
      return applyFocusCountry(ctx, parsed.action, options);
    case 'set_map_mode':
      return applySetMapMode(ctx, parsed.action, options);
    case 'open_settings':
      return applyOpenSettings(ctx, parsed.action, options);
    case 'open_billing':
      return applyOpenBilling(ctx, parsed.action, options);
    case 'open_investigation':
      return applyOpenInvestigation(ctx, parsed.action, options);
  }
}

type InvestigationDetailFetcher = (
  investigationId: string,
) => Promise<{ investigation?: unknown; unavailable?: boolean }>;

const fetchInvestigationDetailLazily: InvestigationDetailFetcher = async (investigationId) => {
  const { fetchInvestigationDetail } = await import('@/services/investigations');
  return fetchInvestigationDetail(investigationId);
};

/** Only a read that succeeded and found nothing is `missing`; an unavailable or failed read is `unknown`. */
export async function lookupInvestigationById(
  investigationId: string,
  fetchDetail: InvestigationDetailFetcher = fetchInvestigationDetailLazily,
): Promise<InvestigationLookup> {
  try {
    const res = await fetchDetail(investigationId);
    if (res.investigation) return 'found';
    return res.unavailable ? 'unknown' : 'missing';
  } catch {
    return 'unknown';
  }
}

let latestInvestigationRequest = 0;

async function applyOpenInvestigation(
  ctx: AppContext,
  action: Extract<AgentBusAction, { type: 'open_investigation' }>,
  options: AgentBusApplierOptions,
): Promise<AgentBusApplyResult> {
  const label = action.label ?? `Open ${action.investigationId}`;
  const request = ++latestInvestigationRequest;
  const opensBefore = getInvestigationOpenRequestCount();
  const overlayBefore = ctx.activeInvestigationOverlayId;
  const lookup = await (options.lookupInvestigation ?? ((id: string) => lookupInvestigationById(id)))(action.investigationId);
  if (ctx.isDestroyed) {
    return denied('Dashboard is no longer available.', 'app_destroyed', [], { ...action, label });
  }
  const overtaken = request !== latestInvestigationRequest
    || getInvestigationOpenRequestCount() !== opensBefore
    || ctx.activeInvestigationOverlayId !== overlayBefore;
  if (overtaken) {
    return denied(
      'A newer investigation was opened while this one was loading.',
      'superseded',
      [{ target: action.investigationId, status: 'denied', reason: 'superseded' }],
      { ...action, label },
    );
  }
  if (lookup === 'missing') {
    return denied(
      `Investigation ${action.investigationId} was not found.`,
      'investigation_not_found',
      [{ target: action.investigationId, status: 'denied', reason: 'investigation_not_found' }],
      { ...action, label },
    );
  }
  window.dispatchEvent(new CustomEvent('wm:open-investigation', {
    detail: { investigationId: action.investigationId, transient: true },
  }));
  return applied({ ...action, label }, `Opened investigation ${action.investigationId} in War Room.`, [
    { target: action.investigationId, status: 'applied' },
  ]);
}

function isSameCenter(
  a: { lat: number; lon: number } | null,
  b: { lat: number; lon: number } | null,
): boolean {
  if (!a || !b) return a === b;
  return Math.abs(a.lat - b.lat) < 1e-4 && Math.abs(a.lon - b.lon) < 1e-4;
}

function isSameLatitude(
  a: { lat: number; lon: number } | null,
  b: { lat: number; lon: number } | null,
): boolean {
  if (!a || !b) return a === b;
  return Math.abs(a.lat - b.lat) < 1e-4;
}

function isSameZoom(a: number | undefined, b: number | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  return Math.abs(a - b) < 1e-4;
}

/**
 * Execute a WM Analyst dashboard action and attach a deterministic Undo
 * callback that restores the pre-action dashboard snapshot when reversible.
 * Keeps `applyAgentBusAction` plain JSON-serializable for WebMCP callers.
 */
export async function applyAnalystActionWithUndo(
  ctx: AppContext,
  input: unknown,
  options: AgentBusApplierOptions = {},
): Promise<AnalystActionApplyResult> {
  const parsed = parseAgentBusAction(input);
  if (!parsed.ok) return invalid(parsed.issues);
  const action = parsed.action;

  const readActiveInvestigation = () => (options.getActiveInvestigation
    ? options.getActiveInvestigation()
    : (ctx.activeInvestigationOverlayId
      ? { investigationId: ctx.activeInvestigationOverlayId, transient: true }
      : getActiveInvestigationSnapshot()));

  // Capture pre-action snapshots before mutating view or workspace state.
  let prevMapView: string | undefined;
  let prevMapZoom: number | undefined;
  let prevMapCenter: { lat: number; lon: number } | null = null;
  let prevTimeRange: string | undefined;
  let prevMapMode: '2d' | '3d' | undefined;
  let prevResilienceScore = false;
  let prevLayers: Record<string, boolean> | null = null;
  let prevScroll: ScrollSnapshot | null = null;
  let prevPanelHidden = false;
  let prevPanelEnabled = false;
  let prevPanelTabId: string | null = null;
  let prevInvestigation: { investigationId: string; transient: boolean } | null = null;
  let restorePanelPlacement: (() => void) | undefined;

  const captureViewport = () => {
    const state = ctx.map?.getState?.();
    prevMapView = state?.view;
    prevMapZoom = state?.zoom;
    prevMapCenter = ctx.map?.getCenter?.() ?? null;
  };

  if ((action.type === 'set_view' || action.type === 'focus_country') && ctx.map) {
    captureViewport();
  } else if (action.type === 'set_time_range' && ctx.map) {
    prevTimeRange = ctx.map.getTimeRange?.();
  } else if (action.type === 'set_map_mode' && ctx.map) {
    prevMapMode = ctx.map.isGlobeMode?.() ? '3d' : '2d';
    prevMapZoom = ctx.map.getState?.()?.zoom;
    prevMapCenter = ctx.map.getCenter?.() ?? null;
    prevResilienceScore = ctx.mapLayers?.resilienceScore === true;
  } else if (action.type === 'set_layers' && ctx.mapLayers) {
    prevLayers = {};
    const snapshotKeys = new Set(Object.keys(action.layers));
    // Exclusive choropleth normalization can disable the paired choropleth layer.
    if (snapshotKeys.has('resilienceScore') || snapshotKeys.has('ciiChoropleth')) {
      snapshotKeys.add('ciiChoropleth');
      snapshotKeys.add('resilienceScore');
    }
    for (const key of snapshotKeys) {
      if (isMapLayerKey(key)) {
        prevLayers[key] = ctx.mapLayers[key] === true;
      }
    }
  } else if (action.type === 'open_panel') {
    const panel = ctx.panels[action.panelId];
    const el = panel?.getElement?.();
    prevScroll = captureScrollPositions(el);
    prevPanelHidden = Boolean(el && (el.classList?.contains('hidden') || el.style?.display === 'none'));
  } else if (action.type === 'enable_panel') {
    prevPanelEnabled = ctx.panelSettings[action.panelId]?.enabled === true;
    prevPanelTabId = options.getActiveTabId?.() ?? null;
  } else if (action.type === 'open_investigation') {
    const active = readActiveInvestigation();
    if (active) {
      prevInvestigation = {
        investigationId: active.investigationId,
        transient: active.transient,
      };
    }
  }

  // enable_panel can create the panel element during apply, so its scroll
  // snapshot is taken here, right before revealPanelElement scrolls it into view.
  const wrappedRevealPanel = options.onRevealPanel || action.type === 'enable_panel'
    ? (element: HTMLElement, panelId: string): PanelRevealResult => {
        if (action.type === 'enable_panel' && !prevScroll) prevScroll = captureScrollPositions(element);
        const revealed = normalizePanelReveal(options.onRevealPanel?.(element, panelId));
        if (revealed.restore) restorePanelPlacement = revealed.restore;
        return revealed;
      }
    : undefined;

  const effectiveOptions: AgentBusApplierOptions = {
    ...options,
    ...(wrappedRevealPanel ? { onRevealPanel: wrappedRevealPanel } : {}),
    ...(action.type === 'focus_country' ? { onBeforeViewportChange: captureViewport } : {}),
  };

  const result = await applyAgentBusAction(ctx, action, effectiveOptions);
  if (!result.ok) return result;

  let restoreMapPlacement: (() => void) | undefined;
  if (
    action.type === 'set_view'
    || action.type === 'focus_country'
    || action.type === 'set_time_range'
    || action.type === 'set_layers'
    || action.type === 'set_map_mode'
  ) {
    const restore = options.onRevealMap?.();
    if (typeof restore === 'function') restoreMapPlacement = restore;
  }

  const isFiniteCenter = (c: { lat: number; lon: number } | null): c is { lat: number; lon: number } =>
    c !== null && Number.isFinite(c.lat) && Number.isFinite(c.lon);
  const alwaysCurrent = () => true;
  let plan: UndoPlan | undefined;

  if ((action.type === 'set_view' || action.type === 'focus_country') && ctx.map) {
    const view = prevMapView;
    const zoom = prevMapZoom;
    const center = isFiniteCenter(prevMapCenter) ? prevMapCenter : null;
    const token = result.viewportActionToken;
    const authority = ctx.map.getViewportAuthorityToken?.();
    const surfaceGestures = ctx.map.getMapSurfaceGestureToken?.();
    const readCamera = () => ({ center: ctx.map?.getCenter?.() ?? null, zoom: ctx.map?.getState?.()?.zoom });
    // The globe animates the move and reports the live camera, so re-read once the move has landed.
    let appliedCamera = readCamera();
    if (token !== undefined && ctx.map.whenViewportSettled) {
      ctx.map.whenViewportSettled(token).then(() => { appliedCamera = readCamera(); }, () => undefined);
    }
    // A click on an in-map control (time range, layer toggle) bumps authority without moving the camera.
    const cameraUnmoved = () => {
      const now = readCamera();
      if (!isSameZoom(now.zoom, appliedCamera.zoom)) return false;
      // Idle globe auto-rotation spins longitude only; a drag across the globe can move longitude alone.
      if (ctx.map?.isGlobeMode?.() && ctx.map.getMapSurfaceGestureToken?.() === surfaceGestures) {
        return isSameLatitude(now.center, appliedCamera.center);
      }
      return isSameCenter(now.center, appliedCamera.center);
    };
    if (view || center) {
      plan = {
        isCurrent: () => (token === undefined || (ctx.map?.isViewportActionCurrent?.(token) ?? true))
          && (ctx.map?.getViewportAuthorityToken?.() === authority || cameraUnmoved()),
        restore: () => {
          if (!ctx.map) return false;
          if (view) {
            ctx.map.setView(view as never, zoom);
          }
          if (center) {
            ctx.map.setCenter(center.lat, center.lon, zoom);
          }
          options.syncUrlStateNow?.();
          return true;
        },
      };
    }
  } else if (action.type === 'set_time_range' && prevTimeRange && ctx.map) {
    const timeRange = prevTimeRange;
    const appliedRange = ctx.map.getTimeRange?.();
    plan = {
      isCurrent: () => ctx.map?.getTimeRange?.() === appliedRange,
      restore: () => {
        if (!ctx.map) return false;
        ctx.map.setTimeRange(timeRange as never);
        options.syncUrlStateNow?.();
        return true;
      },
    };
  } else if (action.type === 'open_panel') {
    const panelId = action.panelId;
    const scrollSnapshot = prevScroll;
    const wasHidden = prevPanelHidden;
    plan = {
      isCurrent: alwaysCurrent,
      restore: () => {
        const panel = ctx.panels[panelId];
        if (wasHidden && panel && typeof panel.hide === 'function') {
          panel.hide();
        }
        restoreScrollPositions(scrollSnapshot);
        return true;
      },
    };
  } else if (action.type === 'enable_panel' && !prevPanelEnabled && options.setPanelEnabled) {
    const panelId = action.panelId;
    const setEnabled = options.setPanelEnabled;
    const enabledOnTabId = prevPanelTabId;
    const getActiveTabId = options.getActiveTabId;
    const scrollSnapshot = prevScroll;
    plan = {
      isOnActionTab: () => enabledOnTabId === null || !getActiveTabId || getActiveTabId() === enabledOnTabId,
      isCurrent: alwaysCurrent,
      restore: async () => {
        if (!(await setEnabled(panelId, false)).ok) return false;
        restoreScrollPositions(scrollSnapshot);
        return true;
      },
    };
  } else if (action.type === 'open_settings' && !isWebOnlySettings(ctx, action.section)) {
    const closeSettings = options.closeSettings
      ?? (ctx.unifiedSettings ? () => ctx.unifiedSettings?.close() : undefined);
    if (closeSettings) {
      plan = {
        isCurrent: alwaysCurrent,
        restore: () => {
          closeSettings();
          return true;
        },
      };
    }
  } else if (action.type === 'set_layers' && prevLayers && Object.keys(prevLayers).length > 0) {
    const entries = Object.entries(prevLayers);
    const appliedLayers = entries.map(([key]) => [key, ctx.mapLayers[key as keyof MapLayers] === true] as const);
    plan = {
      isCurrent: () => appliedLayers.every(([key, on]) => (ctx.mapLayers[key as keyof MapLayers] === true) === on),
      restore: async () => {
        for (let i = 0; i < entries.length; i += 10) {
          const chunk = Object.fromEntries(entries.slice(i, i + 10));
          const res = await applyAgentBusAction(ctx, { type: 'set_layers', layers: chunk }, options);
          if (!res.ok) return false;
        }
        return true;
      },
    };
  } else if (action.type === 'set_map_mode' && prevMapMode) {
    const modeToRestore = prevMapMode;
    const restoreResilienceScore = prevResilienceScore;
    const center = isFiniteCenter(prevMapCenter) ? prevMapCenter : null;
    const zoom = prevMapZoom;
    const appliedGlobe = ctx.map?.isGlobeMode?.() === true;
    const authority = ctx.map?.getViewportAuthorityToken?.();
    const viewportAction = ctx.map?.getViewportActionToken?.();
    const cameraUntouched = () => ctx.map?.getViewportAuthorityToken?.() === authority
      && ctx.map?.getViewportActionToken?.() === viewportAction;
    plan = {
      isCurrent: () => (ctx.map?.isGlobeMode?.() === true) === appliedGlobe,
      restore: async () => {
        const res = await applyAgentBusAction(ctx, { type: 'set_map_mode', mode: modeToRestore }, options);
        if (!res.ok) return false;
        if (restoreResilienceScore && modeToRestore === '2d' && ctx.map?.isDeckGLActive?.()) {
          await applyAgentBusAction(ctx, { type: 'set_layers', layers: { resilienceScore: true } }, options);
        }
        if (center && ctx.map && cameraUntouched()) {
          ctx.map.setCenter(center.lat, center.lon, zoom, { instant: true });
          options.syncUrlStateNow?.();
        }
        return true;
      },
    };
  } else if (action.type === 'open_investigation') {
    const prior = prevInvestigation;
    const exitOverlay = options.exitInvestigationOverlay;
    const isCurrent = () => readActiveInvestigation()?.investigationId === action.investigationId;
    if (prior) {
      plan = {
        isCurrent,
        restore: () => {
          if (!prior.transient) {
            exitOverlay?.();
          }
          window.dispatchEvent(new CustomEvent('wm:open-investigation', {
            detail: { investigationId: prior.investigationId, transient: prior.transient },
          }));
          return true;
        },
      };
    } else if (exitOverlay) {
      plan = {
        isCurrent,
        restore: () => {
          exitOverlay();
          return true;
        },
      };
    }
  }

  if (!plan) return result;
  const undoPlan = plan;
  const restoreHudPlacement = restorePanelPlacement ?? restoreMapPlacement;
  const undo = async (): Promise<AnalystUndoOutcome> => {
    if (ctx.isDestroyed) return 'failed';
    if (undoPlan.isOnActionTab && !undoPlan.isOnActionTab()) return 'wrong_tab';
    if (!undoPlan.isCurrent()) return 'superseded';
    const restored = await undoPlan.restore();
    if (!restored) return 'failed';
    restoreHudPlacement?.();
    return 'undone';
  };
  return { ...result, undo };
}

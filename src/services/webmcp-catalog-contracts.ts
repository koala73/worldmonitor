/**
 * Dependency-free contract constants, error classes, and tiny runtime guards
 * shared between the synchronous WebMCP tool registration surface (`webmcp.ts`)
 * and the heavier catalog/action implementations (`webmcp-panel-catalog.ts`,
 * `webmcp-map-layer-catalog.ts`, `webmcp-mission-preset-catalog.ts`,
 * `dashboard-tab-actions.ts`, `panel-layout-actions.ts`).
 *
 * Keeping these in a light leaf stops `src/main.ts` from pulling `panels.ts`,
 * `tab-store.ts`, `map-layer-definitions.ts`, `mission-presets.ts`, and
 * `entitlements.ts` into the initial HTML-preloaded dashboard payload.
 */

import { PANEL_CATEGORY_KEYS } from '@/config/panel-category-keys';
import { DASHBOARD_PANEL_ACTION_ID_PATTERN } from '../../shared/agent-bus-contract';
import { DASHBOARD_TAB_ID_PATTERN, DASHBOARD_TAB_NAME_MAX_LENGTH } from '../../shared/dashboard-tab-sync';
import { parseMissionPresetId, type MissionPresetId } from '../../shared/mission-domain';
import type { ExportGateLockReason } from './gates/export-resolver';

// --- Panel catalog contract ---

export const DASHBOARD_PANEL_CATALOG_DEFAULT_LIMIT = 6;
export const DASHBOARD_PANEL_CATALOG_MAX_LIMIT = 8;
export const DASHBOARD_PANEL_CATALOG_OUTPUT_TARGET_CHARS = 1_400;
export const DASHBOARD_PANEL_ID_MAX_CHARS = 96;
export const DASHBOARD_PANEL_LABEL_MAX_CHARS = 80;
export const DASHBOARD_PANEL_CATEGORY_MAX_CHARS = 64;
export const DASHBOARD_PANEL_ID_PATTERN = DASHBOARD_PANEL_ACTION_ID_PATTERN;
export const DASHBOARD_PANEL_CATALOG_CATEGORY_KEYS = Object.freeze([
  ...PANEL_CATEGORY_KEYS,
  'other',
]);

export type DashboardPanelUnavailableReason =
  | 'panel_not_entitled'
  | 'panel_disabled'
  | 'panel_not_live';

export type DashboardPanelCatalogErrorReason =
  | 'malformed_arguments'
  | 'invalid_variant'
  | 'invalid_category'
  | 'invalid_cursor'
  | 'invalid_limit';

export interface DashboardPanelCatalogItem {
  id: string;
  label: string;
  category: string;
  variants: readonly string[];
  enabled: boolean;
  mounted: boolean;
  entitled: boolean;
  available: boolean;
  unavailableReason?: DashboardPanelUnavailableReason;
}

export interface DashboardPanelCatalogQuery {
  variant?: string;
  category?: string;
  enabled?: boolean;
  available?: boolean;
  cursor?: string;
  limit?: number;
}

export interface DashboardPanelCatalogPage {
  variant: string;
  total: number;
  hasMore: boolean;
  nextCursor: string | null;
  panels: DashboardPanelCatalogItem[];
}

export class DashboardPanelCatalogError extends Error {
  public readonly reason: DashboardPanelCatalogErrorReason;

  public constructor(reason: DashboardPanelCatalogErrorReason, message: string) {
    super(message);
    this.name = 'DashboardPanelCatalogError';
    this.reason = reason;
  }
}

// --- Map layer catalog contract ---

export const WEBMCP_MAP_LAYER_MONITORS = [
  'world',
  'tech',
  'finance',
  'commodity',
  'energy',
  'happy',
] as const;
export type WebMcpMapLayerMonitor = (typeof WEBMCP_MAP_LAYER_MONITORS)[number];

export const WEBMCP_MAP_LAYER_RENDERERS = ['2d', '3d'] as const;
export type WebMcpMapLayerRenderer = (typeof WEBMCP_MAP_LAYER_RENDERERS)[number];

export const WEBMCP_MAP_LAYER_STATES = ['enabled', 'available'] as const;
export type WebMcpMapLayerState = (typeof WEBMCP_MAP_LAYER_STATES)[number];

export const DEFAULT_MAP_LAYER_PAGE_SIZE = 6;
export const MAX_MAP_LAYER_PAGE_SIZE = 8;
export const MAP_LAYER_LABEL_MAX_CHARS = 48;

// --- Dashboard tab actions contract ---

export { DASHBOARD_TAB_ID_PATTERN, DASHBOARD_TAB_NAME_MAX_LENGTH };
export const DASHBOARD_TAB_ID_RE = new RegExp(DASHBOARD_TAB_ID_PATTERN);

export function isDashboardTabId(value: unknown): value is string {
  return typeof value === 'string' && DASHBOARD_TAB_ID_RE.test(value);
}

export type DashboardTabActionType = 'list' | 'select' | 'create' | 'rename' | 'delete';

export type DashboardTabDenialReason =
  | 'malformed_arguments'
  | 'invalid_name'
  | 'tab_not_found'
  | 'tab_cap'
  | 'last_tab'
  | 'confirmation_required'
  | 'tabs_unavailable'
  | 'persist_failed'
  | 'app_destroyed';

export type DashboardTabAction =
  | { type: 'list'; cursor?: string }
  | { type: 'select'; tabId: string }
  | { type: 'create'; name?: string }
  | { type: 'rename'; tabId: string; name: string }
  | { type: 'delete'; tabId: string; confirm: boolean };

export interface DashboardTabDescriptor {
  id: string;
  name: string;
  active: boolean;
  canDelete: boolean;
}

export interface DashboardTabListSnapshot {
  activeTabId: string;
  tabs: DashboardTabDescriptor[];
  tabCount: number;
  tabsTruncated: boolean;
  /** Inclusive start tab id for the next page when `tabsTruncated` is true. */
  nextCursor?: string;
  canCreate: boolean;
  cap: number | null;
  createBlockReason?: ExportGateLockReason;
}

export interface DashboardTabMutationResult {
  ok: boolean;
  status: 'applied' | 'denied' | 'invalid';
  actionType: Exclude<DashboardTabActionType, 'list'> | 'list';
  reason?: DashboardTabDenialReason;
  message: string;
  tabId?: string;
  name?: string;
  activeTabId?: string;
  unchanged?: boolean;
  alreadyExisted?: boolean;
  persisted?: boolean;
  tabCount?: number;
  canCreate?: boolean;
  cap?: number | null;
  lockReason?: ExportGateLockReason;
}

export type DashboardTabActionResult = DashboardTabListSnapshot | DashboardTabMutationResult;

export function isDashboardTabListSnapshot(
  value: DashboardTabActionResult,
): value is DashboardTabListSnapshot {
  return 'tabs' in value && Array.isArray(value.tabs) && !('actionType' in value);
}

export function mutationDenied(
  actionType: DashboardTabMutationResult['actionType'],
  reason: DashboardTabDenialReason,
  message: string,
  extra: Partial<DashboardTabMutationResult> = {},
): DashboardTabMutationResult {
  return {
    ok: false,
    status: reason === 'malformed_arguments' || reason === 'invalid_name' ? 'invalid' : 'denied',
    actionType,
    reason,
    message,
    ...extra,
  };
}

// --- Mission preset catalog contract ---

export const MISSION_PRESET_UNAVAILABLE_REASONS = [
  'preset_incompatible',
  'preset_not_entitled',
  'target_cancellation_unsupported',
] as const;

export const MISSION_PRESET_APPLY_DENY_REASONS = [
  'malformed_arguments',
  'unknown_preset',
  'preset_incompatible',
  'preset_not_entitled',
  'app_destroyed',
  'apply_failed',
] as const;

export type MissionPresetUnavailableReason =
  (typeof MISSION_PRESET_UNAVAILABLE_REASONS)[number];

export type MissionPresetApplyDenyReason =
  (typeof MISSION_PRESET_APPLY_DENY_REASONS)[number];

export class MissionPresetCatalogError extends Error {
  public constructor(
    public readonly reason: 'malformed_arguments' | 'invalid_variant',
    message: string,
  ) {
    super(message);
    this.name = 'MissionPresetCatalogError';
  }
}

export function isMissionPresetId(value: unknown): value is MissionPresetId {
  return parseMissionPresetId(value) !== null;
}

// --- Panel layout actions contract ---

export const PANEL_LAYOUT_REGIONS = ['sidebar', 'bottom'] as const;
export type PanelLayoutRegion = (typeof PANEL_LAYOUT_REGIONS)[number];

export const PANEL_LAYOUT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9@_-]*$/;
export const PANEL_LAYOUT_ID_MAX_CHARS = 96;

export const PANEL_LAYOUT_DENIAL_REASONS = [
  'malformed_arguments',
  'panel_not_found',
  'panel_not_mounted',
  'region_unavailable',
  'invalid_region',
  'invalid_index',
  'collapse_unsupported',
  'fullscreen_unsupported',
  'panel_fixed',
  'persist_failed',
  'layout_unavailable',
  'app_destroyed',
] as const;

export type PanelLayoutDenialReason = (typeof PANEL_LAYOUT_DENIAL_REASONS)[number];

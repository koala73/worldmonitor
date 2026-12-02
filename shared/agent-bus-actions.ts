import * as z from 'zod';
import {
  DASHBOARD_BILLING_INTENTS,
  DASHBOARD_COUNTRY_CODE_PATTERN,
  DASHBOARD_MAP_MAX_LATITUDE,
  DASHBOARD_MAP_MODES,
  DASHBOARD_MAP_VIEWS,
  DASHBOARD_SETTINGS_SECTIONS,
  DASHBOARD_TIME_RANGES,
  DASHBOARD_LAYER_ACTION_TARGET_ID_PATTERN,
  DASHBOARD_PANEL_ACTION_ID_PATTERN,
  MAX_LAYER_ACTION_TARGET_ID_LENGTH,
  MAX_LAYER_ACTION_TARGETS,
} from './agent-bus-contract';

export const AGENT_BUS_ACTION_TYPES = [
  'suggest-widget',
  'open_panel',
  'enable_panel',
  'set_view',
  'set_layers',
  'set_time_range',
  'focus_country',
  'set_map_mode',
  'open_settings',
  'open_billing',
  'open_investigation',
  'pin_investigation',
] as const;

const INVESTIGATION_ID_RE = /^[a-z0-9][a-z0-9_-]{2,127}$/;

const labelSchema = z.string().trim().min(1).max(96).optional();
const reasonSchema = z.string().trim().min(1).max(240).optional();
const mapViewSchema = z.enum(DASHBOARD_MAP_VIEWS);
const settingsSectionSchema = z.enum(DASHBOARD_SETTINGS_SECTIONS);
const billingIntentSchema = z.enum(DASHBOARD_BILLING_INTENTS);
const panelIdSchema = z.string().trim().min(1).max(96).regex(new RegExp(DASHBOARD_PANEL_ACTION_ID_PATTERN));
const layerActionTargetIdSchema = z.string()
  .min(1)
  .max(MAX_LAYER_ACTION_TARGET_ID_LENGTH)
  .regex(new RegExp(DASHBOARD_LAYER_ACTION_TARGET_ID_PATTERN));

export const suggestWidgetActionSchema = z.object({
  type: z.literal('suggest-widget'),
  label: labelSchema.default('Create chart widget'),
  prefill: z.string().trim().min(1).max(500),
}).strict();

export const openPanelActionSchema = z.object({
  type: z.literal('open_panel'),
  label: labelSchema,
  panelId: panelIdSchema,
  reason: reasonSchema,
}).strict();

export const enablePanelActionSchema = z.object({
  type: z.literal('enable_panel'),
  label: labelSchema,
  panelId: panelIdSchema,
  openAfter: z.boolean().optional().default(true),
  reason: reasonSchema,
}).strict();

export const setViewActionSchema = z.object({
  type: z.literal('set_view'),
  label: labelSchema,
  view: mapViewSchema.optional(),
  lat: z.number().finite()
    .min(-DASHBOARD_MAP_MAX_LATITUDE)
    .max(DASHBOARD_MAP_MAX_LATITUDE)
    .optional(),
  lon: z.number().finite().min(-180).max(180).optional(),
  zoom: z.number().finite().min(1).max(10).optional(),
  reason: reasonSchema,
}).strict().superRefine((action, ctx) => {
  const hasNamedView = action.view != null;
  const hasAnyCoordinate = action.lat != null || action.lon != null;
  const hasCoordinatePair = action.lat != null && action.lon != null;
  if (hasNamedView && hasAnyCoordinate) {
    ctx.addIssue({
      code: 'custom',
      message: 'set_view accepts either a named view or a lat/lon pair, not both',
      path: ['view'],
    });
    return;
  }
  if (!hasNamedView && !hasCoordinatePair) {
    ctx.addIssue({
      code: 'custom',
      message: 'set_view requires either a named view or a lat/lon pair',
      path: ['view'],
    });
  }
  if ((action.lat == null) !== (action.lon == null)) {
    ctx.addIssue({
      code: 'custom',
      message: 'set_view lat and lon must be provided together',
      path: action.lat == null ? ['lat'] : ['lon'],
    });
  }
});

export const setLayersActionSchema = z.object({
  type: z.literal('set_layers'),
  label: labelSchema,
  layers: z.record(
    layerActionTargetIdSchema,
    z.boolean(),
  )
    .refine((layers) => Object.keys(layers).length > 0, 'set_layers requires at least one layer')
    .refine(
      (layers) => Object.keys(layers).length <= MAX_LAYER_ACTION_TARGETS,
      `set_layers accepts at most ${MAX_LAYER_ACTION_TARGETS} layers`,
    ),
  reason: reasonSchema,
}).strict();

export const setTimeRangeActionSchema = z.object({
  type: z.literal('set_time_range'),
  label: labelSchema,
  timeRange: z.enum(DASHBOARD_TIME_RANGES),
  reason: reasonSchema,
}).strict();

export const focusCountryActionSchema = z.object({
  type: z.literal('focus_country'),
  label: labelSchema,
  iso2: z.string().regex(new RegExp(DASHBOARD_COUNTRY_CODE_PATTERN)),
  reason: reasonSchema,
}).strict();

export const setMapModeActionSchema = z.object({
  type: z.literal('set_map_mode'),
  label: labelSchema,
  mode: z.enum(DASHBOARD_MAP_MODES),
  reason: reasonSchema,
}).strict();

export const openSettingsActionSchema = z.object({
  type: z.literal('open_settings'),
  label: labelSchema,
  section: settingsSectionSchema.optional(),
  reason: reasonSchema,
}).strict();

export const openBillingActionSchema = z.object({
  type: z.literal('open_billing'),
  label: labelSchema,
  intent: billingIntentSchema.optional().default('upgrade'),
  reason: reasonSchema,
}).strict();

export const openInvestigationActionSchema = z.object({
  type: z.literal('open_investigation'),
  label: labelSchema,
  investigationId: z.string().trim().regex(INVESTIGATION_ID_RE),
  reason: reasonSchema,
}).strict();

export const pinInvestigationActionSchema = z.object({
  type: z.literal('pin_investigation'),
  label: labelSchema.default('Pin Investigation to War Room'),
  investigationId: z.string().trim().regex(INVESTIGATION_ID_RE),
  reason: reasonSchema,
}).strict();

export const agentBusActionSchema = z.discriminatedUnion('type', [
  suggestWidgetActionSchema,
  openPanelActionSchema,
  enablePanelActionSchema,
  setViewActionSchema,
  setLayersActionSchema,
  setTimeRangeActionSchema,
  focusCountryActionSchema,
  setMapModeActionSchema,
  openSettingsActionSchema,
  openBillingActionSchema,
  openInvestigationActionSchema,
  pinInvestigationActionSchema,
]);

export type SuggestWidgetAction = z.infer<typeof suggestWidgetActionSchema>;
export type OpenPanelAction = z.infer<typeof openPanelActionSchema>;
export type EnablePanelAction = z.infer<typeof enablePanelActionSchema>;
export type SetViewAction = z.infer<typeof setViewActionSchema>;
export type SetLayersAction = z.infer<typeof setLayersActionSchema>;
export type SetTimeRangeAction = z.infer<typeof setTimeRangeActionSchema>;
export type FocusCountryAction = z.infer<typeof focusCountryActionSchema>;
export type SetMapModeAction = z.infer<typeof setMapModeActionSchema>;
export type OpenSettingsAction = z.infer<typeof openSettingsActionSchema>;
export type OpenBillingAction = z.infer<typeof openBillingActionSchema>;
export type OpenInvestigationAction = z.infer<typeof openInvestigationActionSchema>;
export type PinInvestigationAction = z.infer<typeof pinInvestigationActionSchema>;
export type AgentBusAction = z.infer<typeof agentBusActionSchema>;
export type DashboardControlAction = Exclude<AgentBusAction, SuggestWidgetAction | PinInvestigationAction>;
export type DashboardControlActionType = DashboardControlAction['type'];
export type AgentBusActionParseResult =
  | { ok: true; action: AgentBusAction }
  | { ok: false; issues: string[] };

/**
 * Execution trust tier for WM Analyst dashboard actions, aligned with
 * WEBMCP_TOOL_CANCELLATION_POLICY (src/services/webmcp.ts):
 *   - 'auto_undo': ephemeral non-modal view-state navigation — executes
 *     automatically with an inline 1-click Undo button to restore the prior state.
 *   - 'confirm': persistent workspace mutation (enabling panels, toggling
 *     layers, changing map mode, pinning investigations) — always proposed
 *     as a 1-click confirmable chip, never auto-applied.
 *   - 'handoff': external/modal product flow (Settings, billing/plans, widget
 *     creator) — always click-initiated by the user, never auto-opened over
 *     streaming text and never mutates account/billing state.
 *
 * Keyed exhaustively by AgentBusAction['type'] so adding a new action without
 * classifying its blast radius is a TypeScript error. The analyst server's
 * buildActionEvents does not yet emit focus_country, set_time_range,
 * set_layers or set_map_mode; their tiers apply once it does.
 */
export type AnalystActionExecutionTier = 'auto_undo' | 'confirm' | 'handoff';

/**
 * `superseded`: the dashboard no longer shows what the action produced, so reverting would discard a later change.
 * `wrong_tab`: the action belongs to another workspace tab; Undo works again once the user is back on it.
 */
export type AnalystUndoOutcome = 'undone' | 'superseded' | 'wrong_tab' | 'failed';

export const ANALYST_ACTION_EXECUTION_TIER: Readonly<
  Record<AgentBusAction['type'], AnalystActionExecutionTier>
> = Object.freeze({
  open_panel: 'auto_undo',
  set_view: 'auto_undo',
  focus_country: 'auto_undo',
  set_time_range: 'auto_undo',
  open_investigation: 'auto_undo',
  enable_panel: 'confirm',
  set_layers: 'confirm',
  set_map_mode: 'confirm',
  pin_investigation: 'confirm',
  open_settings: 'handoff',
  'suggest-widget': 'handoff',
  open_billing: 'handoff',
});

export function getAnalystActionExecutionTier(action: AgentBusAction): AnalystActionExecutionTier {
  return ANALYST_ACTION_EXECUTION_TIER[action.type];
}

export function parseAgentBusAction(input: unknown): AgentBusActionParseResult {
  const parsed = agentBusActionSchema.safeParse(input);
  if (parsed.success) {
    return { ok: true, action: parsed.data };
  }
  return {
    ok: false,
    issues: parsed.error.issues.map((issue) => {
      const path = issue.path.length > 0 ? `${issue.path.join('.')}: ` : '';
      return `${path}${issue.message}`;
    }),
  };
}

export function isDashboardControlAction(action: AgentBusAction): action is DashboardControlAction {
  return action.type !== 'suggest-widget' && action.type !== 'pin_investigation';
}

import { PREFERENCE_VARIANTS } from './cloud-preferences-contract';

/**
 * Bounds for an `alertRules` row. One account used to be able to write rows
 * of any size (unbounded `variant`, `eventTypes`, `channels`) and any number
 * of them, and the relay reads every enabled row in one Convex transaction —
 * so one account could push that shared read past the Convex read limit and
 * stop delivery for everyone. Every writer (Convex internal mutations and
 * the edge handler) checks the same function so the bounds cannot drift.
 */
export const ALERT_RULE_VARIANTS = PREFERENCE_VARIANTS;
export type AlertRuleVariant = (typeof ALERT_RULE_VARIANTS)[number];

/** One row per variant: a variant is the row key, so this is the row cap. */
export const ALERT_RULES_PER_USER_MAX = ALERT_RULE_VARIANTS.length;

export const ALERT_RULE_CHANNEL_TYPES = [
  'telegram', 'slack', 'email', 'discord', 'teams', 'notion', 'webhook', 'web_push',
] as const;
/** A rule lists each channel type at most once. */
export const ALERT_RULE_CHANNELS_MAX = ALERT_RULE_CHANNEL_TYPES.length;

/** There are ~25 event types; the settings UI writes at most two. */
export const ALERT_RULE_EVENT_TYPES_MAX = 32;
/** Mirrors the /api/notify ingest contract (eventType ≤ 64 chars). */
export const ALERT_RULE_EVENT_TYPE_MAX_LENGTH = 64;
// Same control / bidi character set /api/notify rejects on ingest.
const EVENT_TYPE_FORBIDDEN_CHARS = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/;

/** Opt-in watched-site alerts; mirrored by scripts/lib/orbital-site-alerts.cjs for the relay. */
export const ORBITAL_SITE_ALERT_EVENT_TYPES = ['orbital_imaging_window', 'orbital_site_change'] as const;
/** A rule watches at most this many sites; each one can page on every seed run. */
export const ORBITAL_ALERT_SITES_MAX = 25;
/**
 * Watched-site ids are `<list>:<slug>` (shared/watched-sites.ts). Slugs come from
 * upstream names and can hold any printable character, a non-breaking space included.
 */
const ORBITAL_SITE_ID_PATTERN = /^[a-z][a-z0-9-]{0,31}:[^\u0000-\u0020\u007f-\u009f]{1,96}$/;

/**
 * Opt-in Pro alert for a correlation finding (source convergence, intel triangulation or news
 * velocity spike; military surge and foreign presence follow in #11691), raised server-side by
 * scripts/seed-intelligence-findings.mjs. Mirrored in scripts/notification-relay.cjs.
 */
export const INTELLIGENCE_FINDING_EVENT_TYPE = 'intelligence_finding';
/** Opt-in Pro/API alert for unified public safety incident updates and withdrawals (#12540). */
export const INCIDENT_UPDATE_EVENT_TYPE = 'incident_update';
/** Opt-in reservoir level alert; mirrored by scripts/lib/reservoir-level-alerts.cjs for the relay. */
export const RESERVOIR_ALERT_EVENT_TYPE = 'reservoir_level_alert';
/** The watchlist holds 50 reservoirs (scripts/data/strategic-reservoirs.json). */
export const RESERVOIR_ALERT_RESERVOIRS_MAX = 50;
/** Registry ids are lowercase slugs such as "nasser" or "gerd". */
const RESERVOIR_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,47}$/;
/**
 * The level threshold is a share of the reservoir's own measured range, so one number means
 * the same thing for a 3 m lake and a 90 m dam: 0 is the lowest level measured, 100 the highest.
 */
export const RESERVOIR_ALERT_BELOW_PERCENT_MIN = 1;
export const RESERVOIR_ALERT_BELOW_PERCENT_MAX = 50;

/**
 * What a rule asks of the reservoir alert. `reservoirs` is the user's own list (empty means none, like
 * watched sites). The alert fires for a listed reservoir when its latest measurement is below
 * `belowPercent` of its measured range, or, with `seasonalDrop`, when it sits beyond its seasonal baseline
 * on the low side. Each is optional; a rule with neither never fires.
 */
export interface ReservoirAlertSettings {
  reservoirs: string[];
  belowPercent?: number;
  seasonalDrop?: boolean;
}

export type AlertRuleShapeCode =
  | 'VARIANT_INVALID'
  | 'EVENT_TYPES_INVALID'
  | 'CHANNELS_INVALID'
  | 'ORBITAL_SITES_INVALID'
  | 'RESERVOIR_ALERT_INVALID';

export interface AlertRuleShapeViolation {
  code: AlertRuleShapeCode;
  message: string;
}

export function isAlertRuleVariant(value: unknown): value is AlertRuleVariant {
  return typeof value === 'string' && (ALERT_RULE_VARIANTS as readonly string[]).includes(value);
}

export function isAlertRuleEventType(value: unknown): value is string {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= ALERT_RULE_EVENT_TYPE_MAX_LENGTH
    && !EVENT_TYPE_FORBIDDEN_CHARS.test(value);
}

/**
 * Every bound the input breaks (one entry per field, first failing check).
 * `eventTypes` / `channels` are optional because the digest and quiet-hours
 * writers never carry them; `variant` is always required.
 */
export function listAlertRuleShapeViolations(input: {
  variant: unknown;
  eventTypes?: unknown;
  channels?: unknown;
  orbitalSites?: unknown;
  reservoirAlert?: unknown;
}): AlertRuleShapeViolation[] {
  const violations: AlertRuleShapeViolation[] = [];
  if (!isAlertRuleVariant(input.variant)) {
    violations.push({
      code: 'VARIANT_INVALID',
      message: `variant must be one of: ${ALERT_RULE_VARIANTS.join(', ')}`,
    });
  }
  if (input.eventTypes !== undefined) {
    if (!Array.isArray(input.eventTypes) || input.eventTypes.length > ALERT_RULE_EVENT_TYPES_MAX) {
      violations.push({
        code: 'EVENT_TYPES_INVALID',
        message: `eventTypes must be an array of at most ${ALERT_RULE_EVENT_TYPES_MAX} entries`,
      });
    } else if (!input.eventTypes.every(isAlertRuleEventType)) {
      violations.push({
        code: 'EVENT_TYPES_INVALID',
        message: `each eventType must be a string of 1-${ALERT_RULE_EVENT_TYPE_MAX_LENGTH} characters with no control characters`,
      });
    }
  }
  if (input.channels !== undefined) {
    if (!Array.isArray(input.channels) || input.channels.length > ALERT_RULE_CHANNELS_MAX) {
      violations.push({
        code: 'CHANNELS_INVALID',
        message: `channels must be an array of at most ${ALERT_RULE_CHANNELS_MAX} entries`,
      });
    } else if (!input.channels.every((c) => (ALERT_RULE_CHANNEL_TYPES as readonly string[]).includes(c as string))) {
      violations.push({
        code: 'CHANNELS_INVALID',
        message: `each channel must be one of: ${ALERT_RULE_CHANNEL_TYPES.join(', ')}`,
      });
    }
  }
  if (input.orbitalSites !== undefined) {
    if (!Array.isArray(input.orbitalSites) || input.orbitalSites.length > ORBITAL_ALERT_SITES_MAX) {
      violations.push({
        code: 'ORBITAL_SITES_INVALID',
        message: `orbitalSites must be an array of at most ${ORBITAL_ALERT_SITES_MAX} watched-site ids`,
      });
    } else if (!input.orbitalSites.every((id) => typeof id === 'string' && ORBITAL_SITE_ID_PATTERN.test(id))) {
      violations.push({
        code: 'ORBITAL_SITES_INVALID',
        message: 'each orbitalSites entry must be a watched-site id such as "chokepoint:hormuz_strait"',
      });
    }
  }
  if (input.reservoirAlert !== undefined) {
    const message = reservoirAlertViolation(input.reservoirAlert);
    if (message) violations.push({ code: 'RESERVOIR_ALERT_INVALID', message });
  }
  return violations;
}

function reservoirAlertViolation(value: unknown): string | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return 'reservoirAlert must be an object';
  const { reservoirs, belowPercent, seasonalDrop, ...extra } = value as Record<string, unknown>;
  if (Object.keys(extra).length > 0) return 'reservoirAlert allows only reservoirs, belowPercent and seasonalDrop';
  if (!Array.isArray(reservoirs) || reservoirs.length > RESERVOIR_ALERT_RESERVOIRS_MAX
    || !reservoirs.every((id) => typeof id === 'string' && RESERVOIR_ID_PATTERN.test(id))) {
    return `reservoirAlert.reservoirs must be an array of at most ${RESERVOIR_ALERT_RESERVOIRS_MAX} reservoir ids such as "nasser"`;
  }
  if (belowPercent !== undefined && !(Number.isInteger(belowPercent)
    && (belowPercent as number) >= RESERVOIR_ALERT_BELOW_PERCENT_MIN
    && (belowPercent as number) <= RESERVOIR_ALERT_BELOW_PERCENT_MAX)) {
    return `reservoirAlert.belowPercent must be a whole number from ${RESERVOIR_ALERT_BELOW_PERCENT_MIN} to ${RESERVOIR_ALERT_BELOW_PERCENT_MAX}`;
  }
  if (seasonalDrop !== undefined && typeof seasonalDrop !== 'boolean') return 'reservoirAlert.seasonalDrop must be true or false';
  return null;
}

/** The first bound the input breaks, or null when it is in shape. */
export function getAlertRuleShapeViolation(input: {
  variant: unknown;
  eventTypes?: unknown;
  channels?: unknown;
  orbitalSites?: unknown;
  reservoirAlert?: unknown;
}): AlertRuleShapeViolation | null {
  return listAlertRuleShapeViolations(input)[0] ?? null;
}

/** Dedupe in first-seen order; shape is already validated. */
export function dedupeStrings<T extends string>(values: readonly T[]): T[] {
  return Array.from(new Set(values));
}

/**
 * How a rule save from the settings panel asks the server to decide `enabled`
 * (#10976), when the user did not set the toggle in the panel. "connect": a
 * channel is being connected, and a rule with no stored channel switches
 * alerts on. "keep": the stored value stays. The save still carries a boolean
 * `enabled`, which a server without this field stores as sent.
 */
export const RULE_ENABLED_INTENTS = ['keep', 'connect'] as const;
export type RuleEnabledIntent = (typeof RULE_ENABLED_INTENTS)[number];

export function isRuleEnabledIntent(value: unknown): value is RuleEnabledIntent {
  return (RULE_ENABLED_INTENTS as readonly unknown[]).includes(value);
}

export interface ResolvedRuleEnabled<E extends boolean | undefined = boolean> {
  enabled: E | boolean;
  /** True when this save switches alerts on because it connects the rule's first channel. */
  firstChannel: boolean;
}

/** Without an intent, `enabled` is stored as sent. */
export function resolveRuleEnabled<E extends boolean | undefined>(
  requested: E,
  intent: RuleEnabledIntent | undefined,
  stored: { enabled: boolean; channels: readonly string[] } | null,
  channels: readonly string[] | undefined,
): ResolvedRuleEnabled<E> {
  if (intent === undefined) return { enabled: requested, firstChannel: false };
  if (intent === 'connect' && (stored?.channels.length ?? 0) === 0 && (channels?.length ?? 0) > 0) {
    return { enabled: true, firstChannel: true };
  }
  return { enabled: stored?.enabled ?? requested ?? false, firstChannel: false };
}

/** What a rule save reports back: the stored `enabled`, and the first-channel decision when one was made. */
export interface RuleSaveResult {
  enabled: boolean;
  firstChannel?: 'on' | 'held';
  reason?: { code: string; message: string };
}

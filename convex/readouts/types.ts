import { v } from "convex/values";
import type { UmamiRequestCoordinator } from "./adapters/umami";

export const READOUT_VERDICTS = ["PASS", "KILL", "INCONCLUSIVE", "BROKEN"] as const;
export type ReadoutVerdict = (typeof READOUT_VERDICTS)[number];

export const READOUT_PHASES = ["running", "final"] as const;
export type ReadoutPhase = (typeof READOUT_PHASES)[number];

export const ADAPTER_KINDS = [
  "umami",
  "clerk",
  "redis-shadow",
  "gsc-snapshot",
  "convex-table",
  "axiom",
  "openrouter",
] as const;
export type AdapterKind = (typeof ADAPTER_KINDS)[number];

export type Weekday =
  | "sunday"
  | "monday"
  | "tuesday"
  | "wednesday"
  | "thursday"
  | "friday"
  | "saturday";

export const WEEKDAY_INDEX: Record<Weekday, number> = {
  sunday: 0,
  monday: 1,
  tuesday: 2,
  wednesday: 3,
  thursday: 4,
  friday: 5,
  saturday: 6,
};

export const DIGEST_EXPERIMENT_ID = "__digest__";
export const ALERT_EXPERIMENT_PREFIX = "__alert__/";
export const alertExperimentId = (specId: string): string =>
  `${ALERT_EXPERIMENT_PREFIX}${specId}`;

export const isReservedExperimentId = (id: string): boolean => id.startsWith("__");

export interface AdapterCoverage {
  complete: boolean;
  partial: boolean;
  truncated: boolean;
  slicesRead?: number;
  slicesTotal?: number;
  malformedRows?: number;
  notes: string[];
}

export interface AdapterFreshness {
  asOfMs: number | null;
  ageMs: number | null;
  stale: boolean;
}

export interface AdapterError {
  code: string;
  status?: number;
  message: string;
  retryable: boolean;
}

export interface AdapterResult<T> {
  source: AdapterKind;
  value: T | null;
  coverage: AdapterCoverage;
  freshness: AdapterFreshness;
  error: AdapterError | null;
}

export type SlotAccent = "green" | "amber" | "red";

export type DetailSlot =
  | {
      kind: "facts";
      title: string;
      accent?: SlotAccent;
      rows: Array<{ label: string; value: string }>;
      note?: string;
    }
  | {
      kind: "table";
      title: string;
      accent?: SlotAccent;
      headers: string[];
      rows: string[][];
      note?: string;
    }
  | {
      kind: "alert_card";
      label: string;
      severity: "red" | "amber";
      lines: string[];
    }
  | {
      kind: "list";
      title: string;
      accent?: SlotAccent;
      items: Array<{ headline: string; meta: string }>;
      note?: string;
    }
  | {
      kind: "links";
      title: string;
      links: Array<{ label: string; href: string }>;
      note?: string;
    }
  | {
      kind: "note";
      title?: string;
      accent?: SlotAccent;
      lines: string[];
    };

export interface GuardrailResult {
  id: string;
  label: string;
  severity: "red" | "amber";
  triggered: boolean;
  immediateAlert?: boolean;
  summary: string;
}

export interface ImmediateAlertTrigger {
  eventKey: string;
  /**
   * `"period"` (default): deduplicate per dispatch period (daily date or ISO week),
   *   for ongoing outage monitors whose `eventKey` carries no date.
   * `"event"`: deduplicate globally by `eventKey` across all future dispatches,
   *   for immutable day/snapshot incidents (e.g. `lost_critical_2026-12-02`) so a
   *   historical day inside a multi-day window never re-pages on later runs.
   */
  dedupeScope?: "period" | "event";
  label: string;
  subjectDetail: string;
  summary: string;
  detailSlots?: DetailSlot[];
}

export interface SpecEvaluation {
  experimentId: string;
  period: string;
  evaluatedAt: number;
  /** Evaluator logic version stamped by dispatch; bumps trigger automatic weekly cache invalidation. */
  specVersion?: number;
  verdict: ReadoutVerdict;
  phase: ReadoutPhase;
  needsAction: boolean;
  nextAction?: string;
  cause?: string;
  primaryLabel: string;
  primaryValue: string;
  primaryNumeric?: number | null;
  vsPassKill: string;
  windowProgress: string;
  guardrails: GuardrailResult[];
  snapshot?: unknown;
  detailSlots: DetailSlot[];
  immediateAlerts: ImmediateAlertTrigger[];
}

export type SpecWindow =
  | { kind: "fixed"; startMs: number; endMs: number; graceEndMs?: number; days: number }
  | { kind: "rolling"; days: number }
  | { kind: "ongoing" };

const fmtUtcClock = (hour: number, minute: number): string =>
  `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")} UTC`;

const DIGEST_DISPATCH_HOUR_UTC = 2;
const DIGEST_DISPATCH_MINUTE_UTC = 0;
const DIGEST_WATCHDOG_HOUR_UTC = 3;
const DIGEST_WATCHDOG_MINUTE_UTC = 30;
const DIGEST_DISPATCH_UTC = fmtUtcClock(DIGEST_DISPATCH_HOUR_UTC, DIGEST_DISPATCH_MINUTE_UTC);
const DIGEST_WATCHDOG_UTC = fmtUtcClock(DIGEST_WATCHDOG_HOUR_UTC, DIGEST_WATCHDOG_MINUTE_UTC);

export const READOUT_DIGEST_SCHEDULE = {
  dispatchHourUtc: DIGEST_DISPATCH_HOUR_UTC,
  dispatchMinuteUtc: DIGEST_DISPATCH_MINUTE_UTC,
  watchdogHourUtc: DIGEST_WATCHDOG_HOUR_UTC,
  watchdogMinuteUtc: DIGEST_WATCHDOG_MINUTE_UTC,
  dispatchUtc: DIGEST_DISPATCH_UTC,
  watchdogUtc: DIGEST_WATCHDOG_UTC,
  summary: `Daily ${DIGEST_DISPATCH_UTC} (watchdog ${DIGEST_WATCHDOG_UTC})`,
} as const;

export type SpecCadence =
  | { kind: "daily" }
  | { kind: "weekly"; dayOfWeek: Weekday };

export interface SpecScheduleInput {
  /** Upstream data / capture / audit schedule feeding this spec. */
  upstream: string;
  /** Optional settlement lag or digest visibility timing. */
  settlement?: string;
}

export interface SpecSchedule extends SpecScheduleInput {
  /** Readout evaluation cadence + UTC dispatch time, derived from `cadence`. */
  readout: string;
}

export function formatReadoutSchedule(cadence: SpecCadence): string {
  if (cadence.kind === "daily") return `Daily ${READOUT_DIGEST_SCHEDULE.dispatchUtc}`;
  const day = cadence.dayOfWeek.charAt(0).toUpperCase() + cadence.dayOfWeek.slice(1);
  return `Weekly ${day} ${READOUT_DIGEST_SCHEDULE.dispatchUtc}`;
}

export function buildSpecSchedule(spec: {
  cadence: SpecCadence;
  schedule: SpecScheduleInput;
}): SpecSchedule {
  return {
    readout: formatReadoutSchedule(spec.cadence),
    upstream: spec.schedule.upstream,
    ...(spec.schedule.settlement ? { settlement: spec.schedule.settlement } : {}),
  };
}

export interface SpecMetadata {
  id: string;
  title: string;
  linkedIssue: number | null;
  hypothesis: string;
  primaryMetric: { id: string; label: string; unit: string };
  guardrails: Array<{ id: string; label: string; severity: "red" | "amber"; immediateAlert?: boolean }>;
  passLine: string;
  killLine: string;
  window: SpecWindow;
  retireOnFinal: boolean;
  frozenBaseline: string | null;
  minimumSample: string;
  dataSources: AdapterKind[];
  cadence: SpecCadence;
  schedule: SpecSchedule;
  /** Increment when changing verdict/decision logic so cached weekly rows auto-recompute on next digest. */
  specVersion?: number;
}

export interface SpecRunContext {
  now: number;
  date: string;
  period: string;
  budgetMs: number;
  fetchImpl?: (input: string, init?: RequestInit) => Promise<Response>;
  runQuery?: (ref: unknown, args: Record<string, unknown>) => Promise<unknown>;
  previousSnapshot?: unknown;
  /** Snapshot stored for this period by an earlier run today, before a same-day recompute. */
  currentSnapshot?: unknown;
  env?: Record<string, string | undefined>;
  umamiCoordinator?: UmamiRequestCoordinator;
}

export interface SpecActiveGateResult {
  active: boolean;
  reason?: string;
}

export interface ReadoutSpecDefinition extends Omit<SpecMetadata, "schedule"> {
  schedule: SpecScheduleInput;
  isActive?: (ctx: SpecRunContext) => Promise<SpecActiveGateResult>;
  evaluate: (ctx: SpecRunContext) => Promise<SpecEvaluation>;
}

export interface DigestNeedsYouItem {
  experimentId: string;
  title: string;
  linkedIssue: number | null;
  severity: "red" | "amber";
  verdict: ReadoutVerdict;
  phase: ReadoutPhase;
  label: string;
  cause: string;
  nextAction?: string;
}

export interface DigestActiveRow {
  experimentId: string;
  title: string;
  linkedIssue: number | null;
  cadence: "daily" | "weekly";
  schedule?: SpecSchedule;
  verdict: ReadoutVerdict | "AWAITING";
  phase: ReadoutPhase;
  primaryLabel: string;
  primaryValue: string;
  vsPassKill: string;
  windowProgress: string;
  lastEvaluatedAt: number | null;
  period: string | null;
  nextDueDate: string | null;
  changeSinceYesterday: string;
}

export interface DigestFinalItem {
  experimentId: string;
  title: string;
  linkedIssue: number | null;
  verdict: ReadoutVerdict;
  primaryValue: string;
  vsPassKill: string;
  nextAction: string;
  cause?: string;
}

export interface DigestDetailSection {
  experimentId: string;
  title: string;
  linkedIssue: number | null;
  period: string;
  /** When the evaluation shown was computed; a weekly spec repeats it until its next due day. */
  evaluatedAt?: number;
  verdict: ReadoutVerdict;
  phase: ReadoutPhase;
  schedule?: SpecSchedule;
  slots: DetailSlot[];
}

export interface DigestRenderedData {
  date: string;
  generatedAt: number;
  digestSchedule?: string;
  subject: string;
  counts: {
    readyToClose: number;
    kill: number;
    broken: number;
    guardrailAlerts: number;
    inconclusiveAction: number;
    running: number;
  };
  needsYou: DigestNeedsYouItem[];
  activeRows: DigestActiveRow[];
  finalReadouts: DigestFinalItem[];
  detailSections: DigestDetailSection[];
}

export interface StoredEmailPayload {
  to: string;
  subject: string;
  html: string;
  text: string;
}

// ── Shared Convex validators (single source of truth for schema + mutations) ──

export const readoutVerdictValidator = v.union(
  v.literal("PASS"),
  v.literal("KILL"),
  v.literal("INCONCLUSIVE"),
  v.literal("BROKEN"),
);

export const readoutPhaseValidator = v.union(
  v.literal("running"),
  v.literal("final"),
);

export const readoutRunKindValidator = v.union(
  v.literal("evaluation"),
  v.literal("digest"),
  v.literal("alert"),
);

export const readoutDeliveryStatusValidator = v.union(
  v.literal("pending"),
  v.literal("sent"),
  v.literal("abandoned"),
);

export const storedEmailPayloadValidator = v.object({
  to: v.string(),
  subject: v.string(),
  html: v.string(),
  text: v.string(),
});

export const readoutRunFields = {
  experimentId: v.string(),
  period: v.string(),
  kind: readoutRunKindValidator,
  evaluatedAt: v.number(),

  // Evaluation fields (kind === "evaluation")
  verdict: v.optional(readoutVerdictValidator),
  phase: v.optional(readoutPhaseValidator),
  needsAction: v.optional(v.boolean()),
  nextAction: v.optional(v.string()),
  cause: v.optional(v.string()),
  evaluation: v.optional(v.any()),
  snapshot: v.optional(v.any()),
  catchupRetries: v.optional(v.number()),
  finalDeliveredDate: v.optional(v.string()),

  // Delivery fields (kind === "digest" | "alert")
  status: v.optional(readoutDeliveryStatusValidator),
  claimedAt: v.optional(v.number()),
  sentAt: v.optional(v.number()),
  resendId: v.optional(v.string()),
  previousResendId: v.optional(v.string()),
  sendCount: v.optional(v.number()),
  retryCount: v.optional(v.number()),
  nextRetryAt: v.optional(v.number()),
  payload: v.optional(storedEmailPayloadValidator),
  renderedData: v.optional(v.any()),
  blobsPrunedAt: v.optional(v.number()),
};

export function utcDateString(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

export function addUtcDays(dateStr: string, deltaDays: number): string {
  const ms = Date.parse(`${dateStr}T00:00:00Z`) + deltaDays * 24 * 60 * 60 * 1000;
  return utcDateString(ms);
}

export function isoWeekKey(ms: number): string {
  const d = new Date(ms);
  const utcDate = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const dayNum = utcDate.getUTCDay() || 7;
  utcDate.setUTCDate(utcDate.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(utcDate.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(((utcDate.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7);
  return `${utcDate.getUTCFullYear()}-W${String(weekNo).padStart(2, "0")}`;
}

export function nextWeekdayDate(fromDateStr: string, target: Weekday, includeToday = false): string {
  const baseMs = Date.parse(`${fromDateStr}T00:00:00Z`);
  const currentDay = new Date(baseMs).getUTCDay();
  const targetDay = WEEKDAY_INDEX[target];
  let delta = (targetDay - currentDay + 7) % 7;
  if (delta === 0 && !includeToday) delta = 7;
  return addUtcDays(fromDateStr, delta);
}

export function isOnOrAfterWeekdayInIsoWeek(dateStr: string, target: Weekday): boolean {
  const baseMs = Date.parse(`${dateStr}T00:00:00Z`);
  const dow = new Date(baseMs).getUTCDay();
  const isoDay = dow === 0 ? 7 : dow; // Mon=1 .. Sun=7
  const targetDow = WEEKDAY_INDEX[target];
  const targetIso = targetDow === 0 ? 7 : targetDow;
  return isoDay >= targetIso;
}

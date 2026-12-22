import { v } from "convex/values";
import { internal } from "../_generated/api";
import { internalAction } from "../_generated/server";
import { isReservedTestEmailDomain } from "../broadcast/_reservedTestEmail";
import { ResendSendError, sendResendEmail } from "../lib/resendEmail";
import { ADMIN_EMAIL } from "../lifecycle/readout";
import type { FetchLike } from "./adapters/index";
import { createUmamiCoordinator } from "./adapters/umami";
import { READOUT_RETRY_MAX_AGE_MS, isRetryableResendError } from "./ledger";
import {
  buildDigestSubject,
  renderDailyDigestEmail,
  renderImmediateAlertEmail,
} from "./renderDigest";
import { READOUT_SPECS } from "./specs/registry";
import {
  DIGEST_EXPERIMENT_ID,
  type DigestActiveRow,
  type DigestDetailSection,
  type DigestFinalItem,
  type DigestNeedsYouItem,
  type DigestRenderedData,
  READOUT_DIGEST_SCHEDULE,
  type ReadoutSpecDefinition,
  type SpecEvaluation,
  type StoredEmailPayload,
  addUtcDays,
  alertExperimentId,
  buildSpecSchedule,
  isOnOrAfterWeekdayInIsoWeek,
  isoWeekKey,
  nextWeekdayDate,
  utcDateString,
} from "./types";

const READOUT_FROM = "World Monitor <noreply@worldmonitor.app>";
/** Global ceiling inside Convex's 10-minute action cap, reserving >=2.5m for render + Resend. */
export const DISPATCH_GLOBAL_BUDGET_MS = 7.5 * 60 * 1000;
/** Max weekly catch-up retries within the same ISO week when a weekly spec failed BROKEN. */
export const MAX_WEEKLY_BROKEN_CATCHUP_RETRIES = 2;
/** Redis health keys written on digest success (and checked by 03:30 UTC watchdog). */
export const DIGEST_HEALTH_DATA_KEY = "readout:digest:last-run";
export const DIGEST_HEALTH_META_KEY = "seed-meta:readout:digest";
export const DIGEST_HEALTH_ACTIVATED_KEY = "seed-activated:readout:digest";
const DIGEST_HEALTH_TTL_SEC = 48 * 3600;

/**
 * Atomic conditional error write: never overwrite an existing `status: "ok"`
 * health record for the same UTC date (e.g. if a late retry delivered the
 * digest concurrently with the 03:30 UTC watchdog). Returns 1 if written,
 * 0 if skipped because `status: "ok"` for `ARGV[4]` already exists.
 */
const CONDITIONAL_ERROR_HEALTH_LUA = [
  "local cur = redis.call('GET', KEYS[2])",
  "if cur then",
  "  local ok, parsed = pcall(cjson.decode, cur)",
  "  if ok and type(parsed) == 'table' and parsed.date == ARGV[4] and parsed.status == 'ok' then",
  "    return 0",
  "  end",
  "end",
  "redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[3])",
  "redis.call('SET', KEYS[2], ARGV[2], 'EX', ARGV[3])",
  "redis.call('SET', KEYS[3], '1')",
  "return 1",
].join("\n");

/**
 * Atomic conditional ok write for late/post-midnight retries: clears the
 * retried day's watchdog error (`parsed.date <= ARGV[4]`) while refusing to
 * overwrite a newer UTC date's health record. Returns 1 if written, 0 if skipped.
 */
const CONDITIONAL_OK_HEALTH_LUA = [
  "local cur = redis.call('GET', KEYS[2])",
  "if cur then",
  "  local ok, parsed = pcall(cjson.decode, cur)",
  "  if ok and type(parsed) == 'table' and type(parsed.date) == 'string' and parsed.date > ARGV[4] then",
  "    return 0",
  "  end",
  "end",
  "redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[3])",
  "redis.call('SET', KEYS[2], ARGV[2], 'EX', ARGV[3])",
  "redis.call('SET', KEYS[3], '1')",
  "return 1",
].join("\n");

export type DigestHealthWriteOutcome = "written" | "skipped_ok" | "skipped_newer" | "failed";

export async function writeDigestHealthMetaChecked(opts: {
  status: "ok" | "error";
  date: string;
  now: number;
  sentAt?: number;
  reason?: "missing" | "pending_overdue" | "abandoned";
  onlyIfDateNotNewer?: boolean;
  redisUrl?: string;
  redisToken?: string;
  fetchImpl?: FetchLike;
}): Promise<DigestHealthWriteOutcome> {
  const redisUrl = opts.redisUrl ?? process.env.UPSTASH_REDIS_REST_URL;
  const redisToken = opts.redisToken ?? process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!redisUrl || !redisToken) return "failed";

  const fetchImpl =
    opts.fetchImpl ?? ((...args: Parameters<typeof fetch>) => globalThis.fetch(...args));

  const errorCodeMap: Record<"missing" | "pending_overdue" | "abandoned", string> = {
    missing: "DIGEST_MISSING",
    pending_overdue: "DIGEST_PENDING_OVERDUE",
    abandoned: "DIGEST_ABANDONED",
  };

  const metaPayload = {
    fetchedAt: opts.now,
    recordCount: 1,
    status: opts.status,
    date: opts.date,
    ...(opts.sentAt !== undefined ? { sentAt: opts.sentAt } : {}),
    ...(opts.reason ? { reason: opts.reason, errorCode: errorCodeMap[opts.reason] } : {}),
  };

  const dataPayload = {
    date: opts.date,
    status: opts.status,
    updatedAt: opts.now,
    ...(opts.sentAt !== undefined ? { sentAt: opts.sentAt } : {}),
    ...(opts.reason ? { reason: opts.reason } : {}),
  };

  const useConditionalEval = opts.status === "error" || Boolean(opts.onlyIfDateNotNewer);
  const luaScript = opts.status === "error" ? CONDITIONAL_ERROR_HEALTH_LUA : CONDITIONAL_OK_HEALTH_LUA;

  const commands: string[][] = useConditionalEval
    ? [
        [
          "EVAL",
          luaScript,
          "3",
          DIGEST_HEALTH_DATA_KEY,
          DIGEST_HEALTH_META_KEY,
          DIGEST_HEALTH_ACTIVATED_KEY,
          JSON.stringify(dataPayload),
          JSON.stringify(metaPayload),
          String(DIGEST_HEALTH_TTL_SEC),
          opts.date,
        ],
      ]
    : [
        ["SET", DIGEST_HEALTH_DATA_KEY, JSON.stringify(dataPayload), "EX", String(DIGEST_HEALTH_TTL_SEC)],
        ["SET", DIGEST_HEALTH_META_KEY, JSON.stringify(metaPayload), "EX", String(DIGEST_HEALTH_TTL_SEC)],
        ["SET", DIGEST_HEALTH_ACTIVATED_KEY, "1"],
      ];

  try {
    const res = await fetchImpl(`${redisUrl.replace(/\/+$/, "")}/pipeline`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${redisToken}`,
        "Content-Type": "application/json",
        "User-Agent": "worldmonitor-convex/1.0 (readout-health)",
      },
      body: JSON.stringify(commands),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return "failed";
    if (useConditionalEval) {
      try {
        const body = (await res.json()) as Array<{ result?: unknown; error?: string }>;
        if (Array.isArray(body) && body[0]?.error) return "failed";
        if (Array.isArray(body) && body[0]?.result === 0) {
          return opts.status === "error" ? "skipped_ok" : "skipped_newer";
        }
      } catch {
        // Non-JSON mock response with res.ok — treat as written
      }
    }
    return "written";
  } catch (err) {
    // sentry-coverage-ok best-effort Redis health heartbeat; 03:30 UTC watchdog independently writes seed-meta:readout:digest
    console.warn(
      JSON.stringify({
        event: "readout_health_meta_write_failed",
        date: opts.date,
        status: opts.status,
        error: err instanceof Error ? err.message : String(err),
      }),
    );
    return "failed";
  }
}

export async function writeDigestHealthMeta(
  opts: Parameters<typeof writeDigestHealthMetaChecked>[0],
): Promise<boolean> {
  return (await writeDigestHealthMetaChecked(opts)) === "written";
}

export function validateRecipient(to: string, allowReservedTestDomain: boolean): void {
  const trimmed = to.trim();
  if (!trimmed || !trimmed.includes("@") || trimmed.length > 320) {
    throw new Error(`[readouts/dispatch] Invalid recipient email: "${to}"`);
  }
  if (!allowReservedTestDomain && isReservedTestEmailDomain(trimmed)) {
    throw new Error(`[readouts/dispatch] Refusing reserved test email domain: "${to}"`);
  }
}

export function computePeriodForSpec(spec: ReadoutSpecDefinition, dateStr: string): string {
  if (spec.cadence.kind === "daily") return dateStr;
  return isoWeekKey(Date.parse(`${dateStr}T02:00:00Z`));
}

export function shouldEvaluateSpecToday(opts: {
  spec: ReadoutSpecDefinition;
  dateStr: string;
  existingForPeriod: {
    verdict?: string;
    catchupRetries?: number;
    evaluation?: { specVersion?: number };
  } | null;
}): { due: boolean; isCatchupRetry: boolean } {
  const { spec, dateStr, existingForPeriod } = opts;
  if (spec.cadence.kind === "daily") {
    return { due: true, isCatchupRetry: false };
  }
  // Period-driven weekly scheduling: due on any UTC day >= scheduled weekday
  // in the current ISO week if not yet evaluated this week.
  if (!existingForPeriod) {
    return {
      due: isOnOrAfterWeekdayInIsoWeek(dateStr, spec.cadence.dayOfWeek),
      isCatchupRetry: false,
    };
  }
  // Auto-invalidate cached weekly rows whenever a spec's evaluator logic version
  // is bumped, so deployed fixes take effect on the very next digest without
  // waiting up to 6 days or requiring manual ledger cleanup.
  const storedVersion = existingForPeriod.evaluation?.specVersion ?? 1;
  const currentVersion = spec.specVersion ?? 1;
  if (storedVersion !== currentVersion) {
    return { due: true, isCatchupRetry: false };
  }
  // Retry BROKEN weekly attempts up to MAX_WEEKLY_BROKEN_CATCHUP_RETRIES times.
  if (
    isOnOrAfterWeekdayInIsoWeek(dateStr, spec.cadence.dayOfWeek) &&
    existingForPeriod.verdict === "BROKEN" &&
    (existingForPeriod.catchupRetries ?? 0) < MAX_WEEKLY_BROKEN_CATCHUP_RETRIES
  ) {
    return { due: true, isCatchupRetry: true };
  }
  return { due: false, isCatchupRetry: false };
}

/**
 * Stamps `specVersion` on every evaluation and enforces the engine-wide
 * fixed-window invariant: before a fixed experiment window ends (`now < endMs`)
 * while `phase === "running"`, a directional `KILL` (or retiring `PASS`) with
 * zero triggered red guardrails is demoted to `INCONCLUSIVE` so no fixed-window
 * experiment can emit a premature verdict mid-window. Real safety breaches
 * (triggered red guardrails) and `BROKEN` source failures pass through untouched.
 */
export function finalizeSpecEvaluation(
  spec: ReadoutSpecDefinition,
  evaluation: SpecEvaluation,
  now: number,
): SpecEvaluation {
  const stamped: SpecEvaluation = {
    ...evaluation,
    specVersion: spec.specVersion ?? 1,
  };
  if (
    spec.window.kind === "fixed" &&
    now < spec.window.endMs &&
    stamped.phase === "running"
  ) {
    const hasRedGuardrail = stamped.guardrails.some(
      (g) => g.triggered && g.severity === "red",
    );
    if (
      !hasRedGuardrail &&
      (stamped.verdict === "KILL" || (stamped.verdict === "PASS" && spec.retireOnFinal))
    ) {
      return {
        ...stamped,
        verdict: "INCONCLUSIVE",
        needsAction: false,
        nextAction: undefined,
      };
    }
  }
  return stamped;
}

function computeDeltaVsYesterday(
  current: SpecEvaluation | null,
  yesterdayRow: DigestActiveRow | undefined,
): string {
  if (!current) return "awaiting first run";
  if (!yesterdayRow) return "new";
  if (yesterdayRow.verdict !== current.verdict) {
    return `${yesterdayRow.verdict} → ${current.verdict}`;
  }
  if (yesterdayRow.primaryValue !== current.primaryValue) {
    return `${yesterdayRow.primaryValue} → ${current.primaryValue}`;
  }
  return "unchanged";
}

function buildBrokenEvaluation(
  spec: ReadoutSpecDefinition,
  period: string,
  now: number,
  err: unknown,
): SpecEvaluation {
  const msg = err instanceof Error ? err.message : String(err);
  return {
    experimentId: spec.id,
    period,
    evaluatedAt: now,
    specVersion: spec.specVersion ?? 1,
    verdict: "BROKEN",
    phase: "running",
    needsAction: true,
    nextAction: `Inspect evaluator failure for ${spec.id}`,
    cause: `evaluator threw: ${msg}`,
    primaryLabel: spec.primaryMetric.label,
    primaryValue: "n/a",
    primaryNumeric: null,
    vsPassKill: "evaluator error",
    windowProgress: spec.cadence.kind === "daily" ? "daily" : "weekly",
    guardrails: [
      {
        id: "evaluator_exception",
        label: "Evaluator exception",
        severity: "red",
        triggered: true,
        summary: msg,
      },
    ],
    detailSlots: [
      {
        kind: "alert_card",
        label: "Evaluator failed",
        severity: "red",
        lines: [msg],
      },
    ],
    immediateAlerts: [],
  };
}

function withDeadline<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  const boundedMs = Math.max(50, timeoutMs);
  let timer: ReturnType<typeof setTimeout> | undefined;
  return new Promise<T>((resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`${label} exceeded dispatch time budget (${Math.round(boundedMs / 1000)}s)`));
    }, boundedMs);
    promise.then(
      (val) => {
        if (timer !== undefined) clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        if (timer !== undefined) clearTimeout(timer);
        reject(err);
      },
    );
  });
}

function extractFinalSpecsFromDigest(
  data: DigestRenderedData,
): Array<{ experimentId: string; period: string }> {
  return (data.finalReadouts ?? [])
    .map((item) => {
      const detail = data.detailSections.find((d) => d.experimentId === item.experimentId);
      return detail ? { experimentId: item.experimentId, period: detail.period } : null;
    })
    .filter((x): x is { experimentId: string; period: string } => x !== null);
}

export interface DispatchRunnerDeps {
  specs?: readonly ReadoutSpecDefinition[];
  fetchImpl?: FetchLike;
  env?: Record<string, string | undefined>;
  now?: number;
  sendEmail?: typeof sendResendEmail;
}

export interface DispatchDailyArgs {
  date?: string;
  dryRun?: boolean;
  forceMode?: "replay" | "recompute";
  to?: string;
}

export async function runDailyReadoutDispatch(
  ctx: {
    runQuery: (ref: unknown, args: Record<string, unknown>) => Promise<unknown>;
    runMutation: (ref: unknown, args: Record<string, unknown>) => Promise<unknown>;
  },
  args: DispatchDailyArgs = {},
  deps: DispatchRunnerDeps = {},
): Promise<{
  date: string;
  dryRun: boolean;
  sent: boolean;
  reason?: string;
  resendId?: string;
  immediateAlertsSent: number;
  renderedData: DigestRenderedData;
  html: string;
  text: string;
  subject: string;
}> {
  const now = deps.now ?? Date.now();
  const currentNow = () => deps.now ?? Date.now();
  const todayUtc = utcDateString(now);
  const dateStr = args.date ?? todayUtc;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
    throw new Error(`[readouts/dispatch] Invalid date "${dateStr}", expected YYYY-MM-DD`);
  }

  const dryRun = Boolean(args.dryRun);
  const forceMode = args.forceMode;
  const to = (args.to ?? ADMIN_EMAIL).trim();
  validateRecipient(to, dryRun);

  if (forceMode === "recompute") {
    if (dateStr !== todayUtc) {
      throw new Error(
        `[readouts/dispatch] forceMode="recompute" is only permitted for today UTC (${todayUtc})`,
      );
    }
    if (to.toLowerCase() !== ADMIN_EMAIL.toLowerCase()) {
      throw new Error(
        `[readouts/dispatch] forceMode="recompute" is only permitted for the owner inbox (${ADMIN_EMAIL})`,
      );
    }
  }

  const sendEmail = deps.sendEmail ?? sendResendEmail;
  const resendApiKey = deps.env?.RESEND_API_KEY ?? process.env.RESEND_API_KEY ?? "";
  const specs = deps.specs ?? READOUT_SPECS;

  // ── forceMode: "replay" — re-send stored digest verbatim without re-querying adapters ──
  if (forceMode === "replay") {
    const stored = (await ctx.runQuery(internal.readouts.ledger.getDigestByDate, {
      date: dateStr,
    })) as {
      payload?: StoredEmailPayload;
      renderedData?: DigestRenderedData;
    } | null;

    if (!stored?.payload || !stored.renderedData) {
      throw new Error(`[readouts/dispatch] No stored digest found for ${dateStr} to replay`);
    }
    const replayPayload: StoredEmailPayload = {
      ...stored.payload,
      to,
    };
    if (dryRun) {
      return {
        date: dateStr,
        dryRun: true,
        sent: false,
        reason: "dry_run_replay",
        immediateAlertsSent: 0,
        renderedData: stored.renderedData,
        html: replayPayload.html,
        text: replayPayload.text,
        subject: replayPayload.subject,
      };
    }

    if (!resendApiKey) {
      throw new Error("[readouts/dispatch] RESEND_API_KEY not set");
    }
    const res = await sendEmail(ctx as never, {
      apiKey: resendApiKey,
      from: READOUT_FROM,
      to: replayPayload.to,
      replyTo: null,
      subject: replayPayload.subject,
      html: replayPayload.html,
      text: replayPayload.text,
      purpose: "transactional",
      idempotencyKey: undefined,
    });
    return {
      date: dateStr,
      dryRun: false,
      sent: res.sent,
      reason: res.sent ? "replayed" : res.reason,
      resendId: res.sent ? (res.id ?? undefined) : undefined,
      immediateAlertsSent: 0,
      renderedData: stored.renderedData,
      html: replayPayload.html,
      text: replayPayload.text,
      subject: replayPayload.subject,
    };
  }

  // ── Check if today's digest was already sent (unless dryRun or forceMode: "recompute") ──
  if (!dryRun && !forceMode) {
    const existingDigest = (await ctx.runQuery(internal.readouts.ledger.getDigestByDate, {
      date: dateStr,
    })) as {
      status?: string;
      payload?: StoredEmailPayload;
      renderedData?: DigestRenderedData;
    } | null;

    if (existingDigest?.status === "sent" && existingDigest.renderedData) {
      return {
        date: dateStr,
        dryRun: false,
        sent: false,
        reason: "already_sent",
        immediateAlertsSent: 0,
        renderedData: existingDigest.renderedData,
        html: existingDigest.payload?.html ?? "",
        text: existingDigest.payload?.text ?? "",
        subject: existingDigest.renderedData.subject,
      };
    }
  }

  // ── Load yesterday's digest for delta column ──
  const yesterdayStr = addUtcDays(dateStr, -1);
  const yesterdayDigest = (await ctx.runQuery(internal.readouts.ledger.getDigestByDate, {
    date: yesterdayStr,
  })) as { renderedData?: DigestRenderedData } | null;
  const yesterdayBySpec = new Map<string, DigestActiveRow>(
    (yesterdayDigest?.renderedData?.activeRows ?? []).map((row) => [row.experimentId, row]),
  );

  // ── Evaluate every active spec concurrently under the 7.5-minute wall-clock deadline ──
  const globalDeadlineMs = Date.now() + DISPATCH_GLOBAL_BUDGET_MS;
  const umamiCoordinator = createUmamiCoordinator({ deadlineMs: globalDeadlineMs });

  type SpecOutcome = {
    spec: ReadoutSpecDefinition;
    active: boolean;
    retired: boolean;
    evaluatedToday: boolean;
    isCatchupRetry: boolean;
    evaluation: SpecEvaluation | null;
    nextDueDate: string | null;
  };

  const settled = await Promise.allSettled(
    specs.map(async (spec): Promise<SpecOutcome> => {
      // 1. Retirement check for fixed-window / retiring specs
      if (spec.retireOnFinal) {
        const finalRow = (await ctx.runQuery(internal.readouts.ledger.getFinalDeliveredRow, {
          experimentId: spec.id,
        })) as { finalDeliveredDate?: string } | null;
        if (finalRow?.finalDeliveredDate) {
          // On forceMode: "recompute", re-include specs whose final readout was stamped today.
          if (!(forceMode === "recompute" && finalRow.finalDeliveredDate === dateStr)) {
            return {
              spec,
              active: false,
              retired: true,
              evaluatedToday: false,
              isCatchupRetry: false,
              evaluation: null,
              nextDueDate: null,
            };
          }
        }
      }

      const period = computePeriodForSpec(spec, dateStr);
      const remainingBudget = Math.max(5_000, globalDeadlineMs - Date.now());
      const runCtx = {
        now,
        date: dateStr,
        period,
        budgetMs: remainingBudget,
        fetchImpl: deps.fetchImpl,
        runQuery: ctx.runQuery,
        env: deps.env,
        umamiCoordinator,
      };

      // 2. Dynamic active gate (e.g. #11616 enrollment/wind-down, #11622 window grace)
      // 2. Cadence check (daily vs period-driven weekly + BROKEN catch-up) BEFORE
      //    running the live isActive gate, so a transient gate error on a non-due
      //    day never overwrites an existing non-BROKEN weekly evaluation.
      const existingForPeriod = (await ctx.runQuery(
        internal.readouts.ledger.getEvaluationByPeriod,
        { experimentId: spec.id, period },
      )) as {
        verdict?: string;
        catchupRetries?: number;
        evaluation?: SpecEvaluation;
      } | null;

      const schedule = shouldEvaluateSpecToday({
        spec,
        dateStr,
        existingForPeriod: forceMode === "recompute" ? null : existingForPeriod,
      });

      const nextDueDate =
        spec.cadence.kind === "weekly"
          ? nextWeekdayDate(dateStr, spec.cadence.dayOfWeek, false)
          : addUtcDays(dateStr, 1);

      // 3. Active window / enrollment gate
      if (spec.isActive) {
        try {
          const gate = await spec.isActive(runCtx);
          if (!gate.active) {
            return {
              spec,
              active: false,
              retired: false,
              evaluatedToday: false,
              isCatchupRetry: false,
              evaluation: null,
              nextDueDate: null,
            };
          }
        } catch (err) {
          if (!schedule.due && existingForPeriod?.evaluation) {
            return {
              spec,
              active: true,
              retired: false,
              evaluatedToday: false,
              isCatchupRetry: false,
              evaluation: existingForPeriod.evaluation,
              nextDueDate,
            };
          }
          const brokenEval = buildBrokenEvaluation(spec, period, now, err);
          return {
            spec,
            active: true,
            retired: false,
            evaluatedToday: true,
            isCatchupRetry: schedule.isCatchupRetry,
            evaluation: brokenEval,
            nextDueDate,
          };
        }
      }

      if (!schedule.due) {
        const latest = (await ctx.runQuery(internal.readouts.ledger.getLatestEvaluation, {
          experimentId: spec.id,
        })) as { evaluation?: SpecEvaluation } | null;

        const firstDue =
          spec.cadence.kind === "weekly"
            ? nextWeekdayDate(dateStr, spec.cadence.dayOfWeek, true)
            : dateStr;

        return {
          spec,
          active: true,
          retired: false,
          evaluatedToday: false,
          isCatchupRetry: false,
          evaluation: latest?.evaluation ?? null,
          nextDueDate: latest?.evaluation ? nextDueDate : firstDue,
        };
      }

      // 4. Load previous snapshot for WoW specs (e.g. alert-quality)
      const prevRow = (await ctx.runQuery(
        internal.readouts.ledger.getPreviousEvaluationWithSnapshot,
        { experimentId: spec.id, beforePeriod: period },
      )) as { snapshot?: unknown } | null;

      let evaluation: SpecEvaluation;
      try {
        const evalBudget = Math.max(1_000, globalDeadlineMs - Date.now());
        evaluation = finalizeSpecEvaluation(
          spec,
          await withDeadline(
            spec.evaluate({
              ...runCtx,
              budgetMs: evalBudget,
              previousSnapshot: prevRow?.snapshot,
            }),
            evalBudget,
            `spec ${spec.id}`,
          ),
          now,
        );
      } catch (err) {
        evaluation = buildBrokenEvaluation(spec, period, now, err);
      }

      return {
        spec,
        active: true,
        retired: false,
        evaluatedToday: true,
        isCatchupRetry: schedule.isCatchupRetry,
        evaluation,
        nextDueDate,
      };
    }),
  );

  // Collect outcomes; any unexpected promise rejection turns that spec into BROKEN
  const outcomes: SpecOutcome[] = settled.map((res, idx) => {
    const spec = specs[idx]!;
    if (res.status === "fulfilled") return res.value;
    const period = computePeriodForSpec(spec, dateStr);
    return {
      spec,
      active: true,
      retired: false,
      evaluatedToday: true,
      isCatchupRetry: false,
      evaluation: buildBrokenEvaluation(spec, period, now, res.reason),
      nextDueDate:
        spec.cadence.kind === "weekly"
          ? nextWeekdayDate(dateStr, spec.cadence.dayOfWeek, false)
          : addUtcDays(dateStr, 1),
    };
  });

  // ── Persist today's evaluations & fire immediate red alerts (unless dryRun) ──
  let immediateAlertsSent = 0;

  // One-time #11616 cutover guard: suppress duplicate immediate alerts ONLY if
  // the legacy `lifecycleReadoutRuns` row actually reached `status === "sent"`.
  // An orphaned `pending` legacy row has no active sender after cutover and
  // must not suppress immediate alerts.
  const currentIsoWeek = isoWeekKey(now);
  let legacyLifecycleAlreadyHandled = false;
  if (outcomes.some((o) => o.spec.id === "lifecycle-experiment" && o.evaluatedToday)) {
    try {
      const legacyState = (await ctx.runQuery(internal.lifecycle.readout.getWeeklyReadoutState, {
        weekKey: currentIsoWeek,
      })) as { status?: string } | null;
      legacyLifecycleAlreadyHandled = legacyState?.status === "sent";
    } catch {
      legacyLifecycleAlreadyHandled = false;
    }
  }

  for (const outcome of outcomes) {
    if (!outcome.active || !outcome.evaluatedToday || !outcome.evaluation) continue;
    const ev = outcome.evaluation;

    if (!dryRun) {
      await ctx.runMutation(internal.readouts.ledger.recordEvaluation, {
        experimentId: outcome.spec.id,
        period: ev.period,
        evaluatedAt: ev.evaluatedAt,
        verdict: ev.verdict,
        phase: ev.phase,
        needsAction: ev.needsAction,
        nextAction: ev.nextAction,
        cause: ev.cause,
        evaluation: ev,
        snapshot: ev.snapshot,
        incrementCatchupRetry: outcome.isCatchupRetry,
        preserveExistingNonBroken:
          outcome.spec.cadence.kind === "weekly" && forceMode !== "recompute",
      });

      const suppressLegacyAlert =
        outcome.spec.id === "lifecycle-experiment" && legacyLifecycleAlreadyHandled;

      if (!suppressLegacyAlert && ev.immediateAlerts.length > 0) {
        const alertScope = outcome.spec.cadence.kind === "weekly" ? ev.period : dateStr;
        for (const trigger of ev.immediateAlerts) {
          const alertExpId = alertExperimentId(outcome.spec.id);
          const eventScoped = trigger.dedupeScope === "event";
          const alertPeriod = eventScoped ? trigger.eventKey : `${alertScope}/${trigger.eventKey}`;
          const alertIdempotencyKey = `alert/${outcome.spec.id}/${alertPeriod}`;
          const renderedAlert = renderImmediateAlertEmail({
            specTitle: outcome.spec.title,
            linkedIssue: outcome.spec.linkedIssue,
            date: dateStr,
            generatedAt: now,
            schedule: buildSpecSchedule(outcome.spec),
            trigger,
          });
          const claim = (await ctx.runMutation(internal.readouts.ledger.claimSendPayload, {
            experimentId: alertExpId,
            period: alertPeriod,
            kind: "alert",
            now,
            payload: {
              to,
              subject: renderedAlert.subject,
              html: renderedAlert.html,
              text: renderedAlert.text,
            },
            ...(eventScoped
              ? { legacyEventKeySuffix: `/${trigger.eventKey}`, reclaimAbandoned: true }
              : {}),
          })) as { outcome: string; payload?: StoredEmailPayload };

          if ((claim.outcome === "claimed" || claim.outcome === "reused") && claim.payload) {
            if (!resendApiKey) {
              await ctx.runMutation(internal.readouts.ledger.scheduleReadoutRetry, {
                experimentId: alertExpId,
                period: alertPeriod,
                now: currentNow(),
                fromAttempt: 0,
              });
              continue;
            }
            try {
              const res = await sendEmail(ctx as never, {
                apiKey: resendApiKey,
                from: READOUT_FROM,
                to: claim.payload.to,
                replyTo: null,
                subject: claim.payload.subject,
                html: claim.payload.html,
                text: claim.payload.text,
                purpose: "transactional",
                idempotencyKey: alertIdempotencyKey,
              });
              if (res.sent) {
                immediateAlertsSent++;
                await ctx.runMutation(internal.readouts.ledger.markSendDelivered, {
                  experimentId: alertExpId,
                  period: alertPeriod,
                  now: currentNow(),
                  resendId: res.id ?? undefined,
                  keepPayload: false,
                });
              } else {
                await ctx.runMutation(internal.readouts.ledger.abandonSendPayload, {
                  experimentId: alertExpId,
                  period: alertPeriod,
                  now: currentNow(),
                  force: true,
                });
              }
            } catch (err) {
              if (isRetryableResendError(err)) {
                await ctx.runMutation(internal.readouts.ledger.scheduleReadoutRetry, {
                  experimentId: alertExpId,
                  period: alertPeriod,
                  now: currentNow(),
                  fromAttempt: 0,
                });
              } else {
                await ctx.runMutation(internal.readouts.ledger.abandonSendPayload, {
                  experimentId: alertExpId,
                  period: alertPeriod,
                  now: currentNow(),
                  force: true,
                });
              }
            }
          }
        }
      }
    }
  }

  // ── Assemble DigestRenderedData ──
  const needsYou: DigestNeedsYouItem[] = [];
  const activeRows: DigestActiveRow[] = [];
  const finalReadouts: DigestFinalItem[] = [];
  const detailSections: DigestDetailSection[] = [];
  const specsToMarkFinal: Array<{ experimentId: string; period: string }> = [];

  const counts = {
    readyToClose: 0,
    kill: 0,
    broken: 0,
    guardrailAlerts: 0,
    inconclusiveAction: 0,
    running: 0,
  };

  for (const outcome of outcomes) {
    if (!outcome.active) continue;
    const { spec, evaluation: ev } = outcome;

    if (!ev) {
      // Weekly spec before its very first scheduled weekday
      counts.running++;
      activeRows.push({
        experimentId: spec.id,
        title: spec.title,
        linkedIssue: spec.linkedIssue,
        cadence: spec.cadence.kind,
        schedule: buildSpecSchedule(spec),
        verdict: "AWAITING",
        phase: "running",
        primaryLabel: spec.primaryMetric.label,
        primaryValue: "awaiting first run",
        vsPassKill: spec.passLine,
        windowProgress: outcome.nextDueDate
          ? `awaiting first run on ${outcome.nextDueDate}`
          : "awaiting first run",
        lastEvaluatedAt: null,
        period: null,
        nextDueDate: outcome.nextDueDate,
        changeSinceYesterday: "new",
      });
      continue;
    }

    const redGuardrails = ev.guardrails.filter((g) => g.triggered && g.severity === "red");
    const amberGuardrails = ev.guardrails.filter((g) => g.triggered && g.severity === "amber");
    const isUrgentOrFinal =
      ev.verdict === "BROKEN" ||
      ev.verdict === "KILL" ||
      ev.phase === "final" ||
      redGuardrails.length > 0;
    // Cached weekly carry-overs keep urgent (red) and final verdicts in Needs You
    // until resolved/retired, and keep actionable evaluations created earlier on
    // the same UTC day (e.g. via silent recomputeSpecs), but do not re-trigger
    // older amber INCONCLUSIVE banners on subsequent non-due days.
    const evaluatedOnDigestDate = outcome.evaluatedToday || utcDateString(ev.evaluatedAt) === dateStr;
    const actionDueToday = ev.needsAction && (evaluatedOnDigestDate || isUrgentOrFinal);

    if (ev.phase === "final" && spec.retireOnFinal) {
      if (ev.verdict === "PASS") counts.readyToClose++;
      else if (ev.verdict === "KILL") counts.kill++;
      else if (ev.verdict === "BROKEN") counts.broken++;
      else counts.inconclusiveAction++;

      finalReadouts.push({
        experimentId: spec.id,
        title: spec.title,
        linkedIssue: spec.linkedIssue,
        verdict: ev.verdict,
        primaryValue: ev.primaryValue,
        vsPassKill: ev.vsPassKill,
        nextAction: ev.nextAction ?? `Review final verdict for ${spec.title}`,
        cause: ev.cause,
      });
      specsToMarkFinal.push({ experimentId: spec.id, period: ev.period });
    } else {
      if (ev.verdict === "BROKEN") counts.broken++;
      else if (ev.verdict === "KILL") counts.kill++;
      else if (ev.verdict === "INCONCLUSIVE" && actionDueToday) counts.inconclusiveAction++;
      else counts.running++;
    }

    if (redGuardrails.length > 0 && ev.verdict !== "BROKEN" && ev.verdict !== "KILL") {
      counts.guardrailAlerts += redGuardrails.length;
    }

    const shouldAppearInNeedsYou = actionDueToday || isUrgentOrFinal;

    if (shouldAppearInNeedsYou) {
      const severity: "red" | "amber" =
        ev.verdict === "BROKEN" || ev.verdict === "KILL" || redGuardrails.length > 0
          ? "red"
          : "amber";
      const label =
        ev.verdict === "BROKEN"
          ? "BROKEN"
          : redGuardrails.length > 0
            ? redGuardrails[0]!.label
            : ev.phase === "final"
              ? "Final verdict"
              : amberGuardrails.length > 0
                ? amberGuardrails[0]!.label
                : ev.verdict;
      needsYou.push({
        experimentId: spec.id,
        title: spec.title,
        linkedIssue: spec.linkedIssue,
        severity,
        verdict: ev.verdict,
        phase: ev.phase,
        label,
        cause:
          ev.cause ??
          redGuardrails[0]?.summary ??
          amberGuardrails[0]?.summary ??
          `${ev.primaryLabel}: ${ev.primaryValue}`,
        nextAction: ev.nextAction,
      });
    }

    const specSchedule = buildSpecSchedule(spec);
    activeRows.push({
      experimentId: spec.id,
      title: spec.title,
      linkedIssue: spec.linkedIssue,
      cadence: spec.cadence.kind,
      schedule: specSchedule,
      verdict: ev.verdict,
      phase: ev.phase,
      primaryLabel: ev.primaryLabel,
      primaryValue: ev.primaryValue,
      vsPassKill: ev.vsPassKill,
      windowProgress: ev.windowProgress,
      lastEvaluatedAt: ev.evaluatedAt,
      period: ev.period,
      nextDueDate: spec.cadence.kind === "weekly" ? outcome.nextDueDate : null,
      changeSinceYesterday: computeDeltaVsYesterday(ev, yesterdayBySpec.get(spec.id)),
    });

    detailSections.push({
      experimentId: spec.id,
      title: spec.title,
      linkedIssue: spec.linkedIssue,
      period: ev.period,
      evaluatedAt: ev.evaluatedAt,
      verdict: ev.verdict,
      phase: ev.phase,
      schedule: specSchedule,
      slots: ev.detailSlots,
    });
  }

  // Sort Needs You so red items always sit above amber items
  needsYou.sort((a, b) => (a.severity === b.severity ? 0 : a.severity === "red" ? -1 : 1));

  const subject = buildDigestSubject(dateStr, counts);
  const renderedData: DigestRenderedData = {
    date: dateStr,
    generatedAt: now,
    digestSchedule: READOUT_DIGEST_SCHEDULE.summary,
    subject,
    counts,
    needsYou,
    activeRows,
    finalReadouts,
    detailSections,
  };

  const renderedEmail = renderDailyDigestEmail(renderedData);

  if (dryRun) {
    return {
      date: dateStr,
      dryRun: true,
      sent: false,
      reason: "dry_run",
      immediateAlertsSent: 0,
      renderedData,
      html: renderedEmail.html,
      text: renderedEmail.text,
      subject: renderedEmail.subject,
    };
  }

  // ── forceMode: "recompute" — send first, update ledger atomically ONLY after 2xx ──
  if (forceMode === "recompute") {
    if (!resendApiKey) {
      throw new Error("[readouts/dispatch] RESEND_API_KEY not set");
    }
    const res = await sendEmail(ctx as never, {
      apiKey: resendApiKey,
      from: READOUT_FROM,
      to,
      replyTo: null,
      subject: renderedEmail.subject,
      html: renderedEmail.html,
      text: renderedEmail.text,
      purpose: "transactional",
      idempotencyKey: undefined,
    });
    if (!res.sent) {
      return {
        date: dateStr,
        dryRun: false,
        sent: false,
        reason: res.reason,
        immediateAlertsSent,
        renderedData,
        html: renderedEmail.html,
        text: renderedEmail.text,
        subject: renderedEmail.subject,
      };
    }

    const sentAt = currentNow();
    await ctx.runMutation(internal.readouts.ledger.replaceDeliveredDigestAfterForce, {
      date: dateStr,
      now: sentAt,
      resendId: res.id ?? undefined,
      payload: {
        to,
        subject: renderedEmail.subject,
        html: renderedEmail.html,
        text: renderedEmail.text,
      },
      renderedData,
    });
    if (specsToMarkFinal.length > 0) {
      await ctx.runMutation(internal.readouts.ledger.markSpecsFinalDelivered, {
        digestDate: dateStr,
        specs: specsToMarkFinal,
      });
    }
    if (dateStr === utcDateString(sentAt)) {
      await writeDigestHealthMeta({
        status: "ok",
        date: dateStr,
        now: sentAt,
        sentAt,
        redisUrl: deps.env?.UPSTASH_REDIS_REST_URL,
        redisToken: deps.env?.UPSTASH_REDIS_REST_TOKEN,
        fetchImpl: deps.fetchImpl,
      });
    }
    return {
      date: dateStr,
      dryRun: false,
      sent: true,
      resendId: res.id ?? undefined,
      immediateAlertsSent,
      renderedData,
      html: renderedEmail.html,
      text: renderedEmail.text,
      subject: renderedEmail.subject,
    };
  }

  // ── Normal daily digest claim + idempotent delivery ──
  const claim = (await ctx.runMutation(internal.readouts.ledger.claimSendPayload, {
    experimentId: DIGEST_EXPERIMENT_ID,
    period: dateStr,
    kind: "digest",
    now,
    payload: {
      to,
      subject: renderedEmail.subject,
      html: renderedEmail.html,
      text: renderedEmail.text,
    },
    renderedData,
  })) as {
    outcome: "claimed" | "reused" | "already_sent" | "retry_window_expired";
    payload?: StoredEmailPayload;
    renderedData?: DigestRenderedData;
  };

  if (claim.outcome === "already_sent" || claim.outcome === "retry_window_expired" || !claim.payload) {
    return {
      date: dateStr,
      dryRun: false,
      sent: false,
      reason: claim.outcome,
      immediateAlertsSent,
      renderedData: claim.renderedData ?? renderedData,
      html: claim.payload?.html ?? renderedEmail.html,
      text: claim.payload?.text ?? renderedEmail.text,
      subject: claim.payload?.subject ?? renderedEmail.subject,
    };
  }

  const payloadToSend = claim.payload;
  const canonicalData = claim.renderedData ?? renderedData;

  if (!resendApiKey) {
    console.error("[readouts/dispatch] RESEND_API_KEY not set; scheduling bounded retry");
    const retry = (await ctx.runMutation(internal.readouts.ledger.scheduleReadoutRetry, {
      experimentId: DIGEST_EXPERIMENT_ID,
      period: dateStr,
      now: currentNow(),
      fromAttempt: 0,
    })) as { outcome: string };
    return {
      date: dateStr,
      dryRun: false,
      sent: false,
      reason:
        retry.outcome === "scheduled" || retry.outcome === "already_scheduled"
          ? "retry_scheduled"
          : "no_api_key",
      immediateAlertsSent,
      renderedData: canonicalData,
      html: payloadToSend.html,
      text: payloadToSend.text,
      subject: payloadToSend.subject,
    };
  }

  let res: Awaited<ReturnType<typeof sendResendEmail>>;
  try {
    res = await sendEmail(ctx as never, {
      apiKey: resendApiKey,
      from: READOUT_FROM,
      to: payloadToSend.to,
      replyTo: null,
      subject: payloadToSend.subject,
      html: payloadToSend.html,
      text: payloadToSend.text,
      purpose: "transactional",
      idempotencyKey: `digest/${dateStr}`,
    });
  } catch (err) {
    // sentry-coverage-ok permanent failure marks row abandoned and 03:30 UTC watchdog alerts; transient failure schedules retryReadoutDelivery
    if (!isRetryableResendError(err)) {
      await ctx.runMutation(internal.readouts.ledger.abandonSendPayload, {
        experimentId: DIGEST_EXPERIMENT_ID,
        period: dateStr,
        now: currentNow(),
        force: true,
      });
      const status = err instanceof ResendSendError ? err.status : "request error";
      console.error(
        JSON.stringify({ event: "readout_digest_permanent_failure", date: dateStr, status }),
      );
      return {
        date: dateStr,
        dryRun: false,
        sent: false,
        reason: `permanent_error_${status}`,
        immediateAlertsSent,
        renderedData: canonicalData,
        html: payloadToSend.html,
        text: payloadToSend.text,
        subject: payloadToSend.subject,
      };
    }

    const retry = (await ctx.runMutation(internal.readouts.ledger.scheduleReadoutRetry, {
      experimentId: DIGEST_EXPERIMENT_ID,
      period: dateStr,
      now: currentNow(),
      fromAttempt: 0,
    })) as { outcome: string };

    return {
      date: dateStr,
      dryRun: false,
      sent: false,
      reason: retry.outcome === "scheduled" || retry.outcome === "already_scheduled"
        ? "retry_scheduled"
        : retry.outcome,
      immediateAlertsSent,
      renderedData: canonicalData,
      html: payloadToSend.html,
      text: payloadToSend.text,
      subject: payloadToSend.subject,
    };
  }

  if (!res.sent) {
    await ctx.runMutation(internal.readouts.ledger.abandonSendPayload, {
      experimentId: DIGEST_EXPERIMENT_ID,
      period: dateStr,
      now: currentNow(),
      force: true,
    });
    return {
      date: dateStr,
      dryRun: false,
      sent: false,
      reason: res.reason,
      immediateAlertsSent,
      renderedData: canonicalData,
      html: payloadToSend.html,
      text: payloadToSend.text,
      subject: payloadToSend.subject,
    };
  }

  const sentAt = currentNow();
  await ctx.runMutation(internal.readouts.ledger.markSendDelivered, {
    experimentId: DIGEST_EXPERIMENT_ID,
    period: dateStr,
    now: sentAt,
    resendId: res.id ?? undefined,
    keepPayload: true,
  });

  // Derive retirement stamps strictly from the canonical digest payload actually sent
  // (never from a rerun's newer evaluations if an earlier pending digest was reused).
  const canonicalFinalSpecs = extractFinalSpecsFromDigest(canonicalData);
  if (canonicalFinalSpecs.length > 0) {
    await ctx.runMutation(internal.readouts.ledger.markSpecsFinalDelivered, {
      digestDate: dateStr,
      specs: canonicalFinalSpecs,
    });
  }

  if (dateStr === utcDateString(sentAt)) {
    await writeDigestHealthMeta({
      status: "ok",
      date: dateStr,
      now: sentAt,
      sentAt,
      redisUrl: deps.env?.UPSTASH_REDIS_REST_URL,
      redisToken: deps.env?.UPSTASH_REDIS_REST_TOKEN,
      fetchImpl: deps.fetchImpl,
    });
  }

  return {
    date: dateStr,
    dryRun: false,
    sent: true,
    resendId: res.id ?? undefined,
    immediateAlertsSent,
    renderedData: canonicalData,
    html: payloadToSend.html,
    text: payloadToSend.text,
    subject: payloadToSend.subject,
  };
}

/**
 * Dedicated single-delivery retry action scheduled by `scheduleReadoutRetry`.
 * Replays the byte-identical stored payload under its original idempotency key
 * without re-running daily spec evaluation, and self-heals `seed-meta:readout:digest`
 * when a late digest retry succeeds.
 */
export async function runReadoutDeliveryRetry(
  ctx: {
    runQuery: (ref: unknown, args: Record<string, unknown>) => Promise<unknown>;
    runMutation: (ref: unknown, args: Record<string, unknown>) => Promise<unknown>;
  },
  args: { experimentId: string; period: string; retryAttempt: number },
  deps: {
    now?: number;
    sendEmail?: typeof sendResendEmail;
    fetchImpl?: FetchLike;
    env?: Record<string, string | undefined>;
  } = {},
): Promise<{ sent: boolean; reason: string; resendId?: string }> {
  const now = deps.now ?? Date.now();
  const sendEmail = deps.sendEmail ?? sendResendEmail;

  const row = (await ctx.runQuery(internal.readouts.ledger.getDeliveryState, {
    experimentId: args.experimentId,
    period: args.period,
  })) as {
    kind?: string;
    status?: string;
    claimedAt?: number;
    evaluatedAt?: number;
    payload?: StoredEmailPayload;
    renderedData?: DigestRenderedData;
  } | null;

  if (!row) return { sent: false, reason: "not_found" };
  if (row.status === "sent") return { sent: false, reason: "already_sent" };
  if (row.status === "abandoned" || !row.payload) {
    return { sent: false, reason: "abandoned" };
  }

  // Enforce Resend's 20h idempotency window even if a scheduled retry fires late.
  const claimedAt = row.claimedAt ?? row.evaluatedAt ?? 0;
  if (now - claimedAt > READOUT_RETRY_MAX_AGE_MS) {
    await ctx.runMutation(internal.readouts.ledger.abandonSendPayload, {
      experimentId: args.experimentId,
      period: args.period,
      now,
      force: true,
    });
    return { sent: false, reason: "retry_window_expired" };
  }

  const isDigest = args.experimentId === DIGEST_EXPERIMENT_ID;
  const idempotencyKey = isDigest
    ? `digest/${args.period}`
    : `alert/${args.experimentId.replace(/^__alert__\//, "")}/${args.period}`;

  const resendApiKey = deps.env?.RESEND_API_KEY ?? process.env.RESEND_API_KEY ?? "";
  if (!resendApiKey) {
    const retry = (await ctx.runMutation(internal.readouts.ledger.scheduleReadoutRetry, {
      experimentId: args.experimentId,
      period: args.period,
      now,
      fromAttempt: args.retryAttempt,
    })) as { outcome: string };
    return {
      sent: false,
      reason:
        retry.outcome === "scheduled" || retry.outcome === "already_scheduled"
          ? "retry_scheduled"
          : "no_api_key",
    };
  }

  let res: Awaited<ReturnType<typeof sendResendEmail>>;
  try {
    res = await sendEmail(ctx as never, {
      apiKey: resendApiKey,
      from: READOUT_FROM,
      to: row.payload.to,
      replyTo: null,
      subject: row.payload.subject,
      html: row.payload.html,
      text: row.payload.text,
      purpose: "transactional",
      idempotencyKey,
    });
  } catch (err) {
    // sentry-coverage-ok permanent failure marks row abandoned and 03:30 UTC watchdog alerts; transient failure schedules retryReadoutDelivery
    if (!isRetryableResendError(err)) {
      await ctx.runMutation(internal.readouts.ledger.abandonSendPayload, {
        experimentId: args.experimentId,
        period: args.period,
        now,
        force: true,
      });
      return { sent: false, reason: "permanent_error" };
    }

    const retry = (await ctx.runMutation(internal.readouts.ledger.scheduleReadoutRetry, {
      experimentId: args.experimentId,
      period: args.period,
      now,
      fromAttempt: args.retryAttempt,
    })) as { outcome: string };

    return { sent: false, reason: retry.outcome };
  }

  if (!res.sent) {
    await ctx.runMutation(internal.readouts.ledger.abandonSendPayload, {
      experimentId: args.experimentId,
      period: args.period,
      now,
      force: true,
    });
    return { sent: false, reason: res.reason };
  }

  const sentAt = deps.now ?? Date.now();
  await ctx.runMutation(internal.readouts.ledger.markSendDelivered, {
    experimentId: args.experimentId,
    period: args.period,
    now: sentAt,
    resendId: res.id ?? undefined,
    keepPayload: isDigest,
  });

  if (isDigest) {
    // Self-heal health key when a late retry succeeds after the 03:30 UTC watchdog fired.
    // Same-day retries write unconditionally; post-midnight retries (up to 20h after claim)
    // use a conditional Lua write so they clear the retried day's watchdog error without
    // overwriting a newer UTC date's health record.
    await writeDigestHealthMetaChecked({
      status: "ok",
      date: args.period,
      now: sentAt,
      sentAt,
      onlyIfDateNotNewer: args.period !== utcDateString(sentAt),
      redisUrl: deps.env?.UPSTASH_REDIS_REST_URL,
      redisToken: deps.env?.UPSTASH_REDIS_REST_TOKEN,
      fetchImpl: deps.fetchImpl,
    });

    // Stamp any retiring final readouts included in the delayed digest.
    const finalItems = row.renderedData?.finalReadouts ?? [];
    if (finalItems.length > 0) {
      const specsToStamp = finalItems
        .map((item) => {
          const detail = row.renderedData?.detailSections.find(
            (d) => d.experimentId === item.experimentId,
          );
          return detail ? { experimentId: item.experimentId, period: detail.period } : null;
        })
        .filter((x): x is { experimentId: string; period: string } => x !== null);
      if (specsToStamp.length > 0) {
        await ctx.runMutation(internal.readouts.ledger.markSpecsFinalDelivered, {
          digestDate: args.period,
          specs: specsToStamp,
        });
      }
    }
  }

  return { sent: true, reason: "sent", resendId: res.id ?? undefined };
}

export interface RecomputeSpecsArgs {
  date?: string;
  experimentIds?: string[];
}

export interface RecomputeSpecsResult {
  date: string;
  refreshed: Array<{
    experimentId: string;
    period: string;
    verdict: SpecEvaluation["verdict"];
    phase: SpecEvaluation["phase"];
    needsAction: boolean;
    cause?: string;
  }>;
  skipped: Array<{
    experimentId: string;
    reason: string;
  }>;
}

/**
 * Re-evaluates selected (or all) active readout specs for today's period and
 * updates their `readoutRuns` ledger rows WITHOUT sending any email or firing
 * immediate alerts. Use after deploying a spec evaluator fix mid-week so
 * cached weekly rows (e.g. `2026-W49`) reflect the new logic before the next
 * daily digest.
 */
export async function runSpecRecompute(
  ctx: {
    runQuery: (ref: unknown, args: Record<string, unknown>) => Promise<unknown>;
    runMutation: (ref: unknown, args: Record<string, unknown>) => Promise<unknown>;
  },
  args: RecomputeSpecsArgs = {},
  deps: DispatchRunnerDeps = {},
): Promise<RecomputeSpecsResult> {
  const now = deps.now ?? Date.now();
  const todayUtc = utcDateString(now);
  const dateStr = args.date ?? todayUtc;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
    throw new Error(`[readouts/dispatch] Invalid date "${dateStr}", expected YYYY-MM-DD`);
  }
  if (dateStr !== todayUtc) {
    throw new Error(
      `[readouts/dispatch] recomputeSpecs is only permitted for today UTC (${todayUtc})`,
    );
  }

  const allSpecs = deps.specs ?? READOUT_SPECS;
  let targetSpecs: readonly ReadoutSpecDefinition[] = allSpecs;
  if (args.experimentIds !== undefined) {
    if (args.experimentIds.length === 0) {
      throw new Error("[readouts/dispatch] experimentIds must not be empty when provided");
    }
    const requested = new Set(args.experimentIds);
    const known = new Set(allSpecs.map((s) => s.id));
    const unknown = [...requested].filter((id) => !known.has(id));
    if (unknown.length > 0) {
      throw new Error(`[readouts/dispatch] Unknown experimentId(s): ${unknown.join(", ")}`);
    }
    targetSpecs = allSpecs.filter((s) => requested.has(s.id));
  }

  const globalDeadlineMs = Date.now() + DISPATCH_GLOBAL_BUDGET_MS;
  const umamiCoordinator = createUmamiCoordinator({ deadlineMs: globalDeadlineMs });
  const refreshed: RecomputeSpecsResult["refreshed"] = [];
  const skipped: RecomputeSpecsResult["skipped"] = [];

  const settled = await Promise.allSettled(
    targetSpecs.map(async (spec) => {
      if (spec.retireOnFinal) {
        const finalRow = (await ctx.runQuery(internal.readouts.ledger.getFinalDeliveredRow, {
          experimentId: spec.id,
        })) as { finalDeliveredDate?: string } | null;
        if (finalRow?.finalDeliveredDate) {
          return { kind: "skipped" as const, experimentId: spec.id, reason: "retired" };
        }
      }

      const period = computePeriodForSpec(spec, dateStr);
      const existingForPeriod = (await ctx.runQuery(
        internal.readouts.ledger.getEvaluationByPeriod,
        { experimentId: spec.id, period },
      )) as { verdict?: string } | null;

      // Never prematurely create a weekly row before its scheduled weekday;
      // otherwise shouldEvaluateSpecToday would skip the scheduled run later in the week.
      if (
        spec.cadence.kind === "weekly" &&
        !existingForPeriod &&
        !isOnOrAfterWeekdayInIsoWeek(dateStr, spec.cadence.dayOfWeek)
      ) {
        return {
          kind: "skipped" as const,
          experimentId: spec.id,
          reason: "scheduled_weekday_not_reached",
        };
      }

      const existingNonBroken = Boolean(
        existingForPeriod?.verdict && existingForPeriod.verdict !== "BROKEN",
      );
      const remainingBudget = Math.max(5_000, globalDeadlineMs - Date.now());
      const runCtx = {
        now,
        date: dateStr,
        period,
        budgetMs: remainingBudget,
        fetchImpl: deps.fetchImpl,
        runQuery: ctx.runQuery,
        env: deps.env,
        umamiCoordinator,
      };

      if (spec.isActive) {
        try {
          const gate = await spec.isActive(runCtx);
          if (!gate.active) {
            return {
              kind: "skipped" as const,
              experimentId: spec.id,
              reason: gate.reason ?? "inactive",
            };
          }
        } catch (err) {
          return {
            kind: "evaluated" as const,
            existingNonBroken,
            evaluation: buildBrokenEvaluation(spec, period, now, err),
          };
        }
      }

      const prevRow = (await ctx.runQuery(
        internal.readouts.ledger.getPreviousEvaluationWithSnapshot,
        { experimentId: spec.id, beforePeriod: period },
      )) as { snapshot?: unknown } | null;

      let evaluation: SpecEvaluation;
      try {
        const evalBudget = Math.max(1_000, globalDeadlineMs - Date.now());
        evaluation = finalizeSpecEvaluation(
          spec,
          await withDeadline(
            spec.evaluate({
              ...runCtx,
              budgetMs: evalBudget,
              previousSnapshot: prevRow?.snapshot,
            }),
            evalBudget,
            `spec ${spec.id}`,
          ),
          now,
        );
      } catch (err) {
        evaluation = buildBrokenEvaluation(spec, period, now, err);
      }

      return { kind: "evaluated" as const, existingNonBroken, evaluation };
    }),
  );

  for (let i = 0; i < settled.length; i++) {
    const spec = targetSpecs[i]!;
    const res = settled[i]!;
    let ev: SpecEvaluation;
    let existingNonBroken = false;
    if (res.status === "fulfilled") {
      if (res.value.kind === "skipped") {
        skipped.push({ experimentId: res.value.experimentId, reason: res.value.reason });
        continue;
      }
      ev = res.value.evaluation;
      existingNonBroken = res.value.existingNonBroken;
    } else {
      const period = computePeriodForSpec(spec, dateStr);
      const existing = (await ctx.runQuery(internal.readouts.ledger.getEvaluationByPeriod, {
        experimentId: spec.id,
        period,
      })) as { verdict?: string } | null;
      existingNonBroken = Boolean(existing?.verdict && existing.verdict !== "BROKEN");
      ev = buildBrokenEvaluation(spec, period, now, res.reason);
    }

    if (ev.verdict === "BROKEN" && existingNonBroken) {
      skipped.push({
        experimentId: ev.experimentId,
        reason: `preserved_existing_non_broken: ${ev.cause ?? "BROKEN"}`,
      });
      continue;
    }

    await ctx.runMutation(internal.readouts.ledger.recordEvaluation, {
      experimentId: ev.experimentId,
      period: ev.period,
      evaluatedAt: ev.evaluatedAt,
      verdict: ev.verdict,
      phase: ev.phase,
      needsAction: ev.needsAction,
      nextAction: ev.nextAction,
      cause: ev.cause,
      evaluation: ev,
      snapshot: ev.snapshot,
      preserveExistingNonBroken: true,
    });
    refreshed.push({
      experimentId: ev.experimentId,
      period: ev.period,
      verdict: ev.verdict,
      phase: ev.phase,
      needsAction: ev.needsAction,
      cause: ev.cause,
    });
  }

  return { date: dateStr, refreshed, skipped };
}

export const dispatchDailyReadout = internalAction({
  args: {
    date: v.optional(v.string()),
    dryRun: v.optional(v.boolean()),
    forceMode: v.optional(v.union(v.literal("replay"), v.literal("recompute"))),
    to: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    // Development shares the owner inbox and can consume production's daily Resend key.
    if (process.env.CONVEX_IS_DEV === "true" && !args.dryRun) {
      return { sent: false, reason: "development" };
    }
    return runDailyReadoutDispatch(ctx as never, args);
  },
});

export const recomputeSpecs = internalAction({
  args: {
    date: v.optional(v.string()),
    experimentIds: v.optional(v.array(v.string())),
  },
  handler: async (ctx, args) => {
    return runSpecRecompute(ctx as never, args);
  },
});

export const retryReadoutDelivery = internalAction({
  args: {
    experimentId: v.string(),
    period: v.string(),
    retryAttempt: v.number(),
  },
  handler: async (ctx, args) => {
    if (process.env.CONVEX_IS_DEV === "true") return { sent: false, reason: "development" };
    return runReadoutDeliveryRetry(ctx as never, args);
  },
});

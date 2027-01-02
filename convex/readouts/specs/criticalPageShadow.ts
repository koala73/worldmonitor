import {
  type PageShadowModelReply,
  type PageShadowRow,
  type PageShadowSnapshot,
  fetchPageShadowSnapshot,
} from "../adapters/redisShadow";
import {
  type AdapterResult,
  type DetailSlot,
  type GuardrailResult,
  type ImmediateAlertTrigger,
  type ReadoutSpecDefinition,
  type ReadoutVerdict,
  type SpecEvaluation,
  type SpecRunContext,
  addUtcDays,
} from "../types";

const DAY_MS = 24 * 60 * 60 * 1000;
export const PAGE_SHADOW_QUESTION_SET = "page-v1";
export const PAGE_SHADOW_YES_BAR = 0.5;
export const PAGE_SHADOW_MIN_DAYS = 7;
export const PAGE_SHADOW_TARGET_DAYS = 14;
export const PAGE_SHADOW_MAX_LOSS_SHARE = 0.05;
/** PR #13177 merged 2026-12-30 19:02:11 UTC; the trial needs NEWS_PAGE_SHADOW_UNTIL set on ais-relay. */
export const PAGE_SHADOW_MERGED_AT_MS = Date.parse("2026-12-30T19:02:11Z");
/** One day to switch the trial on before the readout reports it as never started. */
export const PAGE_SHADOW_START_GRACE_MS = DAY_MS;
export const PAGE_SHADOW_START_OVERDUE_MS = PAGE_SHADOW_MERGED_AT_MS + PAGE_SHADOW_START_GRACE_MS;
const SAMPLE_HEADLINE_LIMIT = 10;
const DAILY_TABLE_LIMIT = 14;

export function pageVote(reply: PageShadowModelReply): boolean | null {
  if (!reply || "error" in reply) return null;
  return (
    reply.grave >= PAGE_SHADOW_YES_BAR &&
    reply.happened >= PAGE_SHADOW_YES_BAR &&
    reply.followup < PAGE_SHADOW_YES_BAR &&
    reply.total < PAGE_SHADOW_YES_BAR
  );
}

/** Jev first; Gemini runs only when Jev says page. Null when a required model gave no answer. */
export function pageDecision(row: Pick<PageShadowRow, "jev" | "gemini">): boolean | null {
  const jev = pageVote(row.jev);
  if (jev === null) return null;
  if (!jev) return false;
  return pageVote(row.gemini);
}

export function pagesToday(row: Pick<PageShadowRow, "llm" | "guarded">): boolean {
  return row.llm === "critical" && !row.guarded;
}

export interface PageShadowGroups {
  bothPage: PageShadowRow[];
  todayOnly: PageShadowRow[];
  modelsOnly: PageShadowRow[];
  oneModel: PageShadowRow[];
  nobody: PageShadowRow[];
  failed: PageShadowRow[];
}

export function groupPageShadowRows(
  rows: readonly PageShadowRow[],
  questionSet = PAGE_SHADOW_QUESTION_SET,
): PageShadowGroups {
  const groups: PageShadowGroups = {
    bothPage: [],
    todayOnly: [],
    modelsOnly: [],
    oneModel: [],
    nobody: [],
    failed: [],
  };
  const seen = new Set<string>();
  const ordered = [...rows].sort((a, b) => a.at - b.at);
  for (const row of ordered) {
    if (row.q !== questionSet || !row.title || seen.has(row.title)) continue;
    seen.add(row.title);
    const models = pageDecision(row);
    if (models === null) {
      groups.failed.push(row);
      continue;
    }
    const today = pagesToday(row);
    if (today && models) groups.bothPage.push(row);
    else if (today) groups.todayOnly.push(row);
    else if (models) groups.modelsOnly.push(row);
    else if (pageVote(row.jev) || pageVote(row.gemini)) groups.oneModel.push(row);
    else groups.nobody.push(row);
  }
  return groups;
}

function fmtPct(share: number): string {
  return `${(share * 100).toFixed(1)}%`;
}

function fmtUtcShort(ts: number): string {
  return `${new Date(ts).toISOString().slice(5, 16).replace("T", " ")}Z`;
}

/** The ledger keeps only the latest snapshot; this survives the Redis log's 30-day TTL. */
interface PageShadowReadoutSnapshot {
  started?: boolean;
}

export function evaluateCriticalPageShadow(
  result: AdapterResult<PageShadowSnapshot>,
  opts: {
    period: string;
    date: string;
    now: number;
    questionSet?: string;
    previousSnapshot?: unknown;
  },
): SpecEvaluation {
  const questionSet = opts.questionSet ?? PAGE_SHADOW_QUESTION_SET;
  const alreadyStarted = Boolean((opts.previousSnapshot as PageShadowReadoutSnapshot | undefined)?.started);
  const startOverdue = !alreadyStarted && opts.now >= PAGE_SHADOW_START_OVERDUE_MS;
  const notStartedCause =
    "No classify:page-shadow:v1 rows 24h+ after PR #13177 merged; check NEWS_PAGE_SHADOW_UNTIL (future UTC date) and OPENROUTER_API_KEY on ais-relay";
  const notStartedFix =
    "Set NEWS_PAGE_SHADOW_UNTIL on ais-relay (production) to a future UTC date, about 14 days out, and confirm OPENROUTER_API_KEY is set";

  if (result.error || !result.value) {
    const errMsg = result.error?.message ?? "critical page shadow Redis read failed";
    return {
      experimentId: "critical-page-shadow",
      period: opts.period,
      evaluatedAt: opts.now,
      verdict: "BROKEN",
      phase: "running",
      needsAction: true,
      nextAction: "Inspect Upstash Redis connectivity for classify:page-shadow:v1",
      cause: errMsg,
      primaryLabel: "Shadow loss rate",
      primaryValue: "n/a",
      primaryNumeric: null,
      vsPassKill: `<= ${(PAGE_SHADOW_MAX_LOSS_SHARE * 100).toFixed(0)}% loss · >= ${PAGE_SHADOW_MIN_DAYS}d`,
      windowProgress: "source error",
      guardrails: [
        {
          id: "source_error",
          label: "Redis shadow telemetry read",
          severity: "red",
          triggered: true,
          summary: errMsg,
        },
      ],
      // Carry the start marker through failed reads: the ledger keeps only eight
      // prior rows, so a gap of failed reads must not forget a trial that ran.
      snapshot: { started: alreadyStarted } satisfies PageShadowReadoutSnapshot,
      detailSlots: [
        {
          kind: "alert_card",
          label: "Critical page shadow read failed",
          severity: "red",
          lines: [errMsg],
        },
      ],
      immediateAlerts: [],
    };
  }

  const snap = result.value;
  const groups = groupPageShadowRows(snap.rows, questionSet);
  const matched = Object.values(groups).flat();

  if (
    snap.totalAsked === 0 &&
    snap.totalSkipped === 0 &&
    matched.length === 0 &&
    !snap.truncated &&
    snap.malformedRows === 0
  ) {
    return {
      experimentId: "critical-page-shadow",
      period: opts.period,
      evaluatedAt: opts.now,
      verdict: "INCONCLUSIVE",
      phase: "running",
      needsAction: startOverdue,
      nextAction: startOverdue ? notStartedFix : undefined,
      cause: startOverdue ? notStartedCause : undefined,
      primaryLabel: "Shadow loss rate",
      primaryValue: "not started",
      primaryNumeric: null,
      vsPassKill: `<= ${(PAGE_SHADOW_MAX_LOSS_SHARE * 100).toFixed(0)}% loss · ${PAGE_SHADOW_TARGET_DAYS}d trial`,
      windowProgress: "awaiting NEWS_PAGE_SHADOW_UNTIL",
      guardrails: [
        {
          id: "loss_rate",
          label: "Headlines without model decision (>5%)",
          severity: "red",
          triggered: false,
          immediateAlert: true,
          summary: "Trial not started yet",
        },
        {
          id: "trial_not_started",
          label: "Trial has not started since merge",
          severity: "amber",
          triggered: startOverdue,
          summary: startOverdue ? notStartedCause : "Trial not started yet",
        },
        {
          id: "stalled_ingestion",
          label: "Zero headlines asked yesterday",
          severity: "amber",
          triggered: false,
          summary: "Trial not started yet",
        },
        {
          id: "truncated_read",
          label: "Truncated or malformed Redis rows",
          severity: "amber",
          triggered: false,
          summary: "None",
        },
      ],
      snapshot: { started: alreadyStarted } satisfies PageShadowReadoutSnapshot,
      detailSlots: [
        {
          kind: "note",
          title: "Trial not started",
          lines: [
            "No classify:page-shadow:v1 rows or counts yet.",
            "Set NEWS_PAGE_SHADOW_UNTIL on ais-relay to a future UTC date (14 days out) to start collecting shadow data.",
          ],
        },
      ],
      immediateAlerts: [],
    };
  }

  const timestamps = matched.map((r) => r.at);
  const fromAt = timestamps.length > 0 ? Math.min(...timestamps) : null;
  const toAt = timestamps.length > 0 ? Math.max(...timestamps) : null;
  const daysElapsed = fromAt !== null && toAt !== null ? (toAt - fromAt) / DAY_MS : 0;

  const denominator = Math.max(1, snap.totalAsked + snap.totalSkipped);
  const lossShare = (snap.totalFailed + snap.totalSkipped) / denominator;
  const lossOverCap = lossShare > PAGE_SHADOW_MAX_LOSS_SHARE;

  const firstDay = snap.days.find((d) => d.asked > 0)?.day ?? null;
  const calendarDaysSinceStart =
    firstDay !== null
      ? Math.max(0, Math.floor((Date.parse(`${opts.date}T00:00:00Z`) - Date.parse(`${firstDay}T00:00:00Z`)) / DAY_MS))
      : 0;
  const completedDaysWithData = snap.days.filter((d) => d.day < opts.date && d.asked > 0).length;
  // A 14-day trial that starts mid-day and stops at NEWS_PAGE_SHADOW_UNTIL has
  // a headline span slightly under 14.0d (e.g. 13.7d), so also treat the trial
  // as ready once 14 calendar days have elapsed since its first active day (or
  // 14 completed UTC days were recorded) with at least MIN_DAYS of headline span.
  const readyToScore =
    daysElapsed >= PAGE_SHADOW_TARGET_DAYS ||
    (daysElapsed >= PAGE_SHADOW_MIN_DAYS &&
      (calendarDaysSinceStart >= PAGE_SHADOW_TARGET_DAYS || completedDaysWithData >= PAGE_SHADOW_TARGET_DAYS));

  const yesterday = addUtcDays(opts.date, -1);
  const yesterdayCounts = snap.days.find((d) => d.day === yesterday);
  const stalled =
    !readyToScore &&
    firstDay !== null &&
    yesterday >= firstDay &&
    (yesterdayCounts?.asked ?? 0) === 0;

  const hasReadIssue = snap.truncated || snap.malformedRows > 0;

  const lowered = matched.filter(
    (row) => row.guarded && row.llm === "critical" && pageDecision(row) !== null,
  );
  const loweredHeldBack = lowered.filter((row) => !pageDecision(row)).length;

  const guardrails: GuardrailResult[] = [
    {
      id: "loss_rate",
      label: "Headlines without model decision (>5%)",
      severity: "red",
      triggered: lossOverCap,
      immediateAlert: true,
      summary: `${fmtPct(lossShare)} (${(snap.totalFailed + snap.totalSkipped).toLocaleString("en-US")} of ${(snap.totalAsked + snap.totalSkipped).toLocaleString("en-US")})`,
    },
    {
      id: "trial_not_started",
      label: "Trial has not started since merge",
      severity: "amber",
      triggered: false,
      summary: "Trial started",
    },
    {
      id: "stalled_ingestion",
      label: "Zero headlines asked yesterday",
      severity: "amber",
      triggered: stalled,
      summary: stalled
        ? `0 headlines asked on ${yesterday} UTC (trial started ${firstDay})`
        : yesterdayCounts
          ? `${yesterdayCounts.asked.toLocaleString("en-US")} asked on ${yesterday} UTC`
          : `Trial started ${firstDay ?? "today"}`,
    },
    {
      id: "truncated_read",
      label: "Truncated or malformed Redis rows",
      severity: "amber",
      triggered: hasReadIssue,
      summary: hasReadIssue
        ? [
            snap.truncated ? `read ${snap.rows.length}/${snap.listLength} rows` : "",
            snap.malformedRows > 0 ? `${snap.malformedRows} malformed` : "",
          ]
            .filter(Boolean)
            .join(", ")
        : `${snap.rows.length.toLocaleString("en-US")} rows clean`,
    },
  ];

  const truncatedSummary = () =>
    guardrails.find((g) => g.id === "truncated_read")?.summary ?? "";

  const immediateAlerts: ImmediateAlertTrigger[] = [];
  if (lossOverCap) {
    immediateAlerts.push({
      eventKey: "critical_page_shadow_loss_over_5pct",
      dedupeScope: "period",
      label: "Critical page shadow loss rate > 5%",
      subjectDetail: `loss ${fmtPct(lossShare)} (>5% invalidates trial)`,
      summary: `Critical page shadow loss rate hit ${fmtPct(lossShare)} (${snap.totalFailed} failed + ${snap.totalSkipped} skipped out of ${snap.totalAsked + snap.totalSkipped}), above the 5% trial validity cap.`,
    });
  }

  let verdict: ReadoutVerdict = "INCONCLUSIVE";
  let needsAction = false;
  let nextAction: string | undefined;
  let cause: string | undefined;

  if (lossOverCap) {
    verdict = "BROKEN";
    needsAction = true;
    cause = `Loss rate ${fmtPct(lossShare)} exceeds 5% cap`;
    nextAction = "Inspect ais-relay [page-shadow] logs (OpenRouter errors, quota, or Redis write failures)";
  } else if (readyToScore) {
    needsAction = true;
    cause = `${daysElapsed.toFixed(1)}d collected (${groups.todayOnly.length} today-only, ${groups.modelsOnly.length} models-only)`;
    nextAction = "Run node scripts/report-critical-page-shadow.mjs --export <dir> and score the 14-day trial";
  } else if (stalled) {
    needsAction = true;
    cause =
      daysElapsed >= PAGE_SHADOW_MIN_DAYS
        ? `0 headlines asked on ${yesterday} UTC after ${daysElapsed.toFixed(1)}d`
        : `0 headlines asked on ${yesterday} UTC`;
    nextAction =
      daysElapsed >= PAGE_SHADOW_MIN_DAYS
        ? "Trial reached >=7d and stopped receiving rows; export & score or check NEWS_PAGE_SHADOW_UNTIL"
        : "Check ais-relay [page-shadow] logs and NEWS_PAGE_SHADOW_UNTIL";
  } else if (hasReadIssue) {
    needsAction = true;
    cause = truncatedSummary();
    nextAction = "Inspect classify:page-shadow:v1 list size or malformed rows before scoring";
  }

  const detailSlots: DetailSlot[] = [];
  if (hasReadIssue) {
    detailSlots.push({
      kind: "alert_card",
      label: "Partial shadow read",
      severity: "amber",
      lines: [
        `Disagreement counts below are partial: ${truncatedSummary()}.`,
      ],
    });
  }
  detailSlots.push(
    {
      kind: "facts",
      accent: lossOverCap ? "red" : stalled || hasReadIssue ? "amber" : "green",
      title: `Shadow summary (${questionSet} · ${daysElapsed.toFixed(1)}d / ${PAGE_SHADOW_TARGET_DAYS}d)`,
      rows: [
        {
          label: "Volume (asked / failed / skipped)",
          value: `${snap.totalAsked.toLocaleString("en-US")} / ${snap.totalFailed.toLocaleString("en-US")} / ${snap.totalSkipped.toLocaleString("en-US")} (${fmtPct(lossShare)} loss)`,
        },
        {
          label: "Both page",
          value: groups.bothPage.length.toLocaleString("en-US"),
        },
        {
          label: "Only today's path pages",
          value: groups.todayOnly.length.toLocaleString("en-US"),
        },
        {
          label: "Only models page (Jev → Gemini)",
          value: groups.modelsOnly.length.toLocaleString("en-US"),
        },
        {
          label: "Jev alone would page (Gemini held back)",
          value: groups.oneModel.length.toLocaleString("en-US"),
        },
        {
          label: "Rule-lowered criticals also held back",
          value: `${loweredHeldBack} of ${lowered.length}`,
        },
      ],
      note: `${matched.length.toLocaleString("en-US")} unique titles logged (${groups.failed.length} without model decision). Final verdict requires blind two-labeller scoring via report-critical-page-shadow.mjs.`,
    },
  );

  if (snap.days.length > 0) {
    const recentDays = [...snap.days].reverse().slice(0, DAILY_TABLE_LIMIT);
    detailSlots.push({
      kind: "table",
      accent: lossOverCap ? "red" : stalled ? "amber" : "green",
      title: `Daily volume (newest ${recentDays.length} day${recentDays.length === 1 ? "" : "s"})`,
      headers: ["Day (UTC)", "Asked", "Failed", "Skipped", "Loss %"],
      rows: recentDays.map((d) => {
        const denom = Math.max(1, d.asked + d.skipped);
        const dayLoss = (d.failed + d.skipped) / denom;
        return [
          d.day,
          d.asked.toLocaleString("en-US"),
          d.failed.toLocaleString("en-US"),
          d.skipped.toLocaleString("en-US"),
          fmtPct(dayLoss),
        ];
      }),
    });
  }

  if (groups.todayOnly.length > 0) {
    detailSlots.push({
      kind: "list",
      title: `Newest: only today's path pages (up to ${SAMPLE_HEADLINE_LIMIT} of ${groups.todayOnly.length})`,
      accent: "amber",
      items: groups.todayOnly
        .slice(-SAMPLE_HEADLINE_LIMIT)
        .reverse()
        .map((row) => ({
          headline: row.title,
          meta: `${row.source || "unknown"} · [${row.llm}${row.guarded ? ", rule" : ""}] · ${fmtUtcShort(row.at)}`,
        })),
    });
  }

  if (groups.modelsOnly.length > 0) {
    detailSlots.push({
      kind: "list",
      title: `Newest: only models page (up to ${SAMPLE_HEADLINE_LIMIT} of ${groups.modelsOnly.length})`,
      accent: "amber",
      items: groups.modelsOnly
        .slice(-SAMPLE_HEADLINE_LIMIT)
        .reverse()
        .map((row) => ({
          headline: row.title,
          meta: `${row.source || "unknown"} · [${row.llm}${row.guarded ? ", rule" : ""}] · ${fmtUtcShort(row.at)}`,
        })),
    });
  }

  if (readyToScore && !lossOverCap) {
    detailSlots.push({
      kind: "note",
      title: "Ready for blind scoring",
      accent: "green",
      lines: [
        "Export sample: node scripts/report-critical-page-shadow.mjs --export /tmp/page-shadow-score",
        "Score verdict: node scripts/report-critical-page-shadow.mjs --score /tmp/page-shadow-score <labels-a> <labels-b>",
      ],
    });
  }

  return {
    experimentId: "critical-page-shadow",
    period: opts.period,
    evaluatedAt: opts.now,
    verdict,
    phase: "running",
    needsAction,
    nextAction,
    cause,
    primaryLabel: "Shadow loss rate",
    primaryValue: `${fmtPct(lossShare)} (${groups.todayOnly.length} today-only · ${groups.modelsOnly.length} models-only)`,
    primaryNumeric: Number((lossShare * 100).toFixed(2)),
    vsPassKill: `<= ${(PAGE_SHADOW_MAX_LOSS_SHARE * 100).toFixed(0)}% loss · >= ${PAGE_SHADOW_MIN_DAYS}d · blind score`,
    windowProgress: `${daysElapsed.toFixed(1)}/${PAGE_SHADOW_TARGET_DAYS}d`,
    guardrails,
    snapshot: {
      started: true,
      daysElapsed: Number(daysElapsed.toFixed(2)),
      totalAsked: snap.totalAsked,
      totalFailed: snap.totalFailed,
      totalSkipped: snap.totalSkipped,
      lossShare: Number(lossShare.toFixed(4)),
      bothPage: groups.bothPage.length,
      todayOnly: groups.todayOnly.length,
      modelsOnly: groups.modelsOnly.length,
      oneModel: groups.oneModel.length,
      failed: groups.failed.length,
    },
    detailSlots,
    immediateAlerts,
  };
}

export const criticalPageShadowSpec: ReadoutSpecDefinition = {
  id: "critical-page-shadow",
  title: "Critical headline page shadow (Jev → Gemini)",
  linkedIssue: 13177,
  hypothesis:
    "Cascading Jev 1.14 into Gemini Decision 2 on four WorldMonitor-scoped yes/no questions beats the current LLM critical label plus regex guards on both missed events and wrong pages.",
  primaryMetric: { id: "page_shadow_loss_pct", label: "Shadow loss rate", unit: "%" },
  guardrails: [
    {
      id: "loss_rate",
      label: "Headlines without model decision (>5%)",
      severity: "red",
      immediateAlert: true,
    },
    {
      id: "trial_not_started",
      label: "Trial has not started since merge",
      severity: "amber",
    },
    {
      id: "stalled_ingestion",
      label: "Zero headlines asked yesterday",
      severity: "amber",
    },
    {
      id: "truncated_read",
      label: "Truncated or malformed Redis rows",
      severity: "amber",
    },
  ],
  passLine:
    "Blind two-labeller score shows <= today's missed events, <= today's wrong pages, and 95% error-delta CI < 0 (after >=7d, >=100 clear pages, <=5% loss)",
  killLine: "Loss rate > 5% (invalidates trial) or blind score fails both replace and hold-back bars",
  window: { kind: "rolling", days: PAGE_SHADOW_TARGET_DAYS },
  retireOnFinal: false,
  frozenBaseline: "Today's LLM critical label after running-tally, live-blog, and non-event guards",
  minimumSample: ">= 7 days and >= 100 clear events to page, <= 5% failed/skipped",
  dataSources: ["redis-shadow"],
  cadence: { kind: "daily" },
  schedule: {
    upstream: "Continuous ais-relay page-shadow observer (classify:page-shadow:v1, opt-in via NEWS_PAGE_SHADOW_UNTIL)",
  },

  async evaluate(ctx: SpecRunContext): Promise<SpecEvaluation> {
    const result = await fetchPageShadowSnapshot({
      redisUrl: ctx.env?.UPSTASH_REDIS_REST_URL,
      redisToken: ctx.env?.UPSTASH_REDIS_REST_TOKEN,
      fetchImpl: ctx.fetchImpl,
      budgetMs: Math.min(ctx.budgetMs, 60_000),
      now: ctx.now,
    });
    return evaluateCriticalPageShadow(result, {
      period: ctx.period,
      date: ctx.date,
      now: ctx.now,
      previousSnapshot: ctx.previousSnapshot,
    });
  },
};

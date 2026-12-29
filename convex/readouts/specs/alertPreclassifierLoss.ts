import {
  type PreclassifierFailureSentinel,
  type PreclassifierSummary,
  type PreclassifierWindowSnapshot,
  fetchPreclassifierWindow,
} from "../adapters/redisShadow";
import type {
  AdapterResult,
  DetailSlot,
  GuardrailResult,
  ImmediateAlertTrigger,
  ReadoutPhase,
  ReadoutSpecDefinition,
  ReadoutVerdict,
  SpecEvaluation,
  SpecRunContext,
} from "../types";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/**
 * Restarted at 2026-12-15 (#12383). Dec 6-12 all had Google gaps over the
 * 90-min limit, which cannot be re-audited: before #12328 the runner was
 * throttled, and after it one throttled batch under the old 55-min claim and
 * 15-min backoff still left a 105-min gap on Dec 12. Dec 15 is the first full
 * day after the 30-min claim and 5-min backoff ship.
 */
export const PRECLASSIFIER_WINDOW = { start: "2026-12-15", days: 7 } as const;
/** Pinned to scripts/lib/alert-reference-capture.mjs DIGEST_ITEMS_PER_FEED. */
export const CURRENT_FEED_CAP = 5;
export const MAX_CAPTURE_GAP_MS = 60 * 60_000;
export const MAX_GOOGLE_GAP_MS = 90 * 60_000;
const AUDIT_RUN_AFTER_DAY_START_MS = 2 * DAY_MS + 13.25 * HOUR_MS;
const AUDIT_RUN_GRACE_MS = 1.75 * HOUR_MS;
export const RUN_OVERDUE_MS = AUDIT_RUN_AFTER_DAY_START_MS + AUDIT_RUN_GRACE_MS;
const SCORE_LOG_RETENTION_MS = 7 * DAY_MS;
const MAX_LISTED_STORIES = 25;

export type PreclassifierDayStatus =
  | "lost_critical"
  | "incomplete"
  | "clean"
  | "missing"
  | "pending"
  | "failed";

export type PreclassifierWindowVerdict = "close" | "change_cap" | "redo" | "running" | "broken";

export interface PreclassifierWindowRow {
  day: string;
  status: PreclassifierDayStatus;
  summary: PreclassifierSummary | null;
  failureSentinel: PreclassifierFailureSentinel | null;
}

export interface PreclassifierWindowState {
  rows: PreclassifierWindowRow[];
  verdict: PreclassifierWindowVerdict;
  capChanges: Array<{ feed: string; cap: number | null; stories: number }>;
  otherGates: Record<string, number>;
}

const minutes = (ms: number) => `${Math.round(ms / 60_000)} min`;
function lossMeta(item: PreclassifierSummary["lostCritical"][number]): string {
  const seen = new Date(item.firstSeenAt).toISOString().slice(0, 16).replace("T", " ");
  const gate = item.gate === "late_reference" ? "late_reference (outside alert pool window)" : item.gate;
  return `first reference ${seen} UTC · gate ${gate} · best digest evidence: ${item.feeds.join(", ")} · rank ${item.rank ?? "unknown"}`;
}
const gateList = (gates: Record<string, number>) =>
  Object.entries(gates)
    .map(([gate, n]) => `${gate}=${n}`)
    .join(", ") || "none";
const redoBy = (day: string) =>
  new Date(Date.parse(`${day}T00:00:00Z`) + SCORE_LOG_RETENTION_MS).toISOString().slice(0, 10);
const settlesOn = (day: string) =>
  new Date(Date.parse(`${day}T00:00:00Z`) + 2 * DAY_MS).toISOString().slice(5, 10);

/** Incomplete reasons that re-running `alert-preclassifier-audit` can fix. */
export function dayReauditableReasons(s: PreclassifierSummary): string[] {
  const reasons: string[] = [];
  if (s.pendingRetrospectives) reasons.push(`${s.pendingRetrospectives} critical headlines await Google News verification`);
  if (!s.settled && !s.pendingRetrospectives) reasons.push("audited with --unsettled, before the day's late copies arrived");
  if (!s.classifier.llm) {
    reasons.push("run with --no-llm: severities are the keyword level only");
  } else if (!s.classifier.ready) {
    reasons.push("no LLM key: severities fell back to the keyword level");
  } else if (s.classifier.fallbacks > 0) {
    reasons.push(
      `${s.classifier.fallbacks} of ${s.classifier.wanted} classify-event calls failed and fell back to the keyword level`,
    );
  }
  return reasons;
}

/** Historical capture-gap reasons that re-running the audit workflow cannot retroactively fix. */
export function dayCaptureGapReasons(s: PreclassifierSummary): string[] {
  const reasons: string[] = [];
  if (s.coverage.partial) reasons.push("capture started late or never ran this day");
  if (s.coverage.largestGapMs > MAX_CAPTURE_GAP_MS) {
    reasons.push(`a ${minutes(s.coverage.largestGapMs)} gap between captures`);
  }
  if (s.coverage.googleLargestGapMs > MAX_GOOGLE_GAP_MS) {
    reasons.push(`a ${minutes(s.coverage.googleLargestGapMs)} gap between Google captures`);
  }
  return reasons;
}

export function dayIncompleteReasons(s: PreclassifierSummary): string[] {
  return [...dayReauditableReasons(s), ...dayCaptureGapReasons(s)];
}

export function dayStatus(s: PreclassifierSummary): Exclude<PreclassifierDayStatus, "missing" | "pending" | "failed"> {
  if (s.lost.critical > 0) return "lost_critical";
  return dayIncompleteReasons(s).length > 0 ? "incomplete" : "clean";
}

export function windowDays(window: { start: string; days: number } = PRECLASSIFIER_WINDOW): string[] {
  const start = Date.parse(`${window.start}T00:00:00Z`);
  return Array.from({ length: window.days }, (_, i) =>
    new Date(start + i * DAY_MS).toISOString().slice(0, 10),
  );
}

function capChangesFor(
  summaries: PreclassifierSummary[],
): Array<{ feed: string; cap: number | null; stories: number }> {
  const caps = new Map<string, { feed: string; cap: number | null; stories: number }>();
  for (const summary of summaries) {
    for (const n of summary.capNeed) {
      const prev = caps.get(n.feed) ?? { feed: n.feed, cap: null, stories: 0 };
      prev.stories += n.stories;
      if (n.cap !== null) prev.cap = Math.max(prev.cap ?? 0, n.cap);
      caps.set(n.feed, prev);
    }
  }
  return [...caps.values()].sort((a, b) => (b.cap ?? 0) - (a.cap ?? 0) || a.feed.localeCompare(b.feed));
}

export function computeWindowState(
  snapshot: PreclassifierWindowSnapshot,
  now: number,
  window: { start: string; days: number } = PRECLASSIFIER_WINDOW,
): PreclassifierWindowState {
  const rows: PreclassifierWindowRow[] = windowDays(window).map((day) => {
    const summary = snapshot.summariesByDay[day] ?? null;
    const failureSentinel = snapshot.failureSentinelsByDay[day] ?? null;
    if (summary) return { day, status: dayStatus(summary), summary, failureSentinel: null };
    if (failureSentinel) return { day, status: "failed", summary: null, failureSentinel };
    const overdue = now >= Date.parse(`${day}T00:00:00Z`) + RUN_OVERDUE_MS;
    return {
      day,
      status: overdue ? "missing" : "pending",
      summary: null,
      failureSentinel: null,
    };
  });

  const summaries = rows.flatMap((r) => (r.summary ? [r.summary] : []));
  const otherGates: Record<string, number> = {};
  for (const summary of summaries) {
    for (const s of summary.lostCritical) {
      if (s.gate !== "feed_cap") otherGates[s.gate] = (otherGates[s.gate] ?? 0) + 1;
    }
  }

  const statuses = rows.map((r) => r.status);
  let verdict: PreclassifierWindowVerdict;
  if (statuses.includes("failed")) verdict = "broken";
  else if (statuses.includes("lost_critical")) verdict = "change_cap";
  else if (statuses.includes("pending")) verdict = "running";
  else verdict = statuses.every((s) => s === "clean") ? "close" : "redo";

  return { rows, verdict, capChanges: capChangesFor(summaries), otherGates };
}

const STATUS_LABEL: Record<PreclassifierDayStatus, string> = {
  lost_critical: "LOST CRITICAL",
  incomplete: "incomplete",
  clean: "clean",
  missing: "missing",
  pending: "not audited yet",
  failed: "AUDIT FAILED",
};

export function evaluateAlertPreclassifierLoss(
  result: AdapterResult<PreclassifierWindowSnapshot>,
  opts: { period: string; now: number; window?: { start: string; days: number } },
): SpecEvaluation {
  if (result.error || !result.value) {
    const errMsg = result.error?.message ?? "redis-shadow adapter failed";
    return {
      experimentId: "alert-preclassifier-loss",
      period: opts.period,
      evaluatedAt: opts.now,
      verdict: "BROKEN",
      phase: "running",
      needsAction: true,
      nextAction: "Inspect Redis pre-classifier summary keys for #11492",
      cause: errMsg,
      primaryLabel: "Lost critical (7d)",
      primaryValue: "n/a",
      primaryNumeric: null,
      vsPassKill: "source error (redis-shadow)",
      windowProgress: "7d window",
      guardrails: [
        {
          id: "source_error",
          label: "Redis read failed",
          severity: "red",
          triggered: true,
          summary: errMsg,
        },
      ],
      detailSlots: [
        { kind: "alert_card", label: "Source failure", severity: "red", lines: [errMsg] },
      ],
      immediateAlerts: [],
    };
  }

  const win = opts.window ?? PRECLASSIFIER_WINDOW;
  const state = computeWindowState(result.value, opts.now, win);
  const totalDays = state.rows.length;
  const auditedRows = state.rows.filter((r) => r.summary !== null);
  const latestAudited = auditedRows[auditedRows.length - 1] ?? null;
  const failedRows = state.rows.filter((r) => r.status === "failed");
  const lostRows = state.rows.filter((r) => r.status === "lost_critical");
  // Include days that lost a critical story AND are incomplete (e.g. settled=false)
  // because dayStatus prioritizes "lost_critical" ahead of "incomplete".
  const reauditableRows = state.rows.filter(
    (r) =>
      r.status === "missing" ||
      (r.summary !== null && dayReauditableReasons(r.summary).length > 0),
  );
  const captureGapOnlyRows = state.rows.filter(
    (r) =>
      r.summary !== null &&
      dayReauditableReasons(r.summary).length === 0 &&
      dayCaptureGapReasons(r.summary).length > 0,
  );
  const redoRows = [...reauditableRows, ...captureGapOnlyRows];
  const pendingVerification = reauditableRows.some((r) => r.summary?.pendingRetrospectives);
  const hasPending = state.rows.some((r) => r.status === "pending");
  const totalLostCritical = auditedRows.reduce((sum, r) => sum + (r.summary?.lost.critical ?? 0), 0);
  const excluded = auditedRows.reduce((sum, r) => sum + (r.summary?.excludedRetrospectives ?? 0), 0);

  const incompleteSummaryParts: string[] = [];
  if (reauditableRows.length > 0) {
    incompleteSummaryParts.push(
      `${reauditableRows.length} day(s) need redo: ${reauditableRows.map((r) => r.day).join(", ")}`,
    );
  }
  if (captureGapOnlyRows.length > 0) {
    incompleteSummaryParts.push(
      `${captureGapOnlyRows.length} day(s) had capture gaps (cannot be re-audited): ${captureGapOnlyRows.map((r) => r.day).join(", ")}`,
    );
  }

  const guardrails: GuardrailResult[] = [
    {
      id: "audit_run_failed",
      label: "Audit workflow crash",
      severity: "red",
      triggered: failedRows.length > 0,
      immediateAlert: true,
      summary:
        failedRows.length > 0
          ? `Audit crashed on ${failedRows.map((r) => r.day).join(", ")}`
          : "No workflow crash sentinels",
    },
    {
      id: "lost_critical",
      label: "Lost critical stories",
      severity: "red",
      triggered: totalLostCritical > 0,
      immediateAlert: true,
      summary:
        totalLostCritical > 0
          ? `${totalLostCritical} critical story/stories lost before classifier`
          : "0 critical stories lost",
    },
    {
      id: "incomplete_or_missing_day",
      label: "Incomplete or missing day",
      severity: "amber",
      triggered: redoRows.length > 0,
      summary:
        incompleteSummaryParts.length > 0
          ? incompleteSummaryParts.join("; ")
          : "All audited days complete",
    },
  ];

  const immediateAlerts: ImmediateAlertTrigger[] = [];
  for (const row of failedRows) {
    const sentinel = row.failureSentinel!;
    immediateAlerts.push({
      eventKey: `audit_failed_${row.day}`,
      dedupeScope: "event",
      label: "Pre-classifier audit failed",
      subjectDetail: `Alert loss audit ${row.day}: workflow crashed`,
      summary: `Pre-classifier audit failed for ${row.day}: ${sentinel.reason}${sentinel.runUrl ? ` (${sentinel.runUrl})` : ""}.`,
    });
  }
  if (lostRows.length > 0) {
    const latestLost = lostRows[lostRows.length - 1]!;
    const s = latestLost.summary!;
    // Page only the latest affected day. The digest lists all days. A retry
    // can deliver an older snapshot, so date it and reserve the confirmed key.
    const pending = !!s.pendingRetrospectives;
    const count = `${s.lost.critical} critical ${s.lost.critical === 1 ? "story" : "stories"}`;
    const gates = gateList(s.gates);
    immediateAlerts.push({
      eventKey: `${pending ? "verification_pending" : "lost_critical"}_${latestLost.day}`,
      dedupeScope: "event",
      label: pending ? "Critical alert verification pending" : "Lost critical alerts before classifier",
      subjectDetail: `Alert loss audit ${latestLost.day}: ${pending ? "provisional result" : `${s.lost.critical} critical lost before classifier`}`,
      summary: pending
        ? `The ${opts.period} readout flagged ${count} as possible losses on ${latestLost.day} (gates: ${gates}). Google News verification was incomplete. Check the latest daily digest. If still pending, rerun alert-preclassifier-audit via workflow_dispatch for ${latestLost.day} before ${redoBy(latestLost.day)}.`
        : `${count} never reached the classifier on ${latestLost.day} (gates: ${gates}).`,
      detailSlots: [
        {
          kind: "list",
          title: `${pending ? "Provisional critical losses" : "Lost critical stories"} (${latestLost.day})`,
          accent: "red",
          items: s.lostCritical.slice(0, MAX_LISTED_STORIES).map((item) => ({
            headline: item.title,
            meta: lossMeta(item),
          })),
        },
      ],
    });
  }

  let verdict: ReadoutVerdict;
  let phase: ReadoutPhase = "running";
  let needsAction = false;
  let nextAction: string | undefined;
  let cause: string | undefined;

  if (state.verdict === "broken") {
    verdict = "BROKEN";
    phase = "running";
    needsAction = true;
    cause = `Audit workflow failed for ${failedRows.map((r) => `${r.day} (${r.failureSentinel?.reason ?? "crash"})`).join("; ")}`;
    nextAction = `Inspect alert-preclassifier-audit workflow and rerun for ${failedRows.map((r) => r.day).join(", ")} before retention expires`;
  } else if (state.verdict === "change_cap") {
    verdict = "KILL";
    // Keep KILL provisional (running) while any day is pending or re-auditable
    // so the full 7-day cap-sizing table finishes before retiring; non-redoable
    // historical capture gaps should not block finalization once all days settle.
    phase = hasPending || reauditableRows.length > 0 ? "running" : "final";
    needsAction = true;
    const caps = state.capChanges
      .filter((c) => c.cap !== null)
      .map((c) => `${c.feed} >= ${c.cap}`);
    const other = Object.keys(state.otherGates).length
      ? ` Other gates: ${gateList(state.otherGates)}.`
      : "";
    const redoNote =
      reauditableRows.length > 0
        ? ` Also redo ${reauditableRows.map((r) => r.day).join(", ")} before ${redoBy(reauditableRows[0]!.day)}.`
        : "";
    const gapNote =
      captureGapOnlyRows.length > 0
        ? ` Note: ${captureGapOnlyRows.map((r) => r.day).join(", ")} had historical capture gaps (cannot be re-audited).`
        : "";
    cause = `${totalLostCritical} critical lost across ${lostRows.map((r) => r.day).join(", ")}.${other}`;
    nextAction =
      (pendingVerification
        ? "Resume Google News verification via alert-preclassifier-audit workflow_dispatch before changing caps."
        : caps.length
        ? `Change per-feed cap (#11492, now ${CURRENT_FEED_CAP}): ${caps.join("; ")}`
        : `Inspect non-cap lost critical gates (#11492): ${gateList(state.otherGates)}`) +
      redoNote +
      gapNote;
  } else if (state.verdict === "close") {
    verdict = "PASS";
    phase = "final";
    needsAction = true;
    cause = `All ${totalDays} days clean with 0 lost critical stories`;
    nextAction = `Close #11492 (${totalDays}/${totalDays} days clean, 0 lost critical)`;
  } else if (reauditableRows.length > 0) {
    verdict = "INCONCLUSIVE";
    phase = "running";
    needsAction = true;
    cause = `${reauditableRows.length} day(s) missing or need re-audit (${reauditableRows.map((r) => r.day).join(", ")})`;
    nextAction = `Redo ${reauditableRows.length} day(s) via workflow_dispatch before ${redoBy(reauditableRows[0]!.day)}`;
  } else if (captureGapOnlyRows.length > 0) {
    // Historical capture gaps cannot be retroactively fixed by workflow_dispatch;
    // avoid paging mid-window while remaining days are still settling.
    verdict = "INCONCLUSIVE";
    phase = "running";
    needsAction = !hasPending;
    cause = `${captureGapOnlyRows.length} day(s) had capture gaps (${captureGapOnlyRows.map((r) => r.day).join(", ")})`;
    nextAction = hasPending
      ? undefined
      : `Capture gap on ${captureGapOnlyRows.map((r) => r.day).join(", ")} cannot be re-audited; extend window or review remaining clean days (#11492)`;
  } else if (auditedRows.length === 0) {
    verdict = "INCONCLUSIVE";
    phase = "running";
    needsAction = false;
    cause = `Awaiting first settled day audit (0/${totalDays}d audited)`;
  } else {
    verdict = "PASS";
    phase = "running";
    needsAction = false;
  }

  const primaryValue = `${totalLostCritical} lost critical (${auditedRows.length}/${totalDays}d)`;
  const vsPassKill = `pass 0/7d clean · kill >=1 lost critical`;
  const windowProgress =
    phase === "final"
      ? `final (${totalDays}/${totalDays}d)`
      : `day ${auditedRows.length} of ${totalDays} audited`;

  const detailSlots: DetailSlot[] = [];

  if (failedRows.length > 0) {
    detailSlots.push({
      kind: "alert_card",
      label: "Audit workflow failed",
      severity: "red",
      lines: failedRows.map(
        (r) =>
          `${r.day}: ${r.failureSentinel?.reason ?? "unknown failure"}${r.failureSentinel?.runUrl ? ` (${r.failureSentinel.runUrl})` : ""}`,
      ),
    });
  }

  if (latestAudited?.summary) {
    const s = latestAudited.summary;
    const reasons = dayIncompleteReasons(s);
    if (reasons.length > 0) {
      detailSlots.push({
        kind: "alert_card",
        label: `Coverage incomplete (${s.day})`,
        severity: "amber",
        lines: reasons,
      });
    }

    detailSlots.push({
      kind: "facts",
      title: `Latest audited day (${s.day}) — lost before classifier`,
      accent: s.lost.critical > 0 ? "red" : reasons.length > 0 ? "amber" : "green",
      rows: [
        {
          label: "Reference",
          value: `${s.referenceStories.alertable} alertable (${s.referenceStories.all} all languages)`,
        },
        { label: "Lost", value: `${s.lost.stories} total` },
        { label: "Critical / High", value: `${s.lost.critical} lost critical · ${s.lost.high} lost high` },
        { label: "By gate", value: gateList(s.gates) },
        { label: "Not alertable", value: `${s.notAlertableLost} lost (${gateList(s.notAlertGates)})` },
      ],
      note: s.classifier.ready
        ? `classify-event verdicts: ${s.classifier.verdicts}/${s.classifier.wanted}, ${s.classifier.fallbacks} keyword fallbacks, ${s.fuzzyCritical} fuzzy critical`
        : "No fresh classify-event verdicts: shared LLM label / keyword fallback used.",
    });
  }

  detailSlots.push({
    kind: "table",
    title: `${totalDays}-day window (${state.rows[0]?.day} to ${state.rows[totalDays - 1]?.day})`,
    accent:
      state.verdict === "change_cap" || state.verdict === "broken"
        ? "red"
        : redoRows.length > 0
          ? "amber"
          : "green",
    headers: ["Day", "Reference", "Lost", "Critical", "Capture gap", "Google gap", "Status"],
    rows: state.rows.map((r) => {
      const x = r.summary;
      const statusText = x?.pendingRetrospectives
        ? "PROVISIONAL · Google News verification pending"
        : r.status === "pending" ? `settles ${settlesOn(r.day)} 12:00 UTC` : STATUS_LABEL[r.status];
      return [
        r.day,
        x ? String(x.referenceStories.alertable) : "—",
        x ? String(x.lost.stories) : "—",
        x ? String(x.lost.critical) : "—",
        // Google gaps have their own limit, so a day can be incomplete while
        // its capture gap is fine; both are shown.
        x ? minutes(x.coverage.largestGapMs) : "—",
        x ? minutes(x.coverage.googleLargestGapMs) : "—",
        statusText,
      ];
    }),
    note: (excluded ? `Excluded retrospective headlines across audited days: ${excluded}. ` : "") +
      `A day is complete when its largest capture gap is at most ${minutes(MAX_CAPTURE_GAP_MS)} and its largest Google gap at most ${minutes(MAX_GOOGLE_GAP_MS)}. Each UTC day settles 36h after the day ends and is audited at 12:15 UTC (D+2), so 02:00 UTC digests reflect through D−3.`,
  });

  const allLostCritical = auditedRows.flatMap((r) =>
    (r.summary?.lostCritical ?? []).map((item) => ({ day: r.day, ...item })),
  );
  if (allLostCritical.length > 0) {
    const listed = allLostCritical.slice(0, MAX_LISTED_STORIES);
    detailSlots.push({
      kind: "list",
      title: `Lost critical stories (${allLostCritical.length})`,
      accent: "red",
      items: listed.map((x) => ({
        headline: x.title,
        meta: `audit ${x.day} · ${lossMeta(x)}`,
      })),
      note:
        allLostCritical.length > listed.length
          ? `${allLostCritical.length - listed.length} more in the run artifact.`
          : undefined,
    });
  }

  if (state.capChanges.length > 0 && !pendingVerification) {
    detailSlots.push({
      kind: "facts",
      title: `Per-feed cap sizing (current cap ${CURRENT_FEED_CAP})`,
      accent: "red",
      rows: state.capChanges.map((c) => ({
        label: c.feed,
        value: `${c.cap === null ? "unknown (no digest rank)" : `at least ${c.cap}`} · ${c.stories} lost critical ${c.stories === 1 ? "story" : "stories"}`,
      })),
    });
  }

  return {
    experimentId: "alert-preclassifier-loss",
    period: opts.period,
    evaluatedAt: opts.now,
    verdict,
    phase,
    needsAction,
    nextAction,
    cause,
    primaryLabel: "Lost critical (7d)",
    primaryValue,
    primaryNumeric: totalLostCritical,
    vsPassKill,
    windowProgress,
    guardrails,
    snapshot: {
      windowVerdict: state.verdict,
      auditedDays: auditedRows.length,
      totalLostCritical,
      redoCount: redoRows.length,
      failedCount: failedRows.length,
    },
    detailSlots,
    immediateAlerts,
  };
}

export const alertPreclassifierLossSpec: ReadoutSpecDefinition = {
  id: "alert-preclassifier-loss",
  title: "Pre-classifier critical alert loss",
  linkedIssue: 11492,
  hypothesis: "Per-feed digest cap (5) loses 0 critical alertable stories across 7 consecutive complete days.",
  primaryMetric: { id: "lost_critical_7d", label: "Lost critical (7d)", unit: "stories" },
  guardrails: [
    { id: "audit_run_failed", label: "Audit workflow crash", severity: "red", immediateAlert: true },
    { id: "lost_critical", label: "Lost critical stories", severity: "red", immediateAlert: true },
    { id: "incomplete_or_missing_day", label: "Incomplete or missing day", severity: "amber" },
  ],
  passLine: "7/7 clean days with 0 lost critical stories",
  killLine: ">= 1 lost critical story on any day",
  window: {
    kind: "fixed",
    startMs: Date.parse(`${PRECLASSIFIER_WINDOW.start}T00:00:00Z`),
    endMs: Date.parse(`${PRECLASSIFIER_WINDOW.start}T00:00:00Z`) + PRECLASSIFIER_WINDOW.days * DAY_MS,
    days: PRECLASSIFIER_WINDOW.days,
  },
  retireOnFinal: true,
  frozenBaseline: `Current per-feed cap = ${CURRENT_FEED_CAP} items/feed`,
  minimumSample: "7 consecutive complete UTC days",
  dataSources: ["redis-shadow"],
  cadence: { kind: "daily" },
  schedule: {
    upstream: "Reference capture every 20m (:07/:27/:47 UTC, Google every 30-40m); daily audit 12:15 UTC (D+2)",
    settlement: "36h after UTC day end (D+2 12:00 UTC) → 02:00 UTC digest covers through D−3",
  },

  async evaluate(ctx: SpecRunContext): Promise<SpecEvaluation> {
    const result = await fetchPreclassifierWindow({
      days: windowDays(PRECLASSIFIER_WINDOW),
      redisUrl: ctx.env?.UPSTASH_REDIS_REST_URL,
      redisToken: ctx.env?.UPSTASH_REDIS_REST_TOKEN,
      fetchImpl: ctx.fetchImpl,
      budgetMs: Math.min(ctx.budgetMs, 30_000),
      now: ctx.now,
    });
    return evaluateAlertPreclassifierLoss(result, { period: ctx.period, now: ctx.now });
  },
};

import { internal } from "../../_generated/api";
import { errorAdapterResult, okAdapterResult, toAdapterError } from "../adapters/index";
import { type UmamiEventsSnapshot, fetchUmamiDailyEvents } from "../adapters/umami";
import type { ActivePayingSubscribersSummary } from "../ledger";
import type {
  AdapterResult,
  DetailSlot,
  GuardrailResult,
  ReadoutPhase,
  ReadoutSpecDefinition,
  ReadoutVerdict,
  SpecEvaluation,
  SpecRunContext,
} from "../types";

const DAY_MS = 24 * 60 * 60 * 1000;

export const ANALYST_ADOPTION_START_MS = Date.parse("2026-11-30T00:00:00Z");
export const ANALYST_ADOPTION_WINDOW_DAYS = 14;
export const ANALYST_ADOPTION_FINAL_MS = ANALYST_ADOPTION_START_MS + ANALYST_ADOPTION_WINDOW_DAYS * DAY_MS; // 2026-12-14T00:00:00Z
export const ANALYST_BASELINE_SESSION_SHARE_PCT = 5.6;
export const ANALYST_PASS_SESSION_SHARE_PCT = 10.0;
export const ANALYST_MIN_DASHBOARD_VISITS = 1000;

export const ANALYST_USAGE_EVENTS = [
  "analyst-question-sent",
  "analyst-entry-click",
  "gate-hit",
] as const;

export const ANALYST_USAGE_PROPERTY_SPLITS = [
  { event: "analyst-question-sent", propertyName: "tier" },
  { event: "analyst-entry-click", propertyName: "tier" },
  { event: "analyst-entry-click", propertyName: "surface" },
  { event: "analyst-entry-click", propertyName: "angle" },
  { event: "gate-hit", propertyName: "feature" },
] as const;

function fmtPct(num: number, denom: number): string {
  if (denom <= 0) return "n/a";
  return `${((num / denom) * 100).toFixed(1)}%`;
}

function formatBreakdown(counts: Record<string, number>): string {
  return (
    Object.entries(counts)
      .filter(([, v]) => v > 0)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${k}=${v}`)
      .join(" · ") || "none"
  );
}

export function evaluateWmAnalystAdoption(
  umamiResult: AdapterResult<UmamiEventsSnapshot>,
  subsResult: AdapterResult<ActivePayingSubscribersSummary>,
  opts: { period: string; now: number },
): SpecEvaluation {
  const isFinal = opts.now >= ANALYST_ADOPTION_FINAL_MS;
  const elapsedDays = Math.min(
    ANALYST_ADOPTION_WINDOW_DAYS,
    Math.max(1, Math.ceil(Math.max(0, opts.now - ANALYST_ADOPTION_START_MS) / DAY_MS)),
  );

  const umamiOk = umamiResult.error === null && umamiResult.value !== null;
  const subsOk = subsResult.error === null && subsResult.value !== null;

  if (!umamiOk || !subsOk) {
    const failedSources = [!umamiOk ? "umami" : null, !subsOk ? "convex-table" : null].filter(Boolean).join(", ");
    const errParts = [
      !umamiOk ? (umamiResult.error?.message ?? "umami failed") : null,
      !subsOk ? (subsResult.error?.message ?? "entitlements query failed") : null,
    ].filter(Boolean);
    return {
      experimentId: "wm-analyst-adoption",
      period: opts.period,
      evaluatedAt: opts.now,
      verdict: "BROKEN",
      phase: "running",
      needsAction: true,
      nextAction: `Investigate failed source (${failedSources}) for #11508`,
      cause: errParts.join("; "),
      primaryLabel: "Analyst open / gate share",
      primaryValue: "n/a",
      primaryNumeric: null,
      vsPassKill: `BROKEN (${failedSources})`,
      windowProgress: `day ${elapsedDays} of ${ANALYST_ADOPTION_WINDOW_DAYS}`,
      guardrails: [
        {
          id: "umami_source",
          label: "Umami analyst events",
          severity: "red",
          triggered: !umamiOk,
          summary: umamiOk ? "ok" : (umamiResult.error?.message ?? "umami failed"),
        },
        {
          id: "convex_entitlements",
          label: "Active paying subscribers query",
          severity: "red",
          triggered: !subsOk,
          summary: subsOk ? "ok" : (subsResult.error?.message ?? "entitlements query failed"),
        },
      ],
      detailSlots: [
        {
          kind: "alert_card",
          label: "WM Analyst readout source failed",
          severity: "red",
          lines: errParts as string[],
        },
      ],
      immediateAlerts: [],
    };
  }

  const umami = umamiResult.value!;
  const subs = subsResult.value!;
  const totals = umami.totals;
  const props = umami.totalsByProperty ?? {};
  const dashboardVisits = umami.totalsByPath?.["/dashboard"]?.visits ?? 0;

  const questionsTotal = totals["analyst-question-sent"] ?? 0;
  const questionsByTier = props["analyst-question-sent"]?.tier ?? {};
  const entryClicksTotal = totals["analyst-entry-click"] ?? 0;
  const entryByTier = props["analyst-entry-click"]?.tier ?? {};
  const entryBySurface = props["analyst-entry-click"]?.surface ?? {};
  const entryByAngle = props["analyst-entry-click"]?.angle ?? {};
  const gateByFeature = props["gate-hit"]?.feature ?? {};
  const chatAnalystGateHits = gateByFeature["panel:chat-analyst"] ?? gateByFeature["chat-analyst"] ?? 0;

  // `gate-hit` with `feature="panel:chat-analyst"` fires once per non-paying session
  // (deduplicated by `Panel.viewedGatedPanels` + IntersectionObserver), matching the
  // exact 5.6% frozen baseline population in #11508 without repeat-open inflation.
  // `analyst-entry-click` fires on every open across all tiers and is reported separately
  // as an event rate rather than a session share.
  const lockedGateSharePct =
    dashboardVisits > 0 ? (chatAnalystGateHits / dashboardVisits) * 100 : null;
  const dockOpensPer100Visits =
    dashboardVisits > 0 ? (entryClicksTotal / dashboardVisits) * 100 : null;
  const questionsPerPayingSub =
    subs.activePayingCount > 0 ? questionsTotal / subs.activePayingCount : null;

  const guardrails: GuardrailResult[] = [
    {
      id: "telemetry_nonzero",
      label: "Question telemetry firing",
      severity: "amber",
      triggered: subs.activePayingCount >= 10 && questionsTotal === 0,
      summary: `${questionsTotal} analyst-question-sent events across ${subs.activePayingCount} active paying subscribers`,
    },
    {
      id: "dashboard_sample",
      label: "Dashboard session sample",
      severity: "amber",
      triggered: dashboardVisits < ANALYST_MIN_DASHBOARD_VISITS,
      summary: `${dashboardVisits.toLocaleString("en-US")} /dashboard visits (min ${ANALYST_MIN_DASHBOARD_VISITS.toLocaleString("en-US")})`,
    },
  ];

  let verdict: ReadoutVerdict;
  let phase: ReadoutPhase = isFinal ? "final" : "running";
  let needsAction = false;
  let nextAction: string | undefined;
  let cause: string | undefined;

  if (!umamiResult.coverage.complete) {
    verdict = "INCONCLUSIVE";
    phase = "running";
    needsAction = true;
    const note = umamiResult.coverage.notes.join("; ") || "Umami /dashboard path coverage incomplete/truncated";
    cause = `Incomplete Umami path coverage (${note}); refusing to score #11508 adoption on a partial denominator`;
    nextAction = "Inspect Umami /dashboard path pagination coverage for #11508";
  } else if (dashboardVisits < ANALYST_MIN_DASHBOARD_VISITS || lockedGateSharePct === null) {
    verdict = "INCONCLUSIVE";
    needsAction = isFinal;
    cause = `Insufficient /dashboard sample (${dashboardVisits} visits < ${ANALYST_MIN_DASHBOARD_VISITS})`;
    if (isFinal) nextAction = "Review #11508 (insufficient dashboard session sample)";
  } else if (!isFinal) {
    verdict = "INCONCLUSIVE";
    needsAction = false;
    cause = `Day ${elapsedDays}/${ANALYST_ADOPTION_WINDOW_DAYS}: locked-panel exposure ${lockedGateSharePct.toFixed(1)}% vs ${ANALYST_BASELINE_SESSION_SHARE_PCT}% baseline (${questionsTotal} questions sent, ${entryClicksTotal} dock opens)`;
  } else if (lockedGateSharePct >= ANALYST_PASS_SESSION_SHARE_PCT && questionsTotal > 0) {
    verdict = "PASS";
    needsAction = true;
    cause = `Non-paying locked-panel exposure ${lockedGateSharePct.toFixed(1)}% vs ${ANALYST_BASELINE_SESSION_SHARE_PCT}% baseline (${questionsTotal} questions sent, ${entryClicksTotal} dock opens)`;
    nextAction = "Record #11508 14-day adoption results and close issue";
  } else if (lockedGateSharePct <= ANALYST_BASELINE_SESSION_SHARE_PCT) {
    verdict = "KILL";
    needsAction = true;
    cause = `Non-paying locked-panel exposure ${lockedGateSharePct.toFixed(1)}% did not beat ${ANALYST_BASELINE_SESSION_SHARE_PCT}% baseline`;
    nextAction = "Review #11508 dock visibility — no lift over 5.6% baseline";
  } else if (lockedGateSharePct >= ANALYST_PASS_SESSION_SHARE_PCT) {
    verdict = "INCONCLUSIVE";
    needsAction = true;
    cause = `Non-paying locked-panel exposure ${lockedGateSharePct.toFixed(1)}% met the ${ANALYST_PASS_SESSION_SHARE_PCT}% pass line, but 0 analyst-question-sent events prevented PASS`;
    nextAction = "Verify analyst-question-sent telemetry and review #11508 adoption before closing";
  } else {
    verdict = "INCONCLUSIVE";
    needsAction = true;
    cause = `Non-paying locked-panel exposure ${lockedGateSharePct.toFixed(1)}% (above ${ANALYST_BASELINE_SESSION_SHARE_PCT}% baseline, below ${ANALYST_PASS_SESSION_SHARE_PCT}% pass line; ${questionsTotal} questions sent)`;
    nextAction = "Record #11508 14-day adoption results and decide next dock iteration";
  }

  const primaryValue =
    lockedGateSharePct !== null
      ? `${lockedGateSharePct.toFixed(1)}% (${questionsTotal} Qs)`
      : `n/a (${questionsTotal} Qs)`;

  const tierSummary = formatBreakdown(questionsByTier);
  const entryTierSummary = formatBreakdown(entryByTier);
  const entrySurfaceSummary = formatBreakdown(entryBySurface);
  const entryAngleSummary = formatBreakdown(entryByAngle);

  const detailSlots: DetailSlot[] = [
    {
      kind: "facts",
      title: "WM Analyst adoption & usage (#11508)",
      accent: verdict === "PASS" ? "green" : verdict === "KILL" ? "red" : "amber",
      rows: [
        {
          label: "Locked-panel exposure (once/session)",
          value: `${fmtPct(chatAnalystGateHits, dashboardVisits)} (${chatAnalystGateHits} gate-hits / ${dashboardVisits.toLocaleString("en-US")} /dashboard visits · baseline ${ANALYST_BASELINE_SESSION_SHARE_PCT}%)`,
        },
        {
          label: "Dock opens (all tiers, events)",
          value: `${entryClicksTotal} (${dockOpensPer100Visits !== null ? `${dockOpensPer100Visits.toFixed(1)}/100 visits · ` : ""}${entryTierSummary})`,
        },
        { label: "Entry surfaces", value: entrySurfaceSummary },
        ...(entryAngleSummary !== "none" ? [{ label: "Entry angles", value: entryAngleSummary }] : []),
        { label: "Questions sent", value: `${questionsTotal} (${tierSummary})` },
        {
          label: "Active paying subs",
          value: `${subs.activePayingCount.toLocaleString("en-US")} (${questionsPerPayingSub !== null ? `${questionsPerPayingSub.toFixed(2)} Qs/sub` : "n/a"})`,
        },
      ],
      note: subs.truncated ? "Subscriptions query hit bounded cap." : undefined,
    },
  ];

  return {
    experimentId: "wm-analyst-adoption",
    period: opts.period,
    evaluatedAt: opts.now,
    verdict,
    phase,
    needsAction,
    nextAction,
    cause,
    primaryLabel: "Locked Analyst exposure",
    primaryValue,
    primaryNumeric: lockedGateSharePct,
    vsPassKill: `baseline ${ANALYST_BASELINE_SESSION_SHARE_PCT}% · pass >= ${ANALYST_PASS_SESSION_SHARE_PCT}%`,
    windowProgress: isFinal
      ? `final (${ANALYST_ADOPTION_WINDOW_DAYS}/${ANALYST_ADOPTION_WINDOW_DAYS}d)`
      : `day ${elapsedDays} of ${ANALYST_ADOPTION_WINDOW_DAYS}`,
    guardrails,
    snapshot: {
      dashboardVisits,
      questionsTotal,
      entryClicksTotal,
      chatAnalystGateHits,
      activePayingCount: subs.activePayingCount,
      lockedGateSharePct,
      dockOpensPer100Visits,
    },
    detailSlots,
    immediateAlerts: [],
  };
}

export const wmAnalystAdoptionSpec: ReadoutSpecDefinition = {
  id: "wm-analyst-adoption",
  title: "WM Analyst persistent dock & usage (#11508)",
  linkedIssue: 11508,
  hypothesis:
    "Keeping WM Analyst one click away on every dashboard view lifts non-paying locked-panel exposure (`gate-hit` panel:chat-analyst, once/session) above the 5.6% baseline and drives paying subscriber question volume over 14 days.",
  primaryMetric: {
    id: "analyst_locked_gate_share",
    label: "Locked Analyst exposure",
    unit: "pct",
  },
  guardrails: [
    { id: "telemetry_nonzero", label: "Question telemetry firing", severity: "amber" },
    { id: "dashboard_sample", label: "Dashboard session sample", severity: "amber" },
  ],
  passLine: ">= 10.0% once-per-session locked-panel exposure (vs 5.6% baseline) with > 0 questions sent after 14 days",
  killLine: "<= 5.6% once-per-session locked-panel exposure (no lift over baseline) after 14 days",
  window: {
    kind: "fixed",
    startMs: ANALYST_ADOPTION_START_MS,
    endMs: ANALYST_ADOPTION_FINAL_MS,
    days: ANALYST_ADOPTION_WINDOW_DAYS,
  },
  retireOnFinal: true,
  frozenBaseline: "5.6% of non-paying /dashboard sessions saw locked chat-analyst panel (14d to 2026-11-25)",
  minimumSample: "14 days (>= 1,000 /dashboard visits)",
  dataSources: ["umami", "convex-table"],
  // Daily, not weekly: the window closes 2026-12-14 00:00 UTC, and the weekly
  // Wednesday run would have held the final verdict until 2026-12-16.
  cadence: { kind: "daily" },
  schedule: {
    upstream: "Live Umami /dashboard events + Convex active paying subscribers (fixed 14d window)",
  },
  specVersion: 2,

  async evaluate(ctx: SpecRunContext): Promise<SpecEvaluation> {
    const windowStartMs = ANALYST_ADOPTION_START_MS;
    const windowEndMs = Math.max(windowStartMs, Math.min(ctx.now, ANALYST_ADOPTION_FINAL_MS));

    const umamiPromise = fetchUmamiDailyEvents({
      windowStartMs,
      windowEndMs,
      eventNames: ANALYST_USAGE_EVENTS,
      propertySplits: ANALYST_USAGE_PROPERTY_SPLITS,
      exactPaths: ["/dashboard"],
      username: ctx.env?.UMAMI_API_USERNAME,
      password: ctx.env?.UMAMI_API_PASSWORD,
      fetchImpl: ctx.fetchImpl,
      coordinator: ctx.umamiCoordinator,
      budgetMs: Math.min(ctx.budgetMs, 180_000),
      now: ctx.now,
    });

    const subsPromise: Promise<AdapterResult<ActivePayingSubscribersSummary>> = ctx.runQuery
      ? (ctx.runQuery(internal.readouts.ledger.collectActivePayingSubscribersCount, {
          now: ctx.now,
        }) as Promise<ActivePayingSubscribersSummary>)
          .then((val) =>
            okAdapterResult(
              "convex-table",
              val,
              { complete: !val.truncated, partial: val.truncated, truncated: val.truncated, notes: [] },
              { asOfMs: val.asOfMs, ageMs: 0, stale: false },
            ),
          )
          .catch((err) => errorAdapterResult("convex-table", toAdapterError(err, "convex-table")))
      : Promise.resolve(
          errorAdapterResult("convex-table", {
            code: "missing_query_runner",
            message: "runQuery not provided",
            retryable: false,
          }),
        );

    const [umamiResult, subsResult] = await Promise.all([umamiPromise, subsPromise]);
    return evaluateWmAnalystAdoption(umamiResult, subsResult, { period: ctx.period, now: ctx.now });
  },
};

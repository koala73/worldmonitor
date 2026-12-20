import { internal } from "../../_generated/api";
import { errorAdapterResult, okAdapterResult, toAdapterError } from "../adapters/index";
import { type UmamiEventsSnapshot, fetchUmamiDailyEvents } from "../adapters/umami";
import type { ActivePayingSubscribersSummary } from "../ledger";
import type {
  AdapterResult,
  DetailSlot,
  GuardrailResult,
  ReadoutSpecDefinition,
  SpecEvaluation,
  SpecRunContext,
} from "../types";

const DAY_MS = 24 * 60 * 60 * 1000;

export const ANALYST_ADOPTION_START_MS = Date.parse("2026-11-30T00:00:00Z");
export const ANALYST_ADOPTION_WINDOW_DAYS = 14;
export const ANALYST_ADOPTION_FINAL_MS = ANALYST_ADOPTION_START_MS + ANALYST_ADOPTION_WINDOW_DAYS * DAY_MS; // 2026-12-14T00:00:00Z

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

  const umami = umamiResult.error === null ? umamiResult.value : null;
  const subs = subsResult.error === null ? subsResult.value : null;

  if (!umami || !subs) {
    const failedSources = [!umami ? "umami" : null, !subs ? "convex-table" : null].filter(Boolean).join(", ");
    const errParts = [
      !umami ? (umamiResult.error?.message ?? "umami failed") : null,
      !subs ? (subsResult.error?.message ?? "entitlements query failed") : null,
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
      primaryLabel: "Analyst adoption",
      primaryValue: "n/a",
      primaryNumeric: null,
      vsPassKill: `BROKEN (${failedSources})`,
      windowProgress: `day ${elapsedDays} of ${ANALYST_ADOPTION_WINDOW_DAYS}`,
      guardrails: [
        {
          id: "umami_source",
          label: "Umami analyst events",
          severity: "red",
          triggered: !umami,
          summary: umami ? "ok" : (umamiResult.error?.message ?? "umami failed"),
        },
        {
          id: "convex_entitlements",
          label: "Active paying subscribers query",
          severity: "red",
          triggered: !subs,
          summary: subs ? "ok" : (subsResult.error?.message ?? "entitlements query failed"),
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

  // The gate observer deduplicates within a document. A reload can emit another
  // gate hit in the same analytics session. Entry clicks include failed opens.
  const umamiComplete = umamiResult.coverage.complete;
  const subsComplete = subsResult.coverage.complete && !subs.truncated;
  const complete = umamiComplete && subsComplete;
  const guardrails: GuardrailResult[] = [
    {
      id: "umami_source",
      label: "Umami analyst events",
      severity: "amber",
      triggered: !umamiComplete,
      summary: umamiComplete
        ? "Complete aggregate source"
        : umamiResult.coverage.notes.join(" · ") || "Incomplete aggregate source",
    },
    {
      id: "convex_entitlements",
      label: "Active paying subscribers query",
      severity: "amber",
      triggered: !subsComplete,
      summary: subsComplete
        ? "Point-in-time subscriber count"
        : subsResult.coverage.notes.join(" · ") || "Incomplete subscriber snapshot",
    },
  ];

  const cause = !complete
    ? "Incomplete source coverage for historical Analyst counts."
    : isFinal
      ? "Historical comparison unavailable. The source has no matching non-paying session cohort or paying account outcomes."
      : `Day ${elapsedDays}/${ANALYST_ADOPTION_WINDOW_DAYS}. Historical aggregate collection in progress.`;

  const tierSummary = formatBreakdown(questionsByTier);
  const entryTierSummary = formatBreakdown(entryByTier);
  const entrySurfaceSummary = formatBreakdown(entryBySurface);
  const entryAngleSummary = formatBreakdown(entryByAngle);

  const detailSlots: DetailSlot[] = [
    {
      kind: "facts",
      title: "WM Analyst historical counts (#11508)",
      accent: "amber",
      rows: [
        ...(umamiComplete ? [
          { label: "Dashboard visits (all tiers)", value: dashboardVisits.toLocaleString("en-US") },
          { label: "Locked-panel gate events", value: String(chatAnalystGateHits) },
          { label: "Dock entry attempts", value: `${entryClicksTotal} (${entryTierSummary})` },
          { label: "Entry surfaces", value: entrySurfaceSummary },
          ...(entryAngleSummary !== "none" ? [{ label: "Entry angles", value: entryAngleSummary }] : []),
          { label: "Questions sent (events)", value: `${questionsTotal} (${tierSummary})` },
        ] : []),
        { label: "Unique non-paying dashboard sessions", value: "Unavailable" },
        { label: "Successful opens", value: "Unavailable" },
        { label: "Distinct paying accounts asking", value: "Unavailable" },
        {
          label: "Active paying subscribers (snapshot)",
          value: subsComplete ? subs.activePayingCount.toLocaleString("en-US") : "Unavailable",
        },
      ],
      note: "The subscriber snapshot does not measure eligibility over the observation window.",
    },
  ];

  return {
    experimentId: "wm-analyst-adoption",
    period: opts.period,
    evaluatedAt: opts.now,
    verdict: "INCONCLUSIVE",
    phase: complete && isFinal ? "final" : "running",
    needsAction: !complete || isFinal,
    nextAction: !complete
      ? "Reconcile incomplete historical sources for #12492"
      : isFinal ? "Validate comparable Analyst cohorts in #12492" : undefined,
    cause,
    primaryLabel: "Analyst adoption",
    primaryValue: "Unavailable",
    primaryNumeric: null,
    vsPassKill: "Historical comparison unavailable",
    windowProgress: isFinal
      ? `window ended (${ANALYST_ADOPTION_WINDOW_DAYS}/${ANALYST_ADOPTION_WINDOW_DAYS}d)`
      : `day ${elapsedDays} of ${ANALYST_ADOPTION_WINDOW_DAYS}`,
    guardrails,
    snapshot: {
      dashboardVisits: umamiComplete ? dashboardVisits : null,
      questionsTotal: umamiComplete ? questionsTotal : null,
      entryClicksTotal: umamiComplete ? entryClicksTotal : null,
      chatAnalystGateHits: umamiComplete ? chatAnalystGateHits : null,
      activePayingCount: subsComplete ? subs.activePayingCount : null,
      uniqueNonPayingSessions: null,
      successfulOpens: null,
      distinctPayingAskers: null,
    },
    detailSlots,
    immediateAlerts: [],
  };
}

export const wmAnalystAdoptionSpec: ReadoutSpecDefinition = {
  id: "wm-analyst-adoption",
  title: "WM Analyst historical counts (#11508)",
  linkedIssue: 11508,
  hypothesis:
    "A persistent entry improves Analyst discovery. Historical aggregate events cannot test this hypothesis.",
  primaryMetric: {
    id: "analyst_locked_gate_share",
    label: "Analyst adoption",
    unit: "pct",
  },
  guardrails: [
    { id: "umami_source", label: "Umami analyst events", severity: "amber" },
    { id: "convex_entitlements", label: "Active paying subscribers query", severity: "amber" },
  ],
  passLine: "Unavailable without comparable exposure and eligibility",
  killLine: "Unavailable without comparable exposure and eligibility",
  window: {
    kind: "fixed",
    startMs: ANALYST_ADOPTION_START_MS,
    endMs: ANALYST_ADOPTION_FINAL_MS,
    days: ANALYST_ADOPTION_WINDOW_DAYS,
  },
  retireOnFinal: true,
  frozenBaseline: "Unavailable on a matching population",
  minimumSample: "14 days of aggregate source coverage",
  dataSources: ["umami", "convex-table"],
  // Daily, not weekly: the window closes 2026-12-14 00:00 UTC, and the weekly
  // Wednesday run would have held the final verdict until 2026-12-16.
  cadence: { kind: "daily" },
  schedule: {
    upstream: "Live Umami /dashboard events + Convex active paying subscribers (fixed 14d window)",
  },
  specVersion: 3,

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

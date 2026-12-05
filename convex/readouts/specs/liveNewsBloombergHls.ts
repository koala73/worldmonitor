import { type UmamiEventsSnapshot, fetchUmamiDailyEvents } from "../adapters/umami";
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

export const BLOOMBERG_HLS_WINDOW_DAYS = 7;
export const BLOOMBERG_HLS_PASS_MAX_PCT = 1.0;
export const BLOOMBERG_HLS_BASELINE_PCT = 12.0;
export const BLOOMBERG_HLS_MIN_DASHBOARD_VISITS = 1000;

export const LIVE_VIDEO_FAILURE_EVENTS = ["live-video-attempt-failed"] as const;
export const LIVE_VIDEO_FAILURE_PROPERTY_SPLITS = [
  { event: "live-video-attempt-failed", propertyName: "slot" },
  { event: "live-video-attempt-failed", propertyName: "outcome" },
] as const;

export function evaluateLiveNewsBloombergHls(
  umamiResult: AdapterResult<UmamiEventsSnapshot>,
  opts: { period: string; now: number },
): SpecEvaluation {
  if (umamiResult.error || !umamiResult.value) {
    const errMsg = umamiResult.error?.message ?? "umami failed";
    return {
      experimentId: "live-news-bloomberg-hls",
      period: opts.period,
      evaluatedAt: opts.now,
      verdict: "BROKEN",
      phase: "running",
      needsAction: true,
      nextAction: "Investigate Umami live-video-attempt-failed read for #10455",
      cause: errMsg,
      primaryLabel: "Bloomberg HLS fatal rate (7d)",
      primaryValue: "n/a",
      primaryNumeric: null,
      vsPassKill: "BROKEN (umami)",
      windowProgress: `rolling ${BLOOMBERG_HLS_WINDOW_DAYS}d`,
      guardrails: [
        {
          id: "umami_source",
          label: "Umami live-video read",
          severity: "red",
          triggered: true,
          summary: errMsg,
        },
      ],
      detailSlots: [
        {
          kind: "alert_card",
          label: "Umami read failed",
          severity: "red",
          lines: [errMsg],
        },
      ],
      immediateAlerts: [],
    };
  }

  const umami = umamiResult.value;
  const totalFailures = umami.totals["live-video-attempt-failed"] ?? 0;
  const bySlot = umami.totalsByProperty?.["live-video-attempt-failed"]?.slot ?? {};
  const byOutcome = umami.totalsByProperty?.["live-video-attempt-failed"]?.outcome ?? {};
  const dashboardVisits = umami.totalsByPath?.["/dashboard"]?.visits ?? 0;

  const bloombergFailed = bySlot["live-news/bloomberg"] ?? 0;
  const hlsFatalTotal = byOutcome["hls-fatal"] ?? 0;
  // Umami /event-data/values and /metrics?type=event are separate requests; if live
  // events arrive between calls, marginals can exceed totalFailures. Detect that
  // inconsistency so Fréchet lower bounds never fabricate a KILL from drifted snapshots.
  const marginalsInconsistent =
    bloombergFailed > totalFailures || hlsFatalTotal > totalFailures;
  const boundedBloombergHlsFatal = Math.min(bloombergFailed, hlsFatalTotal);
  const lowerBoundBloombergHlsFatal = marginalsInconsistent
    ? 0
    : Math.max(0, bloombergFailed + hlsFatalTotal - totalFailures);
  const boundedRatePct =
    dashboardVisits > 0 ? (boundedBloombergHlsFatal / dashboardVisits) * 100 : null;
  const lowerBoundRatePct =
    dashboardVisits > 0 ? (lowerBoundBloombergHlsFatal / dashboardVisits) * 100 : null;
  const bloombergAllRatePct =
    dashboardVisits > 0 ? (bloombergFailed / dashboardVisits) * 100 : null;

  const guardrails: GuardrailResult[] = [
    {
      id: "dashboard_sample",
      label: "Dashboard session sample",
      severity: "amber",
      triggered: dashboardVisits < BLOOMBERG_HLS_MIN_DASHBOARD_VISITS,
      summary: `${dashboardVisits.toLocaleString("en-US")} /dashboard visits in 7d (min ${BLOOMBERG_HLS_MIN_DASHBOARD_VISITS.toLocaleString("en-US")})`,
    },
    {
      id: "bloomberg_all_failures",
      label: "All Bloomberg video failures",
      severity: "amber",
      triggered: bloombergAllRatePct !== null && bloombergAllRatePct >= 2.0,
      summary: `${bloombergFailed} total live-news/bloomberg failures (${bloombergAllRatePct !== null ? `${bloombergAllRatePct.toFixed(2)}%` : "n/a"} of /dashboard visits)`,
    },
  ];

  let verdict: ReadoutVerdict;
  let phase: ReadoutPhase = "running";
  let needsAction = false;
  let nextAction: string | undefined;
  let cause: string | undefined;

  if (!umamiResult.coverage.complete) {
    verdict = "INCONCLUSIVE";
    phase = "running";
    needsAction = true;
    const note = umamiResult.coverage.notes.join("; ") || "Umami /dashboard path coverage incomplete/truncated";
    cause = `Incomplete Umami path coverage (${note}); refusing to evaluate Bloomberg HLS rate bounds on a partial denominator`;
    nextAction = "Inspect Umami /dashboard path pagination coverage for #10455";
  } else if (dashboardVisits < BLOOMBERG_HLS_MIN_DASHBOARD_VISITS || boundedRatePct === null || lowerBoundRatePct === null) {
    verdict = "INCONCLUSIVE";
    phase = "running";
    needsAction = false;
    cause = `Insufficient 7d /dashboard sample (${dashboardVisits} visits < ${BLOOMBERG_HLS_MIN_DASHBOARD_VISITS})`;
  } else if (boundedRatePct < BLOOMBERG_HLS_PASS_MAX_PCT) {
    verdict = "PASS";
    phase = "final";
    needsAction = true;
    cause = `7d Bloomberg hls-fatal upper bound is ${boundedRatePct.toFixed(2)}% (< ${BLOOMBERG_HLS_PASS_MAX_PCT}% target, down from ~${BLOOMBERG_HLS_BASELINE_PCT}% baseline)`;
    nextAction = "Verify a fresh anonymous session plays within ~3s and close P0 #10455";
  } else if (!marginalsInconsistent && lowerBoundRatePct >= BLOOMBERG_HLS_PASS_MAX_PCT) {
    verdict = "KILL";
    phase = "running";
    needsAction = true;
    cause = `7d Bloomberg hls-fatal lower bound is ${lowerBoundRatePct.toFixed(2)}% (range ${lowerBoundRatePct.toFixed(2)}%–${boundedRatePct.toFixed(2)}%, proven >= ${BLOOMBERG_HLS_PASS_MAX_PCT}% close line)`;
    nextAction = "Investigate remaining Bloomberg HLS failures and channel fallback order (#10455)";
  } else {
    verdict = "INCONCLUSIVE";
    phase = "running";
    needsAction = true;
    cause = marginalsInconsistent
      ? `Umami event total (${totalFailures}) and property splits (bloomberg=${bloombergFailed}, hls-fatal=${hlsFatalTotal}) drifted across live requests; cannot prove >= ${BLOOMBERG_HLS_PASS_MAX_PCT}% breach`
      : `7d Bloomberg hls-fatal marginals span ${lowerBoundRatePct.toFixed(2)}%–${boundedRatePct.toFixed(2)}% (bloomberg=${bloombergFailed}, hls-fatal=${hlsFatalTotal}, total=${totalFailures}); joint rate cannot be proven < or >= ${BLOOMBERG_HLS_PASS_MAX_PCT}% from single-property marginals`;
    nextAction = "Check joint slot=live-news/bloomberg + outcome=hls-fatal rate in Umami before closing #10455";
  }

  const primaryValue =
    boundedRatePct !== null
      ? `<=${boundedRatePct.toFixed(2)}% (${boundedBloombergHlsFatal}/${dashboardVisits.toLocaleString("en-US")})`
      : "n/a";

  const topSlots = Object.entries(bySlot)
    .sort(([, a], [, b]) => b - a)
    .slice(0, 6)
    .map(([slot, cnt]) => [slot, String(cnt)]);

  const detailSlots: DetailSlot[] = [
    {
      kind: "facts",
      title: "Bloomberg Live News HLS health (#10455, 7d)",
      accent: verdict === "PASS" ? "green" : verdict === "KILL" ? "red" : "amber",
      rows: [
        {
          label: "Bloomberg hls-fatal bounds",
          value:
            boundedRatePct !== null && lowerBoundRatePct !== null
              ? `${lowerBoundRatePct.toFixed(2)}%–${boundedRatePct.toFixed(2)}% (${lowerBoundBloombergHlsFatal}–${boundedBloombergHlsFatal} / ${dashboardVisits.toLocaleString("en-US")} /dashboard visits)`
              : "n/a",
        },
        {
          label: "live-news/bloomberg total",
          value: `${bloombergFailed} (${bloombergAllRatePct !== null ? `${bloombergAllRatePct.toFixed(2)}%` : "n/a"})`,
        },
        {
          label: "All-slot hls-fatal total",
          value: `${hlsFatalTotal} of ${totalFailures} total live-video-attempt-failed events`,
        },
        {
          label: "Baseline vs target",
          value: `~${BLOOMBERG_HLS_BASELINE_PCT}% baseline (Nov 11) → target < ${BLOOMBERG_HLS_PASS_MAX_PCT}%`,
        },
      ],
      note: "Bounds use Fréchet marginals [max(0, bloomberg + hls-fatal - total), min(bloomberg, hls-fatal)]; if upper bound < 1%, true Bloomberg hls-fatal is guaranteed < 1%; if lower bound >= 1%, breach is proven.",
    },
    ...(topSlots.length > 0
      ? [
          {
            kind: "table" as const,
            title: "Top failing live-video slots (7d)",
            headers: ["Slot", "Failures"],
            rows: topSlots,
          },
        ]
      : []),
  ];

  return {
    experimentId: "live-news-bloomberg-hls",
    period: opts.period,
    evaluatedAt: opts.now,
    verdict,
    phase,
    needsAction,
    nextAction,
    cause,
    primaryLabel: "Bloomberg HLS fatal rate (7d)",
    primaryValue,
    primaryNumeric: boundedRatePct,
    vsPassKill: `pass < ${BLOOMBERG_HLS_PASS_MAX_PCT}% · baseline ~${BLOOMBERG_HLS_BASELINE_PCT}%`,
    windowProgress: `rolling ${BLOOMBERG_HLS_WINDOW_DAYS}d`,
    guardrails,
    snapshot: {
      dashboardVisits,
      totalFailures,
      bloombergFailed,
      hlsFatalTotal,
      lowerBoundBloombergHlsFatal,
      boundedBloombergHlsFatal,
      lowerBoundRatePct,
      boundedRatePct,
    },
    detailSlots,
    immediateAlerts: [],
  };
}

export const liveNewsBloombergHlsSpec: ReadoutSpecDefinition = {
  id: "live-news-bloomberg-hls",
  title: "Bloomberg Live News HLS failures (#10455)",
  linkedIssue: 10455,
  hypothesis:
    "Live-video autoplay/HLS fixes (#10475, #10473, #11393, #11396) reduce live-news/bloomberg hls-fatal failures from ~12% to under 1% of /dashboard sessions over 7 days.",
  primaryMetric: {
    id: "bloomberg_hls_fatal_rate_7d",
    label: "Bloomberg HLS fatal rate (7d)",
    unit: "pct",
  },
  guardrails: [
    { id: "dashboard_sample", label: "Dashboard session sample", severity: "amber" },
    { id: "bloomberg_all_failures", label: "All Bloomberg video failures", severity: "amber" },
  ],
  passLine: "< 1.0% of /dashboard sessions over 7 days (>= 1,000 /dashboard visits)",
  killLine: ">= 1.0% of /dashboard sessions over 7 days (keep P0 #10455 open)",
  window: { kind: "rolling", days: BLOOMBERG_HLS_WINDOW_DAYS },
  retireOnFinal: true,
  frozenBaseline: "~12% of /dashboard sessions (7d to 2026-11-11)",
  minimumSample: "7 days (>= 1,000 /dashboard visits)",
  dataSources: ["umami"],
  cadence: { kind: "weekly", dayOfWeek: "thursday" },
  schedule: {
    upstream: "Live Umami /dashboard HLS failure events (rolling 7d)",
  },

  async evaluate(ctx: SpecRunContext): Promise<SpecEvaluation> {
    const windowEndMs = ctx.now;
    const windowStartMs = ctx.now - BLOOMBERG_HLS_WINDOW_DAYS * DAY_MS;

    const umamiResult = await fetchUmamiDailyEvents({
      windowStartMs,
      windowEndMs,
      eventNames: LIVE_VIDEO_FAILURE_EVENTS,
      propertySplits: LIVE_VIDEO_FAILURE_PROPERTY_SPLITS,
      exactPaths: ["/dashboard"],
      username: ctx.env?.UMAMI_API_USERNAME,
      password: ctx.env?.UMAMI_API_PASSWORD,
      fetchImpl: ctx.fetchImpl,
      budgetMs: Math.min(ctx.budgetMs, 90_000),
      now: ctx.now,
    });
    return evaluateLiveNewsBloombergHls(umamiResult, { period: ctx.period, now: ctx.now });
  },
};

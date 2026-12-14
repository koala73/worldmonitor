import { internal } from "../../_generated/api";
import { type ClerkSignupsSnapshot, fetchClerkDailySignups } from "../adapters/clerk";
import { errorAdapterResult, okAdapterResult, toAdapterError } from "../adapters/index";
import type { DigestTrialsDailyRow, DigestTrialsWindowSummary } from "../ledger";
import type {
  AdapterResult,
  DetailSlot,
  GuardrailResult,
  ReadoutSpecDefinition,
  ReadoutVerdict,
  SpecEvaluation,
  SpecRunContext,
} from "../types";

const DAY_MS = 24 * 60 * 60 * 1000;

export const SIGNUP_TRIAL_WINDOW_DAYS = 7;
export const SIGNUP_TRIAL_MIN_DAILY_SIGNUPS = 20;
export const SIGNUP_TRIAL_MIN_7D_SIGNUPS = 100;
export const SIGNUP_TRIAL_LOW_RATE_PCT = 1.0;

function fmtPct(num: number, denom: number): string {
  if (denom <= 0) return "n/a";
  return `${((num / denom) * 100).toFixed(1)}%`;
}

function calcPct(num: number, denom: number): number | null {
  if (denom <= 0) return null;
  return (num / denom) * 100;
}

function emptyTrialRow(day: string): DigestTrialsDailyRow {
  return { day, total: 0, bySource: { d0: 0, s0: 0, s1: 0, soft_wall: 0, settings: 0 } };
}

export function resolveCompleteUtcWindow(date: string, now: number): {
  windowStartMs: number;
  windowEndMs: number;
} {
  const parsedDateStart = Date.parse(`${date}T00:00:00Z`);
  const windowEndMs = Number.isFinite(parsedDateStart)
    ? parsedDateStart
    : Math.floor(now / DAY_MS) * DAY_MS;
  return {
    windowStartMs: windowEndMs - SIGNUP_TRIAL_WINDOW_DAYS * DAY_MS,
    windowEndMs,
  };
}

export function evaluateSignupToTrialRate(
  clerkResult: AdapterResult<ClerkSignupsSnapshot>,
  trialsResult: AdapterResult<DigestTrialsWindowSummary>,
  opts: { period: string; now: number },
): SpecEvaluation {
  const clerkOk = clerkResult.error === null && clerkResult.value !== null;
  const trialsOk = trialsResult.error === null && trialsResult.value !== null;

  if (!clerkOk || !trialsOk) {
    const failedSources = [!clerkOk ? "clerk" : null, !trialsOk ? "convex-table" : null]
      .filter(Boolean)
      .join(", ");
    const errParts = [
      !clerkOk ? (clerkResult.error?.message ?? "clerk failed") : null,
      !trialsOk ? (trialsResult.error?.message ?? "digestTrials query failed") : null,
    ].filter(Boolean) as string[];

    return {
      experimentId: "signup-to-trial-rate",
      period: opts.period,
      evaluatedAt: opts.now,
      verdict: "BROKEN",
      phase: "running",
      needsAction: true,
      nextAction: `Investigate failed source (${failedSources}) for daily signup-to-trial readout`,
      cause: errParts.join("; "),
      primaryLabel: "Trial rate / signups (24h)",
      primaryValue: "n/a",
      primaryNumeric: null,
      vsPassKill: `BROKEN (${failedSources})`,
      windowProgress: `rolling ${SIGNUP_TRIAL_WINDOW_DAYS}d`,
      guardrails: [
        {
          id: "clerk_source",
          label: "Clerk daily signups read",
          severity: "red",
          triggered: !clerkOk,
          summary: clerkOk ? "ok" : (clerkResult.error?.message ?? "clerk failed"),
        },
        {
          id: "convex_trials",
          label: "Convex digestTrials read",
          severity: "red",
          triggered: !trialsOk,
          summary: trialsOk ? "ok" : (trialsResult.error?.message ?? "digestTrials query failed"),
        },
      ],
      detailSlots: [
        {
          kind: "alert_card",
          label: "Daily signup-to-trial readout source failed",
          severity: "red",
          lines: errParts,
        },
      ],
      immediateAlerts: [],
    };
  }

  const clerk = clerkResult.value!;
  const trials = trialsResult.value!;

  const clerkByDay = new Map(clerk.days.map((d) => [d.day, d]));
  const trialsByDay = new Map(trials.days.map((d) => [d.day, d]));

  const fullClerkDays = clerk.days.filter((d) => d.isFullDay);
  const effectiveClerkDays = fullClerkDays.length > 0 ? fullClerkDays : clerk.days;
  const latestClerkDay =
    effectiveClerkDays.length > 0 ? effectiveClerkDays[effectiveClerkDays.length - 1]! : null;
  const latestDay = latestClerkDay?.day ?? null;
  const latestSignups = latestClerkDay?.newAccounts ?? 0;
  const latestTrialsRow = latestDay
    ? (trialsByDay.get(latestDay) ?? emptyTrialRow(latestDay))
    : emptyTrialRow("n/a");
  const latestTrials = latestTrialsRow.total;
  const latestD0 = latestTrialsRow.bySource.d0;
  const latestS0 = latestTrialsRow.bySource.s0;
  const latestS1 = latestTrialsRow.bySource.s1 ?? 0;
  const latestSoftWall = latestTrialsRow.bySource.soft_wall;
  const latestSettings = latestTrialsRow.bySource.settings;
  const latestSignupFlowTrials = latestD0 + latestS0 + latestS1 + latestSoftWall;

  const latestRatePct = calcPct(latestTrials, latestSignups);
  const latestSignupFlowRatePct = calcPct(latestSignupFlowTrials, latestSignups);

  let rollingSignups = 0;
  let rollingTrials = 0;
  let rollingD0 = 0;
  let rollingS0 = 0;
  let rollingS1 = 0;
  let rollingSoftWall = 0;
  let rollingSettings = 0;

  for (const dayRow of effectiveClerkDays) {
    rollingSignups += dayRow.newAccounts;
    const tRow = trialsByDay.get(dayRow.day);
    if (tRow) {
      rollingTrials += tRow.total;
      rollingD0 += tRow.bySource.d0;
      rollingS0 += tRow.bySource.s0;
      rollingS1 += tRow.bySource.s1 ?? 0;
      rollingSoftWall += tRow.bySource.soft_wall;
      rollingSettings += tRow.bySource.settings;
    }
  }

  const rollingSignupFlowTrials = rollingD0 + rollingS0 + rollingS1 + rollingSoftWall;
  const rollingRatePct = calcPct(rollingTrials, rollingSignups);
  const rollingSignupFlowRatePct = calcPct(rollingSignupFlowTrials, rollingSignups);

  const zeroTrialsOnSignups =
    !trials.truncated && latestSignups >= SIGNUP_TRIAL_MIN_DAILY_SIGNUPS && latestTrials === 0;
  const lowConversionRate =
    !trials.truncated &&
    rollingSignups >= SIGNUP_TRIAL_MIN_7D_SIGNUPS &&
    rollingRatePct !== null &&
    rollingRatePct < SIGNUP_TRIAL_LOW_RATE_PCT;

  const guardrails: GuardrailResult[] = [
    {
      id: "clerk_source",
      label: "Clerk daily signups read",
      severity: "red",
      triggered: false,
      summary: `${effectiveClerkDays.length}d read (${rollingSignups.toLocaleString("en-US")} signups)`,
    },
    {
      id: "convex_trials",
      label: "Convex digestTrials read",
      severity: "red",
      triggered: false,
      summary: `${rollingTrials.toLocaleString("en-US")} trials in window`,
    },
    {
      id: "truncated_scan",
      label: "digestTrials pagination cap",
      severity: "amber",
      triggered: trials.truncated,
      summary: trials.truncated
        ? "digestTrials query hit bounded cap; counts are lower bounds"
        : "within bounded cap",
    },
    {
      id: "zero_trials_on_signups",
      label: "Zero trials on active signup day",
      severity: "amber",
      triggered: zeroTrialsOnSignups,
      summary: trials.truncated
        ? "suppressed (digestTrials scan truncated)"
        : zeroTrialsOnSignups
          ? `0 trials started on ${latestDay ?? "latest day"} despite ${latestSignups} new signups`
          : latestDay
            ? `${latestTrials}/${latestSignups} trials on ${latestDay} (${fmtPct(latestTrials, latestSignups)})`
            : "no full UTC day in window",
    },
    {
      id: "low_conversion_rate",
      label: "7-day trial/signup rate floor",
      severity: "amber",
      triggered: lowConversionRate,
      summary: trials.truncated
        ? "suppressed (digestTrials scan truncated)"
        : rollingSignups < SIGNUP_TRIAL_MIN_7D_SIGNUPS
          ? `below ${SIGNUP_TRIAL_MIN_7D_SIGNUPS}-signup sample (${rollingSignups} signups)`
          : `${fmtPct(rollingTrials, rollingSignups)} vs >= ${SIGNUP_TRIAL_LOW_RATE_PCT.toFixed(1)}% floor`,
    },
  ];

  let verdict: ReadoutVerdict = "PASS";
  let needsAction = false;
  let cause: string | undefined;
  let nextAction: string | undefined;

  if (trials.truncated) {
    verdict = "INCONCLUSIVE";
    needsAction = true;
    cause = "digestTrials window query hit its bounded cap; reported rates are lower bounds.";
    nextAction = "Paginate or raise the digestTrials readout cap in convex/readouts/ledger.ts.";
  } else if (latestSignups === 0 && rollingSignups === 0) {
    verdict = "INCONCLUSIVE";
    cause = "No signups recorded in the rolling 7-day UTC window.";
  } else if (zeroTrialsOnSignups) {
    verdict = "INCONCLUSIVE";
    needsAction = true;
    cause = `0 new digest trials on ${latestDay} despite ${latestSignups} Clerk signups.`;
    nextAction = "Inspect Day-2+ S1 trial email delivery and startDigestTrial mutation for regressions.";
  } else if (lowConversionRate) {
    verdict = "INCONCLUSIVE";
    needsAction = true;
    cause = `7-day trial/signup rate dropped to ${fmtPct(rollingTrials, rollingSignups)} (${rollingTrials}/${rollingSignups}), below ${SIGNUP_TRIAL_LOW_RATE_PCT.toFixed(1)}%.`;
    nextAction = "Inspect Day-2+ S1 trial email delivery and Notification Settings trial CTA.";
  }

  const primaryValue = trials.truncated
    ? latestSignups > 0
      ? `>= ${fmtPct(latestTrials, latestSignups)} (${latestTrials}/${latestSignups}) · 7d >= ${fmtPct(rollingTrials, rollingSignups)} (${rollingTrials}/${rollingSignups}) [truncated]`
      : rollingSignups > 0
        ? `n/a (0 signups) · 7d >= ${fmtPct(rollingTrials, rollingSignups)} (${rollingTrials}/${rollingSignups}) [truncated]`
        : "n/a (0 signups) [truncated]"
    : latestSignups > 0
      ? `${fmtPct(latestTrials, latestSignups)} (${latestTrials}/${latestSignups}) · 7d ${fmtPct(rollingTrials, rollingSignups)} (${rollingTrials}/${rollingSignups})`
      : rollingSignups > 0
        ? `n/a (0 signups) · 7d ${fmtPct(rollingTrials, rollingSignups)} (${rollingTrials}/${rollingSignups})`
        : "n/a (0 signups)";

  const vsPassKill = trials.truncated
    ? rollingRatePct !== null
      ? `7d >= ${rollingRatePct.toFixed(1)}% (truncated lower bound)`
      : "truncated (0 signups in 7d window)"
    : rollingRatePct !== null
      ? `7d ${rollingRatePct.toFixed(1)}% vs >= ${SIGNUP_TRIAL_LOW_RATE_PCT.toFixed(1)}% floor`
      : "0 signups in 7d window";

  const detailSlots: DetailSlot[] = [];

  if (trials.truncated) {
    detailSlots.push({
      kind: "alert_card",
      label: "Bounded scan cap reached",
      severity: "amber",
      lines: ["digestTrials window query hit its bounded cap; trial counts and percentages are lower bounds."],
    });
  }

  detailSlots.push({
    kind: "facts",
    title: "Daily & 7-day signup-to-trial conversion",
    accent: needsAction ? "amber" : "green",
    rows: [
      {
        label: latestDay ? `Latest UTC day (${latestDay})` : "Latest UTC day",
        value: `${fmtPct(latestTrials, latestSignups)} (${latestTrials.toLocaleString("en-US")} trials / ${latestSignups.toLocaleString("en-US")} signups)`,
      },
      {
        label: "Latest lifecycle-flow (D0+S0+S1+Soft-wall)",
        value: `${fmtPct(latestSignupFlowTrials, latestSignups)} (D0 ${latestD0} · S0 ${latestS0} · S1 ${latestS1} · Soft-wall ${latestSoftWall} · Settings ${latestSettings})`,
      },
      {
        label: `${effectiveClerkDays.length}-day rolling`,
        value: `${fmtPct(rollingTrials, rollingSignups)} (${rollingTrials.toLocaleString("en-US")} trials / ${rollingSignups.toLocaleString("en-US")} signups)`,
      },
      {
        label: `${effectiveClerkDays.length}-day lifecycle-flow (D0+S0+S1+Soft-wall)`,
        value: `${fmtPct(rollingSignupFlowTrials, rollingSignups)} (D0 ${rollingD0} · S0 ${rollingS0} · S1 ${rollingS1} · Soft-wall ${rollingSoftWall} · Settings ${rollingSettings})`,
      },
    ],
  });

  const allDays = new Set<string>();
  for (const d of effectiveClerkDays) allDays.add(d.day);
  for (const d of trials.days) allDays.add(d.day);
  const sortedDays = [...allDays].sort();

  if (sortedDays.length > 0) {
    detailSlots.push({
      kind: "table",
      title: `Per-day breakdown (UTC, last ${SIGNUP_TRIAL_WINDOW_DAYS} complete days)`,
      headers: ["Day", "Signups", "New trials", "Trial %", "Lifecycle-flow %", "D0 / S0 / S1 / Soft-wall / Settings"],
      rows: sortedDays.map((day) => {
        const c = clerkByDay.get(day);
        const t = trialsByDay.get(day) ?? emptyTrialRow(day);
        const signups = c?.newAccounts ?? null;
        const s1 = t.bySource.s1 ?? 0;
        const signupFlow = t.bySource.d0 + t.bySource.s0 + s1 + t.bySource.soft_wall;
        return [
          day,
          signups !== null ? signups.toLocaleString("en-US") : "n/a",
          t.total.toLocaleString("en-US"),
          signups !== null ? fmtPct(t.total, signups) : "n/a",
          signups !== null ? fmtPct(signupFlow, signups) : "n/a",
          `${t.bySource.d0} / ${t.bySource.s0} / ${s1} / ${t.bySource.soft_wall} / ${t.bySource.settings}`,
        ];
      }),
    });
  }

  detailSlots.push({
    kind: "note",
    title: "Caveats",
    lines: [
      `Evaluates complete UTC days [D-${SIGNUP_TRIAL_WINDOW_DAYS} .. D-1] so the 02:00 UTC digest never mixes partial-day counts.`,
      "Clerk new-account counts are ground truth; digestTrials are one-per-account post-launch trials.",
      "Cardless digest trials are deferred to Day-2+ unactivated S1 email cohorts and Day-2+ Settings; daily Trial % divides trials started on UTC day D by Clerk signups on day D.",
    ],
  });

  return {
    experimentId: "signup-to-trial-rate",
    period: opts.period,
    evaluatedAt: opts.now,
    verdict,
    phase: "running",
    needsAction,
    nextAction,
    cause,
    primaryLabel: "Trial rate / signups (24h)",
    primaryValue,
    primaryNumeric: trials.truncated ? null : latestRatePct,
    vsPassKill,
    windowProgress: latestDay
      ? `${latestDay} (rolling ${effectiveClerkDays.length}d)`
      : `rolling ${SIGNUP_TRIAL_WINDOW_DAYS}d`,
    guardrails,
    snapshot: {
      latestDay,
      latestSignups,
      latestTrials,
      latestSignupFlowTrials,
      latestRatePct,
      latestSignupFlowRatePct,
      rollingDays: effectiveClerkDays.length,
      rollingSignups,
      rollingTrials,
      rollingSignupFlowTrials,
      rollingRatePct,
      rollingSignupFlowRatePct,
      bySource: {
        d0: rollingD0,
        s0: rollingS0,
        s1: rollingS1,
        soft_wall: rollingSoftWall,
        settings: rollingSettings,
      },
    },
    detailSlots,
    immediateAlerts: [],
  };
}

export const signupToTrialRateSpec: ReadoutSpecDefinition = {
  id: "signup-to-trial-rate",
  title: "Daily signups & trial conversion",
  linkedIssue: null,
  hypothesis:
    "Track daily Clerk signups and the percentage of new signups converting into digest trials (overall and via D0/S0 signup flows) so conversion shifts are visible independently of signup volume.",
  primaryMetric: {
    id: "signup_to_trial_pct",
    label: "Trial rate / signups (24h)",
    unit: "%",
  },
  guardrails: [
    { id: "clerk_source", label: "Clerk daily signups read", severity: "red" },
    { id: "convex_trials", label: "Convex digestTrials read", severity: "red" },
    { id: "truncated_scan", label: "digestTrials pagination cap", severity: "amber" },
    { id: "zero_trials_on_signups", label: "Zero trials on active signup day", severity: "amber" },
    { id: "low_conversion_rate", label: "7-day trial/signup rate floor", severity: "amber" },
  ],
  passLine: `>= ${SIGNUP_TRIAL_LOW_RATE_PCT.toFixed(1)}% 7-day trial/signup rate (n >= ${SIGNUP_TRIAL_MIN_7D_SIGNUPS}) with > 0 daily trials on >= ${SIGNUP_TRIAL_MIN_DAILY_SIGNUPS} signups`,
  killLine: `< ${SIGNUP_TRIAL_LOW_RATE_PCT.toFixed(1)}% 7-day trial/signup rate (n >= ${SIGNUP_TRIAL_MIN_7D_SIGNUPS}) or 0 daily trials on >= ${SIGNUP_TRIAL_MIN_DAILY_SIGNUPS} signups`,
  window: { kind: "rolling", days: SIGNUP_TRIAL_WINDOW_DAYS },
  retireOnFinal: false,
  frozenBaseline: "Day-over-day ledger snapshot & 7-day rolling rate",
  minimumSample: `Rolling ${SIGNUP_TRIAL_WINDOW_DAYS} complete UTC days (continuous)`,
  dataSources: ["clerk", "convex-table"],
  cadence: { kind: "daily" },
  schedule: {
    upstream: `Live Clerk daily signups + Convex digestTrials (rolling ${SIGNUP_TRIAL_WINDOW_DAYS} complete UTC days)`,
  },
  specVersion: 1,

  async evaluate(ctx: SpecRunContext): Promise<SpecEvaluation> {
    const { windowStartMs, windowEndMs } = resolveCompleteUtcWindow(ctx.date, ctx.now);
    const perSourceBudget = Math.min(ctx.budgetMs, 90_000);

    const clerkPromise = fetchClerkDailySignups({
      windowStartMs,
      windowEndMs,
      secretKey: ctx.env?.CLERK_SECRET_KEY,
      fetchImpl: ctx.fetchImpl,
      budgetMs: perSourceBudget,
      now: ctx.now,
    });

    const trialsPromise: Promise<AdapterResult<DigestTrialsWindowSummary>> = ctx.runQuery
      ? (ctx.runQuery(internal.readouts.ledger.collectDigestTrialsDailyWindow, {
          startMs: windowStartMs,
          endMs: windowEndMs,
        }) as Promise<DigestTrialsWindowSummary>)
          .then((val) =>
            okAdapterResult(
              "convex-table",
              val,
              {
                complete: !val.truncated,
                partial: val.truncated,
                truncated: val.truncated,
                notes: val.truncated ? ["digestTrials window query hit bounded cap"] : [],
              },
              { asOfMs: ctx.now, ageMs: 0, stale: false },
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

    const [clerkResult, trialsResult] = await Promise.all([clerkPromise, trialsPromise]);
    return evaluateSignupToTrialRate(clerkResult, trialsResult, {
      period: ctx.period,
      now: ctx.now,
    });
  },
};

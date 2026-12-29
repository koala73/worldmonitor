import { internal } from "../../_generated/api";
import type { ActionCtx } from "../../_generated/server";
import { type ClerkSignupsSnapshot, fetchClerkDailySignups } from "../adapters/clerk";
import { errorAdapterResult, okAdapterResult, toAdapterError } from "../adapters/index";
import {
  collectS1TrialOffers,
  type DigestTrialsDailyRow,
  type DigestTrialsWindowSummary,
  type S1TrialOffersSummary,
} from "../ledger";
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
/** Fewer S1-eligible accounts than this and zero offers sent is not evidence of a fault. */
export const S1_OFFERS_MIN_ELIGIBLE = 20;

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

function plural(count: number, noun: string): string {
  return `${count.toLocaleString("en-US")} ${noun}${count === 1 ? "" : "s"}`;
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
  offersResult: AdapterResult<S1TrialOffersSummary>,
  opts: { period: string; now: number },
): SpecEvaluation {
  const clerkOk = clerkResult.error === null && clerkResult.value !== null;
  const trialsOk = trialsResult.error === null && trialsResult.value !== null;
  const offersOk = offersResult.error === null && offersResult.value !== null;

  if (!clerkOk || !trialsOk || !offersOk) {
    const failedSources = [!clerkOk ? "clerk" : null, !trialsOk || !offersOk ? "convex-table" : null]
      .filter(Boolean)
      .join(", ");
    const errParts = [
      !clerkOk ? (clerkResult.error?.message ?? "clerk failed") : null,
      !trialsOk ? (trialsResult.error?.message ?? "digestTrials query failed") : null,
      !offersOk ? (offersResult.error?.message ?? "S1 trial offers query failed") : null,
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
      primaryLabel: "Trials per S1 offer (7d)",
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
        {
          id: "convex_s1_offers",
          label: "Convex S1 trial offers read",
          severity: "red",
          triggered: !offersOk,
          summary: offersOk ? "ok" : (offersResult.error?.message ?? "S1 trial offers query failed"),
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
  const offers = offersResult.value!;
  const truncated = trials.truncated || offers.truncated;
  const truncatedSources = [trials.truncated ? "digestTrials" : null, offers.truncated ? "S1 trial offers" : null]
    .filter(Boolean)
    .join(" and ");

  const clerkByDay = new Map(clerk.days.map((d) => [d.day, d]));
  const trialsByDay = new Map(trials.days.map((d) => [d.day, d]));
  const offersByDay = new Map(offers.days.map((d) => [d.day, d]));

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

  // Since #12506 the S1 email at 48 h is what offers the trial, so zero trials
  // is expected while offers go out. Only offers that stop are a fault.
  const latestOffers = latestDay ? offersByDay.get(latestDay) : undefined;
  const noOffersIn = (counts: { offersSent: number; eligible: number } | undefined) =>
    counts !== undefined && counts.offersSent === 0 && counts.eligible >= S1_OFFERS_MIN_ELIGIBLE;
  const canJudgeOffers = !truncated && offers.sendingEnabled;
  const stoppedOffers = !canJudgeOffers
    ? null
    : noOffersIn(latestOffers)
      ? { when: `on ${latestDay}`, counts: latestOffers! }
      : noOffersIn(offers)
        ? { when: `in ${SIGNUP_TRIAL_WINDOW_DAYS}d`, counts: offers }
        : null;
  const s1Trials = trials.bySource.s1;
  // A partial offer count would inflate the yield, so it needs both reads complete.
  const uncertain = offers.acceptanceUnknown > 0;
  const s1YieldPct = truncated || uncertain ? null : calcPct(s1Trials, offers.offersSent);
  const s1Yield = truncated || uncertain ? "n/a" : fmtPct(s1Trials, offers.offersSent);
  const yieldLine = `${plural(s1Trials, "trial")} from ${plural(offers.offersSent, "S1 offer")} in ${SIGNUP_TRIAL_WINDOW_DAYS}d (${s1Yield}).`;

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
      id: "convex_s1_offers",
      label: "Convex S1 trial offers read",
      severity: "red",
      triggered: false,
      summary: `${plural(offers.offersSent, "S1 offer")} in window`,
    },
    {
      id: "truncated_scan",
      label: "Convex read cap",
      severity: "amber",
      triggered: truncated,
      summary: truncated ? `${truncatedSources} read hit its bounded cap; counts are lower bounds` : "within bounded cap",
    },
    {
      id: "s1_offers_not_sent",
      label: "S1 trial offers not going out",
      severity: "amber",
      triggered: stoppedOffers !== null,
      summary: truncated
        ? "suppressed (read truncated)"
        : !offers.sendingEnabled
          ? "suppressed (lifecycle emails are switched off)"
          : `${plural(offers.offersSent, "S1 offer")} sent, ${plural(offers.eligible, "eligible account")} in ${SIGNUP_TRIAL_WINDOW_DAYS}d`,
    },
  ];

  let verdict: ReadoutVerdict = "PASS";
  let needsAction = false;
  let cause: string = yieldLine;
  let nextAction: string | undefined;

  if (truncated) {
    verdict = "INCONCLUSIVE";
    needsAction = true;
    cause = `${truncatedSources} read hit its bounded cap; reported counts are lower bounds.`;
    nextAction = "Paginate or raise the readout cap in convex/readouts/ledger.ts.";
  } else if (stoppedOffers) {
    verdict = "INCONCLUSIVE";
    needsAction = true;
    const { when, counts } = stoppedOffers;
    cause =
      `0 S1 trial offers sent ${when} although ${counts.eligible.toLocaleString("en-US")} accounts were eligible` +
      (counts.sentWithoutOffer > 0
        ? `; ${plural(counts.sentWithoutOffer, "S1 email")} went out without the trial link.`
        : ".");
    nextAction =
      "Check the S1 scan and send (convex/lifecycle/scan.ts, convex/lifecycle/send.ts) and the S1 rows in lifecycleEmails.";
  } else if (!offers.sendingEnabled) {
    verdict = "INCONCLUSIVE";
    cause = `Lifecycle emails are switched off, so no new S1 trial offers go out. ${yieldLine}`;
  } else if (latestSignups === 0 && rollingSignups === 0) {
    verdict = "INCONCLUSIVE";
    cause = "No signups recorded in the rolling 7-day UTC window.";
  } else if (offers.offersSent === 0) {
    verdict = "INCONCLUSIVE";
    cause = `0 S1 trial offers sent in ${SIGNUP_TRIAL_WINDOW_DAYS}d; only ${plural(offers.eligible, "account")} eligible (need ${S1_OFFERS_MIN_ELIGIBLE} to judge).`;
  }

  const uncertainty = `${plural(offers.acceptanceUnknown, "offer")} with unknown acceptance`;
  if (uncertain) {
    verdict = "INCONCLUSIVE";
    cause = `${cause} ${uncertainty}. Check Resend before calculating yield.`;
  }
  const primaryValue =
    (uncertain ? `S1 yield unavailable · ${uncertainty}` :
      `S1 ${s1Trials}/${offers.offersSent} offers (${s1Yield}) in ${SIGNUP_TRIAL_WINDOW_DAYS}d`) +
    ` · all sources ${latestTrials}/${latestSignups} signups${latestDay ? ` on ${latestDay}` : ""}, ${rollingTrials}/${rollingSignups} in ${SIGNUP_TRIAL_WINDOW_DAYS}d` +
    (truncated ? " · counts are lower bounds [truncated]" : "");

  const vsPassKill = truncated
    ? "truncated read"
    : !offers.sendingEnabled
      ? "lifecycle emails off"
      : stoppedOffers
        ? `0 offers sent ${stoppedOffers.when}`
        : `offers must go out when >= ${S1_OFFERS_MIN_ELIGIBLE} accounts are eligible`;

  const detailSlots: DetailSlot[] = [];

  if (truncated) {
    detailSlots.push({
      kind: "alert_card",
      label: "Bounded scan cap reached",
      severity: "amber",
      lines: [`${truncatedSources} read hit its bounded cap; counts are lower bounds and the S1 yield is not shown.`],
    });
  }

  detailSlots.push({
    kind: "facts",
    title: "S1 trial offers and trials started",
    accent: needsAction ? "amber" : "green",
    rows: [
      { label: "Cause", value: cause },
      {
        label: `S1 offers sent (${SIGNUP_TRIAL_WINDOW_DAYS}d)`,
        value: `${offers.offersSent.toLocaleString("en-US")} sent with the trial link · ${offers.sentWithoutOffer.toLocaleString("en-US")} sent without it · ${offers.notSent.toLocaleString("en-US")}/${offers.eligible.toLocaleString("en-US")} eligible accounts not sent`,
      },
      {
        label: latestDay ? `S1 offers sent (${latestDay})` : "S1 offers sent (latest UTC day)",
        value: `${(latestOffers?.offersSent ?? 0).toLocaleString("en-US")} sent · ${(latestOffers?.eligible ?? 0).toLocaleString("en-US")} accounts became eligible · ${plural(latestS1, "S1 trial")}`,
      },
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
  for (const d of offers.days) allDays.add(d.day);
  const sortedDays = [...allDays].sort();

  if (sortedDays.length > 0) {
    detailSlots.push({
      kind: "table",
      title: `Per-day breakdown (UTC, last ${SIGNUP_TRIAL_WINDOW_DAYS} complete days)`,
      headers: ["Day", "Signups", "New trials", "Trial %", "Lifecycle-flow %", "S1 offers", "D0 / S0 / S1 / Soft-wall / Settings"],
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
          (offersByDay.get(day)?.offersSent ?? 0).toLocaleString("en-US"),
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
      "Since #12506 the trial is offered in the S1 email, 48 h after signup, and in Settings from the same age. Zero trials on a day with offers going out is expected, not a fault. S1 emails sent before #12506 had no trial link and count as sent without it.",
      "S1 yield divides S1 trials started in the window by S1 offers sent in the window. A trial can come from an offer sent earlier. Trial % divides all trials started on a UTC day by that day's signups, who are mostly not yet old enough for the offer.",
      "Eligible = verified treatment accounts due at 48 h with no trial or paid history. Country followers normally skip S1. The brief experiment includes followers assigned the sample even if sending fails and excludes silent controls. Eligible counts by due day and offers by send day.",
      "Refused trial starts are not stored in Convex, so this section cannot show or alarm on them.",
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
    primaryLabel: "Trials per S1 offer (7d)",
    primaryValue,
    primaryNumeric: s1YieldPct,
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
      s1Offers: {
        acceptanceUnknown: offers.acceptanceUnknown,
        sent: offers.offersSent,
        sentWithoutOffer: offers.sentWithoutOffer,
        eligible: offers.eligible,
        notSent: offers.notSent,
      },
      s1YieldPct,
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
    "Track daily Clerk signups and the digest trials they start, measured against the S1 emails that offer the trial, so a broken offer pipeline is visible and a low yield is a number to read.",
  primaryMetric: {
    id: "s1_offer_to_trial_pct",
    label: "Trials per S1 offer (7d)",
    unit: "%",
  },
  guardrails: [
    { id: "clerk_source", label: "Clerk daily signups read", severity: "red" },
    { id: "convex_trials", label: "Convex digestTrials read", severity: "red" },
    { id: "convex_s1_offers", label: "Convex S1 trial offers read", severity: "red" },
    { id: "truncated_scan", label: "Convex read cap", severity: "amber" },
    { id: "s1_offers_not_sent", label: "S1 trial offers not going out", severity: "amber" },
  ],
  passLine: `S1 trial offers go out whenever >= ${S1_OFFERS_MIN_ELIGIBLE} accounts are eligible; trial yield is reported, not judged`,
  killLine: `0 S1 trial offers on the latest UTC day or in ${SIGNUP_TRIAL_WINDOW_DAYS}d with >= ${S1_OFFERS_MIN_ELIGIBLE} eligible accounts (amber)`,
  window: { kind: "rolling", days: SIGNUP_TRIAL_WINDOW_DAYS },
  retireOnFinal: false,
  frozenBaseline: "Day-over-day ledger snapshot & 7-day rolling counts",
  minimumSample: `Rolling ${SIGNUP_TRIAL_WINDOW_DAYS} complete UTC days (continuous)`,
  dataSources: ["clerk", "convex-table"],
  cadence: { kind: "daily" },
  schedule: {
    upstream: `Live Clerk daily signups + Convex digestTrials and S1 lifecycleEmails (rolling ${SIGNUP_TRIAL_WINDOW_DAYS} complete UTC days)`,
  },
  specVersion: 2,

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

    const offersPromise: Promise<AdapterResult<S1TrialOffersSummary>> = ctx.runQuery
      ? collectS1TrialOffers({ runQuery: ctx.runQuery as ActionCtx["runQuery"] }, {
          startMs: windowStartMs,
          endMs: windowEndMs,
          now: ctx.now,
          deadlineMs: Date.now() + perSourceBudget,
        })
          .then((val) =>
            okAdapterResult(
              "convex-table",
              val,
              {
                complete: !val.truncated,
                partial: val.truncated,
                truncated: val.truncated,
                notes: val.truncated ? ["S1 trial offers read hit its page cap or time budget"] : [],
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

    const [clerkResult, trialsResult, offersResult] = await Promise.all([
      clerkPromise,
      trialsPromise,
      offersPromise,
    ]);
    return evaluateSignupToTrialRate(clerkResult, trialsResult, offersResult, {
      period: ctx.period,
      now: ctx.now,
    });
  },
};

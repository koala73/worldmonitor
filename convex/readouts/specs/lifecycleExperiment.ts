import { internal } from "../../_generated/api";
import { LIFECYCLE_STAGES, type LifecycleStage } from "../../lifecycle/copy";
import { isLifecycleSendingEnabled } from "../../lifecycle/enrollment";
import {
  type FirstDayMetrics,
  computeReturnLift,
  LIFECYCLE_SIGNUP_WINDOWS,
  type LifecycleExperimentReadout,
  MIN_ZTEST_PER_COHORT,
  type ReturnLiftStats,
  type SignupWindowMetrics,
  WIND_DOWN_FINAL_READOUT_GRACE_MS,
} from "../../lifecycle/readout";
import { fetchLifecycleCohortMetrics, type LifecycleQueryRunner } from "../adapters/convexTable";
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

const DAY_MS = 24 * 60 * 60 * 1000;
const WIND_DOWN_MATURE_MS = 30 * DAY_MS;

function fmtPct(num: number, denom: number): string {
  if (denom <= 0) return "n/a";
  return `${((num / denom) * 100).toFixed(1)}%`;
}

function fmtSignedPp(val: number | null): string {
  if (val === null) return "n/a";
  return `${val >= 0 ? "+" : ""}${val.toFixed(1)} pp`;
}

function fmtPValue(p: number | null): string {
  if (p === null) return "n/a";
  if (p < 0.001) return "<0.001";
  return p.toFixed(3);
}

function cohortCell(count: number, denom: number): string {
  return `${count.toLocaleString("en-US")} (${fmtPct(count, denom)})`;
}

function ratioCell(count: number, denom: number): string {
  return `${count.toLocaleString("en-US")}/${denom.toLocaleString("en-US")} (${fmtPct(count, denom)})`;
}

function fmtUtcMinute(ms: number): string {
  return new Date(ms).toISOString().slice(0, 16).replace("T", " ");
}

function returnReadText(label: string, lift: ReturnLiftStats): string {
  if (lift.treatmentMature < MIN_ZTEST_PER_COHORT || lift.holdoutMature < MIN_ZTEST_PER_COHORT) {
    return `${label}: too early (n=${lift.treatmentMature} vs ${lift.holdoutMature}, need ${MIN_ZTEST_PER_COHORT} per arm).`;
  }
  return `${label}: ${fmtSignedPp(lift.diffPp)}, p=${fmtPValue(lift.pValue)}.`;
}

function firstDayRows(t: FirstDayMetrics, h: FirstDayMetrics): string[][] {
  const row = (label: string, cell: (m: FirstDayMetrics) => string) =>
    [label, ...[t, h].map(m => m.mature ? cell(m) : "pending")];
  const rate = (n: number, m: FirstDayMetrics) => `${n}/${m.mature} (${(100 * n / m.mature).toFixed(2)}%)`;
  const receipts = (totals: Record<string, number>, mature: number) =>
    Object.entries(totals).sort().map(([currency, minor]) =>
      `${currency} ${(minor / 100 / mature).toFixed(3)}`).join(" + ") || "0";
  return [
    ["Excluded from 24h · signup time unknown", ...[t, h].map(m => m.signupUnknown.toLocaleString("en-US"))],
    row("Included · enrolled at least 24h after signup", m => rate(m.enrolledAfterDayOne, m)),
    row("24h checkout initiated · server", m => rate(m.initiated, m)),
    row("24h hosted checkout", m => m.checkoutExpired ? "history expired" : rate(m.checkout, m)),
    row("  ↳ D0 recorded before checkout", m => m.checkoutExpired ? "history expired" : ratioCell(m.shownBeforeCheckout, m.checkout)),
    row("24h payment attempted", m => rate(m.attempted, m)),
    row("24h first paid · all plans", m => m.timingUnknown ? "timing incomplete" : rate(m.paid, m)),
    row("24h first paid · monthly Pro", m => m.timingUnknown || m.planUnknown ? "incomplete" : rate(m.monthly, m)),
    row("24h all-plan receipts / signup", m =>
      m.timingUnknown || m.allPlansAmountUnknown ? "incomplete" : receipts(m.allPlansMinor, m.mature)),
    row("24h monthly Pro receipts / signup", m =>
      m.timingUnknown || m.planUnknown || m.amountUnknown ? "incomplete" : receipts(m.monthlyMinor, m.mature)),
  ];
}

/** One treatment-vs-holdout table per sign-up window that has accounts. */
function signupWindowSlots({ treatment, holdout, firstDayUnavailable }: LifecycleExperimentReadout): DetailSlot[] {
  return LIFECYCLE_SIGNUP_WINDOWS.flatMap((window, idx): DetailSlot[] => {
    const t = treatment.signupWindows[idx]!;
    const h = holdout.signupWindows[idx]!;
    const td = treatment.firstDay[idx]!;
    const hd = holdout.firstDay[idx]!;
    if (t.enrolled + h.enrolled === 0 && !td.mature && !hd.mature) return [];
    const next = LIFECYCLE_SIGNUP_WINDOWS[idx + 1];
    const signedUp = next
      ? `Signed up ${fmtUtcMinute(window.startsAt)} to ${fmtUtcMinute(next.startsAt)} UTC.`
      : `Signed up since ${fmtUtcMinute(window.startsAt)} UTC.`;
    const day2 = computeReturnLift(
      { returned: t.returnedDay2, mature: t.matureDay2 },
      { returned: h.returnedDay2, mature: h.matureDay2 },
    );
    const day8 = computeReturnLift(
      { returned: t.returnedDay8, mature: t.matureDay8 },
      { returned: h.returnedDay8, mature: h.matureDay8 },
    );
    const row = (label: string, cell: (m: SignupWindowMetrics) => string) => [label, cell(t), cell(h)];
    return [
      {
        kind: "table",
        title: `Sign-up window ${idx + 1} (#${window.pr}): ${window.label}`,
        headers: ["Signed up in this window", "Treatment", "Holdout"],
        rows: [
          row("Enrolled", (m) => m.enrolled.toLocaleString("en-US")),
          ...(firstDayUnavailable ? [] : firstDayRows(td, hd)),
          row("D0 shown", (m) => cohortCell(m.d0Shown, m.enrolled)),
          row("Followed country", (m) => cohortCell(m.followedCountry, m.enrolled)),
          row("Started trial", (m) => cohortCell(m.trialStarted, m.enrolled)),
          row("Active paid", (m) => cohortCell(m.paid, m.enrolled)),
          row("  ↳ Paid direct (no trial)", (m) => ratioCell(m.paidWithoutTrial, m.enrolled - m.trialStarted)),
          row("  ↳ Started trial → paid", (m) => ratioCell(m.paidWithTrial, m.trialStarted)),
          row("Day 2+ return", (m) => ratioCell(m.returnedDay2, m.matureDay2)),
          row("Day 8+ return", (m) => ratioCell(m.returnedDay8, m.matureDay8)),
        ],
        note: `${signedUp} ${returnReadText("Day 2+ return", day2)} ${returnReadText("Day 8+ return", day8)}`,
      },
    ];
  });
}

export function evaluateLifecycleReadout(
  result: AdapterResult<LifecycleExperimentReadout>,
  opts: { period: string; now: number; latestEnrolledAt?: number | null; alertedHoldoutLeakAt?: number },
): SpecEvaluation {
  if (result.error || !result.value) {
    const errMsg = result.error?.message ?? "convex-table adapter failed";
    return {
      experimentId: "lifecycle-experiment",
      period: opts.period,
      evaluatedAt: opts.now,
      verdict: "BROKEN",
      phase: "running",
      needsAction: true,
      nextAction: "Inspect Convex lifecycle readout query",
      cause: errMsg,
      primaryLabel: "Day 8+ return lift",
      primaryValue: "n/a",
      primaryNumeric: null,
      vsPassKill: "source error (convex-table)",
      windowProgress: "ongoing A/B",
      guardrails: [
        {
          id: "source_error",
          label: "Convex query failed",
          severity: "red",
          triggered: true,
          summary: errMsg,
        },
      ],
      detailSlots: [
        {
          kind: "alert_card",
          label: "Source failure",
          severity: "red",
          lines: [errMsg],
        },
      ],
      immediateAlerts: [],
    };
  }

  const r = result.value;
  const { treatment, holdout, day8ReturnComparison: d8, day2ReturnComparison: d2 } = r;
  const totalEnrolled = treatment.enrolled + holdout.enrolled;
  const matureEnough =
    d8.treatmentMature >= MIN_ZTEST_PER_COHORT && d8.holdoutMature >= MIN_ZTEST_PER_COHORT;
  const bounceRate =
    treatment.enrolled > 0 ? treatment.bouncedOrComplained / treatment.enrolled : 0;
  const highBounce = treatment.enrolled >= MIN_ZTEST_PER_COHORT && bounceRate >= 0.05;
  const holdoutLeak = holdout.holdoutLeakSent > 0;

  const isWindDownFinal =
    !r.enabled &&
    typeof opts.latestEnrolledAt === "number" &&
    opts.now >= opts.latestEnrolledAt + WIND_DOWN_MATURE_MS;

  const guardrails: GuardrailResult[] = [
    {
      id: "holdout_leak",
      label: "Holdout leak",
      severity: "red",
      triggered: holdoutLeak,
      immediateAlert: true,
      summary: holdoutLeak
        ? `${holdout.holdoutLeakSent} lifecycle email(s) sent to holdout accounts`
        : "0 emails sent to holdout",
    },
    {
      id: "truncated_scan",
      label: "Pagination cap",
      severity: "amber",
      triggered: r.truncated,
      summary: r.truncated
        ? "Enrollment scan hit page cap; counts are partial lower bounds"
        : "Full cohort scan complete",
    },
    {
      id: "bounce_complaint_rate",
      label: "Bounce / complaint rate",
      severity: "amber",
      triggered: highBounce,
      summary: `${treatment.bouncedOrComplained}/${treatment.enrolled} (${fmtPct(treatment.bouncedOrComplained, treatment.enrolled)})`,
    },
  ];

  const immediateAlerts: ImmediateAlertTrigger[] = [];
  if (holdoutLeak && holdout.holdoutLeakLatestAt >= (opts.alertedHoldoutLeakAt ?? 0)) {
    immediateAlerts.push({
      eventKey: `holdout_leak_${holdout.holdoutLeakLatestAt}`,
      dedupeScope: "event",
      label: "Holdout leak detected",
      subjectDetail: `Lifecycle experiment: ${holdout.holdoutLeakSent} holdout email(s) sent`,
      summary: `${holdout.holdoutLeakSent} lifecycle email(s) were sent to holdout-cohort accounts, violating 80/20 A/B isolation.`,
      detailSlots: [
        {
          kind: "facts",
          title: "Holdout integrity",
          accent: "red",
          rows: [
            { label: "Holdout emails sent", value: String(holdout.holdoutLeakSent) },
            { label: "Holdout enrolled", value: String(holdout.enrolled) },
            { label: "Treatment enrolled", value: String(treatment.enrolled) },
          ],
        },
      ],
    });
  }

  let verdict: ReadoutVerdict;
  let phase: ReadoutPhase = isWindDownFinal ? "final" : "running";
  let needsAction = false;
  let nextAction: string | undefined;
  let cause: string | undefined;

  if (holdoutLeak) {
    verdict = "BROKEN";
    phase = "running";
    needsAction = true;
    cause = `${holdout.holdoutLeakSent} email(s) sent to holdout cohort`;
    nextAction = "Fix holdout gating in convex/lifecycle/enrollment.ts (#11549)";
  } else if (r.truncated) {
    // Never recommend rollout (PASS/KILL) from a truncated cohort scan.
    // Stay running during the active window; during the final wind-down week
    // emit a final INCONCLUSIVE readout so the spec never drops out silently
    // when isActive stops after the 37-day grace boundary.
    verdict = "INCONCLUSIVE";
    phase = isWindDownFinal ? "final" : "running";
    needsAction = true;
    cause = isWindDownFinal
      ? "Wind-down scan hit pagination cap; partial scan cannot support a PASS/KILL rollout decision"
      : "Cohort pagination cap reached; partial scan cannot support a PASS/KILL rollout decision";
    nextAction = isWindDownFinal
      ? "Run manual full-cohort check before rollout/closing #11549 (wind-down scan hit pagination cap)"
      : "Inspect lifecycle readout pagination cap or retry scan (#11549)";
  } else if (matureEnough && d8.pValue !== null && d8.pValue < 0.05 && d8.diffPp !== null) {
    if (d8.diffPp >= 3.0) {
      verdict = "PASS";
      needsAction = true;
      nextAction = "Ship lifecycle emails to 100% and close #11549";
      cause = `Day 8+ return lift ${fmtSignedPp(d8.diffPp)} (p=${fmtPValue(d8.pValue)})`;
    } else if (d8.diffPp <= 0) {
      verdict = "KILL";
      needsAction = true;
      nextAction = "Turn off LIFECYCLE_EMAILS_ENABLED and close #11549";
      cause = `Day 8+ return lift ${fmtSignedPp(d8.diffPp)} (p=${fmtPValue(d8.pValue)})`;
    } else {
      verdict = "INCONCLUSIVE";
      needsAction = isWindDownFinal;
      cause = `Positive lift ${fmtSignedPp(d8.diffPp)} below +3.0 pp pass threshold`;
      if (isWindDownFinal) nextAction = "Review final #11549 wind-down numbers and close";
    }
  } else {
    verdict = "INCONCLUSIVE";
    needsAction = isWindDownFinal;
    if (isWindDownFinal) {
      cause = `Wind-down complete without statistically significant Day 8+ lift (n=${d8.treatmentMature}/${d8.holdoutMature})`;
      nextAction = "Review final #11549 wind-down numbers and close";
    } else if (!matureEnough) {
      cause = `Early sample: ${d8.treatmentMature} treatment / ${d8.holdoutMature} holdout mature Day 8+ (need >=${MIN_ZTEST_PER_COHORT}/arm)`;
    } else {
      cause = `Not yet significant: Day 8+ lift ${fmtSignedPp(d8.diffPp)} (p=${fmtPValue(d8.pValue)})`;
    }
  }

  const primaryValue = matureEnough
    ? `${fmtSignedPp(d8.diffPp)} (p=${fmtPValue(d8.pValue)})`
    : d8.diffPp !== null
      ? `${fmtSignedPp(d8.diffPp)} (early, n=${d8.treatmentMature}/${d8.holdoutMature})`
      : `early (n=${d8.treatmentMature}/${d8.holdoutMature})`;

  const vsPassKill = holdoutLeak
    ? `BREACH: ${holdout.holdoutLeakSent} holdout leak(s)`
    : matureEnough
      ? `pass >= +3.0 pp (p<0.05) · kill <= 0 pp`
      : `need >=${MIN_ZTEST_PER_COHORT}/arm mature`;

  const windowProgress = r.enabled
    ? `active · ${totalEnrolled.toLocaleString("en-US")} enrolled`
    : isWindDownFinal
      ? `wind-down final · ${totalEnrolled.toLocaleString("en-US")} enrolled`
      : `wind-down · ${totalEnrolled.toLocaleString("en-US")} enrolled`;

  const detailSlots: DetailSlot[] = [];
  if (holdoutLeak) {
    detailSlots.push({
      kind: "alert_card",
      label: "Holdout leak",
      severity: "red",
      lines: [
        `${holdout.holdoutLeakSent} lifecycle email(s) were sent to holdout accounts.`,
      ],
    });
  }
  const unclassifiedPaymentTiming =
    (treatment.paidTimingUnclassified ?? 0) + (holdout.paidTimingUnclassified ?? 0);
  const hasPaymentTimingGap = Boolean(r.paymentTimingTruncated) || unclassifiedPaymentTiming > 0;
  if (r.truncated || hasPaymentTimingGap || highBounce) {
    const lines: string[] = [];
    if (r.truncated) lines.push("Pagination cap reached; counts below are lower bounds.");
    if (hasPaymentTimingGap) {
      lines.push(
        `Payment event history cap reached for ${unclassifiedPaymentTiming} account(s); trial-to-paid timing is left unclassified for incomplete histories.`,
      );
    }
    if (highBounce) {
      lines.push(
        `Bounce/complaint rate is ${fmtPct(treatment.bouncedOrComplained, treatment.enrolled)} (${treatment.bouncedOrComplained}/${treatment.enrolled}).`,
      );
    }
    detailSlots.push({ kind: "alert_card", label: "Experiment caveats", severity: "amber", lines });
  }

  const windowSlots = signupWindowSlots(r);
  detailSlots.push({
    kind: "facts",
    title: "Return lift comparison",
    accent: holdoutLeak ? "red" : verdict === "PASS" ? "green" : "amber",
    rows: [
      {
        label: "Day 8+ return (primary)",
        value: `Treatment ${d8.treatmentReturned}/${d8.treatmentMature} (${fmtPct(d8.treatmentReturned, d8.treatmentMature)}) vs Holdout ${d8.holdoutReturned}/${d8.holdoutMature} (${fmtPct(d8.holdoutReturned, d8.holdoutMature)}) · ${fmtSignedPp(d8.diffPp)} · p=${fmtPValue(d8.pValue)}`,
      },
      {
        label: "Day 2+ return",
        value: `Treatment ${d2.treatmentReturned}/${d2.treatmentMature} (${fmtPct(d2.treatmentReturned, d2.treatmentMature)}) vs Holdout ${d2.holdoutReturned}/${d2.holdoutMature} (${fmtPct(d2.holdoutReturned, d2.holdoutMature)}) · ${fmtSignedPp(d2.diffPp)} · p=${fmtPValue(d2.pValue)}`,
      },
    ],
    note:
      windowSlots.length > 1
        ? `This headline pools ${windowSlots.length} different treatments. The sign-up windows below compare treatment with holdout inside each one.`
        : undefined,
  });

  if (windowSlots.length) {
    detailSlots.push({
      kind: "note",
      title: "First 24 hours after signup",
      lines: r.firstDayUnavailable ? ["First-day data unavailable. The lifecycle and holdout checks ran separately."] : [
        "24h rates exclude accounts with Product analytics off and require a confirmed Clerk signup time and a full day of observation. Incomplete coverage can bias rates.",
        "24h rows use Clerk signup time. Other rows use first contact or enrollment, so accounts can fall in different windows. Late enrollees count toward signup rates even though their first day preceded assignment.",
        "Checkout initiated counts the first authenticated request the server admitted. Browser clicks that never reached admission are excluded. Hosted checkout counts a recorded session.",
        "Each step counts an account once and independently. Missing signals can leave gaps between steps. Attempts include failed, pending, cancelled and successful charges.",
        "D0 order uses the first hosted checkout and the recorded prompt time. These comparisons cannot establish the prompt’s effect.",
        "Monthly Pro includes Business and MCP monthly. Receipts use the first successful charge per account, excluding tax, before fees, by settlement currency. Full reversals through this report reduce receipts to zero. Partial refunds or missing data can leave totals incomplete.",
      ],
    });
  }
  detailSlots.push(...windowSlots);
  if (windowSlots.length > 1) {
    detailSlots.push({
      kind: "note",
      title: "Reading the sign-up windows",
      lines: [
        "Accounts are grouped by sign-up time, and counts are as of now, so newer windows have had less time to act, pay or return.",
        "Since #12506 the S1 email offers the trial, so accounts from an earlier window that reached 48 h after that deploy could also start one.",
        "The pass and kill lines apply to the pooled headline only. A window's p-value is one of several looks, so read it as a hint.",
      ],
    });
  }

  const treatmentNoTrial = Math.max(0, treatment.enrolled - treatment.trialStarted);
  const holdoutNoTrial = Math.max(0, holdout.enrolled - holdout.trialStarted);
  const cohortTableRows: string[][] = [
    ["Enrolled", treatment.enrolled.toLocaleString("en-US"), holdout.enrolled.toLocaleString("en-US")],
    ["Verified", cohortCell(treatment.verified, treatment.enrolled), cohortCell(holdout.verified, holdout.enrolled)],
    ["D0 shown", cohortCell(treatment.d0Shown, treatment.enrolled), cohortCell(holdout.d0Shown, holdout.enrolled)],
    ["Followed country", cohortCell(treatment.followedCountry, treatment.enrolled), cohortCell(holdout.followedCountry, holdout.enrolled)],
    ["Started trial", cohortCell(treatment.trialStarted, treatment.enrolled), cohortCell(holdout.trialStarted, holdout.enrolled)],
    ["Active paid", cohortCell(treatment.paid, treatment.enrolled), cohortCell(holdout.paid, holdout.enrolled)],
    ["  ↳ Paid direct (no trial)", ratioCell(treatment.paidWithoutTrial, treatmentNoTrial), ratioCell(holdout.paidWithoutTrial, holdoutNoTrial)],
    ["  ↳ Started trial → paid", ratioCell(treatment.paidWithTrial, treatment.trialStarted), ratioCell(holdout.paidWithTrial, holdout.trialStarted)],
    ["  ↳ Trial → paid [0, 2h)", ratioCell(treatment.paidWithTrialWithin2h, treatment.trialStarted), ratioCell(holdout.paidWithTrialWithin2h, holdout.trialStarted)],
    ["  ↳ Trial → paid [2h, expiry)", ratioCell(treatment.paidWithTrialBeforeExpiry, treatment.trialStarted), ratioCell(holdout.paidWithTrialBeforeExpiry, holdout.trialStarted)],
    ["  ↳ Expired trial → paid (>= expiry)", ratioCell(treatment.paidAfterTrialExpired, treatment.trialExpired), ratioCell(holdout.paidAfterTrialExpired, holdout.trialExpired)],
    ...(unclassifiedPaymentTiming > 0
      ? [
          [
            "  ↳ Trial → paid (timing unclassified)",
            ratioCell(treatment.paidTimingUnclassified, treatment.trialStarted),
            ratioCell(holdout.paidTimingUnclassified, holdout.trialStarted),
          ],
        ]
      : []),
    ["Unsubscribed", cohortCell(treatment.unsubscribed, treatment.enrolled), cohortCell(holdout.unsubscribed, holdout.enrolled)],
    ["Bounced / complained", cohortCell(treatment.bouncedOrComplained, treatment.enrolled), cohortCell(holdout.bouncedOrComplained, holdout.enrolled)],
  ];

  detailSlots.push({
    kind: "table",
    title: "Cohort funnel (80/20 split)",
    headers: ["Stage", "Treatment", "Holdout"],
    rows: cohortTableRows,
  });

  detailSlots.push({
    kind: "facts",
    title: "D0 activation screen & trial sources (treatment)",
    rows: [
      {
        label: "D0 actions",
        value: `Trial ${treatment.d0TrialStarted} · Follow country ${treatment.d0CountryFollowed} · Follow beat ${treatment.d0BeatFollowed} · Dismiss ${treatment.d0Dismissed}`,
      },
      {
        label: "Trial sources",
        value: `D0 ${treatment.trialSourceD0} · S0 ${treatment.trialSourceS0} · S1 ${treatment.trialSourceS1} · Soft-wall ${treatment.trialSourceSoftWall} · Settings ${treatment.trialSourceSettings}`,
      },
      {
        label: "Email engagement",
        value: `${treatment.uniqueUsersEmailed} emailed · ${treatment.uniqueUsersClicked} clicked (${fmtPct(treatment.uniqueUsersClicked, treatment.uniqueUsersEmailed)})`,
      },
    ],
  });

  detailSlots.push({
    kind: "table",
    title: "Stage ledger (S0–S4)",
    headers: ["Stage", "Sent", "Skipped", "Held", "Claimed", "Abandoned"],
    rows: LIFECYCLE_STAGES.map((stage: LifecycleStage) => {
      const m = r.stages[stage];
      return [
        stage,
        String(m.sent),
        String(m.skipped),
        String(m.held),
        String(m.claimed),
        String(m.abandoned),
      ];
    }),
    note:
      r.topSkipReasons.length > 0
        ? `Top skips: ${r.topSkipReasons.map((s) => `${s.reason}=${s.count}`).join(", ")}`
        : undefined,
  });

  return {
    experimentId: "lifecycle-experiment",
    period: opts.period,
    evaluatedAt: opts.now,
    verdict,
    phase,
    needsAction,
    nextAction,
    cause,
    primaryLabel: "Day 8+ return lift",
    primaryValue,
    primaryNumeric: d8.diffPp,
    vsPassKill,
    windowProgress,
    guardrails,
    snapshot: {
      treatmentEnrolled: treatment.enrolled,
      holdoutEnrolled: holdout.enrolled,
      day8DiffPp: d8.diffPp,
      day8PValue: d8.pValue,
      holdoutLeakSent: holdout.holdoutLeakSent,
    },
    detailSlots,
    immediateAlerts,
  };
}

export const lifecycleExperimentSpec: ReadoutSpecDefinition = {
  id: "lifecycle-experiment",
  title: "Signup lifecycle email A/B",
  linkedIssue: 11549,
  hypothesis: "Onboarding lifecycle emails (S0–S4) increase Day 8+ subscriber return rate vs 20% holdout.",
  primaryMetric: { id: "day8_return_lift_pp", label: "Day 8+ return lift", unit: "pp" },
  guardrails: [
    { id: "holdout_leak", label: "Holdout leak", severity: "red", immediateAlert: true },
    { id: "truncated_scan", label: "Pagination cap", severity: "amber" },
    { id: "bounce_complaint_rate", label: "Bounce / complaint rate", severity: "amber" },
  ],
  passLine: ">= +3.0 pp Day 8+ return lift (p < 0.05, >=20/arm)",
  killLine: "<= 0 pp lift (p < 0.05) or holdout leak",
  window: { kind: "ongoing" },
  retireOnFinal: true,
  frozenBaseline: "Live 20% randomized holdout arm",
  minimumSample: ">= 20 mature Day 8+ accounts per arm",
  dataSources: ["convex-table"],
  // Daily, not weekly: it reads live Convex tables, and a weekly Monday run
  // cached one snapshot that every digest until Sunday repeated.
  cadence: { kind: "daily" },
  schedule: {
    upstream: "Convex lifecycle-email-scan every 15m + live enrollment tables",
    settlement: "Day 8+ cohort maturity",
  },

  async isActive(ctx: SpecRunContext) {
    if (!ctx.runQuery) return { active: true };
    const bounds = (await ctx.runQuery(internal.lifecycle.readout.getLifecycleEnrollmentBounds, {
      now: ctx.now,
    })) as {
      hasEnrollments?: boolean;
      latestEnrolledAt?: number | null;
    } | null;
    if (!bounds?.hasEnrollments) {
      return { active: false, reason: "no_enrollments" };
    }
    const enabled = isLifecycleSendingEnabled(ctx.now);
    if (
      !enabled &&
      typeof bounds.latestEnrolledAt === "number" &&
      ctx.now >= bounds.latestEnrolledAt + WIND_DOWN_FINAL_READOUT_GRACE_MS
    ) {
      return { active: false, reason: "wind_down_ended" };
    }
    return { active: true };
  },

  async evaluate(ctx: SpecRunContext): Promise<SpecEvaluation> {
    const startedAt = Date.now();
    if (!ctx.runQuery) {
      return evaluateLifecycleReadout(
        {
          source: "convex-table",
          value: null,
          coverage: { complete: false, partial: false, truncated: false, notes: [] },
          freshness: { asOfMs: null, ageMs: null, stale: true },
          error: { code: "missing_context", message: "convex-table: runQuery unavailable", retryable: false },
        },
        { period: ctx.period, now: ctx.now },
      );
    }

    const bounds = (await ctx.runQuery(internal.lifecycle.readout.getLifecycleEnrollmentBounds, {
      now: ctx.now,
    })) as {
      latestEnrolledAt?: number | null;
    } | null;
    const alertedHoldoutLeakAt = (await ctx.runQuery(
      internal.lifecycle.readout.getAlertedHoldoutLeakAt,
      { now: ctx.now },
    )) as number;
    const result = await fetchLifecycleCohortMetrics({
      ctx: { runQuery: ctx.runQuery as LifecycleQueryRunner["runQuery"] },
      alertedHoldoutLeakAt,
      now: ctx.now,
      budgetMs: ctx.budgetMs === undefined ? undefined : Math.max(0, ctx.budgetMs - (Date.now() - startedAt)),
    });
    return evaluateLifecycleReadout(result, {
      period: ctx.period,
      now: ctx.now,
      latestEnrolledAt: bounds?.latestEnrolledAt ?? null,
      alertedHoldoutLeakAt,
    });
  },
};

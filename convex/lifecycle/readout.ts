/**
 * Signup lifecycle experiment readout data collector (#11549).
 *
 * Paginates `lifecycleEnrollments` by cohort (`treatment` vs `holdout`) in
 * bounded read-only pages and joins each account's live return, trial, follow,
 * active paid, email-ledger, click, and suppression state.
 *
 * Scheduled delivery is owned by the generic daily readout dispatcher
 * (`convex/readouts/dispatch.ts`, spec `lifecycle-experiment`); this module
 * remains the read-only data collector and on-demand CLI entrypoint
 * (`getLifecycleExperimentReadout`).
 *
 * Contains aggregate counts and rates only — never per-user PII.
 */

import { v } from "convex/values";
import { internal } from "../_generated/api";
import type { Doc } from "../_generated/dataModel";
import { internalAction, internalQuery, type ActionCtx, type QueryCtx } from "../_generated/server";
import {
  hasAccessAt,
  isPaymentChargeRevoked,
  summarizePaymentRevocations,
} from "../payments/subscriptionHelpers";
import { allowsCheckoutAnalytics, CHECKOUT_SESSION_EVENT_RETENTION_MS, firstChargeNet, reportPaymentOutcome } from "../payments/checkoutSessionLog";
import { hasUnknownS1Acceptance, READOUT_RETRY_MAX_AGE_MS } from "../readouts/ledger";
import { alertExperimentId } from "../readouts/types";
import { LIFECYCLE_STAGES, type LifecycleStage } from "./copy";
import {
  getEffectiveLifecycleCutoffMs,
  isLifecycleSendingEnabled,
  LIFECYCLE_HARD_FLOOR_MS,
  type LifecycleCohort,
} from "./enrollment";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
export const DAY2_MATURE_MS = 2 * DAY_MS;
export const DAY2_RETURN_OFFSET_MS = 1 * DAY_MS;
export const DAY8_MATURE_MS = 8 * DAY_MS;
export const DAY8_RETURN_OFFSET_MS = 7 * DAY_MS;
export const TRIAL_IMMEDIATE_PAID_WINDOW_MS = 2 * HOUR_MS;
export const MIN_ZTEST_PER_COHORT = 20;

export const READOUT_PAGE_SIZE = 50;
export const READOUT_MAX_PAGES_PER_COHORT = 400;
export const READOUT_PAYMENT_EVENTS_INLINE_CAP = 100;
export const READOUT_PAYMENT_EVENTS_PAGE_SIZE = 100;
export const READOUT_PAYMENT_EVENTS_MAX_PAGES = 20;
/**
 * After lifecycle sending is switched off to wind down the experiment, keep
 * evaluating readouts until the last enrolled account finishes a full 30-day
 * evaluation window, plus 7 days of slack.
 */
export const WIND_DOWN_FINAL_READOUT_GRACE_MS = 37 * DAY_MS;

export const ADMIN_EMAIL = "elie@worldmonitor.app";

export interface LifecycleSignupWindow {
  /** What the treatment arm got when it signed up in this window. */
  label: string;
  /** When production began serving it (ms). The window ends where the next one starts. */
  startsAt: number;
  /** PR that made the change. */
  pr: number;
}

/**
 * Versions of the #11549 treatment, oldest first. Every readout metric that
 * compares treatment with holdout is also reported per window, because the
 * pooled numbers mix different treatments.
 *
 * When a PR changes what the treatment arm gets, add ONE line at the end:
 *   { label: "...", startsAt: Date.parse("<production deploy time>"), pr: <number> },
 * Use the time production started serving the change, not the merge time: the
 * "Convex deploy (prod)" step for a server change, the Vercel Production
 * deployment for a browser-only change, the later of the two when the change
 * needs both. No other code needs editing; the tests pin the list and the last
 * window's "Signed up since" note, so update those with it.
 */
export const LIFECYCLE_SIGNUP_WINDOWS: readonly LifecycleSignupWindow[] = [
  { label: "Day-0 screen about 46 s after signup, with trial", startsAt: LIFECYCLE_HARD_FLOOR_MS, pr: 11606 },
  { label: "Day-0 screen seconds after signup, with trial", startsAt: Date.parse("2026-12-12T09:43:41Z"), pr: 12390 },
  { label: "no Day-0 screen, trial offered in the S1 email at 48 h", startsAt: Date.parse("2026-12-14T07:24:21Z"), pr: 12506 },
  // #12623 needs both sides: Convex was live at 08:21:11Z, the dashboard bundle at 08:27:45Z.
  // Treatment accounts up to 24 h old at that time can also see the screen.
  { label: "Day-0 follow screen without trial, trial offered in the S1 email at 48 h", startsAt: Date.parse("2026-12-17T08:27:45Z"), pr: 12623 },
];

/** Index of the window an account signed up in; a start time belongs to its own window. */
export function lifecycleSignupWindowIndex(signedUpAt: number): number {
  return Math.max(0, LIFECYCLE_SIGNUP_WINDOWS.filter((w) => signedUpAt >= w.startsAt).length - 1);
}

const SIGNUP_WINDOW_METRICS = [
  "enrolled",
  "d0Shown",
  "followedCountry",
  "trialStarted",
  "paid",
  "paidWithoutTrial",
  "paidWithTrial",
  "matureDay2",
  "returnedDay2",
  "matureDay8",
  "returnedDay8",
] as const;
type SignupWindowMetric = (typeof SIGNUP_WINDOW_METRICS)[number];
export type SignupWindowMetrics = Record<SignupWindowMetric, number>;

function emptyFirstDay() {
  return {
    signupUnknown: 0, mature: 0, enrolledAfterDayOne: 0, initiated: 0, attempted: 0,
    checkout: 0, shownBeforeCheckout: 0, checkoutExpired: 0,
    paid: 0, monthly: 0, timingUnknown: 0, planUnknown: 0, amountUnknown: 0,
    allPlansAmountUnknown: 0, allPlansMinor: {} as Record<string, number>,
    monthlyMinor: {} as Record<string, number>,
  };
}
export type FirstDayMetrics = ReturnType<typeof emptyFirstDay>;

// Count eligible mature enrollments, including buyers who never opened the dashboard
// and accounts whose access has since expired. Only the first charge qualifies.
async function collectFirstDay(
  ctx: QueryCtx, bucket: FirstDayMetrics, enrollment: Doc<"lifecycleEnrollments">,
  start: number, asOf: number,
) {
  const end = start + DAY_MS;
  if (end > asOf) return;
  bucket.mature++;
  // Keep the signup denominator independent of when the enrollment job ran.
  if (enrollment.enrolledAt >= end) bucket.enrolledAfterDayOne++;
  const { userId, d0ShownAt } = enrollment;
  // The rate-limit window rotates in place. Only creation dates the first admission.
  const admission = await ctx.db.query("checkoutAdmissions")
    .withIndex("by_user", q => q.eq("userId", userId)).first();
  if (admission && admission._creationTime >= start && admission._creationTime < end) bucket.initiated++;
  const attempt = await ctx.db.query("paymentEvents")
    .withIndex("by_userId_occurredAt", q => q.eq("userId", userId).gte("occurredAt", start).lt("occurredAt", end))
    .filter(q => q.and(q.eq(q.field("type"), "charge"), q.or(
      q.eq(q.field("status"), "failed"), q.eq(q.field("status"), "processing"),
      q.eq(q.field("status"), "requires_customer_action"), q.eq(q.field("status"), "cancelled"),
      q.eq(q.field("status"), "succeeded"),
    ))).first();
  if (attempt) bucket.attempted++;
  if (start < asOf - CHECKOUT_SESSION_EVENT_RETENTION_MS) {
    bucket.checkoutExpired++;
  } else {
    const session = await ctx.db.query("checkoutSessionEvents")
      .withIndex("by_user_occurredAt", q => q.eq("userId", userId).gte("occurredAt", start).lt("occurredAt", end))
      .first();
    if (session) {
      bucket.checkout++;
      if (d0ShownAt !== undefined && d0ShownAt >= start && d0ShownAt < session.occurredAt) bucket.shownBeforeCheckout++;
    }
  }
  const outcome = await reportPaymentOutcome(ctx, userId, start, end, asOf);
  if (outcome === "paidTimingUnknown") bucket.timingUnknown++;
  if (outcome !== "firstPaid") return;
  bucket.paid++;
  const { charge, net } = await firstChargeNet(ctx, userId, start, end, asOf);
  if (!charge?.planKey) bucket.planUnknown++;
  const monthly = ["pro_monthly", "pro_monthly_mcp", "pro_business_monthly"].includes(charge?.planKey ?? "");
  if (monthly) bucket.monthly++;
  if (net === 0) return;
  // A partial refund in the buyer's currency cannot establish the tax or FX
  // adjustment to the settlement. Never estimate it or combine currencies.
  const { settlement_amount: amount, settlement_tax: tax, settlement_currency: currency } = charge?.rawPayload ?? {};
  if (!charge || net !== charge.amount || !["USD", "EUR", "GBP"].includes(currency) ||
      !Number.isSafeInteger(amount) || !Number.isSafeInteger(tax) || tax < 0 || amount <= tax) {
    bucket.allPlansAmountUnknown++;
    if (monthly) bucket.amountUnknown++;
    return;
  }
  bucket.allPlansMinor[currency] = (bucket.allPlansMinor[currency] ?? 0) + amount - tax;
  if (monthly) bucket.monthlyMinor[currency] = (bucket.monthlyMinor[currency] ?? 0) + amount - tax;
}

export interface CohortMetrics {
  enrolled: number;
  verified: number;
  d0Shown: number;
  d0TrialStarted: number;
  d0CountryFollowed: number;
  d0BeatFollowed: number;
  d0Dismissed: number;
  followedCountry: number;
  trialStarted: number;
  trialExpired: number;
  trialSourceD0: number;
  trialSourceS0: number;
  trialSourceS1: number;
  trialSourceSoftWall: number;
  trialSourceSettings: number;
  paid: number;
  paidWithoutTrial: number;
  paidWithTrial: number;
  paidWithTrialWithin2h: number;
  paidWithTrialBeforeExpiry: number;
  paidAfterTrialExpired: number;
  paidTimingUnclassified: number;
  unsubscribed: number;
  bouncedOrComplained: number;
  matureDay2: number;
  returnedDay2: number;
  matureDay8: number;
  returnedDay8: number;
  uniqueUsersEmailed: number;
  uniqueUsersClicked: number;
  holdoutLeakSent: number;
  /** `sentAt` (or `_creationTime` fallback) of the newest leaked holdout email (0 when none). */
  holdoutLeakLatestAt: number;
  /** Same counts split by sign-up time, one entry per `LIFECYCLE_SIGNUP_WINDOWS`. */
  signupWindows: SignupWindowMetrics[];
  firstDay: FirstDayMetrics[];
}

export interface StageMetrics {
  sent: number;
  skipped: number;
  held: number;
  claimed: number;
  abandoned: number;
}

export interface ReturnLiftStats {
  treatmentMature: number;
  treatmentReturned: number;
  treatmentRate: number | null;
  holdoutMature: number;
  holdoutReturned: number;
  holdoutRate: number | null;
  diffPp: number | null;
  relativeLiftPct: number | null;
  zScore: number | null;
  pValue: number | null;
}

export interface LifecycleExperimentReadout {
  generatedAt: number;
  cutoffMs: number;
  enabled: boolean;
  truncated: boolean;
  treatmentTruncated: boolean;
  holdoutTruncated: boolean;
  paymentTimingTruncated?: boolean;
  firstDayUnavailable?: boolean;
  treatment: CohortMetrics;
  holdout: CohortMetrics;
  stages: Record<LifecycleStage, StageMetrics>;
  topSkipReasons: Array<{ reason: string; count: number }>;
  day8ReturnComparison: ReturnLiftStats;
  day2ReturnComparison: ReturnLiftStats;
}

export interface ReadoutPaymentEventRow {
  dodoPaymentId: string;
  dodoSubscriptionId?: string;
  type: Doc<"paymentEvents">["type"];
  status: Doc<"paymentEvents">["status"];
  amount: number;
  occurredAt: number;
  rawPayload: { refund_id?: string; is_partial?: boolean } | null;
}

interface OverflowPaidUser {
  userId: string;
  windowIndex: number;
  hasActiveSubscription: boolean;
  hasComplimentaryGrant: boolean;
  trial: {
    trialStartedAt: number;
    trialEndsAt: number;
    trialIsExpired: boolean;
  } | null;
  subscriptions: Array<{
    dodoSubscriptionId: string;
    _creationTime: number;
    currentPeriodStart?: number;
  }>;
}

interface ReadoutPageResult {
  metrics: CohortMetrics;
  stages: Record<LifecycleStage, StageMetrics>;
  skipReasons: Record<string, number>;
  overflowPaidUsers: Array<OverflowPaidUser>;
  isDone: boolean;
  continueCursor: string;
}

export function emptyCohortMetrics(): CohortMetrics {
  return {
    enrolled: 0,
    verified: 0,
    d0Shown: 0,
    d0TrialStarted: 0,
    d0CountryFollowed: 0,
    d0BeatFollowed: 0,
    d0Dismissed: 0,
    followedCountry: 0,
    trialStarted: 0,
    trialExpired: 0,
    trialSourceD0: 0,
    trialSourceS0: 0,
    trialSourceS1: 0,
    trialSourceSoftWall: 0,
    trialSourceSettings: 0,
    paid: 0,
    paidWithoutTrial: 0,
    paidWithTrial: 0,
    paidWithTrialWithin2h: 0,
    paidWithTrialBeforeExpiry: 0,
    paidAfterTrialExpired: 0,
    paidTimingUnclassified: 0,
    unsubscribed: 0,
    bouncedOrComplained: 0,
    matureDay2: 0,
    returnedDay2: 0,
    matureDay8: 0,
    returnedDay8: 0,
    uniqueUsersEmailed: 0,
    uniqueUsersClicked: 0,
    holdoutLeakSent: 0,
    holdoutLeakLatestAt: 0,
    signupWindows: LIFECYCLE_SIGNUP_WINDOWS.map(emptySignupWindow),
    firstDay: LIFECYCLE_SIGNUP_WINDOWS.map(emptyFirstDay),
  };
}

function emptySignupWindow(): SignupWindowMetrics {
  return Object.fromEntries(SIGNUP_WINDOW_METRICS.map((key) => [key, 0])) as SignupWindowMetrics;
}

/** Adds one account to the cohort total and to its sign-up window. */
function countAccount(target: CohortMetrics, windowIndex: number, key: SignupWindowMetric): void {
  target[key] += 1;
  target.signupWindows[windowIndex]![key] += 1;
}

export function emptyStages(): Record<LifecycleStage, StageMetrics> {
  return {
    s0: { sent: 0, skipped: 0, held: 0, claimed: 0, abandoned: 0 },
    s1: { sent: 0, skipped: 0, held: 0, claimed: 0, abandoned: 0 },
    s2: { sent: 0, skipped: 0, held: 0, claimed: 0, abandoned: 0 },
    s3: { sent: 0, skipped: 0, held: 0, claimed: 0, abandoned: 0 },
    s4: { sent: 0, skipped: 0, held: 0, claimed: 0, abandoned: 0 },
  };
}

function mergeCohortMetrics(target: CohortMetrics, delta: CohortMetrics): void {
  target.enrolled += delta.enrolled;
  target.verified += delta.verified;
  target.d0Shown += delta.d0Shown;
  target.d0TrialStarted += delta.d0TrialStarted;
  target.d0CountryFollowed += delta.d0CountryFollowed;
  target.d0BeatFollowed += delta.d0BeatFollowed;
  target.d0Dismissed += delta.d0Dismissed;
  target.followedCountry += delta.followedCountry;
  target.trialStarted += delta.trialStarted;
  target.trialExpired += delta.trialExpired;
  target.trialSourceD0 += delta.trialSourceD0;
  target.trialSourceS0 += delta.trialSourceS0;
  target.trialSourceS1 += delta.trialSourceS1;
  target.trialSourceSoftWall += delta.trialSourceSoftWall;
  target.trialSourceSettings += delta.trialSourceSettings;
  target.paid += delta.paid;
  target.paidWithoutTrial += delta.paidWithoutTrial;
  target.paidWithTrial += delta.paidWithTrial;
  target.paidWithTrialWithin2h += delta.paidWithTrialWithin2h;
  target.paidWithTrialBeforeExpiry += delta.paidWithTrialBeforeExpiry;
  target.paidAfterTrialExpired += delta.paidAfterTrialExpired;
  target.paidTimingUnclassified += delta.paidTimingUnclassified;
  target.unsubscribed += delta.unsubscribed;
  target.bouncedOrComplained += delta.bouncedOrComplained;
  target.matureDay2 += delta.matureDay2;
  target.returnedDay2 += delta.returnedDay2;
  target.matureDay8 += delta.matureDay8;
  target.returnedDay8 += delta.returnedDay8;
  target.uniqueUsersEmailed += delta.uniqueUsersEmailed;
  target.uniqueUsersClicked += delta.uniqueUsersClicked;
  target.holdoutLeakSent += delta.holdoutLeakSent;
  target.holdoutLeakLatestAt = Math.max(target.holdoutLeakLatestAt, delta.holdoutLeakLatestAt);
  target.signupWindows.forEach((window, idx) => {
    for (const key of SIGNUP_WINDOW_METRICS) window[key] += delta.signupWindows[idx]![key];
  });
}

function mergeFirstDay(target: FirstDayMetrics[], delta: FirstDayMetrics[]) {
  target.forEach((total, idx) => {
    const page = delta[idx]!;
    for (const key of Object.keys(page) as Array<keyof FirstDayMetrics>) {
      if (key === "monthlyMinor" || key === "allPlansMinor") {
        for (const [currency, amount] of Object.entries(page[key])) {
          total[key][currency] = (total[key][currency] ?? 0) + amount;
        }
      } else total[key] += page[key];
    }
  });
}

function mergeStageMetrics(
  target: Record<LifecycleStage, StageMetrics>,
  delta: Record<LifecycleStage, StageMetrics>,
): void {
  for (const stage of LIFECYCLE_STAGES) {
    target[stage].sent += delta[stage].sent;
    target[stage].skipped += delta[stage].skipped;
    target[stage].held += delta[stage].held;
    target[stage].claimed += delta[stage].claimed;
    target[stage].abandoned += delta[stage].abandoned;
  }
}

function extractMinimalRefundPayload(
  rawPayload: unknown,
): { refund_id?: string; is_partial?: boolean } | null {
  if (!rawPayload || typeof rawPayload !== "object") return null;
  const raw = rawPayload as { refund_id?: unknown; is_partial?: unknown };
  const refundId = typeof raw.refund_id === "string" ? raw.refund_id : undefined;
  const isPartial = typeof raw.is_partial === "boolean" ? raw.is_partial : undefined;
  if (refundId === undefined && isPartial === undefined) return null;
  return {
    ...(refundId !== undefined ? { refund_id: refundId } : {}),
    ...(isPartial !== undefined ? { is_partial: isPartial } : {}),
  };
}

async function loadInlineUserPaymentEvents(
  ctx: QueryCtx,
  userId: string,
  now: number,
): Promise<Array<Doc<"paymentEvents">>> {
  return ctx.db
    .query("paymentEvents")
    .withIndex("by_userId_occurredAt", (q) => q.eq("userId", userId).lte("occurredAt", now))
    .take(READOUT_PAYMENT_EVENTS_INLINE_CAP + 1);
}

function resolveEarliestPaidAt(
  subscriptions: ReadonlyArray<{
    readonly dodoSubscriptionId: string;
    readonly _creationTime: number;
    readonly currentPeriodStart?: number;
  }>,
  rows: ReadonlyArray<ReadoutPaymentEventRow | Doc<"paymentEvents">>,
): number | null {
  const revocations = summarizePaymentRevocations(rows);
  const charges = new Map<
    string,
    { paidAt: number; amount: number; subscriptionId?: string }
  >();

  for (const row of rows) {
    if (
      row.type === "charge" &&
      (row.status === "succeeded" ||
        row.status === "dispute_opened" ||
        row.status === "dispute_won" ||
        row.status === "dispute_lost") &&
      !charges.has(row.dodoPaymentId)
    ) {
      charges.set(row.dodoPaymentId, {
        paidAt: row.occurredAt,
        amount: row.amount,
        ...(row.dodoSubscriptionId ? { subscriptionId: row.dodoSubscriptionId } : {}),
      });
    }
  }

  let earliestChargeAt: number | null = null;
  const subChargeStats = new Map<string, { surviving: number; revoked: number }>();
  for (const [paymentId, charge] of charges) {
    const isRevoked = isPaymentChargeRevoked(revocations, paymentId, charge.amount);
    if (charge.subscriptionId) {
      const stats = subChargeStats.get(charge.subscriptionId) ?? { surviving: 0, revoked: 0 };
      if (isRevoked) stats.revoked += 1;
      else stats.surviving += 1;
      subChargeStats.set(charge.subscriptionId, stats);
    }
    if (!isRevoked && (earliestChargeAt === null || charge.paidAt < earliestChargeAt)) {
      earliestChargeAt = charge.paidAt;
    }
  }

  const subCandidates = subscriptions
    .filter((sub) => {
      const stats = subChargeStats.get(sub.dodoSubscriptionId);
      // Surviving charges already feed earliestChargeAt; drop creation-time candidates
      // whenever a subscription has any revoked charge so a refunded initial charge cannot backdate a later renewal.
      return !(stats && stats.revoked > 0);
    })
    .map((sub) => Math.min(sub._creationTime, sub.currentPeriodStart ?? sub._creationTime))
    .filter((ts) => Number.isFinite(ts));

  const paidCandidates = [
    ...subCandidates,
    ...(earliestChargeAt !== null ? [earliestChargeAt] : []),
  ];
  return paidCandidates.length > 0 ? Math.min(...paidCandidates) : null;
}

function applyTrialPaidTimingBucket(
  metrics: CohortMetrics,
  trial: { trialStartedAt: number; trialEndsAt: number; trialIsExpired: boolean },
  earliestPaidAt: number | null,
): void {
  if (earliestPaidAt === null) return;
  if (earliestPaidAt >= trial.trialEndsAt) {
    if (trial.trialIsExpired) metrics.paidAfterTrialExpired += 1;
  } else if (earliestPaidAt >= trial.trialStartedAt) {
    if (earliestPaidAt - trial.trialStartedAt < TRIAL_IMMEDIATE_PAID_WINDOW_MS) {
      metrics.paidWithTrialWithin2h += 1;
    } else {
      metrics.paidWithTrialBeforeExpiry += 1;
    }
  }
}

/** Abramowitz & Stegun 7.1.26 erfc approximation (max error < 1.5e-7). */
function erfcApprox(x: number): number {
  const z = Math.abs(x);
  const t = 1 / (1 + 0.5 * z);
  const ans =
    t *
    Math.exp(
      -z * z -
        1.26551223 +
        t *
          (1.00002368 +
            t *
              (0.37409196 +
                t *
                  (0.09678418 +
                    t *
                      (-0.18628806 +
                        t *
                          (0.27886807 +
                            t *
                              (-1.13520398 +
                                t *
                                  (1.48851587 +
                                    t * (-0.82215223 + t * 0.17087277)))))))),
    );
  return x >= 0 ? ans : 2 - ans;
}

/** Two-proportion z-test for treatment vs holdout return rates. */
export function computeReturnLift(
  treatment: { returned: number; mature: number },
  holdout: { returned: number; mature: number },
): ReturnLiftStats {
  const treatmentRate = treatment.mature > 0 ? treatment.returned / treatment.mature : null;
  const holdoutRate = holdout.mature > 0 ? holdout.returned / holdout.mature : null;
  const diffPp =
    treatmentRate !== null && holdoutRate !== null
      ? (treatmentRate - holdoutRate) * 100
      : null;
  const relativeLiftPct =
    treatmentRate !== null && holdoutRate !== null && holdoutRate > 0
      ? ((treatmentRate - holdoutRate) / holdoutRate) * 100
      : null;

  let zScore: number | null = null;
  let pValue: number | null = null;
  if (
    treatment.mature >= MIN_ZTEST_PER_COHORT &&
    holdout.mature >= MIN_ZTEST_PER_COHORT &&
    treatmentRate !== null &&
    holdoutRate !== null
  ) {
    const pooled =
      (treatment.returned + holdout.returned) / (treatment.mature + holdout.mature);
    const se = Math.sqrt(
      pooled * (1 - pooled) * (1 / treatment.mature + 1 / holdout.mature),
    );
    if (se > 0) {
      zScore = (treatmentRate - holdoutRate) / se;
      pValue = Math.min(1, Math.max(0, erfcApprox(Math.abs(zScore) / Math.SQRT2)));
    }
  }

  return {
    treatmentMature: treatment.mature,
    treatmentReturned: treatment.returned,
    treatmentRate,
    holdoutMature: holdout.mature,
    holdoutReturned: holdout.returned,
    holdoutRate,
    diffPp,
    relativeLiftPct,
    zScore,
    pValue,
  };
}

const cohortPageArgs = {
  cohort: v.union(v.literal("treatment"), v.literal("holdout")),
  now: v.number(),
  cursor: v.union(v.string(), v.null()),
  pageSize: v.optional(v.number()),
};

function enrollmentPage(ctx: QueryCtx, args: {
  cohort: LifecycleCohort; now: number; cursor: string | null; pageSize?: number;
}) {
  const numItems = Math.max(1, Math.min(args.pageSize ?? READOUT_PAGE_SIZE, READOUT_PAGE_SIZE));
  return ctx.db
    .query("lifecycleEnrollments")
    .withIndex("by_cohort_enrolledAt", (q) =>
      q.eq("cohort", args.cohort).lte("enrolledAt", args.now),
    )
    .paginate({ numItems, cursor: args.cursor });
}

type FirstDayPage = { windows: FirstDayMetrics[]; isDone: boolean; continueCursor: string };

export const readFirstDayPage = internalQuery({
  args: cohortPageArgs,
  handler: async (ctx, args) => {
    const page = await enrollmentPage(ctx, args);
    const windows = LIFECYCLE_SIGNUP_WINDOWS.map(emptyFirstDay);
    await Promise.all(page.page.map(async enrollment => {
      if (!await allowsCheckoutAnalytics(ctx, enrollment.userId)) return;
      const user = await ctx.db.query("users")
        .withIndex("by_userId", q => q.eq("userId", enrollment.userId)).first();
      const start = user?.clerkCreatedAt;
      const bucket = windows[lifecycleSignupWindowIndex(start ?? user?.firstSeenAt ?? enrollment.enrolledAt)]!;
      if (start === undefined) bucket.signupUnknown++;
      else await collectFirstDay(ctx, bucket, enrollment, start, args.now);
    }));
    return { windows, isDone: page.isDone, continueCursor: page.continueCursor };
  },
});

export const readLifecycleReadoutPage = internalQuery({
  args: cohortPageArgs,
  handler: async (ctx, args): Promise<ReadoutPageResult> => {
    const page = await enrollmentPage(ctx, args);

    const metrics = emptyCohortMetrics();
    const stages = emptyStages();
    const skipReasons: Record<string, number> = {};
    const pendingPaidUsers: Array<{
      userId: string;
      windowIndex: number;
      hasActiveSubscription: boolean;
      hasComplimentaryGrant: boolean;
      trial: {
        trialStartedAt: number;
        trialEndsAt: number;
        trialIsExpired: boolean;
      } | null;
      subscriptions: Array<Doc<"subscriptions">>;
    }> = [];

    for (const enrollment of page.page) {
      if (enrollment.emailVerifiedAt !== undefined) metrics.verified += 1;
      if (enrollment.d0Action === "trial_started") metrics.d0TrialStarted += 1;
      else if (enrollment.d0Action === "country_followed") metrics.d0CountryFollowed += 1;
      else if (enrollment.d0Action === "beat_followed") metrics.d0BeatFollowed += 1;
      else if (enrollment.d0Action === "dismissed") metrics.d0Dismissed += 1;

      const [user, trial, followed, entitlement, subscriptions, emails, lifecycleClick] =
        await Promise.all([
          ctx.db
            .query("users")
            .withIndex("by_userId", (q) => q.eq("userId", enrollment.userId))
            .first(),
          ctx.db
            .query("digestTrials")
            .withIndex("by_userId", (q) => q.eq("userId", enrollment.userId))
            .first(),
          ctx.db
            .query("followedCountries")
            .withIndex("by_user", (q) => q.eq("userId", enrollment.userId))
            .first(),
          ctx.db
            .query("entitlements")
            .withIndex("by_userId", (q) => q.eq("userId", enrollment.userId))
            .first(),
          ctx.db
            .query("subscriptions")
            .withIndex("by_userId", (q) => q.eq("userId", enrollment.userId))
            .take(10),
          ctx.db
            .query("lifecycleEmails")
            .withIndex("by_userId_stage", (q) => q.eq("userId", enrollment.userId))
            .take(10),
          ctx.db
            .query("emailEngagementEvents")
            .withIndex("by_userId_kind_eventType_occurredAt", (q) =>
              q
                .eq("userId", enrollment.userId)
                .eq("kind", "lifecycle")
                .eq("eventType", "email.clicked")
                .gte("occurredAt", enrollment.enrolledAt)
                .lte("occurredAt", args.now),
            )
            .first(),
        ]);

      // Preserve the historical grouping even when a later Clerk event dates signup earlier.
      const windowIndex = lifecycleSignupWindowIndex(user?.firstSeenAt ?? enrollment.enrolledAt);
      const count = (key: SignupWindowMetric) => countAccount(metrics, windowIndex, key);
      count("enrolled");
      if (enrollment.d0ShownAt !== undefined) count("d0Shown");
      if (followed) count("followedCountry");

      const trialIsExpired = trial !== null && trial.endsAt <= args.now;
      if (trial) {
        count("trialStarted");
        if (trialIsExpired) metrics.trialExpired += 1;
        if (trial.source === "d0") metrics.trialSourceD0 += 1;
        else if (trial.source === "s0") metrics.trialSourceS0 += 1;
        else if (trial.source === "s1") metrics.trialSourceS1 += 1;
        else if (trial.source === "soft_wall") metrics.trialSourceSoftWall += 1;
        else if (trial.source === "settings") metrics.trialSourceSettings += 1;
      }

      const hasPaidEntitlement =
        entitlement !== null &&
        entitlement.planKey !== "free" &&
        entitlement.validUntil > args.now;
      const hasComplimentaryGrant =
        entitlement !== null &&
        entitlement.compUntil !== undefined &&
        entitlement.compUntil > args.now;
      const activeSubscriptions = subscriptions.filter((sub) => hasAccessAt(sub, args.now));
      const hasActiveSubscription = activeSubscriptions.length > 0;
      if (hasPaidEntitlement || hasActiveSubscription) {
        count("paid");
        pendingPaidUsers.push({
          userId: enrollment.userId,
          windowIndex,
          hasActiveSubscription,
          hasComplimentaryGrant,
          trial: trial
            ? {
                trialStartedAt: trial.startedAt,
                trialEndsAt: trial.endsAt,
                trialIsExpired,
              }
            : null,
          subscriptions,
        });
      }

      const ageMs = args.now - enrollment.enrolledAt;
      const lastSeenAt = user?.lastSeenAt ?? 0;
      if (ageMs >= DAY2_MATURE_MS) {
        count("matureDay2");
        if (lastSeenAt >= enrollment.enrolledAt + DAY2_RETURN_OFFSET_MS) {
          count("returnedDay2");
        }
      }
      if (ageMs >= DAY8_MATURE_MS) {
        count("matureDay8");
        if (lastSeenAt >= enrollment.enrolledAt + DAY8_RETURN_OFFSET_MS) {
          count("returnedDay8");
        }
      }

      const emailAddr = user?.normalizedEmail ?? enrollment.verifiedEmail;
      if (emailAddr) {
        const suppression = await ctx.db
          .query("emailSuppressions")
          .withIndex("by_normalized_email", (q) => q.eq("normalizedEmail", emailAddr))
          .first();
        if (suppression?.reason === "unsubscribe") {
          metrics.unsubscribed += 1;
        } else if (suppression?.reason === "bounce" || suppression?.reason === "complaint") {
          metrics.bouncedOrComplained += 1;
        }
      }

      let userHadSentEmail = false;
      for (const row of emails) {
        if (args.cohort === "holdout") {
          if (row.status === "sent") {
            metrics.holdoutLeakSent += 1;
            metrics.holdoutLeakLatestAt = Math.max(
              metrics.holdoutLeakLatestAt,
              row.sentAt ?? row._creationTime,
            );
          }
          continue;
        }
        const bucket = stages[row.stage];
        if (row.status === "sent") {
          bucket.sent += 1;
          userHadSentEmail = true;
        } else if (row.status === "skipped") {
          bucket.skipped += 1;
          if (row.skippedReason) {
            skipReasons[row.skippedReason] = (skipReasons[row.skippedReason] ?? 0) + 1;
          }
        } else if (row.status === "held") {
          bucket.held += 1;
        } else if (row.status === "claimed") {
          bucket.claimed += 1;
        } else if (row.status === "abandoned") {
          bucket.abandoned += 1;
        }
      }
      if (userHadSentEmail) metrics.uniqueUsersEmailed += 1;
      if (lifecycleClick !== null && userHadSentEmail) metrics.uniqueUsersClicked += 1;
    }

    const overflowPaidUsers: Array<OverflowPaidUser> = [];
    if (pendingPaidUsers.length > 0) {
      const inlineEventBatches = await Promise.all(
        pendingPaidUsers.map((candidate) =>
          loadInlineUserPaymentEvents(ctx, candidate.userId, args.now),
        ),
      );
      for (let idx = 0; idx < pendingPaidUsers.length; idx += 1) {
        const candidate = pendingPaidUsers[idx]!;
        const events = inlineEventBatches[idx]!;
        if (events.length <= READOUT_PAYMENT_EVENTS_INLINE_CAP) {
          const earliestPaidAt = resolveEarliestPaidAt(candidate.subscriptions, events);
          if (earliestPaidAt !== null) {
            if (!candidate.trial) {
              countAccount(metrics, candidate.windowIndex, "paidWithoutTrial");
            } else {
              countAccount(metrics, candidate.windowIndex, "paidWithTrial");
              applyTrialPaidTimingBucket(metrics, candidate.trial, earliestPaidAt);
            }
          }
        } else {
          overflowPaidUsers.push({
            userId: candidate.userId,
            windowIndex: candidate.windowIndex,
            hasActiveSubscription: candidate.hasActiveSubscription,
            hasComplimentaryGrant: candidate.hasComplimentaryGrant,
            trial: candidate.trial,
            subscriptions: candidate.subscriptions.map((sub) => ({
              dodoSubscriptionId: sub.dodoSubscriptionId,
              _creationTime: sub._creationTime,
              ...(sub.currentPeriodStart !== undefined
                ? { currentPeriodStart: sub.currentPeriodStart }
                : {}),
            })),
          });
        }
      }
    }

    return {
      metrics,
      stages,
      skipReasons,
      overflowPaidUsers,
      isDone: page.isDone,
      continueCursor: page.continueCursor,
    };
  },
});

interface UserPaymentEventsPageResult {
  rows: Array<ReadoutPaymentEventRow>;
  isDone: boolean;
  continueCursor: string;
}

export const readUserPaymentEventsPage = internalQuery({
  args: {
    userId: v.string(),
    now: v.number(),
    cursor: v.union(v.string(), v.null()),
    numItems: v.optional(v.number()),
  },
  handler: async (ctx, args): Promise<UserPaymentEventsPageResult> => {
    const numItems = Math.max(
      1,
      Math.min(
        args.numItems ?? READOUT_PAYMENT_EVENTS_PAGE_SIZE,
        READOUT_PAYMENT_EVENTS_PAGE_SIZE,
      ),
    );
    const page = await ctx.db
      .query("paymentEvents")
      .withIndex("by_userId_occurredAt", (q) =>
        q.eq("userId", args.userId).lte("occurredAt", args.now),
      )
      .paginate({ numItems, cursor: args.cursor });
    return {
      rows: page.page.map((row) => ({
        dodoPaymentId: row.dodoPaymentId,
        ...(row.dodoSubscriptionId !== undefined
          ? { dodoSubscriptionId: row.dodoSubscriptionId }
          : {}),
        type: row.type,
        status: row.status,
        amount: row.amount,
        occurredAt: row.occurredAt,
        rawPayload: row.type === "refund" ? extractMinimalRefundPayload(row.rawPayload) : null,
      })),
      isDone: page.isDone,
      continueCursor: page.continueCursor,
    };
  },
});

const HOLDOUT_LEAK_ALERT_PREFIX = "holdout_leak_";

/**
 * Newest leaked-email send time whose holdout-leak alert was sent or is still
 * inside its active retry window (0 when none). Deleting the newest leaked
 * account lowers `holdoutLeakLatestAt` to an older leak that was never keyed;
 * the spec alerts only at or above this floor. Abandoned alerts and stale
 * pending rows past `READOUT_RETRY_MAX_AGE_MS` never reached anyone, so they
 * do not raise it.
 */
export const getAlertedHoldoutLeakAt = internalQuery({
  args: { now: v.number() },
  handler: async (ctx, args): Promise<number> => {
    const rows = ctx.db
      .query("readoutRuns")
      .withIndex("by_experiment_period", (q) =>
        q
          .eq("experimentId", alertExperimentId("lifecycle-experiment"))
          .gte("period", HOLDOUT_LEAK_ALERT_PREFIX)
          .lt("period", "holdout_leak`"),
      )
      .order("desc");
    for await (const row of rows) {
      const isLiveAlert =
        row.status === "sent" ||
        (row.status === "pending" &&
          args.now - (row.claimedAt ?? row.evaluatedAt) <= READOUT_RETRY_MAX_AGE_MS);
      if (isLiveAlert) {
        return Number(row.period.slice(HOLDOUT_LEAK_ALERT_PREFIX.length)) || 0;
      }
    }
    return 0;
  },
});

export const getLifecycleEnrollmentBounds = internalQuery({
  args: { now: v.number() },
  handler: async (
    ctx,
    args,
  ): Promise<{ hasEnrollments: boolean; latestEnrolledAt: number | null }> => {
    const [latestTreatment, latestHoldout] = await Promise.all([
      ctx.db
        .query("lifecycleEnrollments")
        .withIndex("by_cohort_enrolledAt", (q) =>
          q.eq("cohort", "treatment").lte("enrolledAt", args.now),
        )
        .order("desc")
        .first(),
      ctx.db
        .query("lifecycleEnrollments")
        .withIndex("by_cohort_enrolledAt", (q) =>
          q.eq("cohort", "holdout").lte("enrolledAt", args.now),
        )
        .order("desc")
        .first(),
    ]);
    const timestamps = [latestTreatment?.enrolledAt, latestHoldout?.enrolledAt].filter(
      (t): t is number => t !== undefined,
    );
    if (timestamps.length === 0) {
      return { hasEnrollments: false, latestEnrolledAt: null };
    }
    return {
      hasEnrollments: true,
      latestEnrolledAt: Math.max(...timestamps),
    };
  },
});

export const getWeeklyReadoutState = internalQuery({
  args: { weekKey: v.string() },
  handler: async (ctx, args) => {
    const row = await ctx.db
      .query("lifecycleReadoutRuns")
      .withIndex("by_weekKey", (q) => q.eq("weekKey", args.weekKey))
      .first();
    if (!row) return null;
    return {
      status: row.status,
      claimedAt: row.claimedAt,
      sentAt: row.sentAt,
      resendId: row.resendId,
      retryCount: row.retryCount,
      nextRetryAt: row.nextRetryAt,
      payload: row.payload,
    };
  },
});

export async function collectLifecycleExperimentReadout(
  ctx: Pick<ActionCtx, "runQuery">,
  opts: {
    now?: number;
    pageSize?: number;
    maxPagesPerCohort?: number;
    maxPaymentEventsPages?: number;
    deadlineMs?: number;
    alertedHoldoutLeakAt?: number;
  } = {},
): Promise<LifecycleExperimentReadout> {
  return collectLifecycleReadout(
    ctx,
    opts.now ?? Date.now(),
    opts.pageSize ?? READOUT_PAGE_SIZE,
    opts.maxPagesPerCohort ?? READOUT_MAX_PAGES_PER_COHORT,
    opts.deadlineMs,
    opts.maxPaymentEventsPages ?? READOUT_PAYMENT_EVENTS_MAX_PAGES,
    { alertedHoldoutLeakAt: opts.alertedHoldoutLeakAt },
  );
}

async function collectLifecycleReadout(
  ctx: Pick<ActionCtx, "runQuery">,
  now: number,
  pageSize = READOUT_PAGE_SIZE,
  maxPagesPerCohort = READOUT_MAX_PAGES_PER_COHORT,
  deadlineMs?: number,
  maxPaymentEventsPages = READOUT_PAYMENT_EVENTS_MAX_PAGES,
  { coreOnly, alertedHoldoutLeakAt }: { coreOnly?: boolean; alertedHoldoutLeakAt?: number } = {},
): Promise<LifecycleExperimentReadout> {
  // Start the CLI budget before the core scans, but never shorten those scans.
  // Scheduled runs reserve five seconds for the evaluator and alert handoff.
  const firstDayDeadline = deadlineMs === undefined ? Date.now() + 8 * 60_000 : deadlineMs - 5_000;
  const treatment = emptyCohortMetrics();
  const holdout = emptyCohortMetrics();
  const stages = emptyStages();
  const skipReasons: Record<string, number> = {};

  const resolveOverflowPaidUser = async (
    target: CohortMetrics,
    candidate: OverflowPaidUser,
  ): Promise<boolean> => {
    const events: Array<ReadoutPaymentEventRow> = [];
    let cursor: string | null = null;
    for (let pageIdx = 0; pageIdx < maxPaymentEventsPages; pageIdx += 1) {
      if (deadlineMs !== undefined && Date.now() >= deadlineMs) {
        break;
      }
      const page: UserPaymentEventsPageResult = await ctx.runQuery(
        internal.lifecycle.readout.readUserPaymentEventsPage,
        {
          userId: candidate.userId,
          now,
          cursor,
          numItems: READOUT_PAYMENT_EVENTS_PAGE_SIZE,
        },
      );
      events.push(...page.rows);
      if (page.isDone) {
        const earliestPaidAt = resolveEarliestPaidAt(candidate.subscriptions, events);
        if (earliestPaidAt !== null) {
          if (!candidate.trial) {
            countAccount(target, candidate.windowIndex, "paidWithoutTrial");
          } else {
            countAccount(target, candidate.windowIndex, "paidWithTrial");
            applyTrialPaidTimingBucket(target, candidate.trial, earliestPaidAt);
          }
        }
        return false;
      }
      cursor = page.continueCursor;
    }

    // Incomplete payment history: never classify timing from a partial event window
    // where a later unread page may refund an early charge.
    const hasNonCompPaidAccess =
      candidate.hasActiveSubscription || !candidate.hasComplimentaryGrant;
    if (!candidate.trial) {
      if (hasNonCompPaidAccess) countAccount(target, candidate.windowIndex, "paidWithoutTrial");
    } else {
      if (hasNonCompPaidAccess) countAccount(target, candidate.windowIndex, "paidWithTrial");
      target.paidTimingUnclassified += 1;
    }
    return true;
  };

  const scanCohort = async (
    cohort: LifecycleCohort,
    target: CohortMetrics,
  ): Promise<{ cohortTruncated: boolean; paymentTimingTruncated: boolean }> => {
    let cursor: string | null = null;
    let paymentTimingTruncated = false;
    for (let pageIdx = 0; pageIdx < maxPagesPerCohort; pageIdx += 1) {
      if (deadlineMs !== undefined && Date.now() >= deadlineMs) {
        return { cohortTruncated: true, paymentTimingTruncated };
      }
      const res: ReadoutPageResult = await ctx.runQuery(
        internal.lifecycle.readout.readLifecycleReadoutPage,
        {
          cohort,
          now,
          cursor,
          pageSize,
        },
      );
      mergeCohortMetrics(target, res.metrics);
      if (cohort === "treatment") {
        mergeStageMetrics(stages, res.stages);
        for (const [reason, count] of Object.entries(res.skipReasons)) {
          skipReasons[reason] = (skipReasons[reason] ?? 0) + count;
        }
      }
      for (const overflow of res.overflowPaidUsers) {
        const wasTruncated = await resolveOverflowPaidUser(target, overflow);
        if (wasTruncated) paymentTimingTruncated = true;
      }
      if (res.isDone) return { cohortTruncated: false, paymentTimingTruncated };
      cursor = res.continueCursor;
    }
    return { cohortTruncated: true, paymentTimingTruncated };
  };

  const treatmentScan = await scanCohort("treatment", treatment);
  const holdoutScan = await scanCohort("holdout", holdout);
  const treatmentTruncated = treatmentScan.cohortTruncated;
  const holdoutTruncated = holdoutScan.cohortTruncated;
  const truncated = treatmentTruncated || holdoutTruncated;
  // Finish the safety scan first. Never publish partial rates or lose a
  // holdout alert because an optional preference or payment read failed.
  const scanFirstDay = async (cohort: LifecycleCohort) => {
    const windows = LIFECYCLE_SIGNUP_WINDOWS.map(emptyFirstDay);
    let cursor: string | null = null;
    for (let i = 0; i < maxPagesPerCohort; i++) {
      const remaining = firstDayDeadline - Date.now();
      if (remaining <= 0) return null;
      const query: Promise<FirstDayPage> = ctx.runQuery(
        internal.lifecycle.readout.readFirstDayPage, { cohort, now, cursor, pageSize },
      );
      let timer: ReturnType<typeof setTimeout> | undefined;
      const page: FirstDayPage | null = await Promise.race([
        query, new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), remaining); }),
      ]).finally(() => clearTimeout(timer));
      if (!page) return null;
      mergeFirstDay(windows, page.windows);
      if (page.isDone) return windows;
      cursor = page.continueCursor;
    }
    return null;
  };
  let firstDayUnavailable = true;
  // Only dispatch supplies the timestamp of the latest sent or queued alert.
  // Return new breaches immediately. A previously alerted leak must not
  // suppress first-day reporting on every subsequent run.
  const newLeak = alertedHoldoutLeakAt !== undefined && holdout.holdoutLeakLatestAt > alertedHoldoutLeakAt;
  if (!truncated && !coreOnly && !newLeak) {
    try {
      const t = await scanFirstDay("treatment");
      const h = t && await scanFirstDay("holdout");
      if (t && h) {
        treatment.firstDay = t;
        holdout.firstDay = h;
        firstDayUnavailable = false;
      }
    } catch {
      // sentry-coverage-ok: the digest reports this gap without preference or payment data.
      console.warn("[lifecycle] First-day metrics unavailable");
    }
  }
  const paymentTimingTruncated =
    treatmentScan.paymentTimingTruncated || holdoutScan.paymentTimingTruncated;

  const topSkipReasons = Object.entries(skipReasons)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 6)
    .map(([reason, count]) => ({ reason, count }));

  return {
    generatedAt: now,
    firstDayUnavailable,
    cutoffMs: getEffectiveLifecycleCutoffMs(),
    enabled: isLifecycleSendingEnabled(now),
    truncated,
    treatmentTruncated,
    holdoutTruncated,
    paymentTimingTruncated,
    treatment,
    holdout,
    stages,
    topSkipReasons,
    day8ReturnComparison: computeReturnLift(
      { returned: treatment.returnedDay8, mature: treatment.matureDay8 },
      { returned: holdout.returnedDay8, mature: holdout.matureDay8 },
    ),
    day2ReturnComparison: computeReturnLift(
      { returned: treatment.returnedDay2, mature: treatment.matureDay2 },
      { returned: holdout.returnedDay2, mature: holdout.matureDay2 },
    ),
  };
}

/**
 * On-demand CLI readout (live as of `Date.now()`):
 *   `npx convex run lifecycle/readout:getLifecycleExperimentReadout '{}'`
 * For holdout diagnostics without the optional first-day scan, pass
 * `'{"coreOnly":true}'`. This leaves the original cohort page limits intact.
 */
export const getLifecycleExperimentReadout = internalAction({
  args: {
    coreOnly: v.optional(v.boolean()),
    pageSize: v.optional(v.number()),
    maxPagesPerCohort: v.optional(v.number()),
    maxPaymentEventsPages: v.optional(v.number()),
  },
  handler: async (ctx, args): Promise<LifecycleExperimentReadout> => {
    const now = Date.now();
    const cap = Math.max(
      1,
      Math.min(args.maxPagesPerCohort ?? READOUT_MAX_PAGES_PER_COHORT, READOUT_MAX_PAGES_PER_COHORT),
    );
    const paymentPagesCap = Math.max(
      1,
      Math.min(
        args.maxPaymentEventsPages ?? READOUT_PAYMENT_EVENTS_MAX_PAGES,
        READOUT_PAYMENT_EVENTS_MAX_PAGES,
      ),
    );
    return collectLifecycleReadout(ctx, now, args.pageSize, cap, undefined, paymentPagesCap, { coreOnly: args.coreOnly });
  },
});

/**
 * Retired standalone weekly sender — migrated to the generic daily readout
 * dispatcher (`convex/readouts/dispatch.ts`, spec `lifecycle-experiment`).
 * Retained as a safe no-op stub so any in-flight scheduled retry on deploy
 * completes cleanly without sending a duplicate email.
 */
export const sendWeeklyLifecycleReadout = internalAction({
  args: {
    to: v.optional(v.string()),
    force: v.optional(v.boolean()),
    retryWeekKey: v.optional(v.string()),
    retryAttempt: v.optional(v.number()),
  },
  handler: async (): Promise<{
    sent: false;
    reason: "migrated_to_readouts";
  }> => {
    return { sent: false, reason: "migrated_to_readouts" };
  },
});

function emptyS1Arm() {
  return {
    assigned: 0, offersSent: 0, acceptanceUnknown: 0, mature7d: 0, trial7d: 0, s1Trial7d: 0,
    unsubscribed7d: 0, complaints7d: 0, mature21d: 0, hostedCheckout: 0,
    firstPaid: 0, paidTimingUnknown: 0,
  };
}

/** Sum pages for a fixed run and cutoff. Include silent controls and failed
 * sends in their original arms. Send time cannot anchor a no-send control. */
export const s1BriefExperiment = internalQuery({
  args: { startMs: v.number(), asOfMs: v.number(), cursor: v.union(v.string(), v.null()) },
  handler: async (ctx, { startMs, asOfMs, cursor }) => {
    const now = Date.now();
    if (![startMs, asOfMs].every(Number.isSafeInteger) || startMs > asOfMs ||
        asOfMs > now || startMs < now - CHECKOUT_SESSION_EVENT_RETENTION_MS) {
      throw new Error("Use a valid run and cutoff within 90 days");
    }
    const { page, isDone, continueCursor } = await ctx.db.query("lifecycleEmails")
      .withIndex("by_s1_run", q => q.eq("s1Experiment.startMs", startMs).lte("s1Experiment.assignedAt", asOfMs))
      .paginate({ cursor, numItems: 25 });
    const arms = {
      followerSilent: emptyS1Arm(), followerSample: emptyS1Arm(),
      standard: emptyS1Arm(), sample: emptyS1Arm(),
    };
    for (const row of page) {
      if (!row.s1Experiment || row.stage !== "s1") continue;
      const { assignedAt, arm } = row.s1Experiment;
      const bucket = arms[arm];
      bucket.assigned++;
      if (row.offersTrial && row.sentAt !== undefined && row.sentAt <= asOfMs) bucket.offersSent++;
      if (row.status !== "claimed" && hasUnknownS1Acceptance(row)) bucket.acceptanceUnknown++;
      const week = assignedAt + 7 * DAY_MS;
      if (week > asOfMs) continue;
      bucket.mature7d++;
      const trial = await ctx.db.query("digestTrials")
        .withIndex("by_userId", q => q.eq("userId", row.userId)).first();
      if (trial && trial.startedAt >= assignedAt && trial.startedAt < week) {
        bucket.trial7d++;
        if (trial.source === "s1") bucket.s1Trial7d++;
      }
      const enrollment = await ctx.db.query("lifecycleEnrollments")
        .withIndex("by_userId", q => q.eq("userId", row.userId)).first();
      if (enrollment?.verifiedEmail) {
        const address = enrollment.verifiedEmail.trim().toLowerCase();
        const suppression = await ctx.db.query("emailSuppressions")
          .withIndex("by_normalized_email", q => q.eq("normalizedEmail", address)).first();
        if (suppression) {
          const unsub = suppression.unsubscribedAt ??
            (suppression.reason === "unsubscribe" ? suppression.suppressedAt : undefined);
          if (unsub !== undefined && unsub >= assignedAt && unsub < week) bucket.unsubscribed7d++;
          if (suppression.reason === "complaint" && suppression.suppressedAt >= assignedAt &&
              suppression.suppressedAt < week) bucket.complaints7d++;
        }
      }
      const end = assignedAt + 21 * DAY_MS;
      if (end > asOfMs) continue;
      bucket.mature21d++;
      const checkout = await ctx.db.query("checkoutSessionEvents")
        .withIndex("by_user_occurredAt", q => q.eq("userId", row.userId)
          .gte("occurredAt", assignedAt).lt("occurredAt", end)).first();
      if (checkout) bucket.hostedCheckout++;
      const outcome = await reportPaymentOutcome(ctx, row.userId, assignedAt, end, asOfMs);
      if (outcome) bucket[outcome]++;
    }
    return { ...arms, isDone, continueCursor };
  },
});

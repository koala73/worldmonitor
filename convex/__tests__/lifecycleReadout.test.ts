import { convexTest } from "convex-test";
import { getFunctionName } from "convex/server";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import schema from "../schema";
import { internal } from "../_generated/api";
import { getEntitlementFeatures } from "../config/productCatalog";
import { DEFAULT_LIFECYCLE_LAUNCH_CUTOFF_MS, DIGEST_TRIAL_DURATION_MS } from "../digestTrials";
import { setResendRetrySleepForTests } from "../lib/resendEmail";
import { LIFECYCLE_EMAILS_ENABLED_ENV } from "../lifecycle/enrollment";
import {
  type CohortMetrics,
  collectLifecycleExperimentReadout,
  computeReturnLift,
  LIFECYCLE_SIGNUP_WINDOWS,
  READOUT_PAYMENT_EVENTS_INLINE_CAP,
  type SignupWindowMetrics,
} from "../lifecycle/readout";

const modules = import.meta.glob("../**/*.ts");

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const ENROLL_BASE = Date.parse("2026-12-06T10:00:00Z");
const READOUT_NOW = Date.parse("2026-12-21T14:00:00Z"); // Monday, 15 days after ENROLL_BASE

function mockResendOk(id = "re_readout_ok") {
  return vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(
      async () => new Response(JSON.stringify({ id }), { status: 200 }),
    );
}

/** Every per-window count must add up to the pooled count it splits. */
function expectWindowsSumToPooled(cohort: CohortMetrics) {
  expect(cohort.signupWindows).toHaveLength(LIFECYCLE_SIGNUP_WINDOWS.length);
  for (const key of Object.keys(cohort.signupWindows[0]!) as Array<keyof SignupWindowMetrics>) {
    const sum = cohort.signupWindows.reduce((total, w) => total + w[key], 0);
    expect([key, sum]).toEqual([key, cohort[key]]);
  }
}

describe("signup lifecycle weekly experiment readout (#11549)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(READOUT_NOW);
    vi.stubEnv(LIFECYCLE_EMAILS_ENABLED_ENV, "true");
    vi.stubEnv("LIFECYCLE_LAUNCH_CUTOFF_MS", String(DEFAULT_LIFECYCLE_LAUNCH_CUTOFF_MS));
    vi.stubEnv("RESEND_API_KEY", "re_test_key");
    setResendRetrySleepForTests(() => Promise.resolve());
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  test("computeReturnLift clamps p-value to [0, 1] and gates on MIN_ZTEST_PER_COHORT", () => {
    // Under minimum sample threshold -> no p-value
    const small = computeReturnLift(
      { returned: 5, mature: 10 },
      { returned: 1, mature: 10 },
    );
    expect(small.diffPp).toBeCloseTo(40, 5);
    expect(small.relativeLiftPct).toBeCloseTo(400, 5);
    expect(small.pValue).toBeNull();
    expect(small.zScore).toBeNull();

    // Identical rates with zScore === 0 -> pValue clamped cleanly to <= 1
    const equal = computeReturnLift(
      { returned: 10, mature: 20 },
      { returned: 10, mature: 20 },
    );
    expect(equal.zScore).toBe(0);
    expect(equal.pValue).not.toBeNull();
    expect(equal.pValue!).toBeLessThanOrEqual(1);
    expect(equal.pValue!).toBeGreaterThanOrEqual(0);

    // Clear lift with >= 20/arm -> statistically significant
    const large = computeReturnLift(
      { returned: 80, mature: 200 }, // 40%
      { returned: 10, mature: 50 }, // 20%
    );
    expect(large.diffPp).toBeCloseTo(20, 5);
    expect(large.relativeLiftPct).toBeCloseTo(100, 5);
    expect(large.zScore).toBeGreaterThan(2.5);
    expect(large.pValue).not.toBeNull();
    expect(large.pValue!).toBeLessThan(0.01);
  });

  test("paginates enrollments, joins active paid/return/click metrics accurately, flags truncation/incomplete holdout, and detects holdout leaks", async () => {
    const t = convexTest(schema, modules);

    await t.run(async (ctx) => {
      // Treatment 1 (mature >= 8d, returned on day 10, D0 trial, followed country, active Pro entitlement, S0 sent & clicked after 55 alert opens)
      await ctx.db.insert("users", {
        userId: "t_1",
        email: "t1-private@worldmonitor-qa.io",
        normalizedEmail: "t1-private@worldmonitor-qa.io",
        firstSeenAt: ENROLL_BASE,
        lastSeenAt: ENROLL_BASE + 10 * DAY_MS,
      });
      await ctx.db.insert("lifecycleEnrollments", {
        userId: "t_1",
        cohort: "treatment",
        enrolledAt: ENROLL_BASE,
        emailVerifiedAt: ENROLL_BASE,
        verifiedEmail: "t1-private@worldmonitor-qa.io",
        d0ShownAt: ENROLL_BASE + 5_000,
        d0Action: "trial_started",
      });
      await ctx.db.insert("digestTrials", {
        userId: "t_1",
        startedAt: ENROLL_BASE + 10_000,
        endsAt: ENROLL_BASE + 10_000 + DIGEST_TRIAL_DURATION_MS,
        source: "d0",
      });
      await ctx.db.insert("followedCountries", {
        userId: "t_1",
        country: "UA",
        addedAt: ENROLL_BASE + 20_000,
      });
      await ctx.db.insert("entitlements", {
        userId: "t_1",
        planKey: "pro_monthly",
        features: getEntitlementFeatures("pro_monthly"),
        validUntil: READOUT_NOW + 15 * DAY_MS,
        // Maintenance timestamp updated later than purchase must not move purchase past trial expiry
        updatedAt: READOUT_NOW - HOUR_MS,
      });
      await ctx.db.insert("paymentEvents", {
        userId: "t_1",
        dodoPaymentId: "pay_t1_day5",
        type: "charge",
        amount: 1999,
        currency: "USD",
        status: "succeeded",
        rawPayload: {},
        occurredAt: ENROLL_BASE + 5 * DAY_MS,
      });
      await ctx.db.insert("lifecycleEmails", {
        userId: "t_1",
        stage: "s0",
        status: "sent",
        claimedAt: ENROLL_BASE + 60_000,
        sentAt: ENROLL_BASE + 65_000,
      });
      await ctx.db.insert("lifecycleEmails", {
        userId: "t_1",
        stage: "s1",
        status: "skipped",
        claimedAt: ENROLL_BASE + DAY_MS,
        skippedReason: "paid",
      });
      for (let i = 0; i < 55; i += 1) {
        await ctx.db.insert("emailEngagementEvents", {
          webhookEventId: `wh_alert_noise_t1_${i}`,
          userId: "t_1",
          kind: "alert",
          eventType: "email.opened",
          occurredAt: ENROLL_BASE + 1_000 + i * 1_000,
        });
      }
      await ctx.db.insert("emailEngagementEvents", {
        webhookEventId: "wh_click_t1",
        userId: "t_1",
        kind: "lifecycle",
        eventType: "email.clicked",
        occurredAt: ENROLL_BASE + 70_000,
      });

      // Treatment 2 (mature >= 8d, returned on day 3, expired subscription must NOT count as active paid, unsubscribed, S2 held)
      await ctx.db.insert("users", {
        userId: "t_2",
        email: "t2-private@worldmonitor-qa.io",
        normalizedEmail: "t2-private@worldmonitor-qa.io",
        firstSeenAt: ENROLL_BASE + DAY_MS,
        lastSeenAt: ENROLL_BASE + 4 * DAY_MS,
      });
      await ctx.db.insert("lifecycleEnrollments", {
        userId: "t_2",
        cohort: "treatment",
        enrolledAt: ENROLL_BASE + DAY_MS,
        emailVerifiedAt: ENROLL_BASE + DAY_MS,
        verifiedEmail: "t2-private@worldmonitor-qa.io",
        d0ShownAt: ENROLL_BASE + DAY_MS + 5_000,
        d0Action: "country_followed",
      });
      await ctx.db.insert("digestTrials", {
        userId: "t_2",
        startedAt: ENROLL_BASE + DAY_MS + 60_000,
        endsAt: ENROLL_BASE + DAY_MS + 60_000 + DIGEST_TRIAL_DURATION_MS,
        source: "s0",
      });
      await ctx.db.insert("followedCountries", {
        userId: "t_2",
        country: "TW",
        addedAt: ENROLL_BASE + DAY_MS + 10_000,
      });
      await ctx.db.insert("subscriptions", {
        userId: "t_2",
        dodoSubscriptionId: "sub_expired_t2",
        dodoProductId: "pdt_pro",
        planKey: "pro_monthly",
        status: "expired",
        currentPeriodStart: ENROLL_BASE + DAY_MS,
        currentPeriodEnd: READOUT_NOW - DAY_MS,
        rawPayload: {},
        updatedAt: READOUT_NOW - DAY_MS,
      });
      await ctx.db.insert("emailSuppressions", {
        normalizedEmail: "t2-private@worldmonitor-qa.io",
        reason: "unsubscribe",
        suppressedAt: ENROLL_BASE + 3 * DAY_MS,
      });
      await ctx.db.insert("lifecycleEmails", {
        userId: "t_2",
        stage: "s0",
        status: "sent",
        claimedAt: ENROLL_BASE + DAY_MS + 60_000,
        sentAt: ENROLL_BASE + DAY_MS + 65_000,
      });
      await ctx.db.insert("lifecycleEmails", {
        userId: "t_2",
        stage: "s2",
        status: "held",
        claimedAt: ENROLL_BASE + 6 * DAY_MS,
      });
      await ctx.db.insert("emailEngagementEvents", {
        webhookEventId: "wh_alert_t2",
        userId: "t_2",
        kind: "alert",
        eventType: "email.clicked",
        occurredAt: ENROLL_BASE + 2 * DAY_MS,
      });

      // Treatment 3 (immature 1d old, D0 dismissed, lifecycle click WITHOUT sent ledger row must NOT exceed emailed count)
      await ctx.db.insert("users", {
        userId: "t_3",
        email: "t3-private@worldmonitor-qa.io",
        normalizedEmail: "t3-private@worldmonitor-qa.io",
        firstSeenAt: READOUT_NOW - DAY_MS,
        lastSeenAt: READOUT_NOW - DAY_MS,
      });
      await ctx.db.insert("lifecycleEnrollments", {
        userId: "t_3",
        cohort: "treatment",
        enrolledAt: READOUT_NOW - DAY_MS,
        d0ShownAt: READOUT_NOW - DAY_MS + 5_000,
        d0Action: "dismissed",
      });
      await ctx.db.insert("entitlements", {
        userId: "t_3",
        planKey: "free",
        features: getEntitlementFeatures("free"),
        validUntil: READOUT_NOW + 30 * DAY_MS,
        updatedAt: READOUT_NOW - DAY_MS,
      });
      await ctx.db.insert("emailEngagementEvents", {
        webhookEventId: "wh_click_before_ledger_t3",
        userId: "t_3",
        kind: "lifecycle",
        eventType: "email.clicked",
        occurredAt: READOUT_NOW - 1000,
      });

      // Holdout 1 (mature >= 8d, did NOT return after day 1, bounced)
      await ctx.db.insert("users", {
        userId: "h_1",
        email: "h1-private@worldmonitor-qa.io",
        normalizedEmail: "h1-private@worldmonitor-qa.io",
        firstSeenAt: ENROLL_BASE,
        lastSeenAt: ENROLL_BASE + 2 * HOUR_MS,
      });
      await ctx.db.insert("lifecycleEnrollments", {
        userId: "h_1",
        cohort: "holdout",
        enrolledAt: ENROLL_BASE,
        emailVerifiedAt: ENROLL_BASE,
        verifiedEmail: "h1-private@worldmonitor-qa.io",
      });
      await ctx.db.insert("emailSuppressions", {
        normalizedEmail: "h1-private@worldmonitor-qa.io",
        reason: "bounce",
        suppressedAt: ENROLL_BASE + DAY_MS,
      });

      // Holdout 2 (mature >= 8d, returned on day 9, active subscription counts as active paid)
      await ctx.db.insert("users", {
        userId: "h_2",
        email: "h2-private@worldmonitor-qa.io",
        normalizedEmail: "h2-private@worldmonitor-qa.io",
        firstSeenAt: ENROLL_BASE + DAY_MS,
        lastSeenAt: ENROLL_BASE + 10 * DAY_MS,
      });
      await ctx.db.insert("lifecycleEnrollments", {
        userId: "h_2",
        cohort: "holdout",
        enrolledAt: ENROLL_BASE + DAY_MS,
        emailVerifiedAt: ENROLL_BASE + DAY_MS,
        verifiedEmail: "h2-private@worldmonitor-qa.io",
      });
      await ctx.db.insert("subscriptions", {
        userId: "h_2",
        dodoSubscriptionId: "sub_active_h2",
        dodoProductId: "pdt_pro",
        planKey: "pro_monthly",
        status: "active",
        currentPeriodStart: ENROLL_BASE + 5 * DAY_MS,
        currentPeriodEnd: READOUT_NOW + 20 * DAY_MS,
        rawPayload: {},
        updatedAt: ENROLL_BASE + 5 * DAY_MS,
      });
    });

    // Multi-page pagination over treatment (3 rows with pageSize: 2)
    const readout = await t.action(
      internal.lifecycle.readout.getLifecycleExperimentReadout,
      { pageSize: 2 },
    );

    expect(readout.truncated).toBe(false);
    expect(readout.treatmentTruncated).toBe(false);
    expect(readout.holdoutTruncated).toBe(false);
    expect(readout.treatment).toMatchObject({
      enrolled: 3,
      verified: 2,
      d0Shown: 3,
      d0TrialStarted: 1,
      d0CountryFollowed: 1,
      d0BeatFollowed: 0,
      d0Dismissed: 1,
      followedCountry: 2,
      trialStarted: 2,
      trialExpired: 2,
      trialSourceD0: 1,
      trialSourceS0: 1,
      trialSourceS1: 0,
      trialSourceSoftWall: 0,
      trialSourceSettings: 0,
      paid: 1, // t_2 expired subscription excluded, t_3 free entitlement excluded
      paidWithoutTrial: 0,
      paidWithTrial: 1,
      paidWithTrialWithin2h: 0,
      paidWithTrialBeforeExpiry: 1,
      paidAfterTrialExpired: 0, // bought on Day 5 of 7-day trial -> before trial.endsAt
      unsubscribed: 1,
      bouncedOrComplained: 0,
      matureDay2: 2,
      returnedDay2: 2,
      matureDay8: 2,
      returnedDay8: 1,
      uniqueUsersEmailed: 2,
      uniqueUsersClicked: 1, // t_3 click without sent ledger row excluded
      holdoutLeakSent: 0,
    });
    expect(readout.holdout).toMatchObject({
      enrolled: 2,
      verified: 2,
      d0Shown: 0,
      followedCountry: 0,
      trialStarted: 0,
      trialExpired: 0,
      paid: 1, // h_2 active subscription counted
      paidWithoutTrial: 1,
      paidWithTrial: 0,
      unsubscribed: 0,
      bouncedOrComplained: 1,
      matureDay2: 2,
      returnedDay2: 1,
      matureDay8: 2,
      returnedDay8: 1,
      holdoutLeakSent: 0,
    });
    expect(readout.stages.s0.sent).toBe(2);
    expect(readout.stages.s1.skipped).toBe(1);
    expect(readout.stages.s2.held).toBe(1);
    expect(readout.topSkipReasons).toEqual([{ reason: "paid", count: 1 }]);
    expect(JSON.stringify(readout)).not.toContain("t1-private@worldmonitor-qa.io");
    expect(JSON.stringify(readout)).not.toContain("h1-private@worldmonitor-qa.io");

    // Truncated scan (maxPagesPerCohort: 1, pageSize: 1) flags truncation on both arms
    const partialReadout = await t.action(
      internal.lifecycle.readout.getLifecycleExperimentReadout,
      { pageSize: 1, maxPagesPerCohort: 1 },
    );
    expect(partialReadout.truncated).toBe(true);
    expect(partialReadout.treatmentTruncated).toBe(true);
    expect(partialReadout.holdoutTruncated).toBe(true);

    // Simulate a holdout leak -> detected in aggregate holdoutLeakSent counter
    await t.run(async (ctx) => {
      await ctx.db.insert("lifecycleEmails", {
        userId: "h_1",
        stage: "s0",
        status: "sent",
        claimedAt: ENROLL_BASE + 60_000,
        sentAt: ENROLL_BASE + 65_000,
      });
    });
    const leakyReadout = await t.action(
      internal.lifecycle.readout.getLifecycleExperimentReadout,
      {},
    );
    expect(leakyReadout.holdout.holdoutLeakSent).toBe(1);
    const core = await t.action(internal.lifecycle.readout.getLifecycleExperimentReadout, { coreOnly: true });
    expect(core.firstDayUnavailable).toBe(true);
    expect(core.holdout.holdoutLeakSent).toBe(1);
    expect(core.holdout.enrolled).toBe(leakyReadout.holdout.enrolled);
    expect(core.treatment.enrolled).toBe(leakyReadout.treatment.enrolled);
    expect(core.truncated).toBe(false);
    const degraded = await collectLifecycleExperimentReadout({
      runQuery: async (query, ...args) => {
        if (getFunctionName(query) === getFunctionName(internal.lifecycle.readout.readFirstDayPage)) {
          throw new Error("optional read failed");
        }
        return t.query(query, ...args);
      },
    }, { now: READOUT_NOW });
    expect(degraded.firstDayUnavailable).toBe(true);
    expect(degraded.holdout.holdoutLeakSent).toBe(1);
    expect(degraded.holdout.holdoutLeakLatestAt).toBe(ENROLL_BASE + 65_000);
    const stalledReadout = (deadlineMs?: number) => collectLifecycleExperimentReadout({
      runQuery: async (query, ...args) => {
        if (getFunctionName(query) === getFunctionName(internal.lifecycle.readout.readFirstDayPage)) {
          return new Promise<never>(() => {});
        }
        return t.query(query, ...args);
      },
    }, { now: READOUT_NOW, deadlineMs });
    const slow = stalledReadout(READOUT_NOW + 6_000);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await slow).toMatchObject({ firstDayUnavailable: true, holdout: { holdoutLeakSent: 1 } });
    const onDemand = stalledReadout();
    await vi.advanceTimersByTimeAsync(8 * 60_000);
    expect(await onDemand).toMatchObject({
      firstDayUnavailable: true, truncated: false, holdout: { holdoutLeakSent: 1 },
    });
  });

  test("sign-up windows are ordered and start at the production deploys", () => {
    const starts = LIFECYCLE_SIGNUP_WINDOWS.map((w) => w.startsAt);
    expect(starts).toEqual([...starts].sort((a, b) => a - b));
    expect(LIFECYCLE_SIGNUP_WINDOWS.map((w) => [w.pr, new Date(w.startsAt).toISOString()])).toEqual([
      [11606, "2026-12-04T21:45:00.000Z"],
      [12390, "2026-12-12T09:43:41.000Z"], // Vercel Production deployment (browser-only change)
      [12506, "2026-12-14T07:24:21.000Z"], // Convex deploy (prod) step completed
      [12623, "2026-12-17T08:27:45.000Z"], // Vercel Production alias, after Convex deploy (prod) at 08:21:11Z
    ]);
  });

  test("first-day starts survive admission rotation and attempts count accounts independently", async () => {
    const t = convexTest(schema, modules);
    const start = READOUT_NOW - 2 * DAY_MS;
    const admit = (userId: string) => t.mutation(internal.payments.checkout.admitCheckout, { userId });
    vi.setSystemTime(start - 100);
    await admit("outside");
    vi.setSystemTime(start);
    await admit("rotated");
    await admit("rotated");
    await admit("cancelled");
    vi.setSystemTime(start + DAY_MS);
    await admit("boundary");
    await admit("rotated");
    vi.setSystemTime(READOUT_NOW);
    await t.run(async ctx => {
      for (const [userId, status, offset] of [
        ["outside", "failed", -1], ["boundary", "failed", DAY_MS], ["rotated", "failed", 0],
        ["cancelled", "cancelled", 0], ["pending", "processing", 1], ["action", "requires_customer_action", DAY_MS - 1],
        ["reversal", "dispute_opened", 0],
      ] as const) {
        await ctx.db.insert("users", { userId, firstSeenAt: start, lastSeenAt: start, clerkCreatedAt: start });
        await ctx.db.insert("lifecycleEnrollments", {
          userId, cohort: userId === "cancelled" ? "holdout" : "treatment", enrolledAt: start,
        });
        const event = {
          userId, type: "charge" as const, dodoPaymentId: userId, currency: "USD", amount: 4200,
          occurredAt: start + offset, status, rawPayload: {},
        };
        await ctx.db.insert("paymentEvents", event);
        if (userId === "rotated") await ctx.db.insert("paymentEvents", event);
        if (userId === "reversal") {
          await ctx.db.insert("paymentEvents", { ...event, type: "refund", status: "succeeded" });
        }
      }
    });
    const result = await t.action(internal.lifecycle.readout.getLifecycleExperimentReadout, { pageSize: 1 });
    expect(result.treatment.firstDay[3]).toMatchObject({ mature: 6, initiated: 1, checkout: 0, attempted: 3, paid: 0 });
    expect(result.holdout.firstDay[3]).toMatchObject({ mature: 1, initiated: 1, checkout: 0, attempted: 1, paid: 0 });
  });

  test("first-day receipts use mature signups, first checkout and first charge across pages", async () => {
    const t = convexTest(schema, modules);
    const start = READOUT_NOW - 2 * DAY_MS;
    await t.run(async ctx => {
      for (const userId of ["buyer", "refunded", "annual", "boundary", "young", "partial"]) {
        const enrolledAt = userId === "young" ? READOUT_NOW - DAY_MS + 1 : start;
        await ctx.db.insert("users", { userId, firstSeenAt: enrolledAt, lastSeenAt: enrolledAt, clerkCreatedAt: enrolledAt });
        await ctx.db.insert("lifecycleEnrollments", {
          userId, cohort: userId === "partial" ? "holdout" : "treatment",
          enrolledAt, d0ShownAt: enrolledAt + 100,
        });
        for (const offset of [userId === "buyer" ? 50 : 200, 300]) {
          await ctx.db.insert("checkoutSessionEvents", {
            userId, productId: "test", occurredAt: enrolledAt + offset, anonymous: false,
          });
        }
        const charge = {
          userId, type: "charge" as const, status: "succeeded" as const,
          planKey: userId === "annual" ? "pro_annual" : "pro_business_monthly",
          dodoPaymentId: userId, currency: "USD", amount: 4200,
          rawPayload: {
            currency: "USD", settlement_currency: "USD", settlement_amount: 4200, settlement_tax: 200,
            refund_status: userId === "refunded" ? "full" : null, refunds: [],
          },
          occurredAt: enrolledAt + (userId === "boundary" ? DAY_MS : HOUR_MS),
        };
        await ctx.db.insert("paymentEvents", charge);
        if (userId === "buyer" || userId === "annual") {
          await ctx.db.insert("paymentEvents", {
            ...charge, dodoPaymentId: "later", planKey: "pro_monthly", occurredAt: enrolledAt + 2 * HOUR_MS,
          });
        }
        if (userId === "refunded" || userId === "partial") {
          await ctx.db.insert("paymentEvents", {
            ...charge, type: "refund", occurredAt: READOUT_NOW - 1,
            amount: userId === "partial" ? 100 : 4200,
            rawPayload: { currency: "USD", is_partial: userId === "partial", refund_id: "refund" },
          });
        }
      }
    });
    const result = await t.action(internal.lifecycle.readout.getLifecycleExperimentReadout, { pageSize: 1 });
    expect(result.treatment.firstDay[3]).toMatchObject({
      mature: 4, checkout: 4, shownBeforeCheckout: 3, attempted: 3, paid: 3, monthly: 2,
      allPlansMinor: { USD: 8000 }, allPlansAmountUnknown: 0,
      monthlyMinor: { USD: 4000 }, amountUnknown: 0,
    });
    expect(result.holdout.firstDay[3]).toMatchObject({
      mature: 1, attempted: 1, paid: 1, monthly: 1, amountUnknown: 1, monthlyMinor: {},
      allPlansAmountUnknown: 1, allPlansMinor: {},
    });
    await t.run(async ctx => {
      const annual = await ctx.db.query("paymentEvents").withIndex("by_dodoPaymentId", q =>
        q.eq("dodoPaymentId", "annual")).unique();
      await ctx.db.patch(annual!._id, { rawPayload: { currency: "USD" } });
    });
    const updated = await t.action(internal.lifecycle.readout.getLifecycleExperimentReadout, { pageSize: 1 });
    expect(updated.treatment.firstDay[3]).toMatchObject({
      allPlansAmountUnknown: 1, amountUnknown: 0, monthlyMinor: { USD: 4000 },
    });
  });

  test.each([{ refund_status: "partial" }, { refund_status: "full" }, { refunds: [{ refund_id: "r" }] }])(
    "snapshot refund evidence without a reversal leaves receipts incomplete: %j", async evidence => {
      const t = convexTest(schema, modules);
      const start = READOUT_NOW - 2 * DAY_MS;
      const userId = "reconciled";
      await t.run(async ctx => {
        await ctx.db.insert("users", { userId, firstSeenAt: start, lastSeenAt: start, clerkCreatedAt: start });
        await ctx.db.insert("lifecycleEnrollments", { userId, cohort: "treatment", enrolledAt: start });
        await ctx.db.insert("paymentEvents", {
          userId, type: "charge", status: "succeeded", planKey: "pro_monthly",
          dodoPaymentId: userId, currency: "USD", amount: 4200, occurredAt: start + HOUR_MS,
          rawPayload: { currency: "USD", settlement_currency: "USD", settlement_amount: 4200, settlement_tax: 200, ...evidence },
        });
      });
      const { treatment } = await t.action(internal.lifecycle.readout.getLifecycleExperimentReadout, {});
      expect(treatment.firstDay[3]!.monthlyMinor).toEqual({});
      expect(treatment.firstDay[3]).toMatchObject({ paid: 1, monthly: 1, amountUnknown: 1 });
    },
  );

  test("a saved opt-out on another variant excludes the account from first-day analytics", async () => {
    const t = convexTest(schema, modules);
    const userId = "private";
    const start = READOUT_NOW - 2 * DAY_MS;
    await t.run(async ctx => {
      await ctx.db.insert("users", { userId, firstSeenAt: start, lastSeenAt: start, clerkCreatedAt: start });
      await ctx.db.insert("lifecycleEnrollments", { userId, cohort: "treatment", enrolledAt: start });
      await ctx.db.insert("checkoutSessionEvents", { userId, productId: "test", occurredAt: start + 1, anonymous: false });
      await ctx.db.insert("paymentEvents", {
        userId, type: "charge", status: "succeeded", planKey: "pro_monthly",
        dodoPaymentId: userId, currency: "USD", amount: 4200, occurredAt: start + 2, rawPayload: {},
      });
      await ctx.db.insert("userPreferences", {
        userId, variant: "finance", data: { "wm-analytics-opt-out": "1" },
        schemaVersion: 1, syncVersion: 1, updatedAt: READOUT_NOW,
      });
    });
    const { treatment, firstDayUnavailable } = await t.action(internal.lifecycle.readout.getLifecycleExperimentReadout, {});
    expect(firstDayUnavailable).toBe(false);
    expect(treatment.enrolled).toBe(1);
    expect(treatment.firstDay[3]).toMatchObject({ mature: 0, initiated: 0, checkout: 0, attempted: 0, paid: 0, signupUnknown: 0 });
  });

  test("a delayed Clerk event dates signup before checkout and unknown signup times stay excluded", async () => {
    const t = convexTest(schema, modules);
    const checkout = READOUT_NOW - 2 * DAY_MS;
    const createdAt = LIFECYCLE_SIGNUP_WINDOWS[3]!.startsAt - 1;
    await t.run(async ctx => {
      for (const userId of ["late", "unknown"]) {
        await ctx.db.insert("users", { userId, firstSeenAt: checkout, lastSeenAt: checkout });
        await ctx.db.insert("lifecycleEnrollments", { userId, cohort: "treatment", enrolledAt: checkout });
        await ctx.db.insert("checkoutSessionEvents", { userId, productId: "test", occurredAt: checkout, anonymous: false });
        await ctx.db.insert("paymentEvents", {
          userId, type: "charge", status: "succeeded", planKey: "pro_monthly",
          dodoPaymentId: userId, currency: "USD", amount: 4200, occurredAt: checkout + 1, rawPayload: {},
        });
      }
    });
    await t.mutation(internal.users.syncFromClerkWebhook, {
      userId: "late", eventType: "user.created", createdAt, emailVerified: false,
    });
    const { treatment } = await t.action(internal.lifecycle.readout.getLifecycleExperimentReadout, { pageSize: 1 });
    expect(treatment.firstDay[2]).toMatchObject({ mature: 1, enrolledAfterDayOne: 1, checkout: 0, paid: 0, signupUnknown: 0 });
    expect(treatment.signupWindows[2]!.enrolled).toBe(0);
    expect(treatment.signupWindows[3]!.enrolled).toBe(2);
    expect(treatment.firstDay[3]).toMatchObject({ mature: 0, checkout: 0, paid: 0, signupUnknown: 1 });
  });

  test("splits both arms by sign-up window across the #12390 and #12506 deploys", async () => {
    const t = convexTest(schema, modules);
    const [, fast, deferred] = LIFECYCLE_SIGNUP_WINDOWS.map((w) => w.startsAt) as [number, number, number, number];
    type Account = {
      id: string;
      cohort?: "holdout";
      enrolledAt: number;
      /** Sign-up time when the enrollment was recorded late; default: at enrollment. */
      signedUpAt?: number;
      shown?: boolean;
      trial?: boolean;
      follow?: boolean;
      paid?: boolean;
      charges?: number;
      seenAfterMs?: number;
    };
    const accounts: Account[] = [
      { id: "w1_last_ms", enrolledAt: fast - 1, shown: true, trial: true, seenAfterMs: 7 * DAY_MS },
      { id: "w1_h", cohort: "holdout", enrolledAt: fast - 1, paid: true, seenAfterMs: DAY_MS },
      { id: "w2_first_ms", enrolledAt: fast, shown: true, follow: true },
      // Signed up just before the deploy, enrolled just after it.
      { id: "w2_last_ms", signedUpAt: deferred - 1, enrolledAt: deferred + 60_000, shown: true, trial: true, paid: true },
      // Payment history past the inline cap is classified by the action, not the page query.
      {
        id: "w2_many_charges",
        enrolledAt: deferred - 1,
        trial: true,
        paid: true,
        charges: READOUT_PAYMENT_EVENTS_INLINE_CAP + 1,
      },
      { id: "w3_first_ms", enrolledAt: deferred, seenAfterMs: DAY_MS },
      { id: "w3_paid", enrolledAt: deferred, paid: true, charges: READOUT_PAYMENT_EVENTS_INLINE_CAP + 1 },
      { id: "w3_h", cohort: "holdout", enrolledAt: deferred, follow: true },
    ];
    await t.run(async (ctx) => {
      for (const a of accounts) {
        await ctx.db.insert("lifecycleEnrollments", {
          userId: a.id,
          cohort: a.cohort ?? "treatment",
          enrolledAt: a.enrolledAt,
          ...(a.shown ? { d0ShownAt: a.enrolledAt + 3_000 } : {}),
        });
        await ctx.db.insert("users", {
          userId: a.id,
          firstSeenAt: a.signedUpAt ?? a.enrolledAt,
          lastSeenAt: a.enrolledAt + (a.seenAfterMs ?? 0),
        });
        if (a.trial) {
          await ctx.db.insert("digestTrials", {
            userId: a.id,
            startedAt: a.enrolledAt + 10_000,
            endsAt: a.enrolledAt + 10_000 + DIGEST_TRIAL_DURATION_MS,
            source: "d0",
          });
        }
        if (a.follow) {
          await ctx.db.insert("followedCountries", { userId: a.id, country: "FR", addedAt: a.enrolledAt });
        }
        if (a.paid) {
          await ctx.db.insert("subscriptions", {
            userId: a.id,
            dodoSubscriptionId: `sub_${a.id}`,
            dodoProductId: "pdt_test",
            planKey: "pro_monthly",
            status: "active",
            currentPeriodStart: a.enrolledAt + HOUR_MS,
            currentPeriodEnd: READOUT_NOW + 30 * DAY_MS,
            rawPayload: {},
            updatedAt: a.enrolledAt + HOUR_MS,
          });
        }
        for (let i = 0; i < (a.charges ?? 0); i += 1) {
          await ctx.db.insert("paymentEvents", {
            userId: a.id,
            dodoPaymentId: `pay_${a.id}_${i}`,
            type: "charge",
            amount: 2999,
            currency: "USD",
            status: "succeeded",
            rawPayload: {},
            occurredAt: a.enrolledAt + HOUR_MS + i,
          });
        }
      }
    });

    const readout = await t.action(internal.lifecycle.readout.getLifecycleExperimentReadout, { pageSize: 2 });

    const zero = {
      enrolled: 0,
      d0Shown: 0,
      followedCountry: 0,
      trialStarted: 0,
      paid: 0,
      paidWithoutTrial: 0,
      paidWithTrial: 0,
      matureDay2: 0,
      returnedDay2: 0,
      matureDay8: 0,
      returnedDay8: 0,
    };
    // READOUT_NOW is 2026-12-21 14:00 UTC, so the third window has no Day 8+ accounts yet.
    expect(readout.treatment.signupWindows).toEqual([
      { ...zero, enrolled: 1, d0Shown: 1, trialStarted: 1, matureDay2: 1, returnedDay2: 1, matureDay8: 1, returnedDay8: 1 },
      {
        ...zero,
        enrolled: 3,
        d0Shown: 2,
        followedCountry: 1,
        trialStarted: 2,
        paid: 2,
        paidWithTrial: 2,
        matureDay2: 3,
        matureDay8: 1,
      },
      { ...zero, enrolled: 2, paid: 1, paidWithoutTrial: 1, matureDay2: 2, returnedDay2: 1 },
      zero, // #12623 window: no fixture accounts
    ]);
    expect(readout.holdout.signupWindows).toEqual([
      { ...zero, enrolled: 1, paid: 1, paidWithoutTrial: 1, matureDay2: 1, returnedDay2: 1, matureDay8: 1 },
      zero,
      { ...zero, enrolled: 1, followedCountry: 1, matureDay2: 1 },
      zero,
    ]);
    expectWindowsSumToPooled(readout.treatment);
    expectWindowsSumToPooled(readout.holdout);

    // A payment history cut short still lands in the account's own window.
    const capped = await t.action(internal.lifecycle.readout.getLifecycleExperimentReadout, {
      maxPaymentEventsPages: 1,
    });
    expect(capped.paymentTimingTruncated).toBe(true);
    expect(capped.treatment.signupWindows.map((w) => [w.paidWithTrial, w.paidWithoutTrial])).toEqual([
      [0, 0],
      [2, 0],
      [0, 1],
      [0, 0],
    ]);
  });

  test("sendWeeklyLifecycleReadout is a safe no-op stub after migration to generic daily readout dispatch", async () => {
    const t = convexTest(schema, modules);
    const fetchSpy = mockResendOk("re_should_not_send");

    const res = await t.action(internal.lifecycle.readout.sendWeeklyLifecycleReadout, {});
    expect(res).toEqual({ sent: false, reason: "migrated_to_readouts" });

    const retryRes = await t.action(internal.lifecycle.readout.sendWeeklyLifecycleReadout, {
      retryWeekKey: "2026-W50",
      retryAttempt: 1,
    });
    expect(retryRes).toEqual({ sent: false, reason: "migrated_to_readouts" });

    const forcedRes = await t.action(internal.lifecycle.readout.sendWeeklyLifecycleReadout, {
      force: true,
    });
    expect(forcedRes).toEqual({ sent: false, reason: "migrated_to_readouts" });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  test("buckets trial-to-paid purchases at exact [0, 2h), [2h, expiry), and >= expiry boundaries while ignoring refunded/failed charges and pre-existing access", async () => {
    const t = convexTest(schema, modules);
    const trialStart = ENROLL_BASE + HOUR_MS;
    const trialEnd = trialStart + DIGEST_TRIAL_DURATION_MS;

    await t.run(async (ctx) => {
      const seedTrialAccount = async (userId: string) => {
        await ctx.db.insert("lifecycleEnrollments", {
          userId,
          cohort: "treatment",
          enrolledAt: ENROLL_BASE,
          emailVerifiedAt: ENROLL_BASE,
          verifiedEmail: `${userId}@worldmonitor-qa.io`,
        });
        await ctx.db.insert("digestTrials", {
          userId,
          startedAt: trialStart,
          endsAt: trialEnd,
          source: "s1",
        });
      };

      // 1. Exact 2h - 1ms boundary (pass charge + later entitlement maintenance) -> [0, 2h)
      await seedTrialAccount("u_2h_minus_1");
      await ctx.db.insert("entitlements", {
        userId: "u_2h_minus_1",
        planKey: "pro_monthly",
        features: getEntitlementFeatures("pro_monthly"),
        validUntil: READOUT_NOW + 15 * DAY_MS,
        updatedAt: READOUT_NOW - HOUR_MS, // later maintenance must NOT shift out of [0, 2h)
      });
      await ctx.db.insert("paymentEvents", {
        userId: "u_2h_minus_1",
        dodoPaymentId: "pay_fast",
        type: "charge",
        amount: 1999,
        currency: "USD",
        status: "succeeded",
        rawPayload: {},
        occurredAt: trialStart + 2 * HOUR_MS - 1,
      });

      // 2. Exact 2h boundary -> [2h, expiry)
      await seedTrialAccount("u_exact_2h");
      await ctx.db.insert("subscriptions", {
        userId: "u_exact_2h",
        dodoSubscriptionId: "sub_2h",
        dodoProductId: "pdt_pro",
        planKey: "pro_monthly",
        status: "active",
        currentPeriodStart: trialStart + 2 * HOUR_MS,
        currentPeriodEnd: READOUT_NOW + 15 * DAY_MS,
        rawPayload: {},
        updatedAt: READOUT_NOW,
      });

      // 3. Exact endsAt - 1ms boundary (with repeat subscription after expiry) -> [2h, expiry), NOT post-expiry
      await seedTrialAccount("u_before_end");
      await ctx.db.insert("subscriptions", {
        userId: "u_before_end",
        dodoSubscriptionId: "sub_first_during_trial",
        dodoProductId: "pdt_pro",
        planKey: "pro_monthly",
        status: "cancelled",
        currentPeriodStart: trialEnd - 1,
        currentPeriodEnd: trialEnd + DAY_MS,
        rawPayload: {},
        updatedAt: trialEnd + DAY_MS,
      });
      await ctx.db.insert("subscriptions", {
        userId: "u_before_end",
        dodoSubscriptionId: "sub_repeat_after_expiry",
        dodoProductId: "pdt_pro",
        planKey: "pro_monthly",
        status: "active",
        currentPeriodStart: trialEnd + 2 * DAY_MS,
        currentPeriodEnd: READOUT_NOW + 20 * DAY_MS,
        rawPayload: {},
        updatedAt: READOUT_NOW,
      });

      // 4. Exact endsAt boundary (with earlier refunded charge + failed sub during trial) -> >= expiry
      await seedTrialAccount("u_at_end");
      await ctx.db.insert("paymentEvents", {
        userId: "u_at_end",
        dodoPaymentId: "pay_refunded",
        type: "charge",
        amount: 1999,
        currency: "USD",
        status: "succeeded",
        rawPayload: {},
        occurredAt: trialStart + 60_000,
      });
      await ctx.db.insert("paymentEvents", {
        userId: "u_at_end",
        dodoPaymentId: "pay_refunded",
        type: "refund",
        amount: 1999,
        currency: "USD",
        status: "succeeded",
        rawPayload: { refund_id: "rf_1", is_partial: false },
        occurredAt: trialStart + 120_000,
      });
      await ctx.db.insert("paymentEvents", {
        userId: "u_at_end",
        dodoPaymentId: "pay_failed_early",
        type: "charge",
        amount: 1999,
        currency: "USD",
        status: "failed",
        rawPayload: {},
        occurredAt: trialStart + 180_000,
      });
      await ctx.db.insert("subscriptions", {
        userId: "u_at_end",
        dodoSubscriptionId: "sub_settled_at_expiry",
        dodoProductId: "pdt_pro",
        planKey: "pro_monthly",
        status: "active",
        currentPeriodStart: trialEnd,
        currentPeriodEnd: READOUT_NOW + 20 * DAY_MS,
        rawPayload: {},
        updatedAt: READOUT_NOW,
      });

      // 5. Pre-existing paid access (< trial.startedAt) -> counted in paidWithTrial, excluded from post-start buckets
      await seedTrialAccount("u_pre_existing");
      await ctx.db.insert("subscriptions", {
        userId: "u_pre_existing",
        dodoSubscriptionId: "sub_pre",
        dodoProductId: "pdt_pro",
        planKey: "pro_monthly",
        status: "active",
        currentPeriodStart: trialStart - HOUR_MS,
        currentPeriodEnd: READOUT_NOW + 20 * DAY_MS,
        rawPayload: {},
        updatedAt: READOUT_NOW,
      });

      // 6. Pass bought at trial + 1h, followed by 110 failed events (> READOUT_PAYMENT_EVENTS_INLINE_CAP = 100), then full refund + new pass at trialEnd -> >= expiry via paginated overflow resolver
      await seedTrialAccount("u_refund_past_50");
      await ctx.db.insert("entitlements", {
        userId: "u_refund_past_50",
        planKey: "pro_monthly",
        features: getEntitlementFeatures("pro_monthly"),
        validUntil: READOUT_NOW + 20 * DAY_MS,
        updatedAt: READOUT_NOW,
      });
      await ctx.db.insert("paymentEvents", {
        userId: "u_refund_past_50",
        dodoPaymentId: "pay_pass_early",
        type: "charge",
        amount: 2999,
        currency: "USD",
        status: "succeeded",
        planKey: "pro_pass_30d",
        rawPayload: {},
        occurredAt: trialStart + HOUR_MS,
      });
      for (let i = 0; i < 110; i += 1) {
        await ctx.db.insert("paymentEvents", {
          userId: "u_refund_past_50",
          dodoPaymentId: `pay_noise_${i}`,
          type: "charge",
          amount: 1999,
          currency: "USD",
          status: "failed",
          rawPayload: {},
          occurredAt: trialStart + HOUR_MS + 1_000 + i * 1_000,
        });
      }
      await ctx.db.insert("paymentEvents", {
        userId: "u_refund_past_50",
        dodoPaymentId: "pay_pass_early",
        type: "refund",
        amount: 2999,
        currency: "USD",
        status: "succeeded",
        rawPayload: { refund_id: "rf_past_50", is_partial: false },
        occurredAt: trialStart + 3 * HOUR_MS,
      });
      await ctx.db.insert("paymentEvents", {
        userId: "u_refund_past_50",
        dodoPaymentId: "pay_pass_post_expiry",
        type: "charge",
        amount: 2999,
        currency: "USD",
        status: "succeeded",
        planKey: "pro_pass_30d",
        rawPayload: {},
        occurredAt: trialEnd + HOUR_MS,
      });

      // 7. Early subscription at trial + 1h whose charge was fully refunded (retained sub row) + new sub post-expiry -> >= expiry
      await seedTrialAccount("u_refunded_sub");
      await ctx.db.insert("subscriptions", {
        userId: "u_refunded_sub",
        dodoSubscriptionId: "sub_refunded_early",
        dodoProductId: "pdt_pro",
        planKey: "pro_monthly",
        status: "cancelled",
        currentPeriodStart: trialStart + HOUR_MS,
        currentPeriodEnd: trialStart + HOUR_MS,
        rawPayload: {},
        updatedAt: trialStart + 2 * HOUR_MS,
      });
      await ctx.db.insert("paymentEvents", {
        userId: "u_refunded_sub",
        dodoPaymentId: "pay_sub_refunded_early",
        dodoSubscriptionId: "sub_refunded_early",
        type: "charge",
        amount: 1999,
        currency: "USD",
        status: "succeeded",
        rawPayload: {},
        occurredAt: trialStart + HOUR_MS,
      });
      await ctx.db.insert("paymentEvents", {
        userId: "u_refunded_sub",
        dodoPaymentId: "pay_sub_refunded_early",
        dodoSubscriptionId: "sub_refunded_early",
        type: "refund",
        amount: 1999,
        currency: "USD",
        status: "succeeded",
        rawPayload: { refund_id: "rf_sub_early", is_partial: false },
        occurredAt: trialStart + 2 * HOUR_MS,
      });
      await ctx.db.insert("subscriptions", {
        userId: "u_refunded_sub",
        dodoSubscriptionId: "sub_second_post_expiry",
        dodoProductId: "pdt_pro",
        planKey: "pro_monthly",
        status: "active",
        currentPeriodStart: trialEnd + DAY_MS,
        currentPeriodEnd: READOUT_NOW + 20 * DAY_MS,
        rawPayload: {},
        updatedAt: READOUT_NOW,
      });
    });

    // 8. Same dodoSubscriptionId created at trial + 1h whose first charge was refunded and later renewal survived post-expiry -> >= expiry
    vi.setSystemTime(trialStart + HOUR_MS);
    await t.run(async (ctx) => {
      await ctx.db.insert("lifecycleEnrollments", {
        userId: "u_same_sub_renewed",
        cohort: "treatment",
        enrolledAt: ENROLL_BASE,
        emailVerifiedAt: ENROLL_BASE,
        verifiedEmail: "u_same_sub_renewed@worldmonitor-qa.io",
      });
      await ctx.db.insert("digestTrials", {
        userId: "u_same_sub_renewed",
        startedAt: trialStart,
        endsAt: trialEnd,
        source: "s1",
      });
      await ctx.db.insert("subscriptions", {
        userId: "u_same_sub_renewed",
        dodoSubscriptionId: "sub_same_renewed",
        dodoProductId: "pdt_pro",
        planKey: "pro_monthly",
        status: "active",
        currentPeriodStart: trialEnd + DAY_MS,
        currentPeriodEnd: READOUT_NOW + 20 * DAY_MS,
        rawPayload: {},
        updatedAt: trialEnd + DAY_MS,
      });
      await ctx.db.insert("paymentEvents", {
        userId: "u_same_sub_renewed",
        dodoPaymentId: "pay_same_sub_first",
        dodoSubscriptionId: "sub_same_renewed",
        type: "charge",
        amount: 1999,
        currency: "USD",
        status: "succeeded",
        rawPayload: {},
        occurredAt: trialStart + HOUR_MS,
      });
      await ctx.db.insert("paymentEvents", {
        userId: "u_same_sub_renewed",
        dodoPaymentId: "pay_same_sub_first",
        dodoSubscriptionId: "sub_same_renewed",
        type: "refund",
        amount: 1999,
        currency: "USD",
        status: "succeeded",
        rawPayload: { refund_id: "rf_same_sub_first", is_partial: false },
        occurredAt: trialStart + 2 * HOUR_MS,
      });
      await ctx.db.insert("paymentEvents", {
        userId: "u_same_sub_renewed",
        dodoPaymentId: "pay_same_sub_renewal",
        dodoSubscriptionId: "sub_same_renewed",
        type: "charge",
        amount: 1999,
        currency: "USD",
        status: "succeeded",
        rawPayload: {},
        occurredAt: trialEnd + DAY_MS,
      });

      // 9. Complimentary Pro grant without any purchase -> counted in active `paid` access, excluded from paid conversions & timing buckets
      await ctx.db.insert("lifecycleEnrollments", {
        userId: "u_comp_only_trial",
        cohort: "treatment",
        enrolledAt: ENROLL_BASE,
        emailVerifiedAt: ENROLL_BASE,
        verifiedEmail: "u_comp_only_trial@worldmonitor-qa.io",
      });
      await ctx.db.insert("digestTrials", {
        userId: "u_comp_only_trial",
        startedAt: trialStart,
        endsAt: trialEnd,
        source: "s1",
      });
      await ctx.db.insert("entitlements", {
        userId: "u_comp_only_trial",
        planKey: "pro_monthly",
        features: getEntitlementFeatures("pro_monthly"),
        validUntil: READOUT_NOW + 30 * DAY_MS,
        compUntil: READOUT_NOW + 30 * DAY_MS,
        compPlanKey: "pro_monthly",
        updatedAt: trialStart + HOUR_MS,
      });

      // 10. Complimentary Pro grant created at trial + 1h alongside a real post-expiry purchase -> classified by purchase timestamp, never comp creation time
      await ctx.db.insert("lifecycleEnrollments", {
        userId: "u_comp_then_bought",
        cohort: "treatment",
        enrolledAt: ENROLL_BASE,
        emailVerifiedAt: ENROLL_BASE,
        verifiedEmail: "u_comp_then_bought@worldmonitor-qa.io",
      });
      await ctx.db.insert("digestTrials", {
        userId: "u_comp_then_bought",
        startedAt: trialStart,
        endsAt: trialEnd,
        source: "s1",
      });
      await ctx.db.insert("entitlements", {
        userId: "u_comp_then_bought",
        planKey: "pro_monthly",
        features: getEntitlementFeatures("pro_monthly"),
        validUntil: READOUT_NOW + 60 * DAY_MS,
        compUntil: READOUT_NOW + 60 * DAY_MS,
        compPlanKey: "pro_monthly",
        updatedAt: trialEnd + DAY_MS,
      });
      await ctx.db.insert("paymentEvents", {
        userId: "u_comp_then_bought",
        dodoPaymentId: "pay_after_comp",
        type: "charge",
        amount: 2999,
        currency: "USD",
        status: "succeeded",
        planKey: "pro_pass_30d",
        rawPayload: {},
        occurredAt: trialEnd + DAY_MS,
      });
    });
    vi.setSystemTime(READOUT_NOW);

    const readout = await t.action(internal.lifecycle.readout.getLifecycleExperimentReadout, {});
    expect(readout.truncated).toBe(false);
    expect(readout.paymentTimingTruncated).toBe(false);
    expect(readout.treatment).toMatchObject({
      enrolled: 10,
      trialStarted: 10,
      trialExpired: 10,
      trialSourceS1: 10,
      paid: 10, // includes u_comp_only_trial active Pro access
      paidWithoutTrial: 0,
      paidWithTrial: 9, // excludes u_comp_only_trial (no purchase)
      paidWithTrialWithin2h: 1, // u_2h_minus_1 only
      paidWithTrialBeforeExpiry: 2, // u_exact_2h + u_before_end
      paidAfterTrialExpired: 5, // u_at_end + u_refund_past_50 + u_refunded_sub + u_same_sub_renewed + u_comp_then_bought
      paidTimingUnclassified: 0,
    });

    // When overflow payment history hits maxPaymentEventsPages before finishing (page 1 has trial+1h charge, page 2 has refund + post-expiry pass):
    // - cohort enrollment `truncated` stays false
    // - `paymentTimingTruncated` is true
    // - u_refund_past_50's timing is left unclassified instead of falsely inflating [0, 2h)
    const paymentCapped = await t.action(
      internal.lifecycle.readout.getLifecycleExperimentReadout,
      { maxPaymentEventsPages: 1 },
    );
    expect(paymentCapped.truncated).toBe(false);
    expect(paymentCapped.treatmentTruncated).toBe(false);
    expect(paymentCapped.paymentTimingTruncated).toBe(true);
    expect(paymentCapped.treatment).toMatchObject({
      paid: 10,
      paidWithTrial: 9,
      paidWithTrialWithin2h: 1, // NOT 2 — truncated u_refund_past_50 is excluded from [0, 2h)
      paidWithTrialBeforeExpiry: 2,
      paidAfterTrialExpired: 4, // u_refund_past_50 moved to paidTimingUnclassified
      paidTimingUnclassified: 1,
    });
  });
});

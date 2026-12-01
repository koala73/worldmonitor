import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import schema from "../schema";
import { internal } from "../_generated/api";
import { getEntitlementFeatures } from "../config/productCatalog";
import { DEFAULT_LIFECYCLE_LAUNCH_CUTOFF_MS, DIGEST_TRIAL_DURATION_MS } from "../digestTrials";
import { setResendRetrySleepForTests } from "../lib/resendEmail";
import { LIFECYCLE_EMAILS_ENABLED_ENV } from "../lifecycle/enrollment";
import {
  ADMIN_EMAIL,
  buildLifecycleReadoutEmail,
  computeReturnLift,
  isoWeekKey,
  WEEKLY_READOUT_RETRY_MAX_AGE_MS,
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

  test("computeReturnLift clamps p-value to [0, 1] and isoWeekKey formats UTC ISO weeks", () => {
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

    // ISO-8601 week key checks (including year boundary)
    expect(isoWeekKey(Date.parse("2026-12-21T14:00:00Z"))).toBe("2026-W52");
    expect(isoWeekKey(Date.parse("2026-12-31T23:59:00Z"))).toBe("2026-W53");
    expect(isoWeekKey(Date.parse("2027-01-04T12:00:00Z"))).toBe("2027-W01");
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
        updatedAt: ENROLL_BASE + 5 * DAY_MS,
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
      d0Dismissed: 1,
      followedCountry: 2,
      trialStarted: 2,
      trialSourceD0: 1,
      trialSourceS0: 1,
      trialSourceSettings: 0,
      paid: 1, // t_2 expired subscription excluded, t_3 free entitlement excluded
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
      paid: 1, // h_2 active subscription counted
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

    // Verify rendered email contains zero per-user PII
    const email = buildLifecycleReadoutEmail(readout);
    expect(email.subject).toContain("Day 8+ return");
    expect(email.subject).not.toContain("HOLDOUT LEAK");
    expect(email.html).not.toContain("t1-private@worldmonitor-qa.io");
    expect(email.html).not.toContain("t_1");
    expect(email.text).not.toContain("h1-private@worldmonitor-qa.io");

    // Truncated scan (maxPagesPerCohort: 1, pageSize: 1) marks subject/preheader partial AND holdout integrity incomplete
    const partialReadout = await t.action(
      internal.lifecycle.readout.getLifecycleExperimentReadout,
      { pageSize: 1, maxPagesPerCohort: 1 },
    );
    expect(partialReadout.truncated).toBe(true);
    expect(partialReadout.treatmentTruncated).toBe(true);
    expect(partialReadout.holdoutTruncated).toBe(true);
    const partialEmail = buildLifecycleReadoutEmail(partialReadout);
    expect(partialEmail.subject).toContain("(partial sample)");
    expect(partialEmail.subject).not.toContain("Day 8+ return");
    expect(partialEmail.html).toContain("Holdout Integrity Unverified");
    expect(partialEmail.html).toContain("0 found (scan incomplete)");
    expect(partialEmail.text).toContain("0 found (scan incomplete)");

    // Simulate a holdout leak -> detected and flagged in subject & banner even when truncated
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
    const leakyEmail = buildLifecycleReadoutEmail(leakyReadout);
    expect(leakyEmail.subject).toContain("[ALERT]");
    expect(leakyEmail.subject).toContain("HOLDOUT LEAK (1)");
    expect(leakyEmail.html).toContain("Guardrail Alert");
    expect(leakyEmail.text).toContain("HOLDOUT LEAK");
  });

  test("sendWeeklyLifecycleReadout short-circuits when disabled, persists and replays identical weekly payloads on retry, blocks duplicates for the ISO week, and supports force override", async () => {
    const t = convexTest(schema, modules);
    const fetchSpy = mockResendOk("re_weekly_1");

    // 1. Disabled -> short-circuits BEFORE scanning cohorts (readout undefined)
    vi.stubEnv(LIFECYCLE_EMAILS_ENABLED_ENV, "false");
    const disabledRes = await t.action(
      internal.lifecycle.readout.sendWeeklyLifecycleReadout,
      {},
    );
    expect(disabledRes).toEqual({ sent: false, reason: "disabled" });
    expect(fetchSpy).not.toHaveBeenCalled();

    // 2. Enabled with 0 enrolled -> skips without sending
    vi.stubEnv(LIFECYCLE_EMAILS_ENABLED_ENV, "true");
    const emptyRes = await t.action(
      internal.lifecycle.readout.sendWeeklyLifecycleReadout,
      {},
    );
    expect(emptyRes.sent).toBe(false);
    expect(emptyRes.reason).toBe("no_enrollments");
    expect(fetchSpy).not.toHaveBeenCalled();

    // 3. Seed one enrolled user -> simulate transient failure on attempt 1, then retry 10 minutes later
    await t.run(async (ctx) => {
      await ctx.db.insert("users", {
        userId: "u_live_1",
        email: "live1@worldmonitor-qa.io",
        normalizedEmail: "live1@worldmonitor-qa.io",
        firstSeenAt: ENROLL_BASE,
        lastSeenAt: ENROLL_BASE + 9 * DAY_MS,
      });
      await ctx.db.insert("lifecycleEnrollments", {
        userId: "u_live_1",
        cohort: "treatment",
        enrolledAt: ENROLL_BASE,
        emailVerifiedAt: ENROLL_BASE,
        verifiedEmail: "live1@worldmonitor-qa.io",
        d0ShownAt: ENROLL_BASE + 5_000,
      });
    });

    fetchSpy.mockImplementationOnce(async () => new Response("timeout", { status: 503 }));
    await expect(
      t.action(internal.lifecycle.readout.sendWeeklyLifecycleReadout, {}),
    ).rejects.toThrow(/Resend failed/);

    const firstBody = String((fetchSpy.mock.calls[0]![1] as RequestInit).body);
    const firstHeaders = (fetchSpy.mock.calls[0]![1] as RequestInit).headers as Record<
      string,
      string
    >;
    expect(firstHeaders["Idempotency-Key"]).toBe("lifecycle-readout/2026-W52");

    // Advance time 10 minutes AND enroll a second user -> retry MUST replay the exact same byte-identical payload under the same Idempotency-Key
    vi.setSystemTime(READOUT_NOW + 10 * 60_000);
    await t.run(async (ctx) => {
      await ctx.db.insert("lifecycleEnrollments", {
        userId: "u_live_2",
        cohort: "treatment",
        enrolledAt: READOUT_NOW + 5 * 60_000,
      });
    });

    const retryRes = await t.action(
      internal.lifecycle.readout.sendWeeklyLifecycleReadout,
      {},
    );
    expect(retryRes.sent).toBe(true);
    expect(retryRes.resendId).toBe("re_weekly_1");
    expect(fetchSpy).toHaveBeenCalledTimes(2);

    const retryBody = String((fetchSpy.mock.calls[1]![1] as RequestInit).body);
    const retryHeaders = (fetchSpy.mock.calls[1]![1] as RequestInit).headers as Record<
      string,
      string
    >;
    expect(retryHeaders["Idempotency-Key"]).toBe("lifecycle-readout/2026-W52");
    expect(retryBody).toBe(firstBody);

    const parsed = JSON.parse(retryBody) as {
      to: string[];
      subject: string;
      html: string;
      reply_to?: string;
    };
    expect(parsed.to).toEqual([ADMIN_EMAIL]);
    expect(parsed.reply_to).toBeUndefined();
    expect(parsed.html).toContain("Signup lifecycle experiment readout (1 enrolled)");
    expect(parsed.html).not.toContain("live1@worldmonitor-qa.io");

    // 4. Subsequent non-forced call later in the same ISO week (even >24h later!) skips with already_sent
    vi.setSystemTime(READOUT_NOW + 30 * HOUR_MS);
    const dupRes = await t.action(
      internal.lifecycle.readout.sendWeeklyLifecycleReadout,
      {},
    );
    expect(dupRes).toEqual({ sent: false, reason: "already_sent" });
    expect(fetchSpy).toHaveBeenCalledTimes(2);

    // 5. Pending weekly run older than WEEKLY_READOUT_RETRY_MAX_AGE_MS is abandoned (never resends past Resend's 24h window)
    const nextWeekNow = READOUT_NOW + 7 * DAY_MS;
    const nextWeekKey = isoWeekKey(nextWeekNow);
    await t.run(async (ctx) => {
      await ctx.db.insert("lifecycleReadoutRuns", {
        weekKey: nextWeekKey,
        status: "pending",
        claimedAt: nextWeekNow - WEEKLY_READOUT_RETRY_MAX_AGE_MS - 1_000,
        payload: { to: ADMIN_EMAIL, subject: "Old", html: "<p>Old</p>", text: "Old" },
      });
    });
    vi.setSystemTime(nextWeekNow);
    const expiredRes = await t.action(
      internal.lifecycle.readout.sendWeeklyLifecycleReadout,
      {},
    );
    expect(expiredRes).toEqual({ sent: false, reason: "retry_window_expired" });
    expect(fetchSpy).toHaveBeenCalledTimes(2);

    // 6. force: true bypasses gating and weekly idempotency; reserved domain rejected
    vi.stubEnv(LIFECYCLE_EMAILS_ENABLED_ENV, "false");
    await expect(
      t.action(internal.lifecycle.readout.sendWeeklyLifecycleReadout, {
        to: "owner@example.com",
        force: true,
      }),
    ).rejects.toThrow(/reserved RFC 2606\/6761 domain/i);

    const forcedRes = await t.action(
      internal.lifecycle.readout.sendWeeklyLifecycleReadout,
      { force: true },
    );
    expect(forcedRes.sent).toBe(true);
    const forcedHeaders = (fetchSpy.mock.calls[2]![1] as RequestInit).headers as Record<
      string,
      string
    >;
    expect(forcedHeaders["Idempotency-Key"]).toBeUndefined();
  });
});

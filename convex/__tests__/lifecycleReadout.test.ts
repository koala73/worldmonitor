import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import schema from "../schema";
import { internal } from "../_generated/api";
import { getEntitlementFeatures } from "../config/productCatalog";
import { DIGEST_TRIAL_DURATION_MS } from "../digestTrials";
import { setResendRetrySleepForTests } from "../lib/resendEmail";
import { LIFECYCLE_EMAILS_ENABLED_ENV } from "../lifecycle/enrollment";
import {
  ADMIN_EMAIL,
  buildLifecycleReadoutEmail,
  computeReturnLift,
  isoWeekKey,
} from "../lifecycle/readout";

const modules = import.meta.glob("../**/*.ts");

const DAY_MS = 24 * 60 * 60 * 1000;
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
    vi.stubEnv("RESEND_API_KEY", "re_test_key");
    setResendRetrySleepForTests(() => Promise.resolve());
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  test("computeReturnLift and isoWeekKey calculate lift, z-test significance, and UTC week keys", () => {
    // Under minimum sample threshold -> no p-value
    const small = computeReturnLift(
      { returned: 5, mature: 10 },
      { returned: 1, mature: 10 },
    );
    expect(small.diffPp).toBeCloseTo(40, 5);
    expect(small.relativeLiftPct).toBeCloseTo(400, 5);
    expect(small.pValue).toBeNull();
    expect(small.zScore).toBeNull();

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

  test("paginates enrollments across cohorts, joins return/funnel/ledger/click metrics accurately, and detects holdout leaks", async () => {
    const t = convexTest(schema, modules);

    await t.run(async (ctx) => {
      // Treatment 1 (mature >= 8d, returned on day 10, D0 trial, followed country, paid Pro, S0 sent & clicked)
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
        validUntil: ENROLL_BASE + 30 * DAY_MS,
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
      // 55 prior non-lifecycle alert events before the lifecycle click must not hide the click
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

      // Treatment 2 (mature >= 8d, returned only on day 3, D0 followed country, S0 trial, unsubscribed, S2 held)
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
      // Non-lifecycle alert click must NOT count as a lifecycle email click
      await ctx.db.insert("emailEngagementEvents", {
        webhookEventId: "wh_alert_t2",
        userId: "t_2",
        kind: "alert",
        eventType: "email.clicked",
        occurredAt: ENROLL_BASE + 2 * DAY_MS,
      });

      // Treatment 3 (enrolled 1 day ago -> immature for BOTH Day 2+ and Day 8+; D0 dismissed; free entitlement must NOT count as paid)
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

      // Holdout 1 (mature >= 8d, did NOT return after day 1, bounced)
      await ctx.db.insert("users", {
        userId: "h_1",
        email: "h1-private@worldmonitor-qa.io",
        normalizedEmail: "h1-private@worldmonitor-qa.io",
        firstSeenAt: ENROLL_BASE,
        lastSeenAt: ENROLL_BASE + 2 * 60 * 60 * 1000,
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

      // Holdout 2 (mature >= 8d, returned on day 9, no emails sent)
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
    });

    // Use pageSize: 2 to force multi-page pagination over treatment (3 rows)
    const readout = await t.action(
      internal.lifecycle.readout.getLifecycleExperimentReadout,
      { now: READOUT_NOW, pageSize: 2 },
    );

    expect(readout.truncated).toBe(false);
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
      paid: 1,
      unsubscribed: 1,
      bouncedOrComplained: 0,
      matureDay2: 2,
      returnedDay2: 2,
      matureDay8: 2,
      returnedDay8: 1,
      uniqueUsersEmailed: 2,
      uniqueUsersClicked: 1,
      holdoutLeakSent: 0,
    });
    expect(readout.holdout).toMatchObject({
      enrolled: 2,
      verified: 2,
      d0Shown: 0,
      followedCountry: 0,
      trialStarted: 0,
      paid: 0,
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

    // Simulate a holdout leak -> detected and flagged in subject & banner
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
      { now: READOUT_NOW },
    );
    expect(leakyReadout.holdout.holdoutLeakSent).toBe(1);
    const leakyEmail = buildLifecycleReadoutEmail(leakyReadout);
    expect(leakyEmail.subject).toContain("[ALERT]");
    expect(leakyEmail.subject).toContain("HOLDOUT LEAK (1)");
    expect(leakyEmail.html).toContain("Guardrail Alert");
    expect(leakyEmail.text).toContain("HOLDOUT LEAK");
  });

  test("sendWeeklyLifecycleReadout skips when disabled or empty, sends weekly idempotent email when live, and supports force override", async () => {
    const t = convexTest(schema, modules);
    const fetchSpy = mockResendOk("re_weekly_1");

    // 1. Disabled -> skips without sending
    vi.stubEnv(LIFECYCLE_EMAILS_ENABLED_ENV, "false");
    const disabledRes = await t.action(
      internal.lifecycle.readout.sendWeeklyLifecycleReadout,
      { now: READOUT_NOW },
    );
    expect(disabledRes.sent).toBe(false);
    expect(disabledRes.reason).toBe("disabled");
    expect(fetchSpy).not.toHaveBeenCalled();

    // 2. Enabled with 0 enrolled -> skips without sending
    vi.stubEnv(LIFECYCLE_EMAILS_ENABLED_ENV, "true");
    const emptyRes = await t.action(
      internal.lifecycle.readout.sendWeeklyLifecycleReadout,
      { now: READOUT_NOW },
    );
    expect(emptyRes.sent).toBe(false);
    expect(emptyRes.reason).toBe("no_enrollments");
    expect(fetchSpy).not.toHaveBeenCalled();

    // 3. Seed one enrolled treatment user -> weekly run sends to ADMIN_EMAIL with ISO-week idempotency key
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

    const sentRes = await t.action(
      internal.lifecycle.readout.sendWeeklyLifecycleReadout,
      { now: READOUT_NOW },
    );
    expect(sentRes.sent).toBe(true);
    expect(sentRes.resendId).toBe("re_weekly_1");
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    const [, init] = fetchSpy.mock.calls[0]!;
    const reqInit = init as RequestInit;
    const headers = reqInit.headers as Record<string, string>;
    expect(headers["Idempotency-Key"]).toBe("lifecycle-readout/2026-W52");
    const payload = JSON.parse(String(reqInit.body)) as {
      to: string[];
      subject: string;
      html: string;
      text: string;
      reply_to?: string;
    };
    expect(payload.to).toEqual([ADMIN_EMAIL]);
    expect(payload.reply_to).toBeUndefined();
    expect(payload.html).toContain("Signup lifecycle experiment readout (1 enrolled)");
    expect(payload.html).not.toContain("live1@worldmonitor-qa.io");

    // 4. force: true allows sending even when disabled and omits weekly idempotency key; reserved domain rejected
    vi.stubEnv(LIFECYCLE_EMAILS_ENABLED_ENV, "false");
    await expect(
      t.action(internal.lifecycle.readout.sendWeeklyLifecycleReadout, {
        to: "owner@example.com",
        force: true,
        now: READOUT_NOW,
      }),
    ).rejects.toThrow(/reserved RFC 2606\/6761 domain/i);

    const forcedRes = await t.action(
      internal.lifecycle.readout.sendWeeklyLifecycleReadout,
      { force: true, now: READOUT_NOW },
    );
    expect(forcedRes.sent).toBe(true);
    const [, forcedInit] = fetchSpy.mock.calls[1]!;
    const forcedHeaders = (forcedInit as RequestInit).headers as Record<string, string>;
    expect(forcedHeaders["Idempotency-Key"]).toBeUndefined();
  });
});

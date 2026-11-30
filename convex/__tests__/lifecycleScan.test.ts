import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import schema from "../schema";
import { api, internal } from "../_generated/api";
import { DIGEST_TRIAL_DURATION_MS } from "../digestTrials";
import { getEntitlementFeatures } from "../config/productCatalog";
import { setResendRetrySleepForTests } from "../lib/resendEmail";
import {
  assignLifecycleCohort,
  LIFECYCLE_EMAILS_ENABLED_ENV,
  S0_SCHEDULE_DELAY_MS,
} from "../lifecycle/enrollment";

const modules = import.meta.glob("../**/*.ts");

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const T0 = Date.parse("2026-12-10T12:00:00Z");

async function findUserIdForCohort(
  target: "treatment" | "holdout",
  prefix: string,
): Promise<string> {
  for (let i = 0; i < 500; i++) {
    const candidate = `${prefix}_${i}`;
    if ((await assignLifecycleCohort(candidate)) === target) return candidate;
  }
  throw new Error(`no ${target} userId found`);
}

function mockResendOk() {
  return vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async () => new Response(JSON.stringify({ id: "re_scan_ok" }), { status: 200 }));
}

function stagesSent(fetchSpy: ReturnType<typeof mockResendOk>): string[] {
  return fetchSpy.mock.calls
    .filter(([url]) => String(url).includes("api.resend.com"))
    .map(([, init]) => {
      const body = JSON.parse(String((init as RequestInit).body)) as {
        tags?: Array<{ name: string; value: string }>;
      };
      return body.tags?.find((tag) => tag.name === "wm_stage")?.value ?? "unknown";
    });
}

describe("signup lifecycle S0 trigger and S1-S4 periodic scan (#11549)", () => {
  let restoreSleep: (() => void) | null = null;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    vi.stubEnv(LIFECYCLE_EMAILS_ENABLED_ENV, "true");
    vi.stubEnv("RESEND_API_KEY", "re_test_scan");
    vi.stubEnv("EMAIL_UNSUBSCRIBE_SECRET", "lifecycle-scan-secret-0123456789");
    vi.stubEnv("CONVEX_SITE_URL", "https://example.convex.site");
    restoreSleep = setResendRetrySleepForTests(async () => undefined);
  });

  afterEach(() => {
    restoreSleep?.();
    restoreSleep = null;
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  test("full treatment progression: S0 at +1m, trial -> S2 day 6 -> S3 day after expiry -> S4 day 14 with intelHistory (each sent once)", async () => {
    const t = convexTest(schema, modules);
    const fetchSpy = mockResendOk();
    const userId = await findUserIdForCohort("treatment", "user_full_flow");
    const authed = t.withIdentity({
      subject: userId,
      tokenIdentifier: `clerk|${userId}`,
      email: "analyst@worldmonitor-qa.io",
      emailVerified: true,
    });

    // Signup at T0 -> schedules S0 at +1m
    await authed.mutation(api.users.ensureRecord, {
      localeTag: "en-US",
      localePrimary: "en",
    });

    await t.finishAllScheduledFunctions(() => {
      vi.advanceTimersByTime(S0_SCHEDULE_DELAY_MS + 1000);
    });
    expect(stagesSent(fetchSpy)).toEqual(["s0"]);

    // User follows Ukraine and starts 7-day trial at T0 + 2h -> S1 must skip at +25h
    const trialStart = T0 + 2 * HOUR_MS;
    vi.setSystemTime(trialStart);
    await t.run(async (ctx) => {
      await ctx.db.insert("followedCountries", {
        userId,
        country: "UA",
        addedAt: trialStart,
      });
      await ctx.db.insert("followedCountries", {
        userId,
        country: "JP",
        addedAt: trialStart,
      });
      await ctx.db.insert("digestTrials", {
        userId,
        startedAt: trialStart,
        endsAt: trialStart + DIGEST_TRIAL_DURATION_MS,
        source: "d0",
      });
    });

    vi.setSystemTime(T0 + 25 * HOUR_MS);
    await t.mutation(internal.lifecycle.scan.scanLifecycleEmails, {});
    await t.finishAllScheduledFunctions(() => vi.advanceTimersByTime(5_000));
    expect(stagesSent(fetchSpy)).toEqual(["s0"]);

    // Trial day 6 (startedAt + 5d + 2h) -> S2 fires once
    vi.setSystemTime(trialStart + 5 * DAY_MS + 2 * HOUR_MS);
    await t.mutation(internal.lifecycle.scan.scanLifecycleEmails, {});
    await t.finishAllScheduledFunctions(() => vi.advanceTimersByTime(5_000));
    expect(stagesSent(fetchSpy)).toEqual(["s0", "s2"]);

    // Repeat tick on day 6 -> S2 does NOT send twice
    vi.setSystemTime(trialStart + 5 * DAY_MS + 4 * HOUR_MS);
    await t.mutation(internal.lifecycle.scan.scanLifecycleEmails, {});
    await t.finishAllScheduledFunctions(() => vi.advanceTimersByTime(5_000));
    expect(stagesSent(fetchSpy)).toEqual(["s0", "s2"]);

    // Day after trial ends (endsAt + 1h) -> S3 fires once
    vi.setSystemTime(trialStart + DIGEST_TRIAL_DURATION_MS + HOUR_MS);
    await t.mutation(internal.lifecycle.scan.scanLifecycleEmails, {});
    await t.finishAllScheduledFunctions(() => vi.advanceTimersByTime(5_000));
    expect(stagesSent(fetchSpy)).toEqual(["s0", "s2", "s3"]);

    // Day 14 (user has not returned since day 7; lastSeenAt === T0) with intelHistory for UA
    const day14 = T0 + 14 * DAY_MS + HOUR_MS;
    vi.setSystemTime(day14);
    await t.run(async (ctx) => {
      await ctx.db.insert("intelHistory", {
        domain: "conflict",
        resource: "acled",
        country: "UA",
        title: "Black Sea corridor shipping update",
        occurredAt: day14 - 2 * DAY_MS,
        ingestedAt: day14 - 2 * DAY_MS,
        runId: "run_1",
        dedupeKey: "dk_ua_1",
        embedding: new Array(512).fill(0),
      });
      await ctx.db.insert("intelHistory", {
        domain: "energy",
        resource: "grid",
        country: "UA",
        title: "Regional grid repairs completed",
        occurredAt: day14 - DAY_MS,
        ingestedAt: day14 - DAY_MS,
        runId: "run_2",
        dedupeKey: "dk_ua_2",
        embedding: new Array(512).fill(0),
      });
      await ctx.db.insert("intelHistory", {
        domain: "military",
        resource: "naval",
        country: "JP",
        title: "Single maritime patrol notice",
        occurredAt: day14 - HOUR_MS,
        ingestedAt: day14 - HOUR_MS,
        runId: "run_3",
        dedupeKey: "dk_jp_1",
        embedding: new Array(512).fill(0),
      });
    });

    await t.mutation(internal.lifecycle.scan.scanLifecycleEmails, {});
    await t.finishAllScheduledFunctions(() => vi.advanceTimersByTime(5_000));
    expect(stagesSent(fetchSpy)).toEqual(["s0", "s2", "s3", "s4"]);
    const s4Body = String(
      (fetchSpy.mock.calls.at(-1)?.[1] as RequestInit | undefined)?.body ?? "",
    );
    expect(s4Body).toContain("country=UA");
    expect(s4Body).toContain("Ukraine");

    // Repeat scan -> still exactly 4 sends total (S0, S2, S3, S4)
    await t.mutation(internal.lifecycle.scan.scanLifecycleEmails, {});
    await t.finishAllScheduledFunctions(() => vi.advanceTimersByTime(5_000));
    expect(stagesSent(fetchSpy)).toEqual(["s0", "s2", "s3", "s4"]);
  });

  test("S1 fires at +24h when no trial and no follow, and is deferred by rolling 24h cap if S0 went late", async () => {
    const t = convexTest(schema, modules);
    const fetchSpy = mockResendOk();
    const userId = await findUserIdForCohort("treatment", "user_s1_cap");

    await t.run(async (ctx) => {
      await ctx.db.insert("users", {
        userId,
        email: "nudge@worldmonitor-qa.io",
        normalizedEmail: "nudge@worldmonitor-qa.io",
        firstSeenAt: T0,
        lastSeenAt: T0,
      });
      await ctx.db.insert("lifecycleEnrollments", {
        userId,
        cohort: "treatment",
        enrolledAt: T0,
        emailVerifiedAt: T0,
      });
      // Suppose S0 was delayed and sent at T0 + 4h
      await ctx.db.insert("lifecycleEmails", {
        userId,
        stage: "s0",
        status: "sent",
        claimedAt: T0 + 4 * HOUR_MS,
        sentAt: T0 + 4 * HOUR_MS,
      });
    });

    // At T0 + 25h, only 21h passed since S0 -> rolling 24h cap defers S1
    vi.setSystemTime(T0 + 25 * HOUR_MS);
    await t.mutation(internal.lifecycle.scan.scanLifecycleEmails, {});
    await t.finishAllScheduledFunctions(() => vi.advanceTimersByTime(5_000));
    expect(stagesSent(fetchSpy)).toEqual([]);

    // At T0 + 29h (25h after S0), rolling 24h cap cleared -> S1 sends once
    vi.setSystemTime(T0 + 29 * HOUR_MS);
    await t.mutation(internal.lifecycle.scan.scanLifecycleEmails, {});
    await t.finishAllScheduledFunctions(() => vi.advanceTimersByTime(5_000));
    expect(stagesSent(fetchSpy)).toEqual(["s1"]);
  });

  test("holdout, unverified, paid, unsubscribed, and deleting accounts receive zero sends", async () => {
    const t = convexTest(schema, modules);
    const fetchSpy = mockResendOk();
    const holdoutId = await findUserIdForCohort("holdout", "user_hold_scan");
    const unverifiedId = await findUserIdForCohort("treatment", "user_unv_scan");
    const paidId = await findUserIdForCohort("treatment", "user_paid_scan");
    const unsubId = await findUserIdForCohort("treatment", "user_unsub_scan");
    const deletingId = await findUserIdForCohort("treatment", "user_del_scan");

    await t.run(async (ctx) => {
      for (const [id, email, cohort, verified] of [
        [holdoutId, "hold@worldmonitor-qa.io", "holdout", true],
        [unverifiedId, "unv@worldmonitor-qa.io", "treatment", false],
        [paidId, "paid@worldmonitor-qa.io", "treatment", true],
        [unsubId, "unsub@worldmonitor-qa.io", "treatment", true],
        [deletingId, "del@worldmonitor-qa.io", "treatment", true],
      ] as const) {
        await ctx.db.insert("users", {
          userId: id,
          email,
          normalizedEmail: email,
          firstSeenAt: T0,
          lastSeenAt: T0,
        });
        await ctx.db.insert("lifecycleEnrollments", {
          userId: id,
          cohort,
          enrolledAt: T0,
          ...(verified ? { emailVerifiedAt: T0 } : {}),
        });
      }
      await ctx.db.insert("entitlements", {
        userId: paidId,
        planKey: "pro_monthly",
        features: getEntitlementFeatures("pro_monthly"),
        validUntil: T0 + 30 * DAY_MS,
        updatedAt: T0,
      });
      await ctx.db.insert("emailSuppressions", {
        normalizedEmail: "unsub@worldmonitor-qa.io",
        reason: "unsubscribe",
        suppressedAt: T0,
      });
      await ctx.db.insert("accountDeletions", {
        userId: deletingId,
        userIdHash: "d".repeat(64),
        source: "self",
        status: "pending",
        step: "personal",
        startedAt: T0,
        updatedAt: T0,
      });
    });

    vi.setSystemTime(T0 + 25 * HOUR_MS);
    await t.mutation(internal.lifecycle.scan.scanLifecycleEmails, {});
    await t.finishAllScheduledFunctions(() => vi.advanceTimersByTime(5_000));
    expect(stagesSent(fetchSpy)).toEqual([]);

    // Holdout has zero ledger rows
    const holdoutLedger = await t.run((ctx) =>
      ctx.db
        .query("lifecycleEmails")
        .withIndex("by_userId_stage", (q) => q.eq("userId", holdoutId))
        .collect(),
    );
    expect(holdoutLedger).toEqual([]);
  });

  test("Black Friday 48h stamp skips S0/S2 permanently, defers S1 until clear, and S2 never fires on day 7", async () => {
    const t = convexTest(schema, modules);
    const fetchSpy = mockResendOk();
    const userId = await findUserIdForCohort("treatment", "user_bf_rules");

    await t.run(async (ctx) => {
      await ctx.db.insert("users", {
        userId,
        email: "bf@worldmonitor-qa.io",
        normalizedEmail: "bf@worldmonitor-qa.io",
        firstSeenAt: T0,
        lastSeenAt: T0,
        blackFridayLastDayWaveAssignedAt: T0 - HOUR_MS,
      });
      await ctx.db.insert("lifecycleEnrollments", {
        userId,
        cohort: "treatment",
        enrolledAt: T0,
        emailVerifiedAt: T0,
      });
    });

    // S0 during Black Friday 48h window -> skipped permanently
    vi.setSystemTime(T0 + 60_000);
    await t.mutation(internal.lifecycle.scan.claimAndScheduleS0, { userId });
    const s0Row = await t.run((ctx) =>
      ctx.db
        .query("lifecycleEmails")
        .withIndex("by_userId_stage", (q) => q.eq("userId", userId).eq("stage", "s0"))
        .first(),
    );
    expect(s0Row?.status).toBe("skipped");
    expect(s0Row?.skippedReason).toBe("black_friday_recent");

    // S1 at +25h (still inside 48h from T0 - 1h) -> deferred (no ledger row)
    vi.setSystemTime(T0 + 25 * HOUR_MS);
    await t.mutation(internal.lifecycle.scan.scanLifecycleEmails, {});
    await t.finishAllScheduledFunctions(() => vi.advanceTimersByTime(5_000));
    expect(stagesSent(fetchSpy)).toEqual([]);

    // S1 at +50h (48h stamp cleared, still inside 72h S1 window) -> sends!
    vi.setSystemTime(T0 + 50 * HOUR_MS);
    await t.mutation(internal.lifecycle.scan.scanLifecycleEmails, {});
    await t.finishAllScheduledFunctions(() => vi.advanceTimersByTime(5_000));
    expect(stagesSent(fetchSpy)).toEqual(["s1"]);

    // S2 on day 7 (startedAt + 6d + 1h) -> never fires
    const day7User = await findUserIdForCohort("treatment", "user_s2_day7");
    await t.run(async (ctx) => {
      await ctx.db.insert("users", {
        userId: day7User,
        email: "day7@worldmonitor-qa.io",
        normalizedEmail: "day7@worldmonitor-qa.io",
        firstSeenAt: T0,
        lastSeenAt: T0,
      });
      await ctx.db.insert("lifecycleEnrollments", {
        userId: day7User,
        cohort: "treatment",
        enrolledAt: T0,
        emailVerifiedAt: T0,
      });
      await ctx.db.insert("digestTrials", {
        userId: day7User,
        startedAt: T0,
        endsAt: T0 + DIGEST_TRIAL_DURATION_MS,
        source: "d0",
      });
    });

    vi.setSystemTime(T0 + 6 * DAY_MS + HOUR_MS);
    await t.mutation(internal.lifecycle.scan.scanLifecycleEmails, {});
    await t.finishAllScheduledFunctions(() => vi.advanceTimersByTime(5_000));
    expect(stagesSent(fetchSpy)).toEqual(["s1"]);
  });

  test("S4 marks skipped when 0 followed countries or 0 recent intelHistory events, and rollout gate OFF claims nothing", async () => {
    const t = convexTest(schema, modules);
    const fetchSpy = mockResendOk();
    const userNoEvents = await findUserIdForCohort("treatment", "user_s4_empty");

    await t.run(async (ctx) => {
      await ctx.db.insert("users", {
        userId: userNoEvents,
        email: "empty@worldmonitor-qa.io",
        normalizedEmail: "empty@worldmonitor-qa.io",
        firstSeenAt: T0,
        lastSeenAt: T0,
      });
      await ctx.db.insert("lifecycleEnrollments", {
        userId: userNoEvents,
        cohort: "treatment",
        enrolledAt: T0,
        emailVerifiedAt: T0,
      });
    });

    // Gate OFF -> claims and skips nothing
    vi.stubEnv(LIFECYCLE_EMAILS_ENABLED_ENV, "false");
    vi.setSystemTime(T0 + 14 * DAY_MS + HOUR_MS);
    const offRes = await t.mutation(internal.lifecycle.scan.scanLifecycleEmails, {});
    expect(offRes.enabled).toBe(false);
    expect(stagesSent(fetchSpy)).toEqual([]);

    // Gate ON -> S4 sees 0 followed countries -> marks skipped, sends nothing
    vi.stubEnv(LIFECYCLE_EMAILS_ENABLED_ENV, "true");
    await t.mutation(internal.lifecycle.scan.scanLifecycleEmails, {});
    await t.finishAllScheduledFunctions(() => vi.advanceTimersByTime(5_000));
    expect(stagesSent(fetchSpy)).toEqual([]);

    const s4Row = await t.run((ctx) =>
      ctx.db
        .query("lifecycleEmails")
        .withIndex("by_userId_stage", (q) => q.eq("userId", userNoEvents).eq("stage", "s4"))
        .first(),
    );
    expect(s4Row?.status).toBe("skipped");
    expect(s4Row?.skippedReason).toBe("no_country_events");
  });
});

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

  test("S1 stays silent on Day 1, fires at Day 2 (+48h) when no trial and no follow, and respects the rolling 24h cap", async () => {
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
        verifiedEmail: "nudge@worldmonitor-qa.io",
      });
      // Suppose a prior lifecycle email went out late at T0 + 28h
      await ctx.db.insert("lifecycleEmails", {
        userId,
        stage: "s0",
        status: "sent",
        claimedAt: T0 + 28 * HOUR_MS,
        sentAt: T0 + 28 * HOUR_MS,
      });
    });

    // Day 1 (T0 + 25h): before Day-2 (+48h) delay -> S1 does not fire
    vi.setSystemTime(T0 + 25 * HOUR_MS);
    await t.mutation(internal.lifecycle.scan.scanLifecycleEmails, {});
    await t.finishAllScheduledFunctions(() => vi.advanceTimersByTime(5_000));
    expect(stagesSent(fetchSpy)).toEqual([]);

    // At T0 + 49h, Day-2 delay elapsed, but only 21h passed since S0 -> rolling 24h cap defers S1
    vi.setSystemTime(T0 + 49 * HOUR_MS);
    await t.mutation(internal.lifecycle.scan.scanLifecycleEmails, {});
    await t.finishAllScheduledFunctions(() => vi.advanceTimersByTime(5_000));
    expect(stagesSent(fetchSpy)).toEqual([]);

    // At T0 + 53h (25h after S0), rolling 24h cap cleared -> S1 sends once
    vi.setSystemTime(T0 + 53 * HOUR_MS);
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
          ...(verified ? { emailVerifiedAt: T0, verifiedEmail: email } : {}),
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
        verifiedEmail: "bf@worldmonitor-qa.io",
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
        verifiedEmail: "day7@worldmonitor-qa.io",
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
        verifiedEmail: "empty@worldmonitor-qa.io",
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

  test("stale claim lease retry, 6h abandonment (even when disabled), expired held cleanup, and S4 returned_after_day7", async () => {
    const t = convexTest(schema, modules);
    const fetchSpy = mockResendOk();
    const retryUser = await findUserIdForCohort("treatment", "user_claim_retry");
    const abandonUser = await findUserIdForCohort("treatment", "user_claim_abandon");
    const expiredHoldUser = await findUserIdForCohort("treatment", "user_hold_expire");
    const returnedUser = await findUserIdForCohort("treatment", "user_s4_returned");

    await t.run(async (ctx) => {
      for (const [id, email, lastSeenOffset] of [
        [retryUser, "retry@worldmonitor-qa.io", 0],
        [abandonUser, "abandon@worldmonitor-qa.io", 0],
        [expiredHoldUser, "expired@worldmonitor-qa.io", 0],
        [returnedUser, "returned@worldmonitor-qa.io", 8 * DAY_MS],
      ] as const) {
        await ctx.db.insert("users", {
          userId: id,
          email,
          normalizedEmail: email,
          firstSeenAt: T0,
          lastSeenAt: T0 + lastSeenOffset,
        });
        await ctx.db.insert("lifecycleEnrollments", {
          userId: id,
          cohort: "treatment",
          enrolledAt: T0,
          emailVerifiedAt: T0,
          verifiedEmail: email,
        });
      }
      // Abandoned claim (>6h old) with stored payload -> must be purged even when disabled
      await ctx.db.insert("lifecycleEmails", {
        userId: abandonUser,
        stage: "s0",
        status: "claimed",
        claimedAt: T0,
        attemptAt: T0,
        nextAttemptAt: T0 + 30 * 60_000,
        payload: {
          to: "abandon@worldmonitor-qa.io",
          subject: "Old",
          html: "<p>Old</p>",
          text: "Old",
          unsubscribeUrl: null,
        },
      });
      // Stale claim past 30m lease -> retried when enabled
      await ctx.db.insert("lifecycleEmails", {
        userId: retryUser,
        stage: "s0",
        status: "claimed",
        claimedAt: T0 + 7 * HOUR_MS - 45 * 60_000,
        attemptAt: T0 + 7 * HOUR_MS - 45 * 60_000,
        nextAttemptAt: T0 + 7 * HOUR_MS - 15 * 60_000,
        idempotencyKey: `lifecycle/${retryUser}/s0`,
      });
      // Expired held row -> deleted by scan
      await ctx.db.insert("lifecycleEmails", {
        userId: expiredHoldUser,
        stage: "s0",
        status: "held",
        claimedAt: T0,
        expiresAt: T0 + 6 * HOUR_MS,
        nextAttemptAt: T0 + 6 * HOUR_MS,
        skippedReason: "daily_cap",
      });
      // S4 returned user with followed country + recent intelHistory
      await ctx.db.insert("followedCountries", {
        userId: returnedUser,
        country: "UA",
        addedAt: T0,
      });
      await ctx.db.insert("intelHistory", {
        domain: "conflict",
        resource: "acled",
        country: "UA",
        title: "Active corridor report",
        occurredAt: T0 + 13 * DAY_MS,
        ingestedAt: T0 + 13 * DAY_MS,
        runId: "r_ret",
        dedupeKey: "dk_ret_1",
        embedding: new Array(512).fill(0),
      });
    });

    // Disabled scan still abandons >6h claim and clears payload
    vi.stubEnv(LIFECYCLE_EMAILS_ENABLED_ENV, "false");
    vi.setSystemTime(T0 + 7 * HOUR_MS);
    const disabledRes = await t.mutation(internal.lifecycle.scan.scanLifecycleEmails, {});
    expect(disabledRes.abandoned).toBe(1);
    const abandonedRow = await t.run((ctx) =>
      ctx.db
        .query("lifecycleEmails")
        .withIndex("by_userId_stage", (q) => q.eq("userId", abandonUser).eq("stage", "s0"))
        .first(),
    );
    expect(abandonedRow?.status).toBe("abandoned");
    expect(abandonedRow?.payload).toBeUndefined();

    // Enabled scan retries overdue claim and deletes expired held row
    vi.stubEnv(LIFECYCLE_EMAILS_ENABLED_ENV, "true");
    const retryRes = await t.mutation(internal.lifecycle.scan.scanLifecycleEmails, {});
    expect(retryRes.retried).toBe(1);
    await t.finishAllScheduledFunctions(() => vi.advanceTimersByTime(5_000));
    expect(stagesSent(fetchSpy)).toEqual(["s0"]);

    const expiredRow = await t.run((ctx) =>
      ctx.db
        .query("lifecycleEmails")
        .withIndex("by_userId_stage", (q) => q.eq("userId", expiredHoldUser).eq("stage", "s0"))
        .first(),
    );
    expect(expiredRow).toBeNull();

    // Day 14 scan suppresses returnedUser with returned_after_day7
    vi.setSystemTime(T0 + 14 * DAY_MS + HOUR_MS);
    await t.mutation(internal.lifecycle.scan.scanLifecycleEmails, {});
    await t.finishAllScheduledFunctions(() => vi.advanceTimersByTime(5_000));
    const retS4 = await t.run((ctx) =>
      ctx.db
        .query("lifecycleEmails")
        .withIndex("by_userId_stage", (q) => q.eq("userId", returnedUser).eq("stage", "s4"))
        .first(),
    );
    expect(retS4?.status).toBe("skipped");
    expect(retS4?.skippedReason).toBe("returned_after_day7");
  });

  test("attemptStageClaim never duplicates existing held rows, same-tick dedup creates held S4, and unresolved holds rotate nextAttemptAt", async () => {
    const t = convexTest(schema, modules);
    const fetchSpy = mockResendOk();
    const s0DupUser = await findUserIdForCohort("treatment", "user_s0_held_patch");
    const sameTickUser = await findUserIdForCohort("treatment", "user_same_tick_s3_s4");
    const rotatingUser = await findUserIdForCohort("treatment", "user_hold_rotate");

    await t.run(async (ctx) => {
      // 1. Existing held S0 row patched in-place by claimAndScheduleS0 (no duplicate row)
      await ctx.db.insert("users", {
        userId: s0DupUser,
        email: "s0dup@worldmonitor-qa.io",
        normalizedEmail: "s0dup@worldmonitor-qa.io",
        firstSeenAt: T0,
        lastSeenAt: T0,
      });
      await ctx.db.insert("lifecycleEnrollments", {
        userId: s0DupUser,
        cohort: "treatment",
        enrolledAt: T0,
        emailVerifiedAt: T0,
        verifiedEmail: "s0dup@worldmonitor-qa.io",
      });
      await ctx.db.insert("lifecycleEmails", {
        userId: s0DupUser,
        stage: "s0",
        status: "held",
        claimedAt: T0,
        expiresAt: T0 + 6 * HOUR_MS,
        nextAttemptAt: T0 + 15 * 60_000,
        skippedReason: "email_unverified",
      });

      // 2. Unverified held row whose nextAttemptAt must rotate forward on re-deferral
      await ctx.db.insert("users", {
        userId: rotatingUser,
        email: "rotate@worldmonitor-qa.io",
        normalizedEmail: "rotate@worldmonitor-qa.io",
        firstSeenAt: T0,
        lastSeenAt: T0,
      });
      await ctx.db.insert("lifecycleEnrollments", {
        userId: rotatingUser,
        cohort: "treatment",
        enrolledAt: T0,
        // unverified -> stays held
      });
      await ctx.db.insert("lifecycleEmails", {
        userId: rotatingUser,
        stage: "s1",
        status: "held",
        claimedAt: T0 + 25 * HOUR_MS,
        expiresAt: T0 + 72 * HOUR_MS,
        nextAttemptAt: T0 + 25 * HOUR_MS,
        skippedReason: "email_unverified",
      });

      // 3. Same-tick S3 (held) + S4 (due on day 14): claiming S3 must hold S4 instead of losing it past the cursor
      await ctx.db.insert("users", {
        userId: sameTickUser,
        email: "sametick@worldmonitor-qa.io",
        normalizedEmail: "sametick@worldmonitor-qa.io",
        firstSeenAt: T0,
        lastSeenAt: T0,
      });
      await ctx.db.insert("lifecycleEnrollments", {
        userId: sameTickUser,
        cohort: "treatment",
        enrolledAt: T0,
        emailVerifiedAt: T0,
        verifiedEmail: "sametick@worldmonitor-qa.io",
      });
      await ctx.db.insert("digestTrials", {
        userId: sameTickUser,
        startedAt: T0 + 7 * DAY_MS,
        endsAt: T0 + 14 * DAY_MS,
        source: "d0",
      });
      await ctx.db.insert("followedCountries", {
        userId: sameTickUser,
        country: "UA",
        addedAt: T0,
      });
      await ctx.db.insert("intelHistory", {
        domain: "conflict",
        resource: "acled",
        country: "UA",
        title: "Day 14 corridor update",
        occurredAt: T0 + 13 * DAY_MS,
        ingestedAt: T0 + 13 * DAY_MS,
        runId: "r_st",
        dedupeKey: "dk_st_1",
        embedding: new Array(512).fill(0),
      });
    });

    // claimAndScheduleS0 patches existing held S0 row in place -> exactly 1 row
    vi.setSystemTime(T0 + 2 * 60_000);
    const s0Claim = await t.mutation(internal.lifecycle.scan.claimAndScheduleS0, {
      userId: s0DupUser,
    });
    expect(s0Claim).toEqual({ claimed: true });
    const s0Rows = await t.run((ctx) =>
      ctx.db
        .query("lifecycleEmails")
        .withIndex("by_userId_stage", (q) => q.eq("userId", s0DupUser).eq("stage", "s0"))
        .collect(),
    );
    expect(s0Rows).toHaveLength(1);
    expect(s0Rows[0]!.status).toBe("claimed");
    await t.finishAllScheduledFunctions(() => vi.advanceTimersByTime(5_000));

    // Held row rotation: at T0 + 26h, rotatingUser stays held with nextAttemptAt bumped > now
    const rotateCheckAt = T0 + 26 * HOUR_MS;
    vi.setSystemTime(rotateCheckAt);
    await t.mutation(internal.lifecycle.scan.scanLifecycleEmails, {});
    const rotated = await t.run((ctx) =>
      ctx.db
        .query("lifecycleEmails")
        .withIndex("by_userId_stage", (q) => q.eq("userId", rotatingUser).eq("stage", "s1"))
        .first(),
    );
    expect(rotated?.status).toBe("held");
    expect(rotated?.nextAttemptAt).toBeGreaterThan(rotateCheckAt);

    // Day 14 + 1h: both S3 and S4 are due for sameTickUser -> S3 claims, S4 is durably held (not lost!)
    vi.setSystemTime(T0 + 14 * DAY_MS + HOUR_MS);
    await t.mutation(internal.lifecycle.scan.scanLifecycleEmails, {});
    await t.finishAllScheduledFunctions(() => vi.advanceTimersByTime(5_000));
    const sameTickS4 = await t.run((ctx) =>
      ctx.db
        .query("lifecycleEmails")
        .withIndex("by_userId_stage", (q) => q.eq("userId", sameTickUser).eq("stage", "s4"))
        .first(),
    );
    expect(sameTickS4?.status).toBe("held");
    expect(sameTickS4?.skippedReason).toBe("daily_cap");

    // 25h later -> held S4 sends even though the S4 cursor already advanced!
    vi.setSystemTime(T0 + 15 * DAY_MS + 2 * HOUR_MS);
    await t.mutation(internal.lifecycle.scan.scanLifecycleEmails, {});
    await t.finishAllScheduledFunctions(() => vi.advanceTimersByTime(5_000));
    expect(stagesSent(fetchSpy)).toContain("s3");
    expect(stagesSent(fetchSpy)).toContain("s4");
  });

  test("preserves hold backoff during fresh scans, protects in-flight leases from abandon, blocks same-tick second stage on retry, and advances past same-ms ties", async () => {
    const t = convexTest(schema, modules);
    mockResendOk();
    const backoffUser = await findUserIdForCohort("treatment", "user_backoff_guard");
    const leaseUser = await findUserIdForCohort("treatment", "user_lease_guard");
    const retryUser = await findUserIdForCohort("treatment", "user_retry_same_tick");

    const futureNextAttempt = T0 + 50 * HOUR_MS + 10 * 60_000;
    await t.run(async (ctx) => {
      // 1. Fresh-stage hold backoff: held S1 with future nextAttemptAt must not be overwritten by fresh S1 scan
      await ctx.db.insert("users", {
        userId: backoffUser,
        email: "backoff@worldmonitor-qa.io",
        normalizedEmail: "backoff@worldmonitor-qa.io",
        firstSeenAt: T0,
        lastSeenAt: T0,
      });
      await ctx.db.insert("lifecycleEnrollments", {
        userId: backoffUser,
        cohort: "treatment",
        enrolledAt: T0,
        emailVerifiedAt: T0,
        verifiedEmail: "backoff@worldmonitor-qa.io",
      });
      await ctx.db.insert("lifecycleEmails", {
        userId: backoffUser,
        stage: "s1",
        status: "held",
        claimedAt: T0 + 49 * HOUR_MS,
        expiresAt: T0 + 120 * HOUR_MS,
        nextAttemptAt: futureNextAttempt,
        skippedReason: "daily_cap",
      });

      // 2. Active lease past 6h claimedAt: must NOT be abandoned while attemptAt < 20m old
      await ctx.db.insert("lifecycleEmails", {
        userId: leaseUser,
        stage: "s0",
        status: "claimed",
        claimedAt: T0 + 50 * HOUR_MS - 6 * HOUR_MS - 5 * 60_000,
        attemptAt: T0 + 50 * HOUR_MS - 5 * 60_000,
        nextAttemptAt: T0 + 50 * HOUR_MS + 15 * 60_000,
        idempotencyKey: `lifecycle/${leaseUser}/s0`,
      });

      // 3. Retried claim in dueClaims blocks a second stage (held S1) for the same user in the same tick
      await ctx.db.insert("users", {
        userId: retryUser,
        email: "retry@worldmonitor-qa.io",
        normalizedEmail: "retry@worldmonitor-qa.io",
        firstSeenAt: T0,
        lastSeenAt: T0,
      });
      await ctx.db.insert("lifecycleEnrollments", {
        userId: retryUser,
        cohort: "treatment",
        enrolledAt: T0,
        emailVerifiedAt: T0,
        verifiedEmail: "retry@worldmonitor-qa.io",
      });
      await ctx.db.insert("lifecycleEmails", {
        userId: retryUser,
        stage: "s0",
        status: "claimed",
        claimedAt: T0 + 49 * HOUR_MS,
        attemptAt: T0 + 49 * HOUR_MS,
        nextAttemptAt: T0 + 49 * HOUR_MS + 20 * 60_000,
        idempotencyKey: `lifecycle/${retryUser}/s0`,
      });
      await ctx.db.insert("lifecycleEmails", {
        userId: retryUser,
        stage: "s1",
        status: "held",
        claimedAt: T0 + 49 * HOUR_MS,
        expiresAt: T0 + 120 * HOUR_MS,
        nextAttemptAt: T0 + 49 * HOUR_MS,
        skippedReason: "daily_cap",
      });

      // 4. 45 users tied at the exact same millisecond (> SCAN_BATCH=40)
      for (let i = 0; i < 45; i += 1) {
        await ctx.db.insert("users", {
          userId: `tied_u_${i}`,
          email: `tied_${i}@worldmonitor-qa.io`,
          normalizedEmail: `tied_${i}@worldmonitor-qa.io`,
          firstSeenAt: T0,
          lastSeenAt: T0,
        });
      }
    });

    vi.setSystemTime(T0 + 50 * HOUR_MS);
    const scanRes = await t.mutation(internal.lifecycle.scan.scanLifecycleEmails, {});
    expect(scanRes.retried).toBe(1);

    const [backoffRow, leaseRow, retryS1Row, s1CursorRow] = await t.run((ctx) =>
      Promise.all([
        ctx.db
          .query("lifecycleEmails")
          .withIndex("by_userId_stage", (q) => q.eq("userId", backoffUser).eq("stage", "s1"))
          .first(),
        ctx.db
          .query("lifecycleEmails")
          .withIndex("by_userId_stage", (q) => q.eq("userId", leaseUser).eq("stage", "s0"))
          .first(),
        ctx.db
          .query("lifecycleEmails")
          .withIndex("by_userId_stage", (q) => q.eq("userId", retryUser).eq("stage", "s1"))
          .first(),
        ctx.db
          .query("counters")
          .withIndex("by_name", (q) => q.eq("name", "lifecycle_scan_s1_cursor"))
          .unique(),
      ]),
    );
    expect(backoffRow?.status).toBe("held");
    expect(backoffRow?.nextAttemptAt).toBe(futureNextAttempt);
    expect(leaseRow?.status).toBe("claimed");
    expect(retryS1Row?.status).toBe("held");
    expect(retryS1Row?.nextAttemptAt).toBeGreaterThan(T0 + 50 * HOUR_MS);
    expect(s1CursorRow?.value).toBeGreaterThan(T0);

    // Late markLifecycleSent succeeds even if a row was concurrently marked abandoned
    await t.run(async (ctx) => {
      await ctx.db.patch(leaseRow!._id, { status: "abandoned", skippedReason: "retry_window_expired" });
    });
    const marked = await t.mutation(internal.lifecycle.send.markLifecycleSent, {
      userId: leaseUser,
      stage: "s0",
    });
    expect(marked).toBe(true);
    const sentRow = await t.run((ctx) => ctx.db.get(leaseRow!._id));
    expect(sentRow?.status).toBe("sent");
    expect(sentRow?.sentAt).toBeDefined();

    await t.finishAllScheduledFunctions(() => vi.advanceTimersByTime(5_000));
  });

  test("S1 sends country-watch setup copy instead of start-digest-trial CTA when recipient has an expired comp or lapsed Pro history", async () => {
    const t = convexTest(schema, modules);
    const fetchSpy = mockResendOk("re_s1_lapsed_comp");
    const lapsedCompUser = await findUserIdForCohort("treatment", "user_s1_lapsed_comp");

    await t.run(async (ctx) => {
      await ctx.db.insert("users", {
        userId: lapsedCompUser,
        email: "lapsed-comp@worldmonitor-qa.io",
        normalizedEmail: "lapsed-comp@worldmonitor-qa.io",
        firstSeenAt: T0,
        lastSeenAt: T0,
      });
      await ctx.db.insert("lifecycleEnrollments", {
        userId: lapsedCompUser,
        cohort: "treatment",
        enrolledAt: T0,
        emailVerifiedAt: T0,
        verifiedEmail: "lapsed-comp@worldmonitor-qa.io",
      });
      await ctx.db.insert("entitlements", {
        userId: lapsedCompUser,
        planKey: "free",
        features: {
          tier: 0,
          maxDashboards: 1,
          apiAccess: false,
          apiRateLimit: 0,
          prioritySupport: false,
          exportFormats: [],
        },
        validUntil: T0 + 365 * DAY_MS,
        compUntil: T0 + DAY_MS, // 1-day comp that expires before 60h S1 send
        updatedAt: T0,
      });
    });

    vi.setSystemTime(T0 + 60 * HOUR_MS);
    await t.mutation(internal.lifecycle.scan.scanLifecycleEmails, {});
    await t.finishAllScheduledFunctions(() => vi.advanceTimersByTime(5_000));
    expect(stagesSent(fetchSpy)).toEqual(["s1"]);

    const sentBody = JSON.parse(String(fetchSpy.mock.calls[0]?.[1]?.body ?? "{}")) as {
      html?: string;
      text?: string;
    };
    expect(sentBody.html).toContain("/dashboard?settings=notifications");
    expect(sentBody.html).not.toContain("action=start-digest-trial");
    expect(sentBody.text).not.toContain("action=start-digest-trial");

    // Stored S1 trial-offer payload is abandoned (never sent stale) if recipient becomes trial-ineligible before retry
    const retryStaleUser = await findUserIdForCohort("treatment", "user_s1_stale_retry");
    await t.run(async (ctx) => {
      await ctx.db.insert("users", {
        userId: retryStaleUser,
        email: "stale-s1@worldmonitor-qa.io",
        normalizedEmail: "stale-s1@worldmonitor-qa.io",
        firstSeenAt: T0,
        lastSeenAt: T0,
      });
      await ctx.db.insert("lifecycleEnrollments", {
        userId: retryStaleUser,
        cohort: "treatment",
        enrolledAt: T0,
        emailVerifiedAt: T0,
        verifiedEmail: "stale-s1@worldmonitor-qa.io",
      });
      await ctx.db.insert("lifecycleEmails", {
        userId: retryStaleUser,
        stage: "s1",
        status: "claimed",
        claimedAt: T0 + 59 * HOUR_MS,
        attemptAt: T0 + 59 * HOUR_MS,
        nextAttemptAt: T0 + 60 * HOUR_MS,
        idempotencyKey: `lifecycle/${retryStaleUser}/s1`,
        payload: {
          to: "stale-s1@worldmonitor-qa.io",
          subject: "Still exploring WorldMonitor? Try the daily Pro brief free for 7 days",
          html: '<a href="https://www.worldmonitor.app/dashboard?action=start-digest-trial&utm_content=s1">Start 7-day free trial</a>',
          text: "https://www.worldmonitor.app/dashboard?action=start-digest-trial&utm_content=s1",
          unsubscribeUrl: null,
        },
      });
      // Another checkout records a customer row on the recipient's email before retry
      await ctx.db.insert("customers", {
        userId: "other_checkout_account",
        dodoCustomerId: "cus_shared_email",
        email: "stale-s1@worldmonitor-qa.io",
        normalizedEmail: "stale-s1@worldmonitor-qa.io",
        createdAt: T0 + 59 * HOUR_MS + 60_000,
        updatedAt: T0 + 59 * HOUR_MS + 60_000,
      });
    });

    fetchSpy.mockClear();
    const retryOutcome = await t.action(internal.lifecycle.send.sendLifecycleEmail, {
      userId: retryStaleUser,
      stage: "s1",
    });
    expect(retryOutcome).toEqual({ sent: false, reason: "trial_ineligible" });
    expect(fetchSpy).not.toHaveBeenCalled();

    const abandonedRow = await t.run((ctx) =>
      ctx.db
        .query("lifecycleEmails")
        .withIndex("by_userId_stage", (q) => q.eq("userId", retryStaleUser).eq("stage", "s1"))
        .first(),
    );
    expect(abandonedRow?.status).toBe("abandoned");
    expect(abandonedRow?.skippedReason).toBe("trial_ineligible");
  });
});

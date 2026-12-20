import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import schema from "../schema";
import { api } from "../_generated/api";
import {
  assignLifecycleCohort,
  D0_SESSION_WINDOW_MS,
  isLifecycleSendingEnabled,
  LIFECYCLE_EMAILS_ENABLED_ENV,
  LIFECYCLE_HARD_FLOOR_MS,
} from "../lifecycle/enrollment";

const modules = import.meta.glob("../**/*.ts");

const POST_LAUNCH_NOW = Date.parse("2026-12-10T12:00:00Z");
const PRE_LAUNCH_NOW = Date.parse("2026-12-04T21:44:59Z");

async function findUserIdForCohort(target: "treatment" | "holdout", prefix: string): Promise<string> {
  for (let i = 0; i < 500; i++) {
    const candidate = `${prefix}_${i}`;
    if ((await assignLifecycleCohort(candidate)) === target) return candidate;
  }
  throw new Error(`could not find ${target} userId`);
}

describe("signup lifecycle enrollment, holdout, and D0 state (#11549)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(POST_LAUNCH_NOW);
    vi.stubEnv(LIFECYCLE_EMAILS_ENABLED_ENV, "true");
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  test("rollout gate stays off unless enabled AND past the 2026-12-04T21:45:00Z hard floor", () => {
    expect(LIFECYCLE_HARD_FLOOR_MS).toBe(Date.parse("2026-12-04T21:45:00Z"));
    expect(isLifecycleSendingEnabled(POST_LAUNCH_NOW)).toBe(true);
    expect(isLifecycleSendingEnabled(LIFECYCLE_HARD_FLOOR_MS)).toBe(true);
    expect(isLifecycleSendingEnabled(PRE_LAUNCH_NOW)).toBe(false);

    vi.stubEnv("LIFECYCLE_LAUNCH_CUTOFF_MS", String(Date.parse("2026-11-01T00:00:00Z")));
    expect(isLifecycleSendingEnabled(PRE_LAUNCH_NOW)).toBe(false);

    vi.stubEnv("LIFECYCLE_LAUNCH_CUTOFF_MS", String(Date.parse("2026-12-20T00:00:00Z")));
    expect(isLifecycleSendingEnabled(POST_LAUNCH_NOW)).toBe(false);
    expect(isLifecycleSendingEnabled(Date.parse("2026-12-20T00:00:00Z"))).toBe(true);

    vi.stubEnv("LIFECYCLE_LAUNCH_CUTOFF_MS", undefined);
    vi.stubEnv(LIFECYCLE_EMAILS_ENABLED_ENV, "false");
    expect(isLifecycleSendingEnabled(POST_LAUNCH_NOW)).toBe(false);
    vi.stubEnv(LIFECYCLE_EMAILS_ENABLED_ENV, undefined);
    expect(isLifecycleSendingEnabled(POST_LAUNCH_NOW)).toBe(false);
  });

  test("cohort assignment is deterministic per userId and holds out ~20% of accounts", async () => {
    let holdoutCount = 0;
    const sampleSize = 1000;
    for (let i = 0; i < sampleSize; i++) {
      const userId = `user_cohort_sample_${i}`;
      const first = await assignLifecycleCohort(userId);
      const second = await assignLifecycleCohort(userId);
      expect(second).toBe(first);
      if (first === "holdout") holdoutCount += 1;
    }
    expect(holdoutCount).toBeGreaterThanOrEqual(150);
    expect(holdoutCount).toBeLessThanOrEqual(250);
  });

  test("ensureRecord insert synchronously enrolls treatment account, stamps emailVerifiedAt, and makes the D0 follow prompt eligible immediately", async () => {
    const t = convexTest(schema, modules);
    const treatmentUserId = await findUserIdForCohort("treatment", "user_treat");
    const authed = t.withIdentity({
      subject: treatmentUserId,
      tokenIdentifier: `clerk|${treatmentUserId}`,
      email: "treat@worldmonitor.test",
      emailVerified: true,
    });

    const insertRes = await authed.mutation(api.users.ensureRecord, {
      localeTag: "en-US",
      localePrimary: "en",
    });
    expect(insertRes).toEqual({ ok: true, action: "inserted" });

    const enrollment = await t.run((ctx) =>
      ctx.db
        .query("lifecycleEnrollments")
        .withIndex("by_userId", (q) => q.eq("userId", treatmentUserId))
        .first(),
    );
    expect(enrollment).not.toBeNull();
    expect(enrollment?.cohort).toBe("treatment");
    expect(enrollment?.enrolledAt).toBe(POST_LAUNCH_NOW);
    expect(enrollment?.emailVerifiedAt).toBe(POST_LAUNCH_NOW);

    const d0State = await authed.query(api.lifecycle.enrollment.getD0LifecycleState, {});
    expect(d0State).toEqual({
      followPromptEligible: true,
      cohort: "treatment",
      d0ShownAt: null,
      d0Action: null,
      followedCountries: [],
      followedBeats: [],
      emailVerified: true,
    });
    // Bundles from before this field open a trial offer on `eligible`. It must
    // stay absent, because the server refuses a Day-0 trial.
    expect(d0State).not.toHaveProperty("eligible");
    await expect(
      authed.mutation(api.digestTrials.startDigestTrial, { source: "d0" }),
    ).rejects.toThrow(/TRIAL_DAY0_DEFERRED/);

    // Repeat ensureRecord inside the 5-minute window remains read-only (no OCC writes)
    vi.setSystemTime(POST_LAUNCH_NOW + 30_000);
    const repeatRes = await authed.mutation(api.users.ensureRecord, {
      localeTag: "en-US",
      localePrimary: "en",
    });
    expect(repeatRes).toEqual({ ok: true, action: "unchanged" });

    // Marking D0 shown ends eligibility; action records trial_started and preserves it across dismiss
    const shownRes = await authed.mutation(api.lifecycle.enrollment.markD0Shown, {});
    expect(shownRes).toEqual({ ok: true, d0ShownAt: POST_LAUNCH_NOW + 30_000 });
    expect((await authed.query(api.lifecycle.enrollment.getD0LifecycleState, {})).followPromptEligible).toBe(false);

    await authed.mutation(api.lifecycle.enrollment.markD0Action, { action: "trial_started" });
    await authed.mutation(api.lifecycle.enrollment.markD0Action, { action: "dismissed" });
    const afterActions = await t.run((ctx) =>
      ctx.db
        .query("lifecycleEnrollments")
        .withIndex("by_userId", (q) => q.eq("userId", treatmentUserId))
        .first(),
    );
    expect(afterActions?.d0Action).toBe("trial_started");
    expect(afterActions?.d0DismissedAt).toBe(POST_LAUNCH_NOW + 30_000);
  });

  test("beat_followed is recorded as its own D0 action and trial_started still wins", async () => {
    const t = convexTest(schema, modules);
    const userId = await findUserIdForCohort("treatment", "user_beat_d0");
    const authed = t.withIdentity({
      subject: userId,
      tokenIdentifier: `clerk|${userId}`,
      email: "beat@worldmonitor.test",
      emailVerified: true,
    });
    await authed.mutation(api.users.ensureRecord, { localeTag: "en-US", localePrimary: "en" });
    await authed.mutation(api.lifecycle.enrollment.markD0Shown, {});

    const readAction = async () =>
      (await t.run((ctx) =>
        ctx.db
          .query("lifecycleEnrollments")
          .withIndex("by_userId", (q) => q.eq("userId", userId))
          .first(),
      ))?.d0Action;

    await authed.mutation(api.lifecycle.enrollment.markD0Action, { action: "beat_followed" });
    expect(await readAction()).toBe("beat_followed");
    await authed.mutation(api.lifecycle.enrollment.markD0Action, { action: "dismissed" });
    expect(await readAction()).toBe("beat_followed");
    await authed.mutation(api.lifecycle.enrollment.markD0Action, { action: "trial_started" });
    expect(await readAction()).toBe("trial_started");
  });

  test("holdout accounts are persisted as holdout and never eligible for D0", async () => {
    const t = convexTest(schema, modules);
    const holdoutUserId = await findUserIdForCohort("holdout", "user_hold");
    const authed = t.withIdentity({
      subject: holdoutUserId,
      tokenIdentifier: `clerk|${holdoutUserId}`,
      email: "hold@worldmonitor.test",
      emailVerified: true,
    });

    await authed.mutation(api.users.ensureRecord, {
      localeTag: "en-US",
      localePrimary: "en",
    });

    const enrollment = await t.run((ctx) =>
      ctx.db
        .query("lifecycleEnrollments")
        .withIndex("by_userId", (q) => q.eq("userId", holdoutUserId))
        .first(),
    );
    expect(enrollment?.cohort).toBe("holdout");

    const d0State = await authed.query(api.lifecycle.enrollment.getD0LifecycleState, {});
    expect(d0State.followPromptEligible).toBe(false);
    expect(d0State.cohort).toBe("holdout");

    // Same account, same moment: only the cohort keeps the prompt closed.
    await t.run((ctx) => ctx.db.patch(enrollment!._id, { cohort: "treatment" }));
    expect(
      (await authed.query(api.lifecycle.enrollment.getD0LifecycleState, {})).followPromptEligible,
    ).toBe(true);
  });

  test("the D0 follow prompt reports existing follows, and closes after the first day or once the account has Pro", async () => {
    const t = convexTest(schema, modules);
    const userId = await findUserIdForCohort("treatment", "user_d0_window");
    const authed = t.withIdentity({
      subject: userId,
      tokenIdentifier: `clerk|${userId}`,
      email: "window@worldmonitor.test",
      emailVerified: true,
    });
    await authed.mutation(api.users.ensureRecord, { localeTag: "en-US", localePrimary: "en" });
    await t.run(async (ctx) => {
      await ctx.db.insert("followedCountries", { userId, country: "JP", addedAt: POST_LAUNCH_NOW });
      await ctx.db.insert("followedBeats", { userId, beats: ["shipping"], updatedAt: POST_LAUNCH_NOW });
    });
    const read = () => authed.query(api.lifecycle.enrollment.getD0LifecycleState, {});

    vi.setSystemTime(POST_LAUNCH_NOW + D0_SESSION_WINDOW_MS);
    expect(await read()).toMatchObject({
      followPromptEligible: true,
      followedCountries: ["JP"],
      followedBeats: ["shipping"],
    });

    vi.setSystemTime(POST_LAUNCH_NOW + D0_SESSION_WINDOW_MS + 1);
    expect((await read()).followPromptEligible).toBe(false);

    vi.setSystemTime(POST_LAUNCH_NOW + 60_000);
    expect((await read()).followPromptEligible).toBe(true);
    await t.run((ctx) =>
      ctx.db.insert("customers", {
        userId,
        email: "window@worldmonitor.test",
        normalizedEmail: "window@worldmonitor.test",
        createdAt: POST_LAUNCH_NOW,
        updatedAt: POST_LAUNCH_NOW,
      }),
    );
    expect((await read()).followPromptEligible).toBe(false);
  });

  test("country_followed is recorded with the shown and dismissed times and survives a later dismiss", async () => {
    const t = convexTest(schema, modules);
    const userId = await findUserIdForCohort("treatment", "user_country_d0");
    const authed = t.withIdentity({
      subject: userId,
      tokenIdentifier: `clerk|${userId}`,
      email: "country@worldmonitor.test",
      emailVerified: true,
    });
    await authed.mutation(api.users.ensureRecord, { localeTag: "en-US", localePrimary: "en" });
    await authed.mutation(api.lifecycle.enrollment.markD0Shown, {});
    vi.setSystemTime(POST_LAUNCH_NOW + 5_000);
    await authed.mutation(api.lifecycle.enrollment.markD0Action, { action: "country_followed" });
    vi.setSystemTime(POST_LAUNCH_NOW + 9_000);
    await authed.mutation(api.lifecycle.enrollment.markD0Action, { action: "dismissed" });
    const row = await t.run((ctx) =>
      ctx.db
        .query("lifecycleEnrollments")
        .withIndex("by_userId", (q) => q.eq("userId", userId))
        .first(),
    );
    expect(row).toMatchObject({
      d0ShownAt: POST_LAUNCH_NOW,
      d0Action: "country_followed",
      d0DismissedAt: POST_LAUNCH_NOW + 9_000,
    });
  });

  test("when rollout gate is off or before launch floor, ensureRecord creates no enrollment and D0 is ineligible", async () => {
    const t = convexTest(schema, modules);
    const treatmentUserId = await findUserIdForCohort("treatment", "user_gated");
    const authed = t.withIdentity({
      subject: treatmentUserId,
      tokenIdentifier: `clerk|${treatmentUserId}`,
      email: "gated@worldmonitor.test",
      emailVerified: true,
    });

    vi.stubEnv(LIFECYCLE_EMAILS_ENABLED_ENV, "false");
    await authed.mutation(api.users.ensureRecord, {
      localeTag: "en-US",
      localePrimary: "en",
    });

    const enrollment = await t.run((ctx) =>
      ctx.db
        .query("lifecycleEnrollments")
        .withIndex("by_userId", (q) => q.eq("userId", treatmentUserId))
        .first(),
    );
    expect(enrollment).toBeNull();

    const d0State = await authed.query(api.lifecycle.enrollment.getD0LifecycleState, {});
    expect(d0State.followPromptEligible).toBe(false);
  });

  test("unverified signup leaves emailVerifiedAt unset; deleting account is write-fenced", async () => {
    const t = convexTest(schema, modules);
    const treatmentUserId = await findUserIdForCohort("treatment", "user_unverified");
    const authed = t.withIdentity({
      subject: treatmentUserId,
      tokenIdentifier: `clerk|${treatmentUserId}`,
      email: "unverified@worldmonitor.test",
      emailVerified: false,
    });

    await authed.mutation(api.users.ensureRecord, {
      localeTag: "en-US",
      localePrimary: "en",
    });

    const enrollment = await t.run((ctx) =>
      ctx.db
        .query("lifecycleEnrollments")
        .withIndex("by_userId", (q) => q.eq("userId", treatmentUserId))
        .first(),
    );
    expect(enrollment?.emailVerifiedAt).toBeUndefined();

    // Start account deletion -> D0 query returns ineligible and D0 mutations are write-fenced
    await t.run(async (ctx) => {
      await ctx.db.insert("accountDeletions", {
        userId: treatmentUserId,
        userIdHash: "b".repeat(64),
        source: "self",
        status: "pending",
        step: "personal",
        startedAt: POST_LAUNCH_NOW,
        updatedAt: POST_LAUNCH_NOW,
      });
    });

    expect((await authed.query(api.lifecycle.enrollment.getD0LifecycleState, {})).followPromptEligible).toBe(false);
    await expect(authed.mutation(api.lifecycle.enrollment.markD0Shown, {})).rejects.toThrow();
    await expect(
      authed.mutation(api.lifecycle.enrollment.markD0Action, { action: "country_followed" }),
    ).rejects.toThrow();
  });

  test("late email verification backfills verifiedEmail/emailVerifiedAt and changing to an unverified address clears the old stamp", async () => {
    const t = convexTest(schema, modules);
    const userId = await findUserIdForCohort("treatment", "user_late_verify");

    // 1. Signup while unverified
    const unverifiedAuthed = t.withIdentity({
      subject: userId,
      tokenIdentifier: `clerk|${userId}`,
      email: "late@worldmonitor-qa.io",
      emailVerified: false,
    });
    await unverifiedAuthed.mutation(api.users.ensureRecord, {
      localeTag: "en-US",
      localePrimary: "en",
    });

    let enrollment = await t.run((ctx) =>
      ctx.db
        .query("lifecycleEnrollments")
        .withIndex("by_userId", (q) => q.eq("userId", userId))
        .first(),
    );
    expect(enrollment?.emailVerifiedAt).toBeUndefined();
    expect(enrollment?.verifiedEmail).toBeUndefined();

    // 2. User verifies email later within the 5-minute debounce window -> backfilled
    vi.setSystemTime(POST_LAUNCH_NOW + 60_000);
    const verifiedAuthed = t.withIdentity({
      subject: userId,
      tokenIdentifier: `clerk|${userId}`,
      email: "Late@WorldMonitor-QA.io",
      emailVerified: true,
    });
    await verifiedAuthed.mutation(api.users.ensureRecord, {
      localeTag: "en-US",
      localePrimary: "en",
    });

    enrollment = await t.run((ctx) =>
      ctx.db
        .query("lifecycleEnrollments")
        .withIndex("by_userId", (q) => q.eq("userId", userId))
        .first(),
    );
    expect(enrollment?.emailVerifiedAt).toBe(POST_LAUNCH_NOW + 60_000);
    expect(enrollment?.verifiedEmail).toBe("late@worldmonitor-qa.io");

    // 3. Revoking emailVerified on the SAME email clears the verification stamp too
    vi.setSystemTime(POST_LAUNCH_NOW + 90_000);
    const sameEmailUnverified = t.withIdentity({
      subject: userId,
      tokenIdentifier: `clerk|${userId}`,
      email: "late@worldmonitor-qa.io",
      emailVerified: false,
    });
    await sameEmailUnverified.mutation(api.users.ensureRecord, {
      localeTag: "en-US",
      localePrimary: "en",
    });

    enrollment = await t.run((ctx) =>
      ctx.db
        .query("lifecycleEnrollments")
        .withIndex("by_userId", (q) => q.eq("userId", userId))
        .first(),
    );
    expect(enrollment?.emailVerifiedAt).toBeUndefined();
    expect(enrollment?.verifiedEmail).toBeUndefined();

    // 4. Re-verify then change Clerk email to a new unverified address -> old verification stamp is cleared
    vi.setSystemTime(POST_LAUNCH_NOW + 100_000);
    await verifiedAuthed.mutation(api.users.ensureRecord, {
      localeTag: "en-US",
      localePrimary: "en",
    });
    vi.setSystemTime(POST_LAUNCH_NOW + 120_000);
    const changedUnverified = t.withIdentity({
      subject: userId,
      tokenIdentifier: `clerk|${userId}`,
      email: "new-unverified@worldmonitor-qa.io",
      emailVerified: false,
    });
    await changedUnverified.mutation(api.users.ensureRecord, {
      localeTag: "en-US",
      localePrimary: "en",
    });

    enrollment = await t.run((ctx) =>
      ctx.db
        .query("lifecycleEnrollments")
        .withIndex("by_userId", (q) => q.eq("userId", userId))
        .first(),
    );
    expect(enrollment?.emailVerifiedAt).toBeUndefined();
    expect(enrollment?.verifiedEmail).toBeUndefined();
  });

  test("ensureRecord preserves webhook-verified emailVerifiedAt when JWT omits email_verified, but clears on email change or explicit false", async () => {
    const t = convexTest(schema, modules);
    const userId = await findUserIdForCohort("treatment", "user_omitted_claim");

    // 1. Clerk user.created webhook enrolls user with verified email
    const { internal } = await import("../_generated/api");
    await t.mutation(internal.users.syncFromClerkWebhook, {
      userId,
      email: "Verified@WorldMonitor-QA.io",
      emailVerified: true,
      createdAt: POST_LAUNCH_NOW,
      eventTimestampMs: POST_LAUNCH_NOW,
      eventType: "user.created",
    });

    const getEnrollment = () =>
      t.run((ctx) =>
        ctx.db
          .query("lifecycleEnrollments")
          .withIndex("by_userId", (q) => q.eq("userId", userId))
          .first(),
      );

    expect((await getEnrollment())?.emailVerifiedAt).toBe(POST_LAUNCH_NOW);
    expect((await getEnrollment())?.verifiedEmail).toBe("verified@worldmonitor-qa.io");

    // 2. Browser ensureRecord with JWT missing `email_verified` (`undefined`) for same email ->
    //    MUST preserve webhook-verified stamp AND getD0LifecycleState falls back to verified
    vi.setSystemTime(POST_LAUNCH_NOW + 60_000);
    const omittedClaimSameEmail = t.withIdentity({
      subject: userId,
      tokenIdentifier: `clerk|${userId}`,
      email: "verified@worldmonitor-qa.io",
    });
    await omittedClaimSameEmail.mutation(api.users.ensureRecord, {
      localeTag: "en-US",
      localePrimary: "en",
    });

    expect((await getEnrollment())?.emailVerifiedAt).toBe(POST_LAUNCH_NOW);
    expect((await getEnrollment())?.verifiedEmail).toBe("verified@worldmonitor-qa.io");

    const d0WithOmitted = await omittedClaimSameEmail.query(
      api.lifecycle.enrollment.getD0LifecycleState,
      {},
    );
    expect(d0WithOmitted.followPromptEligible).toBe(true);
    expect(d0WithOmitted.emailVerified).toBe(true);

    // 3. Explicit `emailVerified: false` still fails closed on D0 state and clears stamp
    const explicitFalse = t.withIdentity({
      subject: userId,
      tokenIdentifier: `clerk|${userId}`,
      email: "verified@worldmonitor-qa.io",
      emailVerified: false,
    });
    const d0WithFalse = await explicitFalse.query(
      api.lifecycle.enrollment.getD0LifecycleState,
      {},
    );
    expect(d0WithFalse.emailVerified).toBe(false);

    // 4. Omitted claim on a DIFFERENT email clears the stale verification stamp (fail closed)
    vi.setSystemTime(POST_LAUNCH_NOW + 120_000);
    const omittedClaimNewEmail = t.withIdentity({
      subject: userId,
      tokenIdentifier: `clerk|${userId}`,
      email: "changed@worldmonitor-qa.io",
    });
    const d0WithChangedEmail = await omittedClaimNewEmail.query(
      api.lifecycle.enrollment.getD0LifecycleState,
      {},
    );
    expect(d0WithChangedEmail.emailVerified).toBe(false);

    await omittedClaimNewEmail.mutation(api.users.ensureRecord, {
      localeTag: "en-US",
      localePrimary: "en",
    });
    expect((await getEnrollment())?.emailVerifiedAt).toBeUndefined();
    expect((await getEnrollment())?.verifiedEmail).toBeUndefined();
  });

  test("enrollNewAccountIfEligible refuses to insert while account deletion is active", async () => {
    const t = convexTest(schema, modules);
    const userId = await findUserIdForCohort("treatment", "user_deleting_enroll");
    await t.run(async (ctx) => {
      await ctx.db.insert("accountDeletions", {
        userId,
        userIdHash: "e".repeat(64),
        source: "self",
        status: "pending",
        step: "personal",
        startedAt: POST_LAUNCH_NOW,
        updatedAt: POST_LAUNCH_NOW,
      });
    });

    const { enrollNewAccountIfEligible } = await import("../lifecycle/enrollment");
    const result = await t.run((ctx) =>
      enrollNewAccountIfEligible(ctx, {
        userId,
        email: "erasing@worldmonitor-qa.io",
        emailVerified: true,
        now: POST_LAUNCH_NOW,
      }),
    );
    expect(result).toBeNull();
    const row = await t.run((ctx) =>
      ctx.db
        .query("lifecycleEnrollments")
        .withIndex("by_userId", (q) => q.eq("userId", userId))
        .first(),
    );
    expect(row).toBeNull();
  });
});

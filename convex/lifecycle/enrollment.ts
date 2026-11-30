/**
 * Signup lifecycle enrollment, 20% holdout assignment, and D0 state (#11549).
 *
 * Stored in `lifecycleEnrollments` (separate from `users` to avoid OCC on the
 * hot user document). Enrollment runs synchronously inside `users:ensureRecord`
 * on first insert when `isLifecycleSendingEnabled(now)` is true, so D0 is
 * immediately eligible on signup boot while pre-launch accounts and disabled
 * environments incur zero writes.
 */

import { ConvexError, v } from "convex/values";
import { internal } from "../_generated/api";
import { mutation, query, type MutationCtx } from "../_generated/server";
import { assertAccountWritable, isAccountDeleting } from "../accountDeletion/guard";
import {
  DEFAULT_LIFECYCLE_LAUNCH_CUTOFF_MS,
  getLifecycleLaunchCutoffMs,
  isDigestTrialEligible,
} from "../digestTrials";

export const LIFECYCLE_EMAILS_ENABLED_ENV = "LIFECYCLE_EMAILS_ENABLED";
/** Hard earliest-send floor (after the Black Friday last-day waves finish). */
export const LIFECYCLE_HARD_FLOOR_MS = DEFAULT_LIFECYCLE_LAUNCH_CUTOFF_MS;
export const LIFECYCLE_HOLDOUT_PERCENT = 20;
export const D0_SESSION_WINDOW_MS = 24 * 60 * 60 * 1000;
export const S0_SCHEDULE_DELAY_MS = 60_000;

export type LifecycleCohort = "treatment" | "holdout";
export type LifecycleD0Action = "trial_started" | "country_followed" | "dismissed";

export type D0LifecycleState = {
  eligible: boolean;
  cohort: LifecycleCohort | null;
  d0ShownAt: number | null;
  d0Action: LifecycleD0Action | null;
  emailVerified: boolean;
};

/**
 * Effective launch cutoff: respects `LIFECYCLE_LAUNCH_CUTOFF_MS` when pushed
 * later, while never allowing live lifecycle sends before the hard floor.
 */
export function getEffectiveLifecycleCutoffMs(): number {
  return Math.max(LIFECYCLE_HARD_FLOOR_MS, getLifecycleLaunchCutoffMs());
}

/**
 * Gate governing all real-user lifecycle enrollment, D0 prompts, and S0-S4 sends.
 * Ships OFF by default until the owner sets `LIFECYCLE_EMAILS_ENABLED="true"`
 * and the clock is at or past the hard launch floor.
 */
export function isLifecycleSendingEnabled(now = Date.now()): boolean {
  return (
    process.env[LIFECYCLE_EMAILS_ENABLED_ENV] === "true" &&
    now >= getEffectiveLifecycleCutoffMs()
  );
}

/**
 * Deterministic 80/20 treatment/holdout assignment keyed on `userId` via
 * SHA-256 so repeated checks agree without extra state and holdout readout
 * splits uniformly across Clerk subjects.
 */
export async function assignLifecycleCohort(userId: string): Promise<LifecycleCohort> {
  const bytes = new TextEncoder().encode(`lifecycle-holdout-v1:${userId}`);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  const value =
    ((digest[0]! << 24) | (digest[1]! << 16) | (digest[2]! << 8) | digest[3]!) >>> 0;
  return value % 100 < LIFECYCLE_HOLDOUT_PERCENT ? "holdout" : "treatment";
}

/**
 * Synchronously enrolls a newly inserted account in `lifecycleEnrollments`.
 * Called only from `users:ensureRecord`'s insert branch (and as a fallback
 * from the periodic scan for accounts inserted via `recordTermsAcceptance`).
 */
export async function enrollNewAccountIfEligible(
  ctx: MutationCtx,
  args: { userId: string; emailVerified: boolean; now: number; scheduleS0?: boolean },
): Promise<{ cohort: LifecycleCohort; enrolledAt: number; inserted: boolean } | null> {
  if (!isLifecycleSendingEnabled(args.now)) return null;

  const existing = await ctx.db
    .query("lifecycleEnrollments")
    .withIndex("by_userId", (q) => q.eq("userId", args.userId))
    .first();
  if (existing) {
    return {
      cohort: existing.cohort,
      enrolledAt: existing.enrolledAt,
      inserted: false,
    };
  }

  const cohort = await assignLifecycleCohort(args.userId);
  await ctx.db.insert("lifecycleEnrollments", {
    userId: args.userId,
    cohort,
    enrolledAt: args.now,
    ...(args.emailVerified ? { emailVerifiedAt: args.now } : {}),
  });

  if (cohort === "treatment" && args.scheduleS0 !== false) {
    await ctx.scheduler.runAfter(
      S0_SCHEDULE_DELAY_MS,
      internal.lifecycle.scan.claimAndScheduleS0,
      { userId: args.userId },
    );
  }

  console.log(
    JSON.stringify({
      event: "lifecycle_enrolled",
      userId: args.userId,
      cohort,
      emailVerified: args.emailVerified,
      enrolledAt: args.now,
    }),
  );

  return { cohort, enrolledAt: args.now, inserted: true };
}

export const getD0LifecycleState = query({
  args: {},
  handler: async (ctx): Promise<D0LifecycleState> => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity?.subject) {
      return {
        eligible: false,
        cohort: null,
        d0ShownAt: null,
        d0Action: null,
        emailVerified: false,
      };
    }

    const userId = identity.subject;
    const emailVerified = identity.emailVerified === true;
    const now = Date.now();
    if (!isLifecycleSendingEnabled(now)) {
      return {
        eligible: false,
        cohort: null,
        d0ShownAt: null,
        d0Action: null,
        emailVerified,
      };
    }

    if (await isAccountDeleting(ctx, userId)) {
      return {
        eligible: false,
        cohort: null,
        d0ShownAt: null,
        d0Action: null,
        emailVerified,
      };
    }

    const enrollment = await ctx.db
      .query("lifecycleEnrollments")
      .withIndex("by_userId", (q) => q.eq("userId", userId))
      .first();
    if (!enrollment) {
      return {
        eligible: false,
        cohort: null,
        d0ShownAt: null,
        d0Action: null,
        emailVerified,
      };
    }

    const base: D0LifecycleState = {
      eligible: false,
      cohort: enrollment.cohort,
      d0ShownAt: enrollment.d0ShownAt ?? null,
      d0Action: enrollment.d0Action ?? null,
      emailVerified,
    };

    if (enrollment.cohort !== "treatment" || enrollment.d0ShownAt !== undefined) {
      return base;
    }

    const userRow = await ctx.db
      .query("users")
      .withIndex("by_userId", (q) => q.eq("userId", userId))
      .first();
    if (
      !userRow ||
      userRow.firstSeenAt < getEffectiveLifecycleCutoffMs() ||
      now - userRow.firstSeenAt > D0_SESSION_WINDOW_MS
    ) {
      return base;
    }

    const normalizedEmail = (identity.email ?? userRow.email ?? "").trim().toLowerCase();
    const trialEligibility = await isDigestTrialEligible(ctx, userId, normalizedEmail, now);
    if (!trialEligibility.eligible) {
      return base;
    }

    return { ...base, eligible: true };
  },
});

export const markD0Shown = mutation({
  args: {},
  handler: async (
    ctx,
  ): Promise<
    | { ok: true; d0ShownAt: number }
    | { ok: false; reason: "not_enrolled" }
  > => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity?.subject) {
      throw new ConvexError({ code: "UNAUTHENTICATED", message: "Sign in required." });
    }
    const userId = identity.subject;
    await assertAccountWritable(ctx, userId);

    const enrollment = await ctx.db
      .query("lifecycleEnrollments")
      .withIndex("by_userId", (q) => q.eq("userId", userId))
      .first();
    if (!enrollment || enrollment.cohort !== "treatment") {
      return { ok: false, reason: "not_enrolled" };
    }
    if (enrollment.d0ShownAt !== undefined) {
      return { ok: true, d0ShownAt: enrollment.d0ShownAt };
    }

    const now = Date.now();
    await ctx.db.patch(enrollment._id, {
      d0ShownAt: now,
      ...(enrollment.emailVerifiedAt === undefined && identity.emailVerified === true
        ? { emailVerifiedAt: now }
        : {}),
    });
    console.log(
      JSON.stringify({
        event: "lifecycle_d0_shown",
        userId,
        cohort: enrollment.cohort,
        at: now,
      }),
    );
    return { ok: true, d0ShownAt: now };
  },
});

export const markD0Action = mutation({
  args: {
    action: v.union(
      v.literal("trial_started"),
      v.literal("country_followed"),
      v.literal("dismissed"),
    ),
  },
  handler: async (
    ctx,
    args,
  ): Promise<{ ok: true } | { ok: false; reason: "not_enrolled" }> => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity?.subject) {
      throw new ConvexError({ code: "UNAUTHENTICATED", message: "Sign in required." });
    }
    const userId = identity.subject;
    await assertAccountWritable(ctx, userId);

    const enrollment = await ctx.db
      .query("lifecycleEnrollments")
      .withIndex("by_userId", (q) => q.eq("userId", userId))
      .first();
    if (!enrollment || enrollment.cohort !== "treatment") {
      return { ok: false, reason: "not_enrolled" };
    }

    const now = Date.now();
    const nextAction: LifecycleD0Action =
      args.action === "trial_started"
        ? "trial_started"
        : args.action === "country_followed"
          ? enrollment.d0Action === "trial_started"
            ? "trial_started"
            : "country_followed"
          : enrollment.d0Action ?? "dismissed";

    await ctx.db.patch(enrollment._id, {
      d0ShownAt: enrollment.d0ShownAt ?? now,
      d0Action: nextAction,
      ...(args.action === "dismissed" ? { d0DismissedAt: now } : {}),
      ...(enrollment.emailVerifiedAt === undefined && identity.emailVerified === true
        ? { emailVerifiedAt: now }
        : {}),
    });
    console.log(
      JSON.stringify({
        event: "lifecycle_d0_action",
        userId,
        action: args.action,
        recordedAction: nextAction,
        at: now,
      }),
    );
    return { ok: true };
  },
});

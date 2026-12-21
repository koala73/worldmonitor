import { ConvexError, v } from "convex/values";
import { internal } from "../_generated/api";
import { mutation, query, type MutationCtx } from "../_generated/server";
import { assertAccountWritable, isAccountDeleting } from "../accountDeletion/guard";
import {
  DEFAULT_LIFECYCLE_LAUNCH_CUTOFF_MS,
  getLifecycleLaunchCutoffMs,
  isDigestTrialEligible,
} from "../digestTrials";
import {
  isIdentityEmailVerifiedWithFallback,
  normalizeVerifiedEmail,
} from "./verification";

export const LIFECYCLE_EMAILS_ENABLED_ENV = "LIFECYCLE_EMAILS_ENABLED";
export const LIFECYCLE_HARD_FLOOR_MS = DEFAULT_LIFECYCLE_LAUNCH_CUTOFF_MS;
export const LIFECYCLE_HOLDOUT_PERCENT = 20;
export const D0_SESSION_WINDOW_MS = 24 * 60 * 60 * 1000;
export const S0_SCHEDULE_DELAY_MS = 60_000;
/** A free account follows at most 3 countries; this is only a safety bound. */
const FOLLOWED_COUNTRY_READ_LIMIT = 50;

export type LifecycleCohort = "treatment" | "holdout";
export type LifecycleD0Action =
  | "trial_started"
  | "country_followed"
  | "beat_followed"
  | "dismissed";

export type D0LifecycleState = {
  /**
   * Show the Day-0 follow screen. Deliberately not named `eligible`: bundles
   * from before this field open a trial offer on `eligible`, which
   * `startDigestTrial` refuses on Day 0.
   */
  followPromptEligible: boolean;
  cohort: LifecycleCohort | null;
  d0ShownAt: number | null;
  d0Action: LifecycleD0Action | null;
  /** Existing follows, read only when the screen will show. */
  followedCountries: string[];
  followedBeats: string[];
  emailVerified: boolean;
};

export function getEffectiveLifecycleCutoffMs(): number {
  return Math.max(LIFECYCLE_HARD_FLOOR_MS, getLifecycleLaunchCutoffMs());
}

export function isLifecycleSendingEnabled(now = Date.now()): boolean {
  return (
    process.env[LIFECYCLE_EMAILS_ENABLED_ENV] === "true" &&
    now >= getEffectiveLifecycleCutoffMs()
  );
}

export async function assignLifecycleCohort(userId: string): Promise<LifecycleCohort> {
  const bytes = new TextEncoder().encode(`lifecycle-holdout-v1:${userId}`);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  const value =
    ((digest[0]! << 24) | (digest[1]! << 16) | (digest[2]! << 8) | digest[3]!) >>> 0;
  return value % 100 < LIFECYCLE_HOLDOUT_PERCENT ? "holdout" : "treatment";
}

function resolveNextD0Action(
  current: LifecycleD0Action | undefined,
  incoming: LifecycleD0Action,
): LifecycleD0Action {
  if (incoming === "trial_started" || current === "trial_started") return "trial_started";
  if (incoming === "country_followed" || incoming === "beat_followed") return incoming;
  return current ?? "dismissed";
}

export async function enrollNewAccountIfEligible(
  ctx: MutationCtx,
  args: {
    userId: string;
    email?: string;
    emailVerified: boolean;
    now: number;
    scheduleS0?: boolean;
  },
): Promise<{ cohort: LifecycleCohort; enrolledAt: number; inserted: boolean } | null> {
  if (!isLifecycleSendingEnabled(args.now)) return null;
  if (await isAccountDeleting(ctx, args.userId)) return null;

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
  const verifiedEmail = args.emailVerified ? normalizeVerifiedEmail(args.email) : undefined;
  await ctx.db.insert("lifecycleEnrollments", {
    userId: args.userId,
    cohort,
    enrolledAt: args.now,
    ...(verifiedEmail ? { emailVerifiedAt: args.now, verifiedEmail } : {}),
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
        followPromptEligible: false,
        cohort: null,
        d0ShownAt: null,
        d0Action: null,
        followedCountries: [],
        followedBeats: [],
        emailVerified: false,
      };
    }

    const userId = identity.subject;
    const emailVerified = identity.emailVerified === true;
    const now = Date.now();
    if (!isLifecycleSendingEnabled(now)) {
      return {
        followPromptEligible: false,
        cohort: null,
        d0ShownAt: null,
        d0Action: null,
        followedCountries: [],
        followedBeats: [],
        emailVerified,
      };
    }

    const [deleting, enrollment] = await Promise.all([
      isAccountDeleting(ctx, userId),
      ctx.db
        .query("lifecycleEnrollments")
        .withIndex("by_userId", (q) => q.eq("userId", userId))
        .first(),
    ]);
    if (deleting || !enrollment) {
      return {
        followPromptEligible: false,
        cohort: null,
        d0ShownAt: null,
        d0Action: null,
        followedCountries: [],
        followedBeats: [],
        emailVerified,
      };
    }

    const base: D0LifecycleState = {
      followPromptEligible: false,
      cohort: enrollment.cohort,
      d0ShownAt: enrollment.d0ShownAt ?? null,
      d0Action: enrollment.d0Action ?? null,
      followedCountries: [],
      followedBeats: [],
      emailVerified: isIdentityEmailVerifiedWithFallback(identity, enrollment),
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

    // The screen offers no trial (that is deferred to Day 2+, see
    // `isDay0TrialDeferred`). This check only keeps out accounts that have or
    // had Pro, so the screen reaches the same accounts as before the deferral.
    const normalizedEmail = (identity.email ?? userRow.email ?? "").trim().toLowerCase();
    const freeAccount = await isDigestTrialEligible(ctx, userId, normalizedEmail, now, { userRow });
    if (!freeAccount.eligible) {
      return base;
    }

    const [countryRows, beatRow] = await Promise.all([
      ctx.db
        .query("followedCountries")
        .withIndex("by_user", (q) => q.eq("userId", userId))
        .take(FOLLOWED_COUNTRY_READ_LIMIT),
      ctx.db
        .query("followedBeats")
        .withIndex("by_userId", (q) => q.eq("userId", userId))
        .first(),
    ]);
    return {
      ...base,
      followPromptEligible: true,
      followedCountries: countryRows.map((row) => row.country),
      followedBeats: beatRow?.beats ?? [],
    };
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
    const verifiedEmail =
      identity.emailVerified === true ? normalizeVerifiedEmail(identity.email) : undefined;
    const verificationPatch =
      verifiedEmail &&
      (enrollment.emailVerifiedAt === undefined || enrollment.verifiedEmail !== verifiedEmail)
        ? { emailVerifiedAt: now, verifiedEmail }
        : {};
    await ctx.db.patch(enrollment._id, {
      d0ShownAt: now,
      ...verificationPatch,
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
      v.literal("beat_followed"),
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
    const nextAction = resolveNextD0Action(enrollment.d0Action, args.action);
    const verifiedEmail =
      identity.emailVerified === true ? normalizeVerifiedEmail(identity.email) : undefined;
    const verificationPatch =
      verifiedEmail &&
      (enrollment.emailVerifiedAt === undefined || enrollment.verifiedEmail !== verifiedEmail)
        ? { emailVerifiedAt: now, verifiedEmail }
        : {};

    await ctx.db.patch(enrollment._id, {
      d0ShownAt: enrollment.d0ShownAt ?? now,
      d0Action: nextAction,
      ...(args.action === "dismissed" ? { d0DismissedAt: now } : {}),
      ...verificationPatch,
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

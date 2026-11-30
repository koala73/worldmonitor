/**
 * 7-day Pro digest trial for new free accounts (#11548).
 *
 * Stored in a dedicated `digestTrials` table indexed by `userId` so trial
 * activation never contends with `users` OCC and remains immutable once set.
 * Eligibility is strictly one trial per account, ever, and excludes active Pro,
 * Enterprise, Business Pro grant, lapsed-Pro (any historical subscription,
 * customer record by userId or normalizedEmail, paid/comp entitlement, or
 * Enterprise/Business grant history), and pre-launch accounts.
 */

import { ConvexError, v } from "convex/values";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import {
  internalQuery,
  mutation,
  type MutationCtx,
  type QueryCtx,
} from "./_generated/server";
import { FREE_ALERT_MAX_COUNTRIES } from "../shared/alert-capabilities";
import { assertAccountWritable, isAccountDeleting } from "./accountDeletion/guard";
import { liveMemberAccount } from "./lib/enterpriseAccounts";

export const DIGEST_TRIAL_DURATION_MS = 7 * 24 * 60 * 60 * 1000;
export const DEFAULT_LIFECYCLE_LAUNCH_CUTOFF_MS = Date.parse("2026-12-04T21:45:00Z");

export function getLifecycleLaunchCutoffMs(): number {
  const raw = process.env.LIFECYCLE_LAUNCH_CUTOFF_MS;
  if (raw) {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return DEFAULT_LIFECYCLE_LAUNCH_CUTOFF_MS;
}

export type DigestTrialIneligibleReason =
  | "ACCOUNT_DELETING"
  | "TRIAL_ALREADY_USED"
  | "ACCOUNT_PRE_LAUNCH"
  | "PRO_OR_LAPSED_PRO";

export type DigestTrialEligibility =
  | { eligible: true }
  | { eligible: false; reason: DigestTrialIneligibleReason };

export async function isDigestTrialEligible(
  ctx: QueryCtx | MutationCtx,
  userId: string,
  normalizedEmail: string,
  now = Date.now(),
): Promise<DigestTrialEligibility> {
  if (await isAccountDeleting(ctx, userId)) {
    return { eligible: false, reason: "ACCOUNT_DELETING" };
  }

  const existingTrial = await ctx.db
    .query("digestTrials")
    .withIndex("by_userId", (q) => q.eq("userId", userId))
    .first();
  if (existingTrial) {
    return { eligible: false, reason: "TRIAL_ALREADY_USED" };
  }

  const userRow = await ctx.db
    .query("users")
    .withIndex("by_userId", (q) => q.eq("userId", userId))
    .first();
  if (!userRow || userRow.firstSeenAt < getLifecycleLaunchCutoffMs()) {
    return { eligible: false, reason: "ACCOUNT_PRE_LAUNCH" };
  }

  const entitlement = await ctx.db
    .query("entitlements")
    .withIndex("by_userId", (q) => q.eq("userId", userId))
    .first();
  if (entitlement && (entitlement.planKey !== "free" || entitlement.compUntil !== undefined)) {
    return { eligible: false, reason: "PRO_OR_LAPSED_PRO" };
  }

  const subscription = await ctx.db
    .query("subscriptions")
    .withIndex("by_userId", (q) => q.eq("userId", userId))
    .first();
  if (subscription) {
    return { eligible: false, reason: "PRO_OR_LAPSED_PRO" };
  }

  const customerByUser = await ctx.db
    .query("customers")
    .withIndex("by_userId", (q) => q.eq("userId", userId))
    .first();
  if (customerByUser) {
    return { eligible: false, reason: "PRO_OR_LAPSED_PRO" };
  }

  if (normalizedEmail) {
    const customerByEmail = await ctx.db
      .query("customers")
      .withIndex("by_normalized_email", (q) => q.eq("normalizedEmail", normalizedEmail))
      .first();
    if (customerByEmail) {
      return { eligible: false, reason: "PRO_OR_LAPSED_PRO" };
    }
  }

  const enterpriseByUser = await ctx.db
    .query("enterpriseMembers")
    .withIndex("by_userId", (q) => q.eq("userId", userId))
    .collect();
  if (enterpriseByUser.some((row) => row.status === "active" || row.joinedAt !== undefined)) {
    return { eligible: false, reason: "PRO_OR_LAPSED_PRO" };
  }

  if (normalizedEmail) {
    const enterpriseByEmail = await ctx.db
      .query("enterpriseMembers")
      .withIndex("by_email", (q) => q.eq("email", normalizedEmail))
      .collect();
    if (enterpriseByEmail.some((row) => row.status === "active" || row.joinedAt !== undefined)) {
      return { eligible: false, reason: "PRO_OR_LAPSED_PRO" };
    }
  }

  if (await liveMemberAccount(ctx, userId, now)) {
    return { eligible: false, reason: "PRO_OR_LAPSED_PRO" };
  }

  const businessGrantByUser = await ctx.db
    .query("businessProGrants")
    .withIndex("by_inviteeUserId", (q) => q.eq("inviteeUserId", userId))
    .collect();
  if (businessGrantByUser.some((row) => row.status === "accepted" || row.acceptedAt !== undefined)) {
    return { eligible: false, reason: "PRO_OR_LAPSED_PRO" };
  }

  if (normalizedEmail) {
    const businessGrantByEmail = await ctx.db
      .query("businessProGrants")
      .withIndex("by_inviteeEmail", (q) => q.eq("inviteeEmail", normalizedEmail))
      .collect();
    if (businessGrantByEmail.some((row) => row.status === "accepted" || row.acceptedAt !== undefined)) {
      return { eligible: false, reason: "PRO_OR_LAPSED_PRO" };
    }
  }

  return { eligible: true };
}

export const getDigestTrialByUserId = internalQuery({
  args: { userId: v.string() },
  handler: async (ctx, args) => {
    const row = await ctx.db
      .query("digestTrials")
      .withIndex("by_userId", (q) => q.eq("userId", args.userId))
      .first();
    if (!row) return null;
    return {
      startedAt: row.startedAt,
      endsAt: row.endsAt,
    };
  },
});

export const startDigestTrial = mutation({
  args: {
    source: v.union(v.literal("d0"), v.literal("s0"), v.literal("settings")),
  },
  handler: async (
    ctx,
    args,
  ): Promise<{ startedAt: number; endsAt: number; provisionedRuleId: Id<"alertRules"> }> => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity?.subject) {
      throw new ConvexError({
        code: "UNAUTHENTICATED",
        message: "Sign in to start the 7-day Pro digest trial.",
      });
    }
    const userId = identity.subject;
    const rawEmail = typeof identity.email === "string" ? identity.email.trim() : "";
    if (identity.emailVerified !== true || !rawEmail) {
      throw new ConvexError({
        code: "EMAIL_NOT_VERIFIED",
        message: "A verified account email is required to start the 7-day Pro digest trial.",
      });
    }
    const normalizedEmail = rawEmail.toLowerCase();

    await assertAccountWritable(ctx, userId);

    const now = Date.now();
    const eligibility = await isDigestTrialEligible(ctx, userId, normalizedEmail, now);
    if (!eligibility.eligible) {
      throw new ConvexError({
        code: eligibility.reason,
        message:
          eligibility.reason === "TRIAL_ALREADY_USED"
            ? "This account has already used its 7-day Pro digest trial."
            : "This account is not eligible for the 7-day Pro digest trial.",
      });
    }

    // Auto-provision the verified Clerk login email as a verified_account channel
    // so T1-T7 digests actually deliver without extra Settings setup.
    const existingChannel = await ctx.db
      .query("notificationChannels")
      .withIndex("by_user_channel", (q) =>
        q.eq("userId", userId).eq("channelType", "email"),
      )
      .first();
    const channelDoc = {
      userId,
      channelType: "email" as const,
      email: rawEmail,
      emailOwnership: "verified_account" as const,
      verified: true,
      linkedAt: now,
    };
    if (existingChannel) {
      await ctx.db.replace(existingChannel._id, channelDoc);
    } else {
      await ctx.db.insert("notificationChannels", channelDoc);
    }

    // Provision or upgrade the `"full"` variant alert rule to daily AI digest
    // while preserving `by_user_variant` uniqueness.
    const followedRows = await ctx.db
      .query("followedCountries")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .take(FREE_ALERT_MAX_COUNTRIES);
    const followedCountries = followedRows.map((row) => row.country);

    const existingRule = await ctx.db
      .query("alertRules")
      .withIndex("by_user_variant", (q) =>
        q.eq("userId", userId).eq("variant", "full"),
      )
      .first();

    let provisionedRuleId: Id<"alertRules">;
    if (existingRule) {
      const channels = existingRule.channels.includes("email")
        ? existingRule.channels
        : ([...existingRule.channels, "email"] as typeof existingRule.channels);
      await ctx.db.patch(existingRule._id, {
        enabled: true,
        digestMode: "daily",
        aiDigestEnabled: true,
        channels,
        updatedAt: now,
      });
      provisionedRuleId = existingRule._id;
    } else {
      provisionedRuleId = await ctx.db.insert("alertRules", {
        userId,
        variant: "full",
        enabled: true,
        eventTypes: [],
        sensitivity: "critical",
        channels: ["email"],
        digestMode: "daily",
        aiDigestEnabled: true,
        ...(followedCountries.length > 0 ? { countries: followedCountries } : {}),
        updatedAt: now,
      });
    }

    const endsAt = now + DIGEST_TRIAL_DURATION_MS;
    await ctx.db.insert("digestTrials", {
      userId,
      startedAt: now,
      endsAt,
      source: args.source,
      provisionedRuleId,
    });

    await ctx.scheduler.runAfter(
      0,
      internal.payments.cacheActions.invalidateDigestTrialCache,
      { userId },
    );

    return { startedAt: now, endsAt, provisionedRuleId };
  },
});

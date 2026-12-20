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
import type { Doc, Id } from "./_generated/dataModel";
import {
  internalMutation,
  internalQuery,
  mutation,
  query,
  type MutationCtx,
  type QueryCtx,
} from "./_generated/server";
import { FREE_ALERT_MAX_COUNTRIES } from "../shared/alert-capabilities";
import { assertAccountWritable, isAccountDeleting } from "./accountDeletion/guard";
import { liveMemberAccount } from "./lib/enterpriseAccounts";
import { loadAlertCapabilities } from "./lib/alertCapabilities";
import {
  isIdentityEmailVerifiedWithFallback,
  syncLifecycleEmailVerification,
} from "./lifecycle/verification";

export const DIGEST_TRIAL_DURATION_MS = 7 * 24 * 60 * 60 * 1000;
/**
 * Minimum account age before proactive in-app surfaces (Settings, soft-walls)
 * advertise the cardless 7-day digest trial, matching the Day-2+ (`S1`) email
 * delay so Day-0/Day-1 buyers hit paid Pro checkout without diversion.
 */
export const DIGEST_TRIAL_DAY2_DEFER_MS = 2 * 24 * 60 * 60 * 1000;
const FOLLOWED_COUNTRY_SCAN_LIMIT = 200;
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
  | { eligible: true; firstSeenAt: number }
  | { eligible: false; reason: "TRIAL_ALREADY_USED"; trialEndsAt: number }
  | { eligible: false; reason: Exclude<DigestTrialIneligibleReason, "TRIAL_ALREADY_USED"> };

export interface DigestTrialEligibilityPreloaded {
  deleting?: boolean;
  existingTrial?: Doc<"digestTrials"> | null;
  userRow?: Doc<"users"> | null;
  entitlement?: Doc<"entitlements"> | null;
  subscriptions?: ReadonlyArray<Doc<"subscriptions">>;
  enterpriseAccount?: Awaited<ReturnType<typeof liveMemberAccount>>;
  businessGrantsByUserId?: ReadonlyArray<Doc<"businessProGrants">>;
}

export function isDay0TrialDeferred(firstSeenAt: number, now: number): boolean {
  return now - firstSeenAt < DIGEST_TRIAL_DAY2_DEFER_MS;
}

/**
 * True only when the account actually received a legacy trial-offering `S0`
 * welcome email (`status === "sent"` without `offersTrial === false`). Pre-deploy
 * `S0` rows predate the `offersTrial` field (`undefined`), while post-deploy `S0`
 * watch-setup emails stamp `offersTrial: false`.
 */
export async function hasGrandfatheredS0TrialOffer(
  ctx: QueryCtx | MutationCtx,
  userId: string,
): Promise<boolean> {
  const s0Row = await ctx.db
    .query("lifecycleEmails")
    .withIndex("by_userId_stage", (q) => q.eq("userId", userId).eq("stage", "s0"))
    .first();
  return s0Row !== null && s0Row.status === "sent" && s0Row.offersTrial !== false;
}

export async function isDigestTrialEligible(
  ctx: QueryCtx | MutationCtx,
  userId: string,
  normalizedEmail: string,
  now = Date.now(),
  preloaded?: DigestTrialEligibilityPreloaded,
): Promise<DigestTrialEligibility> {
  const deleting =
    preloaded?.deleting !== undefined ? preloaded.deleting : await isAccountDeleting(ctx, userId);
  if (deleting) {
    return { eligible: false, reason: "ACCOUNT_DELETING" };
  }

  const [existingTrial, userRow, entitlement, subscription] = await Promise.all([
    preloaded?.existingTrial !== undefined
      ? Promise.resolve(preloaded.existingTrial)
      : ctx.db
          .query("digestTrials")
          .withIndex("by_userId", (q) => q.eq("userId", userId))
          .first(),
    preloaded?.userRow !== undefined
      ? Promise.resolve(preloaded.userRow)
      : ctx.db
          .query("users")
          .withIndex("by_userId", (q) => q.eq("userId", userId))
          .first(),
    preloaded?.entitlement !== undefined
      ? Promise.resolve(preloaded.entitlement)
      : ctx.db
          .query("entitlements")
          .withIndex("by_userId", (q) => q.eq("userId", userId))
          .first(),
    preloaded?.subscriptions !== undefined
      ? Promise.resolve(preloaded.subscriptions[0] ?? null)
      : ctx.db
          .query("subscriptions")
          .withIndex("by_userId", (q) => q.eq("userId", userId))
          .first(),
  ]);

  if (existingTrial) {
    return { eligible: false, reason: "TRIAL_ALREADY_USED", trialEndsAt: existingTrial.endsAt };
  }
  if (!userRow || userRow.firstSeenAt < getLifecycleLaunchCutoffMs()) {
    return { eligible: false, reason: "ACCOUNT_PRE_LAUNCH" };
  }
  if (entitlement && (entitlement.planKey !== "free" || entitlement.compUntil !== undefined)) {
    return { eligible: false, reason: "PRO_OR_LAPSED_PRO" };
  }
  if (subscription) {
    return { eligible: false, reason: "PRO_OR_LAPSED_PRO" };
  }

  const [
    customerByUser,
    customerByEmail,
    enterpriseByUser,
    enterpriseByEmail,
    enterpriseAccount,
    businessGrantByUser,
    businessGrantByEmail,
  ] = await Promise.all([
    ctx.db
      .query("customers")
      .withIndex("by_userId", (q) => q.eq("userId", userId))
      .first(),
    normalizedEmail
      ? ctx.db
          .query("customers")
          .withIndex("by_normalized_email", (q) => q.eq("normalizedEmail", normalizedEmail))
          .first()
      : Promise.resolve(null),
    ctx.db
      .query("enterpriseMembers")
      .withIndex("by_userId", (q) => q.eq("userId", userId))
      .collect(),
    normalizedEmail
      ? ctx.db
          .query("enterpriseMembers")
          .withIndex("by_email", (q) => q.eq("email", normalizedEmail))
          .collect()
      : Promise.resolve([]),
    preloaded?.enterpriseAccount !== undefined
      ? Promise.resolve(preloaded.enterpriseAccount)
      : liveMemberAccount(ctx, userId, now),
    preloaded?.businessGrantsByUserId !== undefined
      ? Promise.resolve(preloaded.businessGrantsByUserId)
      : ctx.db
          .query("businessProGrants")
          .withIndex("by_inviteeUserId", (q) => q.eq("inviteeUserId", userId))
          .collect(),
    normalizedEmail
      ? ctx.db
          .query("businessProGrants")
          .withIndex("by_inviteeEmail", (q) => q.eq("inviteeEmail", normalizedEmail))
          .collect()
      : Promise.resolve([]),
  ]);

  if (
    customerByUser ||
    customerByEmail ||
    enterpriseAccount ||
    enterpriseByUser.some((row) => row.status === "active" || row.joinedAt !== undefined) ||
    enterpriseByEmail.some((row) => row.status === "active" || row.joinedAt !== undefined) ||
    businessGrantByUser.some((row) => row.status === "accepted" || row.acceptedAt !== undefined) ||
    businessGrantByEmail.some((row) => row.status === "accepted" || row.acceptedAt !== undefined)
  ) {
    return { eligible: false, reason: "PRO_OR_LAPSED_PRO" };
  }

  return { eligible: true, firstSeenAt: userRow.firstSeenAt };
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

export type MyDigestTrialStatus =
  | { state: "signed_out" }
  // No users row yet (a new account mid-signup): the client keeps the offer.
  | { state: "unknown" }
  | {
      state: "eligible";
      cohort?: "treatment" | "holdout";
      lifecycleActive?: boolean;
      day0Deferred?: boolean;
      s0Grandfathered?: boolean;
    }
  | { state: "active" | "ended"; endsAt: number }
  | { state: "ineligible"; reason: Exclude<DigestTrialIneligibleReason, "TRIAL_ALREADY_USED"> };

/**
 * What lifecycle trial email links (`S1` / legacy `S0`) and the Settings trial
 * CTA should show. An account that already has a trial sees its dates instead
 * of a second offer that the mutation would refuse. Email verification is left
 * to `startDigestTrial` and the overlay. When eligible, `cohort`,
 * `lifecycleActive`, `day0Deferred` (`firstSeenAt` < 48h old), and
 * `s0Grandfathered` (whether a legacy trial-offering `S0` email was sent) are
 * included so proactive in-app surfaces and non-grandfathered Day-0/1 links stay
 * deferred while pre-deploy `S0` email links remain redeemable.
 */
export const getMyDigestTrialStatus = query({
  args: {},
  handler: async (ctx): Promise<MyDigestTrialStatus> => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity?.subject) return { state: "signed_out" };
    const now = Date.now();
    const email = typeof identity.email === "string" ? identity.email.trim().toLowerCase() : "";
    const eligibility = await isDigestTrialEligible(ctx, identity.subject, email, now);
    if (eligibility.eligible) {
      const day0Deferred = isDay0TrialDeferred(eligibility.firstSeenAt, now);
      const [enrollment, s0Grandfathered] = await Promise.all([
        ctx.db
          .query("lifecycleEnrollments")
          .withIndex("by_userId", (q) => q.eq("userId", identity.subject))
          .first(),
        day0Deferred
          ? hasGrandfatheredS0TrialOffer(ctx, identity.subject)
          : Promise.resolve(false),
      ]);
      const lifecycleActive =
        process.env.LIFECYCLE_EMAILS_ENABLED === "true" &&
        now >= Math.max(DEFAULT_LIFECYCLE_LAUNCH_CUTOFF_MS, getLifecycleLaunchCutoffMs());
      return {
        state: "eligible",
        ...(enrollment ? { cohort: enrollment.cohort } : {}),
        ...(lifecycleActive ? { lifecycleActive: true } : {}),
        ...(day0Deferred ? { day0Deferred: true } : {}),
        ...(s0Grandfathered ? { s0Grandfathered: true } : {}),
      };
    }
    if (eligibility.reason === "ACCOUNT_PRE_LAUNCH") {
      // isDigestTrialEligible also says pre-launch when the users row is
      // missing, which for a brand-new account only means "not written yet".
      const userRow = await ctx.db
        .query("users")
        .withIndex("by_userId", (q) => q.eq("userId", identity.subject))
        .first();
      if (!userRow) return { state: "unknown" };
    }
    if (eligibility.reason === "TRIAL_ALREADY_USED") {
      const endsAt = eligibility.trialEndsAt;
      return { state: now < endsAt ? "active" : "ended", endsAt };
    }
    return { state: "ineligible", reason: eligibility.reason };
  },
});

export const startDigestTrial = mutation({
  args: {
    source: v.union(
      v.literal("d0"),
      v.literal("s0"),
      v.literal("s1"),
      v.literal("settings"),
      v.literal("soft_wall"),
    ),
  },
  handler: async (
    ctx,
    args,
  ): Promise<{
    startedAt: number;
    endsAt: number;
    provisionedRuleId: Id<"alertRules">;
    pausedRealtimeAlerts: boolean;
  }> => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity?.subject) {
      throw new ConvexError({
        code: "UNAUTHENTICATED",
        message: "Sign in to start the 7-day Pro digest trial.",
      });
    }
    const userId = identity.subject;
    const rawEmail = typeof identity.email === "string" ? identity.email.trim() : "";
    let emailVerified = identity.emailVerified === true;
    if (!emailVerified && identity.emailVerified === undefined && rawEmail) {
      const enrollment = await ctx.db
        .query("lifecycleEnrollments")
        .withIndex("by_userId", (q) => q.eq("userId", userId))
        .first();
      emailVerified = isIdentityEmailVerifiedWithFallback(identity, enrollment);
    }
    if (!emailVerified || !rawEmail) {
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
      if (eligibility.reason === "TRIAL_ALREADY_USED") {
        throw new ConvexError({
          code: eligibility.reason,
          message: "This account has already used its 7-day Pro digest trial.",
          endsAt: eligibility.trialEndsAt,
        });
      }
      throw new ConvexError({
        code: eligibility.reason,
        message: "This account is not eligible for the 7-day Pro digest trial.",
      });
    }

    if (isDay0TrialDeferred(eligibility.firstSeenAt, now)) {
      const grandfatheredS0 =
        args.source === "s0" && (await hasGrandfatheredS0TrialOffer(ctx, userId));
      if (!grandfatheredS0) {
        throw new ConvexError({
          code: "TRIAL_DAY0_DEFERRED",
          message: "The 7-day Pro digest trial opens 48 hours after signup.",
        });
      }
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
    // A channel already proven to be an account address is the user's choice
    // (possibly an earlier primary address) and already delivers, so it is
    // kept. Only an absent or legacy channel, which digest delivery treats as
    // unverified, is set to the verified login email.
    if (!existingChannel) {
      await ctx.db.insert("notificationChannels", channelDoc);
    } else if (!(existingChannel.channelType === "email" && existingChannel.verified && existingChannel.emailOwnership === "verified_account")) {
      await ctx.db.replace(existingChannel._id, channelDoc);
    }

    // Provision or upgrade the `"full"` variant alert rule to daily AI digest
    // while preserving `by_user_variant` uniqueness.
    // Every follow is a candidate (a later one may already be in another
    // rule's scope); the take is only a safety bound.
    const followedRows = await ctx.db
      .query("followedCountries")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .take(FOLLOWED_COUNTRY_SCAN_LIMIT);
    // A free account is judged on the union of its enabled rules' countries
    // (freeAccountCountryUnionCount), so a "full" rule the trial enables keeps
    // only the countries that fit beside its other variants' scopes. Ones
    // already in that scope cost nothing. With none left the digest is
    // unscoped, which the trial allows for a daily rule.
    const otherVariantCountries = new Set<string>();
    for (const row of await ctx.db
      .query("alertRules")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .collect()) {
      if (row.variant === "full" || row.enabled === false) continue;
      for (const country of row.countries ?? []) otherVariantCountries.add(country);
    }
    const fitFreeUnion = (candidates: readonly string[]): string[] => {
      const union = new Set(otherVariantCountries);
      const kept: string[] = [];
      for (const country of candidates) {
        if (kept.includes(country)) continue;
        if (!union.has(country) && union.size >= FREE_ALERT_MAX_COUNTRIES) continue;
        union.add(country);
        kept.push(country);
      }
      return kept;
    };
    const followedCountries = fitFreeUnion(followedRows.map((row) => row.country));

    const existingRule = await ctx.db
      .query("alertRules")
      .withIndex("by_user_variant", (q) =>
        q.eq("userId", userId).eq("variant", "full"),
      )
      .first();

    let provisionedRuleId: Id<"alertRules">;
    let restoreRule: Doc<"digestTrials">["restoreRule"];
    if (existingRule) {
      const channels = existingRule.channels.includes("email")
        ? existingRule.channels
        : ([...existingRule.channels, "email"] as typeof existingRule.channels);
      // The relay delivers only real-time rules, so this switch pauses the
      // rule's real-time alerts for the trial; `restoreRuleAfterTrial` puts
      // them back at `endsAt`. A paused rule is enabled for the trial, since
      // starting it asks for the digest, and paused again afterwards.
      // An enabled rule already passed the union check on write; a paused
      // one did not, so enabling it trims its scope to fit (restored later).
      const storedCountries = existingRule.countries ?? [];
      const trialCountries = existingRule.enabled ? storedCountries : fitFreeUnion(storedCountries);
      const countriesTrimmed = trialCountries.length !== storedCountries.length;
      restoreRule = {
        digestMode: existingRule.digestMode,
        enabled: existingRule.enabled,
        aiDigestEnabled: existingRule.aiDigestEnabled,
        channels: existingRule.channels,
        trialChannels: channels,
        ...(countriesTrimmed ? { countries: storedCountries, trialCountries } : {}),
      };
      await ctx.db.patch(existingRule._id, {
        enabled: true,
        digestMode: "daily",
        aiDigestEnabled: true,
        channels,
        ...(countriesTrimmed ? { countries: trialCountries.length > 0 ? trialCountries : undefined } : {}),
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
      ...(restoreRule ? { restoreRule } : {}),
    });
    await syncLifecycleEmailVerification(ctx, {
      userId,
      email: normalizedEmail,
      emailVerified: true,
      now,
    });
    if (restoreRule) {
      await ctx.scheduler.runAt(endsAt, internal.digestTrials.restoreRuleAfterTrial, { userId });
    }

    await ctx.scheduler.runAfter(
      0,
      internal.payments.cacheActions.invalidateDigestTrialCache,
      { userId },
    );

    return { startedAt: now, endsAt, provisionedRuleId, pausedRealtimeAlerts: pausesRealtime(restoreRule) };
  },
});

/**
 * Whether the trial is holding back an enabled real-time rule: it switched one
 * (a paused one sent nothing) and the rule is still an enabled daily digest.
 * Pass the current rule when it is known; omit it only at trial start.
 */
export function pausesRealtime(
  restoreRule: Doc<"digestTrials">["restoreRule"],
  currentRule?: Pick<Doc<"alertRules">, "digestMode" | "enabled"> | null,
): boolean {
  if (restoreRule === undefined || !restoreRule.enabled) return false;
  if (restoreRule.digestMode !== undefined && restoreRule.digestMode !== "realtime") return false;
  if (currentRule === undefined) return true;
  return currentRule !== null && currentRule.enabled && currentRule.digestMode === "daily";
}

/** Same values in the same order (channel or country lists). */
function sameChannels(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((ch, i) => ch === b[i]);
}

/**
 * Runs at `endsAt` (scheduled by `startDigestTrial`) and writes back the
 * delivery fields the trial changed on an existing rule. It leaves the rule
 * alone when the user picked another delivery mode during the trial, when the
 * account can still receive digests (it upgraded), or when the rule is gone.
 * Channels are restored only if they are still exactly what the trial wrote.
 */
export const restoreRuleAfterTrial = internalMutation({
  args: { userId: v.string() },
  handler: async (ctx, { userId }) => {
    const trial = await ctx.db
      .query("digestTrials")
      .withIndex("by_userId", (q) => q.eq("userId", userId))
      .first();
    if (!trial?.restoreRule || trial.restoredAt !== undefined || !trial.provisionedRuleId) return;
    if (await isAccountDeleting(ctx, userId)) return;
    const now = Date.now();
    // A run that fires early (it should not) retries at the boundary.
    if (now < trial.endsAt) {
      await ctx.scheduler.runAt(trial.endsAt, internal.digestTrials.restoreRuleAfterTrial, { userId });
      return;
    }
    const rule = await ctx.db.get(trial.provisionedRuleId);
    const caps = await loadAlertCapabilities(ctx, userId);
    if (rule && rule.digestMode === "daily" && !caps.digestModes.has("daily")) {
      const saved = trial.restoreRule;
      await ctx.db.patch(rule._id, {
        digestMode: saved.digestMode,
        // The trial enabled the rule; a user who turned it off since keeps it off.
        enabled: rule.enabled ? saved.enabled : false,
        aiDigestEnabled: saved.aiDigestEnabled,
        ...(sameChannels(rule.channels, saved.trialChannels) ? { channels: saved.channels } : {}),
        ...(saved.countries !== undefined && saved.trialCountries !== undefined
          && sameChannels(rule.countries ?? [], saved.trialCountries)
          ? { countries: saved.countries.length > 0 ? saved.countries : undefined }
          : {}),
        updatedAt: now,
      });
    }
    await ctx.db.patch(trial._id, { restoredAt: now });
  },
});

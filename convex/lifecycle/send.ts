import { v } from "convex/values";
import { internal } from "../_generated/api";
import type { Doc } from "../_generated/dataModel";
import {
  internalAction,
  internalMutation,
  internalQuery,
  type MutationCtx,
  type QueryCtx,
} from "../_generated/server";
import { activePromoFor, promoPriceCents } from "../../shared/promo-campaign";
import { isAccountDeleting } from "../accountDeletion/guard";
import { isReservedTestEmailDomain } from "../broadcast/_reservedTestEmail";
import { PRODUCT_CATALOG } from "../config/productCatalog";
import { isDigestTrialEligible } from "../digestTrials";
import { findEmailSuppression } from "../emailSuppressions";
import {
  blackFridayStampedSince,
  LIFECYCLE_BLACK_FRIDAY_QUIET_MS,
} from "../lib/blackFridayQuietWindow";
import { buildUnsubscribeUrl, listUnsubscribeHeaders } from "../lib/emailUnsubscribe";
import { liveMemberAccount } from "../lib/enterpriseAccounts";
import { ResendSendError, sendResendEmail } from "../lib/resendEmail";
import {
  reserveResendSlotWithOccRetry,
  resendPacingWaitMs,
} from "../payments/subscriptionEmails";
import { isCoveringAt } from "../payments/subscriptionHelpers";
import {
  buildLifecycleEmail,
  LIFECYCLE_STAGES,
  type LifecycleEmailInput,
  type LifecycleStage,
} from "./copy";
import {
  getEffectiveLifecycleCutoffMs,
  isLifecycleSendingEnabled,
} from "./enrollment";

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

export const LIFECYCLE_DAILY_CAP_MS = DAY_MS;
export const LIFECYCLE_S0_MAX_AGE_MS = 6 * HOUR_MS;
export const LIFECYCLE_S1_DELAY_MS = 48 * HOUR_MS;
export const LIFECYCLE_S1_MAX_AGE_MS = 120 * HOUR_MS;
export const LIFECYCLE_S2_START_OFFSET_MS = 5 * DAY_MS;
export const LIFECYCLE_S2_END_OFFSET_MS = 6 * DAY_MS;
export const LIFECYCLE_S3_WINDOW_MS = 48 * HOUR_MS;
export const LIFECYCLE_S4_START_OFFSET_MS = 14 * DAY_MS;
export const LIFECYCLE_S4_END_OFFSET_MS = 21 * DAY_MS;
export const LIFECYCLE_S4_RETURN_CUTOFF_MS = 7 * DAY_MS;
export const LIFECYCLE_S4_HISTORY_LOOKBACK_MS = 7 * DAY_MS;
export const LIFECYCLE_CLAIM_LEASE_MS = 30 * MINUTE_MS;
export const LIFECYCLE_CLAIM_RETRY_MAX_AGE_MS = 6 * HOUR_MS;
export const LIFECYCLE_HOLD_RETRY_DELAY_MS = 15 * MINUTE_MS;
export const LIFECYCLE_HOLD_UNVERIFIED_BACKOFF_MS = 60 * MINUTE_MS;

export function holdRetryDelayMs(
  stage: LifecycleStage,
  reason: string,
): number {
  if ((reason === "email_unverified" || reason === "no_email") && stage !== "s0") {
    return LIFECYCLE_HOLD_UNVERIFIED_BACKOFF_MS;
  }
  return LIFECYCLE_HOLD_RETRY_DELAY_MS;
}

const MARKETING_FROM = "World Monitor <news@worldmonitor.app>";
const ENGAGEMENT_KIND = "lifecycle";
const RESEND_TAG_VALUE = /^[A-Za-z0-9_-]{1,256}$/;
const FOLLOWED_COUNTRIES_SCAN_LIMIT = 50;
const INTEL_HISTORY_PER_COUNTRY_LIMIT = 50;

export const lifecycleStageValidator = v.union(
  v.literal("s0"),
  v.literal("s1"),
  v.literal("s2"),
  v.literal("s3"),
  v.literal("s4"),
);

const payloadValidator = v.object({
  to: v.string(),
  subject: v.string(),
  html: v.string(),
  text: v.string(),
  unsubscribeUrl: v.union(v.string(), v.null()),
});

type StoredPayload = {
  to: string;
  subject: string;
  html: string;
  text: string;
  unsubscribeUrl: string | null;
};

export type S4CountrySummary = {
  countryCode: string;
  countryName: string;
  eventCount: number;
  eventCountCapped: boolean;
  highlights: string[];
};

export type LifecycleSkipReason =
  | "disabled"
  | "no_api_key"
  | "account_deleting"
  | "no_claim"
  | "already_handled"
  | "not_enrolled"
  | "holdout"
  | "email_unverified"
  | "pre_launch"
  | "no_email"
  | "reserved_test_domain"
  | "entitled"
  | "suppressed"
  | "black_friday_recent"
  | "daily_cap"
  | "already_activated"
  | "s1_silent_control"
  | "s1_experiment_stopped"
  | "trial_ineligible"
  | "no_trial"
  | "not_due"
  | "window_closed"
  | "returned_after_day7"
  | "no_country_events";

export type LifecycleVerdict =
  | {
      ok: true;
      userId: string;
      stage: LifecycleStage;
      email: string;
      trialEligible?: boolean;
      s1Experiment?: Doc<"lifecycleEmails">["s1Experiment"];
      trialEndsAt?: number;
      s4Country?: S4CountrySummary;
    }
  | {
      ok: false;
      reason: LifecycleSkipReason;
      s1Experiment?: Doc<"lifecycleEmails">["s1Experiment"];
      retryWithinWindow: boolean;
    };

export type LifecyclePreloadedDocs = {
  user?: Doc<"users"> | null;
  enrollment?: Doc<"lifecycleEnrollments"> | null;
  trial?: Doc<"digestTrials"> | null;
  ledgerRow?: Doc<"lifecycleEmails"> | null;
};

let regionDisplayNames: Intl.DisplayNames | null | undefined;

function resolveCountryDisplayName(code: string): string {
  const upper = code.toUpperCase();
  if (regionDisplayNames === undefined) {
    try {
      regionDisplayNames = new Intl.DisplayNames(["en"], { type: "region" });
    } catch {
      regionDisplayNames = null;
    }
  }
  try {
    return regionDisplayNames?.of(upper) || upper;
  } catch {
    return upper;
  }
}

interface PaidLifecycleAccessSnapshot {
  paid: boolean;
  subscriptions: Array<Doc<"subscriptions">>;
  entitlement: Doc<"entitlements"> | null;
  enterpriseAccount: Awaited<ReturnType<typeof liveMemberAccount>>;
  businessGrantsByUserId: Array<Doc<"businessProGrants">>;
}

async function loadPaidLifecycleAccess(
  ctx: QueryCtx | MutationCtx,
  userId: string,
  now: number,
): Promise<PaidLifecycleAccessSnapshot> {
  const [subscriptions, entitlement, enterpriseAccount, businessGrantsByUserId] = await Promise.all([
    ctx.db
      .query("subscriptions")
      .withIndex("by_userId", (q) => q.eq("userId", userId))
      .collect(),
    ctx.db
      .query("entitlements")
      .withIndex("by_userId", (q) => q.eq("userId", userId))
      .first(),
    liveMemberAccount(ctx, userId, now),
    ctx.db
      .query("businessProGrants")
      .withIndex("by_inviteeUserId", (q) => q.eq("inviteeUserId", userId))
      .collect(),
  ]);
  const paid =
    subscriptions.some((sub) => isCoveringAt(sub, now)) ||
    Boolean(enterpriseAccount) ||
    businessGrantsByUserId.some((g) => g.status === "accepted") ||
    Boolean(
      entitlement &&
        ((entitlement.planKey !== "free" && entitlement.validUntil > now) ||
          (entitlement.compUntil ?? 0) > now),
    );
  return {
    paid,
    subscriptions,
    entitlement,
    enterpriseAccount,
    businessGrantsByUserId,
  };
}

export async function hasPaidLifecycleAccess(
  ctx: QueryCtx | MutationCtx,
  userId: string,
  now: number,
): Promise<boolean> {
  return (await loadPaidLifecycleAccess(ctx, userId, now)).paid;
}

async function hasRecentIntelForUser(
  ctx: QueryCtx | MutationCtx,
  userId: string,
  now: number,
  countryActivityCache: Map<string, boolean>,
): Promise<boolean> {
  const followed = await ctx.db
    .query("followedCountries")
    .withIndex("by_user", (q) => q.eq("userId", userId))
    .take(FOLLOWED_COUNTRIES_SCAN_LIMIT);
  if (followed.length === 0) return false;

  const uncached: string[] = [];
  for (const row of followed) {
    const code = row.country.toUpperCase();
    const cached = countryActivityCache.get(code);
    if (cached === true) return true;
    if (cached === undefined) uncached.push(code);
  }

  const since = now - LIFECYCLE_S4_HISTORY_LOOKBACK_MS;
  for (const code of uncached) {
    const existing = countryActivityCache.get(code);
    if (existing !== undefined) {
      if (existing) return true;
      continue;
    }
    const hit = await ctx.db
      .query("intelHistory")
      .withIndex("by_country_occurredAt", (q) =>
        q.eq("country", code).gte("occurredAt", since).lte("occurredAt", now),
      )
      .take(1);
    const active = hit.length > 0;
    countryActivityCache.set(code, active);
    if (active) return true;
  }
  return false;
}

export async function selectS4CountrySummary(
  ctx: QueryCtx | MutationCtx,
  userId: string,
  now: number,
): Promise<S4CountrySummary | null> {
  const followed = await ctx.db
    .query("followedCountries")
    .withIndex("by_user", (q) => q.eq("userId", userId))
    .take(FOLLOWED_COUNTRIES_SCAN_LIMIT);
  if (followed.length === 0) return null;

  const since = now - LIFECYCLE_S4_HISTORY_LOOKBACK_MS;
  const perCountry = await Promise.all(
    followed.map(async (row) => {
      const countryCode = row.country.toUpperCase();
      const events = await ctx.db
        .query("intelHistory")
        .withIndex("by_country_occurredAt", (q) =>
          q.eq("country", countryCode).gte("occurredAt", since).lte("occurredAt", now),
        )
        .order("desc")
        .take(INTEL_HISTORY_PER_COUNTRY_LIMIT + 1);
      return { countryCode, events };
    }),
  );

  let best: {
    countryCode: string;
    rankCount: number;
    eventCount: number;
    eventCountCapped: boolean;
    latestOccurredAt: number;
    highlights: string[];
  } | null = null;

  for (const { countryCode, events } of perCountry) {
    if (events.length === 0) continue;
    const latestOccurredAt = events[0]!.occurredAt;
    if (
      !best ||
      events.length > best.rankCount ||
      (events.length === best.rankCount && latestOccurredAt > best.latestOccurredAt)
    ) {
      const seenTitles = new Set<string>();
      const highlights: string[] = [];
      for (const ev of events) {
        const title = ev.title.trim();
        if (!title || seenTitles.has(title)) continue;
        seenTitles.add(title);
        highlights.push(title);
        if (highlights.length >= 3) break;
      }
      const eventCountCapped = events.length > INTEL_HISTORY_PER_COUNTRY_LIMIT;
      best = {
        countryCode,
        rankCount: events.length,
        eventCount: eventCountCapped ? INTEL_HISTORY_PER_COUNTRY_LIMIT : events.length,
        eventCountCapped,
        latestOccurredAt,
        highlights,
      };
    }
  }

  if (!best) return null;
  return {
    countryCode: best.countryCode,
    countryName: resolveCountryDisplayName(best.countryCode),
    eventCount: best.eventCount,
    eventCountCapped: best.eventCountCapped,
    highlights: best.highlights,
  };
}

// Independent of the parent lifecycle holdout. Only new signups in the
// configured 28-day window can enter, on the first eligible scan.
export async function assignS1Sample(userId: string): Promise<boolean> {
  const bytes = new TextEncoder().encode(`s1-brief-v1:${userId}`);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return digest[0]! < 128;
}

function reject(reason: LifecycleSkipReason, retryWithinWindow = false): LifecycleVerdict {
  return { ok: false, reason, retryWithinWindow };
}

export async function evaluateLifecycleEligibility(
  ctx: QueryCtx | MutationCtx,
  args: {
    userId: string;
    stage: LifecycleStage;
    now: number;
    mode: "scan" | "send";
    preloaded?: LifecyclePreloadedDocs;
    s4CountryActivityCache?: Map<string, boolean>;
  },
): Promise<LifecycleVerdict> {
  const { userId, stage, now, mode, preloaded } = args;

  if (!isLifecycleSendingEnabled(now)) return reject("disabled", true);

  const [deleting, ledgerRow, enrollment, user] = await Promise.all([
    isAccountDeleting(ctx, userId),
    preloaded?.ledgerRow !== undefined
      ? Promise.resolve(preloaded.ledgerRow)
      : ctx.db
          .query("lifecycleEmails")
          .withIndex("by_userId_stage", (q) => q.eq("userId", userId).eq("stage", stage))
          .first(),
    preloaded?.enrollment !== undefined
      ? Promise.resolve(preloaded.enrollment)
      : ctx.db
          .query("lifecycleEnrollments")
          .withIndex("by_userId", (q) => q.eq("userId", userId))
          .first(),
    preloaded?.user !== undefined
      ? Promise.resolve(preloaded.user)
      : ctx.db
          .query("users")
          .withIndex("by_userId", (q) => q.eq("userId", userId))
          .first(),
  ]);

  if (deleting) return reject("account_deleting", false);

  if (mode === "send") {
    if (!ledgerRow || ledgerRow.status !== "claimed") return reject("no_claim", false);
  } else if (ledgerRow && ledgerRow.status !== "held") {
    return reject("already_handled", false);
  }

  if (!enrollment) return reject("not_enrolled", false);
  if (enrollment.cohort !== "treatment") return reject("holdout", false);

  if (!user || user.firstSeenAt < getEffectiveLifecycleCutoffMs()) {
    return reject("pre_launch", false);
  }
  const email = user.email?.trim() ?? "";
  if (!email.includes("@")) return reject("no_email", mode === "scan");
  if (
    enrollment.emailVerifiedAt === undefined ||
    !enrollment.verifiedEmail ||
    !sameAddress(enrollment.verifiedEmail, email)
  ) {
    return reject("email_unverified", mode === "scan");
  }
  if (isReservedTestEmailDomain(email)) return reject("reserved_test_domain", false);

  const [paidSnapshot, suppression, recentLifecycle, blackFridayRecent] = await Promise.all([
    loadPaidLifecycleAccess(ctx, userId, now),
    findEmailSuppression(ctx, email),
    ctx.db
      .query("lifecycleEmails")
      .withIndex("by_userId_sentAt", (q) =>
        q.eq("userId", userId).gt("sentAt", now - LIFECYCLE_DAILY_CAP_MS),
      )
      .first(),
    blackFridayStampedSince(ctx, user, email, now - LIFECYCLE_BLACK_FRIDAY_QUIET_MS),
  ]);

  if (paidSnapshot.paid) return reject("entitled", false);
  if (suppression) return reject("suppressed", false);
  if (recentLifecycle && recentLifecycle.status === "sent") {
    return reject("daily_cap", true);
  }
  if (blackFridayRecent) {
    const retryWithinWindow = stage !== "s0" && stage !== "s2";
    return reject("black_friday_recent", retryWithinWindow);
  }

  switch (stage) {
    case "s0": {
      if (mode === "scan" && now - user.firstSeenAt > LIFECYCLE_S0_MAX_AGE_MS) {
        return reject("window_closed", false);
      }
      return { ok: true, userId, stage, email };
    }

    case "s1": {
      if (now < user.firstSeenAt + LIFECYCLE_S1_DELAY_MS) {
        return reject("not_due", true);
      }
      if (now >= user.firstSeenAt + LIFECYCLE_S1_MAX_AGE_MS) {
        return reject("window_closed", false);
      }
      const [trial, follow] = await Promise.all([
        preloaded?.trial !== undefined
          ? Promise.resolve(preloaded.trial)
          : ctx.db
              .query("digestTrials")
              .withIndex("by_userId", (q) => q.eq("userId", userId))
              .first(),
        ctx.db
          .query("followedCountries")
          .withIndex("by_user", (q) => q.eq("userId", userId))
          .first(),
      ]);
      if (trial) return reject("already_activated");
      const startMs = Number(process.env.LIFECYCLE_S1_BRIEF_START_MS);
      let assignment = ledgerRow?.s1Experiment;
      if (assignment && assignment.startMs !== startMs) return reject("s1_experiment_stopped");
      const enroll = !assignment && mode === "scan" && Number.isSafeInteger(startMs) && startMs > 0 &&
        user.firstSeenAt >= startMs && user.firstSeenAt < startMs + 28 * DAY_MS;
      if (follow && !enroll && assignment?.arm !== "followerSample") return reject("already_activated");
      if (mode === "scan" && !enroll && !assignment) return { ok: true, userId, stage, email };
      const trialEligibility = await isDigestTrialEligible(
        ctx,
        userId,
        email.trim().toLowerCase(),
        now,
        {
          deleting,
          existingTrial: trial,
          userRow: user,
          entitlement: paidSnapshot.entitlement,
          subscriptions: paidSnapshot.subscriptions,
          enterpriseAccount: paidSnapshot.enterpriseAccount,
          businessGrantsByUserId: paidSnapshot.businessGrantsByUserId,
        },
      );
      if (enroll && trialEligibility.eligible) {
        const sample = await assignS1Sample(userId);
        assignment = {
          startMs, assignedAt: now,
          arm: follow ? (sample ? "followerSample" : "followerSilent") : (sample ? "sample" : "standard"),
        };
      }
      if (assignment?.arm === "followerSilent") {
        return { ok: false, reason: "s1_silent_control", retryWithinWindow: false, s1Experiment: assignment };
      }
      if (follow && !assignment) return reject("already_activated");
      // Never substitute an unrelated alerts nudge for an experimental offer.
      if (assignment && !trialEligibility.eligible) return reject("trial_ineligible");
      return {
        ok: true,
        userId,
        stage,
        email,
        ...(assignment ? { s1Experiment: assignment } : {}),
        trialEligible: trialEligibility.eligible,
      };
    }

    case "s2": {
      const trial =
        preloaded?.trial !== undefined
          ? preloaded.trial
          : await ctx.db
              .query("digestTrials")
              .withIndex("by_userId", (q) => q.eq("userId", userId))
              .first();
      if (!trial) return reject("no_trial", false);
      if (now < trial.startedAt + LIFECYCLE_S2_START_OFFSET_MS) {
        return reject("not_due", true);
      }
      if (now >= trial.startedAt + LIFECYCLE_S2_END_OFFSET_MS) {
        return reject("window_closed", false);
      }
      return { ok: true, userId, stage, email, trialEndsAt: trial.endsAt };
    }

    case "s3": {
      const trial =
        preloaded?.trial !== undefined
          ? preloaded.trial
          : await ctx.db
              .query("digestTrials")
              .withIndex("by_userId", (q) => q.eq("userId", userId))
              .first();
      if (!trial) return reject("no_trial", false);
      if (now < trial.endsAt) return reject("not_due", true);
      if (mode === "scan" && now >= trial.endsAt + LIFECYCLE_S3_WINDOW_MS) {
        return reject("window_closed", false);
      }
      return { ok: true, userId, stage, email };
    }

    case "s4": {
      if (now < user.firstSeenAt + LIFECYCLE_S4_START_OFFSET_MS) {
        return reject("not_due", true);
      }
      if (mode === "scan" && now >= user.firstSeenAt + LIFECYCLE_S4_END_OFFSET_MS) {
        return reject("window_closed", false);
      }
      if (user.lastSeenAt >= user.firstSeenAt + LIFECYCLE_S4_RETURN_CUTOFF_MS) {
        return reject("returned_after_day7", false);
      }
      if (mode === "scan") {
        const hasEvents = await hasRecentIntelForUser(
          ctx,
          userId,
          now,
          args.s4CountryActivityCache ?? new Map<string, boolean>(),
        );
        if (!hasEvents) return reject("no_country_events", false);
        return { ok: true, userId, stage, email };
      }
      const s4Country = await selectS4CountrySummary(ctx, userId, now);
      if (!s4Country) return reject("no_country_events", false);
      return { ok: true, userId, stage, email, s4Country };
    }
  }
}

export const getLifecycleSendContext = internalQuery({
  args: { userId: v.string(), stage: lifecycleStageValidator },
  handler: async (ctx, args): Promise<LifecycleVerdict> =>
    evaluateLifecycleEligibility(ctx, {
      userId: args.userId,
      stage: args.stage,
      now: Date.now(),
      mode: "send",
    }),
});

async function openClaim(
  ctx: MutationCtx,
  userId: string,
  stage: LifecycleStage,
): Promise<Doc<"lifecycleEmails"> | null> {
  const row = await ctx.db
    .query("lifecycleEmails")
    .withIndex("by_userId_stage", (q) => q.eq("userId", userId).eq("stage", stage))
    .first();
  return row && row.status === "claimed" ? row : null;
}

export const storeLifecyclePayload = internalMutation({
  args: {
    userId: v.string(),
    stage: lifecycleStageValidator,
    payload: payloadValidator,
  },
  handler: async (ctx, args): Promise<StoredPayload | null> => {
    if (await isAccountDeleting(ctx, args.userId)) return null;
    const claim = await openClaim(ctx, args.userId, args.stage);
    if (!claim) return null;
    if (claim.payload) return claim.payload;
    await ctx.db.patch(claim._id, {
      payload: args.payload,
      offersTrial: args.payload.html.includes("action=start-digest-trial"),
    });
    return args.payload;
  },
});

export const markLifecycleSent = internalMutation({
  args: { userId: v.string(), stage: lifecycleStageValidator },
  handler: async (ctx, args): Promise<boolean> => {
    const row = await ctx.db
      .query("lifecycleEmails")
      .withIndex("by_userId_stage", (q) =>
        q.eq("userId", args.userId).eq("stage", args.stage),
      )
      .first();
    // Record an accepted provider send even if a concurrent expiry sweep just
    // flipped the row to `abandoned`, so the ledger never loses delivery truth.
    if (!row || (row.status !== "claimed" && row.status !== "abandoned")) return false;
    await ctx.db.patch(row._id, {
      status: "sent",
      sentAt: Date.now(),
      skippedReason: undefined,
      payload: undefined,
      expiresAt: undefined,
      nextAttemptAt: undefined,
    });
    return true;
  },
});

export const markLifecycleSkipped = internalMutation({
  args: {
    userId: v.string(),
    stage: lifecycleStageValidator,
    reason: v.string(),
  },
  handler: async (ctx, args): Promise<void> => {
    const claim = await openClaim(ctx, args.userId, args.stage);
    if (!claim) return;
    await ctx.db.patch(claim._id, {
      status: "skipped",
      skippedReason: args.reason,
      payload: undefined,
      expiresAt: undefined,
      nextAttemptAt: undefined,
    });
  },
});

export const abandonLifecycleClaim = internalMutation({
  args: {
    userId: v.string(),
    stage: lifecycleStageValidator,
    reason: v.string(),
  },
  handler: async (ctx, args): Promise<void> => {
    const claim = await openClaim(ctx, args.userId, args.stage);
    if (!claim) return;
    await ctx.db.patch(claim._id, {
      status: "abandoned",
      skippedReason: args.reason,
      payload: undefined,
      expiresAt: undefined,
      nextAttemptAt: undefined,
    });
  },
});

async function computeStageWindowExpiresAt(
  ctx: MutationCtx,
  userId: string,
  stage: LifecycleStage,
): Promise<number | undefined> {
  if (stage === "s2" || stage === "s3") {
    const trial = await ctx.db
      .query("digestTrials")
      .withIndex("by_userId", (q) => q.eq("userId", userId))
      .first();
    if (!trial) return undefined;
    return stage === "s2"
      ? trial.startedAt + LIFECYCLE_S2_END_OFFSET_MS
      : trial.endsAt + LIFECYCLE_S3_WINDOW_MS;
  }
  const user = await ctx.db
    .query("users")
    .withIndex("by_userId", (q) => q.eq("userId", userId))
    .first();
  if (!user) return undefined;
  switch (stage) {
    case "s0":
      return user.firstSeenAt + LIFECYCLE_S0_MAX_AGE_MS;
    case "s1":
      return user.firstSeenAt + LIFECYCLE_S1_MAX_AGE_MS;
    case "s4":
      return user.firstSeenAt + LIFECYCLE_S4_END_OFFSET_MS;
  }
}

export const holdLifecycleClaim = internalMutation({
  args: {
    userId: v.string(),
    stage: lifecycleStageValidator,
    reason: v.string(),
  },
  handler: async (ctx, args): Promise<void> => {
    const claim = await openClaim(ctx, args.userId, args.stage);
    if (!claim) return;
    if (await isAccountDeleting(ctx, args.userId)) {
      await ctx.db.delete(claim._id);
      return;
    }
    const now = Date.now();
    // Once a payload was stored on this claim, a Resend POST under this
    // Idempotency-Key may already have been attempted. Never discard the saved
    // payload or reset claimedAt; keep it claimed within the original 6h retry
    // window (well inside Resend's 24h idempotency retention), or abandon once
    // that window has elapsed.
    if (claim.payload !== undefined) {
      const retryDeadline = claim.claimedAt + LIFECYCLE_CLAIM_RETRY_MAX_AGE_MS;
      if (now >= retryDeadline) {
        await ctx.db.patch(claim._id, {
          status: "abandoned",
          skippedReason: "retry_window_expired",
          payload: undefined,
          expiresAt: undefined,
          nextAttemptAt: undefined,
        });
        return;
      }
      await ctx.db.patch(claim._id, {
        skippedReason: args.reason,
        nextAttemptAt: Math.min(
          retryDeadline,
          now + holdRetryDelayMs(args.stage, args.reason),
        ),
      });
      return;
    }

    const expiresAt = await computeStageWindowExpiresAt(ctx, args.userId, args.stage);
    if (expiresAt !== undefined && expiresAt > now) {
      await ctx.db.patch(claim._id, {
        status: "held",
        skippedReason: args.reason,
        payload: undefined,
        expiresAt,
        nextAttemptAt: now + holdRetryDelayMs(args.stage, args.reason),
      });
      return;
    }
    await ctx.db.patch(claim._id, {
      status: "skipped",
      skippedReason: "window_closed",
      payload: undefined,
      expiresAt: undefined,
      nextAttemptAt: undefined,
    });
  },
});

function sameAddress(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

function buildCopyInputForVerdict(
  verdict: Extract<LifecycleVerdict, { ok: true }>,
  unsubscribeUrl: string | null,
  now: number,
): LifecycleEmailInput {
  const proMonthly = PRODUCT_CATALOG.pro_monthly!;
  const proMonthlyPriceCents = proMonthly.priceCents!;
  switch (verdict.stage) {
    case "s0":
      return { stage: "s0", unsubscribeUrl };
    case "s1":
      return {
        stage: "s1",
        sampleBrief: verdict.s1Experiment?.arm === "sample" || verdict.s1Experiment?.arm === "followerSample",
        ...(verdict.trialEligible === false ? { trialEligible: false } : {}),
        unsubscribeUrl,
      };
    case "s2": {
      const promo = proMonthly.dodoProductId
        ? activePromoFor(proMonthly.dodoProductId, now)
        : null;
      return {
        stage: "s2",
        proMonthlyPriceCents,
        ...(promo
          ? { promoPriceCents: promoPriceCents(proMonthlyPriceCents, promo.percentOff) }
          : {}),
        ...(verdict.trialEndsAt !== undefined ? { trialEndsAt: verdict.trialEndsAt } : {}),
        unsubscribeUrl,
      };
    }
    case "s3":
      return { stage: "s3", proMonthlyPriceCents, unsubscribeUrl };
    case "s4":
      return {
        stage: "s4",
        countryCode: verdict.s4Country!.countryCode,
        countryName: verdict.s4Country!.countryName,
        eventCount: verdict.s4Country!.eventCount,
        eventCountCapped: verdict.s4Country!.eventCountCapped,
        highlights: verdict.s4Country!.highlights,
        unsubscribeUrl,
      };
  }
}

function buildPreviewInputForStage(
  stage: LifecycleStage,
  opts: {
    proMonthlyPriceCents: number;
    unsubscribeUrl: string | null;
    countryCode: string;
    countryName: string;
  },
): LifecycleEmailInput {
  switch (stage) {
    case "s0":
      return { stage: "s0", unsubscribeUrl: opts.unsubscribeUrl };
    case "s1":
      return { stage: "s1", unsubscribeUrl: opts.unsubscribeUrl };
    case "s2":
      return {
        stage: "s2",
        proMonthlyPriceCents: opts.proMonthlyPriceCents,
        trialEndsAt: Date.now() + 2 * DAY_MS,
        unsubscribeUrl: opts.unsubscribeUrl,
      };
    case "s3":
      return {
        stage: "s3",
        proMonthlyPriceCents: opts.proMonthlyPriceCents,
        unsubscribeUrl: opts.unsubscribeUrl,
      };
    case "s4":
      return {
        stage: "s4",
        countryCode: opts.countryCode,
        countryName: opts.countryName,
        eventCount: 5,
        highlights: [
          "Energy grid operators restore transmission lines after overnight strikes",
          "Maritime corridor reports steady outbound bulk traffic",
          "Regional air defense alerts issued across eastern provinces",
        ],
        unsubscribeUrl: opts.unsubscribeUrl,
      };
  }
}

export const sendLifecycleEmail = internalAction({
  args: { userId: v.string(), stage: lifecycleStageValidator },
  handler: async (ctx, args): Promise<{ sent: boolean; reason?: string }> => {
    const settleNotSent = async (reason: string, retryWithinWindow: boolean) => {
      if (reason !== "no_claim") {
        if (retryWithinWindow) {
          await ctx.runMutation(internal.lifecycle.send.holdLifecycleClaim, {
            ...args,
            reason,
          });
        } else {
          await ctx.runMutation(internal.lifecycle.send.markLifecycleSkipped, {
            ...args,
            reason,
          });
        }
      }
      console.log(
        JSON.stringify({
          event: "lifecycle_email_skipped",
          userId: args.userId,
          stage: args.stage,
          reason,
          deferred: retryWithinWindow,
        }),
      );
      return { sent: false, reason };
    };

    const resolve = async (): Promise<LifecycleVerdict> => {
      if (!isLifecycleSendingEnabled(Date.now())) {
        return { ok: false, reason: "disabled", retryWithinWindow: true };
      }
      if (!process.env.RESEND_API_KEY) {
        return { ok: false, reason: "no_api_key", retryWithinWindow: true };
      }
      return ctx.runQuery(internal.lifecycle.send.getLifecycleSendContext, args);
    };

    const first = await resolve();
    if (!first.ok) return settleNotSent(first.reason, first.retryWithinWindow);

    const slotAt = await reserveResendSlotWithOccRetry(() =>
      ctx.runMutation(internal.payments.subscriptionEmails.reserveResendSlot, {}),
    );
    const waitMs = resendPacingWaitMs(slotAt, Date.now());
    let ready: LifecycleVerdict = first;
    if (waitMs > 0) {
      await new Promise((done) => setTimeout(done, waitMs));
      ready = await resolve();
      if (!ready.ok) return settleNotSent(ready.reason, ready.retryWithinWindow);
    }

    const now = Date.now();
    const unsubscribeUrl = await buildUnsubscribeUrl(ready.userId, "marketing");
    const built = buildLifecycleEmail(
      buildCopyInputForVerdict(ready, unsubscribeUrl, now),
    );
    const payload = await ctx.runMutation(
      internal.lifecycle.send.storeLifecyclePayload,
      {
        userId: args.userId,
        stage: args.stage,
        payload: {
          to: ready.email,
          subject: built.subject,
          html: built.html,
          text: built.text,
          unsubscribeUrl,
        },
      },
    );
    if (!payload) return settleNotSent("no_claim", false);

    // Recheck live eligibility, deletion state, and verified recipient right
    // before the initial POST (closing the race after storeLifecyclePayload).
    const preSend = await resolve();
    if (!preSend.ok) return settleNotSent(preSend.reason, preSend.retryWithinWindow);

    if (!sameAddress(payload.to, preSend.email)) {
      await ctx.runMutation(internal.lifecycle.send.abandonLifecycleClaim, {
        ...args,
        reason: "address_changed",
      });
      console.log(
        JSON.stringify({
          event: "lifecycle_email_abandoned",
          userId: args.userId,
          stage: args.stage,
          reason: "address_changed",
        }),
      );
      return { sent: false, reason: "address_changed" };
    }

    const payloadOffersTrial =
      args.stage === "s1" && payload.html.includes("action=start-digest-trial");
    if (payloadOffersTrial && preSend.trialEligible === false) {
      await ctx.runMutation(internal.lifecycle.send.abandonLifecycleClaim, {
        ...args,
        reason: "trial_ineligible",
      });
      console.log(
        JSON.stringify({
          event: "lifecycle_email_abandoned",
          userId: args.userId,
          stage: args.stage,
          reason: "trial_ineligible",
        }),
      );
      return { sent: false, reason: "trial_ineligible" };
    }

    const idempotencyKey = `lifecycle/${args.userId}/${args.stage}`;
    let lastStillWantedRejection: { reason: string; retryWithinWindow: boolean } | null = null;
    let result: Awaited<ReturnType<typeof sendResendEmail>>;
    try {
      result = await sendResendEmail(ctx, {
        apiKey: process.env.RESEND_API_KEY!,
        from: MARKETING_FROM,
        to: payload.to,
        subject: payload.subject,
        html: payload.html,
        text: payload.text,
        purpose: "marketing",
        headers: listUnsubscribeHeaders(payload.unsubscribeUrl),
        ...(RESEND_TAG_VALUE.test(args.userId)
          ? {
              tags: [
                { name: "wm_uid", value: args.userId },
                { name: "wm_kind", value: ENGAGEMENT_KIND },
                { name: "wm_stage", value: args.stage },
              ],
            }
          : {}),
        idempotencyKey,
        stillWanted: async () => {
          const again = await resolve();
          if (!again.ok) {
            lastStillWantedRejection = {
              reason: again.reason,
              retryWithinWindow: again.retryWithinWindow,
            };
            return false;
          }
          if (!sameAddress(payload.to, again.email)) {
            lastStillWantedRejection = {
              reason: "address_changed",
              retryWithinWindow: false,
            };
            return false;
          }
          if (payloadOffersTrial && again.trialEligible === false) {
            lastStillWantedRejection = {
              reason: "trial_ineligible",
              retryWithinWindow: false,
            };
            return false;
          }
          return true;
        },
      });
    } catch (err) {
      const detail =
        err instanceof ResendSendError
          ? `Resend ${err.status}`
          : err instanceof Error
            ? err.message
            : String(err);
      throw new Error(`[lifecycle] ${args.stage} send failed: ${detail}`);
    }

    if (!result.sent) {
      if (result.reason === "withdrawn" && lastStillWantedRejection) {
        const rejection: { reason: string; retryWithinWindow: boolean } =
          lastStillWantedRejection;
        if (
          rejection.reason === "address_changed" ||
          rejection.reason === "trial_ineligible"
        ) {
          await ctx.runMutation(internal.lifecycle.send.abandonLifecycleClaim, {
            ...args,
            reason: rejection.reason,
          });
          return { sent: false, reason: rejection.reason };
        }
        return settleNotSent(rejection.reason, rejection.retryWithinWindow);
      }
      return settleNotSent(result.reason, false);
    }

    await ctx.runMutation(internal.lifecycle.send.markLifecycleSent, args);
    console.log(
      JSON.stringify({
        event: "lifecycle_email_sent",
        userId: args.userId,
        stage: args.stage,
        resendId: result.id,
      }),
    );
    return { sent: true };
  },
});

export const sendLifecycleTestPreview = internalAction({
  args: {
    to: v.string(),
    stages: v.optional(v.array(lifecycleStageValidator)),
    countryCode: v.optional(v.string()),
    countryName: v.optional(v.string()),
  },
  handler: async (
    ctx,
    args,
  ): Promise<{
    sent: Array<{ stage: LifecycleStage; subject: string; resendId: string | null }>;
  }> => {
    const apiKey = process.env.RESEND_API_KEY;
    if (!apiKey) throw new Error("RESEND_API_KEY is required for lifecycle test preview");
    const to = args.to.trim();
    if (!to.includes("@")) throw new Error("A valid recipient email address is required");
    if (isReservedTestEmailDomain(to)) {
      throw new Error("Refusing to send test preview to a reserved RFC 2606/6761 domain");
    }

    const stages = args.stages && args.stages.length > 0 ? args.stages : [...LIFECYCLE_STAGES];
    const proMonthlyPriceCents = PRODUCT_CATALOG.pro_monthly!.priceCents!;
    const unsubscribeUrl = await buildUnsubscribeUrl("lifecycle_test_preview", "marketing");
    const countryCode = (args.countryCode ?? "UA").toUpperCase();
    const countryName = args.countryName ?? resolveCountryDisplayName(countryCode);
    const sent: Array<{ stage: LifecycleStage; subject: string; resendId: string | null }> = [];

    for (const stage of stages) {
      const input = buildPreviewInputForStage(stage, {
        proMonthlyPriceCents,
        unsubscribeUrl,
        countryCode,
        countryName,
      });
      const built = buildLifecycleEmail(input);
      let res: Awaited<ReturnType<typeof sendResendEmail>>;
      try {
        res = await sendResendEmail(ctx, {
          apiKey,
          from: MARKETING_FROM,
          to,
          subject: `[TEST ${stage.toUpperCase()}] ${built.subject}`,
          html: built.html,
          text: built.text,
          purpose: "marketing",
          headers: listUnsubscribeHeaders(unsubscribeUrl),
          tags: [
            { name: "wm_uid", value: "lifecycle_test_preview" },
            { name: "wm_kind", value: ENGAGEMENT_KIND },
            { name: "wm_stage", value: stage },
          ],
        });
      } catch (err) {
        const completed = sent.map((item) => item.stage).join(", ") || "none";
        const detail = err instanceof Error ? err.message : String(err);
        throw new Error(
          `Test preview failed at ${stage} (already sent: ${completed}): ${detail}`,
        );
      }
      if (!res.sent) {
        const completed = sent.map((item) => item.stage).join(", ") || "none";
        throw new Error(
          `Test preview for ${stage} was not sent (${res.reason}; already sent: ${completed})`,
        );
      }
      sent.push({ stage, subject: built.subject, resendId: res.id });
    }

    return { sent };
  },
});

/**
 * S0 signup trigger and 15-minute periodic scan for S1-S4 lifecycle emails (#11549).
 *
 * Uses bounded time-range indexes:
 * - `users.by_firstSeenAt` for S0 fallback, S1 (+24h to +72h), and S4 (day 14-21)
 * - `digestTrials.by_startedAt` for S2 (strictly trial day 6: +5d to +6d)
 * - `digestTrials.by_endsAt` for S3 (expiry to +48h)
 * - `lifecycleEmails.by_status_claimedAt` for retrying/abandoning unsettled claims
 *
 * Claims one-shot ledger rows and schedules paced `sendLifecycleEmail` runs
 * atomically in the same mutation transaction. Ships gated OFF by default via
 * `isLifecycleSendingEnabled(now)` (requires `LIFECYCLE_EMAILS_ENABLED === "true"`
 * and `now >= 2026-12-04T21:45:00Z`).
 */

import { v } from "convex/values";
import { internal } from "../_generated/api";
import { internalMutation, type MutationCtx } from "../_generated/server";
import { SEND_SPACING_MS } from "../payments/subscriptionEmails";
import type { LifecycleStage } from "./copy";
import {
  enrollNewAccountIfEligible,
  getEffectiveLifecycleCutoffMs,
  isLifecycleSendingEnabled,
  S0_SCHEDULE_DELAY_MS,
} from "./enrollment";
import {
  evaluateLifecycleEligibility,
  LIFECYCLE_CLAIM_LEASE_MS,
  LIFECYCLE_CLAIM_RETRY_MAX_AGE_MS,
  LIFECYCLE_S0_MAX_AGE_MS,
  LIFECYCLE_S1_DELAY_MS,
  LIFECYCLE_S1_MAX_AGE_MS,
  LIFECYCLE_S2_END_OFFSET_MS,
  LIFECYCLE_S2_START_OFFSET_MS,
  LIFECYCLE_S3_WINDOW_MS,
  LIFECYCLE_S4_END_OFFSET_MS,
  LIFECYCLE_S4_START_OFFSET_MS,
  type LifecycleSkipReason,
} from "./send";

const SCAN_BATCH = 200;

/**
 * Skip reasons that should NEVER write a `lifecycleEmails` ledger row:
 * - holdout / not_enrolled / pre_launch: never create ledger rows for excluded accounts
 * - account_deleting: account deletion write fence forbids new personal rows
 * - already_handled / disabled / no_api_key / not_due: already present or transient
 */
const SKIP_WITHOUT_LEDGER_ROW: ReadonlySet<LifecycleSkipReason> = new Set([
  "disabled",
  "no_api_key",
  "account_deleting",
  "no_claim",
  "already_handled",
  "not_enrolled",
  "holdout",
  "pre_launch",
  "not_due",
]);

type ClaimAttemptResult =
  | { outcome: "claimed" }
  | { outcome: "skipped"; reason: LifecycleSkipReason }
  | { outcome: "deferred"; reason: LifecycleSkipReason };

async function attemptStageClaim(
  ctx: MutationCtx,
  args: { userId: string; stage: LifecycleStage; now: number; delayMs: number },
): Promise<ClaimAttemptResult> {
  const verdict = await evaluateLifecycleEligibility(ctx, {
    userId: args.userId,
    stage: args.stage,
    now: args.now,
    mode: "scan",
  });

  if (!verdict.ok) {
    if (verdict.defer) {
      return { outcome: "deferred", reason: verdict.reason };
    }
    if (!SKIP_WITHOUT_LEDGER_ROW.has(verdict.reason)) {
      await ctx.db.insert("lifecycleEmails", {
        userId: args.userId,
        stage: args.stage,
        status: "skipped",
        claimedAt: args.now,
        skippedReason: verdict.reason,
      });
      console.log(
        JSON.stringify({
          event: "lifecycle_email_skipped",
          userId: args.userId,
          stage: args.stage,
          reason: verdict.reason,
        }),
      );
    }
    return { outcome: "skipped", reason: verdict.reason };
  }

  await ctx.db.insert("lifecycleEmails", {
    userId: args.userId,
    stage: args.stage,
    status: "claimed",
    claimedAt: args.now,
    attemptAt: args.now,
    idempotencyKey: `lifecycle/${args.userId}/${args.stage}`,
  });
  await ctx.scheduler.runAfter(
    args.delayMs,
    internal.lifecycle.send.sendLifecycleEmail,
    { userId: args.userId, stage: args.stage },
  );
  console.log(
    JSON.stringify({
      event: "lifecycle_email_claimed",
      userId: args.userId,
      stage: args.stage,
      at: args.now,
    }),
  );
  return { outcome: "claimed" };
}

/**
 * Scheduled ~60 seconds after a new treatment account's `users:ensureRecord`
 * insert to claim and dispatch the S0 welcome email.
 */
export const claimAndScheduleS0 = internalMutation({
  args: { userId: v.string() },
  handler: async (ctx, args) => {
    const now = Date.now();
    if (!isLifecycleSendingEnabled(now)) {
      return { claimed: false as const, reason: "disabled" as const };
    }
    if (!process.env.RESEND_API_KEY) {
      return { claimed: false as const, reason: "no_api_key" as const };
    }
    const res = await attemptStageClaim(ctx, {
      userId: args.userId,
      stage: "s0",
      now,
      delayMs: 0,
    });
    return res.outcome === "claimed"
      ? { claimed: true as const }
      : { claimed: false as const, reason: res.reason };
  },
});

/**
 * 15-minute cron scanning due S0 fallback, S1, S2, S3, and S4 lifecycle
 * emails, backfilling enrollments for signups that bypassed `ensureRecord`,
 * and retrying/abandoning unsettled claims.
 */
export const scanLifecycleEmails = internalMutation({
  args: {},
  handler: async (ctx) => {
    const now = Date.now();
    const enabled = isLifecycleSendingEnabled(now) && Boolean(process.env.RESEND_API_KEY);
    const claimed: Partial<Record<LifecycleStage, number>> = {};
    const skipped: Partial<Record<LifecycleSkipReason, number>> = {};
    let queued = 0;
    let retried = 0;
    let abandoned = 0;

    // Unsettled claims: abandon stale rows even while disabled so stored
    // payloads never outlive their retry window.
    const openClaims = await ctx.db
      .query("lifecycleEmails")
      .withIndex("by_status_claimedAt", (q) => q.eq("status", "claimed"))
      .take(SCAN_BATCH);
    for (const claim of openClaims) {
      if (now - claim.claimedAt > LIFECYCLE_CLAIM_RETRY_MAX_AGE_MS) {
        await ctx.db.patch(claim._id, {
          status: "abandoned",
          skippedReason: "retry_window_expired",
          payload: undefined,
        });
        abandoned += 1;
        continue;
      }
      if (!enabled) continue;
      if (now - (claim.attemptAt ?? claim.claimedAt) < LIFECYCLE_CLAIM_LEASE_MS) continue;
      await ctx.db.patch(claim._id, { attemptAt: now });
      await ctx.scheduler.runAfter(
        queued * SEND_SPACING_MS,
        internal.lifecycle.send.sendLifecycleEmail,
        { userId: claim.userId, stage: claim.stage },
      );
      queued += 1;
      retried += 1;
    }

    if (!enabled) {
      const result = { enabled, abandoned, retried, claimed, skipped };
      console.log(JSON.stringify({ event: "lifecycle_email_scan", ...result }));
      return result;
    }

    const cutoff = getEffectiveLifecycleCutoffMs();
    // Enforce at most one new claim per user per tick (rolling 24h cap also
    // enforces across ticks).
    const claimedUsersThisTick = new Set<string>();

    const runCandidate = async (userId: string, stage: LifecycleStage) => {
      if (claimedUsersThisTick.has(userId)) return;
      const res = await attemptStageClaim(ctx, {
        userId,
        stage,
        now,
        delayMs: queued * SEND_SPACING_MS,
      });
      if (res.outcome === "claimed") {
        claimedUsersThisTick.add(userId);
        claimed[stage] = (claimed[stage] ?? 0) + 1;
        queued += 1;
      } else if (res.reason !== "already_handled" && res.reason !== "holdout") {
        skipped[res.reason] = (skipped[res.reason] ?? 0) + 1;
      }
    };

    // 1. S0 fallback for signups in the last 6h (catches dropped 60s schedules
    //    and enrolls accounts inserted via `recordTermsAcceptance`).
    const s0Since = Math.max(cutoff, now - LIFECYCLE_S0_MAX_AGE_MS);
    const s0Until = now - S0_SCHEDULE_DELAY_MS;
    if (s0Until >= s0Since) {
      const recentUsers = await ctx.db
        .query("users")
        .withIndex("by_firstSeenAt", (q) =>
          q.gte("firstSeenAt", s0Since).lte("firstSeenAt", s0Until),
        )
        .take(SCAN_BATCH);
      for (const user of recentUsers) {
        // Backfill enrollment if signup bypassed `ensureRecord` (e.g. /pro
        // `recordTermsAcceptance`). Leaves `emailVerifiedAt` unset until verified.
        await enrollNewAccountIfEligible(ctx, {
          userId: user.userId,
          emailVerified: false,
          now,
          scheduleS0: false,
        });
        await runCandidate(user.userId, "s0");
      }
    }

    // 2. S1 (+24h to +72h setup nudge for accounts with no trial and no follow)
    const s1Since = Math.max(cutoff, now - LIFECYCLE_S1_MAX_AGE_MS);
    const s1Until = now - LIFECYCLE_S1_DELAY_MS;
    if (s1Until >= s1Since) {
      const s1Users = await ctx.db
        .query("users")
        .withIndex("by_firstSeenAt", (q) =>
          q.gt("firstSeenAt", s1Since).lte("firstSeenAt", s1Until),
        )
        .take(SCAN_BATCH);
      for (const user of s1Users) {
        await runCandidate(user.userId, "s1");
      }
    }

    // 3. S2 (strictly trial day 6: startedAt + 5d <= now < startedAt + 6d)
    const s2Trials = await ctx.db
      .query("digestTrials")
      .withIndex("by_startedAt", (q) =>
        q
          .gt("startedAt", now - LIFECYCLE_S2_END_OFFSET_MS)
          .lte("startedAt", now - LIFECYCLE_S2_START_OFFSET_MS),
      )
      .take(SCAN_BATCH);
    for (const trial of s2Trials) {
      await runCandidate(trial.userId, "s2");
    }

    // 4. S3 (day after trial ends: endsAt <= now < endsAt + 48h)
    const s3Trials = await ctx.db
      .query("digestTrials")
      .withIndex("by_endsAt", (q) =>
        q.gt("endsAt", now - LIFECYCLE_S3_WINDOW_MS).lte("endsAt", now),
      )
      .take(SCAN_BATCH);
    for (const trial of s3Trials) {
      await runCandidate(trial.userId, "s3");
    }

    // 5. S4 (day 14-21, not back since day 7, with followed-country intelHistory)
    const s4Since = Math.max(cutoff, now - LIFECYCLE_S4_END_OFFSET_MS);
    const s4Until = now - LIFECYCLE_S4_START_OFFSET_MS;
    if (s4Until >= s4Since) {
      const s4Users = await ctx.db
        .query("users")
        .withIndex("by_firstSeenAt", (q) =>
          q.gt("firstSeenAt", s4Since).lte("firstSeenAt", s4Until),
        )
        .take(SCAN_BATCH);
      for (const user of s4Users) {
        await runCandidate(user.userId, "s4");
      }
    }

    const result = { enabled, abandoned, retried, claimed, skipped };
    console.log(JSON.stringify({ event: "lifecycle_email_scan", ...result }));
    return result;
  },
});

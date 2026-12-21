import { v } from "convex/values";
import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { internalMutation, type MutationCtx } from "../_generated/server";
import { isAccountDeleting } from "../accountDeletion/guard";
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
  holdRetryDelayMs,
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
  type LifecyclePreloadedDocs,
  type LifecycleSkipReason,
} from "./send";

const SCAN_BATCH = 40;
const S4_SCAN_BATCH = 25;
const TIE_DRAIN_BATCH = 120;

const STAGE_CURSORS: Record<LifecycleStage, string> = {
  s0: "lifecycle_scan_s0_cursor",
  s1: "lifecycle_scan_s1_cursor",
  s2: "lifecycle_scan_s2_cursor",
  s3: "lifecycle_scan_s3_cursor",
  s4: "lifecycle_scan_s4_cursor",
};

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

async function drainSameTimestampTail<T extends { _id: string }>(
  rows: T[],
  batchSize: number,
  getTs: (row: T) => number,
  fetchTiedAt: (ts: number) => Promise<T[]>,
): Promise<{ rows: T[]; nextCursorOverride: number | null }> {
  if (rows.length < batchSize) return { rows, nextCursorOverride: null };
  const firstTs = getTs(rows[0]!);
  const lastTs = getTs(rows[rows.length - 1]!);
  if (firstTs !== lastTs) return { rows, nextCursorOverride: null };
  const tied = await fetchTiedAt(lastTs);
  const seen = new Set(rows.map((r) => r._id));
  const extra = tied.filter((r) => !seen.has(r._id));
  return { rows: [...rows, ...extra], nextCursorOverride: lastTs + 1 };
}

async function readCursor(ctx: MutationCtx, name: string): Promise<number> {
  const row = await ctx.db
    .query("counters")
    .withIndex("by_name", (q) => q.eq("name", name))
    .unique();
  return row?.value ?? 0;
}

async function writeCursor(ctx: MutationCtx, name: string, value: number): Promise<void> {
  const row = await ctx.db
    .query("counters")
    .withIndex("by_name", (q) => q.eq("name", name))
    .unique();
  if (row) await ctx.db.patch(row._id, { value });
  else await ctx.db.insert("counters", { name, value });
}

async function attemptStageClaim(
  ctx: MutationCtx,
  args: {
    userId: string;
    stage: LifecycleStage;
    now: number;
    delayMs: number;
    holdExpiresAt?: number;
    existingHeldId?: Id<"lifecycleEmails">;
    respectHoldBackoff?: boolean;
    preloaded?: LifecyclePreloadedDocs;
    s4CountryActivityCache?: Map<string, boolean>;
  },
): Promise<ClaimAttemptResult> {
  const existingRow = args.existingHeldId
    ? await ctx.db.get(args.existingHeldId)
    : await ctx.db
        .query("lifecycleEmails")
        .withIndex("by_userId_stage", (q) =>
          q.eq("userId", args.userId).eq("stage", args.stage),
        )
        .first();
  if (
    args.respectHoldBackoff &&
    existingRow?.status === "held" &&
    (existingRow.nextAttemptAt ?? 0) > args.now
  ) {
    return {
      outcome: "deferred",
      reason: (existingRow.skippedReason as LifecycleSkipReason | undefined) ?? "daily_cap",
    };
  }
  const heldId = existingRow?.status === "held" ? existingRow._id : undefined;

  const verdict = await evaluateLifecycleEligibility(ctx, {
    userId: args.userId,
    stage: args.stage,
    now: args.now,
    mode: "scan",
    preloaded: { ...args.preloaded, ledgerRow: existingRow },
    s4CountryActivityCache: args.s4CountryActivityCache,
  });

  // Persist assignment with the decision, including the no-send arm. A
  // re-held claim retains its original arm and clock through every retry.
  const experiment = verdict.s1Experiment ? { s1Experiment: verdict.s1Experiment } : {};
  if (!verdict.ok) {
    if (verdict.retryWithinWindow) {
      const nextAttemptAt = args.now + holdRetryDelayMs(args.stage, verdict.reason);
      if (heldId) {
        const currentExpires = existingRow?.expiresAt;
        const expiresAt =
          args.holdExpiresAt !== undefined &&
          (currentExpires === undefined || args.holdExpiresAt > currentExpires)
            ? args.holdExpiresAt
            : currentExpires;
        await ctx.db.patch(heldId, {
          skippedReason: verdict.reason,
          nextAttemptAt,
          ...(expiresAt !== undefined ? { expiresAt } : {}),
        });
      } else if (
        !existingRow &&
        args.holdExpiresAt !== undefined &&
        args.holdExpiresAt > args.now
      ) {
        await ctx.db.insert("lifecycleEmails", {
          userId: args.userId,
          stage: args.stage,
          status: "held",
          claimedAt: args.now,
          expiresAt: args.holdExpiresAt,
          nextAttemptAt,
          skippedReason: verdict.reason,
        });
      }
      return { outcome: "deferred", reason: verdict.reason };
    }
    if (heldId) {
      if (SKIP_WITHOUT_LEDGER_ROW.has(verdict.reason) &&
          (!existingRow?.s1Experiment || verdict.reason === "account_deleting")) {
        await ctx.db.delete(heldId);
      } else {
        await ctx.db.patch(heldId, {
          status: "skipped",
          ...experiment,
          skippedReason: verdict.reason,
          expiresAt: undefined,
          nextAttemptAt: undefined,
        });
      }
    } else if (!existingRow && !SKIP_WITHOUT_LEDGER_ROW.has(verdict.reason)) {
      await ctx.db.insert("lifecycleEmails", {
        userId: args.userId,
        stage: args.stage,
        status: "skipped",
        ...experiment,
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

  const nextClaimAttemptAt = args.now + LIFECYCLE_CLAIM_LEASE_MS;
  if (heldId) {
    await ctx.db.patch(heldId, {
      status: "claimed",
      ...experiment,
      claimedAt: args.now,
      attemptAt: args.now,
      nextAttemptAt: nextClaimAttemptAt,
      expiresAt: undefined,
      skippedReason: undefined,
      idempotencyKey: `lifecycle/${args.userId}/${args.stage}`,
    });
  } else {
    await ctx.db.insert("lifecycleEmails", {
      userId: args.userId,
      stage: args.stage,
      status: "claimed",
      ...experiment,
      claimedAt: args.now,
      attemptAt: args.now,
      nextAttemptAt: nextClaimAttemptAt,
      idempotencyKey: `lifecycle/${args.userId}/${args.stage}`,
    });
  }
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

    const expiredClaims = await ctx.db
      .query("lifecycleEmails")
      .withIndex("by_status_claimedAt", (q) =>
        q.eq("status", "claimed").lt("claimedAt", now - LIFECYCLE_CLAIM_RETRY_MAX_AGE_MS),
      )
      .take(SCAN_BATCH);
    for (const claim of expiredClaims) {
      const lastAttempt = claim.attemptAt ?? claim.claimedAt;
      if (now - lastAttempt < LIFECYCLE_CLAIM_LEASE_MS) continue;
      await ctx.db.patch(claim._id, {
        status: "abandoned",
        skippedReason: "retry_window_expired",
        payload: undefined,
        expiresAt: undefined,
        nextAttemptAt: undefined,
      });
      abandoned += 1;
    }

    if (!enabled) {
      // A global pause must not require enabling delivery to finish a rollback.
      // Held rows have no in-flight payload. Claimed rows expire above.
      if (!process.env.LIFECYCLE_S1_BRIEF_START_MS) {
        const stopped = await ctx.db.query("lifecycleEmails")
          .withIndex("by_status_s1_assigned", q => q.eq("status", "held").gt("s1Experiment.assignedAt", 0))
          .take(SCAN_BATCH);
        for (const row of stopped) {
          await ctx.db.patch(row._id, {
            status: "skipped", skippedReason: "s1_experiment_stopped", nextAttemptAt: undefined, expiresAt: undefined,
          });
        }
        if (stopped.length) skipped.s1_experiment_stopped = stopped.length;
      }
      const result = { enabled, abandoned, retried, claimed, skipped };
      console.log(JSON.stringify({ event: "lifecycle_email_scan", ...result }));
      return result;
    }

    const claimedUsersThisTick = new Set<string>();
    const dueClaims = await ctx.db
      .query("lifecycleEmails")
      .withIndex("by_status_nextAttemptAt", (q) =>
        q.eq("status", "claimed").lte("nextAttemptAt", now),
      )
      .take(SCAN_BATCH);
    for (const claim of dueClaims) {
      const lastAttempt = claim.attemptAt ?? claim.claimedAt;
      if (now - lastAttempt < LIFECYCLE_CLAIM_LEASE_MS) {
        await ctx.db.patch(claim._id, {
          nextAttemptAt: lastAttempt + LIFECYCLE_CLAIM_LEASE_MS,
        });
        continue;
      }
      if (now - claim.claimedAt > LIFECYCLE_CLAIM_RETRY_MAX_AGE_MS) {
        await ctx.db.patch(claim._id, {
          status: "abandoned",
          skippedReason: "retry_window_expired",
          payload: undefined,
          expiresAt: undefined,
          nextAttemptAt: undefined,
        });
        abandoned += 1;
        continue;
      }
      await ctx.db.patch(claim._id, {
        attemptAt: now,
        nextAttemptAt: now + LIFECYCLE_CLAIM_LEASE_MS,
      });
      await ctx.scheduler.runAfter(
        queued * SEND_SPACING_MS,
        internal.lifecycle.send.sendLifecycleEmail,
        { userId: claim.userId, stage: claim.stage },
      );
      claimedUsersThisTick.add(claim.userId);
      queued += 1;
      retried += 1;
    }

    const cutoff = getEffectiveLifecycleCutoffMs();
    const s4CountryActivityCache = new Map<string, boolean>();

    const runCandidate = async (
      userId: string,
      stage: LifecycleStage,
      opts: {
        holdExpiresAt?: number;
        existingHeldId?: Id<"lifecycleEmails">;
        respectHoldBackoff?: boolean;
        preloaded?: LifecyclePreloadedDocs;
      } = {},
    ) => {
      if (claimedUsersThisTick.has(userId)) {
        const nextAttemptAt = now + holdRetryDelayMs(stage, "daily_cap");
        if (opts.existingHeldId) {
          await ctx.db.patch(opts.existingHeldId, {
            skippedReason: "daily_cap",
            nextAttemptAt,
          });
        } else if (opts.holdExpiresAt !== undefined && opts.holdExpiresAt > now) {
          const [deleting, existing, enrollment] = await Promise.all([
            isAccountDeleting(ctx, userId),
            ctx.db
              .query("lifecycleEmails")
              .withIndex("by_userId_stage", (q) => q.eq("userId", userId).eq("stage", stage))
              .first(),
            opts.preloaded?.enrollment !== undefined
              ? Promise.resolve(opts.preloaded.enrollment)
              : ctx.db
                  .query("lifecycleEnrollments")
                  .withIndex("by_userId", (q) => q.eq("userId", userId))
                  .first(),
          ]);
          if (!deleting && !existing && enrollment?.cohort === "treatment") {
            await ctx.db.insert("lifecycleEmails", {
              userId,
              stage,
              status: "held",
              claimedAt: now,
              expiresAt: opts.holdExpiresAt,
              nextAttemptAt,
              skippedReason: "daily_cap",
            });
          }
        }
        skipped.daily_cap = (skipped.daily_cap ?? 0) + 1;
        return;
      }
      const res = await attemptStageClaim(ctx, {
        userId,
        stage,
        now,
        delayMs: queued * SEND_SPACING_MS,
        holdExpiresAt: opts.holdExpiresAt,
        existingHeldId: opts.existingHeldId,
        respectHoldBackoff: opts.respectHoldBackoff,
        preloaded: opts.preloaded,
        s4CountryActivityCache,
      });
      if (res.outcome === "claimed") {
        claimedUsersThisTick.add(userId);
        claimed[stage] = (claimed[stage] ?? 0) + 1;
        queued += 1;
      } else if (res.reason !== "already_handled" && res.reason !== "holdout") {
        skipped[res.reason] = (skipped[res.reason] ?? 0) + 1;
      }
    };

    const heldRows = await ctx.db
      .query("lifecycleEmails")
      .withIndex("by_status_nextAttemptAt", (q) =>
        q.eq("status", "held").lte("nextAttemptAt", now),
      )
      .take(SCAN_BATCH);
    for (const held of heldRows) {
      if (now >= (held.expiresAt ?? 0)) {
        if (held.s1Experiment) {
          await ctx.db.patch(held._id, {
            status: "skipped", skippedReason: "window_closed", nextAttemptAt: undefined, expiresAt: undefined,
          });
        } else {
          await ctx.db.delete(held._id);
        }
        continue;
      }
      await runCandidate(held.userId, held.stage, { existingHeldId: held._id });
    }

    const [s0Cur, s1Cur, s2Cur, s3Cur, s4Cur] = await Promise.all([
      readCursor(ctx, STAGE_CURSORS.s0),
      readCursor(ctx, STAGE_CURSORS.s1),
      readCursor(ctx, STAGE_CURSORS.s2),
      readCursor(ctx, STAGE_CURSORS.s3),
      readCursor(ctx, STAGE_CURSORS.s4),
    ]);

    const s0Since = Math.max(cutoff, now - LIFECYCLE_S0_MAX_AGE_MS, s0Cur);
    const s0Until = now - S0_SCHEDULE_DELAY_MS;
    const s1Since = Math.max(cutoff, now - LIFECYCLE_S1_MAX_AGE_MS, s1Cur);
    const s1Until = now - LIFECYCLE_S1_DELAY_MS;
    const s2Since = Math.max(now - LIFECYCLE_S2_END_OFFSET_MS, s2Cur);
    const s2Until = now - LIFECYCLE_S2_START_OFFSET_MS;
    const s3Since = Math.max(now - LIFECYCLE_S3_WINDOW_MS, s3Cur);
    const s3Until = now;
    const s4Since = Math.max(cutoff, now - LIFECYCLE_S4_END_OFFSET_MS, s4Cur);
    const s4Until = now - LIFECYCLE_S4_START_OFFSET_MS;

    const [rawRecentUsers, rawS1Users, rawS2Trials, rawS3Trials, rawS4Users] = await Promise.all([
      s0Until >= s0Since
        ? ctx.db
            .query("users")
            .withIndex("by_firstSeenAt", (q) =>
              q.gte("firstSeenAt", s0Since).lte("firstSeenAt", s0Until),
            )
            .take(SCAN_BATCH)
        : Promise.resolve([]),
      s1Until >= s1Since
        ? ctx.db
            .query("users")
            .withIndex("by_firstSeenAt", (q) =>
              q.gte("firstSeenAt", s1Since).lte("firstSeenAt", s1Until),
            )
            .take(SCAN_BATCH)
        : Promise.resolve([]),
      s2Until >= s2Since
        ? ctx.db
            .query("digestTrials")
            .withIndex("by_startedAt", (q) =>
              q.gte("startedAt", s2Since).lte("startedAt", s2Until),
            )
            .take(SCAN_BATCH)
        : Promise.resolve([]),
      s3Until >= s3Since
        ? ctx.db
            .query("digestTrials")
            .withIndex("by_endsAt", (q) =>
              q.gte("endsAt", s3Since).lte("endsAt", s3Until),
            )
            .take(SCAN_BATCH)
        : Promise.resolve([]),
      s4Until >= s4Since
        ? ctx.db
            .query("users")
            .withIndex("by_firstSeenAt", (q) =>
              q.gte("firstSeenAt", s4Since).lte("firstSeenAt", s4Until),
            )
            .take(S4_SCAN_BATCH)
        : Promise.resolve([]),
    ]);

    const [s0Batch, s1Batch, s2Batch, s3Batch, s4Batch] = await Promise.all([
      drainSameTimestampTail(rawRecentUsers, SCAN_BATCH, (u) => u.firstSeenAt, (ts) =>
        ctx.db
          .query("users")
          .withIndex("by_firstSeenAt", (q) => q.eq("firstSeenAt", ts))
          .take(TIE_DRAIN_BATCH),
      ),
      drainSameTimestampTail(rawS1Users, SCAN_BATCH, (u) => u.firstSeenAt, (ts) =>
        ctx.db
          .query("users")
          .withIndex("by_firstSeenAt", (q) => q.eq("firstSeenAt", ts))
          .take(TIE_DRAIN_BATCH),
      ),
      drainSameTimestampTail(rawS2Trials, SCAN_BATCH, (t) => t.startedAt, (ts) =>
        ctx.db
          .query("digestTrials")
          .withIndex("by_startedAt", (q) => q.eq("startedAt", ts))
          .take(TIE_DRAIN_BATCH),
      ),
      drainSameTimestampTail(rawS3Trials, SCAN_BATCH, (t) => t.endsAt, (ts) =>
        ctx.db
          .query("digestTrials")
          .withIndex("by_endsAt", (q) => q.eq("endsAt", ts))
          .take(TIE_DRAIN_BATCH),
      ),
      drainSameTimestampTail(rawS4Users, S4_SCAN_BATCH, (u) => u.firstSeenAt, (ts) =>
        ctx.db
          .query("users")
          .withIndex("by_firstSeenAt", (q) => q.eq("firstSeenAt", ts))
          .take(TIE_DRAIN_BATCH),
      ),
    ]);

    for (const user of s0Batch.rows) {
      const enrolled = await enrollNewAccountIfEligible(ctx, {
        userId: user.userId,
        emailVerified: false,
        now,
        scheduleS0: false,
      });
      if (!enrolled || enrolled.cohort !== "treatment") continue;
      await runCandidate(user.userId, "s0", {
        holdExpiresAt: user.firstSeenAt + LIFECYCLE_S0_MAX_AGE_MS,
        respectHoldBackoff: true,
        preloaded: { user },
      });
    }

    for (const user of s1Batch.rows) {
      await runCandidate(user.userId, "s1", {
        holdExpiresAt: user.firstSeenAt + LIFECYCLE_S1_MAX_AGE_MS,
        respectHoldBackoff: true,
        preloaded: { user },
      });
    }

    for (const trial of s2Batch.rows) {
      await runCandidate(trial.userId, "s2", {
        holdExpiresAt: trial.startedAt + LIFECYCLE_S2_END_OFFSET_MS,
        respectHoldBackoff: true,
        preloaded: { trial },
      });
    }

    for (const trial of s3Batch.rows) {
      await runCandidate(trial.userId, "s3", {
        holdExpiresAt: trial.endsAt + LIFECYCLE_S3_WINDOW_MS,
        respectHoldBackoff: true,
        preloaded: { trial },
      });
    }

    for (const user of s4Batch.rows) {
      await runCandidate(user.userId, "s4", {
        holdExpiresAt: user.firstSeenAt + LIFECYCLE_S4_END_OFFSET_MS,
        respectHoldBackoff: true,
        preloaded: { user },
      });
    }

    const nextCursor = (
      rows: ReadonlyArray<{ ts: number }>,
      until: number,
      since: number,
      nextCursorOverride: number | null,
      batchSize = SCAN_BATCH,
    ): number | null => {
      if (until < since) return null;
      if (nextCursorOverride !== null) return nextCursorOverride;
      return rows.length === batchSize ? rows[rows.length - 1]!.ts : until;
    };

    const cursorUpdates: Array<[LifecycleStage, number | null]> = [
      [
        "s0",
        nextCursor(
          rawRecentUsers.map((u) => ({ ts: u.firstSeenAt })),
          s0Until,
          s0Since,
          s0Batch.nextCursorOverride,
        ),
      ],
      [
        "s1",
        nextCursor(
          rawS1Users.map((u) => ({ ts: u.firstSeenAt })),
          s1Until,
          s1Since,
          s1Batch.nextCursorOverride,
        ),
      ],
      [
        "s2",
        nextCursor(
          rawS2Trials.map((t) => ({ ts: t.startedAt })),
          s2Until,
          s2Since,
          s2Batch.nextCursorOverride,
        ),
      ],
      [
        "s3",
        nextCursor(
          rawS3Trials.map((t) => ({ ts: t.endsAt })),
          s3Until,
          s3Since,
          s3Batch.nextCursorOverride,
        ),
      ],
      [
        "s4",
        nextCursor(
          rawS4Users.map((u) => ({ ts: u.firstSeenAt })),
          s4Until,
          s4Since,
          s4Batch.nextCursorOverride,
          S4_SCAN_BATCH,
        ),
      ],
    ];
    for (const [stage, value] of cursorUpdates) {
      if (value !== null) await writeCursor(ctx, STAGE_CURSORS[stage], value);
    }

    const result = { enabled, abandoned, retried, claimed, skipped };
    console.log(JSON.stringify({ event: "lifecycle_email_scan", ...result }));
    return result;
  },
});

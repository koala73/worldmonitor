import { v } from "convex/values";
import { internal } from "../_generated/api";
import { internalMutation, internalQuery } from "../_generated/server";
import { ResendSendError } from "../lib/resendEmail";
import {
  DIGEST_EXPERIMENT_ID,
  type DigestRenderedData,
  type StoredEmailPayload,
  readoutPhaseValidator,
  readoutRunKindValidator,
  readoutVerdictValidator,
  storedEmailPayloadValidator,
} from "./types";

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

export const READOUT_RETRY_MAX_AGE_MS = 20 * HOUR_MS;
export const READOUT_RETRY_DELAYS_MS: readonly number[] = [
  15 * MINUTE_MS,
  1 * HOUR_MS,
  3 * HOUR_MS,
  6 * HOUR_MS,
];
export const MAX_DIGEST_PAYLOAD_BYTES = 512 * 1024;
export const BLOB_RETENTION_DAYS = 90;
const PRUNE_BATCH_SIZE = 500;

export function isRetryableResendError(err: unknown): boolean {
  if (!(err instanceof ResendSendError)) return true;
  if (err.status === 408 || err.status === 429 || err.status >= 500) return true;
  if (err.status === 409 && err.body.toLowerCase().includes("concurrent_idempotent_requests")) {
    return true;
  }
  return false;
}

export function utf8ByteLength(str: string): number {
  return new TextEncoder().encode(str).byteLength;
}

/**
 * Enforces the 512 KB serialized payload guard before storing a digest row in
 * Convex (well inside Convex's 1 MiB document cap). Trims overflow detail rows
 * deterministically with a clear truncation note if ever approached.
 */
export function enforceDigestSizeBound(
  payload: StoredEmailPayload,
  renderedData: DigestRenderedData,
  maxBytes = MAX_DIGEST_PAYLOAD_BYTES,
): { payload: StoredEmailPayload; renderedData: DigestRenderedData; trimmed: boolean } {
  const totalBytes = (p: StoredEmailPayload, d: DigestRenderedData) =>
    utf8ByteLength(JSON.stringify({ p, d }));

  if (totalBytes(payload, renderedData) <= maxBytes) {
    return { payload, renderedData, trimmed: false };
  }

  // Clone and progressively trim detail slot lists/tables in renderedData first
  const nextData: DigestRenderedData = JSON.parse(JSON.stringify(renderedData));
  for (const section of nextData.detailSections) {
    for (const slot of section.slots) {
      if (slot.kind === "table" && slot.rows.length > 10) {
        const omitted = slot.rows.length - 10;
        slot.rows = slot.rows.slice(0, 10);
        slot.note = `${slot.note ? `${slot.note} · ` : ""}${omitted} rows omitted for storage budget`;
      } else if (slot.kind === "list" && slot.items.length > 10) {
        const omitted = slot.items.length - 10;
        slot.items = slot.items.slice(0, 10);
        slot.note = `${slot.note ? `${slot.note} · ` : ""}${omitted} items omitted for storage budget`;
      }
    }
  }

  let nextPayload: StoredEmailPayload = { ...payload };
  if (totalBytes(nextPayload, nextData) > maxBytes) {
    const htmlCap = Math.max(4096, Math.floor(maxBytes * 0.45));
    const textCap = Math.max(2048, Math.floor(maxBytes * 0.15));
    if (utf8ByteLength(nextPayload.html) > htmlCap) {
      nextPayload = {
        ...nextPayload,
        html: `${nextPayload.html.slice(0, htmlCap - 80)}\n<!-- truncated to stay within digest storage budget -->`,
      };
    }
    if (utf8ByteLength(nextPayload.text) > textCap) {
      nextPayload = {
        ...nextPayload,
        text: `${nextPayload.text.slice(0, textCap - 80)}\n[truncated to stay within digest storage budget]`,
      };
    }
  }

  return { payload: nextPayload, renderedData: nextData, trimmed: true };
}

export const recordEvaluation = internalMutation({
  args: {
    experimentId: v.string(),
    period: v.string(),
    evaluatedAt: v.number(),
    verdict: readoutVerdictValidator,
    phase: readoutPhaseValidator,
    needsAction: v.boolean(),
    nextAction: v.optional(v.string()),
    cause: v.optional(v.string()),
    evaluation: v.any(),
    snapshot: v.optional(v.any()),
    incrementCatchupRetry: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const existing = await ctx.db
      .query("readoutRuns")
      .withIndex("by_experiment_period", (q) =>
        q.eq("experimentId", args.experimentId).eq("period", args.period),
      )
      .first();

    const catchupRetries = args.incrementCatchupRetry
      ? (existing?.catchupRetries ?? 0) + 1
      : (existing?.catchupRetries ?? 0);

    const fields = {
      kind: "evaluation" as const,
      evaluatedAt: args.evaluatedAt,
      verdict: args.verdict,
      phase: args.phase,
      needsAction: args.needsAction,
      nextAction: args.nextAction,
      cause: args.cause,
      evaluation: args.evaluation,
      snapshot: args.snapshot,
      catchupRetries,
    };

    if (existing) {
      await ctx.db.patch(existing._id, fields);
      return existing._id;
    }

    return await ctx.db.insert("readoutRuns", {
      experimentId: args.experimentId,
      period: args.period,
      ...fields,
    });
  },
});

export const getEvaluationByPeriod = internalQuery({
  args: {
    experimentId: v.string(),
    period: v.string(),
  },
  handler: async (ctx, args) => {
    return await ctx.db
      .query("readoutRuns")
      .withIndex("by_experiment_period", (q) =>
        q.eq("experimentId", args.experimentId).eq("period", args.period),
      )
      .first();
  },
});

export const getLatestEvaluation = internalQuery({
  args: {
    experimentId: v.string(),
  },
  handler: async (ctx, args) => {
    return await ctx.db
      .query("readoutRuns")
      .withIndex("by_experiment_evaluatedAt", (q) => q.eq("experimentId", args.experimentId))
      .order("desc")
      .first();
  },
});

export const getPreviousEvaluationWithSnapshot = internalQuery({
  args: {
    experimentId: v.string(),
    beforePeriod: v.string(),
  },
  handler: async (ctx, args) => {
    const rows = await ctx.db
      .query("readoutRuns")
      .withIndex("by_experiment_period", (q) =>
        q.eq("experimentId", args.experimentId).lt("period", args.beforePeriod),
      )
      .order("desc")
      .take(8);
    return rows.find((row) => row.snapshot !== undefined) ?? null;
  },
});

export const getFinalDeliveredRow = internalQuery({
  args: {
    experimentId: v.string(),
  },
  handler: async (ctx, args) => {
    const rows = await ctx.db
      .query("readoutRuns")
      .withIndex("by_experiment_evaluatedAt", (q) => q.eq("experimentId", args.experimentId))
      .order("desc")
      .take(12);
    return rows.find((row) => typeof row.finalDeliveredDate === "string") ?? null;
  },
});

export const getDigestByDate = internalQuery({
  args: {
    date: v.string(),
  },
  handler: async (ctx, args) => {
    return await ctx.db
      .query("readoutRuns")
      .withIndex("by_experiment_period", (q) =>
        q.eq("experimentId", DIGEST_EXPERIMENT_ID).eq("period", args.date),
      )
      .first();
  },
});

export const getLatestSentDigest = internalQuery({
  args: {},
  handler: async (ctx) => {
    const rows = await ctx.db
      .query("readoutRuns")
      .withIndex("by_experiment_evaluatedAt", (q) => q.eq("experimentId", DIGEST_EXPERIMENT_ID))
      .order("desc")
      .take(14);
    return rows.find((row) => row.status === "sent") ?? null;
  },
});

export const getDeliveryState = internalQuery({
  args: {
    experimentId: v.string(),
    period: v.string(),
  },
  handler: async (ctx, args) => {
    return await ctx.db
      .query("readoutRuns")
      .withIndex("by_experiment_period", (q) =>
        q.eq("experimentId", args.experimentId).eq("period", args.period),
      )
      .first();
  },
});

export const claimSendPayload = internalMutation({
  args: {
    experimentId: v.string(),
    period: v.string(),
    kind: readoutRunKindValidator,
    now: v.number(),
    payload: storedEmailPayloadValidator,
    renderedData: v.optional(v.any()),
  },
  handler: async (ctx, args) => {
    const existing = await ctx.db
      .query("readoutRuns")
      .withIndex("by_experiment_period", (q) =>
        q.eq("experimentId", args.experimentId).eq("period", args.period),
      )
      .first();

    if (existing) {
      if (existing.status === "sent") {
        return { outcome: "already_sent" as const };
      }
      if (existing.status === "abandoned") {
        return { outcome: "retry_window_expired" as const };
      }
      const claimedAt = existing.claimedAt ?? existing.evaluatedAt;
      if (args.now - claimedAt > READOUT_RETRY_MAX_AGE_MS || !existing.payload) {
        await ctx.db.patch(existing._id, {
          status: "abandoned",
          nextRetryAt: undefined,
        });
        return { outcome: "retry_window_expired" as const };
      }
      return {
        outcome: "reused" as const,
        payload: existing.payload,
        renderedData: existing.renderedData,
      };
    }

    let payloadToStore = args.payload;
    let renderedToStore = args.renderedData;
    if (args.kind === "digest" && args.renderedData) {
      const bounded = enforceDigestSizeBound(args.payload, args.renderedData as DigestRenderedData);
      payloadToStore = bounded.payload;
      renderedToStore = bounded.renderedData;
    }

    await ctx.db.insert("readoutRuns", {
      experimentId: args.experimentId,
      period: args.period,
      kind: args.kind,
      evaluatedAt: args.now,
      status: "pending",
      claimedAt: args.now,
      retryCount: 0,
      payload: payloadToStore,
      renderedData: renderedToStore,
    });

    return {
      outcome: "claimed" as const,
      payload: payloadToStore,
      renderedData: renderedToStore,
    };
  },
});

export const scheduleReadoutRetry = internalMutation({
  args: {
    experimentId: v.string(),
    period: v.string(),
    now: v.number(),
    fromAttempt: v.number(),
  },
  handler: async (ctx, args) => {
    const existing = await ctx.db
      .query("readoutRuns")
      .withIndex("by_experiment_period", (q) =>
        q.eq("experimentId", args.experimentId).eq("period", args.period),
      )
      .first();

    if (!existing || existing.status === "abandoned") {
      return { outcome: "exhausted" as const };
    }
    if (existing.status === "sent") {
      return { outcome: "already_sent" as const };
    }

    const currentRetryCount = existing.retryCount ?? 0;
    if (currentRetryCount > args.fromAttempt && (existing.nextRetryAt ?? 0) > args.now) {
      return { outcome: "already_scheduled" as const, nextRetryAt: existing.nextRetryAt! };
    }

    const delayMs = READOUT_RETRY_DELAYS_MS[currentRetryCount];
    const claimedAt = existing.claimedAt ?? existing.evaluatedAt;
    if (
      delayMs === undefined ||
      args.now + delayMs - claimedAt > READOUT_RETRY_MAX_AGE_MS ||
      !existing.payload
    ) {
      await ctx.db.patch(existing._id, {
        status: "abandoned",
        nextRetryAt: undefined,
      });
      return { outcome: "exhausted" as const };
    }

    const nextAttempt = currentRetryCount + 1;
    const nextRetryAt = args.now + delayMs;
    await ctx.db.patch(existing._id, {
      retryCount: nextAttempt,
      nextRetryAt,
    });

    await ctx.scheduler.runAfter(delayMs, internal.readouts.dispatch.retryReadoutDelivery, {
      experimentId: args.experimentId,
      period: args.period,
      retryAttempt: nextAttempt,
    });

    return { outcome: "scheduled" as const, nextAttempt, nextRetryAt };
  },
});

export const abandonSendPayload = internalMutation({
  args: {
    experimentId: v.string(),
    period: v.string(),
    now: v.number(),
    force: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const existing = await ctx.db
      .query("readoutRuns")
      .withIndex("by_experiment_period", (q) =>
        q.eq("experimentId", args.experimentId).eq("period", args.period),
      )
      .first();
    if (!existing || existing.status !== "pending") return false;
    const claimedAt = existing.claimedAt ?? existing.evaluatedAt;
    const expired = args.now - claimedAt > READOUT_RETRY_MAX_AGE_MS || !existing.payload;
    if (!args.force && !expired) return false;
    await ctx.db.patch(existing._id, {
      status: "abandoned",
      nextRetryAt: undefined,
    });
    return true;
  },
});

export const markSendDelivered = internalMutation({
  args: {
    experimentId: v.string(),
    period: v.string(),
    now: v.number(),
    resendId: v.optional(v.string()),
    keepPayload: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const existing = await ctx.db
      .query("readoutRuns")
      .withIndex("by_experiment_period", (q) =>
        q.eq("experimentId", args.experimentId).eq("period", args.period),
      )
      .first();
    if (!existing || existing.status === "sent") return false;

    await ctx.db.patch(existing._id, {
      status: "sent",
      sentAt: args.now,
      resendId: args.resendId,
      sendCount: (existing.sendCount ?? 0) + 1,
      nextRetryAt: undefined,
      ...(args.keepPayload ? {} : { payload: undefined }),
    });
    return true;
  },
});

/**
 * Atomically replaces a delivered digest row AFTER a `forceMode: "recompute"`
 * send has succeeded (2xx from Resend). Preserves `previousResendId` and
 * increments `sendCount` so `get_digest(date)` always matches the latest email
 * delivered to the owner inbox without risking corruption if Resend fails.
 */
export const replaceDeliveredDigestAfterForce = internalMutation({
  args: {
    date: v.string(),
    now: v.number(),
    resendId: v.optional(v.string()),
    payload: storedEmailPayloadValidator,
    renderedData: v.any(),
  },
  handler: async (ctx, args) => {
    const bounded = enforceDigestSizeBound(args.payload, args.renderedData as DigestRenderedData);
    const existing = await ctx.db
      .query("readoutRuns")
      .withIndex("by_experiment_period", (q) =>
        q.eq("experimentId", DIGEST_EXPERIMENT_ID).eq("period", args.date),
      )
      .first();

    if (existing) {
      await ctx.db.patch(existing._id, {
        kind: "digest",
        evaluatedAt: args.now,
        status: "sent",
        sentAt: args.now,
        previousResendId: existing.resendId,
        resendId: args.resendId,
        sendCount: (existing.sendCount ?? 0) + 1,
        nextRetryAt: undefined,
        payload: bounded.payload,
        renderedData: bounded.renderedData,
        blobsPrunedAt: undefined,
      });
      return existing._id;
    }

    return await ctx.db.insert("readoutRuns", {
      experimentId: DIGEST_EXPERIMENT_ID,
      period: args.date,
      kind: "digest",
      evaluatedAt: args.now,
      status: "sent",
      claimedAt: args.now,
      sentAt: args.now,
      resendId: args.resendId,
      sendCount: 1,
      payload: bounded.payload,
      renderedData: bounded.renderedData,
    });
  },
});

export const markSpecsFinalDelivered = internalMutation({
  args: {
    digestDate: v.string(),
    specs: v.array(v.object({ experimentId: v.string(), period: v.string() })),
  },
  handler: async (ctx, args) => {
    let stamped = 0;
    for (const item of args.specs) {
      const row = await ctx.db
        .query("readoutRuns")
        .withIndex("by_experiment_period", (q) =>
          q.eq("experimentId", item.experimentId).eq("period", item.period),
        )
        .first();
      if (row && !row.finalDeliveredDate) {
        await ctx.db.patch(row._id, { finalDeliveredDate: args.digestDate });
        stamped++;
      }
    }
    return stamped;
  },
});

/**
 * Daily bounded prune of raw HTML/text payloads on digest rows older than 90
 * days, retaining structured `renderedData` so `readoutRuns` scans stay well
 * below Convex's 16 MiB transaction read limit.
 */
export const pruneOldReadoutBlobs = internalMutation({
  args: { now: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const now = args.now ?? Date.now();
    const cutoff = now - BLOB_RETENTION_DAYS * DAY_MS;
    const rows = await ctx.db
      .query("readoutRuns")
      .withIndex("by_experiment_evaluatedAt", (q) =>
        q.eq("experimentId", DIGEST_EXPERIMENT_ID).lt("evaluatedAt", cutoff),
      )
      .order("desc")
      .take(PRUNE_BATCH_SIZE);

    let pruned = 0;
    for (const row of rows) {
      if (row.payload !== undefined) {
        await ctx.db.patch(row._id, { payload: undefined, blobsPrunedAt: now });
        pruned++;
      }
    }
    return { scanned: rows.length, pruned };
  },
});

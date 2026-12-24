import { v } from "convex/values";
import { internal } from "../_generated/api";
import type { Doc } from "../_generated/dataModel";
import { type ActionCtx, internalMutation, internalQuery, type QueryCtx } from "../_generated/server";
import { ResendSendError } from "../lib/resendEmail";
import { isDigestTrialEligible } from "../digestTrials";
import { isLifecycleSendingEnabled } from "../lifecycle/enrollment";
import {
  LIFECYCLE_CLAIM_LEASE_MS,
  LIFECYCLE_CLAIM_RETRY_MAX_AGE_MS,
  LIFECYCLE_S1_DELAY_MS,
  LIFECYCLE_S1_MAX_AGE_MS,
} from "../lifecycle/send";
import { compareSubscriptionsByCoverage, hasAccessAt } from "../payments/subscriptionHelpers";
import { renderDailyDigestEmail } from "./renderDigest";
import {
  DIGEST_EXPERIMENT_ID,
  type DetailSlot,
  type DigestRenderedData,
  type StoredEmailPayload,
  readoutPhaseValidator,
  readoutRunKindValidator,
  readoutVerdictValidator,
  storedEmailPayloadValidator,
} from "./types";
import { filterShadowCohortBrierRecords, findShadowCohortStart } from "../../shared/investigation-domain";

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
/** 20 × 512 KiB max stored row = 10 MiB, safely below Convex's 16 MiB transaction read cap. */
export const PRUNE_BATCH_SIZE = 20;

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

export function truncateUtf8(str: string, maxBytes: number): string {
  if (utf8ByteLength(str) <= maxBytes) return str;
  const suffix = "…";
  const budget = Math.max(0, maxBytes - utf8ByteLength(suffix));
  let bytes = 0;
  let out = "";
  for (const ch of str) {
    const chBytes = utf8ByteLength(ch);
    if (bytes + chBytes > budget) break;
    out += ch;
    bytes += chBytes;
  }
  return `${out}${suffix}`;
}

function trimSlotStrings(slot: DetailSlot, maxFieldBytes: number): DetailSlot {
  switch (slot.kind) {
    case "note":
      return {
        ...slot,
        lines: slot.lines.slice(0, 10).map((l) => truncateUtf8(l, maxFieldBytes)),
      };
    case "alert_card":
      return {
        ...slot,
        lines: slot.lines.slice(0, 10).map((l) => truncateUtf8(l, maxFieldBytes)),
      };
    case "facts":
      return {
        ...slot,
        rows: slot.rows.slice(0, 15).map((r) => ({
          label: truncateUtf8(r.label, 120),
          value: truncateUtf8(r.value, maxFieldBytes),
        })),
        ...(slot.note ? { note: truncateUtf8(slot.note, maxFieldBytes) } : {}),
      };
    case "table":
      return {
        ...slot,
        rows: slot.rows.slice(0, 10).map((row) => row.map((cell) => truncateUtf8(cell, maxFieldBytes))),
        ...(slot.note ? { note: truncateUtf8(slot.note, maxFieldBytes) } : {}),
      };
    case "list":
      return {
        ...slot,
        items: slot.items.slice(0, 10).map((it) => ({
          headline: truncateUtf8(it.headline, maxFieldBytes),
          meta: truncateUtf8(it.meta, maxFieldBytes),
        })),
        ...(slot.note ? { note: truncateUtf8(slot.note, maxFieldBytes) } : {}),
      };
    case "links":
      return {
        ...slot,
        links: slot.links.slice(0, 10).map((lk) => ({
          label: truncateUtf8(lk.label, 120),
          href: lk.href,
        })),
        ...(slot.note ? { note: truncateUtf8(slot.note, maxFieldBytes) } : {}),
      };
  }
}

/**
 * Enforces the 512 KB serialized payload guard before storing a digest row in
 * Convex (well inside Convex's 1 MiB document cap). Leaves under-budget pairs
 * completely unchanged; when over budget, trims structured data and re-renders
 * valid HTML + plain text until the final serialized UTF-8 byte size fits.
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

  const rerender = (d: DigestRenderedData): StoredEmailPayload => {
    const rendered = renderDailyDigestEmail(d);
    return {
      to: payload.to,
      subject: rendered.subject,
      html: rendered.html,
      text: rendered.text,
    };
  };

  // Pass 1: cap table/list rows to 10 with truncation notes, then re-render valid HTML/text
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
  let nextPayload = rerender(nextData);
  if (totalBytes(nextPayload, nextData) <= maxBytes) {
    return { payload: nextPayload, renderedData: nextData, trimmed: true };
  }

  // Pass 2: UTF-8 byte-cap every detail slot string (catches huge note/facts/non-ASCII values)
  for (const section of nextData.detailSections) {
    section.slots = section.slots.map((slot) => trimSlotStrings(slot, 400));
  }
  nextPayload = rerender(nextData);
  if (totalBytes(nextPayload, nextData) <= maxBytes) {
    return { payload: nextPayload, renderedData: nextData, trimmed: true };
  }

  // Pass 3: drop optional detail slot bodies (keep alert cards + truncation note)
  for (const section of nextData.detailSections) {
    const keptAlerts = section.slots
      .filter((s) => s.kind === "alert_card")
      .map((s) => trimSlotStrings(s, 200));
    section.slots = [
      ...keptAlerts,
      { kind: "note", title: "Truncated", lines: ["Detail slots omitted to stay within digest storage budget."] },
    ];
  }
  nextPayload = rerender(nextData);
  if (totalBytes(nextPayload, nextData) <= maxBytes) {
    return { payload: nextPayload, renderedData: nextData, trimmed: true };
  }

  // Pass 4: drop detail sections and UTF-8-cap top-level summary strings so even pathological inputs fit
  nextData.detailSections = [];
  nextData.needsYou = nextData.needsYou.slice(0, 20).map((item) => ({
    ...item,
    title: truncateUtf8(item.title, 120),
    cause: truncateUtf8(item.cause, 240),
    ...(item.nextAction ? { nextAction: truncateUtf8(item.nextAction, 200) } : {}),
  }));
  nextData.activeRows = nextData.activeRows.slice(0, 30).map((row) => ({
    ...row,
    title: truncateUtf8(row.title, 120),
    primaryValue: truncateUtf8(row.primaryValue, 120),
    vsPassKill: truncateUtf8(row.vsPassKill, 120),
    windowProgress: truncateUtf8(row.windowProgress, 80),
    changeSinceYesterday: truncateUtf8(row.changeSinceYesterday, 120),
  }));
  nextData.finalReadouts = nextData.finalReadouts.slice(0, 20).map((item) => ({
    ...item,
    title: truncateUtf8(item.title, 120),
    primaryValue: truncateUtf8(item.primaryValue, 120),
    vsPassKill: truncateUtf8(item.vsPassKill, 120),
    nextAction: truncateUtf8(item.nextAction, 200),
    ...(item.cause ? { cause: truncateUtf8(item.cause, 200) } : {}),
  }));
  nextPayload = rerender(nextData);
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
    preserveExistingNonBroken: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const existing = await ctx.db
      .query("readoutRuns")
      .withIndex("by_experiment_period", (q) =>
        q.eq("experimentId", args.experimentId).eq("period", args.period),
      )
      .first();

    if (
      args.preserveExistingNonBroken &&
      args.verdict === "BROKEN" &&
      existing &&
      existing.verdict &&
      existing.verdict !== "BROKEN"
    ) {
      return existing._id;
    }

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
    /**
     * Optional legacy suffix (e.g. `"/lost_critical_2026-12-02"`) checked when
     * an event-scoped alert migrates from date-prefixed periods so an already-sent
     * historical alert is never re-sent during transition.
     */
    legacyEventKeySuffix: v.optional(v.string()),
    /**
     * When true, an unsent row whose retry window has expired (status `"abandoned"`
     * or stale `"pending"` older than `READOUT_RETRY_MAX_AGE_MS`) can be reclaimed
     * on a later dispatch so event-scoped alerts recover once delivery credentials
     * or upstream outages are resolved. Delivered (`"sent"`) rows are never reclaimed.
     */
    reclaimAbandoned: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const existing = await ctx.db
      .query("readoutRuns")
      .withIndex("by_experiment_period", (q) =>
        q.eq("experimentId", args.experimentId).eq("period", args.period),
      )
      .first();

    const preparePayload = () => {
      if (args.kind === "digest" && args.renderedData) {
        return enforceDigestSizeBound(args.payload, args.renderedData as DigestRenderedData);
      }
      return { payload: args.payload, renderedData: args.renderedData };
    };

    if (existing) {
      if (existing.status === "sent") {
        return { outcome: "already_sent" as const };
      }
      const claimedAt = existing.claimedAt ?? existing.evaluatedAt;
      const retryWindowExpired = args.now - claimedAt > READOUT_RETRY_MAX_AGE_MS;
      const canReclaim = Boolean(args.reclaimAbandoned && retryWindowExpired);

      if (existing.status === "abandoned") {
        if (!canReclaim) {
          return { outcome: "retry_window_expired" as const };
        }
      } else if (!retryWindowExpired && existing.payload) {
        return {
          outcome: "reused" as const,
          payload: existing.payload,
          renderedData: existing.renderedData,
        };
      } else if (!canReclaim) {
        await ctx.db.patch(existing._id, {
          status: "abandoned",
          nextRetryAt: undefined,
        });
        return { outcome: "retry_window_expired" as const };
      }

      const { payload: payloadToStore, renderedData: renderedToStore } = preparePayload();
      await ctx.db.patch(existing._id, {
        evaluatedAt: args.now,
        status: "pending",
        claimedAt: args.now,
        retryCount: 0,
        nextRetryAt: undefined,
        payload: payloadToStore,
        renderedData: renderedToStore,
      });
      return {
        outcome: "claimed" as const,
        payload: payloadToStore,
        renderedData: renderedToStore,
      };
    }

    if (args.legacyEventKeySuffix) {
      const recent = await ctx.db
        .query("readoutRuns")
        .withIndex("by_experiment_evaluatedAt", (q) => q.eq("experimentId", args.experimentId))
        .order("desc")
        .take(60);
      const legacyMatch = recent.find((row) => {
        if (row.kind !== args.kind) return false;
        const slash = row.period.indexOf("/");
        if (slash === -1 || row.period.slice(slash) !== args.legacyEventKeySuffix) return false;
        return (
          row.status === "sent" ||
          (row.status === "pending" &&
            args.now - (row.claimedAt ?? row.evaluatedAt) <= READOUT_RETRY_MAX_AGE_MS)
        );
      });
      if (legacyMatch) {
        return { outcome: "already_sent" as const };
      }
    }

    const { payload: payloadToStore, renderedData: renderedToStore } = preparePayload();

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
    specs: v.array(v.object({ experimentId: v.string(), period: v.string(), evaluatedAt: v.number() })),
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
      // A retry delivers its original payload even if this period was
      // re-evaluated in the meantime. Only retire a still-final evaluation.
      if (row?.phase === "final" && row.evaluatedAt === item.evaluatedAt && !row.finalDeliveredDate) {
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
      .withIndex("by_experiment_blobsPrunedAt_evaluatedAt", (q) =>
        q
          .eq("experimentId", DIGEST_EXPERIMENT_ID)
          .eq("blobsPrunedAt", undefined)
          .lt("evaluatedAt", cutoff),
      )
      .take(PRUNE_BATCH_SIZE);

    let pruned = 0;
    for (const row of rows) {
      await ctx.db.patch(row._id, { payload: undefined, blobsPrunedAt: now });
      pruned++;
    }
    return { scanned: rows.length, pruned };
  },
});

const INVESTIGATIONS_READ_CAP = 500;
const BRIER_READ_CAP = 1000;
const SUBSCRIPTIONS_WINDOW_CAP = 2000;
const ENTITLEMENTS_ACTIVE_CAP = 5000;

export interface InvestigationsConvexSnapshot {
  generatedAt: number;
  investigations: {
    total: number;
    byStatus: Record<string, number>;
    promotedShadowTotal: number;
    sc1CompliantCount: number;
    sc1ViolationCount: number;
    retractedCount: number;
    deferredCount: number;
    earliestCreatedAt: number | null;
    truncated: boolean;
  };
  sensors: {
    total: number;
    byStatus: Record<string, number>;
    quarantinedCount: number;
    shadowRunningCount: number;
    activeCount: number;
    truncated: boolean;
  };
  tripwires: {
    total: number;
    byStatus: Record<string, number>;
    resolvedCount: number;
    deferredCount: number;
    retractedCount: number;
    truncated: boolean;
  };
  brier: {
    total: number;
    shadowCount: number;
    avgBrierScore: number | null;
    avgBaselineBrierScore: number | null;
    brierDelta: number | null;
    /** First recalibrated investigation (#11556 cohort reset); SC2 counts only forecasts made since. */
    cohortStartedAt: number | null;
    earliestResolvedAt: number | null;
    latestResolvedAt: number | null;
    truncated: boolean;
  };
  shadowDaysElapsed: number;
  truncated: boolean;
}

/**
 * Bounded zero-PII aggregation over the four Living Investigations shadow tables
 * (`investigations`, `investigationSensors`, `investigationTripwires`,
 * `brierCalibrations`) for #11556 SC1/SC2 graduation monitoring.
 */
export const collectInvestigationsShadowSnapshot = internalQuery({
  args: { now: v.optional(v.number()) },
  handler: async (ctx, args): Promise<InvestigationsConvexSnapshot> => {
    const now = args.now ?? Date.now();
    const [invRows, sensorRows, tripwireRows, brierRows] = await Promise.all([
      ctx.db.query("investigations").order("desc").take(INVESTIGATIONS_READ_CAP + 1),
      ctx.db.query("investigationSensors").order("desc").take(INVESTIGATIONS_READ_CAP + 1),
      ctx.db.query("investigationTripwires").order("desc").take(INVESTIGATIONS_READ_CAP + 1),
      ctx.db.query("brierCalibrations").withIndex("by_resolvedAt").order("desc").take(BRIER_READ_CAP + 1),
    ]);

    const invTruncated = invRows.length > INVESTIGATIONS_READ_CAP;
    const sensorTruncated = sensorRows.length > INVESTIGATIONS_READ_CAP;
    const tripwireTruncated = tripwireRows.length > INVESTIGATIONS_READ_CAP;
    const brierTruncated = brierRows.length > BRIER_READ_CAP;

    const investigations = invRows.slice(0, INVESTIGATIONS_READ_CAP);
    const sensors = sensorRows.slice(0, INVESTIGATIONS_READ_CAP);
    const tripwires = tripwireRows.slice(0, INVESTIGATIONS_READ_CAP);
    const briers = brierRows.slice(0, BRIER_READ_CAP);

    const invByStatus: Record<string, number> = {};
    let promotedShadowTotal = 0;
    let sc1CompliantCount = 0;
    let sc1ViolationCount = 0;
    let earliestShadowEnteredAt: number | null = null;

    for (const row of investigations) {
      invByStatus[row.status] = (invByStatus[row.status] ?? 0) + 1;
      const isPromotedShadow =
        (row.status === "shadow_only" || row.shadowOnly === true) &&
        row.status !== "gauntlet_rejected" &&
        row.status !== "candidate" &&
        row.status !== "gauntlet_pending";
      if (isPromotedShadow) {
        promotedShadowTotal++;
        const shadowAnchor = row.shadowEnteredAt ?? row.createdAt;
        if (earliestShadowEnteredAt === null || shadowAnchor < earliestShadowEnteredAt) {
          earliestShadowEnteredAt = shadowAnchor;
        }
        const hasVerifiedEvidence =
          Array.isArray(row.evidenceItems) &&
          row.evidenceItems.some((item) => item.verdict === "verified");
        const hasNullHypothesis =
          typeof row.nullHypothesisSummary === "string" &&
          row.nullHypothesisSummary.trim().length > 0;
        const sc1Ok =
          row.gateVerdicts.gate1Status === "verified" &&
          row.gateVerdicts.gate2Status === "passed" &&
          hasVerifiedEvidence &&
          hasNullHypothesis;
        if (sc1Ok) sc1CompliantCount++;
        else sc1ViolationCount++;
      }
    }

    const sensorByStatus: Record<string, number> = {};
    for (const s of sensors) {
      sensorByStatus[s.status] = (sensorByStatus[s.status] ?? 0) + 1;
    }

    const tripwireByStatus: Record<string, number> = {};
    for (const tw of tripwires) {
      tripwireByStatus[tw.status] = (tripwireByStatus[tw.status] ?? 0) + 1;
    }

    let shadowCount = 0;
    let brierSum = 0;
    let baselineSum = 0;
    let earliestResolvedAt: number | null = null;
    let latestResolvedAt: number | null = null;
    // SC2 and its day count cover only the recalibrated cohort: a forecast made
    // before the first recalibrated investigation never counts, even when it
    // resolves later. SC1 above still covers every promoted shadow row.
    const cohortStartedAt = findShadowCohortStart(investigations);
    for (const b of filterShadowCohortBrierRecords(briers, investigations, cohortStartedAt)) {
      if (!b.isShadow) continue;
      shadowCount++;
      brierSum += b.brierScore;
      baselineSum += b.baselineBrierScore;
      if (earliestResolvedAt === null || b.resolvedAt < earliestResolvedAt) {
        earliestResolvedAt = b.resolvedAt;
      }
      if (latestResolvedAt === null || b.resolvedAt > latestResolvedAt) {
        latestResolvedAt = b.resolvedAt;
      }
    }

    const avgBrierScore = shadowCount > 0 ? brierSum / shadowCount : null;
    const avgBaselineBrierScore = shadowCount > 0 ? baselineSum / shadowCount : null;
    const brierDelta =
      avgBrierScore !== null && avgBaselineBrierScore !== null
        ? avgBrierScore - avgBaselineBrierScore
        : null;

    const anchorMs = cohortStartedAt;
    const shadowDaysElapsed =
      anchorMs !== null && now >= anchorMs ? Math.floor((now - anchorMs) / DAY_MS) : 0;

    return {
      generatedAt: now,
      investigations: {
        total: investigations.length,
        byStatus: invByStatus,
        promotedShadowTotal,
        sc1CompliantCount,
        sc1ViolationCount,
        retractedCount: invByStatus.retracted ?? 0,
        deferredCount: invByStatus.resolution_deferred ?? 0,
        earliestCreatedAt: earliestShadowEnteredAt,
        truncated: invTruncated,
      },
      sensors: {
        total: sensors.length,
        byStatus: sensorByStatus,
        quarantinedCount: sensorByStatus.quarantined ?? 0,
        shadowRunningCount: sensorByStatus.shadow_running ?? 0,
        activeCount: sensorByStatus.active ?? 0,
        truncated: sensorTruncated,
      },
      tripwires: {
        total: tripwires.length,
        byStatus: tripwireByStatus,
        resolvedCount: (tripwireByStatus.resolved_true ?? 0) + (tripwireByStatus.resolved_false ?? 0),
        deferredCount: tripwireByStatus.resolution_deferred ?? 0,
        retractedCount: tripwireByStatus.retracted ?? 0,
        truncated: tripwireTruncated,
      },
      brier: {
        total: briers.length,
        shadowCount,
        avgBrierScore,
        avgBaselineBrierScore,
        brierDelta,
        cohortStartedAt,
        earliestResolvedAt,
        latestResolvedAt,
        truncated: brierTruncated,
      },
      shadowDaysElapsed,
      truncated: invTruncated || sensorTruncated || tripwireTruncated || brierTruncated,
    };
  },
});

export interface CheckoutSubscriptionsWindowSummary {
  windowStartMs: number;
  windowEndMs: number;
  newSubscriptionsTotal: number;
  distinctUsers: number;
  byPlanKey: Record<string, number>;
  byStatus: Record<string, number>;
  truncated: boolean;
}

/**
 * Bounded zero-PII count of subscriptions created in `[startMs, endMs)` using
 * Convex's built-in `by_creation_time` index for #11507 checkout readouts.
 */
export const collectCheckoutSubscriptionsWindow = internalQuery({
  args: {
    startMs: v.number(),
    endMs: v.number(),
  },
  handler: async (ctx, args): Promise<CheckoutSubscriptionsWindowSummary> => {
    const rows = await ctx.db
      .query("subscriptions")
      .withIndex("by_creation_time", (q) =>
        q.gte("_creationTime", args.startMs).lt("_creationTime", args.endMs),
      )
      .take(SUBSCRIPTIONS_WINDOW_CAP + 1);
    const truncated = rows.length > SUBSCRIPTIONS_WINDOW_CAP;
    const bounded = rows.slice(0, SUBSCRIPTIONS_WINDOW_CAP);

    const byPlanKey: Record<string, number> = {};
    const byStatus: Record<string, number> = {};
    const users = new Set<string>();
    for (const row of bounded) {
      byPlanKey[row.planKey] = (byPlanKey[row.planKey] ?? 0) + 1;
      byStatus[row.status] = (byStatus[row.status] ?? 0) + 1;
      users.add(row.userId);
    }

    return {
      windowStartMs: args.startMs,
      windowEndMs: args.endMs,
      newSubscriptionsTotal: bounded.length,
      distinctUsers: users.size,
      byPlanKey,
      byStatus,
      truncated,
    };
  },
});

export interface ActivePayingSubscribersSummary {
  asOfMs: number;
  activePayingCount: number;
  byPlanKey: Record<string, number>;
  truncated: boolean;
}

/**
 * Bounded zero-PII count of distinct users holding qualifying paid subscription
 * coverage at `now` (`subscriptions` rows matching `hasAccessAt` and
 * `planKey !== "free"`). Excludes complimentary entitlement grants so #11508
 * paying-subscriber denominators reflect actual paid accounts.
 */
export const collectActivePayingSubscribersCount = internalQuery({
  args: { now: v.optional(v.number()) },
  handler: async (ctx, args): Promise<ActivePayingSubscribersSummary> => {
    const now = args.now ?? Date.now();
    const [activeRows, onHoldRows, cancelledRows] = await Promise.all([
      ctx.db
        .query("subscriptions")
        .withIndex("by_status", (q) => q.eq("status", "active"))
        .take(ENTITLEMENTS_ACTIVE_CAP + 1),
      ctx.db
        .query("subscriptions")
        .withIndex("by_status_currentPeriodEnd", (q) =>
          q.eq("status", "on_hold").gt("currentPeriodEnd", now),
        )
        .take(ENTITLEMENTS_ACTIVE_CAP + 1),
      ctx.db
        .query("subscriptions")
        .withIndex("by_status_currentPeriodEnd", (q) =>
          q.eq("status", "cancelled").gt("currentPeriodEnd", now),
        )
        .take(ENTITLEMENTS_ACTIVE_CAP + 1),
    ]);

    const truncated =
      activeRows.length > ENTITLEMENTS_ACTIVE_CAP ||
      onHoldRows.length > ENTITLEMENTS_ACTIVE_CAP ||
      cancelledRows.length > ENTITLEMENTS_ACTIVE_CAP;

    const allRows = [
      ...activeRows.slice(0, ENTITLEMENTS_ACTIVE_CAP),
      ...onHoldRows.slice(0, ENTITLEMENTS_ACTIVE_CAP),
      ...cancelledRows.slice(0, ENTITLEMENTS_ACTIVE_CAP),
    ];

    const bestByUser = new Map<string, { planKey: string; currentPeriodEnd: number }>();
    for (const row of allRows) {
      if (row.planKey === "free") continue;
      if (!hasAccessAt(row, now)) continue;
      const candidate = { planKey: row.planKey, currentPeriodEnd: row.currentPeriodEnd };
      const existing = bestByUser.get(row.userId);
      if (!existing || compareSubscriptionsByCoverage(candidate, existing) > 0) {
        bestByUser.set(row.userId, candidate);
      }
    }

    const byPlanKey: Record<string, number> = {};
    for (const sub of bestByUser.values()) {
      byPlanKey[sub.planKey] = (byPlanKey[sub.planKey] ?? 0) + 1;
    }

    return {
      asOfMs: now,
      activePayingCount: bestByUser.size,
      byPlanKey,
      truncated,
    };
  },
});

const DIGEST_TRIALS_WINDOW_CAP = 5_000;

export interface DigestTrialsSourceCounts {
  d0: number;
  s0: number;
  s1: number;
  soft_wall: number;
  settings: number;
}

export interface DigestTrialsDailyRow {
  day: string;
  total: number;
  bySource: DigestTrialsSourceCounts;
}

export interface DigestTrialsWindowSummary {
  windowStartMs: number;
  windowEndMs: number;
  totalTrials: number;
  bySource: DigestTrialsSourceCounts;
  days: DigestTrialsDailyRow[];
  truncated: boolean;
}

/**
 * Bounded zero-PII daily count of new digest trials started in `[startMs, endMs)`
 * using `digestTrials.by_startedAt`, broken down by UTC day and activation source
 * (`d0` Day-0 signup modal, `s0` onboarding email, `soft_wall` post-follow toast, `settings`).
 */
export const collectDigestTrialsDailyWindow = internalQuery({
  args: {
    startMs: v.number(),
    endMs: v.number(),
  },
  handler: async (ctx, args): Promise<DigestTrialsWindowSummary> => {
    const rows = await ctx.db
      .query("digestTrials")
      .withIndex("by_startedAt", (q) =>
        q.gte("startedAt", args.startMs).lt("startedAt", args.endMs),
      )
      .take(DIGEST_TRIALS_WINDOW_CAP + 1);
    const truncated = rows.length > DIGEST_TRIALS_WINDOW_CAP;
    const bounded = rows.slice(0, DIGEST_TRIALS_WINDOW_CAP);

    const bySource: DigestTrialsSourceCounts = { d0: 0, s0: 0, s1: 0, soft_wall: 0, settings: 0 };
    const byDay = new Map<string, DigestTrialsDailyRow>();

    for (const row of bounded) {
      const day = new Date(row.startedAt).toISOString().slice(0, 10);
      let entry = byDay.get(day);
      if (!entry) {
        entry = { day, total: 0, bySource: { d0: 0, s0: 0, s1: 0, soft_wall: 0, settings: 0 } };
        byDay.set(day, entry);
      }
      entry.total += 1;
      if (
        row.source === "d0" ||
        row.source === "s0" ||
        row.source === "s1" ||
        row.source === "soft_wall" ||
        row.source === "settings"
      ) {
        entry.bySource[row.source] += 1;
        bySource[row.source] += 1;
      }
    }

    const days = [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day));

    return {
      windowStartMs: args.startMs,
      windowEndMs: args.endMs,
      totalTrials: bounded.length,
      bySource,
      days,
      truncated,
    };
  },
});

const S1_OFFERS_PAGE_SIZE = 100;
const S1_OFFERS_MAX_PAGES = 100;

export interface S1TrialOffersCounts {
  /** S1 emails sent with the trial link, by send day. */
  offersSent: number;
  /** S1 emails sent without the trial link (lapsed Pro gets watch-setup copy), by send day. */
  sentWithoutOffer: number;
  /** Treatment accounts the S1 trial offer was right for, by the day S1 could first be sent to them. */
  eligible: number;
  /** Eligible accounts whose S1 was never sent. */
  notSent: number;
}

export interface S1TrialOffersSummary extends S1TrialOffersCounts {
  acceptanceUnknown: number;
  sendingEnabled: boolean;
  days: Array<S1TrialOffersCounts & { day: string }>;
  truncated: boolean;
}

interface S1TrialOffersPage {
  acceptanceUnknown: number;
  days: Record<string, S1TrialOffersCounts>;
  isDone: boolean;
  continueCursor: string;
}

/** The stored trial payload can outlive an interrupted provider POST. */
export function hasUnknownS1Acceptance(row: Doc<"lifecycleEmails">): boolean {
  return row.offersTrial === true && row.sentAt === undefined &&
    (row.status === "claimed" || row.status === "skipped" || row.status === "abandoned");
}

/** Held or skipped S1 rows with these reasons mean the pipeline failed the account, not the reverse. */
const S1_PIPELINE_FAILURE_REASONS: ReadonlySet<string> = new Set(["disabled", "no_api_key", "window_closed"]);
/** Skips for activity that may have begun after the account was due; `wasTrialOfferDue` compares the times. */
const S1_ACTIVITY_SKIP_REASONS: ReadonlySet<string> = new Set(["already_activated", "entitled"]);
/** The sender abandons a claim with these reasons on purpose, so they are not a missed offer. */
const S1_EXPECTED_ABANDON_REASONS: ReadonlySet<string> = new Set(["trial_ineligible", "address_changed"]);

/** Whether an unsent S1 row can mean the pipeline missed the account. No row at all can. */
function mayHaveMissedS1(row: Doc<"lifecycleEmails"> | null): boolean {
  if (!row || row.status === "claimed") return true;
  const reason = row.skippedReason ?? "";
  return row.status === "abandoned"
    ? !S1_EXPECTED_ABANDON_REASONS.has(reason)
    : S1_PIPELINE_FAILURE_REASONS.has(reason) || S1_ACTIVITY_SKIP_REASONS.has(reason);
}

/**
 * Whether the S1 trial offer was right for this account at `at`. Uses start
 * times, so a trial, follow or plan begun later does not hide a missed offer.
 * Past and present payers get S1 without the trial link, so they are excluded.
 */
async function wasTrialOfferDue(
  ctx: QueryCtx, user: Doc<"users">, at: number, experiment: Doc<"lifecycleEmails">["s1Experiment"],
): Promise<boolean> {
  if (experiment?.arm === "followerSilent") return false;
  const email = user.email?.trim().toLowerCase();
  if (!email) return false;
  const { userId } = user;
  const [trial, follow, subscription] = await Promise.all([
    ctx.db.query("digestTrials").withIndex("by_userId", (q) => q.eq("userId", userId)).first(),
    experiment?.arm === "followerSample" ? null :
      ctx.db.query("followedCountries").withIndex("by_user", (q) => q.eq("userId", userId)).first(),
    ctx.db.query("subscriptions").withIndex("by_userId", (q) => q.eq("userId", userId)).first(),
  ]);
  if (trial && trial.startedAt <= at) return false;
  if (follow && follow.addedAt <= at) return false;
  if (subscription) return Math.min(subscription._creationTime, subscription.currentPeriodStart) > at;
  const { eligible } = await isDigestTrialEligible(ctx, userId, email, at, {
    existingTrial: null,
    userRow: user,
    subscriptions: [],
  });
  return eligible;
}

/**
 * One page of treatment accounts that could have been due for the S1 trial
 * offer in `[startMs, endMs)`, with zero-PII counts per UTC day. `lifecycleEmails`
 * has no index by stage and send time, so this walks enrollments
 * (`by_cohort_enrolledAt`) and reads each account's S1 row (`by_userId_stage`).
 */
export const readS1TrialOffersPage = internalQuery({
  args: {
    startMs: v.number(),
    endMs: v.number(),
    now: v.number(),
    cursor: v.union(v.string(), v.null()),
    pageSize: v.number(),
  },
  handler: async (ctx, args): Promise<S1TrialOffersPage> => {
    // attemptAt is set before queueing and provider pacing. A final retry
    // scheduled at the deadline can still run for its full lease.
    const acceptanceWindow = LIFECYCLE_CLAIM_RETRY_MAX_AGE_MS + LIFECYCLE_CLAIM_LEASE_MS;
    const enrolledFrom = args.startMs - LIFECYCLE_S1_MAX_AGE_MS - acceptanceWindow;
    const page = await ctx.db
      .query("lifecycleEnrollments")
      .withIndex("by_cohort_enrolledAt", (q) =>
        q.eq("cohort", "treatment").gte("enrolledAt", enrolledFrom).lt("enrolledAt", args.endMs),
      )
      .paginate({
        numItems: Math.max(1, Math.min(args.pageSize, S1_OFFERS_PAGE_SIZE)),
        cursor: args.cursor,
      });

    const days: Record<string, S1TrialOffersCounts> = {};
    let acceptanceUnknown = 0;
    const count = (at: number, key: keyof S1TrialOffersCounts) => {
      if (at < args.startMs || at >= args.endMs) return;
      const day = new Date(at).toISOString().slice(0, 10);
      days[day] ??= { offersSent: 0, sentWithoutOffer: 0, eligible: 0, notSent: 0 };
      days[day][key] += 1;
    };

    await Promise.all(
      page.page.map(async (enrollment) => {
        const { userId } = enrollment;
        const [row, user] = await Promise.all([
          ctx.db
            .query("lifecycleEmails")
            .withIndex("by_userId_stage", (q) => q.eq("userId", userId).eq("stage", "s1"))
            .first(),
          ctx.db.query("users").withIndex("by_userId", (q) => q.eq("userId", userId)).first(),
        ]);
        const sent = row?.status === "sent";
        const offered = sent && row.offersTrial === true;
        // A retry can cross midnight. Qualify any window overlapping the attempts.
        if (row && hasUnknownS1Acceptance(row)) {
          if (row.claimedAt < args.endMs && row.claimedAt + acceptanceWindow > args.startMs) {
            acceptanceUnknown++;
          }
          return;
        }
        if (sent) count(row.sentAt ?? row.claimedAt, offered ? "offersSent" : "sentWithoutOffer");

        if (!user || enrollment.emailVerifiedAt === undefined || !enrollment.verifiedEmail) return;
        // The first moment S1 could be sent: 48 h old, enrolled and verified.
        const dueAt = Math.max(
          user.firstSeenAt + LIFECYCLE_S1_DELAY_MS,
          enrollment.enrolledAt,
          enrollment.emailVerifiedAt,
        );
        if (dueAt < args.startMs || dueAt >= args.endMs) return;
        if (!offered) {
          if (dueAt >= user.firstSeenAt + LIFECYCLE_S1_MAX_AGE_MS) return;
          if (!sent && !mayHaveMissedS1(row)) return;
          if (!(await wasTrialOfferDue(ctx, user, dueAt, row?.s1Experiment))) return;
        }
        count(dueAt, "eligible");
        if (!sent) count(dueAt, "notSent");
      }),
    );

    return { days, acceptanceUnknown, isDone: page.isDone, continueCursor: page.continueCursor };
  },
});

/** Pages `readS1TrialOffersPage` over the window; a cap or deadline hit sets `truncated`. */
export async function collectS1TrialOffers(
  ctx: Pick<ActionCtx, "runQuery">,
  opts: {
    startMs: number;
    endMs: number;
    now: number;
    deadlineMs?: number;
    pageSize?: number;
    maxPages?: number;
  },
): Promise<S1TrialOffersSummary> {
  const byDay = new Map<string, S1TrialOffersCounts>();
  let acceptanceUnknown = 0;
  const total: S1TrialOffersCounts = { offersSent: 0, sentWithoutOffer: 0, eligible: 0, notSent: 0 };
  let cursor: string | null = null;
  let truncated = true;
  for (let pageIdx = 0; pageIdx < (opts.maxPages ?? S1_OFFERS_MAX_PAGES); pageIdx += 1) {
    if (opts.deadlineMs !== undefined && Date.now() >= opts.deadlineMs) break;
    const page: S1TrialOffersPage = await ctx.runQuery(internal.readouts.ledger.readS1TrialOffersPage, {
      startMs: opts.startMs,
      endMs: opts.endMs,
      now: opts.now,
      cursor,
      pageSize: opts.pageSize ?? S1_OFFERS_PAGE_SIZE,
    });
    acceptanceUnknown += page.acceptanceUnknown;
    for (const [day, counts] of Object.entries(page.days)) {
      const row = byDay.get(day) ?? { offersSent: 0, sentWithoutOffer: 0, eligible: 0, notSent: 0 };
      for (const key of Object.keys(total) as Array<keyof S1TrialOffersCounts>) {
        row[key] += counts[key];
        total[key] += counts[key];
      }
      byDay.set(day, row);
    }
    if (page.isDone) {
      truncated = false;
      break;
    }
    cursor = page.continueCursor;
  }
  return {
    ...total,
    acceptanceUnknown,
    sendingEnabled: isLifecycleSendingEnabled(opts.now),
    days: [...byDay.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([day, counts]) => ({ day, ...counts })),
    truncated,
  };
}

import { v } from "convex/values";
import {
  internalAction,
  internalMutation,
  internalQuery,
  type ActionCtx,
  type MutationCtx,
  type QueryCtx,
} from "../_generated/server";
import { internal } from "../_generated/api";
import type { Doc } from "../_generated/dataModel";
import { isAccountDeleting } from "../accountDeletion/guard";
import {
  findEmailSuppression,
  isSuppressionReasonBlocked,
  upsertEmailSuppression,
} from "../emailSuppressions";
import {
  buildContactUnsubscribeUrl,
  buildUnsubscribeUrl,
  listUnsubscribeHeaders,
} from "../lib/emailUnsubscribe";
import {
  BatchPacer,
  BatchPartialSendError,
  DEFAULT_BATCH_PACING_MS,
  DEFAULT_BROADCAST_REPLY_TO,
  MIN_BATCH_PACING_MS,
  RESEND_BATCH_MAX_SIZE,
  ResendBatchTransport,
  batchWaveMetricId,
  buildChunkIdempotencyKey,
  computeBatchPayloadHash,
  resolveBroadcastFrom,
  sanitizeResendTagValue,
  sendChunkWithBisect,
  validateBroadcastEmail,
  type BroadcastBatchMessage,
  type BroadcastBatchTransport,
  type StillWantedReason,
} from "./batchTransport";
import { PRO_LAUNCH_PHYSICAL_ADDRESS } from "./proLaunchEmailContent";

export const UNSUBSCRIBE_URL_PLACEHOLDER = "{{UNSUBSCRIBE_URL}}";
export const DEFAULT_BROADCAST_PHYSICAL_ADDRESS = PRO_LAUNCH_PHYSICAL_ADDRESS;
export const DEFAULT_KILL_GATE_INTERVAL_CHUNKS = 10;
export const DEFAULT_BOUNCE_KILL_THRESHOLD = 0.04;
export const DEFAULT_COMPLAINT_KILL_THRESHOLD = 0.0008;
const REJECTION_CIRCUIT_BREAKER_RATE = 0.05;
const REJECTION_CIRCUIT_BREAKER_MIN_COUNT = 5;
const SOURCE_PAGE_SIZE = 200;
const DEFAULT_MAX_CHUNKS_PER_INVOCATION = 50;
// Stay well inside Convex's 30-minute action limit and our 15-minute lease TTL
// even when pacingMs is large (e.g. 60_000 ms across dozens of chunks).
const DEFAULT_INVOCATION_BUDGET_MS = 10 * 60_000;
const LEASE_TTL_MS = 15 * 60_000;
const RESEND_IDEMPOTENCY_TTL_MS = 24 * 60 * 60_000;
// Stop replaying a previously dispatched key 5 minutes before Resend's 24h TTL
// closes so prepare/hash/pacing/POST latency cannot cross the expiry boundary.
const RESEND_IDEMPOTENCY_REPLAY_SAFETY_MARGIN_MS = 5 * 60_000;
const RESEND_IDEMPOTENCY_REPLAY_CUTOFF_MS =
  RESEND_IDEMPOTENCY_TTL_MS - RESEND_IDEMPOTENCY_REPLAY_SAFETY_MARGIN_MS;

const batchRecipientValidator = v.object({
  normalizedEmail: v.string(),
  targetType: v.union(v.literal("user"), v.literal("registration")),
  targetId: v.string(),
});

const reconciledChunkResolutionValidator = v.union(
  v.literal("already_sent"),
  v.literal("not_sent"),
  v.object({
    sentEmails: v.array(v.string()),
    notSentEmails: v.array(v.string()),
  }),
);

function makeLeaseId(): string {
  return `lease-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

let testTransportFactory: (() => BroadcastBatchTransport) | null = null;
let testPacingSleep: ((ms: number) => Promise<void>) | null = null;
let testInvocationBudgetMs: number | null = null;

/** Test seam: inject a mock BroadcastBatchTransport. Returns a restore function. */
export function setBatchTransportForTests(
  factory: (() => BroadcastBatchTransport) | null,
): () => void {
  const prev = testTransportFactory;
  testTransportFactory = factory;
  return () => {
    testTransportFactory = prev;
  };
}

/** Test seam: replace inter-chunk pacing sleep. Returns a restore function. */
export function setBatchPacingSleepForTests(
  sleep: ((ms: number) => Promise<void>) | null,
): () => void {
  const prev = testPacingSleep;
  testPacingSleep = sleep;
  return () => {
    testPacingSleep = prev;
  };
}

/** Test seam: override wall-clock budget per action invocation before scheduling continuation. */
export function setInvocationBudgetForTests(budgetMs: number | null): () => void {
  const prev = testInvocationBudgetMs;
  testInvocationBudgetMs = budgetMs;
  return () => {
    testInvocationBudgetMs = prev;
  };
}

function validateKillGateThreshold(name: string, value: number): number {
  if (!Number.isFinite(value) || value < 0 || value > 1) {
    throw new Error(
      `[batchRunner] invalid_kill_gate_threshold: ${name} must be a finite number in [0, 1] (received ${value})`,
    );
  }
  return value;
}

function createTransport(from: string, replyTo: string): BroadcastBatchTransport {
  if (testTransportFactory) {
    return testTransportFactory();
  }
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) {
    throw new Error("[batchRunner] RESEND_API_KEY not set");
  }
  return new ResendBatchTransport({
    apiKey,
    defaultFrom: from,
    defaultReplyTo: replyTo,
  });
}

function validateTemplatesAndAddress(args: {
  subject: string;
  htmlTemplate: string;
  textTemplate: string;
  physicalAddress: string;
}): void {
  if (args.subject.trim().length === 0) {
    throw new Error("[batchRunner] subject must be non-empty");
  }
  const address = args.physicalAddress.trim();
  if (
    address.length === 0 ||
    /\b(?:tbd|placeholder)\b/i.test(address)
  ) {
    throw new Error(
      "[batchRunner] physicalAddress must be a real CAN-SPAM postal address (not empty or placeholder)",
    );
  }
  if (address !== DEFAULT_BROADCAST_PHYSICAL_ADDRESS) {
    throw new Error(
      `[batchRunner] invalid_physical_address: physicalAddress must match canonical CAN-SPAM address "${DEFAULT_BROADCAST_PHYSICAL_ADDRESS}"`,
    );
  }
  if (!args.htmlTemplate.includes(UNSUBSCRIBE_URL_PLACEHOLDER)) {
    throw new Error(
      `[batchRunner] htmlTemplate must include ${UNSUBSCRIBE_URL_PLACEHOLDER}`,
    );
  }
  if (!args.textTemplate.includes(UNSUBSCRIBE_URL_PLACEHOLDER)) {
    throw new Error(
      `[batchRunner] textTemplate must include ${UNSUBSCRIBE_URL_PLACEHOLDER}`,
    );
  }
  if (!args.htmlTemplate.includes(address) || !args.textTemplate.includes(address)) {
    throw new Error(
      "[batchRunner] htmlTemplate and textTemplate must both include physicalAddress",
    );
  }
}

function maskEmailForLog(email: string): string {
  const at = email.indexOf("@");
  if (at <= 0) return "***";
  return `${email.slice(0, 1)}***${email.slice(at)}`;
}

async function isEmailSuppressedForMarketing(
  ctx: QueryCtx | MutationCtx,
  normalizedEmail: string,
): Promise<boolean> {
  const entry = await findEmailSuppression(ctx, normalizedEmail);
  return isSuppressionReasonBlocked(entry?.reason, "marketing");
}

async function isCampaignAlreadyStamped(
  ctx: QueryCtx | MutationCtx,
  campaignId: string,
  normalizedEmail: string,
): Promise<boolean> {
  const row = await ctx.db
    .query("batchBroadcastStamps")
    .withIndex("by_campaign_email", (q) =>
      q.eq("campaignId", campaignId).eq("normalizedEmail", normalizedEmail),
    )
    .first();
  return row !== null;
}

async function isRecipientAccountDeleting(
  ctx: QueryCtx | MutationCtx,
  targetType: "user" | "registration",
  targetId: string,
  normalizedEmail: string,
): Promise<boolean> {
  if (targetType === "user") {
    return await isAccountDeleting(ctx, targetId);
  }
  const activeDeletionByEmail = await ctx.db
    .query("accountDeletions")
    .withIndex("by_verifiedEmail", (q) => q.eq("verifiedEmail", normalizedEmail))
    .first();
  if (activeDeletionByEmail) {
    return true;
  }
  const linkedUser = await ctx.db
    .query("users")
    .withIndex("by_normalizedEmail", (q) => q.eq("normalizedEmail", normalizedEmail))
    .first();
  if (!linkedUser) return false;
  return await isAccountDeleting(ctx, linkedUser.userId);
}

async function doesSourceRecipientExist(
  ctx: QueryCtx | MutationCtx,
  targetType: "user" | "registration",
  targetId: string,
  expectedNormalizedEmail: string,
): Promise<boolean> {
  if (targetType === "registration") {
    const docId = ctx.db.normalizeId("registrations", targetId);
    if (!docId) return false;
    const reg = await ctx.db.get(docId);
    if (!reg) return false;
    const currentEmail = (reg.normalizedEmail || reg.email || "").trim().toLowerCase();
    return currentEmail === expectedNormalizedEmail;
  }
  const user = await ctx.db
    .query("users")
    .withIndex("by_userId", (q) => q.eq("userId", targetId))
    .first();
  if (!user) return false;
  const currentEmail = (user.normalizedEmail || user.email || "").trim().toLowerCase();
  return currentEmail === expectedNormalizedEmail;
}

async function hasPendingDispatchedChunk(
  ctx: QueryCtx | MutationCtx,
  runId: string,
): Promise<boolean> {
  const pendingChunk = await ctx.db
    .query("batchBroadcastChunks")
    .withIndex("by_runId_status", (q) => q.eq("runId", runId).eq("status", "pending"))
    .first();
  return pendingChunk !== null && pendingChunk.dispatchedAt !== undefined;
}

type CandidateRecipient = {
  normalizedEmail: string;
  targetType: "user" | "registration";
  targetId: string;
};

function toRunSnapshot(
  run: Doc<"batchBroadcastRuns">,
  overrides?: { sourceExhausted?: boolean },
) {
  return {
    campaignId: run.campaignId,
    waveId: run.waveId,
    from: run.from,
    replyTo: run.replyTo,
    subject: run.subject,
    htmlTemplate: run.htmlTemplate,
    textTemplate: run.textTemplate,
    pacingMs: run.pacingMs,
    killGateCheckIntervalChunks: run.killGateCheckIntervalChunks,
    bounceKillThreshold: run.bounceKillThreshold,
    complaintKillThreshold: run.complaintKillThreshold,
    chunksProcessed: run.chunksProcessed,
    lastKillGateCheckedChunk: run.lastKillGateCheckedChunk ?? 0,
    sentCount: run.sentCount,
    rejectedCount: run.rejectedCount,
    sourceExhausted: overrides?.sourceExhausted ?? run.sourceExhausted,
    nextAllowedSendAt: run.nextAllowedSendAt ?? null,
  };
}

function latestDueKillGateMilestone(chunksProcessed: number, interval: number): number {
  if (chunksProcessed <= 0 || interval <= 0) return 0;
  return Math.floor(chunksProcessed / interval) * interval;
}

async function ensureCampaignStamp(
  ctx: MutationCtx,
  run: Doc<"batchBroadcastRuns">,
  recipient: CandidateRecipient,
  now: number,
): Promise<void> {
  const existingStamp = await ctx.db
    .query("batchBroadcastStamps")
    .withIndex("by_campaign_email", (q) =>
      q.eq("campaignId", run.campaignId).eq("normalizedEmail", recipient.normalizedEmail),
    )
    .first();
  if (!existingStamp) {
    await ctx.db.insert("batchBroadcastStamps", {
      campaignId: run.campaignId,
      normalizedEmail: recipient.normalizedEmail,
      ...(recipient.targetType === "user" ? { userId: recipient.targetId } : {}),
      waveId: run.waveId,
      runId: run.runId,
      sentAt: now,
    });
  }
}

async function readSourcePage(
  ctx: QueryCtx | MutationCtx,
  source: "registrations" | "users",
  cursor: string | null,
  numItems: number,
): Promise<{
  rows: Array<{ rawEmail: string; targetType: "user" | "registration"; targetId: string }>;
  isDone: boolean;
  continueCursor: string;
}> {
  if (source === "registrations") {
    const page = await ctx.db
      .query("registrations")
      .paginate({ cursor, numItems });
    return {
      rows: page.page.map((doc) => ({
        rawEmail: doc.normalizedEmail || doc.email,
        targetType: "registration" as const,
        targetId: doc._id,
      })),
      isDone: page.isDone,
      continueCursor: page.continueCursor,
    };
  }
  const page = await ctx.db
    .query("users")
    .paginate({ cursor, numItems });
  return {
    rows: page.page.map((doc) => ({
      rawEmail: doc.normalizedEmail || doc.email || "",
      targetType: "user" as const,
      targetId: doc.userId,
    })),
    isDone: page.isDone,
    continueCursor: page.continueCursor,
  };
}

export const _scanDryRunPage = internalQuery({
  args: {
    campaignId: v.string(),
    source: v.union(v.literal("registrations"), v.literal("users")),
    cursor: v.union(v.string(), v.null()),
  },
  handler: async (ctx, args) => {
    const page = await readSourcePage(ctx, args.source, args.cursor, SOURCE_PAGE_SIZE);
    const outcomes = await Promise.all(
      page.rows.map(async (row) => {
        const validated = validateBroadcastEmail(row.rawEmail);
        if (!validated.ok) {
          return { status: "invalid" as const };
        }
        const [stamped, suppressed, deleting] = await Promise.all([
          isCampaignAlreadyStamped(ctx, args.campaignId, validated.normalizedEmail),
          isEmailSuppressedForMarketing(ctx, validated.normalizedEmail),
          isRecipientAccountDeleting(
            ctx,
            row.targetType,
            row.targetId,
            validated.normalizedEmail,
          ),
        ]);
        if (stamped) return { status: "duplicate" as const };
        if (suppressed) return { status: "suppressed" as const };
        if (deleting) return { status: "deleting" as const };
        return { status: "eligible" as const, email: validated.normalizedEmail };
      }),
    );

    return {
      outcomes,
      isDone: page.isDone,
      continueCursor: page.continueCursor,
    };
  },
});

export const _createBatchRun = internalMutation({
  args: {
    runId: v.string(),
    leaseId: v.string(),
    campaignId: v.string(),
    waveId: v.string(),
    source: v.union(v.literal("registrations"), v.literal("users")),
    from: v.string(),
    replyTo: v.string(),
    subject: v.string(),
    htmlTemplate: v.string(),
    textTemplate: v.string(),
    physicalAddress: v.string(),
    chunkSize: v.number(),
    pacingMs: v.number(),
    killGateCheckIntervalChunks: v.number(),
    bounceKillThreshold: v.number(),
    complaintKillThreshold: v.number(),
    maxRecipients: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    if (!Number.isFinite(args.pacingMs)) {
      throw new Error(
        `[batchRunner] invalid_pacing_ms: pacingMs must be a finite number (received ${args.pacingMs})`,
      );
    }
    validateKillGateThreshold("bounceKillThreshold", args.bounceKillThreshold);
    validateKillGateThreshold("complaintKillThreshold", args.complaintKillThreshold);
    const existing = await ctx.db
      .query("batchBroadcastRuns")
      .withIndex("by_runId", (q) => q.eq("runId", args.runId))
      .first();
    if (existing) {
      throw new Error(`[batchRunner] runId already exists: ${args.runId}`);
    }
    const existingWave = await ctx.db
      .query("batchBroadcastRuns")
      .withIndex("by_waveId", (q) => q.eq("waveId", args.waveId))
      .first();
    if (existingWave) {
      throw new Error(
        `[batchRunner] waveId already used by run ${existingWave.runId}: ${args.waveId}`,
      );
    }
    for (const activeStatus of ["queued", "sending", "paused"] as const) {
      const activeRun = await ctx.db
        .query("batchBroadcastRuns")
        .withIndex("by_campaign_status", (q) =>
          q.eq("campaignId", args.campaignId).eq("status", activeStatus),
        )
        .first();
      if (activeRun) {
        throw new Error(
          `[batchRunner] campaign ${args.campaignId} already has active run ${activeRun.runId} (${activeStatus})`,
        );
      }
      // Enforce a global single-active-wave lock across all campaigns so concurrent
      // BatchPacer instances cannot exceed the <=3 req/s Resend headroom budget.
      const globalActiveRun = await ctx.db
        .query("batchBroadcastRuns")
        .withIndex("by_status", (q) => q.eq("status", activeStatus))
        .first();
      if (globalActiveRun) {
        throw new Error(
          `[batchRunner] another broadcast wave is already active (${globalActiveRun.runId}, campaign ${globalActiveRun.campaignId}, status ${activeStatus}); wait for it to finish or stop it before starting a new wave`,
        );
      }
    }
    for (const checkStatus of ["failed", "stopped", "killed"] as const) {
      const peerRuns = await ctx.db
        .query("batchBroadcastRuns")
        .withIndex("by_campaign_status", (q) =>
          q.eq("campaignId", args.campaignId).eq("status", checkStatus),
        )
        .collect();
      for (const peer of peerRuns) {
        if (peer.needsReconciliation === true || (await hasPendingDispatchedChunk(ctx, peer.runId))) {
          throw new Error(
            `[batchRunner] campaign ${args.campaignId} has an unreconciled ${checkStatus} run (${peer.runId}); reconcile it before starting a new wave`,
          );
        }
      }
    }
    const now = Date.now();
    const { leaseId, ...runFields } = args;
    await ctx.db.insert("batchBroadcastRuns", {
      ...runFields,
      status: "queued",
      stopRequested: false,
      nextChunkIndex: 0,
      sourceExhausted: false,
      sentCount: 0,
      skippedInvalidCount: 0,
      skippedSuppressedCount: 0,
      skippedDeletingCount: 0,
      skippedDuplicateCount: 0,
      rejectedCount: 0,
      chunksProcessed: 0,
      activeLeaseId: leaseId,
      activeLeaseExpiresAt: now + LEASE_TTL_MS,
      createdAt: now,
      updatedAt: now,
    });
    return { runId: args.runId };
  },
});

export const _markChunkDispatched = internalMutation({
  args: {
    runId: v.string(),
    leaseId: v.string(),
    chunkDocId: v.id("batchBroadcastChunks"),
    payloadHash: v.optional(v.string()),
    expectedEmails: v.optional(v.array(v.string())),
  },
  handler: async (ctx, { runId, leaseId, chunkDocId, payloadHash, expectedEmails }) => {
    const run = await ctx.db
      .query("batchBroadcastRuns")
      .withIndex("by_runId", (q) => q.eq("runId", runId))
      .first();
    if (!run || run.activeLeaseId !== leaseId) {
      return { ok: false as const, reason: "lease_lost" as const };
    }
    if (run.stopRequested || run.status === "stopped") {
      await ctx.db.patch(run._id, {
        status: "stopped",
        activeLeaseId: undefined,
        activeLeaseExpiresAt: undefined,
        updatedAt: Date.now(),
      });
      return { ok: false as const, reason: "stopped" as const };
    }
    const chunk = await ctx.db.get(chunkDocId);
    if (!chunk || chunk.status !== "pending") {
      return { ok: false as const, reason: "stopped" as const };
    }
    const now = Date.now();
    if (
      chunk.dispatchedAt !== undefined &&
      now - chunk.dispatchedAt >= RESEND_IDEMPOTENCY_REPLAY_CUTOFF_MS
    ) {
      const reason = `ambiguous_chunk_idempotency_expired: chunk ${chunk.chunkIndex} replay reached Resend's 24h idempotency cutoff; reconcile in Resend before resuming`;
      await ctx.db.patch(chunkDocId, {
        status: "failed",
        completedAt: now,
      });
      await ctx.db.patch(run._id, {
        status: "failed",
        needsReconciliation: true,
        lastError: reason,
        activeLeaseId: undefined,
        activeLeaseExpiresAt: undefined,
        updatedAt: now,
      });
      return { ok: false as const, reason: "ambiguous_after_dispatch" as const };
    }
    // Atomically revalidate chunk membership and recipient eligibility right before
    // claiming dispatch so an opt-out or account erasure committed between _isRunActive
    // and _markChunkDispatched is never missed.
    const membershipChanged =
      chunk.scrubbedAfterDispatch === true ||
      (expectedEmails !== undefined &&
        (chunk.recipients.length !== expectedEmails.length ||
          chunk.recipients.some((r, idx) => r.normalizedEmail !== expectedEmails[idx])));
    let eligibilityChanged = false;
    if (!membershipChanged) {
      const checks = await Promise.all(
        chunk.recipients.map(async (recipient) => {
          const [stamped, suppressed, deleting, exists] = await Promise.all([
            isCampaignAlreadyStamped(ctx, run.campaignId, recipient.normalizedEmail),
            isEmailSuppressedForMarketing(ctx, recipient.normalizedEmail),
            isRecipientAccountDeleting(
              ctx,
              recipient.targetType,
              recipient.targetId,
              recipient.normalizedEmail,
            ),
            doesSourceRecipientExist(ctx, recipient.targetType, recipient.targetId, recipient.normalizedEmail),
          ]);
          return !stamped && !suppressed && !deleting && exists;
        }),
      );
      eligibilityChanged = !checks.every(Boolean);
    }
    if (membershipChanged || eligibilityChanged) {
      if (chunk.dispatchedAt !== undefined) {
        const reason = `ambiguous_chunk_after_dispatch: chunk ${chunk.chunkIndex} membership or eligibility changed after dispatch; reconcile in Resend before resuming`;
        await ctx.db.patch(chunkDocId, {
          status: "failed",
          completedAt: now,
        });
        await ctx.db.patch(run._id, {
          status: "failed",
          needsReconciliation: true,
          lastError: reason,
          activeLeaseId: undefined,
          activeLeaseExpiresAt: undefined,
          updatedAt: now,
        });
        return { ok: false as const, reason: "ambiguous_after_dispatch" as const };
      }
      return { ok: false as const, reason: "recipients_changed" as const };
    }
    if (
      chunk.dispatchedAt !== undefined &&
      chunk.payloadHash !== undefined &&
      payloadHash !== undefined &&
      chunk.payloadHash !== payloadHash
    ) {
      const reason = `ambiguous_chunk_payload_changed: chunk ${chunk.chunkIndex} payload changed after dispatch (e.g. secret or sender rotation); reconcile in Resend before resuming`;
      await ctx.db.patch(chunkDocId, {
        status: "failed",
        completedAt: now,
      });
      await ctx.db.patch(run._id, {
        status: "failed",
        needsReconciliation: true,
        lastError: reason,
        activeLeaseId: undefined,
        activeLeaseExpiresAt: undefined,
        updatedAt: now,
      });
      return { ok: false as const, reason: "payload_changed" as const };
    }
    if (chunk.dispatchedAt === undefined) {
      await ctx.db.patch(chunkDocId, {
        dispatchedAt: now,
        ...(payloadHash !== undefined ? { payloadHash } : {}),
      });
    } else if (chunk.payloadHash === undefined && payloadHash !== undefined) {
      await ctx.db.patch(chunkDocId, { payloadHash });
    }
    return { ok: true as const };
  },
});

export const _prepareOrLoadNextChunk = internalMutation({
  args: { runId: v.string(), leaseId: v.string() },
  handler: async (ctx, { runId, leaseId }) => {
    const run = await ctx.db
      .query("batchBroadcastRuns")
      .withIndex("by_runId", (q) => q.eq("runId", runId))
      .first();
    if (!run) {
      return { action: "missing" as const };
    }
    const now = Date.now();
    if (run.stopRequested || run.status === "stopped") {
      if (run.status !== "stopped") {
        await ctx.db.patch(run._id, {
          status: "stopped",
          activeLeaseId: undefined,
          activeLeaseExpiresAt: undefined,
          updatedAt: now,
        });
      }
      return { action: "stopped" as const, reason: run.stopReason ?? "stop_requested" };
    }
    if (run.status === "killed" || run.status === "completed") {
      return { action: "terminal" as const, status: run.status };
    }
    if (run.activeLeaseId !== leaseId) {
      return { action: "lease_lost" as const };
    }

    await ctx.db.patch(run._id, {
      ...(run.status === "queued" || run.status === "paused" ? { status: "sending" as const } : {}),
      activeLeaseExpiresAt: now + LEASE_TTL_MS,
      updatedAt: now,
    });

    // Resume an already-persisted pending chunk first (crash/retry safety).
    // Re-check emailSuppressions, accountDeletions, source existence, and stamps right before send.
    const pendingChunk = await ctx.db
      .query("batchBroadcastChunks")
      .withIndex("by_runId_status", (q) => q.eq("runId", runId).eq("status", "pending"))
      .first();

    if (pendingChunk) {
      const checkedPending = await Promise.all(
        pendingChunk.recipients.map(async (recipient) => {
          const [stamped, suppressed, deleting, exists] = await Promise.all([
            isCampaignAlreadyStamped(ctx, run.campaignId, recipient.normalizedEmail),
            isEmailSuppressedForMarketing(ctx, recipient.normalizedEmail),
            isRecipientAccountDeleting(
              ctx,
              recipient.targetType,
              recipient.targetId,
              recipient.normalizedEmail,
            ),
            doesSourceRecipientExist(ctx, recipient.targetType, recipient.targetId, recipient.normalizedEmail),
          ]);
          if (stamped) return { status: "duplicate" as const, recipient, deleting };
          if (suppressed) return { status: "suppressed" as const, recipient, deleting };
          if (deleting || !exists) return { status: "deleting" as const, recipient, deleting };
          return { status: "keep" as const, recipient, deleting: false };
        }),
      );

      const filtered: CandidateRecipient[] = [];
      const reconciliationRecipients: CandidateRecipient[] = [];
      let newlySuppressed = 0;
      let newlyDeleting = 0;
      let newlyDuplicate = 0;
      for (const outcome of checkedPending) {
        if (!outcome.deleting) {
          reconciliationRecipients.push(outcome.recipient);
        }
        if (outcome.status === "duplicate") newlyDuplicate++;
        else if (outcome.status === "suppressed") newlySuppressed++;
        else if (outcome.status === "deleting") newlyDeleting++;
        else filtered.push(outcome.recipient);
      }

      const dispatchExpired =
        pendingChunk.dispatchedAt !== undefined &&
        now - pendingChunk.dispatchedAt >= RESEND_IDEMPOTENCY_REPLAY_CUTOFF_MS;
      const recipientsChanged =
        newlySuppressed > 0 ||
        newlyDeleting > 0 ||
        newlyDuplicate > 0 ||
        pendingChunk.scrubbedAfterDispatch === true;

      if (pendingChunk.dispatchedAt !== undefined && (recipientsChanged || dispatchExpired)) {
        // Chunk was already dispatched to Resend before an unknown crash, and
        // either its recipients changed or Resend's 24h idempotency window
        // expired. Halt and require explicit operator reconciliation before
        // resuming so we never double-send or silently skip recipients.
        // Retain non-deleting recipients (including email-changed or suppressed
        // addresses Resend may have already accepted) so reconciliation can stamp
        // them accurately, while still scrubbing actively deleting accounts.
        const reason = dispatchExpired
          ? `ambiguous_chunk_idempotency_expired: chunk ${pendingChunk.chunkIndex} dispatched >24h ago; reconcile in Resend before resuming`
          : `ambiguous_chunk_with_opt_out: chunk ${pendingChunk.chunkIndex} was already dispatched before recipients changed; reconcile in Resend before resuming`;
        await ctx.db.patch(pendingChunk._id, {
          status: "failed",
          recipients: reconciliationRecipients,
          completedAt: now,
        });
        await ctx.db.patch(run._id, {
          status: "failed",
          needsReconciliation: true,
          lastError: reason,
          activeLeaseId: undefined,
          activeLeaseExpiresAt: undefined,
          skippedSuppressedCount: run.skippedSuppressedCount + newlySuppressed,
          skippedDeletingCount: run.skippedDeletingCount + newlyDeleting,
          skippedDuplicateCount: run.skippedDuplicateCount + newlyDuplicate,
          updatedAt: now,
        });
        return { action: "terminal" as const, status: "failed" as const };
      }

      if (newlySuppressed > 0 || newlyDeleting > 0 || newlyDuplicate > 0) {
        const nextRecheckSeq = (pendingChunk.recheckSeq ?? 0) + 1;
        const baseKey = buildChunkIdempotencyKey(runId, pendingChunk.chunkIndex);
        const derivedKey = `${baseKey}:r${nextRecheckSeq}`;
        await ctx.db.patch(run._id, {
          skippedSuppressedCount: run.skippedSuppressedCount + newlySuppressed,
          skippedDeletingCount: run.skippedDeletingCount + newlyDeleting,
          skippedDuplicateCount: run.skippedDuplicateCount + newlyDuplicate,
          updatedAt: now,
        });
        if (filtered.length === 0) {
          await ctx.db.patch(pendingChunk._id, {
            recipients: [],
            status: "sent",
            sentCount: pendingChunk.sentCount,
            bisectSliceSize: undefined,
            completedAt: now,
            recheckSeq: nextRecheckSeq,
          });
          return { action: "continue" as const };
        }
        await ctx.db.patch(pendingChunk._id, {
          recipients: filtered,
          idempotencyKey: derivedKey,
          recheckSeq: nextRecheckSeq,
          bisectSliceSize: undefined,
        });
        return {
          action: "send_chunk" as const,
          chunkDocId: pendingChunk._id,
          chunkIndex: pendingChunk.chunkIndex,
          idempotencyKey: derivedKey,
          recipients: filtered,
          wasAlreadyDispatched: false,
          dispatchedAt: undefined,
          bisectSliceSize: undefined,
          runSnapshot: toRunSnapshot(run),
        };
      }

      if (pendingChunk.recipients.length === 0) {
        await ctx.db.patch(pendingChunk._id, {
          status: "sent",
          bisectSliceSize: undefined,
          completedAt: now,
        });
        return { action: "continue" as const };
      }

      return {
        action: "send_chunk" as const,
        chunkDocId: pendingChunk._id,
        chunkIndex: pendingChunk.chunkIndex,
        idempotencyKey: pendingChunk.idempotencyKey,
        recipients: pendingChunk.recipients,
        wasAlreadyDispatched: pendingChunk.dispatchedAt !== undefined,
        dispatchedAt: pendingChunk.dispatchedAt,
        bisectSliceSize: pendingChunk.bisectSliceSize,
        runSnapshot: toRunSnapshot(run),
      };
    }

    const totalScheduledSoFar = run.sentCount + run.rejectedCount;
    const remainingCap =
      run.maxRecipients !== undefined
        ? Math.max(0, run.maxRecipients - totalScheduledSoFar)
        : undefined;

    if (run.sourceExhausted || (remainingCap !== undefined && remainingCap === 0)) {
      await ctx.db.patch(run._id, {
        status: "completed",
        activeLeaseId: undefined,
        activeLeaseExpiresAt: undefined,
        updatedAt: Date.now(),
      });
      return { action: "completed" as const };
    }

    const targetChunkSize = Math.min(
      run.chunkSize,
      RESEND_BATCH_MAX_SIZE,
      remainingCap ?? RESEND_BATCH_MAX_SIZE,
    );

    // Execute at most ONE .paginate() call per Convex mutation (Convex runtime
    // forbids multiple .paginate() calls within one function execution). If every
    // row on this page is skipped and more pages remain, advance sourceCursor and
    // return { action: "continue" } for runChunkLoop to invoke the next page.
    const page = await readSourcePage(
      ctx,
      run.source,
      run.sourceCursor ?? null,
      Math.min(targetChunkSize, SOURCE_PAGE_SIZE),
    );
    const cursor: string | null = page.continueCursor;
    const sourceExhausted = page.isDone;

    const checkedPage = await Promise.all(
      page.rows.map(async (row) => {
        const validated = validateBroadcastEmail(row.rawEmail);
        if (!validated.ok) {
          return { status: "invalid" as const };
        }
        const [stamped, suppressed, deleting] = await Promise.all([
          isCampaignAlreadyStamped(ctx, run.campaignId, validated.normalizedEmail),
          isEmailSuppressedForMarketing(ctx, validated.normalizedEmail),
          isRecipientAccountDeleting(
            ctx,
            row.targetType,
            row.targetId,
            validated.normalizedEmail,
          ),
        ]);
        if (stamped) return { status: "duplicate" as const };
        if (suppressed) return { status: "suppressed" as const };
        if (deleting) return { status: "deleting" as const };
        return {
          status: "eligible" as const,
          recipient: {
            normalizedEmail: validated.normalizedEmail,
            targetType: row.targetType,
            targetId: row.targetId,
          } satisfies CandidateRecipient,
        };
      }),
    );

    const picked: CandidateRecipient[] = [];
    const seenInChunk = new Set<string>();
    let skippedInvalid = 0;
    let skippedSuppressed = 0;
    let skippedDeleting = 0;
    let skippedDuplicate = 0;

    for (const outcome of checkedPage) {
      if (outcome.status === "invalid") {
        skippedInvalid++;
      } else if (outcome.status === "duplicate") {
        skippedDuplicate++;
      } else if (outcome.status === "suppressed") {
        skippedSuppressed++;
      } else if (outcome.status === "deleting") {
        skippedDeleting++;
      } else if (seenInChunk.has(outcome.recipient.normalizedEmail)) {
        skippedDuplicate++;
      } else {
        seenInChunk.add(outcome.recipient.normalizedEmail);
        picked.push(outcome.recipient);
      }
    }

    if (picked.length === 0) {
      await ctx.db.patch(run._id, {
        sourceCursor: cursor ?? undefined,
        sourceExhausted,
        skippedInvalidCount: run.skippedInvalidCount + skippedInvalid,
        skippedSuppressedCount: run.skippedSuppressedCount + skippedSuppressed,
        skippedDeletingCount: run.skippedDeletingCount + skippedDeleting,
        skippedDuplicateCount: run.skippedDuplicateCount + skippedDuplicate,
        status: sourceExhausted ? "completed" : "sending",
        ...(sourceExhausted
          ? { activeLeaseId: undefined, activeLeaseExpiresAt: undefined }
          : {}),
        updatedAt: now,
      });
      return sourceExhausted
        ? { action: "completed" as const }
        : { action: "continue" as const };
    }

    const chunkIndex = run.nextChunkIndex;
    const idempotencyKey = buildChunkIdempotencyKey(runId, chunkIndex);
    const chunkDocId = await ctx.db.insert("batchBroadcastChunks", {
      runId,
      chunkIndex,
      idempotencyKey,
      status: "pending",
      recipients: picked,
      sentCount: 0,
      rejectedCount: 0,
      createdAt: now,
    });

    await ctx.db.patch(run._id, {
      nextChunkIndex: chunkIndex + 1,
      sourceCursor: cursor ?? undefined,
      sourceExhausted,
      skippedInvalidCount: run.skippedInvalidCount + skippedInvalid,
      skippedSuppressedCount: run.skippedSuppressedCount + skippedSuppressed,
      skippedDeletingCount: run.skippedDeletingCount + skippedDeleting,
      skippedDuplicateCount: run.skippedDuplicateCount + skippedDuplicate,
      updatedAt: now,
    });

    return {
      action: "send_chunk" as const,
      chunkDocId,
      chunkIndex,
      idempotencyKey,
      recipients: picked,
      wasAlreadyDispatched: false,
      dispatchedAt: undefined,
      bisectSliceSize: undefined,
      runSnapshot: toRunSnapshot(run, { sourceExhausted }),
    };
  },
});

export const _isRunActive = internalQuery({
  args: {
    runId: v.string(),
    leaseId: v.string(),
    recipients: v.array(batchRecipientValidator),
  },
  handler: async (ctx, { runId, leaseId, recipients }): Promise<StillWantedReason> => {
    const run = await ctx.db
      .query("batchBroadcastRuns")
      .withIndex("by_runId", (q) => q.eq("runId", runId))
      .first();
    if (!run || run.activeLeaseId !== leaseId) return "lease_lost";
    if (run.stopRequested || (run.status !== "queued" && run.status !== "sending")) {
      return "stopped";
    }
    const checks = await Promise.all(
      recipients.map(async (recipient) => {
        const [suppressed, deleting, exists] = await Promise.all([
          isEmailSuppressedForMarketing(ctx, recipient.normalizedEmail),
          isRecipientAccountDeleting(
            ctx,
            recipient.targetType,
            recipient.targetId,
            recipient.normalizedEmail,
          ),
          doesSourceRecipientExist(ctx, recipient.targetType, recipient.targetId, recipient.normalizedEmail),
        ]);
        return !suppressed && !deleting && exists;
      }),
    );
    return checks.every(Boolean) ? "active" : "recipients_changed";
  },
});

export const _completeBatchChunk = internalMutation({
  args: {
    runId: v.string(),
    leaseId: v.string(),
    chunkDocId: v.id("batchBroadcastChunks"),
    sentEmails: v.array(v.string()),
    rejectedEmails: v.array(v.string()),
    withdrawn: v.boolean(),
    wasReplay: v.optional(v.boolean()),
    withdrawalReason: v.optional(
      v.union(
        v.literal("stopped"),
        v.literal("lease_lost"),
        v.literal("recipients_changed"),
        v.literal("budget_exhausted"),
        v.literal("rejection_breaker"),
      ),
    ),
    rootRejectedBy422: v.optional(v.boolean()),
    nextBisectSliceSize: v.optional(v.number()),
    failureError: v.optional(v.string()),
    failedIdempotencyKey: v.optional(v.string()),
    nextAllowedSendAt: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const run = await ctx.db
      .query("batchBroadcastRuns")
      .withIndex("by_runId", (q) => q.eq("runId", args.runId))
      .first();
    if (!run || run.activeLeaseId !== args.leaseId) {
      return { outcome: "lease_lost" as const };
    }
    if (args.withdrawn && args.withdrawalReason === "lease_lost") {
      return { outcome: "lease_lost" as const };
    }
    const chunk = await ctx.db.get(args.chunkDocId);
    if (!chunk || chunk.status !== "pending") {
      return { outcome: "noop" as const };
    }
    const now = Date.now();
    const pacingPatch =
      args.nextAllowedSendAt !== undefined
        ? { nextAllowedSendAt: args.nextAllowedSendAt }
        : {};

    const activeRecipientByEmail = new Map(
      chunk.recipients.map((r) => [r.normalizedEmail, r]),
    );
    const sentSet = new Set<string>();
    const handled = new Set<string>();

    for (const email of args.sentEmails) {
      const normalizedEmail = email.trim().toLowerCase();
      sentSet.add(normalizedEmail);
      handled.add(normalizedEmail);
      // Do not recreate stamps for recipients erased while the batch POST was in flight.
      const currentRecipient = activeRecipientByEmail.get(normalizedEmail);
      if (!currentRecipient) continue;
      if (
        await isRecipientAccountDeleting(
          ctx,
          currentRecipient.targetType,
          currentRecipient.targetId,
          normalizedEmail,
        )
      ) {
        continue;
      }
      await ensureCampaignStamp(ctx, run, currentRecipient, now);
    }

    for (const email of args.rejectedEmails) {
      handled.add(email.trim().toLowerCase());
    }

    const remainingRecipients = chunk.recipients.filter(
      (r) => !handled.has(r.normalizedEmail),
    );
    const totalChunkSent = chunk.sentCount + args.sentEmails.length;
    const totalChunkRejected = chunk.rejectedCount + args.rejectedEmails.length;
    const projectedSent = run.sentCount + args.sentEmails.length;
    const projectedRejected = run.rejectedCount + args.rejectedEmails.length;
    const projectedAttempted = projectedSent + projectedRejected;

    // Circuit breaker: if an entire multi-recipient chunk is rejected or cumulative
    // bisect rejections spike above 5% (with >= 5 rejections), halt the wave instead
    // of permanently hard-bounce-suppressing potentially valid recipients on an account
    // or template misconfiguration.
    const wholeChunkRejected =
      totalChunkSent === 0 && totalChunkRejected >= 2 && remainingRecipients.length === 0;
    const rateBreakerTripped =
      projectedRejected >= REJECTION_CIRCUIT_BREAKER_MIN_COUNT &&
      projectedAttempted > 0 &&
      projectedRejected / projectedAttempted > REJECTION_CIRCUIT_BREAKER_RATE;
    if (args.rejectedEmails.length > 0 && (wholeChunkRejected || rateBreakerTripped)) {
      const retainedRecipients = chunk.recipients.filter(
        (r) => !sentSet.has(r.normalizedEmail),
      );
      const breakerReason = wholeChunkRejected
        ? `rejection_circuit_breaker: all ${totalChunkRejected} recipients in chunk ${chunk.chunkIndex} were rejected; skipped auto-suppression and halted wave`
        : `rejection_circuit_breaker: ${projectedRejected}/${projectedAttempted} (${((projectedRejected / projectedAttempted) * 100).toFixed(1)}%) recipients rejected; skipped auto-suppression and halted wave`;
      const combinedError =
        args.failureError !== undefined
          ? `${breakerReason}; partial send error: ${args.failureError}`
          : breakerReason;
      await ctx.db.patch(args.chunkDocId, {
        status: "failed",
        recipients: retainedRecipients,
        sentCount: totalChunkSent,
        rejectedCount: chunk.rejectedCount,
        bisectSliceSize: undefined,
        ...(args.failedIdempotencyKey
          ? { failedIdempotencyKey: args.failedIdempotencyKey }
          : {}),
        completedAt: now,
      });
      await ctx.db.patch(run._id, {
        status: "failed",
        needsReconciliation: true,
        lastError: combinedError,
        sentCount: projectedSent,
        activeLeaseId: undefined,
        activeLeaseExpiresAt: undefined,
        ...pacingPatch,
        updatedAt: now,
      });
      return { outcome: "circuit_breaker" as const, reason: combinedError };
    }

    for (const email of args.rejectedEmails) {
      const normalizedEmail = email.trim().toLowerCase();
      const currentRecipient = activeRecipientByEmail.get(normalizedEmail);
      if (!currentRecipient) continue;
      if (
        await isRecipientAccountDeleting(
          ctx,
          currentRecipient.targetType,
          currentRecipient.targetId,
          normalizedEmail,
        )
      ) {
        continue;
      }
      // Record recipient-specific batch 422 rejections as marketing-only suppressions
      // so transactional/billing mail stays unblocked and existing opt-outs are preserved.
      await upsertEmailSuppression(ctx, {
        email: normalizedEmail,
        reason: "unsubscribe",
        source: `batch-422-bisect:${run.runId}`,
        now,
      });
    }

    if (args.failureError !== undefined) {
      await ctx.db.patch(args.chunkDocId, {
        status: remainingRecipients.length > 0 ? "failed" : "sent",
        recipients: remainingRecipients,
        sentCount: totalChunkSent,
        rejectedCount: totalChunkRejected,
        bisectSliceSize: undefined,
        failedIdempotencyKey:
          remainingRecipients.length > 0 ? args.failedIdempotencyKey : undefined,
        completedAt: now,
      });
      await ctx.db.patch(run._id, {
        status: "failed",
        needsReconciliation: remainingRecipients.length > 0 ? true : undefined,
        lastError: args.failureError,
        sentCount: projectedSent,
        rejectedCount: projectedRejected,
        chunksProcessed:
          remainingRecipients.length === 0 ? run.chunksProcessed + 1 : run.chunksProcessed,
        activeLeaseId: undefined,
        activeLeaseExpiresAt: undefined,
        ...pacingPatch,
        updatedAt: now,
      });
      return { outcome: "failed" as const };
    }

    if (args.withdrawn && remainingRecipients.length > 0) {
      // On a replay of an already-dispatched chunk, a prior worker may have bisected
      // and submitted sub-slices before exiting. Never mint a fresh idempotency key
      // for unresolved recipients after replay progress, bisect entry, or a recipient
      // change: persist confirmed results, preserve the original idempotency key, and
      // require operator reconciliation for the remaining recipients.
      const replayNeedsReconciliation =
        args.wasReplay === true &&
        (args.sentEmails.length > 0 ||
          args.rejectedEmails.length > 0 ||
          args.rootRejectedBy422 === true ||
          args.withdrawalReason === "recipients_changed");
      if (replayNeedsReconciliation) {
        await ctx.db.patch(args.chunkDocId, {
          status: "failed",
          recipients: remainingRecipients,
          sentCount: totalChunkSent,
          rejectedCount: totalChunkRejected,
          bisectSliceSize: undefined,
          completedAt: now,
        });
        await ctx.db.patch(run._id, {
          status: "failed",
          needsReconciliation: true,
          lastError: `replay_withdrawn_with_unresolved_recipients: chunk ${chunk.chunkIndex} replay withdrew (${args.withdrawalReason ?? "withdrawn"}) with ${remainingRecipients.length} unresolved recipient(s); reconcile in Resend under ${chunk.idempotencyKey}`,
          sentCount: projectedSent,
          rejectedCount: projectedRejected,
          activeLeaseId: undefined,
          activeLeaseExpiresAt: undefined,
          ...pacingPatch,
          updatedAt: now,
        });
        return { outcome: "failed" as const };
      }

      // If nothing in this chunk was settled AND a batch POST was already dispatched
      // under chunk.idempotencyKey (and was not explicitly rejected with 422), preserve
      // idempotencyKey/dispatchedAt/payloadHash so resume either replays under the exact
      // same Idempotency-Key or halts for reconciliation instead of risking duplicates.
      const preserveDispatchedKey =
        args.sentEmails.length === 0 &&
        args.rejectedEmails.length === 0 &&
        args.rootRejectedBy422 !== true &&
        chunk.dispatchedAt !== undefined;
      const nextBisectSliceSize =
        args.nextBisectSliceSize !== undefined &&
        Number.isFinite(args.nextBisectSliceSize) &&
        args.nextBisectSliceSize >= 1 &&
        args.nextBisectSliceSize < remainingRecipients.length
          ? Math.floor(args.nextBisectSliceSize)
          : undefined;
      if (preserveDispatchedKey) {
        await ctx.db.patch(args.chunkDocId, {
          status: "pending",
          recipients: remainingRecipients,
          sentCount: totalChunkSent,
          rejectedCount: totalChunkRejected,
        });
      } else {
        const nextRecheckSeq = (chunk.recheckSeq ?? 0) + 1;
        const baseKey = buildChunkIdempotencyKey(args.runId, chunk.chunkIndex);
        await ctx.db.patch(args.chunkDocId, {
          status: "pending",
          recipients: remainingRecipients,
          sentCount: totalChunkSent,
          rejectedCount: totalChunkRejected,
          recheckSeq: nextRecheckSeq,
          idempotencyKey: `${baseKey}:r${nextRecheckSeq}`,
          bisectSliceSize: nextBisectSliceSize,
          dispatchedAt: undefined,
          payloadHash: undefined,
          failedIdempotencyKey: undefined,
          scrubbedAfterDispatch: undefined,
        });
      }
      const shouldContinue =
        args.withdrawalReason === "recipients_changed" && !run.stopRequested;
      const shouldYield =
        args.withdrawalReason === "budget_exhausted" && !run.stopRequested;
      const staySending = shouldContinue || shouldYield;
      await ctx.db.patch(run._id, {
        sentCount: projectedSent,
        rejectedCount: projectedRejected,
        status: staySending ? "sending" : "stopped",
        ...(staySending
          ? { activeLeaseExpiresAt: now + LEASE_TTL_MS }
          : { activeLeaseId: undefined, activeLeaseExpiresAt: undefined }),
        ...pacingPatch,
        updatedAt: now,
      });
      return {
        outcome: shouldContinue
          ? ("continue" as const)
          : shouldYield
            ? ("yield" as const)
            : ("stopped" as const),
      };
    }

    const chunkStatus = totalChunkRejected > 0 ? "partial" : "sent";
    const stopping =
      (args.withdrawn &&
        args.withdrawalReason !== "recipients_changed" &&
        args.withdrawalReason !== "budget_exhausted") ||
      run.stopRequested;
    const nextChunksProcessed = run.chunksProcessed + 1;
    const hasMoreWork =
      !run.sourceExhausted &&
      (run.maxRecipients === undefined ||
        projectedSent + projectedRejected < run.maxRecipients);

    await ctx.db.patch(args.chunkDocId, {
      status: chunkStatus,
      recipients: [],
      sentCount: totalChunkSent,
      rejectedCount: totalChunkRejected,
      bisectSliceSize: undefined,
      failedIdempotencyKey: undefined,
      scrubbedAfterDispatch: undefined,
      completedAt: now,
    });

    await ctx.db.patch(run._id, {
      sentCount: projectedSent,
      rejectedCount: projectedRejected,
      chunksProcessed: nextChunksProcessed,
      status: stopping ? "stopped" : run.status,
      ...(stopping
        ? { activeLeaseId: undefined, activeLeaseExpiresAt: undefined }
        : { activeLeaseExpiresAt: now + LEASE_TTL_MS }),
      ...pacingPatch,
      updatedAt: now,
    });

    return {
      outcome: stopping ? ("stopped" as const) : ("completed_chunk" as const),
      chunksProcessed: nextChunksProcessed,
      sentCount: projectedSent,
      hasMoreWork,
    };
  },
});

export const _markRunKilled = internalMutation({
  args: { runId: v.string(), leaseId: v.string(), reason: v.string() },
  handler: async (ctx, { runId, leaseId, reason }) => {
    const run = await ctx.db
      .query("batchBroadcastRuns")
      .withIndex("by_runId", (q) => q.eq("runId", runId))
      .first();
    if (!run || run.activeLeaseId !== leaseId || run.status === "completed") {
      return { ok: false as const };
    }
    const now = Date.now();
    // Scrub any undispatched pending chunk so killed runs do not retain residual recipient PII.
    // If a pending chunk was already dispatched (e.g., killed on an overdue checkpoint before
    // replaying a crashed dispatch), mark it failed and require reconciliation before any
    // replacement wave can start for this campaign.
    const pendingChunk = await ctx.db
      .query("batchBroadcastChunks")
      .withIndex("by_runId_status", (q) => q.eq("runId", runId).eq("status", "pending"))
      .first();
    let killedWithDispatchedChunk = false;
    if (pendingChunk) {
      if (pendingChunk.dispatchedAt === undefined) {
        await ctx.db.patch(pendingChunk._id, {
          status: "failed",
          recipients: [],
          completedAt: now,
        });
      } else {
        killedWithDispatchedChunk = true;
        await ctx.db.patch(pendingChunk._id, {
          status: "failed",
          completedAt: now,
        });
      }
    }
    await ctx.db.patch(run._id, {
      status: "killed",
      killGateReason: reason,
      ...(killedWithDispatchedChunk && pendingChunk
        ? {
            needsReconciliation: true,
            lastError: `kill_gate_tripped_with_dispatched_chunk: ${reason}; reconcile chunk ${pendingChunk.chunkIndex} in Resend before starting another wave`,
          }
        : {}),
      activeLeaseId: undefined,
      activeLeaseExpiresAt: undefined,
      updatedAt: now,
    });
    return { ok: true as const };
  },
});

export const _markRunFailed = internalMutation({
  args: {
    runId: v.string(),
    leaseId: v.string(),
    error: v.string(),
    reconcileChunkDocId: v.optional(v.id("batchBroadcastChunks")),
  },
  handler: async (ctx, { runId, leaseId, error, reconcileChunkDocId }) => {
    const run = await ctx.db
      .query("batchBroadcastRuns")
      .withIndex("by_runId", (q) => q.eq("runId", runId))
      .first();
    if (!run || run.activeLeaseId !== leaseId || run.status === "completed") {
      return { ok: false as const };
    }
    const now = Date.now();
    if (reconcileChunkDocId) {
      const chunk = await ctx.db.get(reconcileChunkDocId);
      if (chunk && chunk.runId === runId && chunk.status === "pending") {
        await ctx.db.patch(reconcileChunkDocId, {
          status: "failed",
          completedAt: now,
        });
      }
    }
    await ctx.db.patch(run._id, {
      status: "failed",
      ...(reconcileChunkDocId ? { needsReconciliation: true } : {}),
      lastError: error.slice(0, 500),
      activeLeaseId: undefined,
      activeLeaseExpiresAt: undefined,
      updatedAt: now,
    });
    return { ok: true as const };
  },
});

export const _recordKillGateChecked = internalMutation({
  args: { runId: v.string(), leaseId: v.string(), checkedChunk: v.number() },
  handler: async (ctx, { runId, leaseId, checkedChunk }) => {
    const run = await ctx.db
      .query("batchBroadcastRuns")
      .withIndex("by_runId", (q) => q.eq("runId", runId))
      .first();
    if (!run || run.activeLeaseId !== leaseId || run.status === "completed") {
      return { ok: false as const };
    }
    await ctx.db.patch(run._id, {
      lastKillGateCheckedChunk: Math.max(run.lastKillGateCheckedChunk ?? 0, checkedChunk),
      updatedAt: Date.now(),
    });
    return { ok: true as const };
  },
});

type ReconciledChunkResolutionInput =
  | "already_sent"
  | "not_sent"
  | { sentEmails: string[]; notSentEmails: string[] };

async function filterActiveRequeueRecipients(
  ctx: MutationCtx,
  recipients: readonly CandidateRecipient[],
): Promise<CandidateRecipient[]> {
  const checks = await Promise.all(
    recipients.map(async (recipient) => {
      const [deleting, exists] = await Promise.all([
        isRecipientAccountDeleting(
          ctx,
          recipient.targetType,
          recipient.targetId,
          recipient.normalizedEmail,
        ),
        doesSourceRecipientExist(
          ctx,
          recipient.targetType,
          recipient.targetId,
          recipient.normalizedEmail,
        ),
      ]);
      return !deleting && exists ? recipient : null;
    }),
  );
  return checks.filter((r): r is CandidateRecipient => r !== null);
}

async function reconcileFailedChunk(
  ctx: MutationCtx,
  run: Doc<"batchBroadcastRuns">,
  failedChunk: Doc<"batchBroadcastChunks">,
  resolution: ReconciledChunkResolutionInput,
  now: number,
  options: { keepKilled: boolean; scrubbedAcceptedCount?: number },
): Promise<{ reconciledSentCount: number; reconciledChunksProcessed: number }> {
  const scrubbedAcceptedCount = options.scrubbedAcceptedCount ?? 0;
  if (!Number.isInteger(scrubbedAcceptedCount) || scrubbedAcceptedCount < 0) {
    throw new Error(
      `[batchRunner] invalid_scrubbed_accepted_count: scrubbedAcceptedCount must be a non-negative integer (received ${scrubbedAcceptedCount})`,
    );
  }
  if (resolution === "not_sent" && scrubbedAcceptedCount > 0) {
    throw new Error(
      `[batchRunner] invalid_scrubbed_accepted_count: scrubbedAcceptedCount cannot be > 0 when reconciledChunkResolution is "not_sent"`,
    );
  }

  if (resolution === "already_sent") {
    const reconciledSentCount = failedChunk.recipients.length + scrubbedAcceptedCount;
    for (const recipient of failedChunk.recipients) {
      if (
        await isRecipientAccountDeleting(
          ctx,
          recipient.targetType,
          recipient.targetId,
          recipient.normalizedEmail,
        )
      ) {
        continue;
      }
      await ensureCampaignStamp(ctx, run, recipient, now);
    }
    await ctx.db.patch(failedChunk._id, {
      status: failedChunk.rejectedCount > 0 ? "partial" : "sent",
      sentCount: failedChunk.sentCount + reconciledSentCount,
      recipients: [],
      bisectSliceSize: undefined,
      failedIdempotencyKey: undefined,
      scrubbedAfterDispatch: undefined,
      completedAt: now,
    });
    return { reconciledSentCount, reconciledChunksProcessed: 1 };
  }

  if (resolution === "not_sent") {
    if (options.keepKilled) {
      // Killed runs never resume sending; clear recipients & dispatch markers so a
      // replacement wave can deliver them cleanly without duplicate-send risk.
      await ctx.db.patch(failedChunk._id, {
        status: "failed",
        recipients: [],
        bisectSliceSize: undefined,
        dispatchedAt: undefined,
        payloadHash: undefined,
        failedIdempotencyKey: undefined,
        scrubbedAfterDispatch: undefined,
        completedAt: now,
      });
      return { reconciledSentCount: 0, reconciledChunksProcessed: 0 };
    }
    // Strip deleting/erased/email-changed recipients BEFORE moving this chunk from
    // `failed` to `pending` so concurrent account erasure paginating `failed` never
    // misses a recipient that moved back into the already-scanned `pending` partition.
    const activeRecipients = await filterActiveRequeueRecipients(ctx, failedChunk.recipients);
    if (activeRecipients.length === 0) {
      await ctx.db.patch(failedChunk._id, {
        status: failedChunk.rejectedCount > 0 ? "partial" : "sent",
        recipients: [],
        bisectSliceSize: undefined,
        dispatchedAt: undefined,
        payloadHash: undefined,
        failedIdempotencyKey: undefined,
        scrubbedAfterDispatch: undefined,
        completedAt: now,
      });
      return { reconciledSentCount: 0, reconciledChunksProcessed: 1 };
    }
    const nextRecheckSeq = (failedChunk.recheckSeq ?? 0) + 1;
    const baseKey = buildChunkIdempotencyKey(run.runId, failedChunk.chunkIndex);
    await ctx.db.patch(failedChunk._id, {
      status: "pending",
      recipients: activeRecipients,
      idempotencyKey: `${baseKey}:r${nextRecheckSeq}`,
      recheckSeq: nextRecheckSeq,
      bisectSliceSize: undefined,
      dispatchedAt: undefined,
      payloadHash: undefined,
      failedIdempotencyKey: undefined,
      scrubbedAfterDispatch: undefined,
      completedAt: undefined,
    });
    return { reconciledSentCount: 0, reconciledChunksProcessed: 0 };
  }

  const sentSet = new Set(
    resolution.sentEmails.map((e) => e.trim().toLowerCase()).filter(Boolean),
  );
  const notSentSet = new Set(
    resolution.notSentEmails.map((e) => e.trim().toLowerCase()).filter(Boolean),
  );
  for (const email of sentSet) {
    if (notSentSet.has(email)) {
      throw new Error(
        `[batchRunner] reconciledChunkResolution lists ${maskEmailForLog(email)} in both sentEmails and notSentEmails`,
      );
    }
  }
  const chunkEmails = new Set(failedChunk.recipients.map((r) => r.normalizedEmail));
  for (const email of [...sentSet, ...notSentSet]) {
    if (!chunkEmails.has(email)) {
      throw new Error(
        `[batchRunner] reconciledChunkResolution contains recipient ${maskEmailForLog(email)} not present in failed chunk ${failedChunk.chunkIndex}`,
      );
    }
  }
  const sentRecipients: CandidateRecipient[] = [];
  const notSentRecipients: CandidateRecipient[] = [];
  let missingCount = 0;
  for (const recipient of failedChunk.recipients) {
    if (sentSet.has(recipient.normalizedEmail)) {
      sentRecipients.push(recipient);
    } else if (notSentSet.has(recipient.normalizedEmail)) {
      notSentRecipients.push(recipient);
    } else {
      missingCount++;
    }
  }
  if (missingCount > 0) {
    throw new Error(
      `[batchRunner] reconciledChunkResolution must account for all ${failedChunk.recipients.length} recipients in failed chunk ${failedChunk.chunkIndex} (${missingCount} missing)`,
    );
  }

  const reconciledSentCount = sentRecipients.length + scrubbedAcceptedCount;
  for (const recipient of sentRecipients) {
    if (
      await isRecipientAccountDeleting(
        ctx,
        recipient.targetType,
        recipient.targetId,
        recipient.normalizedEmail,
      )
    ) {
      continue;
    }
    await ensureCampaignStamp(ctx, run, recipient, now);
  }
  const activeNotSentRecipients = options.keepKilled
    ? []
    : await filterActiveRequeueRecipients(ctx, notSentRecipients);
  if (activeNotSentRecipients.length === 0 || options.keepKilled) {
    const chunkCompleted = notSentRecipients.length === 0 || (!options.keepKilled && activeNotSentRecipients.length === 0);
    await ctx.db.patch(failedChunk._id, {
      status: chunkCompleted
        ? failedChunk.rejectedCount > 0
          ? "partial"
          : "sent"
        : "failed",
      sentCount: failedChunk.sentCount + reconciledSentCount,
      recipients: [],
      bisectSliceSize: undefined,
      dispatchedAt: chunkCompleted ? failedChunk.dispatchedAt : undefined,
      payloadHash: chunkCompleted ? failedChunk.payloadHash : undefined,
      failedIdempotencyKey: undefined,
      scrubbedAfterDispatch: undefined,
      completedAt: now,
    });
    return {
      reconciledSentCount,
      reconciledChunksProcessed: chunkCompleted ? 1 : 0,
    };
  }

  const nextRecheckSeq = (failedChunk.recheckSeq ?? 0) + 1;
  const baseKey = buildChunkIdempotencyKey(run.runId, failedChunk.chunkIndex);
  await ctx.db.patch(failedChunk._id, {
    status: "pending",
    recipients: activeNotSentRecipients,
    sentCount: failedChunk.sentCount + reconciledSentCount,
    idempotencyKey: `${baseKey}:r${nextRecheckSeq}`,
    recheckSeq: nextRecheckSeq,
    bisectSliceSize: undefined,
    dispatchedAt: undefined,
    payloadHash: undefined,
    failedIdempotencyKey: undefined,
    scrubbedAfterDispatch: undefined,
    completedAt: undefined,
  });
  return { reconciledSentCount, reconciledChunksProcessed: 0 };
}

async function findActiveFailedChunk(
  ctx: QueryCtx | MutationCtx,
  runId: string,
): Promise<Doc<"batchBroadcastChunks"> | null> {
  const failedChunks = await ctx.db
    .query("batchBroadcastChunks")
    .withIndex("by_runId_status", (q) => q.eq("runId", runId).eq("status", "failed"))
    .collect();
  // Exclude already-settled historical failed chunks (empty recipients and no
  // unresolved dispatch marker) and prefer the most recent unresolved failure.
  for (let i = failedChunks.length - 1; i >= 0; i--) {
    const chunk = failedChunks[i]!;
    if (chunk.recipients.length > 0 || chunk.dispatchedAt !== undefined) {
      return chunk;
    }
  }
  return null;
}

async function findActiveReconcilableChunk(
  ctx: QueryCtx | MutationCtx,
  runId: string,
): Promise<Doc<"batchBroadcastChunks"> | null> {
  const activeFailed = await findActiveFailedChunk(ctx, runId);
  if (activeFailed) return activeFailed;
  const pendingChunk = await ctx.db
    .query("batchBroadcastChunks")
    .withIndex("by_runId_status", (q) => q.eq("runId", runId).eq("status", "pending"))
    .first();
  return pendingChunk && pendingChunk.dispatchedAt !== undefined ? pendingChunk : null;
}

function verifyReconciliationTarget(
  targetChunk: Doc<"batchBroadcastChunks"> | null,
  expectedChunkIndex: number | undefined,
  expectedIdempotencyKey: string | undefined,
  allowNoTarget: boolean,
): { ok: true } | { ok: false; reason: string } {
  if (!targetChunk) {
    if (!allowNoTarget || expectedChunkIndex !== undefined || expectedIdempotencyKey !== undefined) {
      return {
        ok: false,
        reason: `stale_reconciliation_target: no active reconcilable chunk remains for chunk ${expectedChunkIndex ?? "unknown"} (${expectedIdempotencyKey ?? "unknown"}); refresh getBatchBroadcastStatus`,
      };
    }
    return { ok: true };
  }
  if (expectedChunkIndex === undefined || expectedIdempotencyKey === undefined) {
    return {
      ok: false,
      reason: `reconciliation_requires_chunk_binding: pass expectedChunkIndex (${targetChunk.chunkIndex}) and expectedIdempotencyKey (${targetChunk.idempotencyKey}) from getBatchBroadcastStatus`,
    };
  }
  if (
    targetChunk.chunkIndex !== expectedChunkIndex ||
    targetChunk.idempotencyKey !== expectedIdempotencyKey
  ) {
    return {
      ok: false,
      reason: `stale_reconciliation_target: expected chunk ${expectedChunkIndex} (${expectedIdempotencyKey}) but active chunk is ${targetChunk.chunkIndex} (${targetChunk.idempotencyKey}); refresh getBatchBroadcastStatus`,
    };
  }
  return { ok: true };
}

export const _prepareResumeRun = internalMutation({
  args: {
    runId: v.string(),
    leaseId: v.string(),
    reconciledChunkResolution: v.optional(reconciledChunkResolutionValidator),
    expectedChunkIndex: v.optional(v.number()),
    expectedIdempotencyKey: v.optional(v.string()),
    scrubbedAcceptedCount: v.optional(v.number()),
    settleOnly: v.optional(v.boolean()),
  },
  handler: async (
    ctx,
    {
      runId,
      leaseId,
      reconciledChunkResolution,
      expectedChunkIndex,
      expectedIdempotencyKey,
      scrubbedAcceptedCount,
      settleOnly,
    },
  ) => {
    const run = await ctx.db
      .query("batchBroadcastRuns")
      .withIndex("by_runId", (q) => q.eq("runId", runId))
      .first();
    if (!run) {
      throw new Error(`[batchRunner] unknown runId: ${runId}`);
    }
    if (run.status === "completed") {
      return { resumable: false as const, reason: "already_completed" };
    }
    const now = Date.now();
    if (run.status === "killed") {
      if (run.needsReconciliation && reconciledChunkResolution) {
        const targetChunk = await findActiveReconcilableChunk(ctx, runId);
        const binding = verifyReconciliationTarget(
          targetChunk,
          expectedChunkIndex,
          expectedIdempotencyKey,
          false,
        );
        if (!binding.ok) {
          return { resumable: false as const, reason: binding.reason };
        }
        const { reconciledSentCount, reconciledChunksProcessed } = targetChunk
          ? await reconcileFailedChunk(
              ctx,
              run,
              targetChunk,
              reconciledChunkResolution,
              now,
              { keepKilled: true, scrubbedAcceptedCount },
            )
          : { reconciledSentCount: 0, reconciledChunksProcessed: 0 };
        await ctx.db.patch(run._id, {
          needsReconciliation: undefined,
          lastError: undefined,
          sentCount: run.sentCount + reconciledSentCount,
          chunksProcessed: run.chunksProcessed + reconciledChunksProcessed,
          updatedAt: now,
        });
        return {
          resumable: false as const,
          reason: `killed_reconciled:${run.killGateReason ?? "kill_gate_tripped"}`,
        };
      }
      return {
        resumable: false as const,
        reason: `killed:${run.killGateReason ?? "kill_gate_tripped"}`,
      };
    }
    if (
      run.status === "sending" &&
      run.activeLeaseExpiresAt !== undefined &&
      run.activeLeaseExpiresAt > now
    ) {
      return { resumable: false as const, reason: "already_sending" };
    }
    if (settleOnly) {
      if (!reconciledChunkResolution) {
        return {
          resumable: false as const,
          reason: "settle_requires_reconciled_chunk_resolution",
        };
      }
      const targetChunk = await findActiveReconcilableChunk(ctx, runId);
      const binding = verifyReconciliationTarget(
        targetChunk,
        expectedChunkIndex,
        expectedIdempotencyKey,
        true,
      );
      if (!binding.ok) {
        return { resumable: false as const, reason: binding.reason };
      }
      const { reconciledSentCount, reconciledChunksProcessed } = targetChunk
        ? await reconcileFailedChunk(
            ctx,
            run,
            targetChunk,
            reconciledChunkResolution,
            now,
            { keepKilled: true, scrubbedAcceptedCount },
          )
        : { reconciledSentCount: 0, reconciledChunksProcessed: 0 };
      if (!targetChunk) {
        const pendingChunk = await ctx.db
          .query("batchBroadcastChunks")
          .withIndex("by_runId_status", (q) => q.eq("runId", runId).eq("status", "pending"))
          .first();
        if (pendingChunk && pendingChunk.dispatchedAt === undefined) {
          await ctx.db.patch(pendingChunk._id, {
            status: "failed",
            recipients: [],
            completedAt: now,
          });
        }
      }
      await ctx.db.patch(run._id, {
        status: "stopped",
        stopRequested: true,
        stopReason: "operator_settled",
        needsReconciliation: undefined,
        lastError: undefined,
        sentCount: run.sentCount + reconciledSentCount,
        chunksProcessed: run.chunksProcessed + reconciledChunksProcessed,
        activeLeaseId: undefined,
        activeLeaseExpiresAt: undefined,
        updatedAt: now,
      });
      return { resumable: false as const, reason: "settled_stopped" };
    }
    if (run.needsReconciliation && !reconciledChunkResolution) {
      return {
        resumable: false as const,
        reason: `needs_reconciliation:${run.lastError ?? "manual_reconciliation_required"}`,
      };
    }
    for (const activeStatus of ["queued", "sending", "paused"] as const) {
      const otherRuns = await ctx.db
        .query("batchBroadcastRuns")
        .withIndex("by_campaign_status", (q) =>
          q.eq("campaignId", run.campaignId).eq("status", activeStatus),
        )
        .collect();
      const conflict = otherRuns.find((other) => other.runId !== runId);
      if (conflict) {
        return {
          resumable: false as const,
          reason: `campaign_already_active:${conflict.runId}`,
        };
      }
      // Enforce the global single-active-wave lock across all campaigns so resuming
      // another campaign cannot exceed the <=3 req/s Resend pacing budget.
      const globalActiveRuns = await ctx.db
        .query("batchBroadcastRuns")
        .withIndex("by_status", (q) => q.eq("status", activeStatus))
        .collect();
      const globalConflict = globalActiveRuns.find((other) => other.runId !== runId);
      if (globalConflict) {
        return {
          resumable: false as const,
          reason: `global_wave_already_active:${globalConflict.runId}`,
        };
      }
    }
    if (!run.needsReconciliation) {
      for (const peerStatus of ["failed", "stopped", "killed"] as const) {
        const peerRuns = await ctx.db
          .query("batchBroadcastRuns")
          .withIndex("by_campaign_status", (q) =>
            q.eq("campaignId", run.campaignId).eq("status", peerStatus),
          )
          .collect();
        for (const peer of peerRuns) {
          if (peer.runId === runId) continue;
          if (peer.needsReconciliation === true || (await hasPendingDispatchedChunk(ctx, peer.runId))) {
            return {
              resumable: false as const,
              reason: `campaign_has_unreconciled_run:${peer.runId}`,
            };
          }
        }
      }
    }
    let reconciledSentCount = 0;
    let reconciledChunksProcessed = 0;
    if (reconciledChunkResolution) {
      const targetChunk = await findActiveReconcilableChunk(ctx, runId);
      const binding = verifyReconciliationTarget(
        targetChunk,
        expectedChunkIndex,
        expectedIdempotencyKey,
        false,
      );
      if (!binding.ok) {
        return { resumable: false as const, reason: binding.reason };
      }
      if (targetChunk) {
        const reconciled = await reconcileFailedChunk(
          ctx,
          run,
          targetChunk,
          reconciledChunkResolution,
          now,
          { keepKilled: false, scrubbedAcceptedCount },
        );
        reconciledSentCount = reconciled.reconciledSentCount;
        reconciledChunksProcessed = reconciled.reconciledChunksProcessed;
      }
    }
    await ctx.db.patch(run._id, {
      status: "sending",
      stopRequested: false,
      lastError: undefined,
      needsReconciliation: undefined,
      sentCount: run.sentCount + reconciledSentCount,
      chunksProcessed: run.chunksProcessed + reconciledChunksProcessed,
      activeLeaseId: leaseId,
      activeLeaseExpiresAt: now + LEASE_TTL_MS,
      updatedAt: now,
    });
    return { resumable: true as const };
  },
});

export const stopBatchBroadcastRun = internalMutation({
  args: {
    runId: v.string(),
    reason: v.optional(v.string()),
  },
  handler: async (ctx, { runId, reason }) => {
    const run = await ctx.db
      .query("batchBroadcastRuns")
      .withIndex("by_runId", (q) => q.eq("runId", runId))
      .first();
    if (!run) {
      throw new Error(`[batchRunner] unknown runId: ${runId}`);
    }
    const now = Date.now();
    const immediateStop = run.status === "queued" || run.status === "paused";
    await ctx.db.patch(run._id, {
      stopRequested: true,
      stopReason: reason ?? "operator_stopped",
      ...(immediateStop ? { status: "stopped" as const } : {}),
      updatedAt: now,
    });
    return { runId, status: immediateStop ? "stopped" : run.status, stopRequested: true };
  },
});

export const getBatchBroadcastStatus = internalQuery({
  args: { runId: v.string() },
  handler: async (ctx, { runId }) => {
    const run = await ctx.db
      .query("batchBroadcastRuns")
      .withIndex("by_runId", (q) => q.eq("runId", runId))
      .first();
    if (!run) return null;
    const [pendingChunk, failedChunk] = await Promise.all([
      ctx.db
        .query("batchBroadcastChunks")
        .withIndex("by_runId_status", (q) => q.eq("runId", runId).eq("status", "pending"))
        .first(),
      findActiveFailedChunk(ctx, runId),
    ]);
    return {
      runId: run.runId,
      campaignId: run.campaignId,
      waveId: run.waveId,
      source: run.source,
      status: run.status,
      stopRequested: run.stopRequested,
      stopReason: run.stopReason ?? null,
      from: run.from,
      replyTo: run.replyTo,
      sentCount: run.sentCount,
      rejectedCount: run.rejectedCount,
      skippedInvalidCount: run.skippedInvalidCount,
      skippedSuppressedCount: run.skippedSuppressedCount,
      skippedDeletingCount: run.skippedDeletingCount,
      skippedDuplicateCount: run.skippedDuplicateCount,
      chunksProcessed: run.chunksProcessed,
      nextChunkIndex: run.nextChunkIndex,
      sourceExhausted: run.sourceExhausted,
      pendingChunkIndex: pendingChunk?.chunkIndex ?? null,
      pendingChunkIdempotencyKey: pendingChunk?.idempotencyKey ?? null,
      hasPendingDispatchedChunk: pendingChunk?.dispatchedAt !== undefined,
      needsReconciliation: run.needsReconciliation === true,
      failedChunk: failedChunk
        ? {
            chunkIndex: failedChunk.chunkIndex,
            idempotencyKey: failedChunk.idempotencyKey,
            failedIdempotencyKey: failedChunk.failedIdempotencyKey ?? null,
            recipientCount: failedChunk.recipients.length,
          }
        : null,
      killGateReason: run.killGateReason ?? null,
      lastError: run.lastError ?? null,
    };
  },
});

function evaluateKillGateRates(
  stats: { delivered: number; bounced: number; complained: number },
  args: {
    sentCount: number;
    bounceKillThreshold: number;
    complaintKillThreshold: number;
  },
): { tripped: false } | { tripped: true; reason: string } {
  // Always bound the denominator by max(delivered, sentCount, eventCount) so early
  // bounce/complaint webhooks arriving while most email.delivered webhooks are still
  // in flight cannot falsely kill a healthy wave, while true high-bounce/all-bounce
  // waves still trip promptly.
  const bounceDenominator = Math.max(stats.delivered, args.sentCount, stats.bounced);
  const effectiveBounceRate =
    stats.bounced > 0 && bounceDenominator > 0 ? stats.bounced / bounceDenominator : null;
  if (effectiveBounceRate !== null && effectiveBounceRate > args.bounceKillThreshold) {
    return {
      tripped: true,
      reason: `bounce_rate_${(effectiveBounceRate * 100).toFixed(2)}%_exceeded_${(args.bounceKillThreshold * 100).toFixed(2)}%`,
    };
  }
  const complaintDenominator = Math.max(stats.delivered, args.sentCount, stats.complained);
  const effectiveComplaintRate =
    stats.complained > 0 && complaintDenominator > 0
      ? stats.complained / complaintDenominator
      : null;
  if (effectiveComplaintRate !== null && effectiveComplaintRate > args.complaintKillThreshold) {
    return {
      tripped: true,
      reason: `complaint_rate_${(effectiveComplaintRate * 100).toFixed(3)}%_exceeded_${(args.complaintKillThreshold * 100).toFixed(3)}%`,
    };
  }
  return { tripped: false };
}

async function checkMidWaveKillGate(
  ctx: ActionCtx,
  args: {
    waveId: string;
    sentCount: number;
    unrecordedDispatchedCount?: number;
    bounceKillThreshold: number;
    complaintKillThreshold: number;
  },
): Promise<
  | { outcome: "pass" }
  | { outcome: "kill"; reason: string }
  | { outcome: "reconcile"; reason: string }
> {
  const stats = await ctx.runAction(internal.broadcast.metrics.getKillGateStats, {
    broadcastId: batchWaveMetricId(args.waveId),
  });
  const confirmed = evaluateKillGateRates(stats, args);
  if (!confirmed.tripped) {
    return { outcome: "pass" };
  }
  const unrecorded = args.unrecordedDispatchedCount ?? 0;
  if (unrecorded > 0) {
    // When an unrecorded dispatched chunk is pending, only kill immediately if the
    // threshold is STILL exceeded even assuming Resend accepted every recipient in
    // that chunk. If the unrecorded chunk's outcome decides the gate, halt for
    // operator reconciliation without falsely killing a healthy wave OR marking
    // the checkpoint passed.
    const inclusive = evaluateKillGateRates(stats, {
      ...args,
      sentCount: args.sentCount + unrecorded,
    });
    if (!inclusive.tripped) {
      return { outcome: "reconcile", reason: confirmed.reason };
    }
    return { outcome: "kill", reason: inclusive.reason };
  }
  return { outcome: "kill", reason: confirmed.reason };
}

async function buildBatchMessages(args: {
  recipients: readonly CandidateRecipient[];
  campaignId: string;
  waveId: string;
  from: string;
  replyTo: string;
  subject: string;
  htmlTemplate: string;
  textTemplate: string;
}): Promise<BroadcastBatchMessage[]> {
  const tags = [
    { name: "campaign_id", value: sanitizeResendTagValue(args.campaignId) },
    { name: "wave_id", value: sanitizeResendTagValue(args.waveId) },
  ];
  const messages: BroadcastBatchMessage[] = [];
  for (const recipient of args.recipients) {
    const unsubscribeUrl =
      recipient.targetType === "user"
        ? await buildUnsubscribeUrl(recipient.targetId, "marketing")
        : await buildContactUnsubscribeUrl("registration", recipient.targetId, "marketing");
    if (!unsubscribeUrl) {
      throw new Error(
        "[batchRunner] EMAIL_UNSUBSCRIBE_SECRET and https CONVEX_SITE_URL must be configured before sending",
      );
    }
    const headers = listUnsubscribeHeaders(unsubscribeUrl);
    messages.push({
      from: args.from,
      to: recipient.normalizedEmail,
      replyTo: args.replyTo,
      subject: args.subject,
      html: args.htmlTemplate.split(UNSUBSCRIBE_URL_PLACEHOLDER).join(unsubscribeUrl),
      text: args.textTemplate.split(UNSUBSCRIBE_URL_PLACEHOLDER).join(unsubscribeUrl),
      headers,
      tags,
    });
  }
  return messages;
}

async function runChunkLoop(
  ctx: ActionCtx,
  runId: string,
  leaseId: string,
  maxChunksPerInvocation: number,
  initialNextAllowedSendAt?: number | null,
): Promise<{
  status: string;
  chunksSentThisInvocation: number;
  scheduledContinuation: boolean;
}> {
  let chunksSentThisInvocation = 0;
  let pacer: BatchPacer | null = null;
  let transport: BroadcastBatchTransport | null = null;
  let lastCheckedMilestone = 0;
  const invocationBudgetMs = testInvocationBudgetMs ?? DEFAULT_INVOCATION_BUDGET_MS;
  const invocationStartedAt = Date.now();
  const maxSteps = maxChunksPerInvocation * 10;
  let continuationDelayMs = 0;

  for (
    let step = 0;
    step < maxSteps && chunksSentThisInvocation < maxChunksPerInvocation;
    step++
  ) {
    const loopNow = Date.now();
    const elapsedMs = loopNow - invocationStartedAt;
    if (chunksSentThisInvocation > 0) {
      const waitNeededMs =
        pacer && pacer.nextAllowedAt !== null ? Math.max(0, pacer.nextAllowedAt - loopNow) : 0;
      if (elapsedMs + waitNeededMs >= invocationBudgetMs) {
        continuationDelayMs = Math.min(waitNeededMs, Math.floor(LEASE_TTL_MS / 2));
        break;
      }
    }

    let next;
    try {
      next = await ctx.runMutation(
        internal.broadcast.batchRunner._prepareOrLoadNextChunk,
        { runId, leaseId },
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await ctx.runMutation(internal.broadcast.batchRunner._markRunFailed, {
        runId,
        leaseId,
        error: `prepare_chunk_failed: ${message}`,
      });
      throw err;
    }

    if (next.action === "missing") {
      return { status: "missing", chunksSentThisInvocation, scheduledContinuation: false };
    }
    if (next.action === "lease_lost") {
      return { status: "lease_lost", chunksSentThisInvocation, scheduledContinuation: false };
    }
    if (next.action === "stopped") {
      return { status: "stopped", chunksSentThisInvocation, scheduledContinuation: false };
    }
    if (next.action === "completed") {
      return { status: "completed", chunksSentThisInvocation, scheduledContinuation: false };
    }
    if (next.action === "terminal") {
      return { status: next.status, chunksSentThisInvocation, scheduledContinuation: false };
    }
    if (next.action === "continue") {
      continue;
    }

    const { runSnapshot } = next;
    lastCheckedMilestone = Math.max(lastCheckedMilestone, runSnapshot.lastKillGateCheckedChunk);

    pacer ??= new BatchPacer({
      pacingMs: runSnapshot.pacingMs,
      nextAllowedAt: initialNextAllowedSendAt ?? runSnapshot.nextAllowedSendAt ?? undefined,
      ...(testPacingSleep ? { sleep: testPacingSleep } : {}),
    });

    if (pacer.nextAllowedAt !== null) {
      const preWaitNow = Date.now();
      const waitNeededMs = Math.max(0, pacer.nextAllowedAt - preWaitNow);
      if (waitNeededMs > 0 && preWaitNow - invocationStartedAt + waitNeededMs >= invocationBudgetMs) {
        continuationDelayMs = Math.min(waitNeededMs, Math.floor(LEASE_TTL_MS / 2));
        break;
      }
    }

    try {
      // Catch up any overdue kill-gate milestone before sending the next chunk
      // (e.g., after reconciling a failed chunk as already_sent or resuming after a
      // stop on a checkpoint chunk). When the next chunk was already dispatched before
      // a crash, check both the confirmed sentCount and the inclusive count so we
      // neither falsely kill a healthy wave nor mark the checkpoint passed if Resend
      // rejected that chunk.
      const preSendDue = latestDueKillGateMilestone(
        runSnapshot.chunksProcessed,
        runSnapshot.killGateCheckIntervalChunks,
      );
      if (preSendDue > lastCheckedMilestone) {
        const gate = await checkMidWaveKillGate(ctx, {
          waveId: runSnapshot.waveId,
          sentCount: runSnapshot.sentCount,
          unrecordedDispatchedCount: next.wasAlreadyDispatched ? next.recipients.length : 0,
          bounceKillThreshold: runSnapshot.bounceKillThreshold,
          complaintKillThreshold: runSnapshot.complaintKillThreshold,
        });
        if (gate.outcome === "kill") {
          const killed = await ctx.runMutation(
            internal.broadcast.batchRunner._markRunKilled,
            { runId, leaseId, reason: gate.reason },
          );
          if (!killed.ok) {
            return { status: "lease_lost", chunksSentThisInvocation, scheduledContinuation: false };
          }
          console.warn(`[batchRunner] run=${runId} halted by mid-wave kill gate: ${gate.reason}`);
          return { status: "killed", chunksSentThisInvocation, scheduledContinuation: false };
        }
        if (gate.outcome === "reconcile") {
          const failed = await ctx.runMutation(
            internal.broadcast.batchRunner._markRunFailed,
            {
              runId,
              leaseId,
              error: `ambiguous_kill_gate_with_dispatched_chunk: ${gate.reason}; reconcile chunk ${next.chunkIndex} in Resend so the kill gate can evaluate the exact accepted count`,
              reconcileChunkDocId: next.chunkDocId,
            },
          );
          if (!failed.ok) {
            return { status: "lease_lost", chunksSentThisInvocation, scheduledContinuation: false };
          }
          console.warn(
            `[batchRunner] run=${runId} halted for reconciliation before kill-gate checkpoint: ${gate.reason}`,
          );
          return { status: "failed", chunksSentThisInvocation, scheduledContinuation: false };
        }
        const recorded = await ctx.runMutation(
          internal.broadcast.batchRunner._recordKillGateChecked,
          { runId, leaseId, checkedChunk: preSendDue },
        );
        if (!recorded.ok) {
          return { status: "lease_lost", chunksSentThisInvocation, scheduledContinuation: false };
        }
        lastCheckedMilestone = preSendDue;
      }

      transport ??= createTransport(runSnapshot.from, runSnapshot.replyTo);
      const messages = await buildBatchMessages({
        recipients: next.recipients,
        campaignId: runSnapshot.campaignId,
        waveId: runSnapshot.waveId,
        from: runSnapshot.from,
        replyTo: runSnapshot.replyTo,
        subject: runSnapshot.subject,
        htmlTemplate: runSnapshot.htmlTemplate,
        textTemplate: runSnapshot.textTemplate,
      });
      const payloadHash = await computeBatchPayloadHash(
        messages,
        runSnapshot.from,
        runSnapshot.replyTo,
      );

      const recipientByEmail = new Map(
        next.recipients.map((recipient) => [recipient.normalizedEmail, recipient]),
      );
      let dispatchBlockReason:
        | "lease_lost"
        | "stopped"
        | "payload_changed"
        | "ambiguous_after_dispatch"
        | null = null;

      const result = await sendChunkWithBisect({
        transport,
        messages,
        baseIdempotencyKey: next.idempotencyKey,
        pacer,
        deadlineAt: invocationStartedAt + invocationBudgetMs,
        initialSliceSize: next.bisectSliceSize,
        shouldAbortOnRejections: ({ rejectedCount }) => {
          const projectedRejected = runSnapshot.rejectedCount + rejectedCount;
          const worstCaseAttempted =
            runSnapshot.sentCount + runSnapshot.rejectedCount + messages.length;
          return (
            projectedRejected >= REJECTION_CIRCUIT_BREAKER_MIN_COUNT &&
            worstCaseAttempted > 0 &&
            projectedRejected / worstCaseAttempted > REJECTION_CIRCUIT_BREAKER_RATE
          );
        },
        stillWanted: (slice) => {
          if (
            next.dispatchedAt !== undefined &&
            Date.now() - next.dispatchedAt >= RESEND_IDEMPOTENCY_REPLAY_CUTOFF_MS
          ) {
            return Promise.resolve("recipients_changed" as const);
          }
          const sliceRecipients = slice
            .map((msg) => recipientByEmail.get(msg.to))
            .filter((r): r is CandidateRecipient => r !== undefined);
          return ctx.runQuery(internal.broadcast.batchRunner._isRunActive, {
            runId,
            leaseId,
            recipients: sliceRecipients.length > 0 ? sliceRecipients : next.recipients,
          });
        },
        onBeforeFirstSend: async () => {
          const dispatchClaim = await ctx.runMutation(
            internal.broadcast.batchRunner._markChunkDispatched,
            {
              runId,
              leaseId,
              chunkDocId: next.chunkDocId,
              payloadHash,
              expectedEmails: next.recipients.map((r) => r.normalizedEmail),
            },
          );
          if (!dispatchClaim.ok) {
            if (dispatchClaim.reason === "recipients_changed") {
              return "recipients_changed";
            }
            dispatchBlockReason = dispatchClaim.reason;
            return dispatchClaim.reason === "lease_lost" ? "lease_lost" : "stopped";
          }
          return "active";
        },
      });

      if (dispatchBlockReason !== null) {
        return {
          status:
            dispatchBlockReason === "payload_changed" ||
            dispatchBlockReason === "ambiguous_after_dispatch"
              ? "failed"
              : dispatchBlockReason,
          chunksSentThisInvocation,
          scheduledContinuation: false,
        };
      }

      for (const rejected of result.rejected) {
        console.warn(
          `[batchRunner] run=${runId} isolated ${rejected.status} recipient ${maskEmailForLog(rejected.email)}`,
        );
      }

      const completion = await ctx.runMutation(
        internal.broadcast.batchRunner._completeBatchChunk,
        {
          runId,
          leaseId,
          chunkDocId: next.chunkDocId,
          sentEmails: result.sent.map((entry) => entry.email),
          rejectedEmails: result.rejected.map((entry) => entry.email),
          withdrawn: result.withdrawn,
          wasReplay: next.wasAlreadyDispatched,
          ...(result.withdrawalReason ? { withdrawalReason: result.withdrawalReason } : {}),
          ...(result.rootRejectedBy422 ? { rootRejectedBy422: true } : {}),
          ...(result.nextBisectSliceSize !== undefined
            ? { nextBisectSliceSize: result.nextBisectSliceSize }
            : {}),
          ...(pacer.nextAllowedAt !== null ? { nextAllowedSendAt: pacer.nextAllowedAt } : {}),
        },
      );

      if (completion.outcome === "lease_lost") {
        return { status: "lease_lost", chunksSentThisInvocation, scheduledContinuation: false };
      }
      if (completion.outcome === "circuit_breaker") {
        console.warn(`[batchRunner] run=${runId} halted by rejection circuit breaker: ${completion.reason}`);
        return { status: "failed", chunksSentThisInvocation, scheduledContinuation: false };
      }
      if (completion.outcome === "failed") {
        return { status: "failed", chunksSentThisInvocation, scheduledContinuation: false };
      }
      if (completion.outcome === "continue") {
        continue;
      }
      if (completion.outcome === "yield") {
        const waitNeededMs =
          pacer.nextAllowedAt !== null ? Math.max(0, pacer.nextAllowedAt - Date.now()) : 0;
        continuationDelayMs = Math.min(waitNeededMs, Math.floor(LEASE_TTL_MS / 2));
        break;
      }
      if (completion.outcome === "stopped") {
        chunksSentThisInvocation++;
        return { status: "stopped", chunksSentThisInvocation, scheduledContinuation: false };
      }
      if (completion.outcome !== "completed_chunk") {
        return { status: "stopped", chunksSentThisInvocation, scheduledContinuation: false };
      }

      chunksSentThisInvocation++;

      // Evaluate mid-wave kill gate AFTER completing the chunk and BEFORE allocating the
      // next pending chunk so a kill leaves zero orphaned pending chunk PII, inside
      // try/catch so errors release the lease cleanly.
      const postSendDue = latestDueKillGateMilestone(
        completion.chunksProcessed,
        runSnapshot.killGateCheckIntervalChunks,
      );
      const shouldCheckKillGate =
        completion.hasMoreWork && postSendDue > lastCheckedMilestone;

      if (shouldCheckKillGate) {
        const gate = await checkMidWaveKillGate(ctx, {
          waveId: runSnapshot.waveId,
          sentCount: completion.sentCount,
          bounceKillThreshold: runSnapshot.bounceKillThreshold,
          complaintKillThreshold: runSnapshot.complaintKillThreshold,
        });
        if (gate.outcome === "kill") {
          const killed = await ctx.runMutation(
            internal.broadcast.batchRunner._markRunKilled,
            {
              runId,
              leaseId,
              reason: gate.reason,
            },
          );
          if (!killed.ok) {
            return {
              status: "lease_lost",
              chunksSentThisInvocation,
              scheduledContinuation: false,
            };
          }
          console.warn(`[batchRunner] run=${runId} halted by mid-wave kill gate: ${gate.reason}`);
          return { status: "killed", chunksSentThisInvocation, scheduledContinuation: false };
        }
        const recorded = await ctx.runMutation(
          internal.broadcast.batchRunner._recordKillGateChecked,
          { runId, leaseId, checkedChunk: postSendDue },
        );
        if (!recorded.ok) {
          return {
            status: "lease_lost",
            chunksSentThisInvocation,
            scheduledContinuation: false,
          };
        }
        lastCheckedMilestone = postSendDue;
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (
        err instanceof BatchPartialSendError &&
        (err.sent.length > 0 || err.rejected.length > 0)
      ) {
        await ctx.runMutation(internal.broadcast.batchRunner._completeBatchChunk, {
          runId,
          leaseId,
          chunkDocId: next.chunkDocId,
          sentEmails: err.sent.map((entry) => entry.email),
          rejectedEmails: err.rejected.map((entry) => entry.email),
          withdrawn: false,
          failureError: message,
          ...(err.failedIdempotencyKey
            ? { failedIdempotencyKey: err.failedIdempotencyKey }
            : {}),
          ...(pacer.nextAllowedAt !== null ? { nextAllowedSendAt: pacer.nextAllowedAt } : {}),
        });
      } else {
        await ctx.runMutation(internal.broadcast.batchRunner._markRunFailed, {
          runId,
          leaseId,
          error: message,
        });
      }
      throw err;
    }
  }

  // More work may remain; schedule continuation cleanly within Convex action budget.
  try {
    await ctx.scheduler.runAfter(
      continuationDelayMs,
      internal.broadcast.batchRunner.processBatchWaveChunks,
      {
        runId,
        leaseId,
        maxChunksPerInvocation,
        ...(pacer && pacer.nextAllowedAt !== null
          ? { nextAllowedSendAt: pacer.nextAllowedAt }
          : {}),
      },
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await ctx.runMutation(internal.broadcast.batchRunner._markRunFailed, {
      runId,
      leaseId,
      error: `continuation_schedule_failed: ${message}`,
    });
    throw err;
  }
  return { status: "sending", chunksSentThisInvocation, scheduledContinuation: true };
}

export const processBatchWaveChunks = internalAction({
  args: {
    runId: v.string(),
    leaseId: v.string(),
    maxChunksPerInvocation: v.optional(v.number()),
    nextAllowedSendAt: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const limit = Math.max(1, args.maxChunksPerInvocation ?? DEFAULT_MAX_CHUNKS_PER_INVOCATION);
    return await runChunkLoop(
      ctx,
      args.runId,
      args.leaseId,
      limit,
      args.nextAllowedSendAt ?? null,
    );
  },
});

export const startBatchBroadcast = internalAction({
  args: {
    campaignId: v.string(),
    waveId: v.string(),
    source: v.union(v.literal("registrations"), v.literal("users")),
    subject: v.string(),
    htmlTemplate: v.string(),
    textTemplate: v.string(),
    physicalAddress: v.optional(v.string()),
    from: v.optional(v.string()),
    replyTo: v.optional(v.string()),
    chunkSize: v.optional(v.number()),
    pacingMs: v.optional(v.number()),
    killGateCheckIntervalChunks: v.optional(v.number()),
    bounceKillThreshold: v.optional(v.number()),
    complaintKillThreshold: v.optional(v.number()),
    maxRecipients: v.optional(v.number()),
    maxChunksPerInvocation: v.optional(v.number()),
    dryRun: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const physicalAddress = (args.physicalAddress ?? DEFAULT_BROADCAST_PHYSICAL_ADDRESS).trim();
    validateTemplatesAndAddress({
      subject: args.subject,
      htmlTemplate: args.htmlTemplate,
      textTemplate: args.textTemplate,
      physicalAddress,
    });

    const dryRun = args.dryRun ?? true;
    const from = resolveBroadcastFrom(args.from);
    const replyTo = args.replyTo?.trim() || DEFAULT_BROADCAST_REPLY_TO;
    const chunkSize = Math.min(
      Math.max(1, Math.floor(args.chunkSize ?? RESEND_BATCH_MAX_SIZE)),
      RESEND_BATCH_MAX_SIZE,
    );
    const requestedPacingMs = args.pacingMs ?? DEFAULT_BATCH_PACING_MS;
    if (!Number.isFinite(requestedPacingMs)) {
      throw new Error(
        `[batchRunner] invalid_pacing_ms: pacingMs must be a finite number (received ${requestedPacingMs})`,
      );
    }
    const pacingMs = Math.max(requestedPacingMs, MIN_BATCH_PACING_MS);
    const killGateCheckIntervalChunks = Math.max(
      1,
      Math.floor(args.killGateCheckIntervalChunks ?? DEFAULT_KILL_GATE_INTERVAL_CHUNKS),
    );
    const bounceKillThreshold = validateKillGateThreshold(
      "bounceKillThreshold",
      args.bounceKillThreshold ?? DEFAULT_BOUNCE_KILL_THRESHOLD,
    );
    const complaintKillThreshold = validateKillGateThreshold(
      "complaintKillThreshold",
      args.complaintKillThreshold ?? DEFAULT_COMPLAINT_KILL_THRESHOLD,
    );
    const canonicalCampaignId = sanitizeResendTagValue(args.campaignId);
    const canonicalWaveId = sanitizeResendTagValue(args.waveId);
    const sampleTags = [
      { name: "campaign_id", value: canonicalCampaignId },
      { name: "wave_id", value: canonicalWaveId },
    ];

    if (dryRun) {
      let cursor: string | null = null;
      let eligibleCount = 0;
      let skippedInvalidCount = 0;
      let skippedSuppressedCount = 0;
      let skippedDeletingCount = 0;
      let skippedDuplicateCount = 0;
      const seen = new Set<string>();

      for (let guard = 0; guard < 10_000; guard++) {
        if (args.maxRecipients !== undefined && eligibleCount >= args.maxRecipients) {
          break;
        }

        const page: {
          outcomes: Array<
            | { status: "invalid" | "duplicate" | "suppressed" | "deleting" }
            | { status: "eligible"; email: string }
          >;
          isDone: boolean;
          continueCursor: string;
        } = await ctx.runQuery(internal.broadcast.batchRunner._scanDryRunPage, {
          campaignId: canonicalCampaignId,
          source: args.source,
          cursor,
        });

        for (const outcome of page.outcomes) {
          if (args.maxRecipients !== undefined && eligibleCount >= args.maxRecipients) {
            break;
          }
          if (outcome.status === "invalid") {
            skippedInvalidCount++;
          } else if (outcome.status === "duplicate") {
            skippedDuplicateCount++;
          } else if (outcome.status === "suppressed") {
            skippedSuppressedCount++;
          } else if (outcome.status === "deleting") {
            skippedDeletingCount++;
          } else if (outcome.status === "eligible") {
            if (seen.has(outcome.email)) {
              skippedDuplicateCount++;
            } else {
              seen.add(outcome.email);
              eligibleCount++;
            }
          }
        }
        if (
          page.isDone ||
          (args.maxRecipients !== undefined && eligibleCount >= args.maxRecipients)
        ) {
          break;
        }
        cursor = page.continueCursor;
      }

      return {
        dryRun: true as const,
        campaignId: canonicalCampaignId,
        waveId: canonicalWaveId,
        source: args.source,
        from,
        replyTo,
        chunkSize,
        pacingMs,
        eligibleCount,
        skippedInvalidCount,
        skippedSuppressedCount,
        skippedDeletingCount,
        skippedDuplicateCount,
        estimatedChunks: Math.ceil(eligibleCount / chunkSize),
        sampleTags,
      };
    }

    const runId = `batch-${canonicalCampaignId.slice(0, 32)}-${canonicalWaveId.slice(0, 32)}-${Date.now()}`;
    const leaseId = makeLeaseId();
    await ctx.runMutation(internal.broadcast.batchRunner._createBatchRun, {
      runId,
      leaseId,
      campaignId: canonicalCampaignId,
      waveId: canonicalWaveId,
      source: args.source,
      from,
      replyTo,
      subject: args.subject,
      htmlTemplate: args.htmlTemplate,
      textTemplate: args.textTemplate,
      physicalAddress,
      chunkSize,
      pacingMs,
      killGateCheckIntervalChunks,
      bounceKillThreshold,
      complaintKillThreshold,
      maxRecipients: args.maxRecipients,
    });

    const loopResult = await runChunkLoop(
      ctx,
      runId,
      leaseId,
      Math.max(1, args.maxChunksPerInvocation ?? DEFAULT_MAX_CHUNKS_PER_INVOCATION),
    );
    return {
      dryRun: false as const,
      runId,
      ...loopResult,
    };
  },
});

export type BatchStatusSnapshot = {
  runId: string;
  campaignId: string;
  waveId: string;
  source: "registrations" | "users";
  status:
    | "queued"
    | "sending"
    | "paused"
    | "stopped"
    | "killed"
    | "completed"
    | "failed";
  stopRequested: boolean;
  stopReason: string | null;
  from: string;
  replyTo: string;
  sentCount: number;
  rejectedCount: number;
  skippedInvalidCount: number;
  skippedSuppressedCount: number;
  skippedDeletingCount: number;
  skippedDuplicateCount: number;
  chunksProcessed: number;
  nextChunkIndex: number;
  sourceExhausted: boolean;
  pendingChunkIndex: number | null;
  pendingChunkIdempotencyKey: string | null;
  hasPendingDispatchedChunk: boolean;
  needsReconciliation: boolean;
  failedChunk: {
    chunkIndex: number;
    idempotencyKey: string;
    failedIdempotencyKey: string | null;
    recipientCount: number;
  } | null;
  killGateReason: string | null;
  lastError: string | null;
};

export type ResumeBatchBroadcastResult =
  | ({ dryRun: true } & BatchStatusSnapshot)
  | {
      dryRun: false;
      runId: string;
      status: string;
      resumed: false;
      reason: string;
    }
  | {
      dryRun: false;
      runId: string;
      resumed: true;
      status: string;
      chunksSentThisInvocation: number;
      scheduledContinuation: boolean;
    };

export const resumeBatchBroadcast = internalAction({
  args: {
    runId: v.string(),
    dryRun: v.optional(v.boolean()),
    maxChunksPerInvocation: v.optional(v.number()),
    reconciledChunkResolution: v.optional(reconciledChunkResolutionValidator),
    expectedChunkIndex: v.optional(v.number()),
    expectedIdempotencyKey: v.optional(v.string()),
    scrubbedAcceptedCount: v.optional(v.number()),
    settleOnly: v.optional(v.boolean()),
  },
  handler: async (ctx, args): Promise<ResumeBatchBroadcastResult> => {
    const dryRun = args.dryRun ?? true;
    const status: BatchStatusSnapshot | null = await ctx.runQuery(
      internal.broadcast.batchRunner.getBatchBroadcastStatus,
      { runId: args.runId },
    );
    if (!status) {
      throw new Error(`[batchRunner] unknown runId: ${args.runId}`);
    }
    if (dryRun) {
      return {
        dryRun: true as const,
        ...status,
      };
    }
    const leaseId = makeLeaseId();
    const prep: { resumable: true } | { resumable: false; reason: string } =
      await ctx.runMutation(internal.broadcast.batchRunner._prepareResumeRun, {
        runId: args.runId,
        leaseId,
        reconciledChunkResolution: args.reconciledChunkResolution,
        expectedChunkIndex: args.expectedChunkIndex,
        expectedIdempotencyKey: args.expectedIdempotencyKey,
        scrubbedAcceptedCount: args.scrubbedAcceptedCount,
        settleOnly: args.settleOnly,
      });
    if (!prep.resumable) {
      return {
        dryRun: false as const,
        runId: args.runId,
        status: prep.reason === "settled_stopped" ? "stopped" : status.status,
        resumed: false,
        reason: prep.reason,
      };
    }
    const loopResult = await runChunkLoop(
      ctx,
      args.runId,
      leaseId,
      Math.max(1, args.maxChunksPerInvocation ?? DEFAULT_MAX_CHUNKS_PER_INVOCATION),
    );
    return {
      dryRun: false as const,
      runId: args.runId,
      resumed: true,
      ...loopResult,
    };
  },
});

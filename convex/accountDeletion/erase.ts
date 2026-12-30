import { internal } from "../_generated/api";
import { lookupVerifiedAccountEmail } from "../lib/notificationEmail";
import { ConvexError, v } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import {
  internalMutation,
  internalQuery,
  action,
  internalAction,
  query,
  type MutationCtx,
  type QueryCtx,
} from "../_generated/server";
import type { PaginationOptions, PaginationResult } from "convex/server";
import { applyOwnerDeletedFence } from "../companyMonitoring/accounts";
import { findEmailSuppression } from "../emailSuppressions";
import { requireUserId, resolveUserId } from "../lib/auth";
import {
  PERSONAL_DELETE_TABLES,
  personalRowsQuery,
  runEraseBatch,
  scheduleEraseContinuation,
} from "./batches";
import {
  BRIEF_SWEEP_DELAY_MS,
  PENDING_STALE_AFTER_MS,
  normalizeVerifiedEmail,
  sha256Hex,
} from "./registry";

const eraseSourceValidator = v.union(
  v.literal("support"),
  v.literal("clerk_webhook"),
);

const eraseResultValidator = v.object({
  status: v.union(
    v.literal("pending"),
    v.literal("complete"),
    v.literal("already_deleted"),
  ),
  userIdHash: v.string(),
});

type EraseResult = {
  status: "pending" | "complete" | "already_deleted";
  userIdHash: string;
};

/**
 * Reduce a stored `lastError` to the stable code the client can act on.
 *
 * The row keeps the full `DODO_TIMEOUT:<provider message>;REDIS:<...>` string
 * for the runbook's triage step, but `getOwnDeletionStatus` is public: raw
 * provider text is verbatim third-party output and does not belong in a
 * response, so only the leading code crosses the boundary.
 */
function publicErrorCode(lastError: string | undefined): string | undefined {
  if (!lastError) return undefined;
  const code = lastError.split(/[:;]/, 1)[0]?.trim();
  return code ? code : undefined;
}

function requireNonEmptyUserId(userId: string): string {
  const trimmed = userId.trim();
  if (!trimmed) {
    throw new ConvexError("USER_ID_REQUIRED");
  }
  return trimmed;
}

async function loadSubscriptions(ctx: MutationCtx, userId: string) {
  return ctx.db
    .query("subscriptions")
    .withIndex("by_userId", (q) => q.eq("userId", userId))
    .take(256);
}

async function scheduleAdvance(
  ctx: MutationCtx,
  deletionId: Id<"accountDeletions">,
): Promise<void> {
  const row = await ctx.db.get(deletionId);
  if (!row) return;
  await scheduleEraseContinuation(ctx, row);
}

async function beginErase(
  ctx: MutationCtx,
  userId: string,
  source: Doc<"accountDeletions">["source"],
  verifiedAccountEmail?: string,
): Promise<EraseResult> {
  const confirmedUserId = requireNonEmptyUserId(userId);
  const existing = await ctx.db
    .query("accountDeletions")
    .withIndex("by_userId", (q) => q.eq("userId", confirmedUserId))
    .unique();

  if (existing?.status === "complete") {
    return { status: "already_deleted", userIdHash: existing.userIdHash };
  }

  if (existing?.status === "pending") {
    // A pending row normally has a scheduled continuation, so returning early
    // is what keeps a repeat request from spawning a duplicate worker. But if
    // that continuation was ever lost — a deploy landing during the external
    // backoff, a dropped job — nothing else re-arms it: the user's repeat
    // click, the Clerk webhook, and the support runbook command all funnel
    // here, and no cron reads `by_status_updatedAt`. The row then sits pending
    // forever with the write fence on while Dodo keeps billing. Re-arm only
    // once the row is staler than the longest legitimate backoff, so a live
    // retry is never doubled.
    if (Date.now() - existing.updatedAt > PENDING_STALE_AFTER_MS) {
      // Bump first: the stamp is the staleness clock, so writing it before
      // scheduling means a burst of repeat clicks re-arms once, not once each.
      await ctx.db.patch(existing._id, { updatedAt: Date.now() });
      const rearmed = await ctx.db.get(existing._id);
      if (rearmed) await scheduleEraseContinuation(ctx, rearmed);
    }
    return { status: "pending", userIdHash: existing.userIdHash };
  }

  const now = Math.max(Date.now(), (existing?.updatedAt ?? 0) + 1);
  const userIdHash = existing?.userIdHash ?? (await sha256Hex(confirmedUserId));
  const verifiedEmail =
    existing?.verifiedEmail ??
    normalizeVerifiedEmail(verifiedAccountEmail);
  const subscriptions =
    existing?.dodoSubscriptionIds && existing.subscriptionDocIds
      ? null
      : await loadSubscriptions(ctx, confirmedUserId);

  let deletionId: Id<"accountDeletions">;
  if (existing) {
    deletionId = existing._id;
    if (existing.status === "failed" && existing.lastError) {
      // The resume below clears lastError, and that field is the only record
      // of why the deletion stopped. Emit it before it is overwritten, or the
      // documented recovery action destroys its own diagnostic.
      // sentry-coverage-ok: structured console.error is forwarded by Convex.
      console.error(JSON.stringify({
        breadcrumb: "account_deletion_resumed_after_failure",
        userIdHash: existing.userIdHash,
        step: existing.step,
        previousError: existing.lastError,
        externalAttempts: existing.externalAttempts,
        batchAttempts: existing.batchAttempts,
      }));
    }
    await ctx.db.patch(existing._id, {
      source: existing.source,
      status: "pending",
      externalAttempts: 0,
      // Clear the batch ladder too. A row that went terminal via
      // ERASE_BATCH_FAILED carries batchAttempts at its max, and
      // markBatchFailed counts from whatever is persisted — so without this a
      // resumed deletion gets one attempt, not the full ladder, and goes
      // straight back to failed on the first write conflict.
      batchAttempts: undefined,
      lastError: undefined,
      verifiedEmail,
      dodoSubscriptionIds:
        existing.dodoSubscriptionIds ??
        subscriptions?.map((row) => row.dodoSubscriptionId),
      subscriptionDocIds:
        existing.subscriptionDocIds ?? subscriptions?.map((row) => row._id),
      updatedAt: now,
    });
  } else {
    deletionId = await ctx.db.insert("accountDeletions", {
      userId: confirmedUserId,
      userIdHash,
      source,
      status: "pending",
      step: "follows",
      personalTableIndex: 0,
      verifiedEmail,
      dodoSubscriptionIds: subscriptions?.map((row) => row.dodoSubscriptionId),
      subscriptionDocIds: subscriptions?.map((row) => row._id),
      startedAt: now,
      updatedAt: now,
    });
  }

  const row = await ctx.db.get(deletionId);
  if (!row) {
    throw new ConvexError("DELETION_ROW_MISSING");
  }

  if (!row.fenceAppliedAt) {
    await applyOwnerDeletedFence(ctx, confirmedUserId);
    await ctx.db.patch(deletionId, { fenceAppliedAt: Date.now(), updatedAt: Date.now() });
  }

  const after = await runEraseBatch(ctx, deletionId);
  if (!after || after.status !== "complete") {
    await scheduleAdvance(ctx, deletionId);
    return { status: "pending", userIdHash };
  }
  return { status: "complete", userIdHash };
}

// Email-keyed erasure uses current Clerk proof, never cached profile fields or
// email-only JWT claims. A retry reuses the proof captured before Clerk deletion.
export const hasDeletionRecord = internalQuery({
  args: { userId: v.string() },
  returns: v.boolean(),
  handler: async (ctx, args) => Boolean(await ctx.db.query("accountDeletions")
    .withIndex("by_userId", q => q.eq("userId", args.userId)).unique()),
});

/**
 * Operator view of a deletion, by Clerk userId.
 *
 * `getOwnDeletionStatus` authenticates as the subject, so it is useless to
 * support — especially after the Clerk user is gone. And `eraseConfirmedUser`
 * can only ever answer pending/complete/already_deleted, so the runbook's
 * "inspect lastError, then re-run" step had no command behind it. This is that
 * command. Internal-only: it takes a raw userId and returns the full error
 * text, neither of which belongs on a public surface.
 */
export const getDeletionStatusForOperator = internalQuery({
  args: { userId: v.string() },
  returns: v.union(
    v.null(),
    v.object({
      status: v.union(v.literal("pending"), v.literal("complete"), v.literal("failed")),
      step: v.string(),
      userIdHash: v.string(),
      lastError: v.optional(v.string()),
      emailKeyedSkipped: v.optional(v.boolean()),
      resendContactDeletedAt: v.optional(v.number()),
      externalAttempts: v.optional(v.number()),
      batchAttempts: v.optional(v.number()),
      startedAt: v.number(),
      updatedAt: v.number(),
      completedAt: v.optional(v.number()),
    }),
  ),
  handler: async (ctx, args) => {
    const row = await ctx.db
      .query("accountDeletions")
      .withIndex("by_userId", (q) => q.eq("userId", requireNonEmptyUserId(args.userId)))
      .unique();
    if (!row) return null;
    return {
      status: row.status,
      step: row.step,
      userIdHash: row.userIdHash,
      lastError: row.lastError,
      emailKeyedSkipped: row.emailKeyedSkipped,
      resendContactDeletedAt: row.resendContactDeletedAt,
      externalAttempts: row.externalAttempts,
      batchAttempts: row.batchAttempts,
      startedAt: row.startedAt,
      updatedAt: row.updatedAt,
      completedAt: row.completedAt,
    };
  },
});

export const beginConfirmedErase = internalMutation({
  args: {
    userId: v.string(),
    source: v.union(v.literal("self"), eraseSourceValidator),
    verifiedEmail: v.optional(v.string()),
  },
  returns: eraseResultValidator,
  handler: (ctx, args): Promise<EraseResult> => beginErase(ctx, args.userId, args.source, args.verifiedEmail),
});

export const requestAccountDeletion = action({
  args: {},
  returns: eraseResultValidator,
  handler: async (ctx): Promise<EraseResult> => {
    const userId = await requireUserId(ctx);
    const existing = await ctx.runQuery(internal.accountDeletion.erase.hasDeletionRecord, { userId });
    const verifiedEmail = existing ? undefined : await lookupVerifiedAccountEmail(userId);
    return ctx.runMutation(internal.accountDeletion.erase.beginConfirmedErase, {
      userId, source: "self", verifiedEmail,
    });
  },
});

export const eraseConfirmedUser = internalAction({
  args: { userId: v.string(), source: eraseSourceValidator },
  returns: eraseResultValidator,
  handler: async (ctx, args): Promise<EraseResult> => {
    const userId = requireNonEmptyUserId(args.userId);
    const existing = await ctx.runQuery(internal.accountDeletion.erase.hasDeletionRecord, { userId });
    const verifiedEmail = existing ? undefined : await lookupVerifiedAccountEmail(userId, { allowMissingUser: true });
    return ctx.runMutation(internal.accountDeletion.erase.beginConfirmedErase, {
      userId, source: args.source, verifiedEmail,
    });
  },
});

export const ingestClerkUserDeleted = internalMutation({
  args: {
    webhookId: v.string(),
    userId: v.string(),
  },
  returns: v.object({
    status: v.union(
      v.literal("pending"),
      v.literal("complete"),
      v.literal("already_deleted"),
      v.literal("duplicate"),
    ),
    userIdHash: v.optional(v.string()),
  }),
  handler: async (ctx, args) => {
    const existing = await ctx.db
      .query("webhookEvents")
      .withIndex("by_webhookId", (q) => q.eq("webhookId", args.webhookId))
      .unique();
    if (existing) {
      return { status: "duplicate" as const };
    }
    // Erase first so a failed first delivery is retried. Inserting the
    // idempotency row before beginErase would turn Clerk's retry into a
    // no-op and leave Convex data behind.
    const result = await beginErase(ctx, args.userId, "clerk_webhook");
    await ctx.db.insert("webhookEvents", {
      webhookId: args.webhookId,
      eventType: "user.deleted",
      rawPayload: { type: "user.deleted", data: { userIdHash: result.userIdHash } },
      processedAt: Date.now(),
      status: "processed",
    });
    return { status: result.status, userIdHash: result.userIdHash };
  },
});

const deletionStatusValidator = v.union(
  v.null(),
  v.object({
    status: v.union(
      v.literal("pending"),
      v.literal("complete"),
      v.literal("failed"),
    ),
    step: v.union(
      v.literal("follows"),
      v.literal("personal"),
      v.literal("grants"),
      v.literal("anonymize"),
      v.literal("email_keyed"),
      v.literal("external"),
      v.literal("complete"),
    ),
    userIdHash: v.string(),
    // Set once the Clerk user is gone. The client needs server proof before
    // it may treat a vanished session as a finished deletion and sign out;
    // a bare null Clerk user is also what an SDK reload or a multi-session
    // setActive() looks like, and signing out on that ends whichever session
    // is current, not necessarily the deleted one.
    clerkDeletedAt: v.optional(v.number()),
    lastError: v.optional(v.string()),
  }),
);

/**
 * Rows per table in a self-serve export. A table that reaches the cap is
 * listed in `truncatedTables`, and the export tells the user to write to
 * support for the rest, so a cap never reads as "this is everything".
 */
export const ACCOUNT_EXPORT_ROWS_PER_TABLE = 500;

/**
 * Credential material stays out of the file: key hashes, pairing tokens,
 * encrypted webhook URLs and web-push keys. A downloaded JSON is easy to
 * leak, and none of these tell the user anything about their data.
 */
const EXPORT_REDACTED_FIELDS = new Set([
  "keyHash",
  "token",
  "webhookEnvelope",
  "webhookSecret",
  "auth",
  "endpoint",
]);
/**
 * Left out entirely. Raw payment-provider payloads duplicate the summary
 * fields beside them. `refereeEmail` is the address of the person who used the
 * account's referral link, a third party's data, not the downloader's.
 * `payload` and `html` are queued email rendered copies kept for send retries;
 * they can hold signed billing-portal (`?t=`) or one-click unsubscribe links
 * that work for anyone who has the file.
 */
const EXPORT_OMITTED_FIELDS = new Set(["rawPayload", "refereeEmail", "payload", "html"]);

/** Table-specific fields omitted from self-serve exports (e.g. signed List-Unsubscribe headers). */
const EXPORT_TABLE_OMITTED_FIELDS: Record<string, ReadonlySet<string>> = {
  dunningEmailPayloads: new Set(["html", "headers"]),
};

export function redactExportRow(row: Record<string, unknown>, table?: string): Record<string, unknown> {
  const tableOmitted = table ? EXPORT_TABLE_OMITTED_FIELDS[table] : undefined;
  const out: Record<string, unknown> = {};
  for (const [field, value] of Object.entries(row)) {
    if (EXPORT_OMITTED_FIELDS.has(field) || tableOmitted?.has(field)) continue;
    if (table === "followedCountries" && field === "weeklyEmail") {
      // The delivery state can contain a signed unsubscribe URL inside the queued email.
      if (value && typeof value === "object" && "dueAt" in value) out[field] = { dueAt: value.dueAt };
      continue;
    }
    out[field] = EXPORT_REDACTED_FIELDS.has(field) && value != null ? "[redacted credential]" : value;
  }
  return out;
}

type AccountExportTables = {
  tables: Record<string, Array<Record<string, unknown>>>;
  truncatedTables: string[];
};

type AccountExport = AccountExportTables & {
  exportedAt: string;
  userId: string;
  verifiedEmail: string | null;
  notes: string[];
};

const accountExportValidator = v.object({
  tables: v.record(v.string(), v.array(v.any())),
  truncatedTables: v.array(v.string()),
});

/**
 * Tables keyed by the account's user id. The action reads each one in pages
 * whose bytes are bounded, so no document size can push a single query past
 * the transaction read limit, and payloads are dropped before a page returns.
 */
const ACCOUNT_EXPORT_PAGED_TABLES = [
  ...PERSONAL_DELETE_TABLES,
  "followedCountries",
  "customers",
  "subscriptions",
  "paymentEvents",
  "deletedSubscriptionCustomers",
] as const;
type AccountExportPagedTable = (typeof ACCOUNT_EXPORT_PAGED_TABLES)[number];

/** Bytes one export page may read, well under the 16 MiB transaction limit. */
const ACCOUNT_EXPORT_PAGE_BYTES = 4 * 1024 * 1024;
/** Pages per table: bounds the loop if pages keep splitting. */
const ACCOUNT_EXPORT_MAX_PAGES = 64;

/**
 * Largest file the export returns, in UTF-8 bytes of its JSON. Convex caps a
 * function's return value at 16 MiB; the rest is headroom for the envelope.
 */
export const ACCOUNT_EXPORT_MAX_BYTES = 8 * 1024 * 1024;

function pagedTableQuery(ctx: QueryCtx, table: AccountExportPagedTable, userId: string) {
  switch (table) {
    case "followedCountries":
      return ctx.db.query("followedCountries").withIndex("by_user", (q) => q.eq("userId", userId));
    case "customers":
      return ctx.db.query("customers").withIndex("by_userId", (q) => q.eq("userId", userId));
    case "subscriptions":
      return ctx.db.query("subscriptions").withIndex("by_userId", (q) => q.eq("userId", userId));
    case "paymentEvents":
      return ctx.db.query("paymentEvents").withIndex("by_userId", (q) => q.eq("userId", userId));
    case "deletedSubscriptionCustomers":
      return ctx.db.query("deletedSubscriptionCustomers").withIndex("by_userId", (q) => q.eq("userId", userId));
    default:
      return personalRowsQuery(ctx, table, userId);
  }
}

export const collectAccountExportPage = internalQuery({
  args: {
    userId: v.string(),
    table: v.union(...ACCOUNT_EXPORT_PAGED_TABLES.map((name) => v.literal(name))),
    cursor: v.union(v.string(), v.null()),
    numItems: v.number(),
  },
  returns: v.object({
    rows: v.array(v.any()),
    continueCursor: v.string(),
    isDone: v.boolean(),
  }),
  handler: async (ctx, args) => {
    const result = await (pagedTableQuery(ctx, args.table as AccountExportPagedTable, args.userId) as {
      paginate(opts: PaginationOptions): Promise<PaginationResult<Record<string, unknown>>>;
    }).paginate({
      numItems: Math.max(1, Math.min(args.numItems, ACCOUNT_EXPORT_ROWS_PER_TABLE)),
      cursor: args.cursor,
      maximumBytesRead: ACCOUNT_EXPORT_PAGE_BYTES,
    });
    return {
      rows: result.page.map((row) => redactExportRow(row, args.table)),
      continueCursor: result.continueCursor,
      isDone: result.isDone,
    };
  },
});

/**
 * Records found through the account's subscriptions or its verified email.
 * Subscriptions come in as ids (from the paged subscriptions table), so these
 * queries never read subscription documents and their provider payloads.
 */
const ACCOUNT_EXPORT_SECTIONS = ["subscriptionLinked", "businessProGrants", "companyMonitoring", "emailKeyed", "resendContact"] as const;

/** Broadcast stamps a wave writes when it adds an address to a Resend segment (convex/broadcast). */
const BROADCAST_STAMPS = [
  { campaign: "proLaunch", wave: "proLaunchWave", at: "proLaunchWaveAssignedAt" },
  { campaign: "blackFridayLaunch", wave: "blackFridayLaunchWave", at: "blackFridayLaunchWaveAssignedAt" },
  { campaign: "blackFridayLastDay", wave: "blackFridayLastDayWave", at: "blackFridayLastDayWaveAssignedAt" },
] as const;

type BroadcastStamp = { campaign: string; wave: string; addedAt: number };

function broadcastStampsOf(row: Record<string, unknown>): BroadcastStamp[] {
  const stamps: BroadcastStamp[] = [];
  for (const { campaign, wave, at } of BROADCAST_STAMPS) {
    const label = row[wave];
    const addedAt = row[at];
    if (typeof label === "string" && label && typeof addedAt === "number") {
      stamps.push({ campaign, wave: label, addedAt });
    }
  }
  return stamps;
}

export const collectAccountExport = internalQuery({
  args: {
    userId: v.string(),
    verifiedEmail: v.optional(v.string()),
    section: v.union(...ACCOUNT_EXPORT_SECTIONS.map((name) => v.literal(name))),
    subscriptions: v.array(v.object({ id: v.id("subscriptions"), dodoSubscriptionId: v.string() })),
  },
  returns: accountExportValidator,
  handler: async (ctx, args): Promise<AccountExportTables> => {
    const limit = ACCOUNT_EXPORT_ROWS_PER_TABLE;
    const userId = args.userId;
    const tables: Record<string, Array<Record<string, unknown>>> = {};
    const truncatedTables: string[] = [];
    const add = (table: string, rows: Array<Record<string, unknown>>) => {
      if (rows.length === 0) return;
      tables[table] = rows.map((row) => redactExportRow(row, table));
      if (rows.length >= limit) truncatedTables.push(table);
    };
    // Email-keyed rows only on a verified address, the same rule erasure uses:
    // a profile address alone could match a third party's waitlist row.
    const email = args.verifiedEmail ? normalizeVerifiedEmail(args.verifiedEmail) : undefined;

    switch (args.section) {
      case "subscriptionLinked": {
        const presentations: Array<Record<string, unknown>> = [];
        const dunning: Array<Record<string, unknown>> = [];
        for (const subscription of args.subscriptions) {
          if (presentations.length < limit) {
            presentations.push(...await ctx.db.query("proActivationPresentations")
              .withIndex("by_subscription_cohort", (q) => q.eq("subscriptionId", subscription.id))
              .take(limit - presentations.length));
          }
          if (dunning.length < limit) {
            dunning.push(...await ctx.db.query("dunningEmails")
              .withIndex("by_sub_step_episode", (q) => q.eq("dodoSubscriptionId", subscription.dodoSubscriptionId))
              .take(limit - dunning.length));
          }
        }
        add("proActivationPresentations", presentations);
        add("dunningEmails", dunning);
        break;
      }
      case "businessProGrants": {
        const grants = new Map<string, Record<string, unknown>>();
        const collect = (rows: Array<Doc<"businessProGrants">>) => {
          for (const grant of rows) if (grants.size < limit) grants.set(grant._id, grant);
        };
        for (const subscription of args.subscriptions) {
          if (grants.size >= limit) break;
          collect(await ctx.db.query("businessProGrants")
            .withIndex("by_businessSubscriptionId", (q) => q.eq("businessSubscriptionId", subscription.dodoSubscriptionId))
            .take(limit - grants.size));
        }
        collect(await ctx.db.query("businessProGrants")
          .withIndex("by_inviteeUserId", (q) => q.eq("inviteeUserId", userId))
          .take(limit));
        if (email) {
          // A grant accepted by another account keeps the address it was sent
          // to, which its holder may have since given up: it is theirs, not
          // this account's (the same rule erasure applies to Enterprise seats).
          collect((await ctx.db.query("businessProGrants")
            .withIndex("by_inviteeEmail", (q) => q.eq("inviteeEmail", email))
            .take(limit))
            .filter((grant) => !grant.inviteeUserId || grant.inviteeUserId === userId));
        }
        add("businessProGrants", [...grants.values()]);
        break;
      }
      case "companyMonitoring": {
        const companyAccounts = await ctx.db.query("companyMonitoringAccounts")
          .withIndex("by_ownerUserId", (q) => q.eq("ownerUserId", userId)).take(limit);
        add("companyMonitoringAccounts", companyAccounts);
        const companies: Array<Record<string, unknown>> = [];
        for (const account of companyAccounts) {
          if (companies.length >= limit) break;
          companies.push(...await ctx.db.query("companyMonitoringCompanies")
            .withIndex("by_account_companyId", (q) => q.eq("ownerAccountId", account.logicalAccountId))
            .take(limit - companies.length));
        }
        add("companyMonitoringCompanies", companies);
        break;
      }
      case "emailKeyed":
        if (!email) break;
        add("registrations", await ctx.db.query("registrations")
          .withIndex("by_normalized_email", (q) => q.eq("normalizedEmail", email)).take(limit));
        add("contactMessages", await ctx.db.query("contactMessages")
          .withIndex("by_normalized_email_received", (q) => q.eq("normalizedEmail", email)).take(limit));
        add("emailSuppressions", await ctx.db.query("emailSuppressions")
          .withIndex("by_normalized_email", (q) => q.eq("normalizedEmail", email)).take(limit));
        // Pending Enterprise invitations hold only the address; a row bound to
        // another account is that account's seat (same rule as erasure).
        add("enterpriseMembers", (await ctx.db.query("enterpriseMembers")
          .withIndex("by_email", (q) => q.eq("email", email))
          .take(limit))
          .filter((row) => !row.userId || row.userId === userId));
        break;
      case "resendContact": {
        // A broadcast wave makes the address a Resend contact. Described from
        // our own stamps, not a Resend read: this action is public and
        // unthrottled, and a provider call per download would spend the
        // quota the transactional sends share. Resend reports an unsubscribe
        // to us (resendWebhookHandler), which lands in emailSuppressions.
        if (!email) break;
        const stamps: BroadcastStamp[] = [];
        const user = await ctx.db.query("users")
          .withIndex("by_userId", (q) => q.eq("userId", userId)).first();
        // A wave stamp belongs to the address the user row had when the wave
        // ran, and an email change moves normalizedEmail but not the stamps.
        // Attribute them only while the row's address is still the verified
        // one; the users table section lists the stamps either way.
        if (user && user.normalizedEmail === email) {
          stamps.push(...broadcastStampsOf(user));
        }
        for (const row of await ctx.db.query("registrations")
          .withIndex("by_normalized_email", (q) => q.eq("normalizedEmail", email)).take(limit)) {
          stamps.push(...broadcastStampsOf(row));
        }
        if (stamps.length === 0) break;
        const uniqueByKey = new Map<string, BroadcastStamp>();
        for (const stamp of stamps) {
          const key = `${stamp.campaign}:${stamp.wave}`;
          const existing = uniqueByKey.get(key);
          if (!existing || stamp.addedAt < existing.addedAt) {
            uniqueByKey.set(key, stamp);
          }
        }
        const unique = [...uniqueByKey.values()].sort((a, b) => a.addedAt - b.addedAt);
        const suppression = await findEmailSuppression(ctx, email);
        const unsubscribed =
          suppression?.reason === "unsubscribe" || suppression?.unsubscribedAt !== undefined;
        add("resendContacts", [{
          provider: "Resend",
          email,
          firstAddedAt: new Date(unique[0]!.addedAt).toISOString(),
          unsubscribed,
          broadcasts: unique.map((stamp) => ({
            campaign: stamp.campaign, wave: stamp.wave, addedAt: new Date(stamp.addedAt).toISOString(),
          })),
        }]);
        break;
      }
    }
    return { tables, truncatedTables };
  },
});

/**
 * Merge per-section results into one file. Rows of a table found by more than
 * one section (Enterprise memberships by user id and invitations by address)
 * are kept once, and the row cap applies to the merged table. A section that
 * would take the file past `maxBytes` is left out and its tables reported, so
 * a large account still gets a file.
 */
export function assembleAccountExport(
  sections: AccountExportTables[],
  maxBytes: number = ACCOUNT_EXPORT_MAX_BYTES,
  rowsPerTable: number = ACCOUNT_EXPORT_ROWS_PER_TABLE,
): AccountExportTables & { oversizeTables: string[] } {
  const encoder = new TextEncoder();
  const tables: Record<string, Array<Record<string, unknown>>> = {};
  const truncated = new Set<string>();
  const oversize: string[] = [];
  let bytes = 0;
  for (const section of sections) {
    const size = encoder.encode(JSON.stringify(section.tables)).length;
    if (bytes + size > maxBytes) {
      oversize.push(...Object.keys(section.tables));
      continue;
    }
    bytes += size;
    for (const [table, rows] of Object.entries(section.tables)) {
      const merged = tables[table] ?? [];
      const seen = new Set(merged.map((row) => row._id));
      for (const row of rows) {
        if (row._id !== undefined && seen.has(row._id)) continue;
        if (merged.length >= rowsPerTable) {
          truncated.add(table);
          break;
        }
        merged.push(row);
        if (row._id !== undefined) seen.add(row._id);
      }
      tables[table] = merged;
    }
    for (const table of section.truncatedTables) truncated.add(table);
  }
  return { tables, truncatedTables: [...truncated], oversizeTables: oversize };
}

/**
 * Self-serve copy of the account's stored data (GDPR Article 15/20). Server
 * logs, error reports and analytics live with the subprocessors listed in the
 * privacy policy and are not in this file; the file says so.
 */
export const exportOwnAccountData = action({
  args: {},
  returns: v.object({
    exportedAt: v.string(),
    userId: v.string(),
    verifiedEmail: v.union(v.string(), v.null()),
    tables: v.record(v.string(), v.array(v.any())),
    truncatedTables: v.array(v.string()),
    notes: v.array(v.string()),
  }),
  handler: async (ctx): Promise<AccountExport> => {
    const userId = await requireUserId(ctx);
    // The signed-in token already proves the email, as notification channels
    // accept. A Clerk Backend API lookup here would let any account spend the
    // deployment's shared Clerk quota by repeating the download.
    const identity = await ctx.auth.getUserIdentity();
    const tokenEmail = typeof identity?.email === "string" ? identity.email.trim() : "";
    const verifiedEmail = identity?.emailVerified === true && tokenEmail ? tokenEmail : undefined;
    const sections: AccountExportTables[] = [];
    const subscriptions: Array<{ id: Id<"subscriptions">; dodoSubscriptionId: string }> = [];
    for (const table of ACCOUNT_EXPORT_PAGED_TABLES) {
      const rows: Array<Record<string, unknown>> = [];
      let cursor: string | null = null;
      let isDone = false;
      for (let page = 0; page < ACCOUNT_EXPORT_MAX_PAGES && !isDone && rows.length < ACCOUNT_EXPORT_ROWS_PER_TABLE; page += 1) {
        const result: { rows: Array<Record<string, unknown>>; continueCursor: string; isDone: boolean } =
          await ctx.runQuery(internal.accountDeletion.erase.collectAccountExportPage, {
            userId, table, cursor, numItems: ACCOUNT_EXPORT_ROWS_PER_TABLE - rows.length,
          });
        rows.push(...result.rows);
        cursor = result.continueCursor;
        isDone = result.isDone;
      }
      if (table === "subscriptions") {
        for (const row of rows) {
          subscriptions.push({ id: row._id as Id<"subscriptions">, dodoSubscriptionId: String(row.dodoSubscriptionId) });
        }
      }
      if (rows.length > 0) {
        sections.push({ tables: { [table]: rows }, truncatedTables: isDone ? [] : [table] });
      }
    }
    for (const section of ACCOUNT_EXPORT_SECTIONS) {
      sections.push(await ctx.runQuery(internal.accountDeletion.erase.collectAccountExport, {
        userId, verifiedEmail, section, subscriptions,
      }));
    }
    const data = assembleAccountExport(sections);
    const notes = [
      "This file holds the account data World Monitor stores in its database. Credential values (key hashes, tokens, webhook secrets, push keys) are replaced with [redacted credential].",
      "Server logs, error reports and product analytics are kept by the subprocessors listed in the World Monitor Privacy Policy for limited periods and are not included. Write to support@worldmonitor.app from your account email to request them.",
      "Company monitoring research results (claims, evidence and scans about the companies you follow) and payment-provider webhook processing records are not included. Write to support@worldmonitor.app from your account email to request them.",
    ];
    if (data.tables.resendContacts) {
      notes.push("resendContacts lists the addresses that World Monitor's email provider, Resend, holds as contacts because a broadcast email was sent to them, taken from World Monitor's own send records. Waves recorded on your account rather than on a waitlist sign-up are listed under your current address; if you changed your email after such a wave ran, it went to your previous address. Deleting your account deletes the contact for your verified address.");
    }
    if (!verifiedEmail) {
      notes.push("This account has no verified email, so records kept by email address (waitlist sign-ups, contact messages, email suppressions, team invitations sent to an address) are not included. Verify your email in your account settings and download again.");
    }
    if (data.oversizeTables.length > 0) {
      notes.push(`These tables were left out because the file reached its size limit: ${data.oversizeTables.join(", ")}. Write to support@worldmonitor.app from your account email to request them.`);
    }
    if (data.truncatedTables.length > 0) {
      notes.push(`These tables reached the export limit of ${ACCOUNT_EXPORT_ROWS_PER_TABLE} rows and may hold more: ${data.truncatedTables.join(", ")}. Write to support@worldmonitor.app from your account email for the full set.`);
    }
    return {
      exportedAt: new Date().toISOString(),
      userId,
      verifiedEmail: verifiedEmail ?? null,
      tables: data.tables,
      truncatedTables: data.truncatedTables,
      notes,
    };
  },
});

export const getOwnDeletionStatus = query({
  args: {},
  returns: deletionStatusValidator,
  handler: async (ctx) => {
    const userId = await resolveUserId(ctx);
    if (!userId) return null;
    const row = await ctx.db
      .query("accountDeletions")
      .withIndex("by_userId", (q) => q.eq("userId", userId))
      .unique();
    if (!row) return null;
    return {
      status: row.status,
      step: row.step,
      userIdHash: row.userIdHash,
      clerkDeletedAt: row.clerkDeletedAt,
      // Only the stable prefix (DODO_TIMEOUT, REDIS, ...) crosses the public
      // boundary; the raw provider text stays on the row for the runbook.
      lastError: publicErrorCode(row.lastError),
    };
  },
});

const externalSnapshotValidator = v.union(
  v.null(),
  v.object({
    deletionId: v.id("accountDeletions"),
    userId: v.string(),
    status: v.union(
      v.literal("pending"),
      v.literal("complete"),
      v.literal("failed"),
    ),
    step: v.union(
      v.literal("follows"),
      v.literal("personal"),
      v.literal("grants"),
      v.literal("anonymize"),
      v.literal("email_keyed"),
      v.literal("external"),
      v.literal("complete"),
    ),
    dodoSubscriptionIds: v.array(v.string()),
    cancelledDodoSubscriptionIds: v.array(v.string()),
    keyHashes: v.array(v.string()),
    embedKeyHashes: v.array(v.string()),
    mcpTokenIds: v.array(v.string()),
    redisClearedAt: v.optional(v.number()),
    clerkDeletedAt: v.optional(v.number()),
    verifiedEmail: v.optional(v.string()),
    resendContactDeletedAt: v.optional(v.number()),
  }),
);

export const getExternalEraseSnapshot = internalQuery({
  args: { deletionId: v.id("accountDeletions") },
  returns: externalSnapshotValidator,
  handler: async (ctx, args) => {
    const row = await ctx.db.get(args.deletionId);
    if (!row) return null;
    return {
      deletionId: row._id,
      userId: row.userId,
      status: row.status,
      step: row.step,
      dodoSubscriptionIds: row.dodoSubscriptionIds ?? [],
      cancelledDodoSubscriptionIds: row.cancelledDodoSubscriptionIds ?? [],
      keyHashes: row.keyHashes ?? [],
      embedKeyHashes: row.embedKeyHashes ?? [],
      mcpTokenIds: row.mcpTokenIds ?? [],
      redisClearedAt: row.redisClearedAt,
      clerkDeletedAt: row.clerkDeletedAt,
      verifiedEmail: row.verifiedEmail,
      resendContactDeletedAt: row.resendContactDeletedAt,
    };
  },
});

export const recordExternalProgress = internalMutation({
  args: {
    deletionId: v.id("accountDeletions"),
    cancelledDodoSubscriptionIds: v.optional(v.array(v.string())),
    redisClearedAt: v.optional(v.number()),
    clerkDeletedAt: v.optional(v.number()),
    resendContactDeletedAt: v.optional(v.number()),
    lastError: v.optional(v.union(v.string(), v.null())),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const row = await ctx.db.get(args.deletionId);
    if (!row || row.status === "complete") return null;
    await ctx.db.patch(args.deletionId, {
      ...(args.cancelledDodoSubscriptionIds
        ? { cancelledDodoSubscriptionIds: [...new Set([...(row.cancelledDodoSubscriptionIds ?? []), ...args.cancelledDodoSubscriptionIds])] }
        : {}),
      ...(args.redisClearedAt !== undefined
        ? { redisClearedAt: args.redisClearedAt }
        : {}),
      ...(args.clerkDeletedAt !== undefined
        ? { clerkDeletedAt: args.clerkDeletedAt }
        : {}),
      ...(args.resendContactDeletedAt !== undefined
        ? { resendContactDeletedAt: args.resendContactDeletedAt }
        : {}),
      lastError: args.lastError === null ? undefined : args.lastError,
      updatedAt: Date.now(),
    });
    return null;
  },
});

export const recordResendContactDeleted = internalMutation({
  args: {
    deletionId: v.id("accountDeletions"),
    deletedAt: v.number(),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const row = await ctx.db.get(args.deletionId);
    if (!row) return null;
    // Works on already-complete rows too (the email-keyed repair path runs
    // after markExternalComplete). Scrub verifiedEmail on complete rows once
    // the Resend delete has succeeded so no completed erasure retains the email.
    await ctx.db.patch(args.deletionId, {
      resendContactDeletedAt: row.resendContactDeletedAt ?? args.deletedAt,
      ...(row.status === "complete" ? { verifiedEmail: undefined } : {}),
      updatedAt: Date.now(),
    });
    return null;
  },
});

export const getPendingResendContactDelete = internalQuery({
  args: { queueId: v.id("pendingResendContactDeletes") },
  returns: v.union(
    v.null(),
    v.object({
      normalizedEmail: v.string(),
      source: v.string(),
    }),
  ),
  handler: async (ctx, args) => {
    const row = await ctx.db.get(args.queueId);
    if (!row) return null;
    return { normalizedEmail: row.normalizedEmail, source: row.source };
  },
});

export const completePendingResendContactDelete = internalMutation({
  args: { queueId: v.id("pendingResendContactDeletes") },
  returns: v.null(),
  handler: async (ctx, args) => {
    const row = await ctx.db.get(args.queueId);
    if (row) await ctx.db.delete(row._id);
    return null;
  },
});

export const markExternalComplete = internalMutation({
  args: { deletionId: v.id("accountDeletions") },
  returns: eraseResultValidator,
  handler: async (ctx, args): Promise<EraseResult> => {
    const row = await ctx.db.get(args.deletionId);
    if (!row) {
      throw new ConvexError("DELETION_ROW_MISSING");
    }
    if (row.status === "complete") {
      return { status: "already_deleted", userIdHash: row.userIdHash };
    }
    // A late paid checkout can add a subscription while this action runs.
    // Complete only when every subscription in the current row is cancelled.
    if ((row.dodoSubscriptionIds ?? []).some(id => !row.cancelledDodoSubscriptionIds?.includes(id))) {
      await scheduleAdvance(ctx, row._id);
      return { status: "pending", userIdHash: row.userIdHash };
    }
    // An operator repair can attach verifiedEmail while runExternalErase is in
    // flight (having read an earlier snapshot without it). Do not complete and
    // clear verifiedEmail until the Resend contact delete records its receipt.
    if (row.verifiedEmail && row.resendContactDeletedAt === undefined) {
      await scheduleAdvance(ctx, row._id);
      return { status: "pending", userIdHash: row.userIdHash };
    }
    const now = Date.now();
    // Schedule atomically with completion, once. A compose can write envelopes
    // after our index snapshot and fail to clean them up itself.
    await ctx.scheduler.runAfter(BRIEF_SWEEP_DELAY_MS,
      internal.accountDeletion.sideEffects.sweepBriefEnvelopes,
      { deletionId: row._id, cursor: "0", attempt: 0 },
    );
    await ctx.db.patch(args.deletionId, {
      step: "complete",
      status: "complete",
      verifiedEmail: undefined,
      lastError: undefined,
      completedAt: now,
      updatedAt: now,
    });
    return { status: "complete", userIdHash: row.userIdHash };
  },
});

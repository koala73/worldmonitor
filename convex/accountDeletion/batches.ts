import { ConvexError, v } from "convex/values";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import type { PaginationOptions, PaginationResult } from "convex/server";
import {
  internalAction,
  internalMutation,
  internalQuery,
  type MutationCtx,
  type QueryCtx,
} from "../_generated/server";
import { cancelWeeklyCountryEmailJobs } from "../followedCountries";
import { subtractVoteTallies } from "../investigations";
import { userIdToShard } from "../lib/shards";
import { recomputeEntitlementFromAllSubs } from "../payments/subscriptionHelpers";
import {
  ERASE_WRITE_BUDGET,
  PENDING_STALE_AFTER_MS,
  mergeUniqueStrings,
  normalizeVerifiedEmail,
  redactBillingPayload,
  tombstoneUserId,
} from "./registry";

function randomTombstoneHex(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Tables the generic personal-delete stepper walks.
 *
 * Exported so `accountDeletion.test.ts` can cross-check it against
 * ACCOUNT_DELETION_REGISTRY. The registry's header states that adding a table
 * means updating both files, and nothing enforced that until that test existed.
 */
export const PERSONAL_DELETE_TABLES = [
  "userPreferences",
  "userPreferenceWriteRateLimits",
  "billingEmailUpdateAttempts",
  "notificationChannels",
  "alertRules",
  "telegramPairingTokens",
  "userApiKeys",
  "embedKeys",
  "mcpProTokens",
  "userReferralCodes",
  "userReferralCredits",
  "entitlements",
  "aiRoutingPolicies",
  "apiUsageRollups",
  "apiPlanLimitNotices",
  "checkoutAdmissions",
  "checkoutSessionEvents",
  "followedCountriesUserMeta",
  "agentFeedback",
  // Appended next to the end: in-flight deletions store a table index, and an
  // insert earlier in the list would make them skip a table.
  "enterpriseMembers",
  "proBusinessUpgradeAdmissions",
  "alertScopeNotices",
  "userDashboardTabs",
  "userDashboardTabVersionFloors",
  "emailEngagementEvents",
  "checkoutRecoveryEmails",
  "passReminderSends",
  "users",
  "investigationVotes",
  "investigationSubscriptions",
  "digestTrials",
  "lifecycleEnrollments",
  "lifecycleEmails",
  "followedBeats",
  "dunningEmailPayloads",
] as const;

export type PersonalDeleteTable = (typeof PERSONAL_DELETE_TABLES)[number];

/** Bounded retries for a thrown batch before the deletion goes terminal. */
const MAX_BATCH_ATTEMPTS = 5;
const BATCH_RETRY_BASE_DELAY_MS = 2_000;
const BATCH_RETRY_MAX_DELAY_MS = 60_000;

function batchRetryDelayMs(attempts: number): number {
  return Math.min(
    BATCH_RETRY_MAX_DELAY_MS,
    BATCH_RETRY_BASE_DELAY_MS * 2 ** Math.max(0, attempts - 1),
  );
}

type DeletionDoc = Doc<"accountDeletions">;

/** The account's rows of one personal table, by the table's user index. */
type PersonalRowsQuery = {
  take(n: number): Promise<Array<Doc<PersonalDeleteTable>>>;
  paginate(opts: PaginationOptions): Promise<PaginationResult<Doc<PersonalDeleteTable>>>;
};

/** Read-only, so the self-serve export in erase.ts pages the same inventory. */
export function personalRowsQuery(
  ctx: Pick<QueryCtx, "db">,
  table: PersonalDeleteTable,
  userId: string,
): PersonalRowsQuery {
  switch (table) {
    case "userPreferences":
      return ctx.db
        .query("userPreferences")
        .withIndex("by_user_variant", (q) => q.eq("userId", userId))
        ;
    case "userPreferenceWriteRateLimits":
      return ctx.db
        .query("userPreferenceWriteRateLimits")
        .withIndex("by_user_window", (q) => q.eq("userId", userId))
        ;
    case "billingEmailUpdateAttempts":
      return ctx.db
        .query("billingEmailUpdateAttempts")
        .withIndex("by_userId", (q) => q.eq("userId", userId))
        ;
    case "passReminderSends":
      return ctx.db
        .query("passReminderSends")
        .withIndex("by_userId_accessUntil", (q) => q.eq("userId", userId))
        ;
    case "notificationChannels":
      return ctx.db
        .query("notificationChannels")
        .withIndex("by_user", (q) => q.eq("userId", userId))
        ;
    case "alertRules":
      return ctx.db
        .query("alertRules")
        .withIndex("by_user", (q) => q.eq("userId", userId))
        ;
    case "userDashboardTabs":
      return ctx.db
        .query("userDashboardTabs")
        .withIndex("by_user_variant", (q) => q.eq("userId", userId))
        ;
    case "userDashboardTabVersionFloors":
      return ctx.db
        .query("userDashboardTabVersionFloors")
        .withIndex("by_user_variant", (q) => q.eq("userId", userId))
        ;
    case "emailEngagementEvents":
      return ctx.db
        .query("emailEngagementEvents")
        .withIndex("by_userId", (q) => q.eq("userId", userId))
        ;
    case "checkoutRecoveryEmails":
      return ctx.db
        .query("checkoutRecoveryEmails")
        .withIndex("by_user_episode", (q) => q.eq("userId", userId))
        ;
    case "alertScopeNotices":
      return ctx.db
        .query("alertScopeNotices")
        .withIndex("by_user", (q) => q.eq("userId", userId))
        ;
    case "agentFeedback":
      return ctx.db
        .query("agentFeedback")
        .withIndex("by_principal", (q) => q.eq("principalId", userId))
        ;
    case "telegramPairingTokens":
      return ctx.db
        .query("telegramPairingTokens")
        .withIndex("by_user", (q) => q.eq("userId", userId))
        ;
    case "userApiKeys":
      return ctx.db
        .query("userApiKeys")
        .withIndex("by_userId", (q) => q.eq("userId", userId))
        ;
    case "embedKeys":
      return ctx.db
        .query("embedKeys")
        .withIndex("by_userId", (q) => q.eq("userId", userId))
        ;
    case "mcpProTokens":
      return ctx.db
        .query("mcpProTokens")
        .withIndex("by_userId", (q) => q.eq("userId", userId))
        ;
    case "userReferralCodes":
      return ctx.db
        .query("userReferralCodes")
        .withIndex("by_user", (q) => q.eq("userId", userId))
        ;
    case "userReferralCredits":
      return ctx.db
        .query("userReferralCredits")
        .withIndex("by_referrer", (q) => q.eq("referrerUserId", userId))
        ;
    case "entitlements":
      return ctx.db
        .query("entitlements")
        .withIndex("by_userId", (q) => q.eq("userId", userId))
        ;
    case "aiRoutingPolicies":
      return ctx.db
        .query("aiRoutingPolicies")
        .withIndex("by_userId", (q) => q.eq("userId", userId))
        ;
    case "apiUsageRollups":
      return ctx.db
        .query("apiUsageRollups")
        .withIndex("by_user_window", (q) => q.eq("userId", userId))
        ;
    case "apiPlanLimitNotices":
      return ctx.db
        .query("apiPlanLimitNotices")
        .withIndex("by_user_dimension_current", (q) => q.eq("userId", userId))
        ;
    case "checkoutAdmissions":
      return ctx.db
        .query("checkoutAdmissions")
        .withIndex("by_user", (q) => q.eq("userId", userId))
        ;
    case "checkoutSessionEvents":
      return ctx.db
        .query("checkoutSessionEvents")
        .withIndex("by_user", (q) => q.eq("userId", userId))
        ;
    case "followedCountriesUserMeta":
      return ctx.db
        .query("followedCountriesUserMeta")
        .withIndex("by_user", (q) => q.eq("userId", userId))
        ;
    case "enterpriseMembers":
      return ctx.db
        .query("enterpriseMembers")
        .withIndex("by_userId", (q) => q.eq("userId", userId))
        ;
    case "proBusinessUpgradeAdmissions":
      return ctx.db
        .query("proBusinessUpgradeAdmissions")
        .withIndex("by_user", (q) => q.eq("userId", userId))
        ;
    case "users":
      return ctx.db
        .query("users")
        .withIndex("by_userId", (q) => q.eq("userId", userId))
        ;
    case "investigationVotes":
      return ctx.db
        .query("investigationVotes")
        .withIndex("by_userId", (q) => q.eq("userId", userId))
        ;
    case "investigationSubscriptions":
      return ctx.db
        .query("investigationSubscriptions")
        .withIndex("by_userId", (q) => q.eq("userId", userId))
        ;
    case "digestTrials":
      return ctx.db
        .query("digestTrials")
        .withIndex("by_userId", (q) => q.eq("userId", userId))
        ;
    case "lifecycleEnrollments":
      return ctx.db
        .query("lifecycleEnrollments")
        .withIndex("by_userId", (q) => q.eq("userId", userId))
        ;
    case "lifecycleEmails":
      return ctx.db
        .query("lifecycleEmails")
        .withIndex("by_userId_stage", (q) => q.eq("userId", userId))
        ;
    case "followedBeats":
      return ctx.db
        .query("followedBeats")
        .withIndex("by_userId", (q) => q.eq("userId", userId))
        ;
    case "dunningEmailPayloads":
      return ctx.db
        .query("dunningEmailPayloads")
        .withIndex("by_userId", (q) => q.eq("userId", userId))
        ;
    default: {
      const exhaustive: never = table;
      throw new Error(`Unhandled personal table: ${exhaustive}`);
    }
  }
}

export async function takePersonalRows(
  ctx: Pick<QueryCtx, "db">,
  table: PersonalDeleteTable,
  userId: string,
  limit: number,
): Promise<Array<Doc<PersonalDeleteTable>>> {
  return personalRowsQuery(ctx, table, userId).take(limit);
}

async function decrementCountryCountIfSeeded(
  ctx: MutationCtx,
  country: string,
): Promise<number> {
  const lock = await ctx.db
    .query("followedCountriesCountryLocks")
    .withIndex("by_country", (q) => q.eq("country", country))
    .first();
  if (!lock) {
    console.warn(
      JSON.stringify({
        breadcrumb: "account_deletion_follow_count_skipped",
        country,
        reason: "country_lock_missing",
      }),
    );
    return 0;
  }

  const rows = await ctx.db
    .query("followedCountriesCounts")
    .withIndex("by_country", (q) => q.eq("country", country))
    .collect();
  rows.sort((a, b) => a._creationTime - b._creationTime);
  const total = rows.reduce((sum, row) => sum + row.count, 0);
  const nextCount = Math.max(0, total - 1);
  const now = Date.now();
  let writes = 0;
  const primary = rows[0];
  if (primary) {
    await ctx.db.patch(primary._id, { count: nextCount, updatedAt: now });
    writes += 1;
    for (let i = 1; i < rows.length; i++) {
      const duplicate = rows[i];
      if (duplicate) {
        await ctx.db.delete(duplicate._id);
        writes += 1;
      }
    }
  }
  await ctx.db.patch(lock._id, { lastTouchedAt: now });
  return writes + 1;
}

async function touchFollowShardIfSeeded(
  ctx: MutationCtx,
  userId: string,
): Promise<number> {
  const shardId = userIdToShard(userId);
  const shard = await ctx.db
    .query("followedCountriesShards")
    .withIndex("by_shard", (q) => q.eq("shardId", shardId))
    .first();
  if (!shard) {
    console.warn(
      JSON.stringify({
        breadcrumb: "account_deletion_follow_shard_skipped",
        shardId,
        reason: "shard_missing",
      }),
    );
    return 0;
  }
  await ctx.db.patch(shard._id, { lastTouchedAt: Date.now() });
  return 1;
}

async function eraseFollows(
  ctx: MutationCtx,
  deletion: DeletionDoc,
  budget: number,
): Promise<{ writes: number; done: boolean }> {
  // One country per transaction. followedCountriesCounts and its country lock
  // are globally shared, write-hot rows (convex/users.ts documents 1,618
  // conflicts in a day on this table class), so batching many of them into one
  // transaction multiplies the chance that the whole batch loses an optimistic
  // -concurrency retry. Paging one at a time keeps each transaction's shared
  // write set at a single aggregate row plus its lock; the step repeats until
  // `done`, so the extra transactions cost scheduling, not correctness.
  const rows = await ctx.db
    .query("followedCountries")
    .withIndex("by_user", (q) => q.eq("userId", deletion.userId))
    .take(1);
  if (rows.length === 0) {
    return { writes: 0, done: true };
  }

  let writes = 0;
  for (const row of rows) {
    writes += await cancelWeeklyCountryEmailJobs(ctx, row.weeklyEmail);
    await ctx.db.delete(row._id);
    writes += 1;
    writes += await decrementCountryCountIfSeeded(ctx, row.country);
    if (writes >= budget) break;
  }
  const remaining = await ctx.db
    .query("followedCountries")
    .withIndex("by_user", (q) => q.eq("userId", deletion.userId))
    .take(1);
  const done = remaining.length === 0;
  // The shard row is shared by every user in the shard, so touch it once when
  // the step finishes rather than on each single-country page.
  if (done) {
    writes += await touchFollowShardIfSeeded(ctx, deletion.userId);
  }
  return { writes, done };
}

async function erasePersonal(
  ctx: MutationCtx,
  deletion: DeletionDoc,
  budget: number,
): Promise<{ writes: number; nextTableIndex: number; done: boolean }> {
  let tableIndex = deletion.personalTableIndex ?? 0;
  let writes = 0;
  while (tableIndex < PERSONAL_DELETE_TABLES.length && writes < budget) {
    const table = PERSONAL_DELETE_TABLES[tableIndex];
    if (!table) break;
    const remaining = budget - writes;
    const takeLimit = table === "investigationVotes"
      ? Math.max(1, Math.floor(remaining / 2))
      : remaining;
    const rows = await takePersonalRows(ctx, table, deletion.userId, takeLimit);
    if (table === "userApiKeys") {
      writes += await mergeDeletionStrings(
        ctx,
        deletion._id,
        "keyHashes",
        rows.map((row) => (row as Doc<"userApiKeys">).keyHash),
      );
    } else if (table === "embedKeys") {
      writes += await mergeDeletionStrings(
        ctx,
        deletion._id,
        "embedKeyHashes",
        rows.map((row) => (row as Doc<"embedKeys">).keyHash),
      );
    } else if (table === "mcpProTokens") {
      writes += await mergeDeletionStrings(
        ctx,
        deletion._id,
        "mcpTokenIds",
        rows.map((row) => String(row._id)),
      );
    }
    const voteDecrements = table === "investigationVotes"
      ? new Map<string, { humanSignal: number; humanSlop: number; agentSignal: number; agentSlop: number }>()
      : null;
    for (const row of rows) {
      if (voteDecrements) {
        const vote = row as Doc<"investigationVotes">;
        const entry = voteDecrements.get(vote.investigationId) ?? {
          humanSignal: 0,
          humanSlop: 0,
          agentSignal: 0,
          agentSlop: 0,
        };
        if (vote.voterKind === "agent") {
          if (vote.verdict === "signal") entry.agentSignal += 1;
          else if (vote.verdict === "slop") entry.agentSlop += 1;
        } else if (vote.verdict === "signal") {
          entry.humanSignal += 1;
        } else if (vote.verdict === "slop") {
          entry.humanSlop += 1;
        }
        voteDecrements.set(vote.investigationId, entry);
      }
      await ctx.db.delete(row._id);
      writes += 1;
    }
    if (voteDecrements && voteDecrements.size > 0) {
      for (const [investigationId, dec] of voteDecrements) {
        const inv = await ctx.db
          .query("investigations")
          .withIndex("by_investigationId", (q) => q.eq("investigationId", investigationId))
          .first();
        if (inv?.voteTallies) {
          await ctx.db.patch(inv._id, {
            voteTallies: subtractVoteTallies(inv.voteTallies, dec),
          });
          writes += 1;
        }
      }
    }
    if (rows.length < takeLimit) {
      tableIndex += 1;
    } else {
      break;
    }
  }
  return {
    writes,
    nextTableIndex: tableIndex,
    done: tableIndex >= PERSONAL_DELETE_TABLES.length,
  };
}

async function collectGrantIds(
  ctx: MutationCtx,
  deletion: DeletionDoc,
): Promise<Id<"businessProGrants">[]> {
  const ids = new Set<string>();
  const grants: Doc<"businessProGrants">[] = [];

  const dodoSubscriptionIds = deletion.dodoSubscriptionIds ?? [];
  for (const dodoSubscriptionId of dodoSubscriptionIds) {
    const owned = await ctx.db
      .query("businessProGrants")
      .withIndex("by_businessSubscriptionId", (q) =>
        q.eq("businessSubscriptionId", dodoSubscriptionId),
      )
      .take(ERASE_WRITE_BUDGET);
    for (const grant of owned) grants.push(grant);
  }

  const asInvitee = await ctx.db
    .query("businessProGrants")
    .withIndex("by_inviteeUserId", (q) => q.eq("inviteeUserId", deletion.userId))
    .take(ERASE_WRITE_BUDGET);
  for (const grant of asInvitee) grants.push(grant);

  // A grant accepted by another account keeps the address it was sent to,
  // which its holder may have since given up: it is their seat, not this
  // account's (the rule the export and the Enterprise invite sweep apply).
  if (deletion.verifiedEmail) {
    const byEmail = await ctx.db
      .query("businessProGrants")
      .withIndex("by_inviteeEmail", (q) =>
        q.eq("inviteeEmail", deletion.verifiedEmail!),
      )
      .filter((q) => q.or(
        q.eq(q.field("inviteeUserId"), undefined),
        q.eq(q.field("inviteeUserId"), deletion.userId),
      ))
      .take(ERASE_WRITE_BUDGET);
    for (const grant of byEmail) grants.push(grant);
  }

  const unique: Doc<"businessProGrants">[] = [];
  for (const grant of grants) {
    if (ids.has(grant._id)) continue;
    ids.add(grant._id);
    unique.push(grant);
  }
  return unique.map((grant) => grant._id);
}

async function eraseGrants(
  ctx: MutationCtx,
  deletion: DeletionDoc,
  budget: number,
): Promise<{ writes: number; done: boolean }> {
  const grantIds = await collectGrantIds(ctx, deletion);
  let writes = 0;
  for (const grantId of grantIds) {
    if (writes >= budget) break;
    const existing = await ctx.db.get(grantId);
    if (existing) {
      const inviteeUserId = existing.status === "accepted"
        ? existing.inviteeUserId
        : undefined;
      const deletingInvitee = inviteeUserId && inviteeUserId !== deletion.userId
        ? await ctx.db.query("accountDeletions")
          .withIndex("by_userId", (q) => q.eq("userId", inviteeUserId))
          .first()
        : null;
      const recomputeInvitee = inviteeUserId && inviteeUserId !== deletion.userId && !deletingInvitee;
      if (recomputeInvitee && writes + 2 > budget) break;
      await ctx.db.delete(grantId);
      writes += 1;
      if (recomputeInvitee) {
        await recomputeEntitlementFromAllSubs(ctx, inviteeUserId, Date.now());
        writes += 1;
      }
    }
  }
  const leftover = await collectGrantIds(ctx, deletion);
  if (leftover.length > 0) return { writes, done: false };
  return eraseOwnedTeamDashboards(ctx, deletion, budget, writes);
}

/**
 * An API Business team ends with its owner's account (the seats above are
 * gone and the subscriptions are cancelled), so the dashboards it shared go
 * too. Enterprise dashboards belong to the contract account and stay.
 */
async function eraseOwnedTeamDashboards(
  ctx: MutationCtx,
  deletion: DeletionDoc,
  budget: number,
  writes: number,
): Promise<{ writes: number; done: boolean }> {
  for (const dodoSubscriptionId of deletion.dodoSubscriptionIds ?? []) {
    const teamKey = `business:${dodoSubscriptionId}`;
    while (writes < budget) {
      const rows = await ctx.db
        .query("teamDashboards")
        .withIndex("by_team_variant", (q) => q.eq("teamKey", teamKey))
        .take(budget - writes);
      if (rows.length === 0) break;
      for (const row of rows) {
        await ctx.db.delete(row._id);
        writes += 1;
      }
    }
    if (writes >= budget) {
      const more = await ctx.db
        .query("teamDashboards")
        .withIndex("by_team_variant", (q) => q.eq("teamKey", teamKey))
        .first();
      if (more) return { writes, done: false };
    }
  }
  return { writes, done: true };
}

async function anonymizeBilling(
  ctx: MutationCtx,
  deletion: DeletionDoc,
  budget: number,
): Promise<{ writes: number; done: boolean }> {
  const replacement = tombstoneUserId(deletion.userIdHash);
  let writes = 0;

  const customers = await ctx.db
    .query("customers")
    .withIndex("by_userId", (q) => q.eq("userId", deletion.userId))
    .take(budget - writes);
  for (const row of customers) {
    await ctx.db.patch(row._id, {
      userId: replacement,
      updatedAt: Date.now(),
    });
    writes += 1;
    if (writes >= budget) return { writes, done: false };
  }

  const subscriptions = await ctx.db
    .query("subscriptions")
    .withIndex("by_userId", (q) => q.eq("userId", deletion.userId))
    .take(budget - writes);
  for (const row of subscriptions) {
    await ctx.db.patch(row._id, {
      userId: replacement,
      rawPayload: redactBillingPayload(row.rawPayload),
      updatedAt: Date.now(),
    });
    writes += 1;
    if (writes >= budget) return { writes, done: false };
  }

  const payments = await ctx.db
    .query("paymentEvents")
    .withIndex("by_userId", (q) => q.eq("userId", deletion.userId))
    .take(budget - writes);
  for (const row of payments) {
    await ctx.db.patch(row._id, {
      userId: replacement,
      rawPayload: redactBillingPayload(row.rawPayload),
    });
    writes += 1;
    if (writes >= budget) return { writes, done: false };
  }

  const deletedCustomers = await ctx.db
    .query("deletedSubscriptionCustomers")
    .withIndex("by_userId", (q) => q.eq("userId", deletion.userId))
    .take(budget - writes);
  for (const row of deletedCustomers) {
    await ctx.db.patch(row._id, { userId: replacement });
    writes += 1;
    if (writes >= budget) return { writes, done: false };
  }

  const subscriptionDocIds = deletion.subscriptionDocIds ?? [];
  for (const subscriptionId of subscriptionDocIds) {
    const presentations = await ctx.db
      .query("proActivationPresentations")
      .withIndex("by_subscription_cohort", (q) =>
        q.eq("subscriptionId", subscriptionId),
      )
      .take(budget - writes);
    for (const row of presentations) {
      await ctx.db.delete(row._id);
      writes += 1;
      if (writes >= budget) return { writes, done: false };
    }
  }

  const stillLiveCustomers = await ctx.db
    .query("customers")
    .withIndex("by_userId", (q) => q.eq("userId", deletion.userId))
    .take(1);
  const stillLiveSubs = await ctx.db
    .query("subscriptions")
    .withIndex("by_userId", (q) => q.eq("userId", deletion.userId))
    .take(1);
  const stillLivePayments = await ctx.db
    .query("paymentEvents")
    .withIndex("by_userId", (q) => q.eq("userId", deletion.userId))
    .take(1);
  const stillLiveDeletedCustomers = await ctx.db
    .query("deletedSubscriptionCustomers")
    .withIndex("by_userId", (q) => q.eq("userId", deletion.userId))
    .take(1);

  let leftoverPresentations = false;
  for (const subscriptionId of subscriptionDocIds) {
    const rows = await ctx.db
      .query("proActivationPresentations")
      .withIndex("by_subscription_cohort", (q) =>
        q.eq("subscriptionId", subscriptionId),
      )
      .take(1);
    if (rows.length > 0) {
      leftoverPresentations = true;
      break;
    }
  }

  return {
    writes,
    done:
      stillLiveCustomers.length === 0 &&
      stillLiveSubs.length === 0 &&
      stillLivePayments.length === 0 &&
      stillLiveDeletedCustomers.length === 0 &&
      !leftoverPresentations,
  };
}

const BATCH_BROADCAST_CHUNK_SCAN_LIMIT = 200;

type ChunkScrubState = {
  status: "pending" | "failed" | "done";
  cursor: string | null;
  /** Whether a status was ever persisted, so a fast-path finish can skip writing "done". */
  persisted: boolean;
};

const chunkScrubStateValidator = v.object({
  status: v.union(v.literal("pending"), v.literal("failed"), v.literal("done")),
  cursor: v.union(v.string(), v.null()),
});

/**
 * Strip the recipients `matches` selects from pending/failed (awaiting
 * reconciliation) batch broadcast chunks. Resumable: `persist` records the
 * traversal state, which the account path keeps on its deletion row and the
 * waitlist path carries in its own continuation args. A Convex cursor encodes
 * an index position, never a recipient address.
 */
async function scrubMatchingBatchBroadcastChunks(
  ctx: MutationCtx,
  matches: (recipient: Doc<"batchBroadcastChunks">["recipients"][number]) => boolean,
  state: ChunkScrubState,
  persist: (next: { status: ChunkScrubState["status"]; cursor: string | null }) => Promise<void>,
  budget: number,
): Promise<{ writes: number; done: boolean }> {
  let status = state.status;
  if (status === "done") {
    return { writes: 0, done: true };
  }
  if (budget <= 0) {
    return { writes: 0, done: false };
  }

  const cursor = state.cursor;
  let writes = 0;

  // Fast path: when <= BATCH_BROADCAST_CHUNK_SCAN_LIMIT rows exist in a status
  // (the normal case: zero or a handful of active/failed chunks), scrub both
  // statuses in a single pass with zero cursor writes. When a status exceeds
  // BATCH_BROADCAST_CHUNK_SCAN_LIMIT (or already has a persisted cursor), switch
  // to one .paginate() page per mutation until both indexes are exhausted.
  while (status === "pending" || status === "failed") {
    const activeStatus = status;
    if (cursor === null) {
      const probe = await ctx.db
        .query("batchBroadcastChunks")
        .withIndex("by_status", (q) => q.eq("status", activeStatus))
        .take(BATCH_BROADCAST_CHUNK_SCAN_LIMIT + 1);
      if (probe.length <= BATCH_BROADCAST_CHUNK_SCAN_LIMIT) {
        for (const chunk of probe) {
          const filtered = chunk.recipients.filter((r) => !matches(r));
          if (filtered.length !== chunk.recipients.length) {
            if (writes >= budget) {
              return { writes, done: false };
            }
            await ctx.db.patch(chunk._id, {
              recipients: filtered,
              ...(chunk.dispatchedAt !== undefined ? { scrubbedAfterDispatch: true } : {}),
            });
            writes += 1;
          }
        }
        if (activeStatus === "pending") {
          status = "failed";
          continue;
        }
        if (state.persisted) {
          if (writes >= budget) {
            return { writes, done: false };
          }
          await persist({ status: "done", cursor: null });
          writes += 1;
        }
        return { writes, done: true };
      }
    }

    const page = await ctx.db
      .query("batchBroadcastChunks")
      .withIndex("by_status", (q) => q.eq("status", activeStatus))
      .paginate({ cursor, numItems: BATCH_BROADCAST_CHUNK_SCAN_LIMIT });

    for (const chunk of page.page) {
      const filtered = chunk.recipients.filter((r) => !matches(r));
      if (filtered.length !== chunk.recipients.length) {
        if (writes >= budget) {
          // Leave cursor unadvanced so the next batch finishes the remaining chunks on this page.
          return { writes, done: false };
        }
        await ctx.db.patch(chunk._id, {
          recipients: filtered,
          ...(chunk.dispatchedAt !== undefined ? { scrubbedAfterDispatch: true } : {}),
        });
        writes += 1;
      }
    }

    if (writes >= budget) {
      return { writes, done: false };
    }

    if (!page.isDone) {
      await persist({ status: activeStatus, cursor: page.continueCursor });
      return { writes: writes + 1, done: false };
    }

    if (activeStatus === "pending") {
      await persist({ status: "failed", cursor: null });
      return { writes: writes + 1, done: false };
    }

    await persist({ status: "done", cursor: null });
    return { writes: writes + 1, done: true };
  }

  return { writes, done: true };
}

async function scrubBatchBroadcastChunks(
  ctx: MutationCtx,
  deletion: DeletionDoc,
  email: string | undefined,
  budget: number,
  resetScrub: boolean,
): Promise<{ writes: number; done: boolean }> {
  return await scrubMatchingBatchBroadcastChunks(
    ctx,
    (r) => r.targetId === deletion.userId || (!!email && r.normalizedEmail === email),
    {
      status: resetScrub ? "pending" : (deletion.batchBroadcastChunkScrubStatus ?? "pending"),
      cursor: resetScrub ? null : (deletion.batchBroadcastChunkScrubCursor ?? null),
      persisted: deletion.batchBroadcastChunkScrubStatus !== undefined,
    },
    async (next) => {
      await ctx.db.patch(deletion._id, {
        batchBroadcastChunkScrubStatus: next.status,
        batchBroadcastChunkScrubCursor: next.cursor ?? undefined,
      });
    },
    budget,
  );
}

async function eraseEmailKeyed(
  ctx: MutationCtx,
  deletion: DeletionDoc,
  budget: number,
): Promise<{ writes: number; done: boolean }> {
  let writes = 0;
  const email = deletion.verifiedEmail;

  // If an operator later supplied confirmed proof after a webhook-only deletion,
  // clear emailKeyedSkipped and restart chunk traversal with the newly known email.
  const resetChunkScrub = Boolean(email && deletion.emailKeyedSkipped);
  if (resetChunkScrub) {
    await ctx.db.patch(deletion._id, {
      emailKeyedSkipped: undefined,
      batchBroadcastChunkScrubStatus: undefined,
      batchBroadcastChunkScrubCursor: undefined,
    });
    writes += 1;
    if (writes >= budget) return { writes, done: false };
  }

  // Erase user-targeted batch broadcast stamps by userId regardless of verifiedEmail
  // so Clerk-webhook deletions (which lack verifiedEmail) never retain email PII.
  const userBatchStamps = await ctx.db
    .query("batchBroadcastStamps")
    .withIndex("by_userId", (q) => q.eq("userId", deletion.userId))
    .take(budget - writes);
  for (const row of userBatchStamps) {
    await ctx.db.delete(row._id);
    writes += 1;
    if (writes >= budget) return { writes, done: false };
  }

  // Strip recipients linked by deletion.userId or verifiedEmail from pending/failed
  // (awaiting reconciliation) batch broadcast chunks until both indexes are exhausted.
  const scrubbed = await scrubBatchBroadcastChunks(
    ctx,
    deletion,
    email,
    budget - writes,
    resetChunkScrub,
  );
  writes += scrubbed.writes;
  if (!scrubbed.done) return { writes, done: false };

  const leftoverUserStamps = await ctx.db
    .query("batchBroadcastStamps")
    .withIndex("by_userId", (q) => q.eq("userId", deletion.userId))
    .take(1);
  if (leftoverUserStamps.length > 0) {
    return { writes, done: false };
  }

  if (!email) {
    // No verified proof of this subject's address was captured before Clerk
    // removed the user — the webhook path never has one. Matching waitlist and
    // contact rows on a cached profile address instead would risk deleting a
    // third party's data, which is exactly why this engine refuses to. But
    // completing silently made the gap permanent AND invisible: every later
    // entry point skips the Clerk lookup once a deletion row exists, so no
    // amount of re-running the runbook command repairs it. Record it instead.
    if (!deletion.emailKeyedSkipped) {
      await ctx.db.patch(deletion._id, { emailKeyedSkipped: true });
      return { writes: writes + 1, done: true };
    }
    return { writes, done: true };
  }
  if (writes >= budget) {
    return { writes, done: false };
  }
  const rows = await eraseEmailKeyedRows(ctx, {
    email,
    userId: deletion.userId,
    refereeTombstone: tombstoneUserId(deletion.userIdHash),
  }, budget - writes);
  return { writes: writes + rows.writes, done: rows.done };
}

/**
 * Rows keyed only by a verified address: waitlist sign-ups, contact messages,
 * pending Enterprise invites, batch broadcast stamps, and the referral credits
 * naming the address. `userId` is the account erasing them, or undefined for a
 * waitlist-only person, in which case only invites no account has accepted go.
 */
async function eraseEmailKeyedRows(
  ctx: MutationCtx,
  subject: { email: string; userId: string | undefined; refereeTombstone: string },
  budget: number,
): Promise<{ writes: number; done: boolean }> {
  const { email } = subject;
  const ownsInvite = (row: Doc<"enterpriseMembers">) => !row.userId || row.userId === subject.userId;
  let writes = 0;
  const referralCredits = await ctx.db
    .query("userReferralCredits")
    .withIndex("by_refereeEmail", (q) => q.eq("refereeEmail", email))
    .take(budget - writes);
  for (const row of referralCredits) {
    await ctx.db.patch(row._id, {
      refereeEmail: subject.refereeTombstone,
    });
    writes += 1;
    if (writes >= budget) return { writes, done: false };
  }
  const registrations = await ctx.db
    .query("registrations")
    .withIndex("by_normalized_email", (q) => q.eq("normalizedEmail", email))
    .take(budget - writes);
  for (const row of registrations) {
    await ctx.db.delete(row._id);
    writes += 1;
    if (writes >= budget) return { writes, done: false };
  }

  const contacts = await ctx.db
    .query("contactMessages")
    .withIndex("by_normalized_email_received", (q) =>
      q.eq("normalizedEmail", email),
    )
    .take(budget - writes);
  for (const row of contacts) {
    await ctx.db.delete(row._id);
    writes += 1;
    if (writes >= budget) return { writes, done: false };
  }

  // Enterprise invites addressed to this subject (convex/enterpriseSeats.ts).
  // Rows they accepted carry their userId and went in the personal pass; this
  // catches pending or withdrawn invites that only hold the address. A row
  // bound to another user is that user's seat (an accepted row keeps the
  // invited address, which its holder may have since given up), so an address
  // match alone never deletes it. An address has only a handful of rows.
  const invites = (await ctx.db
    .query("enterpriseMembers")
    .withIndex("by_email", (q) => q.eq("email", email))
    .collect())
    .filter(ownsInvite);
  for (const row of invites) {
    await ctx.db.delete(row._id);
    writes += 1;
    if (writes >= budget) return { writes, done: false };
  }

  const batchStamps = await ctx.db
    .query("batchBroadcastStamps")
    .withIndex("by_normalizedEmail", (q) => q.eq("normalizedEmail", email))
    .take(budget - writes);
  for (const row of batchStamps) {
    await ctx.db.delete(row._id);
    writes += 1;
    if (writes >= budget) return { writes, done: false };
  }

  const leftoverReg = await ctx.db
    .query("registrations")
    .withIndex("by_normalized_email", (q) => q.eq("normalizedEmail", email))
    .take(1);
  const leftoverContact = await ctx.db
    .query("contactMessages")
    .withIndex("by_normalized_email_received", (q) =>
      q.eq("normalizedEmail", email),
    )
    .take(1);
  const leftoverInvite = (await ctx.db
    .query("enterpriseMembers")
    .withIndex("by_email", (q) => q.eq("email", email))
    .collect())
    .filter(ownsInvite);
  const leftoverStamps = await ctx.db
    .query("batchBroadcastStamps")
    .withIndex("by_normalizedEmail", (q) => q.eq("normalizedEmail", email))
    .take(1);
  return {
    writes,
    done:
      leftoverReg.length === 0 &&
      leftoverContact.length === 0 &&
      leftoverInvite.length === 0 &&
      leftoverStamps.length === 0,
  };
}

async function mergeDeletionStrings(
  ctx: MutationCtx,
  deletionId: Id<"accountDeletions">,
  field: "keyHashes" | "embedKeyHashes" | "mcpTokenIds",
  extras: string[],
): Promise<number> {
  if (extras.length === 0) return 0;
  const row = await ctx.db.get(deletionId);
  if (!row) return 0;
  const current = row[field] ?? [];
  const merged = mergeUniqueStrings(current, extras);
  if (merged.length === current.length) return 0;
  await ctx.db.patch(deletionId, { [field]: merged, updatedAt: Date.now() });
  return 1;
}

async function patchDeletion(
  ctx: MutationCtx,
  deletionId: Id<"accountDeletions">,
  patch: Partial<DeletionDoc>,
): Promise<void> {
  await ctx.db.patch(deletionId, { ...patch, updatedAt: Date.now() });
}

export async function runEraseBatch(
  ctx: MutationCtx,
  deletionId: Id<"accountDeletions">,
): Promise<DeletionDoc | null> {
  const deletion = await ctx.db.get(deletionId);
  if (!deletion) return null;
  if (deletion.status !== "pending") return deletion;

  let current = deletion;
  let remaining = ERASE_WRITE_BUDGET;

  if (current.step === "follows" && remaining > 0) {
    const result = await eraseFollows(ctx, current, remaining);
    remaining -= result.writes;
    if (result.done) {
      await patchDeletion(ctx, deletionId, { step: "personal", personalTableIndex: 0 });
      current = (await ctx.db.get(deletionId))!;
    } else {
      return current;
    }
  }

  if (current.step === "personal" && remaining > 0) {
    const result = await erasePersonal(ctx, current, remaining);
    remaining -= result.writes;
    if (result.done) {
      await patchDeletion(ctx, deletionId, {
        step: "grants",
        personalTableIndex: result.nextTableIndex,
      });
      current = (await ctx.db.get(deletionId))!;
    } else {
      await patchDeletion(ctx, deletionId, {
        personalTableIndex: result.nextTableIndex,
      });
      return (await ctx.db.get(deletionId))!;
    }
  }

  if (current.step === "grants" && remaining > 0) {
    const result = await eraseGrants(ctx, current, remaining);
    remaining -= result.writes;
    if (result.done) {
      await patchDeletion(ctx, deletionId, { step: "anonymize" });
      current = (await ctx.db.get(deletionId))!;
    } else {
      return current;
    }
  }

  if (current.step === "anonymize" && remaining > 0) {
    const result = await anonymizeBilling(ctx, current, remaining);
    remaining -= result.writes;
    if (result.done) {
      await patchDeletion(ctx, deletionId, { step: "email_keyed" });
      current = (await ctx.db.get(deletionId))!;
    } else {
      return current;
    }
  }

  if (current.step === "email_keyed" && remaining > 0) {
    const result = await eraseEmailKeyed(ctx, current, remaining);
    remaining -= result.writes;
    if (!result.done) return current;
    await patchDeletion(ctx, deletionId, {
      step: "external",
      lastError: undefined,
    });
    return await ctx.db.get(deletionId);
  }

  return await ctx.db.get(deletionId);
}

export async function scheduleEraseContinuation(
  ctx: MutationCtx,
  after: DeletionDoc,
): Promise<void> {
  if (after.status !== "pending") return;
  if (after.step === "external") {
    await ctx.scheduler.runAfter(
      0,
      internal.accountDeletion.sideEffects.runExternalErase,
      { deletionId: after._id },
    );
    return;
  }
  await ctx.scheduler.runAfter(0, internal.accountDeletion.batches.advanceEraseSafely, {
    deletionId: after._id,
  });
}

export const advanceErase = internalMutation({
  args: { deletionId: v.id("accountDeletions") },
  returns: v.object({
    status: v.union(
      v.literal("pending"),
      v.literal("complete"),
      v.literal("failed"),
      v.literal("missing"),
    ),
    step: v.union(
      v.literal("follows"),
      v.literal("personal"),
      v.literal("grants"),
      v.literal("anonymize"),
      v.literal("email_keyed"),
      v.literal("external"),
      v.literal("complete"),
      v.null(),
    ),
  }),
  handler: async (ctx, args) => {
    const before = await ctx.db.get(args.deletionId);
    const after = await runEraseBatch(ctx, args.deletionId);
    if (!after) return { status: "missing" as const, step: null };
    if (after.status === "pending") {
      // A page can delete rows without advancing its table/step cursor. Stamp
      // every committed page, even within one millisecond, so a stale action's
      // failure cannot overwrite this transaction's successful progress.
      // Committed progress also clears the retry counter: the ladder in
      // markBatchFailed counts consecutive failures, not lifetime ones.
      await ctx.db.patch(after._id, {
        batchAttempts: undefined,
        updatedAt: Math.max(Date.now(), before?.updatedAt ?? 0, after.updatedAt) + 1,
      });
    }
    await scheduleEraseContinuation(ctx, after);
    return { status: after.status, step: after.step };
  },
});

type BatchSnapshot = {
  step: DeletionDoc["step"];
  personalTableIndex?: number;
  updatedAt: number;
};

export const getBatchSnapshot = internalQuery({
  args: { deletionId: v.id("accountDeletions") },
  handler: async (ctx, args): Promise<BatchSnapshot | null> => {
    const row = await ctx.db.get(args.deletionId);
    if (!row || row.status !== "pending") return null;
    return { step: row.step, personalTableIndex: row.personalTableIndex, updatedAt: row.updatedAt };
  },
});

export const markBatchFailed = internalMutation({
  args: {
    deletionId: v.id("accountDeletions"),
    step: v.string(),
    personalTableIndex: v.optional(v.number()),
    updatedAt: v.number(),
  },
  returns: v.union(v.literal("retrying"), v.literal("failed"), v.literal("stale")),
  handler: async (ctx, args): Promise<"retrying" | "failed" | "stale"> => {
    const row = await ctx.db.get(args.deletionId);
    // A separate continuation or explicit retry may have advanced since the
    // action read its snapshot. Never overwrite that newer progress.
    if (!row || row.status !== "pending" || row.step !== args.step
      || row.personalTableIndex !== args.personalTableIndex || row.updatedAt !== args.updatedAt) {
      // `updatedAt` is also bumped by writers outside this pipeline — a late
      // Dodo event patches it on an already-pending row and schedules nothing.
      // When that lands between the snapshot and the failure, the batch that
      // just threw would otherwise be forgotten: no attempt recorded, no
      // continuation queued, row pending forever. Re-arm instead. Re-running a
      // step is safe because every stepper re-queries its leftovers.
      // Delayed, not immediate: this branch records no attempt, so it has no
      // counter of its own to stop it. A writer bumping `updatedAt` on every
      // pass would otherwise spin a zero-delay reschedule loop.
      if (row && row.status === "pending") {
        await ctx.scheduler.runAfter(
          BATCH_RETRY_BASE_DELAY_MS,
          internal.accountDeletion.batches.advanceEraseSafely,
          { deletionId: row._id },
        );
      }
      return "stale";
    }

    // A batch throw is usually a lost optimistic-concurrency retry on a shared
    // aggregate row, not a broken deletion. Going terminal on the first one
    // strands a half-erased account behind the write fence with its
    // subscription still billing, so retry a bounded number of times first.
    // Counted rather than classified on purpose: Convex does not expose a
    // stable, documented discriminator for an exhausted OCC retry, and a
    // counter is correct whatever the cause.
    const attempts = (row.batchAttempts ?? 0) + 1;
    if (attempts < MAX_BATCH_ATTEMPTS) {
      await ctx.db.patch(row._id, {
        batchAttempts: attempts,
        lastError: "ERASE_BATCH_RETRY",
        // Advance past the stamp this call matched on, the same guarantee
        // advanceErase makes. A bare Date.now() can land in the same
        // millisecond, leaving the row matchable by another in-flight action
        // holding the identical snapshot, which would burn a second attempt
        // for one failure.
        updatedAt: Math.max(Date.now(), row.updatedAt) + 1,
      });
      await ctx.scheduler.runAfter(
        batchRetryDelayMs(attempts),
        internal.accountDeletion.batches.advanceEraseSafely,
        { deletionId: row._id },
      );
      return "retrying";
    }

    await ctx.db.patch(row._id, {
      status: "failed",
      batchAttempts: attempts,
      lastError: "ERASE_BATCH_FAILED",
      updatedAt: Date.now(),
    });
    return "failed";
  },
});

/**
 * Finish email-keyed cleanup for a deletion that ran without verified proof.
 *
 * A `user.deleted` webhook arrives after Clerk has already destroyed the
 * subject, so `beginErase` has no address to attribute waitlist, contact-form
 * or invitee-email-keyed rows with, and every later entry point skips the Clerk
 * lookup once a deletion row exists. Those rows would otherwise survive
 * forever with no command able to remove them.
 *
 * The email is an argument for the same reason the Clerk subject is an argument
 * to `eraseConfirmedUser`: a human confirms it out of band first. Do not pass a
 * cached profile address — that is precisely the proof this engine refuses.
 *
 * Idempotent and budgeted. Both steppers re-query their own leftovers, so
 * re-running is safe and rows already erased are simply not found; it
 * reschedules itself until both report done.
 */
export const completeEmailKeyedErasure = internalMutation({
  args: { userId: v.string(), verifiedEmail: v.string() },
  returns: v.object({
    status: v.union(v.literal("done"), v.literal("continuing"), v.literal("missing")),
    writes: v.number(),
  }),
  handler: async (ctx, args): Promise<{
    status: "done" | "continuing" | "missing";
    writes: number;
  }> => {
    const email = normalizeVerifiedEmail(args.verifiedEmail);
    if (!email) throw new ConvexError("VERIFIED_EMAIL_REQUIRED");

    const row = await ctx.db
      .query("accountDeletions")
      .withIndex("by_userId", (q) => q.eq("userId", args.userId.trim()))
      .unique();
    if (!row) return { status: "missing" as const, writes: 0 };

    if (row.verifiedEmail !== email) {
      await ctx.db.patch(row._id, { verifiedEmail: email });
    }
    const withProof = await ctx.db.get(row._id);
    if (!withProof) return { status: "missing" as const, writes: 0 };

    // Grants first: collectGrantIds only sweeps by_inviteeEmail once the row
    // carries a verified address, so this is the pass that was skipped.
    const grants = await eraseGrants(ctx, withProof, ERASE_WRITE_BUDGET);
    const remaining = ERASE_WRITE_BUDGET - grants.writes;
    const keyed = remaining > 0
      ? await eraseEmailKeyed(ctx, withProof, remaining)
      : { writes: 0, done: false };

    const writes = grants.writes + keyed.writes;
    const done = grants.done && keyed.done;
    // Delete the Resend contact the broadcast waves created (#12311) unless
    // the external step already recorded a receipt. Keep verifiedEmail on the
    // deletion row until deleteResendContactForErasure succeeds so the action
    // reads it by deletionId without putting plaintext email into
    // _scheduled_functions args; recordResendContactDeleted scrubs it on
    // complete rows (and markExternalComplete scrubs it on pending rows).
    if (done && withProof.resendContactDeletedAt === undefined) {
      await ctx.scheduler.runAfter(0,
        internal.accountDeletion.sideEffects.deleteResendContactForErasure,
        { deletionId: row._id, attempt: 0 },
      );
    } else if (done && withProof.status === "complete") {
      await ctx.db.patch(row._id, { verifiedEmail: undefined });
    }
    if (!done) {
      await ctx.scheduler.runAfter(
        0,
        internal.accountDeletion.batches.completeEmailKeyedErasure,
        { userId: args.userId, verifiedEmail: email },
      );
    }
    return { status: done ? "done" as const : "continuing" as const, writes };
  },
});

/**
 * Erase a waitlist-only person: someone who signed up for the waitlist or wrote
 * to us but has no account. Deletes their waitlist, contact-form, pending
 * invite and referral rows by address, strips the address from pending/failed
 * batch broadcast chunks, then deletes their Resend contact (#12311).
 *
 * Same proof rule as `completeEmailKeyedErasure`: a human confirms out of band
 * that the requester controls the address. An address that belongs to an
 * account is refused; erase the account with `erase:eraseConfirmedUser`.
 * Idempotent; reschedules itself until the rows are gone.
 */
export const eraseWaitlistEmail = internalMutation({
  args: { verifiedEmail: v.string(), chunkScrub: v.optional(chunkScrubStateValidator) },
  returns: v.object({
    status: v.union(v.literal("done"), v.literal("continuing"), v.literal("has_account")),
    writes: v.number(),
  }),
  handler: async (ctx, args): Promise<{
    status: "done" | "continuing" | "has_account";
    writes: number;
  }> => {
    const email = normalizeVerifiedEmail(args.verifiedEmail);
    if (!email) throw new ConvexError("VERIFIED_EMAIL_REQUIRED");
    const account = await ctx.db
      .query("users")
      .withIndex("by_normalizedEmail", (q) => q.eq("normalizedEmail", email))
      .first();
    if (account) return { status: "has_account" as const, writes: 0 };

    // A Business owner can invite an address that never signs up. A grant
    // another account accepted is that account's seat (same rule as eraseGrants).
    const invites = await ctx.db
      .query("businessProGrants")
      .withIndex("by_inviteeEmail", (q) => q.eq("inviteeEmail", email))
      .filter((q) => q.eq(q.field("inviteeUserId"), undefined))
      .take(ERASE_WRITE_BUDGET);
    for (const invite of invites) await ctx.db.delete(invite._id);
    let remaining = ERASE_WRITE_BUDGET - invites.length;
    const keyed = remaining > 0
      ? await eraseEmailKeyedRows(ctx, {
        email,
        userId: undefined,
        // Random per-erasure tombstone rather than unsalted sha256(email) so
        // referral credits cannot be reversed against a leaked email list.
        refereeTombstone: tombstoneUserId(randomTombstoneHex()),
      }, remaining)
      : { writes: 0, done: false };
    remaining -= keyed.writes;

    // A stopped or failed registration wave keeps its recipients in
    // pending/failed chunks; strip this address from them. This runs only
    // after the registration rows are gone: the runner reads registrations in
    // the same mutation that inserts a chunk, so no later chunk can pick the
    // address up again. The traversal state rides in this mutation's own
    // continuation args (a Convex cursor encodes an index position, not an
    // address).
    let chunkScrub: { status: ChunkScrubState["status"]; cursor: string | null } =
      args.chunkScrub ?? { status: "pending", cursor: null };
    const scrubbed = keyed.done && remaining > 0
      ? await scrubMatchingBatchBroadcastChunks(
        ctx,
        (r) => r.normalizedEmail === email,
        { ...chunkScrub, persisted: args.chunkScrub !== undefined },
        async (next) => { chunkScrub = next; },
        remaining,
      )
      : { writes: 0, done: false };
    if (scrubbed.done) chunkScrub = { status: "done", cursor: null };

    const writes = invites.length + scrubbed.writes + keyed.writes;
    const done = invites.length < ERASE_WRITE_BUDGET && scrubbed.done && keyed.done;
    if (!done) {
      await ctx.scheduler.runAfter(0,
        internal.accountDeletion.batches.eraseWaitlistEmail, { verifiedEmail: email, chunkScrub });
      return { status: "continuing" as const, writes };
    }
    const queueId = await ctx.db.insert("pendingResendContactDeletes", {
      normalizedEmail: email,
      source: "waitlist_erasure",
      createdAt: Date.now(),
    });
    await ctx.scheduler.runAfter(0,
      internal.accountDeletion.sideEffects.deleteResendContactForErasure,
      { queueId, attempt: 0 },
    );
    return { status: "done" as const, writes };
  },
});

/** How many stalled deletions one sweeper tick will re-arm. */
const REAP_STALLED_LIMIT = 20;

/**
 * Bounded recovery for deletions whose scheduled continuation was dropped.
 *
 * Without this, the `by_status_updatedAt` index had no reader and the only way
 * back from a lost continuation was the deleting user happening to click again,
 * or support running the runbook — while the account sat write-fenced, already
 * anonymized, with its subscription still billing. Mirrors the existing
 * company-monitoring stalled-purge reaper.
 *
 * Safe to re-run: `scheduleEraseContinuation` only acts on `pending` rows, and
 * every stepper re-queries its own leftovers, so a duplicate wake is a no-op
 * rather than a second erase. The staleness bound is the same one `beginErase`
 * uses, so a live retry backoff is never doubled.
 */
export const reapStalledDeletions = internalMutation({
  args: {},
  returns: v.object({ rearmed: v.number() }),
  handler: async (ctx): Promise<{ rearmed: number }> => {
    const cutoff = Date.now() - PENDING_STALE_AFTER_MS;
    const stalled = await ctx.db
      .query("accountDeletions")
      .withIndex("by_status_updatedAt", (q) =>
        q.eq("status", "pending").lt("updatedAt", cutoff),
      )
      .take(REAP_STALLED_LIMIT);

    for (const row of stalled) {
      // Bump first so the next tick does not re-arm the same row while this
      // continuation is still starting.
      await ctx.db.patch(row._id, { updatedAt: Date.now() });
      const rearmed = await ctx.db.get(row._id);
      if (rearmed) await scheduleEraseContinuation(ctx, rearmed);
    }

    if (stalled.length > 0) {
      // sentry-coverage-ok: structured console.error is forwarded by Convex.
      // Re-arming is the recovery, but a deletion that stalled at all is an
      // operator signal — silence here is how the original gap stayed invisible.
      console.error(JSON.stringify({
        breadcrumb: "account_deletion_stalled_rearmed",
        count: stalled.length,
        deletionIds: stalled.map((row) => row._id),
      }));
    }
    return { rearmed: stalled.length };
  },
});

export const advanceEraseSafely = internalAction({
  args: { deletionId: v.id("accountDeletions") },
  handler: async (ctx, args): Promise<void> => {
    // The snapshot read is inside the try with everything else: a throw here
    // (a transient Convex failure, an exhausted OCC retry, a stale internal.*
    // reference after a deploy) used to escape the handler, recording no
    // failure and scheduling nothing. The row then sat at `pending` looking
    // like a healthy in-progress deletion, with the write fence on and the
    // Clerk login still live, and beginErase's early return made re-running
    // the operator command a no-op.
    let snapshot: BatchSnapshot | null = null;
    try {
      snapshot = await ctx.runQuery(internal.accountDeletion.batches.getBatchSnapshot, args);
      if (!snapshot) return;
      await ctx.runMutation(internal.accountDeletion.batches.advanceErase, args);
    } catch (err) {
      if (!snapshot) {
        // The snapshot read itself failed, so there is no cursor to match on
        // and markBatchFailed would be unsafe. Leave the row untouched and let
        // the staleness re-arm in beginErase recover it.
        console.error(JSON.stringify({
          breadcrumb: "account_deletion_batch_snapshot_failed",
          deletionId: args.deletionId,
          error: err instanceof Error ? err.message : String(err),
        }));
        return;
      }
      // sentry-coverage-ok: persist the failure for the status UI and the
      // bounded retry ladder. The failed mutation rolls back all batch writes
      // before this separate transaction records the attempt.
      const outcome = await ctx.runMutation(internal.accountDeletion.batches.markBatchFailed, {
        ...args, ...snapshot,
      });
      if (outcome === "failed") {
        console.error(JSON.stringify({
          breadcrumb: "account_deletion_batch_failed",
          deletionId: args.deletionId,
          step: snapshot.step,
          error: err instanceof Error ? err.message : String(err),
        }));
      }
    }
  },
});

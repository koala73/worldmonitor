import { assertAccountWritable } from "./accountDeletion/guard";
import { ConvexError, v } from "convex/values";
import type { Doc } from "./_generated/dataModel";
import {
  internalQuery,
  type MutationCtx,
  type QueryCtx,
  mutation,
  query,
} from "./_generated/server";
import { readEntitlementTier, touchShard } from "./followedCountries";
import { userIdToShard } from "./lib/shards";
import {
  FREE_TIER_BEAT_LIMIT,
  PAID_BEAT_LIMIT,
  normalizeBeatId,
  type BeatId,
} from "../shared/beats";

// ---------------------------------------------------------------------------
// Followed Horizontal Beats (free = 1 beat, Pro = all 6 beats)
// Stored in `followedBeats` (one doc per user). Writes serialize on the same
// pre-seeded `followedCountriesShards` row as the country follows. Kept in its
// own module so the entitlement crosswalk can classify these tier gates as
// `limits.followed_beats` rather than followed countries.
// ---------------------------------------------------------------------------

function normalizeUniqueBeats(raw: readonly string[]): BeatId[] {
  const seen = new Set<BeatId>();
  const out: BeatId[] = [];
  for (const item of raw) {
    const id = normalizeBeatId(item);
    if (id && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

async function readUserBeatRows(
  ctx: QueryCtx | MutationCtx,
  userId: string,
): Promise<{ rows: Doc<"followedBeats">[]; beats: BeatId[] }> {
  const rows = await ctx.db
    .query("followedBeats")
    .withIndex("by_userId", (q) => q.eq("userId", userId))
    .collect();
  rows.sort((a, b) => a._creationTime - b._creationTime);
  const combined: string[] = [];
  for (const row of rows) {
    for (const b of row.beats) combined.push(b);
  }
  return { rows, beats: normalizeUniqueBeats(combined) };
}

async function persistUserBeats(
  ctx: MutationCtx,
  userId: string,
  rows: Doc<"followedBeats">[],
  beats: BeatId[],
): Promise<void> {
  const now = Date.now();
  if (beats.length === 0) {
    for (const row of rows) {
      await ctx.db.delete(row._id);
    }
    return;
  }
  const primary = rows[0];
  if (primary) {
    await ctx.db.patch(primary._id, { beats, updatedAt: now });
    for (let i = 1; i < rows.length; i++) {
      const extra = rows[i];
      if (extra) await ctx.db.delete(extra._id);
    }
  } else {
    await ctx.db.insert("followedBeats", {
      userId,
      beats,
      updatedAt: now,
    });
  }
}

export const listBeats = query({
  args: {},
  handler: async (ctx): Promise<BeatId[]> => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity?.subject) return [];
    const { beats } = await readUserBeatRows(ctx, identity.subject);
    return beats;
  },
});

export const getFollowedBeatsForUser = internalQuery({
  args: { userId: v.string() },
  handler: async (ctx, args): Promise<BeatId[]> => {
    const { beats } = await readUserBeatRows(ctx, args.userId);
    return beats;
  },
});

const BEATS_PAGE_MAX_ITEMS = 500;

/** Paginated scan of all followedBeats rows for `/relay/enabled-rules` enrichment. */
export const listAllFollowedBeats = internalQuery({
  args: {
    cursor: v.union(v.string(), v.null()),
    numItems: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const numItems = Math.max(1, Math.min(BEATS_PAGE_MAX_ITEMS, Math.floor(args.numItems ?? BEATS_PAGE_MAX_ITEMS)));
    const result = await ctx.db
      .query("followedBeats")
      .paginate({ cursor: args.cursor, numItems });
    return {
      page: result.page.map((row) => ({
        userId: row.userId,
        beats: normalizeUniqueBeats(row.beats),
      })),
      continueCursor: result.continueCursor,
      isDone: result.isDone,
    };
  },
});

/**
 * Return shape for `addBeat`. A free-tier caller at the cap gets
 * `{ok:false, reason:'FREE_CAP'}` returned rather than thrown, for the same
 * reason as `FollowMutationResult`: Convex Cloud's auto-Sentry forwards
 * intentional `ConvexError` throws to our DSN as noise.
 */
export type AddBeatResult =
  | { ok: true; beats: BeatId[]; count: number }
  | { ok: false; reason: "FREE_CAP"; currentCount: number; limit: number };

async function hasActiveDigestTrial(
  ctx: MutationCtx,
  userId: string,
): Promise<boolean> {
  const trial = await ctx.db
    .query("digestTrials")
    .withIndex("by_userId", (q) => q.eq("userId", userId))
    .first();
  return trial !== null && trial.endsAt > Date.now();
}

export const addBeat = mutation({
  args: { beat: v.string() },
  handler: async (ctx, args): Promise<AddBeatResult> => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity?.subject) {
      throw new ConvexError({ kind: "UNAUTHENTICATED" });
    }
    const userId = identity.subject;
    await assertAccountWritable(ctx, userId);

    const beatId = normalizeBeatId(args.beat);
    if (!beatId) {
      throw new ConvexError({ kind: "INVALID_INPUT" });
    }

    const tier = await readEntitlementTier(ctx, userId);
    const limit =
      tier >= 1 || (await hasActiveDigestTrial(ctx, userId))
        ? PAID_BEAT_LIMIT
        : FREE_TIER_BEAT_LIMIT;
    // Serialize concurrent first-time beat writes for this user against the
    // pre-seeded shard row (same OCC pattern as followCountry).
    const shard = await ctx.db
      .query("followedCountriesShards")
      .withIndex("by_shard", (q) => q.eq("shardId", userIdToShard(userId)))
      .first();
    const { rows, beats } = await readUserBeatRows(ctx, userId);

    if (beats.includes(beatId)) {
      if (rows.length > 1) {
        await persistUserBeats(ctx, userId, rows, beats);
      }
      return { ok: true, beats, count: beats.length };
    }

    if (beats.length >= limit) {
      return { ok: false, reason: "FREE_CAP", currentCount: beats.length, limit };
    }

    const next = [...beats, beatId];
    await persistUserBeats(ctx, userId, rows, next);
    if (shard) await touchShard(ctx, shard);
    return { ok: true, beats: next, count: next.length };
  },
});

export const removeBeat = mutation({
  args: { beat: v.string() },
  handler: async (
    ctx,
    args,
  ): Promise<{ ok: true; beats: BeatId[]; count: number }> => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity?.subject) {
      throw new ConvexError({ kind: "UNAUTHENTICATED" });
    }
    const userId = identity.subject;
    await assertAccountWritable(ctx, userId);

    const beatId = normalizeBeatId(args.beat);
    if (!beatId) {
      throw new ConvexError({ kind: "INVALID_INPUT" });
    }

    const { rows, beats } = await readUserBeatRows(ctx, userId);
    const next = beats.filter((b) => b !== beatId);
    await persistUserBeats(ctx, userId, rows, next);
    return { ok: true, beats: next, count: next.length };
  },
});

export const mergeAnonymousBeats = mutation({
  args: { beats: v.array(v.string()) },
  handler: async (
    ctx,
    args,
  ): Promise<{ kept: number; dropped: number; beats: BeatId[] }> => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity?.subject) {
      throw new ConvexError({ kind: "UNAUTHENTICATED" });
    }
    const userId = identity.subject;
    await assertAccountWritable(ctx, userId);

    const incoming = normalizeUniqueBeats(args.beats.slice(0, PAID_BEAT_LIMIT * 2));
    if (incoming.length === 0) {
      const { beats } = await readUserBeatRows(ctx, userId);
      return { kept: 0, dropped: 0, beats };
    }

    const tier = await readEntitlementTier(ctx, userId);
    const limit =
      tier >= 1 || (await hasActiveDigestTrial(ctx, userId))
        ? PAID_BEAT_LIMIT
        : FREE_TIER_BEAT_LIMIT;
    const shard = await ctx.db
      .query("followedCountriesShards")
      .withIndex("by_shard", (q) => q.eq("shardId", userIdToShard(userId)))
      .first();
    const { rows, beats: existing } = await readUserBeatRows(ctx, userId);

    const merged = [...existing];
    let kept = 0;
    let dropped = 0;
    for (const beat of incoming) {
      if (merged.includes(beat)) continue;
      if (merged.length < limit) {
        merged.push(beat);
        kept += 1;
      } else {
        dropped += 1;
      }
    }

    if (kept > 0 || rows.length > 1) {
      await persistUserBeats(ctx, userId, rows, merged);
      if (shard) await touchShard(ctx, shard);
    }
    return { kept, dropped, beats: merged };
  },
});

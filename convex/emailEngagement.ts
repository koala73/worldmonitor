/**
 * Per-user open and click capture for brief, alert and quiet-hours digest
 * emails (#11506).
 *
 * The Railway workers tag each send with `wm_uid` (the user id) and `wm_kind`
 * (brief | alert | digest) through scripts/lib/resend-send.cjs, and only when
 * the email carries the footer notice with a working opt-out link. Resend
 * echoes the send's tags on email.opened / email.clicked webhooks, so the
 * webhook maps an event to a user without an email_id lookup table.
 *
 * Opting out goes through the signed one-click link (list "tracking" in
 * lib/emailUnsubscribe.ts). It writes an emailEngagementOptOuts row; after
 * that the webhook stores nothing for the user, including for emails already
 * in their inbox, and /relay/channels stops handing the workers a tracking
 * link, so their sends go out untagged and without the notice.
 *
 * Resend's click tracking is a per-domain setting, so links in an opted-out
 * user's email are still rewritten; what the opt-out stops is our record.
 */

import { v } from "convex/values";
import { internalMutation, internalQuery, type MutationCtx, type QueryCtx } from "./_generated/server";
import { isAccountDeleting } from "./accountDeletion/guard";

export const ENGAGEMENT_EVENT_TYPES = ["email.opened", "email.clicked"] as const;
export type EngagementEventType = (typeof ENGAGEMENT_EVENT_TYPES)[number];
export const ENGAGEMENT_KINDS = ["brief", "alert", "digest"] as const;
export type EngagementKind = (typeof ENGAGEMENT_KINDS)[number];

export const ENGAGEMENT_UID_TAG = "wm_uid";
export const ENGAGEMENT_KIND_TAG = "wm_kind";

export function isEngagementEventType(value: unknown): value is EngagementEventType {
  return typeof value === "string" && (ENGAGEMENT_EVENT_TYPES as readonly string[]).includes(value);
}

function isEngagementKind(value: unknown): value is EngagementKind {
  return typeof value === "string" && (ENGAGEMENT_KINDS as readonly string[]).includes(value);
}

/**
 * Webhooks document `tags` as a key-value object; the send request and the
 * retrieve-email response use `[{ name, value }]`. Accept either.
 */
export function readEngagementTags(
  tags: unknown,
): { userId: string; kind: EngagementKind } | null {
  let map: Record<string, unknown> | null = null;
  if (Array.isArray(tags)) {
    map = {};
    for (const tag of tags) {
      if (tag && typeof tag === "object" && typeof (tag as { name?: unknown }).name === "string") {
        map[(tag as { name: string }).name] = (tag as { value?: unknown }).value;
      }
    }
  } else if (tags && typeof tags === "object") {
    map = tags as Record<string, unknown>;
  }
  if (!map) return null;
  const userId = map[ENGAGEMENT_UID_TAG];
  const kind = map[ENGAGEMENT_KIND_TAG];
  if (typeof userId !== "string" || !userId || !isEngagementKind(kind)) return null;
  return { userId, kind };
}

async function isOptedOut(ctx: QueryCtx | MutationCtx, userId: string): Promise<boolean> {
  const row = await ctx.db
    .query("emailEngagementOptOuts")
    .withIndex("by_userId", (q) => q.eq("userId", userId))
    .first();
  return row !== null;
}

export async function optOutOfEngagementTracking(ctx: MutationCtx, userId: string): Promise<boolean> {
  if (await isOptedOut(ctx, userId)) return false;
  await ctx.db.insert("emailEngagementOptOuts", { userId, optedOutAt: Date.now() });
  return true;
}

export const isEngagementTrackingOff = internalQuery({
  args: { userId: v.string() },
  handler: async (ctx, args): Promise<boolean> => isOptedOut(ctx, args.userId),
});

/**
 * Record one open or click. Idempotent on the svix-id. The webhook lets a
 * throw here become a 5xx so Resend retries, as the broadcast path does.
 */
export const recordEmailEngagement = internalMutation({
  args: {
    webhookEventId: v.string(),
    userId: v.string(),
    kind: v.union(v.literal("brief"), v.literal("alert"), v.literal("digest")),
    eventType: v.union(v.literal("email.opened"), v.literal("email.clicked")),
    emailMessageId: v.optional(v.string()),
    occurredAt: v.number(),
  },
  handler: async (ctx, args) => {
    if (await isOptedOut(ctx, args.userId)) return { inserted: false, reason: "opted_out" as const };
    if (await isAccountDeleting(ctx, args.userId)) return { inserted: false, reason: "account_deleting" as const };
    const existing = await ctx.db
      .query("emailEngagementEvents")
      .withIndex("by_webhookEventId", (q) => q.eq("webhookEventId", args.webhookEventId))
      .first();
    if (existing) return { inserted: false, reason: "duplicate" as const };
    await ctx.db.insert("emailEngagementEvents", args);
    return { inserted: true, reason: "ok" as const };
  },
});

// Resend echoes a send's tags on email.opened / email.clicked webhooks, which
// is how an event maps to a user.

import { v } from "convex/values";
import { internalMutation } from "./_generated/server";
import { isAccountDeleting } from "./accountDeletion/guard";

const ENGAGEMENT_EVENT_TYPES = ["email.opened", "email.clicked"] as const;
type EngagementEventType = (typeof ENGAGEMENT_EVENT_TYPES)[number];
const ENGAGEMENT_KINDS = ["brief", "alert", "digest", "checkout_recovery", "lifecycle", "discovery_drop"] as const;
type EngagementKind = (typeof ENGAGEMENT_KINDS)[number];

const ENGAGEMENT_UID_TAG = "wm_uid";
const ENGAGEMENT_KIND_TAG = "wm_kind";
const BROADCAST_WAVE_ID_TAG = "wave_id";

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
export function normalizeResendTags(tags: unknown): Record<string, unknown> | null {
  if (Array.isArray(tags)) {
    const map: Record<string, unknown> = {};
    for (const tag of tags) {
      if (tag && typeof tag === "object" && typeof (tag as { name?: unknown }).name === "string") {
        map[(tag as { name: string }).name] = (tag as { value?: unknown }).value;
      }
    }
    return map;
  }
  if (tags && typeof tags === "object") {
    return tags as Record<string, unknown>;
  }
  return null;
}

export function readBroadcastWaveIdTag(tags: unknown): string | null {
  const map = normalizeResendTags(tags);
  if (!map) return null;
  const waveId = map[BROADCAST_WAVE_ID_TAG];
  return typeof waveId === "string" && waveId.trim().length > 0 ? waveId.trim() : null;
}

export function readEngagementTags(
  tags: unknown,
): { userId: string; kind: EngagementKind } | null {
  const map = normalizeResendTags(tags);
  if (!map) return null;
  const userId = map[ENGAGEMENT_UID_TAG];
  const kind = map[ENGAGEMENT_KIND_TAG];
  if (typeof userId !== "string" || !userId || !isEngagementKind(kind)) return null;
  return { userId, kind };
}

export const recordEmailEngagement = internalMutation({
  args: {
    webhookEventId: v.string(),
    userId: v.string(),
    kind: v.union(...ENGAGEMENT_KINDS.map((kind) => v.literal(kind))),
    eventType: v.union(...ENGAGEMENT_EVENT_TYPES.map((type) => v.literal(type))),
    emailMessageId: v.optional(v.string()),
    occurredAt: v.number(),
  },
  handler: async (ctx, args) => {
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

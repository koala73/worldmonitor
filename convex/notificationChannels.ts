import { assertAccountWritable } from "./accountDeletion/guard";
import { ConvexError, v, type Infer } from "convex/values";
import {
  internalAction,
  internalMutation,
  internalQuery,
  type MutationCtx,
  type QueryCtx,
  query,
} from "./_generated/server";
import { internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import { channelTypeValidator } from "./constants";
import { requireVerifiedAccountEmail, lookupVerifiedAccountEmail } from "./lib/notificationEmail";
import { deliveryResultValidator, isDeliveryError } from "./lib/notificationDelivery";
import { sendResendEmail } from "./lib/resendEmail";
import { EMAIL_RED, emailButton, emailCard, emailFactRow, emailFacts, emailFrame, emailHeading, emailParagraph, escapeEmailHtml } from "../shared/email-frame";
import { assertAlertCapabilities, loadAlertCapabilities } from "./lib/alertCapabilities";

type ChannelType = Infer<typeof channelTypeValidator>;

// Versioned queue: old Railway relays only poll wm:events:queue and ignore
// welcomeId. Keeping connection-scoped events on a new queue means they wait
// safely until the backward-compatible consumer deploys, regardless of
// Convex/Railway deployment order.
const WELCOME_QUEUE_KEY = "wm:events:queue:welcome-v2";
const WELCOME_FETCH_TIMEOUT_MS = 5_000;
const WELCOME_USER_AGENT = "worldmonitor-convex/1.0";
const WELCOME_DEDUP_TTL_SECONDS = 24 * 60 * 60;
const WELCOME_RETRY_DELAYS_MS = [
  10_000,
  30_000,
  2 * 60_000,
  10 * 60_000,
  30 * 60_000,
] as const;
const ENQUEUE_WELCOME_SCRIPT = [
  "local queue_type = redis.call('TYPE', KEYS[2]).ok",
  "if queue_type ~= 'none' and queue_type ~= 'list' then",
  "  return -1",
  "end",
  "local claimed = redis.call('SET', KEYS[1], '1', 'NX', 'EX', ARGV[2])",
  "if claimed then",
  "  local pushed = redis.pcall('LPUSH', KEYS[2], ARGV[1])",
  "  if type(pushed) == 'table' and pushed.err then",
  "    redis.call('DEL', KEYS[1])",
  "    return -2",
  "  end",
  "  return pushed",
  "end",
  "return 0",
].join("\n");

/**
 * Channel creation is gated by the caller's alert-ladder capabilities
 * (#4273): free accounts hold the free channel set (web push + email), and
 * every other channel type throws ALERT_CHANNEL_UPGRADE_REQUIRED with an
 * upgrade hint — enforced at the Convex write boundary so callers cannot
 * bypass the edge API gate. The old binary PRO_REQUIRED gate survives only
 * as the Telegram pairing flow's reason string, which is a bot-facing
 * contract.
 */
async function hasChannelCapability(
  ctx: MutationCtx,
  userId: string,
  channelType: string,
): Promise<boolean> {
  return (await loadAlertCapabilities(ctx, userId)).channels.has(channelType);
}

async function assertChannelCapability(
  ctx: MutationCtx,
  userId: string,
  channelType: string,
): Promise<void> {
  const caps = await loadAlertCapabilities(ctx, userId);
  assertAlertCapabilities(caps, { channels: [channelType] });
}

/**
 * Queue a first-connect welcome outside the relay HTTP request lifecycle.
 *
 * The mutation that creates the channel schedules this action in the same
 * Convex transaction as the channel insert. A Vercel-to-Convex timeout can
 * therefore hide the mutation response without losing the welcome event.
 */
export const queueChannelWelcome = internalAction({
  args: {
    userId: v.string(),
    channelType: channelTypeValidator,
    welcomeId: v.string(),
    attempt: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const attempt = Math.max(0, Math.floor(args.attempt ?? 0));
    const retryDelay = WELCOME_RETRY_DELAYS_MS[attempt];
    // Schedule the successor before the external side effect. If this action
    // crashes or the Upstash response is ambiguous, the durable successor
    // retries. Atomic Redis dedupe makes that retry safe after a committed
    // LPUSH whose response was lost.
    const retryId = retryDelay === undefined
      ? null
      : await ctx.scheduler.runAfter(
          retryDelay,
          (internal as any).notificationChannels.queueChannelWelcome,
          {
            userId: args.userId,
            channelType: args.channelType,
            welcomeId: args.welcomeId,
            attempt: attempt + 1,
          },
        );
    const message = JSON.stringify({
      eventType: "channel_welcome",
      userId: args.userId,
      channelType: args.channelType,
      welcomeId: args.welcomeId,
    });
    try {
      const channels = await ctx.runQuery(
        (internal as any).notificationChannels.getChannelsByUserId,
        { userId: args.userId },
      );
      const currentChannel = channels.find(
        (channel: { _id: unknown; channelType: string }) =>
          channel.channelType === args.channelType,
      );
      if (String(currentChannel?._id ?? "") !== args.welcomeId) {
        if (retryId) await ctx.scheduler.cancel(retryId);
        return { queued: false, stale: true };
      }
      const url = process.env.UPSTASH_REDIS_REST_URL;
      const token = process.env.UPSTASH_REDIS_REST_TOKEN;
      if (!url || !token) {
        throw new Error("queueChannelWelcome: Upstash credentials missing");
      }
      // The inserted channel document ID identifies this connection. A later
      // delete/reconnect receives a new ID and a new welcome, while retries
      // from this connection share one claim.
      const dedupKey = `wm:channel-welcome:${args.welcomeId}`;
      const response = await fetch(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "User-Agent": WELCOME_USER_AGENT,
          "Content-Type": "application/json",
        },
        body: JSON.stringify([
          "EVAL",
          ENQUEUE_WELCOME_SCRIPT,
          2,
          dedupKey,
          WELCOME_QUEUE_KEY,
          message,
          WELCOME_DEDUP_TTL_SECONDS,
        ]),
        signal: AbortSignal.timeout(WELCOME_FETCH_TIMEOUT_MS),
      });
      const payload = await response.json().catch(() => null) as {
        result?: unknown;
        error?: string;
      } | null;
      if (
        !response.ok ||
        payload?.error ||
        typeof payload?.result !== "number" ||
        payload.result < 0
      ) {
        throw new Error(
          `queueChannelWelcome: atomic enqueue failed with HTTP ${response.status}`,
        );
      }
      if (retryId) await ctx.scheduler.cancel(retryId);
      return {
        queued: payload.result > 0,
        duplicate: payload.result === 0,
      };
    } catch (error) {
      if (!retryId) throw error;
      console.warn(
        `[notificationChannels] queueChannelWelcome attempt ${attempt + 1} failed; retry scheduled`,
        error instanceof Error ? error.message : String(error),
      );
      return { queued: false, retryScheduled: true };
    }
  },
});

export const getChannelsByUserId = internalQuery({
  args: { userId: v.string() },
  handler: (ctx, args) => readChannelsForDelivery(ctx, args.userId),
});

async function readChannelsForDelivery(ctx: Pick<QueryCtx, "db">, userId: string) {
  const channels = await ctx.db
    .query("notificationChannels")
    .withIndex("by_user", (q) => q.eq("userId", userId))
    .collect();
  return channels.map(channel => (channel.channelType === "email" && channel.emailOwnership !== "verified_account")
      || (channel.channelType === "telegram" && channel.telegramOwnership !== "verified_callback")
      ? { ...channel, verified: false, ...(channel.verified ? { ownershipMissing: true } : {}) } : channel);
}

export const beginChannelDeliveries = internalMutation({
  args: { userId: v.string(), channelTypes: v.array(channelTypeValidator) },
  handler: async (ctx, { userId, channelTypes }) => {
    const channels = await readChannelsForDelivery(ctx, userId);
    const selected = new Set(channelTypes);
    for (const channel of channels) {
      if (!channel.verified || !selected.has(channel.channelType)
        || !["webhook", "slack", "discord", "teams", "notion", "web_push"].includes(channel.channelType)) continue;
      // An unfinished attempt may have succeeded. It cannot extend a known failure streak.
      const deliveryFailure = !channel.deliveryAttempt || channel.deliveryAttempt.pending
        ? undefined : channel.deliveryFailure;
      const deliveryAttempt = { sequence: (channel.deliveryAttempt?.sequence ?? 0) + 1, pending: true };
      await ctx.db.patch(channel._id, { deliveryAttempt, deliveryFailure });
      channel.deliveryAttempt = deliveryAttempt;
      channel.deliveryFailure = deliveryFailure;
    }
    return channels;
  },
});

export const setChannelForUser = internalMutation({
  args: {
    userId: v.string(),
    channelType: channelTypeValidator,
    chatId: v.optional(v.string()),
    webhookEnvelope: v.optional(v.string()),
    email: v.optional(v.string()),
    webhookLabel: v.optional(v.string()),
    // Encrypted signing-secret envelope, generated by the gateway for each
    // webhook registration. Never accepted from a browser.
    webhookSecret: v.optional(v.string()),
    scheduleWelcome: v.optional(v.boolean()),
    // Internal-only: derived by the relay HTTP handler from Clerk, never the body.
    verifiedAccountEmail: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    await assertAccountWritable(ctx, args.userId);
    const { userId, channelType, webhookEnvelope, email, webhookLabel } = args;
    // #4273: every branch below gates on the caller's alert-ladder channel
    // set (free = web push + email), replacing the old email-only PRO gate.
    await assertChannelCapability(ctx, userId, channelType);
    const existing = await ctx.db
      .query("notificationChannels")
      .withIndex("by_user_channel", (q) =>
        q.eq("userId", userId).eq("channelType", channelType),
      )
      .unique();
    const isNew = !existing;
    let channelId = existing ? String(existing._id) : "";
    const now = Date.now();
    if (channelType === "telegram") {
      throw new ConvexError("telegram channel must be linked through bot pairing");
    } else if (channelType === "slack") {
      if (!webhookEnvelope) throw new ConvexError("webhookEnvelope required for slack channel");
      const doc = { userId, channelType: "slack" as const, webhookEnvelope, verified: true, linkedAt: now };
      if (existing) { await ctx.db.replace(existing._id, doc); } else { channelId = String(await ctx.db.insert("notificationChannels", doc)); }
    } else if (channelType === "email") {
      const recipient = requireVerifiedAccountEmail(email, args.verifiedAccountEmail);
      const doc = { userId, channelType: "email" as const, email: recipient, emailOwnership: "verified_account" as const, verified: true, linkedAt: now };
      if (existing) { await ctx.db.replace(existing._id, doc); } else { channelId = String(await ctx.db.insert("notificationChannels", doc)); }
    } else if (channelType === "webhook") {
      if (!webhookEnvelope) throw new ConvexError("webhookEnvelope required for webhook channel");
      const doc = { userId, channelType: "webhook" as const, webhookEnvelope, verified: true, linkedAt: now, webhookLabel, webhookSecret: args.webhookSecret };
      if (existing) { await ctx.db.replace(existing._id, doc); } else { channelId = String(await ctx.db.insert("notificationChannels", doc)); }
    } else if (channelType === "teams") {
      if (!webhookEnvelope) throw new ConvexError("webhookEnvelope required for teams channel");
      const doc = { userId, channelType: "teams" as const, webhookEnvelope, verified: true, linkedAt: now };
      if (existing) { await ctx.db.replace(existing._id, doc); } else { channelId = String(await ctx.db.insert("notificationChannels", doc)); }
    } else if (channelType === "notion") {
      throw new ConvexError("notion channel must be set via set-notion-oauth");
    } else {
      throw new ConvexError("discord channel must be set via set-discord-oauth");
    }
    if (isNew && args.scheduleWelcome === true) {
      await ctx.scheduler.runAfter(
        0,
        (internal as any).notificationChannels.queueChannelWelcome,
        { userId, channelType, welcomeId: channelId, attempt: 0 },
      );
    }
    return { isNew };
  },
});

// Web Push (Phase 6). Stored as its own internal mutation because the
// payload shape is incompatible with setChannelForUser (three required
// identity fields, no chatId/webhookEnvelope/email). Replaces any
// prior subscription for this user — one subscription per user until
// per-device fan-out is needed.
//
// Cross-account dedupe: the browser's PushSubscription is bound to
// the origin, NOT to the Clerk session. If user A subscribes on
// device X, signs out, then user B signs in on the same device X
// and subscribes, the browser hands out the SAME endpoint. Without
// this dedupe, both users' rows carry the same endpoint — meaning
// every alert the relay fans out to user A would also deliver to
// user B on that shared device, and vice versa. That's a cross-
// account privacy leak.
//
// Delete other users' rows for this endpoint to transfer
// ownership of the subscription to the current caller.
// The previous user will need to re-subscribe on that device if
// they sign in again.
export const setWebPushChannelForUser = internalMutation({
  args: {
    userId: v.string(),
    endpoint: v.string(),
    p256dh: v.string(),
    auth: v.string(),
    userAgent: v.optional(v.string()),
    scheduleWelcome: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    await assertAccountWritable(ctx, args.userId);
    // Step 1: find the current user's row before cross-account endpoint
    // cleanup. A retry with the same endpoint must remain a re-link rather
    // than deleting its own row and appearing to be a first connection.
    const existing = await ctx.db
      .query("notificationChannels")
      .withIndex("by_user_channel", (q) =>
        q.eq("userId", args.userId).eq("channelType", "web_push"),
      )
      .unique();

    // Step 2: legacy data can have multiple prior owners of this endpoint.
    const subscriptions = await ctx.db
      .query("notificationChannels")
      .withIndex("by_endpoint", (q) => q.eq("endpoint", args.endpoint))
      .collect();
    for (const row of subscriptions) {
      if (
        row.channelType === "web_push" &&
        row.endpoint === args.endpoint &&
        row.userId !== args.userId
      ) {
        await ctx.db.delete(row._id);
      }
    }

    // Step 3: upsert the current-user row by (userId, channelType).
    const isNew = !existing;
    const doc = {
      userId: args.userId,
      channelType: "web_push" as const,
      endpoint: args.endpoint,
      p256dh: args.p256dh,
      auth: args.auth,
      verified: true,
      linkedAt: Date.now(),
      userAgent: args.userAgent,
    };
    let channelId: string;
    if (existing) {
      await ctx.db.replace(existing._id, doc);
      channelId = String(existing._id);
    } else {
      channelId = String(await ctx.db.insert("notificationChannels", doc));
    }
    if (isNew && args.scheduleWelcome === true) {
      await ctx.scheduler.runAfter(
        0,
        (internal as any).notificationChannels.queueChannelWelcome,
        {
          userId: args.userId,
          channelType: "web_push",
          welcomeId: channelId,
          attempt: 0,
        },
      );
    }
    return { isNew };
  },
});

export const setSlackOAuthChannelForUser = internalMutation({
  args: {
    userId: v.string(),
    webhookEnvelope: v.string(),
    slackChannelName: v.optional(v.string()),
    slackTeamName: v.optional(v.string()),
    slackConfigurationUrl: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    await assertAccountWritable(ctx, args.userId);
    // Layer-2 ladder gate (#4273): the OAuth start endpoints already deny
    // free callers, but channel creation must not depend on an edge gate
    // alone — and an entitlement that lapsed mid-OAuth-flow ends here.
    await assertChannelCapability(ctx, args.userId, "slack");
    const existing = await ctx.db
      .query("notificationChannels")
      .withIndex("by_user_channel", (q) =>
        q.eq("userId", args.userId).eq("channelType", "slack"),
      )
      .unique();
    const isNew = !existing;
    const doc = {
      userId: args.userId,
      channelType: "slack" as const,
      webhookEnvelope: args.webhookEnvelope,
      verified: true,
      linkedAt: Date.now(),
      slackChannelName: args.slackChannelName,
      slackTeamName: args.slackTeamName,
      slackConfigurationUrl: args.slackConfigurationUrl,
    };
    if (existing) {
      await ctx.db.replace(existing._id, doc);
    } else {
      await ctx.db.insert("notificationChannels", doc);
    }
    return { isNew };
  },
});

export const setDiscordOAuthChannelForUser = internalMutation({
  args: {
    userId: v.string(),
    webhookEnvelope: v.string(),
    discordGuildId: v.optional(v.string()),
    discordChannelId: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    await assertAccountWritable(ctx, args.userId);
    // Layer-2 ladder gate (#4273) — see setSlackOAuthChannelForUser.
    await assertChannelCapability(ctx, args.userId, "discord");
    const existing = await ctx.db
      .query("notificationChannels")
      .withIndex("by_user_channel", (q) =>
        q.eq("userId", args.userId).eq("channelType", "discord"),
      )
      .unique();
    const isNew = !existing;
    const doc = {
      userId: args.userId,
      channelType: "discord" as const,
      webhookEnvelope: args.webhookEnvelope,
      verified: true,
      linkedAt: Date.now(),
      discordGuildId: args.discordGuildId,
      discordChannelId: args.discordChannelId,
    };
    if (existing) {
      await ctx.db.replace(existing._id, doc);
    } else {
      await ctx.db.insert("notificationChannels", doc);
    }
    return { isNew };
  },
});

const notionTargetTypeValidator = v.union(v.literal("page"), v.literal("data_source"));
const notionWriteModeValidator = v.union(v.literal("create_page"), v.literal("update_latest_brief"));

export const setNotionOAuthChannelForUser = internalMutation({
  args: {
    userId: v.string(),
    tokenEnvelope: v.string(),
    refreshTokenEnvelope: v.optional(v.string()),
    tokenExpiresAt: v.optional(v.number()),
    notionWorkspaceName: v.optional(v.string()),
    notionWorkspaceId: v.optional(v.string()),
    notionBotId: v.optional(v.string()),
    notionTargetId: v.optional(v.string()),
    notionTargetType: v.optional(notionTargetTypeValidator),
    notionTargetTitle: v.optional(v.string()),
    notionTitleProperty: v.optional(v.string()),
    scheduleWelcome: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    await assertAccountWritable(ctx, args.userId);
    await assertChannelCapability(ctx, args.userId, "notion");
    const existing = await ctx.db
      .query("notificationChannels")
      .withIndex("by_user_channel", (q) =>
        q.eq("userId", args.userId).eq("channelType", "notion"),
      )
      .unique();
    const isNew = !existing;
    const prev = existing && existing.channelType === "notion" ? existing : null;
    const sameWorkspace = Boolean(
      prev &&
      args.notionWorkspaceId &&
      prev.notionWorkspaceId &&
      prev.notionWorkspaceId === args.notionWorkspaceId,
    );
    const keepPrevTarget = sameWorkspace && !args.notionTargetId && Boolean(prev?.notionTargetId);
    const effectiveTargetId = keepPrevTarget ? prev?.notionTargetId : args.notionTargetId;
    const sameEffectiveTarget = sameWorkspace && Boolean(prev?.notionTargetId) && prev?.notionTargetId === effectiveTargetId;
    const nextTargetGeneration = sameEffectiveTarget
      ? (prev?.notionTargetGeneration ?? 1)
      : effectiveTargetId
        ? (prev?.notionTargetGeneration ?? 0) + 1
        : undefined;
    const doc = {
      userId: args.userId,
      channelType: "notion" as const,
      tokenEnvelope: args.tokenEnvelope,
      refreshTokenEnvelope: args.refreshTokenEnvelope,
      tokenExpiresAt: args.tokenExpiresAt,
      verified: true,
      linkedAt: Date.now(),
      notionWorkspaceName: args.notionWorkspaceName,
      notionWorkspaceId: args.notionWorkspaceId,
      notionBotId: args.notionBotId,
      notionTargetId: effectiveTargetId,
      notionTargetType: keepPrevTarget ? prev?.notionTargetType : args.notionTargetType,
      notionTargetTitle: keepPrevTarget ? prev?.notionTargetTitle : args.notionTargetTitle,
      notionTitleProperty: keepPrevTarget ? prev?.notionTitleProperty : args.notionTitleProperty,
      notionWriteMode: prev?.notionWriteMode ?? ("create_page" as const),
      notionLatestBriefPageId: sameEffectiveTarget ? prev?.notionLatestBriefPageId : undefined,
      notionTargetGeneration: nextTargetGeneration,
    };
    let channelId: string;
    if (existing) {
      await ctx.db.replace(existing._id, doc);
      channelId = String(existing._id);
    } else {
      channelId = String(await ctx.db.insert("notificationChannels", doc));
    }
    const hasTarget = Boolean(doc.notionTargetId);
    if (isNew && hasTarget && args.scheduleWelcome === true) {
      await ctx.scheduler.runAfter(
        0,
        internal.notificationChannels.queueChannelWelcome,
        { userId: args.userId, channelType: "notion", welcomeId: channelId, attempt: 0 },
      );
    }
    return { isNew, hasTarget };
  },
});

export const updateNotionConfigForUser = internalMutation({
  args: {
    userId: v.string(),
    expectedLinkedAt: v.optional(v.number()),
    notionTargetId: v.string(),
    notionTargetType: notionTargetTypeValidator,
    notionTargetTitle: v.optional(v.string()),
    notionTitleProperty: v.optional(v.string()),
    notionWriteMode: notionWriteModeValidator,
  },
  handler: async (ctx, args) => {
    await assertAccountWritable(ctx, args.userId);
    await assertChannelCapability(ctx, args.userId, "notion");
    const existing = await ctx.db
      .query("notificationChannels")
      .withIndex("by_user_channel", (q) =>
        q.eq("userId", args.userId).eq("channelType", "notion"),
      )
      .unique();
    if (!existing || existing.channelType !== "notion") {
      throw new ConvexError("NOTION_NOT_CONNECTED");
    }
    if (args.expectedLinkedAt !== undefined && existing.linkedAt !== args.expectedLinkedAt) {
      throw new ConvexError("NOTION_CONNECTION_CHANGED");
    }
    const targetChanged = existing.notionTargetId !== args.notionTargetId;
    const modeChanged = existing.notionWriteMode !== args.notionWriteMode;
    await ctx.db.patch(existing._id, {
      notionTargetId: args.notionTargetId,
      notionTargetType: args.notionTargetType,
      notionTargetTitle: args.notionTargetTitle,
      notionTitleProperty: args.notionTargetType === "data_source" ? args.notionTitleProperty : undefined,
      notionWriteMode: args.notionWriteMode,
      ...(targetChanged ? {
        notionLatestBriefPageId: undefined,
        notionTargetGeneration: (existing.notionTargetGeneration ?? 0) + 1,
      } : {
        ...(existing.notionTargetGeneration === undefined ? { notionTargetGeneration: 1 } : {}),
      }),
      ...((targetChanged || modeChanged) ? {
        // Supersede any in-flight delivery reservation when destination or write mode
        // changes without reusing a sequence number so an old failure cannot disable it.
        deliveryAttempt: { sequence: (existing.deliveryAttempt?.sequence ?? 0) + 1, pending: false },
      } : {}),
      verified: true,
      deliveryFailure: undefined,
    });
    return { ok: true, targetChanged };
  },
});

// Called by delivery workers (and target-list token refresh) to persist rotated
// OAuth tokens or the latest-brief page ID. Ungated on Pro like
// recordDeliveryResult so an in-flight delivery state update never breaks.
export const updateNotionDeliveryStateForUser = internalMutation({
  args: {
    userId: v.string(),
    expectedLinkedAt: v.number(),
    expectedTargetId: v.optional(v.string()),
    expectedTargetGeneration: v.optional(v.number()),
    expectedTokenEnvelope: v.optional(v.string()),
    tokenEnvelope: v.optional(v.string()),
    refreshTokenEnvelope: v.optional(v.string()),
    tokenExpiresAt: v.optional(v.number()),
    notionLatestBriefPageId: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const existing = await ctx.db
      .query("notificationChannels")
      .withIndex("by_user_channel", (q) =>
        q.eq("userId", args.userId).eq("channelType", "notion"),
      )
      .unique();
    if (!existing || existing.channelType !== "notion" || existing.linkedAt !== args.expectedLinkedAt) {
      return { updated: false };
    }
    const patch: Record<string, unknown> = {};
    const wantsTokenWrite = args.tokenEnvelope !== undefined
      || args.refreshTokenEnvelope !== undefined
      || args.tokenExpiresAt !== undefined;
    if (wantsTokenWrite) {
      const tokenFencedOk = args.expectedTokenEnvelope === undefined
        || existing.tokenEnvelope === args.expectedTokenEnvelope;
      if (tokenFencedOk) {
        if (args.tokenEnvelope !== undefined) patch.tokenEnvelope = args.tokenEnvelope;
        if (args.refreshTokenEnvelope !== undefined) patch.refreshTokenEnvelope = args.refreshTokenEnvelope;
        if (args.tokenExpiresAt !== undefined) patch.tokenExpiresAt = args.tokenExpiresAt;
      }
    }
    // Guard page-ID updates against concurrent destination changes (including A -> B -> A)
    // so an older delivery cannot overwrite a newer destination generation's page pointer.
    if (args.notionLatestBriefPageId !== undefined) {
      const targetMatches = Boolean(args.expectedTargetId && existing.notionTargetId === args.expectedTargetId);
      const genMatches = existing.notionTargetGeneration === undefined
        ? (args.expectedTargetGeneration === undefined || args.expectedTargetGeneration === 0)
        : args.expectedTargetGeneration === existing.notionTargetGeneration;
      if (targetMatches && genMatches) {
        patch.notionLatestBriefPageId = args.notionLatestBriefPageId;
      }
    }
    if (Object.keys(patch).length === 0) {
      return { updated: false };
    }
    await ctx.db.patch(existing._id, patch);
    return { updated: true };
  },
});

// Shared by the relay-facing `*ForUser` mutations and the identity-scoped
// internal twins below. Deletion/deactivation are de-escalation: never gate
// on Pro (#8430).
async function deleteChannelRow(
  ctx: MutationCtx,
  userId: string,
  channelType: ChannelType,
): Promise<void> {
  const existing = await ctx.db
    .query("notificationChannels")
    .withIndex("by_user_channel", (q) =>
      q.eq("userId", userId).eq("channelType", channelType),
    )
    .unique();
  if (!existing) return;
  await ctx.db.delete(existing._id);
  const rules = await ctx.db
    .query("alertRules")
    .withIndex("by_user", (q) => q.eq("userId", userId))
    .collect();
  for (const rule of rules) {
    const filtered = rule.channels.filter((c) => c !== channelType);
    if (filtered.length !== rule.channels.length) {
      await ctx.db.patch(rule._id, { channels: filtered });
    }
  }
}

// `link` names the link a send failed on. A user who relinked since then has a
// different one, and the failure says nothing about it.
async function deactivateChannelRow(
  ctx: MutationCtx,
  userId: string,
  channelType: ChannelType,
  link: { channelId?: string; linkedAt?: number } = {},
): Promise<void> {
  const existing = await ctx.db
    .query("notificationChannels")
    .withIndex("by_user_channel", (q) =>
      q.eq("userId", userId).eq("channelType", channelType),
    )
    .unique();
  if (!existing) return;
  if (link.channelId !== undefined && link.channelId !== String(existing._id)) return;
  if (link.linkedAt !== undefined && link.linkedAt !== existing.linkedAt) return;
  await ctx.db.patch(existing._id, { verified: false });
}

// Production delete path. The dashboard reaches this via the shared-secret
// `/relay/notification-channels` action `delete-channel` (convex/http.ts).
export const deleteChannelForUser = internalMutation({
  args: { userId: v.string(), channelType: channelTypeValidator },
  handler: async (ctx, args) => {
    await deleteChannelRow(ctx, args.userId, args.channelType);
  },
});

export const createPairingTokenForUser = internalMutation({
  args: { userId: v.string(), variant: v.optional(v.string()) },
  handler: async (ctx, args) => {
    await assertAccountWritable(ctx, args.userId);
    const { userId, variant } = args;
    const existing = await ctx.db
      .query("telegramPairingTokens")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .collect();
    for (const t of existing) {
      if (!t.used) await ctx.db.patch(t._id, { used: true });
    }
    const bytes = new Uint8Array(32);
    crypto.getRandomValues(bytes);
    const token = btoa(String.fromCharCode(...bytes))
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
    const expiresAt = Date.now() + 15 * 60 * 1000;
    await ctx.db.insert("telegramPairingTokens", { userId, token, expiresAt, used: false, variant });
    return { token, expiresAt };
  },
});

export function redactChannelForSettings(channel: Doc<"notificationChannels">) {
  if (channel.channelType === "webhook") {
    const { webhookSecret, webhookEnvelope: _webhookEnvelope, ...safeChannel } = channel;
    return { ...safeChannel, webhookSigned: Boolean(webhookSecret) };
  }
  if (channel.channelType === "notion") {
    const {
      tokenEnvelope: _tokenEnvelope,
      refreshTokenEnvelope: _refreshTokenEnvelope,
      tokenExpiresAt: _tokenExpiresAt,
      ...safeChannel
    } = channel;
    return safeChannel;
  }
  if ("webhookEnvelope" in channel) {
    const { webhookEnvelope: _webhookEnvelope, ...safeChannel } = channel;
    return safeChannel;
  }
  return channel;
}

export const getChannels = query({
  args: {},
  handler: async (ctx) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) return [];
    const channels = await readChannelsForDelivery(ctx, identity.subject);
    return channels.map(redactChannelForSettings);
  },
});

// INTERNAL ONLY. Production writes go through api/notification-channels.ts ->
// /relay/notification-channels -> setChannelForUser, which is where the
// webhook SSRF check, Slack envelope encryption, email ownership proof and
// the per-user write limit live. As a public mutation this was a second,
// unguarded write path for webhook/slack envelopes (dead code: no client
// called it). Kept as an identity-scoped internal, like deleteChannel below,
// so deploy-key callers and the Sentry probe filters still resolve the name.
export const setChannel = internalMutation({
  args: {
    channelType: channelTypeValidator,
    chatId: v.optional(v.string()),
    webhookEnvelope: v.optional(v.string()),
    email: v.optional(v.string()),
    webhookLabel: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new ConvexError("UNAUTHENTICATED");
    const userId = identity.subject;
    await assertAccountWritable(ctx, userId);
    await assertChannelCapability(ctx, userId, args.channelType);

    const existing = await ctx.db
      .query("notificationChannels")
      .withIndex("by_user_channel", (q) =>
        q.eq("userId", userId).eq("channelType", args.channelType),
      )
      .unique();

    const now = Date.now();

    if (args.channelType === "telegram") {
      throw new ConvexError("telegram channel must be linked through bot pairing");
    } else if (args.channelType === "slack") {
      if (!args.webhookEnvelope) throw new ConvexError("webhookEnvelope required for slack channel");
      const doc = { userId, channelType: "slack" as const, webhookEnvelope: args.webhookEnvelope, verified: true, linkedAt: now };
      if (existing) {
        await ctx.db.replace(existing._id, doc);
      } else {
        await ctx.db.insert("notificationChannels", doc);
      }
    } else if (args.channelType === "email") {
      const email = requireVerifiedAccountEmail(args.email, identity.emailVerified === true ? identity.email : undefined);
      const doc = { userId, channelType: "email" as const, email, emailOwnership: "verified_account" as const, verified: true, linkedAt: now };
      if (existing) {
        await ctx.db.replace(existing._id, doc);
      } else {
        await ctx.db.insert("notificationChannels", doc);
      }
    } else if (args.channelType === "webhook") {
      if (!args.webhookEnvelope) throw new ConvexError("webhookEnvelope required for webhook channel");
      const doc = { userId, channelType: "webhook" as const, webhookEnvelope: args.webhookEnvelope, verified: true, linkedAt: now, webhookLabel: args.webhookLabel };
      if (existing) {
        await ctx.db.replace(existing._id, doc);
      } else {
        await ctx.db.insert("notificationChannels", doc);
      }
    } else if (args.channelType === "teams") {
      if (!args.webhookEnvelope) throw new ConvexError("webhookEnvelope required for teams channel");
      const doc = { userId, channelType: "teams" as const, webhookEnvelope: args.webhookEnvelope, verified: true, linkedAt: now };
      if (existing) {
        await ctx.db.replace(existing._id, doc);
      } else {
        await ctx.db.insert("notificationChannels", doc);
      }
    } else if (args.channelType === "notion") {
      throw new ConvexError("notion channel must be set via set-notion-oauth");
    } else {
      throw new ConvexError("discord channel must be set via set-discord-oauth");
    }
  },
});

// Called by the notification relay via /relay/deactivate HTTP action
// when Telegram returns 403 or Slack returns 404/410. Ungated by design —
// delivery-side deactivation must work after Pro lapses (see #8430).
// channelId and linkedAt are optional because the relay deploys separately.
export const deactivateChannelForUser = internalMutation({
  args: {
    userId: v.string(),
    channelType: channelTypeValidator,
    channelId: v.optional(v.string()),
    linkedAt: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    await deactivateChannelRow(ctx, args.userId, args.channelType, args);
  },
});

export const recordDeliveryResult = internalMutation({
  args: { results: v.array(v.object({ userId: v.string(), channelType: channelTypeValidator, delivery: deliveryResultValidator })) },
  handler: async (ctx, { results }) => {
    if (results.length > 100) throw new Error("DELIVERY_BATCH_TOO_LARGE");
    for (const result of results) await applyDeliveryResult(ctx, result);
  },
});

async function applyDeliveryResult(ctx: MutationCtx, { userId, channelType, delivery }: {
  userId: string; channelType: ChannelType; delivery: Infer<typeof deliveryResultValidator>;
}) {
  if (delivery.error !== null && !isDeliveryError(delivery.error)) throw new Error("INVALID_DELIVERY_ERROR");
  const channel = await ctx.db.query("notificationChannels")
    .withIndex("by_user_channel", q => q.eq("userId", userId).eq("channelType", channelType)).unique();
  if (!channel?.verified || String(channel._id) !== delivery.channelId || channel.linkedAt !== delivery.linkedAt) return;
  const attempt = channel.deliveryAttempt;
  if (!attempt?.pending || delivery.sequence !== attempt.sequence) return;
  const deliveryAttempt = { ...attempt, pending: false };
  if (delivery.error === null) {
    await ctx.db.patch(channel._id, { deliveryAttempt, deliveryFailure: undefined });
    return;
  }
  const now = Date.now();
  const failure = {
    count: (channel.deliveryFailure?.count ?? 0) + 1,
    firstFailedAt: channel.deliveryFailure?.firstFailedAt ?? now,
    lastError: delivery.error,
  };
  const terminal = /^HTTP (401|403|404|410)$/.test(delivery.error);
  const disable = terminal || (failure.count >= 10 && now - failure.firstFailedAt >= 24 * 60 * 60 * 1000);
  await ctx.db.patch(channel._id, {
    deliveryAttempt,
    deliveryFailure: { ...failure, ...(disable ? { disabledAt: now } : {}) },
    ...(disable ? { verified: false } : {}),
  });
  if (disable) {
    await ctx.scheduler.runAfter(0, internal.notificationChannels.sendDisabledChannelNotice, {
      userId, channelType, firstFailedAt: failure.firstFailedAt, error: failure.lastError,
      noticeId: `${channel._id}-${channel.linkedAt}-${now}`,
    });
    console.log(JSON.stringify({ metric: "notification_channel_disabled", count: 1, channelType, errorClass: failure.lastError }));
  }
}

const NOTIFICATION_SETTINGS_URL = "https://www.worldmonitor.app/dashboard?settings=notifications";

const CHANNEL_LABELS: Record<ChannelType, string> = {
  telegram: "Telegram", email: "Email", slack: "Slack", discord: "Discord",
  teams: "Microsoft Teams", notion: "Notion", webhook: "Webhook", web_push: "Browser Push",
};

/**
 * The channel-disabled notice: subject, plain text and HTML. Exported for tests.
 *
 * A push service answering 404/410 means the browser ended the subscription
 * (site data cleared, permission revoked, or the browser expired it). The
 * settings page cannot repair that row, so that case gets its own copy.
 */
export function disabledChannelNotice(args: { channelType: ChannelType; error: string; firstFailedAt: number }): { subject: string; text: string; html: string } {
  const started = new Date(args.firstFailedAt).toISOString();
  const label = CHANNEL_LABELS[args.channelType] ?? args.channelType;
  const expiredPush = args.channelType === "web_push" && /^HTTP (404|410)$/.test(args.error);
  const subject = expiredPush
    ? "WorldMonitor browser notifications turned off"
    : "WorldMonitor notification channel disabled";
  const headline = expiredPush
    ? "Your browser ended its notification subscription, so we stopped sending Browser Push alerts."
    : `Your ${label} notification channel was disabled after delivery failures.`;
  const action = expiredPush
    ? "Open World Monitor in the browser where you want alerts and turn on Browser Push again in notification settings."
    : "Update and save your channel to resume notifications.";
  const heading = expiredPush ? "Browser notifications turned off" : "Notification channel disabled";
  const button = expiredPush ? "Turn notifications back on" : "Fix your channel";
  const text = `${headline}\n\nChannel: ${label}\nError: ${args.error}\nFailures started: ${started}\n\n${action}\n${NOTIFICATION_SETTINGS_URL}`;
  const html = emailFrame({
    preheader: headline,
    kicker: "Alert settings",
    accent: EMAIL_RED,
    bodyHtml: `${emailHeading(heading, escapeEmailHtml(headline))}
      ${emailCard(emailFacts(emailFactRow("Channel", escapeEmailHtml(label)) + emailFactRow("Error", escapeEmailHtml(args.error)) + emailFactRow("Failing since", escapeEmailHtml(started))), { label: "Delivery failures", color: EMAIL_RED })}
      ${emailParagraph(escapeEmailHtml(action))}
      ${emailButton(NOTIFICATION_SETTINGS_URL, button)}`,
    footerNote: "You're receiving this because notifications are on for your account.",
  });
  return { subject, text, html };
}

export const sendDisabledChannelNotice = internalAction({
  args: {
    userId: v.string(), channelType: channelTypeValidator, firstFailedAt: v.number(),
    error: v.string(), noticeId: v.string(), attempt: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const attempt = args.attempt ?? 0;
    try {
      if (!isDeliveryError(args.error)) throw new Error("INVALID_DELIVERY_ERROR");
      const email = await lookupVerifiedAccountEmail(args.userId, { allowMissingUser: true });
      if (!email) return;
      const apiKey = process.env.RESEND_API_KEY;
      if (!apiKey) throw new Error("EMAIL_UNAVAILABLE");
      const { subject, text, html } = disabledChannelNotice(args);
      await sendResendEmail(ctx, {
        apiKey, from: process.env.RESEND_FROM ?? "WorldMonitor <notifications@worldmonitor.app>",
        to: email, subject,
        text, html, purpose: "transactional",
        idempotencyKey: `channel-disabled-${args.noticeId}`,
      });
    } catch {
      if (attempt >= 5) {
        throw new Error(`[notifications] Channel disable notice failed after retries (${args.channelType})`);
      }
      await ctx.scheduler.runAfter(60_000 * 2 ** attempt, internal.notificationChannels.sendDisabledChannelNotice, {
        ...args, attempt: attempt + 1,
      });
    }
  },
});

// INTERNAL ONLY — #8430. Formerly public `mutation`s with a Pro gate that
// contradicted the ungated relay path. Kept as identity-scoped internals so
// authenticated deploy-key callers and Sentry probe filters still resolve the
// historical names; production traffic uses `*ForUser` above.
export const deleteChannel = internalMutation({
  args: { channelType: channelTypeValidator },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new ConvexError("UNAUTHENTICATED");
    await deleteChannelRow(ctx, identity.subject, args.channelType);
  },
});

export const deactivateChannel = internalMutation({
  args: { channelType: channelTypeValidator },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new ConvexError("UNAUTHENTICATED");
    await deactivateChannelRow(ctx, identity.subject, args.channelType);
  },
});

// INTERNAL ONLY. The client mints pairing tokens through
// api/notification-channels.ts (create-pairing-token) -> createPairingTokenForUser.
// Same reasoning as setChannel above.
export const createPairingToken = internalMutation({
  args: { variant: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new ConvexError("UNAUTHENTICATED");
    const userId = identity.subject;
    await assertAccountWritable(ctx, userId);
    // Telegram pairing is reachable only on plans whose ladder includes the
    // telegram channel (#4273) — today every paid tier, no free plan.
    await assertChannelCapability(ctx, userId, "telegram");

    // Invalidate any existing unused tokens for this user
    const existing = await ctx.db
      .query("telegramPairingTokens")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .collect();
    for (const t of existing) {
      if (!t.used) await ctx.db.patch(t._id, { used: true });
    }

    // Generate a base64url token (43 chars from 32 random bytes)
    const bytes = new Uint8Array(32);
    crypto.getRandomValues(bytes);
    const token = btoa(String.fromCharCode(...bytes))
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");

    const expiresAt = Date.now() + 15 * 60 * 1000;

    await ctx.db.insert("telegramPairingTokens", {
      userId,
      token,
      expiresAt,
      used: false,
      variant: args.variant,
    });

    return { token, expiresAt };
  },
});

// Step 1 of Telegram pairing: `/start <token>` only records which chat asked.
// The bot then shows the account and a Confirm button, so a pairing link sent
// to someone else cannot silently bind their chat to the sender's account.
const PAIRING_PROMPT_CLAIM_TTL_MS = 15_000;

export const stagePairingToken = internalMutation({
  args: { token: v.string(), chatId: v.string() },
  handler: async (ctx, args) => {
    const record = await ctx.db
      .query("telegramPairingTokens")
      .withIndex("by_token", (q) => q.eq("token", args.token))
      .unique();

    const now = Date.now();
    if (!record) return { ok: false, reason: "NOT_FOUND" as const, userId: null };
    await assertAccountWritable(ctx, record.userId);
    if (record.used) return { ok: false, reason: "ALREADY_USED" as const, userId: null };
    if (record.expiresAt < now) return { ok: false, reason: "EXPIRED" as const, userId: null };
    if (!(await hasChannelCapability(ctx, record.userId, "telegram"))) {
      return { ok: false, reason: "PRO_REQUIRED" as const, userId: null };
    }
    const claimActive =
      record.pendingChatId === args.chatId &&
      record.promptClaimedAt !== undefined &&
      now - record.promptClaimedAt < PAIRING_PROMPT_CLAIM_TTL_MS;
    const alreadyPrompted =
      record.pendingChatId === args.chatId &&
      (record.promptSentChatId === args.chatId || claimActive);
    if (alreadyPrompted) {
      return { ok: true, reason: null, userId: record.userId, alreadyPrompted: true, claimedAt: null };
    }
    await ctx.db.patch(record._id, {
      pendingChatId: args.chatId,
      promptSentChatId: undefined,
      promptClaimedAt: now,
    });
    return { ok: true, reason: null, userId: record.userId, alreadyPrompted: false, claimedAt: now };
  },
});

export const markPairingPromptSent = internalMutation({
  args: { token: v.string(), chatId: v.string() },
  handler: async (ctx, args) => {
    const record = await ctx.db
      .query("telegramPairingTokens")
      .withIndex("by_token", (q) => q.eq("token", args.token))
      .unique();
    if (!record || record.used || record.pendingChatId !== args.chatId) return;
    if (record.promptSentChatId === args.chatId && record.promptClaimedAt === undefined) return;
    await ctx.db.patch(record._id, { promptSentChatId: args.chatId, promptClaimedAt: undefined });
  },
});

export const releasePairingPromptClaim = internalMutation({
  args: { token: v.string(), chatId: v.string(), claimedAt: v.number() },
  handler: async (ctx, args) => {
    const record = await ctx.db
      .query("telegramPairingTokens")
      .withIndex("by_token", (q) => q.eq("token", args.token))
      .unique();
    if (
      !record ||
      record.used ||
      record.pendingChatId !== args.chatId ||
      record.promptClaimedAt !== args.claimedAt
    ) {
      return;
    }
    await ctx.db.patch(record._id, { promptClaimedAt: undefined });
  },
});

// Step 2: the Confirm button. Binds only the chat that staged the token.
export const claimPairingToken = internalMutation({
  args: { token: v.string(), chatId: v.string() },
  handler: async (ctx, args) => {
    const record = await ctx.db
      .query("telegramPairingTokens")
      .withIndex("by_token", (q) => q.eq("token", args.token))
      .unique();

    if (!record) return { ok: false, reason: "NOT_FOUND" as const };
    await assertAccountWritable(ctx, record.userId);
    if (record.used) return { ok: false, reason: "ALREADY_USED" as const };
    if (record.expiresAt < Date.now()) return { ok: false, reason: "EXPIRED" as const };
    if (record.pendingChatId !== args.chatId) return { ok: false, reason: "NOT_CONFIRMED" as const };
    if (!(await hasChannelCapability(ctx, record.userId, "telegram"))) {
      return { ok: false, reason: "PRO_REQUIRED" as const };
    }

    // Mark token used
    await ctx.db.patch(record._id, { used: true });

    // Upsert telegram channel for this user
    const existing = await ctx.db
      .query("notificationChannels")
      .withIndex("by_user_channel", (q) =>
        q.eq("userId", record.userId).eq("channelType", "telegram"),
      )
      .unique();

    const doc = {
      userId: record.userId,
      channelType: "telegram" as const,
      chatId: args.chatId,
      verified: true,
      telegramOwnership: "verified_callback" as const,
      linkedAt: Date.now(),
    };

    if (existing) {
      await ctx.db.replace(existing._id, doc);
    } else {
      await ctx.db.insert("notificationChannels", doc);
    }

    // On first-time pairing only, add 'telegram' to the alert rule so alerts
    // are delivered immediately without requiring a manual rule edit.
    // Skip on re-pair (existing channel) to preserve any intentional per-rule
    // customization the user may have made (e.g. removed Telegram from a variant).
    // If the token carries a variant, scope the update to that variant's rule only.
    // Fall back to all rules when variant is absent (backward compat for old tokens).
    if (!existing) {
      const rules = await (record.variant
        ? ctx.db
            .query("alertRules")
            .withIndex("by_user_variant", (q) =>
              q.eq("userId", record.userId).eq("variant", record.variant as string),
            )
            .collect()
        : ctx.db
            .query("alertRules")
            .withIndex("by_user", (q) => q.eq("userId", record.userId))
            .collect());
      for (const rule of rules) {
        if (!rule.channels.includes("telegram")) {
          await ctx.db.patch(rule._id, { channels: [...rule.channels, "telegram"] });
        }
      }
    }

    return { ok: true, reason: null };
  },
});

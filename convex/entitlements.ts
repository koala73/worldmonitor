/**
 * Entitlement queries.
 *
 *   - getEntitlementsForUser (public query): for frontend ConvexClient subscription.
 *     Derives the subject from Convex auth and returns free-tier defaults when
 *     unauthenticated.
 *   - getEntitlementsByUserId (internal query): for the gateway ConvexHttpClient
 *     cache-miss fallback. Trusted server-to-server call with no auth gap.
 *   - getDeliveryEntitlement (internal query): for the notification relay.
 */

import type { QueryCtx } from "./_generated/server";
import { query, internalQuery, internalMutation } from "./_generated/server";
import { internal } from "./_generated/api";
import { v } from "convex/values";
import { getFeaturesForPlan, rowFeatures } from "./lib/entitlements";
import { resolveUserId } from "./lib/auth";
import { liveAccountBlockForUser, resolveAiRoutingPolicy } from "./lib/enterpriseAccounts";
import { pausesRealtime } from "./digestTrials";
import { resolveAlertCapabilities, type AlertCapabilityFeatures } from "../shared/alert-capabilities";
import { findEmailSuppression, isSuppressionReasonBlocked } from "./emailSuppressions";
import { lacksOwnershipProof } from "./lib/notificationDelivery";

const FREE_TIER_DEFAULTS = {
  planKey: "free" as const,
  features: getFeaturesForPlan("free"),
  validUntil: 0,
};

/** Shared handler logic for both public and internal queries. */
async function getEntitlementsHandler(
  ctx: QueryCtx,
  userId: string,
) {
  const entitlement = await ctx.db
    .query("entitlements")
    .withIndex("by_userId", (q) => q.eq("userId", userId))
    .first();

  if (!entitlement) {
    return FREE_TIER_DEFAULTS;
  }

  // Expired entitlements fall back to free tier (Pitfall 7 from research)
  if (entitlement.validUntil < Date.now()) {
    return FREE_TIER_DEFAULTS;
  }

  // Read-time merge with the canonical product catalog so feature flags added
  // to PRODUCT_CATALOG since the row was last written by the Dodo webhook
  // are surfaced immediately — no need to wait for the next subscription
  // event to rewrite the row. Stored row's `features` win on conflict
  // (preserves any per-user overrides). New fields the row lacks (e.g.
  // `mcpAccess` post-plan-2026-05-10-001 U10) inherit the catalog default
  // for the user's plan.
  // `planLimits` is nested, so the shared helper merges it independently.
  const mergedFeatures = rowFeatures(entitlement, Date.now());
  return {
    planKey: entitlement.planKey,
    features: mergedFeatures,
    validUntil: entitlement.validUntil,
  };
}

// Convex re-runs this query when any document it read changes. Read only the
// caller's row for the channel, and rules only when that row is legacy.
async function needsChannelReconnect(ctx: QueryCtx, userId: string, channelType: "telegram" | "email") {
  const channel = await ctx.db.query("notificationChannels")
    .withIndex("by_user_channel", q => q.eq("userId", userId).eq("channelType", channelType))
    .first();
  if (!channel?.verified || !lacksOwnershipProof(channel)) return false;
  let named = false;
  for await (const rule of ctx.db.query("alertRules").withIndex("by_user", q => q.eq("userId", userId))) {
    if (rule.enabled && rule.channels.includes(channelType)) {
      named = true;
      break;
    }
  }
  if (!named) return false;
  if (channel.channelType !== "email") return true;
  return !await emailBlockedAfterRelink(ctx, userId, channel.email);
}

async function emailBlockedAfterRelink(ctx: QueryCtx, userId: string, legacyAddress: string | undefined) {
  const user = await ctx.db.query("users").withIndex("by_userId", q => q.eq("userId", userId)).first();
  if (user?.alertsEmailOptOut === true) return true;
  // Relinking stores the account email, which may differ from the legacy address.
  const address = user?.email?.trim() || legacyAddress;
  const suppression = address ? await findEmailSuppression(ctx, address) : null;
  return isSuppressionReasonBlocked(suppression?.reason, "transactional");
}

async function withReconnectPrompts<T extends { features: AlertCapabilityFeatures }>(
  ctx: QueryCtx,
  userId: string,
  snapshot: T,
) {
  const channels = resolveAlertCapabilities(snapshot.features).channels;
  const telegram = channels.has("telegram") && await needsChannelReconnect(ctx, userId, "telegram");
  const email = channels.has("email") && await needsChannelReconnect(ctx, userId, "email");
  return {
    ...snapshot,
    ...(telegram ? { telegramReconnectRequired: true as const } : {}),
    ...(email ? { emailReconnectRequired: true as const } : {}),
  };
}

/**
 * Public query: returns entitlements for the authenticated user.
 *
 * Derives the caller from server-side auth identity. Unauthenticated
 * callers get free-tier defaults instead of arbitrary cross-user reads.
 */
export const getEntitlementsForUser = query({
  args: {},
  handler: async (ctx) => {
    const userId = await resolveUserId(ctx);
    if (!userId) {
      return FREE_TIER_DEFAULTS;
    }
    const base = await getEntitlementsHandler(ctx, userId);
    if ((base.features?.tier ?? 0) >= 1) {
      return withReconnectPrompts(ctx, userId, base);
    }
    const trial = await ctx.db
      .query("digestTrials")
      .withIndex("by_userId", (q) => q.eq("userId", userId))
      .first();
    const now = Date.now();
    if (trial && now < trial.endsAt) {
      return withReconnectPrompts(ctx, userId, {
        ...base,
        features: {
          ...base.features,
          alertDigestModes: ["realtime", "daily"] as const,
          aiDigestAccess: true,
          allowUnscopedDigest: true,
        },
        digestTrialStartedAt: trial.startedAt,
        digestTrialEndsAt: trial.endsAt,
        digestTrialPausedRealtime: pausesRealtime(
          trial.restoreRule,
          trial.restoreRule && trial.provisionedRuleId ? await ctx.db.get(trial.provisionedRuleId) : null,
        ),
      });
    }
    return withReconnectPrompts(ctx, userId, base);
  },
});

/**
 * Internal query: returns entitlements for a given userId.
 *
 * Used by the gateway ConvexHttpClient for cache-miss fallback.
 * Trusted server-to-server call — no auth gap.
 *
 * A member of a live Enterprise contract also gets a top-level `account`
 * block (pooled limits; convex/lib/enterpriseAccounts.ts) whichever source won
 * the entitlement recompute, e.g. a member who also holds a paid subscription.
 */
export const getEntitlementsByUserId = internalQuery({
  args: { userId: v.string() },
  handler: async (ctx, args) => {
    const entitlement = await getEntitlementsHandler(ctx, args.userId);
    const account = await liveAccountBlockForUser(ctx, args.userId, Date.now());
    if (account) return { ...entitlement, account };
    // A one-time pass grants the same entitlement as a monthly subscription.
    if (entitlement.planKey === "pro_monthly") {
      const monthly = await ctx.db.query("subscriptions")
        .withIndex("by_userId_status_currentPeriodEnd", q =>
          q.eq("userId", args.userId).eq("status", "active").gt("currentPeriodEnd", Date.now()))
        .filter(q => q.eq(q.field("planKey"), "pro_monthly"))
        .first();
      // Zero identifies a checked non-subscriber. Missing means the cache predates this check.
      return { ...entitlement, monthlySubscriptionUntil: monthly?.currentPeriodEnd ?? 0 };
    }
    return entitlement;
  },
});

/** Delivery needs trial dates (including expired trials), but no pooled account limits. */
export const getDeliveryEntitlement = internalQuery({
  args: { userId: v.string() },
  handler: async (ctx, { userId }) => {
    const [entitlement, trial] = await Promise.all([
      getEntitlementsHandler(ctx, userId),
      ctx.db.query("digestTrials").withIndex("by_userId", (q) => q.eq("userId", userId)).first(),
    ]);
    const limits = entitlement.features.planLimits;
    // Only a missing quota defaults to zero. An explicit null means unlimited.
    const { webhookDeliveriesPerDay = 0 } = limits ?? {};
    return {
      tier: entitlement.features.tier ?? 0,
      planKey: entitlement.planKey ?? "free",
      webhookSubscriptionsMax: limits?.webhookSubscriptionsMax ?? 0,
      webhookDeliveriesPerDay,
      digestTrialStartedAt: trial?.startedAt ?? null,
      digestTrialEndsAt: trial?.endsAt ?? null,
    };
  },
});

// ---------------------------------------------------------------------------
// Customer AI routing policies
// ---------------------------------------------------------------------------

// Provider names the edge understands (server/_shared/llm.ts). Kept here so a
// typo is rejected at write time instead of silently resolving to "no
// provider" at request time.
export const AI_ROUTING_PROVIDER_NAMES = [
  "anthropic",
  "openrouter",
  "openrouter-free-backup",
  "ollama",
  "generic",
] as const;

export function validateAllowedProviders(providers: string[]): string[] {
  const known = new Set<string>(AI_ROUTING_PROVIDER_NAMES);
  const out: string[] = [];
  for (const provider of providers) {
    if (!known.has(provider)) {
      throw new Error(`Unknown AI provider "${provider}". Allowed: ${AI_ROUTING_PROVIDER_NAMES.join(", ")}`);
    }
    if (!out.includes(provider)) out.push(provider);
  }
  if (out.length === 0) throw new Error("allowedProviders must name at least one provider");
  return out;
}

/**
 * Edge lookup. `null` means the user has no restriction. A per-user row
 * decides the providers; otherwise an active Enterprise membership (live or
 * ended contract) supplies the account's providers. Members also get the
 * account id and AI token limits (convex/lib/enterpriseAccounts.ts).
 */
export const getAiRoutingPolicyByUserId = internalQuery({
  args: { userId: v.string() },
  handler: async (ctx, args) => resolveAiRoutingPolicy(ctx, args.userId),
});

/**
 * Operator-only (`npx convex run entitlements:setAiRoutingPolicy`). The edge
 * caches the lookup for 60 s; the cache delete below makes a change visible
 * immediately when Upstash is reachable.
 */
export const setAiRoutingPolicy = internalMutation({
  args: {
    userId: v.string(),
    allowedProviders: v.array(v.string()),
    reason: v.string(),
  },
  handler: async (ctx, args) => {
    if (!args.userId.trim()) throw new Error("userId is required");
    if (!args.reason.trim()) throw new Error("reason is required (e.g. the contract clause)");
    const allowedProviders = validateAllowedProviders(args.allowedProviders);
    const existing = await ctx.db
      .query("aiRoutingPolicies")
      .withIndex("by_userId", (q) => q.eq("userId", args.userId))
      .first();
    const row = { userId: args.userId, allowedProviders, reason: args.reason.trim(), updatedAt: Date.now() };
    if (existing) {
      await ctx.db.replace(existing._id, row);
    } else {
      await ctx.db.insert("aiRoutingPolicies", row);
    }
    await ctx.scheduler.runAfter(0, internal.payments.cacheActions.deleteAiRoutingPolicyCache, { userId: args.userId });
    return { userId: args.userId, allowedProviders };
  },
});

export const clearAiRoutingPolicy = internalMutation({
  args: { userId: v.string() },
  handler: async (ctx, args) => {
    const rows = await ctx.db
      .query("aiRoutingPolicies")
      .withIndex("by_userId", (q) => q.eq("userId", args.userId))
      .collect();
    for (const row of rows) await ctx.db.delete(row._id);
    await ctx.scheduler.runAfter(0, internal.payments.cacheActions.deleteAiRoutingPolicyCache, { userId: args.userId });
    return { userId: args.userId, removed: rows.length };
  },
});

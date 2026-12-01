import { v } from "convex/values";
import { internal } from "../_generated/api";
import { internalMutation, internalQuery } from "../_generated/server";

const DAY_MS = 24 * 60 * 60 * 1000;
export const MCP_AUDIT_RETENTION_DAYS = 90;
export const MCP_AUDIT_PRUNE_BATCH_SIZE = 500;

/**
 * Allowlisted, read-only admin summary of an account's entitlements,
 * subscriptions, digest trial, enterprise seat membership, and email
 * suppression status. Explicitly excludes `subscriptions.rawPayload` and any
 * raw billing tokens/secrets.
 */
export const getAdminEntitlementsSummary = internalQuery({
  args: {
    userId: v.optional(v.string()),
    email: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const trimmedUserId = args.userId?.trim() || undefined;
    const normalizedEmail = args.email?.trim().toLowerCase() || undefined;
    if (!trimmedUserId && !normalizedEmail) {
      return { ok: false as const, error: "Provide userId or email" };
    }

    const user = trimmedUserId
      ? await ctx.db
          .query("users")
          .withIndex("by_userId", (q) => q.eq("userId", trimmedUserId))
          .first()
      : await ctx.db
          .query("users")
          .withIndex("by_normalizedEmail", (q) => q.eq("normalizedEmail", normalizedEmail!))
          .first();

    const resolvedUserId = user?.userId ?? trimmedUserId ?? null;
    const resolvedEmail = user?.normalizedEmail ?? normalizedEmail ?? null;

    const entitlement = resolvedUserId
      ? await ctx.db
          .query("entitlements")
          .withIndex("by_userId", (q) => q.eq("userId", resolvedUserId))
          .first()
      : null;

    const [activeSubscriptions, recentSubscriptions] = resolvedUserId
      ? await Promise.all([
          ctx.db
            .query("subscriptions")
            .withIndex("by_userId_status_currentPeriodEnd", (q) =>
              q.eq("userId", resolvedUserId).eq("status", "active"),
            )
            .order("desc")
            .take(10),
          ctx.db
            .query("subscriptions")
            .withIndex("by_userId", (q) => q.eq("userId", resolvedUserId))
            .order("desc")
            .take(11),
        ])
      : [[], []];
    const seenSubIds = new Set<string>();
    const mergedSubscriptions = [...activeSubscriptions, ...recentSubscriptions].filter((s) => {
      const id = String(s._id);
      if (seenSubIds.has(id)) return false;
      seenSubIds.add(id);
      return true;
    });
    const subscriptionsTruncated = recentSubscriptions.length > 10 || mergedSubscriptions.length > 10;
    const subscriptions = mergedSubscriptions.slice(0, 10);

    const digestTrial = resolvedUserId
      ? await ctx.db
          .query("digestTrials")
          .withIndex("by_userId", (q) => q.eq("userId", resolvedUserId))
          .first()
      : null;

    const [membersByUserId, membersByEmail] = await Promise.all([
      resolvedUserId
        ? ctx.db
            .query("enterpriseMembers")
            .withIndex("by_userId", (q) => q.eq("userId", resolvedUserId))
            .take(10)
        : Promise.resolve([]),
      resolvedEmail
        ? ctx.db
            .query("enterpriseMembers")
            .withIndex("by_email", (q) => q.eq("email", resolvedEmail))
            .take(10)
        : Promise.resolve([]),
    ]);
    const seenMemberIds = new Set<string>();
    const enterpriseMembers = [...membersByUserId, ...membersByEmail].filter((m) => {
      const id = String(m._id);
      if (seenMemberIds.has(id)) return false;
      seenMemberIds.add(id);
      return true;
    });

    const suppressions = resolvedEmail
      ? await ctx.db
          .query("emailSuppressions")
          .withIndex("by_normalized_email", (q) => q.eq("normalizedEmail", resolvedEmail))
          .take(10)
      : [];

    return {
      ok: true as const,
      found: Boolean(
        user ||
          entitlement ||
          subscriptions.length > 0 ||
          digestTrial ||
          enterpriseMembers.length > 0 ||
          suppressions.length > 0,
      ),
      user: user
        ? {
            userId: user.userId,
            normalizedEmail: user.normalizedEmail ?? null,
            firstSeenAt: user.firstSeenAt,
            lastSeenAt: user.lastSeenAt,
            timezone: user.timezone ?? null,
            country: user.country ?? null,
            uiLanguage: user.uiLanguage ?? null,
          }
        : null,
      entitlement: entitlement
        ? {
            planKey: entitlement.planKey,
            validUntil: entitlement.validUntil,
            compUntil: entitlement.compUntil ?? null,
            addonPlans: entitlement.addonPlans ?? [],
            features: entitlement.features,
          }
        : null,
      // Explicitly allowlisted fields — NEVER expose `rawPayload`.
      subscriptionsTruncated,
      subscriptions: subscriptions.map((s) => ({
        dodoSubscriptionId: s.dodoSubscriptionId,
        dodoProductId: s.dodoProductId,
        planKey: s.planKey,
        status: s.status,
        currentPeriodStart: s.currentPeriodStart,
        currentPeriodEnd: s.currentPeriodEnd,
        cancelledAt: s.cancelledAt ?? null,
        cancelScheduledAt: s.cancelScheduledAt ?? null,
        onHoldAt: s.onHoldAt ?? null,
        accessEndsAt: s.accessEndsAt ?? null,
        updatedAt: s.updatedAt,
      })),
      digestTrial: digestTrial
        ? {
            startedAt: digestTrial.startedAt,
            endsAt: digestTrial.endsAt,
            source: digestTrial.source,
          }
        : null,
      enterpriseMemberships: enterpriseMembers.map((m) => ({
        accountId: String(m.accountId),
        status: m.status,
        role: m.role,
        joinedAt: m.joinedAt ?? null,
        removedAt: m.removedAt ?? null,
      })),
      emailSuppressed: suppressions.length > 0,
      suppressionReasons: suppressions.map((s) => s.reason),
    };
  },
});

/**
 * Append-only zero-PII audit log entry for authenticated internal MCP tool calls.
 * Raw emails, userIds, and search queries are never passed here (the Edge
 * handler hashes them into keyed SHA-256 prefixes before calling this route).
 */
export const appendMcpAuditLog = internalMutation({
  args: {
    calledAt: v.number(),
    tool: v.string(),
    outcome: v.union(v.literal("ok"), v.literal("invalid_args"), v.literal("error"), v.literal("rate_limited")),
    durationMs: v.number(),
    requestId: v.string(),
    safeArgs: v.optional(v.record(v.string(), v.string())),
    errorCode: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    return await ctx.db.insert("internalMcpAuditLogs", {
      calledAt: args.calledAt,
      tool: args.tool,
      outcome: args.outcome,
      durationMs: Math.max(0, Math.round(args.durationMs)),
      requestId: args.requestId,
      safeArgs: args.safeArgs,
      errorCode: args.errorCode,
    });
  },
});

export const pruneOldMcpAuditLogs = internalMutation({
  args: { now: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const now = args.now ?? Date.now();
    const cutoff = now - MCP_AUDIT_RETENTION_DAYS * DAY_MS;
    const old = await ctx.db
      .query("internalMcpAuditLogs")
      .withIndex("by_calledAt", (q) => q.lt("calledAt", cutoff))
      .take(MCP_AUDIT_PRUNE_BATCH_SIZE);

    for (const row of old) {
      await ctx.db.delete(row._id);
    }
    const hasMore = old.length === MCP_AUDIT_PRUNE_BATCH_SIZE;
    if (hasMore) {
      await ctx.scheduler.runAfter(0, internal.admin.mcpReads.pruneOldMcpAuditLogs, { now });
    }
    return { deleted: old.length, hasMore };
  },
});

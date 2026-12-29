/**
 * Seed mutation for Dodo product-to-plan mappings.
 *
 * Reads from the canonical product catalog (convex/config/productCatalog.ts).
 * Run after creating/updating products in the Dodo dashboard.
 *
 * Usage:
 *   npx convex run payments/seedProductPlans:seedProductPlans
 *   npx convex run payments/seedProductPlans:listProductPlans
 */

import { v } from "convex/values";
import { internalMutation, query } from "../_generated/server";
import { getSeedableProducts } from "../config/productCatalog";
import {
  isBusinessPlan,
  lookupPlanKey,
  recomputeAcceptedBusinessInvitees,
  recomputeEntitlementFromAllSubs,
  revokeBusinessProGrantsForSubscription,
} from "./subscriptionHelpers";

/**
 * Upsert product-to-plan mappings from the canonical catalog.
 * Idempotent: running twice will update existing records rather than
 * creating duplicates, thanks to the by_planKey index lookup.
 */
export const seedProductPlans = internalMutation({
  args: {},
  handler: async (ctx) => {
    let created = 0;
    let updated = 0;

    for (const plan of getSeedableProducts()) {
      const existing = await ctx.db
        .query("productPlans")
        .withIndex("by_planKey", (q) => q.eq("planKey", plan.planKey))
        .first();

      if (existing) {
        await ctx.db.patch(existing._id, {
          dodoProductId: plan.dodoProductId,
          displayName: plan.displayName,
          isActive: plan.isActive,
        });
        updated++;
      } else {
        await ctx.db.insert("productPlans", {
          dodoProductId: plan.dodoProductId,
          planKey: plan.planKey,
          displayName: plan.displayName,
          isActive: plan.isActive,
        });
        created++;
      }
    }

    return { created, updated };
  },
});

/**
 * Re-resolve every subscription on one Dodo product after ops maps it.
 *
 * A webhook for an unmapped product keeps an existing subscription's stored
 * plan and gives a new one the lowest paid plan (resolvePlanKey). Renewals do
 * not resolve the plan again, so once the product is in the catalog and
 * seeded, run this to move those rows to the real plan and recompute each
 * owner's entitlement:
 *
 *   npx convex run payments/seedProductPlans:repairSubscriptionsForProduct '{"dodoProductId":"<Dodo product ID>"}'
 *
 * Throws while the product is still unmapped, so it never writes a guess.
 * Idempotent. Each call repairs one page (default 50 rows) so a large product
 * stays inside one transaction's limits; while `isDone` is false, call again
 * with `cursor: continueCursor`.
 */
export const repairSubscriptionsForProduct = internalMutation({
  args: {
    dodoProductId: v.string(),
    cursor: v.optional(v.union(v.string(), v.null())),
    numItems: v.optional(v.number()),
  },
  handler: async (ctx, { dodoProductId, cursor, numItems }) => {
    const planKey = await lookupPlanKey(ctx, dodoProductId);
    if (!planKey) {
      throw new Error(
        `[repairSubscriptionsForProduct] "${dodoProductId}" is still unmapped. ` +
          `Add it to convex/config/productCatalog.ts and re-run seedProductPlans first.`,
      );
    }
    const page = await ctx.db
      .query("subscriptions")
      .withIndex("by_dodoProductId", (q) => q.eq("dodoProductId", dodoProductId))
      .paginate({ cursor: cursor ?? null, numItems: Math.min(Math.max(1, numItems ?? 50), 200) });
    const rows = page.page;
    const now = Date.now();
    let repaired = 0;
    for (const row of rows) {
      if (row.planKey === planKey) continue;
      // A deleted account's row is billing evidence only: correct its plan,
      // but grant or recompute nothing for the erased owner.
      if (row.userId.startsWith("deleted:")) {
        await ctx.db.patch(row._id, { planKey });
        repaired++;
        continue;
      }
      // Business invitee grants follow the owner's plan, as on a plan change.
      if (isBusinessPlan(row.planKey) && !isBusinessPlan(planKey)) {
        await revokeBusinessProGrantsForSubscription(ctx, row.dodoSubscriptionId, now);
      }
      // Leave updatedAt alone: it orders webhook events, and this is not one.
      await ctx.db.patch(row._id, { planKey });
      if (isBusinessPlan(planKey)) {
        await recomputeAcceptedBusinessInvitees(ctx, row.dodoSubscriptionId, now);
      }
      await recomputeEntitlementFromAllSubs(ctx, row.userId, now);
      repaired++;
    }
    return { planKey, matched: rows.length, repaired, isDone: page.isDone, continueCursor: page.continueCursor };
  },
});

/**
 * List all active product plans, sorted by planKey.
 */
export const listProductPlans = query({
  args: {},
  handler: async (ctx) => {
    const plans = await ctx.db.query("productPlans").collect();
    return plans
      .filter((p) => p.isActive)
      .sort((a, b) => a.planKey.localeCompare(b.planKey));
  },
});

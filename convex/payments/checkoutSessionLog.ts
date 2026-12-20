/**
 * One row per Dodo checkout session we hand a buyer.
 *
 * The funnel step between "clicked upgrade" (Umami `checkout-start`) and
 * "tried to pay" (a Dodo payment row) had no durable record: Dodo creates a
 * subscription only on a payment attempt, and `/api/create-checkout` request
 * logs keep one day. Creation does not prove a form load, and
 * `sessionId` joins them to Dodo payments by `checkout_session_id`.
 *
 * Keyed by account so account deletion removes them; older rows self-prune.
 */
import { resolveProductToPlan } from "../config/productCatalog";
import { v } from "convex/values";
import { internalMutation, internalQuery, type ActionCtx } from "../_generated/server";
import { internal } from "../_generated/api";
import { isAccountDeleting } from "../accountDeletion/guard";

const DAY_MS = 24 * 60 * 60 * 1000;

export const CHECKOUT_SESSION_EVENT_RETENTION_MS = 90 * DAY_MS;

/** Deletes per insert. Bounded so one mutation cannot blow the write limit. */
export const CHECKOUT_SESSION_EVENT_PRUNE_BATCH = 50;

/** Read cap for one count; a day's sessions are two orders of magnitude below it. */
export const CHECKOUT_SESSION_COUNT_SCAN_LIMIT = 5_000;

export const recordCheckoutSessionCreated = internalMutation({
  args: {
    userId: v.string(),
    productId: v.string(),
    sessionId: v.optional(v.string()),
    checkoutChannel: v.optional(v.string()),
    attributionSource: v.optional(v.string()),
    anonymous: v.boolean(),
    occurredAt: v.number(),
  },
  handler: async (ctx, args) => {
    // A deletion that began after admission must not get a row back.
    if (await isAccountDeleting(ctx, args.userId)) return;
    if (args.sessionId) {
      const existing = await ctx.db
        .query("checkoutSessionEvents")
        .withIndex("by_sessionId", (q) => q.eq("sessionId", args.sessionId))
        .first();
      if (existing) return;
    }
    await ctx.db.insert("checkoutSessionEvents", args);
    const expired = await ctx.db
      .query("checkoutSessionEvents")
      .withIndex("by_occurredAt", (q) =>
        q.lt("occurredAt", args.occurredAt - CHECKOUT_SESSION_EVENT_RETENTION_MS),
      )
      .take(CHECKOUT_SESSION_EVENT_PRUNE_BATCH);
    for (const row of expired) await ctx.db.delete(row._id);
  },
});

/** Never fails the checkout: the buyer already has a live session to pay on. */
export async function recordCreatedCheckoutSession(
  ctx: ActionCtx,
  args: {
    userId: string;
    productId: string;
    sessionId?: string;
    checkoutChannel?: string;
    attributionSource?: string;
    anonymous: boolean;
  },
): Promise<void> {
  try {
    await ctx.runMutation(
      internal.payments.checkoutSessionLog.recordCheckoutSessionCreated,
      { ...args, occurredAt: Date.now() },
    );
  } catch (err) {
    // sentry-coverage-ok: Convex forwards this failed durable write to Sentry.
    console.error(
      `[checkout-session-log] failed to record created session user=${args.userId}: ${String(err)}`,
    );
  }
}

/**
 * Sessions created in [sinceMs, untilMs). Run with
 * `npx convex run payments/checkoutSessionLog:countCheckoutSessions '{"sinceMs":…,"untilMs":…}'`.
 */
export const countCheckoutSessions = internalQuery({
  args: { sinceMs: v.number(), untilMs: v.number() },
  handler: async (ctx, { sinceMs, untilMs }) => {
    const rows = await ctx.db
      .query("checkoutSessionEvents")
      .withIndex("by_occurredAt", (q) => q.gte("occurredAt", sinceMs).lt("occurredAt", untilMs))
      .take(CHECKOUT_SESSION_COUNT_SCAN_LIMIT);
    const signedIn = rows.filter((r) => !r.anonymous);
    // The index is chronological. Credit retries and switches to the first
    // product selected in this window, once per account.
    const accounts = new Map<string, { plan: string; attempted: boolean; paid: boolean }>();
    let attemptedSessions = 0;
    let succeededSessions = 0;
    for (const row of rows) {
      const account = accounts.get(row.userId) ?? {
        plan: resolveProductToPlan(row.productId) ?? "unknown", attempted: false, paid: false,
      };
      if (row.paymentObserved) {
        attemptedSessions++;
        account.attempted = true;
      }
      if (row.paymentObserved === "succeeded") {
        succeededSessions++;
        account.paid = true;
      }
      accounts.set(row.userId, account);
    }
    const buyers = [...accounts.values()];
    const cohort = (plan: string) => {
      const group = buyers.filter((a) => a.plan === plan);
      return {
        accounts: group.length,
        attempted: group.filter((a) => a.attempted).length,
        paid: group.filter((a) => a.paid).length,
      };
    };
    return {
      attemptedSessions,
      attemptedAccounts: buyers.filter((a) => a.attempted).length,
      succeededSessions,
      succeededAccounts: buyers.filter((a) => a.paid).length,
      proMonthly: cohort("pro_monthly"),
      proAnnual: cohort("pro_annual"),
      apiStarterMonthly: cohort("api_starter"),
      sessions: rows.length,
      accounts: accounts.size,
      signedInSessions: signedIn.length,
      signedInAccounts: new Set(signedIn.map((r) => r.userId)).size,
      truncated: rows.length === CHECKOUT_SESSION_COUNT_SCAN_LIMIT,
    };
  },
});

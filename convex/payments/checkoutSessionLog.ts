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
import { PREFERENCE_VARIANTS } from "../../shared/cloud-preferences-contract";
import { authExperiment, type AuthExperiment, welcomeExperiment, welcomeChannel, welcomeViewport, type WelcomeExperiment } from "../lib/welcomeExperiment";
import { resolveProductToPlan } from "../config/productCatalog";
import { v } from "convex/values";
import { internalMutation, internalQuery, type QueryCtx, type ActionCtx } from "../_generated/server";
import { internal } from "../_generated/api";
import { isAccountDeleting } from "../accountDeletion/guard";
import { isPaymentChargeRevoked, summarizePaymentRevocations } from "./subscriptionHelpers";

const DAY_MS = 24 * 60 * 60 * 1000;

export const CHECKOUT_SESSION_EVENT_RETENTION_MS = 90 * DAY_MS;

/** Deletes per insert. Bounded so one mutation cannot blow the write limit. */
export const CHECKOUT_SESSION_EVENT_PRUNE_BATCH = 50;

/** Read cap for one count; a day's sessions are two orders of magnitude below it. */
export const CHECKOUT_SESSION_COUNT_SCAN_LIMIT = 5_000;

export async function allowsCheckoutAnalytics(ctx: QueryCtx, userId: string) {
  const preferences = await ctx.db.query("userPreferences")
    .withIndex("by_user_variant", q => q.eq("userId", userId))
    .take(PREFERENCE_VARIANTS.length + 1);
  return preferences.length <= PREFERENCE_VARIANTS.length &&
    !preferences.some(({ data }) => data?.["wm-analytics-opt-out"] === "1");
}

export const recordCheckoutSessionCreated = internalMutation({
  args: {
    userId: v.string(),
    productId: v.string(),
    sessionId: v.optional(v.string()),
    checkoutChannel: v.optional(v.string()),
    attributionSource: v.optional(v.string()),
    welcomeExperiment: v.optional(welcomeExperiment),
    authExperiment: v.optional(authExperiment),
    anonymous: v.boolean(),
    occurredAt: v.number(),
    deferred: v.optional(v.boolean()),
  },
  handler: async (ctx, { deferred, ...args }) => {
    // A deletion that began after admission must not get a row back.
    if (await isAccountDeleting(ctx, args.userId)) return;
    if (args.sessionId) {
      const existing = await ctx.db
        .query("checkoutSessionEvents")
        .withIndex("by_sessionId", (q) => q.eq("sessionId", args.sessionId))
        .first();
      if (existing) return;
    }
    // Standalone Pro can start checkout before this browser has restored
    // the buyer's account-wide choice. Check it in the same transaction as
    // the log write. Keep the operational row even when attribution is off.
    const { welcomeExperiment, authExperiment, ...session } = args;
    let attributed = Boolean(welcomeExperiment || authExperiment);
    if (attributed) {
      try {
        attributed = await allowsCheckoutAnalytics(ctx, args.userId);
      } catch {
        // sentry-coverage-ok: omit optional attribution and log only the
        // coverage gap. Forwarding the raw error risks exposing preferences.
        console.warn("[checkout-session-log] attribution skipped: preference read failed");
        attributed = false;
      }
    }
    // Only a queued retry can run after the buyer receives the checkout URL.
    // Check recent inserts in the same transaction so a concurrent webhook
    // either sees this session or is visible here after a transaction retry.
    let paymentObserved: "attempt" | "succeeded" | undefined;
    if (deferred && args.sessionId && args.sessionId.length <= 200) {
      const payments = await ctx.db.query("paymentEvents")
        .withIndex("by_userId", q => q.eq("userId", args.userId).gte("_creationTime", args.occurredAt))
        .take(HISTORY_LIMIT);
      for (const row of payments) {
        if (row.type !== "charge" || row.status.startsWith("dispute_") ||
            row.rawPayload?.checkout_session_id !== args.sessionId) continue;
        paymentObserved = row.status === "succeeded" ? "succeeded" : "attempt";
        if (paymentObserved === "succeeded") break;
      }
    }
    await ctx.db.insert("checkoutSessionEvents", { ...(attributed ? args : session), paymentObserved });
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
    welcomeExperiment?: WelcomeExperiment;
    authExperiment?: AuthExperiment;
    anonymous: boolean;
  },
): Promise<void> {
  const record = internal.payments.checkoutSessionLog.recordCheckoutSessionCreated;
  const occurredAt = Date.now();
  try {
    try {
      await ctx.runMutation(record, { ...args, occurredAt });
    } catch (err) {
      if (!args.welcomeExperiment && !args.authExperiment) throw err;
      // A commit conflict can exhaust Convex retries after the handler ran.
      // Queue one independent write with no preference dependency or tag.
      const { welcomeExperiment: _tag, authExperiment: _auth, ...session } = args;
      await ctx.scheduler.runAfter(0, record, { ...session, occurredAt, deferred: true });
      console.warn("[checkout-session-log] attribution skipped: operational retry queued");
    }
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

const WEEK_MS = 7 * DAY_MS;
const HISTORY_LIMIT = 100;

function experimentCounts() {
  return { hostedCheckout: 0, firstPaid: 0, paidTimingUnknown: 0 };
}

const cohortArgs = {
  sinceMs: v.number(),
  untilMs: v.number(),
  asOfMs: v.number(),
  cursor: v.union(v.string(), v.null()),
  vw: v.optional(welcomeViewport),
};

export const welcomeExperimentFunnel = internalQuery({
  args: { ...cohortArgs, channel: v.optional(welcomeChannel) },
  handler: async (ctx, args) => {
    const { arms, isDone, continueCursor } = await experimentPage(ctx, args, "welcomeExperiment", WEEK_MS);
    return { control: arms.control, value: arms.value, isDone, continueCursor };
  },
});

export const checkoutAuthFunnel = internalQuery({
  args: { ...cohortArgs, days: v.union(v.literal(7), v.literal(14)) },
  handler: async (ctx, args) => {
    const { arms, ...page } = await experimentPage(ctx, args, "authExperiment", args.days * DAY_MS);
    return { chooser: arms.chooser, signup: arms.signup, ...page };
  },
});

function authCounts() {
  return { ...experimentCounts(), netFirstChargeMinor: {} as Record<string, number>, netUnknown: 0 };
}

// First charge only. Keep currencies separate and apply reversals through
// the fixed observation cutoff, including later refunds on the same payment.
async function addFirstChargeNet(
  ctx: QueryCtx, bucket: ReturnType<typeof authCounts>, userId: string, start: number, end: number, asOf: number,
) {
  const { charge, net } = await firstChargeNet(ctx, userId, start, end, asOf);
  if (!charge || net === null) {
    bucket.netUnknown++;
    return;
  }
  bucket.netFirstChargeMinor[charge.currency] = (bucket.netFirstChargeMinor[charge.currency] ?? 0) + net;
}

// Call only after reportPaymentOutcome confirms the first payment in this interval.
export async function firstChargeNet(
  ctx: QueryCtx, userId: string, start: number, end: number, asOf: number,
) {
  const charge = await ctx.db.query("paymentEvents")
    .withIndex("by_userId_occurredAt", q => q.eq("userId", userId).gte("occurredAt", start).lt("occurredAt", end))
    .filter(q => q.and(q.eq(q.field("type"), "charge"), q.eq(q.field("status"), "succeeded"), q.gt(q.field("amount"), 0)))
    .first();
  // Ingestion defaults a missing currency to USD. Only the original provider
  // payload can confirm the currency used for a monetary comparison.
  if (!charge || !/^[A-Z]{3}$/.test(charge.currency) || charge.rawPayload?.currency !== charge.currency) {
    return { charge, net: null };
  }
  const rows = await ctx.db.query("paymentEvents")
    .withIndex("by_dodoPaymentId", q => q.eq("dodoPaymentId", charge.dodoPaymentId))
    .take(HISTORY_LIMIT + 1);
  const relevant = rows.filter(row => row.userId === userId && row.occurredAt <= asOf);
  if (rows.length > HISTORY_LIMIT) {
    return { charge, net: null };
  }
  const uncertainRefund = (row: typeof charge) => row.type === "refund" && row.status === "succeeded" &&
    row.rawPayload?.is_partial !== false && (row.amount === 0 || row.currency !== charge.currency ||
      row.rawPayload?.currency !== charge.currency);
  const reversals = summarizePaymentRevocations(relevant.filter(row => !uncertainRefund(row)));
  const revoked = isPaymentChargeRevoked(reversals, charge.dodoPaymentId, charge.amount);
  // Webhook ingestion stores unusable amounts as zero. A known full reversal
  // still establishes zero net even if a partial refund lacks an amount.
  // Reconciliation can store a payment snapshot without separate refund
  // events. Its gross amount cannot establish the remaining net balance.
  const { refund_status, refunds } = charge.rawPayload;
  const snapshotRefund = refund_status != null || (Array.isArray(refunds) && refunds.length > 0);
  if (!revoked && (snapshotRefund || relevant.some(uncertainRefund))) {
    return { charge, net: null };
  }
  const net = revoked ? 0 : charge.amount - (reversals.refunded.get(charge.dodoPaymentId) ?? 0);
  return { charge, net };
}

/**
 * Sum both arms across pages with fixed arguments. Assignment and conversion
 * windows are half-open. The first retained tagged session fixes the account's
 * arm and segment before filters, even on retries from another browser.
 * These are account outcomes, not session matches or assignment denominators.
 */
async function experimentPage(
  ctx: QueryCtx,
  { sinceMs, untilMs, asOfMs, cursor, channel, vw }: {
    sinceMs: number; untilMs: number; asOfMs: number; cursor: string | null; channel?: string; vw?: string;
  },
  key: "welcomeExperiment" | "authExperiment",
  windowMs: number,
) {
  const now = Date.now();
  if (![sinceMs, untilMs, asOfMs].every(Number.isSafeInteger) ||
      sinceMs >= untilMs || untilMs > asOfMs || asOfMs > now ||
      sinceMs < now - CHECKOUT_SESSION_EVENT_RETENTION_MS) {
    throw new Error("Use sinceMs < untilMs <= asOfMs <= now within checkout retention (90 days)");
  }
  const { page, isDone, continueCursor } = await ctx.db.query("checkoutSessionEvents")
    .withIndex("by_occurredAt", (q) =>
      q.gte("occurredAt", sinceMs).lt("occurredAt", Math.min(untilMs + windowMs, asOfMs)))
    .paginate({ cursor, numItems: 25 });
  const arms = { control: experimentCounts(), value: experimentCounts(), chooser: authCounts(), signup: authCounts() };
  let skippedHistorySessions = 0;
  for (const session of page) {
    const assignment = session[key];
    if (!assignment || session.anonymous) continue;
    const { assignedAt, arm } = assignment;
    const end = assignedAt + windowMs;
    if (assignedAt < sinceMs || assignedAt >= untilMs || end > asOfMs ||
        session.occurredAt < assignedAt || session.occurredAt >= end ||
        (channel && session.welcomeExperiment?.channel !== channel) || (vw && assignment.vw !== vw)) continue;

    const { userId } = session;
    const sessions = ctx.db.query("checkoutSessionEvents")
      .withIndex("by_user_occurredAt", (q) => q.eq("userId", userId).lte("occurredAt", session.occurredAt));
    let scanned = 0;
    let first = false;
    for await (const prior of sessions) {
      if (++scanned > HISTORY_LIMIT) {
        // Existing welcome readers do not check for incomplete coverage.
        if (key === "welcomeExperiment") throw new Error("Checkout history exceeds report limit");
        // The first arm is unknown. Count candidate sessions outside both arms.
        skippedHistorySessions++;
        break;
      }
      if (!prior.anonymous && prior[key]) {
        first = prior._id === session._id;
        break;
      }
    }
    if (!first) continue;
    const bucket = arms[arm];
    bucket.hostedCheckout++;

    const outcome = await reportPaymentOutcome(ctx, userId, assignedAt, end, asOfMs);
    if (outcome) bucket[outcome]++;
    if (outcome === "firstPaid" && (arm === "chooser" || arm === "signup")) {
      await addFirstChargeNet(ctx, arms[arm], userId, assignedAt, end, asOfMs);
    }
  }
  return { arms, isDone, continueCursor, skippedHistorySessions };
}

export class PaymentHistoryLimitError extends Error {}

/** Keep bounded payment lookups local to one account in both paginated reports. */
export async function reportPaymentOutcome(
  ctx: QueryCtx, userId: string, assignedAt: number, end: number, asOfMs: number,
) {
  try {
    return await firstPaymentOutcome(ctx, userId, assignedAt, end, asOfMs);
  } catch (error) {
    if (!(error instanceof PaymentHistoryLimitError)) throw error;
    return "paidTimingUnknown" as const;
  }
}

/** Account-level first charge in [assignedAt, end), shared by funnel reports. */
export async function firstPaymentOutcome(
  ctx: QueryCtx, userId: string, assignedAt: number, end: number, asOfMs: number,
): Promise<"firstPaid" | "paidTimingUnknown" | null> {
  // Bound raw payment rows, including failed attempts. Fail explicitly
  // rather than treating a partial history as evidence of a first charge.
  const payments = ctx.db.query("paymentEvents")
    .withIndex("by_userId_occurredAt", (q) => q.eq("userId", userId).lte("occurredAt", asOfMs));
  let firstPaidAt = Infinity;
  // The index orders successes by event time, independent of arrival.
  let scanned = 0;
  for await (const charge of payments) {
    if (++scanned > HISTORY_LIMIT) throw new PaymentHistoryLimitError("Payment history exceeds report limit");
    if (charge.type !== "charge" || charge.status !== "succeeded" || charge.amount <= 0) continue;
    firstPaidAt = charge.occurredAt;
    break;
  }
  if (firstPaidAt < assignedAt || firstPaidAt === Infinity) return null;

  // A later reconciliation can cross the relevant boundary even after a
  // known first success. Inspect only those markers and their own charges.
  const boundary = firstPaidAt < end ? assignedAt : end;
  const markers = ctx.db.query("paymentReconciliationAttempts")
    .withIndex("by_user_result_pending", q => q.eq("userId", userId)
      .eq("action", "terminal_reconciled").eq("observedStatus", "succeeded")
      .lt("pendingOccurredAt", boundary));
  let checked = 0;
  for await (const marker of markers) {
    if (marker.reconciledAt > asOfMs || marker.reconciledAt < firstPaidAt) continue;
    if (++checked > HISTORY_LIMIT) throw new PaymentHistoryLimitError("Reconciliation history exceeds report limit");
    const history = ctx.db.query("paymentEvents")
      .withIndex("by_dodoPaymentId", q => q.eq("dodoPaymentId", marker.dodoPaymentId));
    let successes = 0;
    for await (const event of history) {
      if (++checked > HISTORY_LIMIT) throw new PaymentHistoryLimitError("Reconciliation history exceeds report limit");
      if (event.userId !== userId || event.type !== "charge" || event.status !== "succeeded" ||
          event.amount <= 0 || event.occurredAt > marker.reconciledAt) continue;
      // An earlier webhook or a second success at the same instant confirms timing.
      if (event.occurredAt < marker.reconciledAt || ++successes > 1) {
        successes = 0;
        break;
      }
    }
    if (successes === 1) return "paidTimingUnknown";
  }
  return firstPaidAt < end ? "firstPaid" : null;
}

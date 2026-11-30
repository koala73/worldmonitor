/**
 * Checkout recovery emails (#4815, epic #11551).
 *
 * A buyer who starts a Dodo checkout and leaves before paying has no charge
 * row, so the stuck-payment reminder (billing.ts) never sees them. This
 * module mails them from the `checkoutSessionEvents` log instead:
 *
 *   D1  45 minutes after the last checkout session, if still unpaid: the plan
 *       they chose, its price, and a button that reopens checkout for it.
 *   D2  24 hours after D1 was sent, if still unpaid: one follow-up that
 *       leads with the annual plan. Then the episode is over.
 *
 * Episode: a user's checkout sessions within 24 hours of each other. It is
 * keyed by the time of its first session (`episodeAt`), which is fixed once
 * the scan claims D1. A user gets at most D1 + D2 per episode, and a new
 * episode can begin only 14 days after the previous one began. A declined
 * payment or one left at the bank's confirmation step always follows a
 * session, so "no succeeded charge since the episode began" covers those too.
 *
 * Exactly once: the scan inserts the ledger row as `claimed` in the same
 * transaction that schedules the send, so an overlapping tick finds the claim
 * and schedules nothing. The send marks the row `sent`. If nothing went out
 * (the user paid, unsubscribed, the switch was turned off, Resend failed) the
 * send deletes its claim, and a Resend failure is retried by the next tick
 * under the same Resend idempotency key. A send that dies without settling
 * its claim is run once more after 30 minutes, again under the same key, so
 * an email Resend already accepted is recorded and not sent twice. A claim
 * that is still open after that retry stays open: no further email goes out
 * for that step.
 *
 * Kill switch: `CHECKOUT_RECOVERY_EMAILS_ENABLED`. Unless it is exactly
 * "true" the scan claims nothing, schedules nothing and writes nothing; it
 * only counts what it would send. `previewCheckoutRecovery` is the readable
 * dry run.
 */

import { v } from "convex/values";
import {
  internalAction,
  internalMutation,
  internalQuery,
  type MutationCtx,
  type QueryCtx,
} from "../_generated/server";
import { internal } from "../_generated/api";
import type { Doc } from "../_generated/dataModel";
import { activePromoFor, promoPriceCents } from "../../shared/promo-campaign";
import { isAccountDeleting } from "../accountDeletion/guard";
import { PRODUCT_CATALOG, type CatalogEntry } from "../config/productCatalog";
import { findEmailSuppression } from "../emailSuppressions";
import { buildUnsubscribeUrl, listUnsubscribeHeaders } from "../lib/emailUnsubscribe";
import { liveMemberAccount } from "../lib/enterpriseAccounts";
import { ResendSendError, sendResendEmail } from "../lib/resendEmail";
import { buildCheckoutRecoveryEmail, type RecoveryPlan } from "./checkoutRecoveryEmailCopy";
import { SEND_SPACING_MS, reserveResendSlotWithOccRetry, resendPacingWaitMs } from "./subscriptionEmails";
import { isCoveringAt } from "./subscriptionHelpers";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/** Convex env flag. Sending is on only when it is exactly "true". */
export const CHECKOUT_RECOVERY_FLAG = "CHECKOUT_RECOVERY_EMAILS_ENABLED";

// Signup-day payers usually pay 5 to 30 minutes after the session is created,
// so 45 quiet minutes means the buyer has left.
export const CHECKOUT_RECOVERY_D1_DELAY_MS = 45 * MINUTE_MS;
// A checkout older than this gets no D1. It bounds what the first tick after
// the switch is turned on can send, and what a long outage can queue.
export const CHECKOUT_RECOVERY_D1_MAX_AGE_MS = 6 * HOUR_MS;
// Both measured from the moment D1 was sent, not from the first session: D1
// follows the last session of the episode, which can be a day after the first,
// and the two emails must stay a day apart.
export const CHECKOUT_RECOVERY_D2_DELAY_MS = 24 * HOUR_MS;
export const CHECKOUT_RECOVERY_D2_MAX_AGE_MS = 48 * HOUR_MS;
/** Sessions this close together are one episode. */
export const CHECKOUT_RECOVERY_EPISODE_SPAN_MS = 24 * HOUR_MS;
/** A new episode begins no sooner than this after the previous one began. */
export const CHECKOUT_RECOVERY_EPISODE_CAP_MS = 14 * DAY_MS;
// A claim the send has not settled after this long is taken to be abandoned
// (the action died). The scan runs it once more, only while the claim is
// younger than the retry bound, which keeps the retry inside Resend's 24-hour
// idempotency window and stops a stale "you started a checkout" going out.
export const CHECKOUT_RECOVERY_CLAIM_LEASE_MS = 30 * MINUTE_MS;
export const CHECKOUT_RECOVERY_CLAIM_RETRY_MAX_AGE_MS = 6 * HOUR_MS;
/** D2 is skipped when a Black Friday wave stamped the account this recently. */
export const CHECKOUT_RECOVERY_BLACK_FRIDAY_QUIET_MS = 24 * HOUR_MS;

// A webhook's timestamp is Dodo's clock and the session row's is ours. Reading
// payments from slightly before the episode can only skip an email.
const PAYMENT_CLOCK_SKEW_MS = 10 * MINUTE_MS;
const SCAN_SESSION_LIMIT = 500;
export const CHECKOUT_RECOVERY_SCAN_ACCOUNT_LIMIT = 200;
const SCAN_ACCOUNT_LIMIT = CHECKOUT_RECOVERY_SCAN_ACCOUNT_LIMIT;
/** A user's newest sessions read per decision; checkout admission caps the rate. */
const USER_SESSION_LIMIT = 50;
const PREVIEW_DEFAULT_LOOKBACK_HOURS = 7 * 24;
const PREVIEW_MAX_LOOKBACK_HOURS = 14 * 24;
const PREVIEW_SESSION_LIMIT = 2_000;
const PREVIEW_ACCOUNT_LIMIT = 300;

const MARKETING_FROM = "World Monitor <news@worldmonitor.app>";
const APP_ORIGIN = "https://www.worldmonitor.app";
const ENGAGEMENT_KIND = "checkout_recovery";
const RESEND_TAG_VALUE = /^[A-Za-z0-9_-]{1,256}$/;

const stepValidator = v.union(v.literal("d1"), v.literal("d2"));
type RecoveryStep = "d1" | "d2";

export type RecoverySkipReason =
  | "account_deleting"
  | "no_session"
  | "not_quiet"
  | "no_d1"
  | "no_claim"
  | "already_handled"
  | "episode_cap"
  | "unsupported_product"
  | "paid"
  | "cancelled"
  | "payment_processing"
  | "entitled"
  | "black_friday_recent"
  | "stuck_payment_notified"
  | "no_email"
  | "suppressed";

type RecoveryReady = {
  ok: true;
  userId: string;
  step: RecoveryStep;
  episodeAt: number;
  /** Plan the buyer picked. */
  chosenPlanKey: string;
  /** Plan and product the button opens. */
  offeredPlanKey: string;
  productId: string;
  email: string;
};
type RecoveryVerdict = RecoveryReady | { ok: false; reason: RecoverySkipReason };

/**
 * scan: the cron deciding what to claim. send: the action, holding a claim.
 * preview: the dry-run report, which ignores the quiet period so it can judge
 * checkouts from days ago. The age windows (D1 within 6 hours of the last
 * session, D2 between 24 and 48 hours after D1 was sent) are the scan's own
 * index ranges, not checks in here.
 */
type RecoveryMode = "scan" | "send" | "preview";

export function checkoutRecoveryEnabled(): boolean {
  return process.env[CHECKOUT_RECOVERY_FLAG] === "true";
}

/** A plan the dashboard resume link can open: public, self-serve, priced. */
function resumableEntry(productId: string): CatalogEntry | null {
  return (
    Object.values(PRODUCT_CATALOG).find(
      (entry) =>
        entry.dodoProductId === productId &&
        entry.currentForCheckout &&
        entry.selfServe &&
        // Channel-only plans (the MCP price) are refused by the web checkout.
        entry.offerChannel === undefined &&
        entry.priceCents !== null &&
        entry.billingPeriod !== "none",
    ) ?? null
  );
}

/** The same tier billed yearly, or the plan itself when there is none. */
function annualPlanFor(entry: CatalogEntry): CatalogEntry {
  if (entry.billingPeriod === "annual") return entry;
  const annual = Object.values(PRODUCT_CATALOG).find(
    (candidate) =>
      candidate.tierGroup === entry.tierGroup &&
      candidate.billingPeriod === "annual" &&
      candidate.dodoProductId !== undefined &&
      resumableEntry(candidate.dodoProductId) !== null,
  );
  return annual ?? entry;
}

function skip(reason: RecoverySkipReason): { ok: false; reason: RecoverySkipReason } {
  return { ok: false, reason };
}

/** What happened to the user's charges since the episode began. */
async function paymentGate(
  ctx: QueryCtx | MutationCtx,
  userId: string,
  episodeAt: number,
  step: RecoveryStep,
): Promise<RecoverySkipReason | null> {
  const events = await ctx.db
    .query("paymentEvents")
    .withIndex("by_userId_occurredAt", (q) =>
      q.eq("userId", userId).gte("occurredAt", episodeAt - PAYMENT_CLOCK_SKEW_MS),
    )
    .collect();
  const charges = events.filter((event) => event.type === "charge");
  if (charges.some((event) => event.status === "succeeded")) return "paid";

  // Each payment's newest status; then the newest payment decides.
  const newestByPayment = new Map<string, Doc<"paymentEvents">>();
  for (const event of charges) {
    const seen = newestByPayment.get(event.dodoPaymentId);
    if (
      !seen ||
      event.occurredAt > seen.occurredAt ||
      (event.occurredAt === seen.occurredAt && event._creationTime > seen._creationTime)
    ) {
      newestByPayment.set(event.dodoPaymentId, event);
    }
  }
  const payments = [...newestByPayment.values()].sort((a, b) => b.occurredAt - a.occurredAt);
  // Any payment still with the bank may yet succeed, even when a later
  // attempt has already failed.
  if (payments.some((payment) => payment.status === "processing")) return "payment_processing";
  // The buyer backed out of their latest attempt on purpose.
  if (payments[0]?.status === "cancelled") return "cancelled";

  if (step === "d2") {
    // The stuck-payment reminder already followed up on this checkout.
    for (const paymentId of newestByPayment.keys()) {
      const marker = await ctx.db
        .query("paymentReconciliationAttempts")
        .withIndex("by_dodoPaymentId", (q) => q.eq("dodoPaymentId", paymentId))
        .first();
      if (marker?.action === "customer_notified") return "stuck_payment_notified";
    }
  }
  return null;
}

async function hasPaidAccess(ctx: QueryCtx | MutationCtx, userId: string, now: number): Promise<boolean> {
  const [subscriptions, entitlement, enterpriseAccount] = await Promise.all([
    ctx.db.query("subscriptions").withIndex("by_userId", (q) => q.eq("userId", userId)).collect(),
    ctx.db.query("entitlements").withIndex("by_userId", (q) => q.eq("userId", userId)).first(),
    // A membership row stays active after its contract ends, so only a live
    // contract counts.
    liveMemberAccount(ctx, userId, now),
  ]);
  if (subscriptions.some((subscription) => isCoveringAt(subscription, now))) return true;
  if (enterpriseAccount) return true;
  if (!entitlement) return false;
  // A free row can carry any validUntil; only a paid plan or a comp counts.
  return (entitlement.planKey !== "free" && entitlement.validUntil > now) || (entitlement.compUntil ?? 0) > now;
}

/** A Black Friday wave stamps the account row, or the waitlist row for the same address. */
async function blackFridayStampedSince(
  ctx: QueryCtx | MutationCtx,
  user: Doc<"users"> | null,
  email: string,
  since: number,
): Promise<boolean> {
  const stamps = [user?.blackFridayLaunchWaveAssignedAt, user?.blackFridayLastDayWaveAssignedAt];
  const registration = await ctx.db
    .query("registrations")
    .withIndex("by_normalized_email", (q) => q.eq("normalizedEmail", email.trim().toLowerCase()))
    .first();
  stamps.push(registration?.blackFridayLaunchWaveAssignedAt, registration?.blackFridayLastDayWaveAssignedAt);
  return stamps.some((at) => at !== undefined && at > since);
}

/**
 * The one decision function: the scan, the send and the preview all call it,
 * so a dry run reports exactly what a live tick would do.
 */
async function evaluateRecovery(
  ctx: QueryCtx | MutationCtx,
  args: { userId: string; step: RecoveryStep; now: number; mode: RecoveryMode; episodeAt?: number },
): Promise<RecoveryVerdict> {
  const { userId, step, now, mode } = args;
  if (await isAccountDeleting(ctx, userId)) return skip("account_deleting");

  const ledger = await ctx.db
    .query("checkoutRecoveryEmails")
    .withIndex("by_user_episode", (q) => q.eq("userId", userId))
    .collect();
  const sessions = (
    await ctx.db
      .query("checkoutSessionEvents")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .order("desc")
      .take(USER_SESSION_LIMIT)
  )
    // An anonymous checkout has no account address to write to.
    .filter((session) => !session.anonymous)
    .sort((a, b) => b.occurredAt - a.occurredAt);
  const latest = sessions[0];
  const timed = mode !== "preview";
  // The buyer came back and is trying again right now.
  const stillTrying = latest !== undefined && now - latest.occurredAt < CHECKOUT_RECOVERY_D1_DELAY_MS;

  let episodeAt: number;
  let chosenProductId: string;
  if (step === "d1") {
    if (!latest) return skip("no_session");
    if (timed && stillTrying) return skip("not_quiet");
    if (mode === "send") {
      // The claim fixes the episode; never recompute it under a queued send.
      const claim = ledger.find(
        (row) => row.step === "d1" && row.episodeAt === args.episodeAt && row.status === "claimed",
      );
      if (!claim) return skip("no_claim");
      episodeAt = claim.episodeAt;
    } else {
      const previous = ledger.reduce<number | undefined>(
        (max, row) => (max === undefined || row.episodeAt > max ? row.episodeAt : max),
        undefined,
      );
      if (previous !== undefined && latest.occurredAt < previous + CHECKOUT_RECOVERY_EPISODE_CAP_MS) {
        return skip(
          latest.occurredAt < previous + CHECKOUT_RECOVERY_EPISODE_SPAN_MS ? "already_handled" : "episode_cap",
        );
      }
      // The first session of this run of tries, never one that belongs to
      // the previous episode's 14 days.
      const earliest = Math.max(
        latest.occurredAt - CHECKOUT_RECOVERY_EPISODE_SPAN_MS,
        previous === undefined ? 0 : previous + CHECKOUT_RECOVERY_EPISODE_CAP_MS,
      );
      episodeAt = latest.occurredAt;
      for (const session of sessions) {
        if (session.occurredAt < earliest) break;
        episodeAt = session.occurredAt;
      }
    }
    chosenProductId = latest.productId;
  } else {
    if (args.episodeAt === undefined) return skip("no_d1");
    episodeAt = args.episodeAt;
    const d1 = ledger.find((row) => row.step === "d1" && row.episodeAt === episodeAt && row.status === "sent");
    // The preview has no ledger to read in a dry run; it asks "if D1 had gone".
    if (!d1 && mode !== "preview") return skip("no_d1");
    const d2 = ledger.find((row) => row.step === "d2" && row.episodeAt === episodeAt);
    if (mode === "send") {
      if (d2?.status !== "claimed") return skip("no_claim");
    } else if (d2) {
      return skip("already_handled");
    }
    if (timed && stillTrying) return skip("not_quiet");
    // The last product tried inside this episode's 24 hours. A checkout
    // started after that is a different try and must not change this offer.
    const inEpisode = sessions.find(
      (session) =>
        session.occurredAt >= episodeAt && session.occurredAt <= episodeAt + CHECKOUT_RECOVERY_EPISODE_SPAN_MS,
    )?.productId;
    const known = inEpisode ?? d1?.productId;
    if (known === undefined) return skip("no_session");
    chosenProductId = known;
  }

  const chosen = resumableEntry(chosenProductId);
  if (!chosen) return skip("unsupported_product");
  const offered = step === "d2" ? annualPlanFor(chosen) : chosen;

  const payment = await paymentGate(ctx, userId, episodeAt, step);
  if (payment) return skip(payment);
  if (await hasPaidAccess(ctx, userId, now)) return skip("entitled");

  const user = await ctx.db
    .query("users")
    .withIndex("by_userId", (q) => q.eq("userId", userId))
    .first();
  const email = user?.email?.trim() ?? "";
  if (!email.includes("@")) return skip("no_email");
  if (
    step === "d2" &&
    (await blackFridayStampedSince(ctx, user, email, now - CHECKOUT_RECOVERY_BLACK_FRIDAY_QUIET_MS))
  ) {
    return skip("black_friday_recent");
  }
  // Marketing mail: every suppression reason blocks it, unsubscribes included.
  if (await findEmailSuppression(ctx, email)) return skip("suppressed");

  return {
    ok: true,
    userId,
    step,
    episodeAt,
    chosenPlanKey: chosen.planKey,
    offeredPlanKey: offered.planKey,
    productId: offered.dodoProductId!,
    email,
  };
}

type StepTally = { wouldSend: number; scheduled: number; skipped: Partial<Record<RecoverySkipReason, number>> };

function emptyTally(): StepTally {
  return { wouldSend: 0, scheduled: 0, skipped: {} };
}

/** Signed-in accounts with a checkout session in [since, until], newest first. */
async function accountsWithSessions(
  ctx: QueryCtx | MutationCtx,
  range: { since: number; until: number },
  limits: { sessions: number; accounts: number },
): Promise<{ userIds: string[]; truncated: boolean }> {
  const rows = await ctx.db
    .query("checkoutSessionEvents")
    .withIndex("by_occurredAt", (q) => q.gte("occurredAt", range.since).lte("occurredAt", range.until))
    .order("desc")
    .take(limits.sessions);
  const userIds = [...new Set(rows.filter((row) => !row.anonymous).map((row) => row.userId))];
  return {
    userIds: userIds.slice(0, limits.accounts),
    truncated: rows.length === limits.sessions || userIds.length > limits.accounts,
  };
}

/**
 * Cron, every 15 minutes. Claims and schedules each due D1 and D2. With the
 * switch off it only counts them.
 */
export const runCheckoutRecoveryScan = internalMutation({
  args: {},
  handler: async (ctx) => {
    const now = Date.now();
    const enabled = checkoutRecoveryEnabled();
    const d1 = emptyTally();
    const d2 = emptyTally();
    let queued = 0;

    const settle = async (tally: StepTally, verdict: RecoveryVerdict) => {
      if (!verdict.ok) {
        tally.skipped[verdict.reason] = (tally.skipped[verdict.reason] ?? 0) + 1;
        return;
      }
      tally.wouldSend += 1;
      if (!enabled) return;
      await ctx.db.insert("checkoutRecoveryEmails", {
        userId: verdict.userId,
        step: verdict.step,
        episodeAt: verdict.episodeAt,
        productId: verdict.productId,
        status: "claimed",
        claimedAt: now,
      });
      // Spaced like the dunning fleet; the send also takes a shared Resend slot.
      await ctx.scheduler.runAfter(
        queued * SEND_SPACING_MS,
        internal.payments.checkoutRecoveryEmails.sendCheckoutRecoveryEmail,
        { userId: verdict.userId, step: verdict.step, episodeAt: verdict.episodeAt },
      );
      queued += 1;
      tally.scheduled += 1;
    };

    const due = await accountsWithSessions(
      ctx,
      { since: now - CHECKOUT_RECOVERY_D1_MAX_AGE_MS, until: now - CHECKOUT_RECOVERY_D1_DELAY_MS },
      { sessions: SCAN_SESSION_LIMIT, accounts: SCAN_ACCOUNT_LIMIT },
    );
    for (const userId of due.userIds) {
      await settle(d1, await evaluateRecovery(ctx, { userId, step: "d1", now, mode: "scan" }));
    }

    // D2 follows only a D1 that was actually sent, a day after it went out and
    // on that D1's episode. A claim that never sent has no `sentAt`, so the
    // range cannot return it.
    // Oldest first, so a capped read drops the rows with the most time left.
    const sentD1 = await ctx.db
      .query("checkoutRecoveryEmails")
      .withIndex("by_step_sentAt", (q) =>
        q
          .eq("step", "d1")
          .gte("sentAt", now - CHECKOUT_RECOVERY_D2_MAX_AGE_MS)
          .lte("sentAt", now - CHECKOUT_RECOVERY_D2_DELAY_MS),
      )
      .take(SCAN_ACCOUNT_LIMIT);
    const d2Truncated = sentD1.length === SCAN_ACCOUNT_LIMIT;
    for (const row of sentD1) {
      await settle(
        d2,
        await evaluateRecovery(ctx, { userId: row.userId, step: "d2", now, mode: "scan", episodeAt: row.episodeAt }),
      );
    }

    // A claim whose send never settled it: run that send once more. The send
    // re-reads live state and reuses the claim's idempotency key.
    let retried = 0;
    if (enabled) {
      for (const step of ["d1", "d2"] as const) {
        // Newest first: claims that stayed open after their retry are never
        // deleted, and must not crowd recent ones out of the capped read.
        const open = await ctx.db
          .query("checkoutRecoveryEmails")
          .withIndex("by_step_sentAt", (q) => q.eq("step", step).eq("sentAt", undefined))
          .order("desc")
          .take(SCAN_ACCOUNT_LIMIT);
        for (const claim of open) {
          const age = now - claim.claimedAt;
          if (claim.status !== "claimed" || claim.retriedAt !== undefined) continue;
          if (age < CHECKOUT_RECOVERY_CLAIM_LEASE_MS || age > CHECKOUT_RECOVERY_CLAIM_RETRY_MAX_AGE_MS) continue;
          await ctx.db.patch(claim._id, { retriedAt: now });
          await ctx.scheduler.runAfter(
            queued * SEND_SPACING_MS,
            internal.payments.checkoutRecoveryEmails.sendCheckoutRecoveryEmail,
            { userId: claim.userId, step: claim.step, episodeAt: claim.episodeAt },
          );
          queued += 1;
          retried += 1;
        }
      }
    }

    const truncated = due.truncated || d2Truncated;
    const result = { enabled, truncated, retried, d1, d2 };
    if (truncated) {
      console.error(`[checkout-recovery] scan cap hit: more than ${SCAN_SESSION_LIMIT} sessions or ${SCAN_ACCOUNT_LIMIT} accounts in a window`);
    }
    console.log(JSON.stringify({ event: "checkout_recovery_scan", ...result }));
    return result;
  },
});

/** The send's view of one claimed step, re-read from live state. */
export const getCheckoutRecoveryContext = internalQuery({
  args: { userId: v.string(), step: stepValidator, episodeAt: v.number() },
  handler: async (ctx, args): Promise<RecoveryVerdict> =>
    evaluateRecovery(ctx, { ...args, now: Date.now(), mode: "send" }),
});

/** Marks the claim sent. Returns false when the claim is gone (account deleted). */
export const markCheckoutRecoverySent = internalMutation({
  args: { userId: v.string(), step: stepValidator, episodeAt: v.number(), productId: v.string() },
  handler: async (ctx, args): Promise<boolean> => {
    const rows = await ctx.db
      .query("checkoutRecoveryEmails")
      .withIndex("by_user_episode", (q) => q.eq("userId", args.userId).eq("episodeAt", args.episodeAt))
      .collect();
    const claim = rows.find((row) => row.step === args.step && row.status === "claimed");
    if (!claim) return false;
    await ctx.db.patch(claim._id, { status: "sent", sentAt: Date.now(), productId: args.productId });
    return true;
  },
});

/** Drops a claim whose email did not go out, so the ledger holds only sends. */
export const releaseCheckoutRecoveryClaim = internalMutation({
  args: { userId: v.string(), step: stepValidator, episodeAt: v.number() },
  handler: async (ctx, args): Promise<void> => {
    const rows = await ctx.db
      .query("checkoutRecoveryEmails")
      .withIndex("by_user_episode", (q) => q.eq("userId", args.userId).eq("episodeAt", args.episodeAt))
      .collect();
    for (const row of rows) {
      if (row.step === args.step && row.status === "claimed") await ctx.db.delete(row._id);
    }
  },
});

function recoveryPlan(planKey: string, now: number): RecoveryPlan {
  const entry = PRODUCT_CATALOG[planKey]!;
  const priceCents = entry.priceCents!;
  // The checkout action applies a running promotion to every session for its
  // product, so the email must quote that price, not the list price.
  const promo = entry.dodoProductId ? activePromoFor(entry.dodoProductId, now) : null;
  return {
    planName: entry.displayName,
    priceCents,
    period: entry.billingPeriod === "annual" ? "annual" : "monthly",
    ...(promo
      ? { promo: { priceCents: promoPriceCents(priceCents, promo.percentOff), endsAtMs: promo.endsAtMs } }
      : {}),
  };
}

/**
 * Opens the dashboard, which starts checkout for this product: at once when
 * signed in, after sign-in otherwise (`capturePendingCheckoutIntentFromUrl`
 * in src/services/checkout.ts). No Dodo session is minted for the email, so
 * the link does not expire.
 */
function resumeUrl(productId: string, step: RecoveryStep): string {
  const params = new URLSearchParams({
    checkoutProduct: productId,
    utm_source: "email",
    utm_medium: "lifecycle",
    utm_campaign: "checkout-recovery",
    utm_content: step,
  });
  return `${APP_ORIGIN}/dashboard?${params.toString()}`;
}

function logSkip(args: { userId: string; step: RecoveryStep; episodeAt: number }, reason: string): void {
  console.log(JSON.stringify({ event: "checkout_recovery_skip", ...args, reason }));
}

export const sendCheckoutRecoveryEmail = internalAction({
  args: { userId: v.string(), step: stepValidator, episodeAt: v.number() },
  handler: async (ctx, args): Promise<{ sent: boolean; reason?: string }> => {
    const giveUp = async (reason: string, release: boolean) => {
      if (release) {
        await ctx.runMutation(internal.payments.checkoutRecoveryEmails.releaseCheckoutRecoveryClaim, args);
      }
      logSkip(args, reason);
      return { sent: false, reason };
    };
    // The switch, the key and live state are read before the pacing wait and
    // again after it: the wait is uncapped, and the user can pay, unsubscribe
    // or delete the account while the send is queued.
    const resolve = async (): Promise<RecoveryVerdict | { ok: false; reason: "disabled" | "no_api_key" }> => {
      if (!checkoutRecoveryEnabled()) return { ok: false, reason: "disabled" };
      if (!process.env.RESEND_API_KEY) return { ok: false, reason: "no_api_key" };
      return ctx.runQuery(internal.payments.checkoutRecoveryEmails.getCheckoutRecoveryContext, args);
    };

    const first = await resolve();
    if (!first.ok) return giveUp(first.reason, first.reason !== "no_claim");

    let slotAt: number;
    try {
      slotAt = await reserveResendSlotWithOccRetry(() =>
        ctx.runMutation(internal.payments.subscriptionEmails.reserveResendSlot, {}),
      );
    } catch (err) {
      // Nothing was posted, so the next tick may claim and try again.
      await ctx.runMutation(internal.payments.checkoutRecoveryEmails.releaseCheckoutRecoveryClaim, args);
      throw err;
    }
    const waitMs = resendPacingWaitMs(slotAt, Date.now());
    if (waitMs > 0) await new Promise((resolveWait) => setTimeout(resolveWait, waitMs));

    const ready = await resolve();
    if (!ready.ok) return giveUp(ready.reason, ready.reason !== "no_claim");

    const now = Date.now();
    const unsubscribeUrl = await buildUnsubscribeUrl(ready.userId, "marketing");
    const { subject, html, text } = buildCheckoutRecoveryEmail({
      step: ready.step,
      chosen: recoveryPlan(ready.chosenPlanKey, now),
      offered: recoveryPlan(ready.offeredPlanKey, now),
      ctaUrl: resumeUrl(ready.productId, ready.step),
      unsubscribeUrl,
    });

    let sent: boolean;
    try {
      const result = await sendResendEmail(ctx, {
        apiKey: process.env.RESEND_API_KEY!,
        from: MARKETING_FROM,
        to: ready.email,
        subject,
        html,
        text,
        purpose: "marketing",
        headers: listUnsubscribeHeaders(unsubscribeUrl),
        // Click tracking (#11530, #11532). Left off for an id Resend would
        // reject, so an odd id costs the click attribution, not the email.
        ...(RESEND_TAG_VALUE.test(ready.userId)
          ? {
              tags: [
                { name: "wm_uid", value: ready.userId },
                { name: "wm_kind", value: ENGAGEMENT_KIND },
                { name: "wm_step", value: ready.step },
              ],
            }
          : {}),
        // A retry after a failed attempt cannot deliver a second copy.
        idempotencyKey: `checkout-recovery/${ready.userId}/${ready.step}/${ready.episodeAt}`,
      });
      sent = result.sent;
    } catch (err) {
      // Release so the next tick retries while the checkout is still recent.
      await ctx.runMutation(internal.payments.checkoutRecoveryEmails.releaseCheckoutRecoveryClaim, args);
      // The response body can echo the recipient; log the status only.
      const detail = err instanceof ResendSendError ? `Resend ${err.status}` : err instanceof Error ? err.message : String(err);
      throw new Error(`[checkout-recovery] ${args.step} send failed: ${detail}`);
    }
    // Suppressed in the moment between the re-read and the POST.
    if (!sent) return giveUp("suppressed", true);

    await ctx.runMutation(internal.payments.checkoutRecoveryEmails.markCheckoutRecoverySent, {
      ...args,
      productId: ready.productId,
    });
    console.log(JSON.stringify({ event: "checkout_recovery_sent", ...args, planKey: ready.offeredPlanKey }));
    return { sent: true };
  },
});

/** The user's most recent D1 that was actually sent. */
async function latestSentD1(ctx: QueryCtx, userId: string): Promise<Doc<"checkoutRecoveryEmails"> | null> {
  const rows = await ctx.db
    .query("checkoutRecoveryEmails")
    .withIndex("by_user_episode", (q) => q.eq("userId", userId))
    .order("desc")
    .collect();
  return rows.find((row) => row.step === "d1" && row.status === "sent") ?? null;
}

type Tally = { wouldSend: number; skipped: Partial<Record<RecoverySkipReason, number>> };

type PreviewRow = {
  userId: string;
  episodeAt: number;
  hoursAgo: number;
  planKey: string | null;
  d1: "would_send" | RecoverySkipReason;
  /** `waiting`: D1 was sent less than 24 hours ago, so D2 is not due yet. */
  d2?: "would_send" | "waiting" | RecoverySkipReason;
  /**
   * `sent_d1`: a D1 really went out and this is what the live scan does next.
   * `projected`: no D1 was sent (a dry run), judged as if one had been.
   */
  d2Basis?: "sent_d1" | "projected";
};

/**
 * The dry run. For every signed-in account that started a checkout in the
 * lookback, says whether D1 and D2 would be sent, judged on the account's
 * state now. Writes and sends nothing, and returns user ids but no email
 * addresses.
 *
 *   npx convex run payments/checkoutRecoveryEmails:previewCheckoutRecovery '{"lookbackHours":168}'
 *
 * `d1` and `d2Projected` ignore the timing windows, so they can judge
 * checkouts from days ago: they answer "would this account have been mailed".
 * `d2Due` is separate and real: follow-ups to a D1 that was actually sent,
 * counted only while the live scan can still send them.
 */
export const previewCheckoutRecovery = internalQuery({
  args: { lookbackHours: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const now = Date.now();
    const requested = args.lookbackHours;
    const lookbackHours =
      requested !== undefined && Number.isFinite(requested) && requested > 0
        ? Math.min(requested, PREVIEW_MAX_LOOKBACK_HOURS)
        : PREVIEW_DEFAULT_LOOKBACK_HOURS;
    const { userIds, truncated } = await accountsWithSessions(
      ctx,
      { since: now - lookbackHours * HOUR_MS, until: now },
      { sessions: PREVIEW_SESSION_LIMIT, accounts: PREVIEW_ACCOUNT_LIMIT },
    );

    const d1: Tally = { wouldSend: 0, skipped: {} };
    const d2Projected: Tally = { wouldSend: 0, skipped: {} };
    const d2Due: Tally & { waiting: number } = { wouldSend: 0, waiting: 0, skipped: {} };
    const count = (tally: Tally, verdict: RecoveryVerdict) => {
      if (verdict.ok) tally.wouldSend += 1;
      else tally.skipped[verdict.reason] = (tally.skipped[verdict.reason] ?? 0) + 1;
    };
    const hoursSince = (at: number) => Math.round(((now - at) / HOUR_MS) * 10) / 10;

    const rows: PreviewRow[] = [];
    for (const userId of userIds) {
      const first = await evaluateRecovery(ctx, { userId, step: "d1", now, mode: "preview" });
      count(d1, first);
      const row: PreviewRow = first.ok
        ? {
            userId,
            episodeAt: first.episodeAt,
            hoursAgo: hoursSince(first.episodeAt),
            planKey: first.chosenPlanKey,
            d1: "would_send",
          }
        : { userId, episodeAt: 0, hoursAgo: 0, planKey: null, d1: first.reason };

      // A D1 that really went out, still inside the window where D2 can
      // follow. Checked whatever D1 says now: a later checkout turns D1 into
      // `already_handled` or `episode_cap` without cancelling the follow-up.
      const sent = await latestSentD1(ctx, userId);
      const sentAt = sent?.sentAt;
      if (sent && sentAt !== undefined && now - sentAt <= CHECKOUT_RECOVERY_D2_MAX_AGE_MS) {
        const second = await evaluateRecovery(ctx, {
          userId,
          step: "d2",
          now,
          mode: "scan",
          episodeAt: sent.episodeAt,
        });
        const waiting = second.ok && now - sentAt < CHECKOUT_RECOVERY_D2_DELAY_MS;
        if (waiting) d2Due.waiting += 1;
        else count(d2Due, second);
        row.episodeAt = sent.episodeAt;
        row.hoursAgo = hoursSince(sent.episodeAt);
        row.d2 = waiting ? "waiting" : second.ok ? "would_send" : second.reason;
        row.d2Basis = "sent_d1";
      } else if (first.ok && now - first.episodeAt >= CHECKOUT_RECOVERY_D2_DELAY_MS) {
        const second = await evaluateRecovery(ctx, {
          userId,
          step: "d2",
          now,
          mode: "preview",
          episodeAt: first.episodeAt,
        });
        count(d2Projected, second);
        row.d2 = second.ok ? "would_send" : second.reason;
        row.d2Basis = "projected";
      }
      rows.push(row);
    }
    return {
      enabled: checkoutRecoveryEnabled(),
      lookbackHours,
      accounts: userIds.length,
      truncated,
      d1,
      d2Projected,
      d2Due,
      rows,
    };
  },
});

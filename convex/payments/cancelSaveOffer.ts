/**
 * Cancel save offer.
 *
 * A Pro Monthly subscriber who schedules a cancellation in the Dodo portal
 * and picks "too expensive" as the reason gets one email: switch to Pro Yearly
 * at CANCEL_SAVE_OFFER_PRICE_CENTS for the first year instead of cancelling.
 * The button opens Settings → Account, where the switch quotes the exact
 * charge (in the subscriber's currency, less the unused part of the month)
 * before anything is paid. Accepting runs the "pro_annual_save" plan change in
 * payments/billing.ts, which sends the Dodo code kept on the server.
 *
 * Who is offered (checked by the scan from Convex rows, then by the send
 * against Dodo itself):
 *   - an active Pro Monthly (not the MCP-only Pro) with a cancellation
 *     scheduled at least an hour ago, so the reason Dodo stores with the
 *     cancellation is there to read;
 *   - Dodo's `cancellation_feedback` is exactly `too_expensive`;
 *   - at least 48 hours of the paid month left;
 *   - no other covering plan on the account;
 *   - never offered before (one `sent` row per user, ever);
 *   - not while a public promotion runs on Pro Yearly (it is the better deal
 *     and has its own emails);
 *   - the usual marketing gates: an address, no suppression or unsubscribe,
 *     no account deletion in progress.
 *
 * One ledger row per subscription looked at (`cancelSaveOffers`):
 *   claimed   inserted by the scan in the transaction that schedules the send;
 *   sent      Resend accepted the email; the offer is open until offerEndsAt;
 *   declined  not offered (reason); the subscription is never looked at again;
 *   abandoned a send that never settled within 6 hours; nothing went out;
 *   accepted  the switch went to Dodo.
 *
 * Accepting has two Dodo steps: change the plan, then withdraw the scheduled
 * cancellation. The plan changes first, so a failure part-way never leaves a
 * monthly plan un-cancelled: at worst Pro Yearly is paid for and the
 * cancellation still stands, which ends it after the paid year, not before.
 * The cancellation is withdrawn only once Dodo shows the Pro Yearly product;
 * the row keeps `uncancelPendingSince` until then and every scan retries it.
 *
 * Sending needs CANCEL_SAVE_OFFER_DISCOUNT_CODE; CANCEL_SAVE_OFFER_DISABLED
 * set to exactly "true" stops new offers. Without either, or without a Resend
 * key, the scan claims nothing and only counts.
 */

import { v } from "convex/values";
import {
  internalAction,
  internalMutation,
  internalQuery,
  query,
  type MutationCtx,
  type QueryCtx,
} from "../_generated/server";
import { internal } from "../_generated/api";
import type { Doc } from "../_generated/dataModel";
import { activePromoFor } from "../../shared/promo-campaign";
import { isAccountDeleting } from "../accountDeletion/guard";
import { PRODUCT_CATALOG } from "../config/productCatalog";
import { findEmailSuppression } from "../emailSuppressions";
import { resolveUserId } from "../lib/auth";
import {
  CANCEL_SAVE_OFFER_PRICE_CENTS,
  cancelSaveOfferCode,
  cancelSaveOfferPayloadValidator,
  cancelSaveOfferSending,
} from "../lib/cancelSaveOfferConfig";
import { buildUnsubscribeUrl, listUnsubscribeHeaders } from "../lib/emailUnsubscribe";
import { liveMemberAccount } from "../lib/enterpriseAccounts";
import { ResendSendError, sendResendEmail } from "../lib/resendEmail";
import { getDodoClient } from "./billing";
import { buildCancelSaveOfferEmail } from "./cancelSaveOfferCopy";
import { SEND_SPACING_MS, reserveResendSlotWithOccRetry, resendPacingWaitMs } from "./subscriptionEmails";
import { isCancellationScheduled, isCoveringAt } from "./subscriptionHelpers";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/** The reason Dodo stores is read only after the cancellation has settled. */
export const CANCEL_SAVE_OFFER_QUIET_MS = HOUR_MS;
/** A monthly period is at most 31 days; older scheduled cancels are past their period. */
export const CANCEL_SAVE_OFFER_LOOKBACK_MS = 35 * DAY_MS;
/** Offered only with this much of the paid month left. */
export const CANCEL_SAVE_OFFER_MIN_ACCESS_LEFT_MS = 48 * HOUR_MS;
export const CANCEL_SAVE_OFFER_CLAIM_LEASE_MS = 30 * MINUTE_MS;
export const CANCEL_SAVE_OFFER_CLAIM_MAX_AGE_MS = 6 * HOUR_MS;
/** An accepted switch Dodo still shows as Pro Monthly this long after the offer closed never applied. */
export const CANCEL_SAVE_OFFER_UNCANCEL_GIVE_UP_MS = DAY_MS;
/**
 * A withdrawal still blocked this long after the switch (the plan-change
 * webhook never arrived, or Dodo cannot be read) is settled and reported for
 * a person to finish, instead of being retried by every scan forever.
 */
export const CANCEL_SAVE_OFFER_UNCANCEL_STUCK_MS = DAY_MS;
/**
 * For this long after the switch, a withdrawal that has to wait tries again
 * every SAVE_OFFER_UNCANCEL_FOLLOW_UP_MS rather than at the next scan, so the
 * dialog's "usually within a minute" holds. Later the 30-minute scan retries.
 */
export const SAVE_OFFER_UNCANCEL_FAST_WINDOW_MS = 10 * MINUTE_MS;
export const SAVE_OFFER_UNCANCEL_FOLLOW_UP_MS = MINUTE_MS;
export const CANCEL_SAVE_OFFER_SCAN_BATCH = 50;
/** Dodo's cancellation reason for "too expensive". */
export const TOO_EXPENSIVE = "too_expensive";

const MARKETING_FROM = "World Monitor <news@worldmonitor.app>";
const APP_ORIGIN = "https://www.worldmonitor.app";
const ENGAGEMENT_KIND = "cancel_save_offer";
const RESEND_TAG_VALUE = /^[A-Za-z0-9_-]{1,256}$/;

const PRO_MONTHLY = PRODUCT_CATALOG.pro_monthly!;
const PRO_ANNUAL = PRODUCT_CATALOG.pro_annual!;

export type DeclineReason =
  | "not_pro_monthly"
  | "not_scheduled"
  | "too_late"
  | "other_plan"
  | "already_offered"
  | "offer_in_flight"
  | "account_deleting"
  | "no_email"
  | "suppressed"
  | "reason_not_price"
  | "dodo_mismatch";

type SendArgs = { userId: string; dodoSubscriptionId: string };

function ctaUrl(): string {
  const params = new URLSearchParams({
    settings: "account",
    utm_source: "email",
    utm_medium: "lifecycle",
    utm_campaign: "cancel-save-offer",
  });
  return `${APP_ORIGIN}/dashboard?${params.toString()}`;
}

function logEvent(event: string, args: SendArgs, extra: Record<string, unknown> = {}): void {
  console.log(JSON.stringify({ event, ...args, ...extra }));
}

/** Any covering plan on the account other than this subscription. */
async function hasOtherPaidAccess(
  ctx: QueryCtx | MutationCtx,
  userId: string,
  dodoSubscriptionId: string,
  now: number,
): Promise<boolean> {
  const [subscriptions, entitlement, enterpriseAccount] = await Promise.all([
    ctx.db.query("subscriptions").withIndex("by_userId", (q) => q.eq("userId", userId)).collect(),
    ctx.db.query("entitlements").withIndex("by_userId", (q) => q.eq("userId", userId)).first(),
    liveMemberAccount(ctx, userId, now),
  ]);
  if (subscriptions.some((s) => s.dodoSubscriptionId !== dodoSubscriptionId && isCoveringAt(s, now))) return true;
  if (enterpriseAccount) return true;
  return (entitlement?.compUntil ?? 0) > now;
}

/**
 * Convex-side eligibility, shared by the scan and the send. The send adds the
 * Dodo checks (reason, live product, live cancellation) on top.
 */
async function evaluate(
  ctx: QueryCtx | MutationCtx,
  sub: Doc<"subscriptions">,
  now: number,
  mode: "scan" | "send",
): Promise<{ ok: true; email: string } | { ok: false; reason: DeclineReason }> {
  // First, so an account being deleted never gets a ledger row written for it.
  if (await isAccountDeleting(ctx, sub.userId)) return { ok: false, reason: "account_deleting" };
  if (sub.planKey !== "pro_monthly" || sub.dodoProductId !== PRO_MONTHLY.dodoProductId) {
    return { ok: false, reason: "not_pro_monthly" };
  }
  if (!isCancellationScheduled(sub)) return { ok: false, reason: "not_scheduled" };
  if (sub.currentPeriodEnd - now < CANCEL_SAVE_OFFER_MIN_ACCESS_LEFT_MS) return { ok: false, reason: "too_late" };
  const ledger = await ctx.db
    .query("cancelSaveOffers")
    .withIndex("by_userId", (q) => q.eq("userId", sub.userId))
    .collect();
  if (ledger.some((row) => row.status === "sent" || row.status === "accepted")) {
    return { ok: false, reason: "already_offered" };
  }
  // Another claim still being sent: wait for it. If it ends without an email
  // (declined or abandoned), this subscription can still be offered.
  if (ledger.some((row) => row.status === "claimed" && (mode === "scan" || row.dodoSubscriptionId !== sub.dodoSubscriptionId))) {
    return { ok: false, reason: "offer_in_flight" };
  }
  if (await hasOtherPaidAccess(ctx, sub.userId, sub.dodoSubscriptionId, now)) return { ok: false, reason: "other_plan" };
  const user = await ctx.db.query("users").withIndex("by_userId", (q) => q.eq("userId", sub.userId)).first();
  const email = user?.email?.trim() ?? "";
  if (!email.includes("@")) return { ok: false, reason: "no_email" };
  if (await findEmailSuppression(ctx, email)) return { ok: false, reason: "suppressed" };
  return { ok: true, email };
}

function publicPromoRunning(now: number): boolean {
  return activePromoFor(PRO_ANNUAL.dodoProductId!, now) !== null;
}

/** New offers go out: configured, switched on, a Resend key, no public promotion. */
function sendingEnabled(now: number): boolean {
  return cancelSaveOfferSending() && Boolean(process.env.RESEND_API_KEY) && !publicPromoRunning(now);
}

/**
 * Pro Monthly subscriptions whose cancellation was scheduled within the
 * lookback and at least the quiet hour ago, and that have no ledger row yet.
 * The scan and its read-only preview walk the same list.
 */
async function unseenCandidates(ctx: QueryCtx | MutationCtx, now: number): Promise<Doc<"subscriptions">[]> {
  const rows = await ctx.db
    .query("subscriptions")
    .withIndex("by_status_cancelScheduledAt", (q) =>
      q.eq("status", "active")
        .gte("cancelScheduledAt", now - CANCEL_SAVE_OFFER_LOOKBACK_MS)
        .lte("cancelScheduledAt", now - CANCEL_SAVE_OFFER_QUIET_MS),
    )
    .take(500);
  const unseen: Doc<"subscriptions">[] = [];
  for (const sub of rows) {
    if (sub.planKey !== "pro_monthly") continue;
    const seen = await ctx.db
      .query("cancelSaveOffers")
      .withIndex("by_subscription", (q) => q.eq("dodoSubscriptionId", sub.dodoSubscriptionId))
      .first();
    if (!seen) unseen.push(sub);
  }
  return unseen;
}

type ScanResult = {
  sending: boolean;
  considered: number;
  scheduled: number;
  declined: Partial<Record<DeclineReason, number>>;
  retried: number;
  abandoned: number;
  uncancelRetried: number;
};

/**
 * Every 30 minutes. Claims and schedules new offers, re-sends claims that
 * never settled, and finishes accepted switches whose cancellation Dodo still
 * shows. With sending off it only counts and still finishes accepted switches.
 */
export const runCancelSaveOfferScan = internalMutation({
  args: {},
  handler: async (ctx): Promise<ScanResult> => {
    const now = Date.now();
    const sending = sendingEnabled(now);
    const result: ScanResult = { sending, considered: 0, scheduled: 0, declined: {}, retried: 0, abandoned: 0, uncancelRetried: 0 };

    let slot = 0;
    for (const sub of await unseenCandidates(ctx, now)) {
      result.considered += 1;
      const verdict = await evaluate(ctx, sub, now, "scan");
      if (!verdict.ok) {
        result.declined[verdict.reason] = (result.declined[verdict.reason] ?? 0) + 1;
        // Permanent answers are written down so the subscription is not read
        // again; ones that can change (an address added, a deletion undone)
        // are not.
        if (sending && (verdict.reason === "not_pro_monthly" || verdict.reason === "too_late" || verdict.reason === "already_offered")) {
          await ctx.db.insert("cancelSaveOffers", {
            userId: sub.userId,
            dodoSubscriptionId: sub.dodoSubscriptionId,
            status: "declined",
            reason: verdict.reason,
            claimedAt: now,
          });
        }
        continue;
      }
      if (!sending || result.scheduled >= CANCEL_SAVE_OFFER_SCAN_BATCH) continue;
      await ctx.db.insert("cancelSaveOffers", {
        userId: sub.userId,
        dodoSubscriptionId: sub.dodoSubscriptionId,
        status: "claimed",
        claimedAt: now,
      });
      await ctx.scheduler.runAfter(slot * SEND_SPACING_MS, internal.payments.cancelSaveOffer.sendCancelSaveOffer, {
        userId: sub.userId,
        dodoSubscriptionId: sub.dodoSubscriptionId,
      });
      slot += 1;
      result.scheduled += 1;
    }

    // Claims that never settled: send again inside the retry window, else give
    // up. The window runs from the first claim (the row's creation); claimedAt
    // is the lease and moves with each retry.
    const stale = await ctx.db
      .query("cancelSaveOffers")
      .withIndex("by_status_claimedAt", (q) => q.eq("status", "claimed").lte("claimedAt", now - CANCEL_SAVE_OFFER_CLAIM_LEASE_MS))
      .take(100);
    for (const row of stale) {
      const expired = now - row._creationTime > CANCEL_SAVE_OFFER_CLAIM_MAX_AGE_MS;
      if (!sending || expired) {
        if (expired) {
          await ctx.db.patch(row._id, { status: "abandoned", payload: undefined });
          result.abandoned += 1;
        }
        continue;
      }
      await ctx.db.patch(row._id, { claimedAt: now });
      await ctx.scheduler.runAfter(slot * SEND_SPACING_MS, internal.payments.cancelSaveOffer.sendCancelSaveOffer, {
        userId: row.userId,
        dodoSubscriptionId: row.dodoSubscriptionId,
      });
      slot += 1;
      result.retried += 1;
    }

    // Accepted switches whose cancellation is not withdrawn yet. Runs even
    // with sending off: these subscribers already paid for the year.
    const pending = await ctx.db
      .query("cancelSaveOffers")
      .withIndex("by_uncancelPendingSince", (q) => q.gte("uncancelPendingSince", 0))
      .take(200);
    for (const row of pending) {
      if (row.status !== "accepted") continue;
      await ctx.scheduler.runAfter(0, internal.payments.cancelSaveOffer.completeSaveOfferUncancel, {
        userId: row.userId,
        dodoSubscriptionId: row.dodoSubscriptionId,
      });
      result.uncancelRetried += 1;
    }

    console.log(JSON.stringify({ event: "cancel_save_offer_scan", ...result }));
    return result;
  },
});

type SendContext =
  | { ok: true; email: string; claim: Doc<"cancelSaveOffers"> }
  | { ok: false; reason: DeclineReason | "no_claim" | "no_subscription" };

export const getCancelSaveOfferSendContext = internalQuery({
  args: { userId: v.string(), dodoSubscriptionId: v.string() },
  handler: async (ctx, args): Promise<SendContext> => {
    const claim = await ctx.db
      .query("cancelSaveOffers")
      .withIndex("by_subscription", (q) => q.eq("dodoSubscriptionId", args.dodoSubscriptionId))
      .first();
    if (!claim || claim.status !== "claimed" || claim.userId !== args.userId) return { ok: false, reason: "no_claim" };
    const sub = await ctx.db
      .query("subscriptions")
      .withIndex("by_dodoSubscriptionId", (q) => q.eq("dodoSubscriptionId", args.dodoSubscriptionId))
      .first();
    if (!sub || sub.userId !== args.userId) return { ok: false, reason: "no_subscription" };
    const verdict = await evaluate(ctx, sub, Date.now(), "send");
    return verdict.ok ? { ok: true, email: verdict.email, claim } : verdict;
  },
});

async function openClaim(ctx: MutationCtx, args: SendArgs): Promise<Doc<"cancelSaveOffers"> | null> {
  const row = await ctx.db
    .query("cancelSaveOffers")
    .withIndex("by_subscription", (q) => q.eq("dodoSubscriptionId", args.dodoSubscriptionId))
    .first();
  return row && row.status === "claimed" && row.userId === args.userId ? row : null;
}

type StoredPayload = typeof cancelSaveOfferPayloadValidator.type;

/** Stores the email once and hands back what the claim holds, so every attempt posts the same request. */
export const storeCancelSaveOfferPayload = internalMutation({
  args: { userId: v.string(), dodoSubscriptionId: v.string(), offerEndsAt: v.number(), payload: cancelSaveOfferPayloadValidator },
  handler: async (ctx, args): Promise<{ payload: StoredPayload; offerEndsAt: number } | null> => {
    const claim = await openClaim(ctx, args);
    if (!claim) return null;
    if (claim.payload && claim.offerEndsAt !== undefined) return { payload: claim.payload, offerEndsAt: claim.offerEndsAt };
    await ctx.db.patch(claim._id, { payload: args.payload, offerEndsAt: args.offerEndsAt });
    return { payload: args.payload, offerEndsAt: args.offerEndsAt };
  },
});

export const markCancelSaveOfferSent = internalMutation({
  args: { userId: v.string(), dodoSubscriptionId: v.string() },
  handler: async (ctx, args): Promise<boolean> => {
    const claim = await openClaim(ctx, args);
    if (!claim) return false;
    await ctx.db.patch(claim._id, { status: "sent", sentAt: Date.now(), payload: undefined });
    return true;
  },
});

/** Not offered: kept so the subscription is not looked at again. */
export const declineCancelSaveOffer = internalMutation({
  args: { userId: v.string(), dodoSubscriptionId: v.string(), reason: v.string() },
  handler: async (ctx, args): Promise<void> => {
    const claim = await openClaim(ctx, args);
    if (claim) await ctx.db.patch(claim._id, { status: "declined", reason: args.reason, payload: undefined });
  },
});

/** A gate that can clear (sending switched off): drop the claim so a later scan looks again. */
export const releaseCancelSaveOfferClaim = internalMutation({
  args: { userId: v.string(), dodoSubscriptionId: v.string() },
  handler: async (ctx, args): Promise<void> => {
    const claim = await openClaim(ctx, args);
    if (claim && !claim.payload) await ctx.db.delete(claim._id);
  },
});

/** The Dodo fields the offer reads. `cancellation_feedback` is not in the SDK's types. */
type RemoteSubscription = {
  status?: string;
  product_id?: string;
  cancel_at_next_billing_date?: boolean;
  next_billing_date?: string;
  cancellation_feedback?: string | null;
};

/** Gates that can clear later: the claim is dropped so a later scan looks again. Anything else declines. */
const RELEASE_REASONS: ReadonlySet<string> = new Set(["disabled", "no_subscription", "no_email"]);

function isoMs(value: string | undefined): number | null {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Sends one claimed offer. A thrown error leaves the claim for the scan to
 * send again; a definite "no" declines it so it is never looked at again.
 */
export const sendCancelSaveOffer = internalAction({
  args: { userId: v.string(), dodoSubscriptionId: v.string() },
  handler: async (ctx, args): Promise<{ sent: boolean; reason?: string }> => {
    const decline = async (reason: string) => {
      await ctx.runMutation(internal.payments.cancelSaveOffer.declineCancelSaveOffer, { ...args, reason });
      logEvent("cancel_save_offer_declined", args, { reason });
      return { sent: false, reason };
    };
    const release = async (reason: string) => {
      await ctx.runMutation(internal.payments.cancelSaveOffer.releaseCancelSaveOfferClaim, args);
      logEvent("cancel_save_offer_released", args, { reason });
      return { sent: false, reason };
    };
    const resolve = async (): Promise<SendContext | { ok: false; reason: "disabled" }> => {
      if (!sendingEnabled(Date.now())) return { ok: false, reason: "disabled" };
      return ctx.runQuery(internal.payments.cancelSaveOffer.getCancelSaveOfferSendContext, args);
    };
    const settleNotOk = async (reason: string) => {
      if (reason === "no_claim") return { sent: false, reason };
      return RELEASE_REASONS.has(reason) ? release(reason) : decline(reason);
    };

    const first = await resolve();
    if (!first.ok) return settleNotOk(first.reason);

    // The reason and the live plan come from Dodo, never from our copy of it.
    let remote: RemoteSubscription;
    try {
      remote = (await getDodoClient({ timeout: 15_000, maxRetries: 1 }).subscriptions.retrieve(
        args.dodoSubscriptionId,
      )) as unknown as RemoteSubscription;
    } catch (err) {
      throw new Error(`[cancel-save-offer] Dodo retrieve failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    const endsAt = isoMs(remote.next_billing_date);
    if (
      remote.status !== "active" ||
      remote.product_id !== PRO_MONTHLY.dodoProductId ||
      remote.cancel_at_next_billing_date !== true ||
      endsAt === null
    ) {
      return decline("dodo_mismatch");
    }
    if (endsAt - Date.now() < CANCEL_SAVE_OFFER_MIN_ACCESS_LEFT_MS) return decline("too_late");
    if (remote.cancellation_feedback !== TOO_EXPENSIVE) return decline("reason_not_price");

    const slotAt = await reserveResendSlotWithOccRetry(() =>
      ctx.runMutation(internal.payments.subscriptionEmails.reserveResendSlot, {}),
    );
    const waitMs = resendPacingWaitMs(slotAt, Date.now());
    if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));

    const ready = await resolve();
    if (!ready.ok) return settleNotOk(ready.reason);

    const unsubscribeUrl = await buildUnsubscribeUrl(args.userId, "marketing");
    const built = buildCancelSaveOfferEmail({
      offerCents: CANCEL_SAVE_OFFER_PRICE_CENTS,
      listCents: PRO_ANNUAL.priceCents!,
      monthlyCents: PRO_MONTHLY.priceCents!,
      offerEndsAtMs: endsAt,
      ctaUrl: ctaUrl(),
      unsubscribeUrl,
    });
    const stored = await ctx.runMutation(internal.payments.cancelSaveOffer.storeCancelSaveOfferPayload, {
      ...args,
      offerEndsAt: endsAt,
      payload: { to: ready.email, subject: built.subject, html: built.html, text: built.text, unsubscribeUrl },
    });
    if (!stored) return { sent: false, reason: "no_claim" };
    const payload = stored.payload;
    if (payload.to.trim().toLowerCase() !== ready.email.trim().toLowerCase()) {
      // An earlier attempt's email to an address the account has replaced:
      // it cannot be rewritten under the same idempotency key.
      await ctx.runMutation(internal.payments.cancelSaveOffer.declineCancelSaveOffer, { ...args, reason: "address_changed" });
      return { sent: false, reason: "address_changed" };
    }

    let result: Awaited<ReturnType<typeof sendResendEmail>>;
    try {
      result = await sendResendEmail(ctx, {
        apiKey: process.env.RESEND_API_KEY!,
        from: MARKETING_FROM,
        to: payload.to,
        subject: payload.subject,
        html: payload.html,
        text: payload.text,
        purpose: "marketing",
        headers: listUnsubscribeHeaders(payload.unsubscribeUrl),
        ...(RESEND_TAG_VALUE.test(args.userId)
          ? { tags: [{ name: "wm_uid", value: args.userId }, { name: "wm_kind", value: ENGAGEMENT_KIND }] }
          : {}),
        idempotencyKey: `cancel-save-offer/${args.userId}/${args.dodoSubscriptionId}`,
        // After a rate-limit wait: still eligible, and still the same address
        // (the stored email cannot be re-addressed under this idempotency key).
        stillWanted: async () => {
          const current = await resolve();
          return current.ok && current.email.trim().toLowerCase() === payload.to.trim().toLowerCase();
        },
      });
    } catch (err) {
      const detail = err instanceof ResendSendError ? `Resend ${err.status}` : err instanceof Error ? err.message : String(err);
      throw new Error(`[cancel-save-offer] send failed: ${detail}`);
    }
    if (!result.sent) return release(result.reason);

    await ctx.runMutation(internal.payments.cancelSaveOffer.markCancelSaveOfferSent, args);
    logEvent("cancel_save_offer_sent", args, { offerEndsAt: stored.offerEndsAt });
    return { sent: true };
  },
});

// ---------------------------------------------------------------------------
// Taking the offer
// ---------------------------------------------------------------------------

/**
 * One rule for Settings and the switch: an offer is open until it closes,
 * while sent, or while accepted with a change that may not have applied (a
 * timeout or a payment still settling), so the user can try again. The
 * runner's own checks stop a second change once Dodo shows Pro Yearly.
 */
function isOfferOpen(row: Doc<"cancelSaveOffers">, now: number): boolean {
  if ((row.offerEndsAt ?? 0) <= now) return false;
  return row.status === "sent" || (row.status === "accepted" && row.uncancelPendingSince !== undefined);
}

/** The user's open offer, if any. */
async function openOffer(ctx: QueryCtx | MutationCtx, userId: string, now: number): Promise<Doc<"cancelSaveOffers"> | null> {
  const rows = await ctx.db
    .query("cancelSaveOffers")
    .withIndex("by_userId", (q) => q.eq("userId", userId))
    .collect();
  return rows.find((row) => isOfferOpen(row, now)) ?? null;
}

async function offerRow(
  ctx: QueryCtx | MutationCtx,
  args: SendArgs,
): Promise<Doc<"cancelSaveOffers"> | null> {
  const row = await ctx.db
    .query("cancelSaveOffers")
    .withIndex("by_subscription", (q) => q.eq("dodoSubscriptionId", args.dodoSubscriptionId))
    .first();
  return row && row.userId === args.userId ? row : null;
}

/**
 * For the plan-change runner: the discount to send for this user's
 * subscription, or null when there is no open offer for it (isOfferOpen).
 */
export const getSaveOfferForSwitch = internalQuery({
  args: { userId: v.string(), dodoSubscriptionId: v.string() },
  handler: async (ctx, args): Promise<{ discountCode: string; priceCents: number } | null> => {
    const code = cancelSaveOfferCode();
    if (!code) return null;
    const row = await offerRow(ctx, args);
    return row && isOfferOpen(row, Date.now()) ? { discountCode: code, priceCents: CANCEL_SAVE_OFFER_PRICE_CENTS } : null;
  },
});

/**
 * Recorded just before the change goes out, so a crash after it still has the
 * scan withdraw the cancellation. True only when this call made the row
 * accepted: only that caller may reopen it (reopenSaveOffer). A retry on a row
 * an earlier confirm already accepted gets false, so its failure can never
 * erase the earlier change's pending withdrawal.
 */
export const markSaveOfferAccepted = internalMutation({
  args: { userId: v.string(), dodoSubscriptionId: v.string() },
  handler: async (ctx, args): Promise<boolean> => {
    const row = await offerRow(ctx, args);
    if (!row || row.status !== "sent") return false;
    const now = Date.now();
    await ctx.db.patch(row._id, { status: "accepted", acceptedAt: now, uncancelPendingSince: now });
    return true;
  },
});

/** The change this confirm sent was refused, or never went out: the offer is open again. */
export const reopenSaveOffer = internalMutation({
  args: { userId: v.string(), dodoSubscriptionId: v.string() },
  handler: async (ctx, args): Promise<void> => {
    const row = await offerRow(ctx, args);
    if (!row || row.status !== "accepted" || row.uncancelPendingSince === undefined) return;
    await ctx.db.patch(row._id, { status: "sent", acceptedAt: undefined, uncancelPendingSince: undefined });
  },
});

/** First attempt at withdrawing the cancellation, shortly after the change went out. */
export const SAVE_OFFER_UNCANCEL_FIRST_DELAY_MS = 20_000;
export const scheduleSaveOfferUncancel = internalMutation({
  args: { userId: v.string(), dodoSubscriptionId: v.string() },
  handler: async (ctx, args): Promise<void> => {
    await ctx.scheduler.runAfter(
      SAVE_OFFER_UNCANCEL_FIRST_DELAY_MS,
      internal.payments.cancelSaveOffer.completeSaveOfferUncancel,
      args,
    );
  },
});

export const settleSaveOfferUncancel = internalMutation({
  args: { userId: v.string(), dodoSubscriptionId: v.string(), outcome: v.string() },
  handler: async (ctx, args): Promise<void> => {
    const row = await offerRow(ctx, args);
    if (!row || row.status !== "accepted") return;
    await ctx.db.patch(row._id, { uncancelPendingSince: undefined, uncancelOutcome: args.outcome });
  },
});

export const getAcceptedSaveOffer = internalQuery({
  args: { userId: v.string(), dodoSubscriptionId: v.string() },
  handler: async (ctx, args): Promise<{ row: Doc<"cancelSaveOffers">; cancelScheduledAt: number | null; planKey: string | null } | null> => {
    const row = await offerRow(ctx, args);
    if (!row || row.status !== "accepted") return null;
    const sub = await ctx.db
      .query("subscriptions")
      .withIndex("by_dodoSubscriptionId", (q) => q.eq("dodoSubscriptionId", args.dodoSubscriptionId))
      .first();
    return { row, cancelScheduledAt: sub?.cancelScheduledAt ?? null, planKey: sub?.planKey ?? null };
  },
});

/**
 * Withdraws the scheduled cancellation of an accepted switch, but only once
 * Dodo shows the Pro Yearly product: a cancellation on a monthly plan is
 * never withdrawn. Safe to run any number of times.
 *
 * Dodo does not say when a cancellation was scheduled, so a cancellation the
 * subscriber makes after switching looks the same as the one the switch
 * carried over. Two rules keep a new one from being withdrawn:
 * - `inline` is the call made by the switch itself, right after Dodo accepts
 *   the change, while the subscriber is still on the confirm dialog.
 * - Any later attempt waits until the plan-change webhook has moved the stored
 *   subscription to Pro Yearly. From then on, a new cancellation shows up as a
 *   cancelScheduledAt after the acceptance and is left alone.
 */
export const completeSaveOfferUncancel = internalAction({
  args: { userId: v.string(), dodoSubscriptionId: v.string(), inline: v.optional(v.boolean()) },
  handler: async (ctx, { inline, ...args }): Promise<{ outcome: string }> => {
    const accepted = await ctx.runQuery(internal.payments.cancelSaveOffer.getAcceptedSaveOffer, args);
    const row = accepted?.row;
    if (!row || row.uncancelPendingSince === undefined) return { outcome: "nothing_pending" };
    const pendingSince = row.uncancelPendingSince;
    const now = Date.now();
    const stuck = now - pendingSince > CANCEL_SAVE_OFFER_UNCANCEL_STUCK_MS;
    const settle = async (outcome: string) => {
      await ctx.runMutation(internal.payments.cancelSaveOffer.settleSaveOfferUncancel, { ...args, outcome });
      logEvent("cancel_save_offer_uncancel", args, { outcome });
      return { outcome };
    };
    // Settled and reported: a person has to finish this one in the Dodo dashboard.
    const settleForPerson = async (outcome: string, detail: Record<string, unknown> = {}) => {
      console.error(JSON.stringify({ event: "cancel_save_offer_uncancel_needs_attention", ...args, outcome, ...detail }));
      return settle(outcome);
    };
    // Waiting: the next attempt comes from a quick follow-up shortly after the
    // switch (not for the inline call, whose follow-up is already scheduled),
    // and from the 30-minute scan after that.
    const wait = async (outcome: string) => {
      logEvent("cancel_save_offer_uncancel", args, { outcome });
      if (!inline && now - pendingSince < SAVE_OFFER_UNCANCEL_FAST_WINDOW_MS) {
        await ctx.scheduler.runAfter(SAVE_OFFER_UNCANCEL_FOLLOW_UP_MS, internal.payments.cancelSaveOffer.completeSaveOfferUncancel, args);
      }
      return { outcome };
    };

    const client = getDodoClient({ timeout: 15_000, maxRetries: 1 });
    let remote: RemoteSubscription;
    try {
      remote = (await client.subscriptions.retrieve(args.dodoSubscriptionId)) as unknown as RemoteSubscription;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (stuck) return settleForPerson("dodo_unreadable", { error: message });
      throw new Error(`[cancel-save-offer] Dodo retrieve failed: ${message}`);
    }
    if (remote.product_id === PRO_ANNUAL.dodoProductId) {
      if (remote.cancel_at_next_billing_date === true && !inline && accepted.planKey !== "pro_annual") {
        return stuck ? settleForPerson("sync_never_arrived") : wait("waiting_for_sync");
      }
      // A cancellation scheduled after the switch is the subscriber's new
      // decision (Dodo cleared the old one with the change): it stands.
      const recancelled = accepted.cancelScheduledAt !== null && accepted.cancelScheduledAt > (row.acceptedAt ?? 0);
      if (remote.cancel_at_next_billing_date === true && recancelled) return settle("cancelled_again");
      if (remote.cancel_at_next_billing_date === true) {
        await client.subscriptions.update(args.dodoSubscriptionId, { cancel_at_next_billing_date: false });
        return settle("withdrawn");
      }
      return settle("already_clear");
    }
    // Still an active Pro Monthly but no longer cancelling: the subscriber
    // asked to leave and would now be charged for another month. The switch
    // never withdraws a monthly cancellation, so this needs a person. Not
    // judged by the inline call, made before Dodo has settled the change.
    if (!inline && remote.status === "active" && remote.cancel_at_next_billing_date !== true) {
      return settleForPerson("monthly_cancel_lost", { product: remote.product_id ?? null, status: remote.status ?? null });
    }
    // Still Pro Monthly: the change is waiting on its payment or never applied.
    // Past the offer's close the paid month is over; the cancellation stands.
    if ((row.offerEndsAt ?? 0) + CANCEL_SAVE_OFFER_UNCANCEL_GIVE_UP_MS < now) {
      return settle("switch_never_applied");
    }
    return wait("waiting_for_switch");
  },
});

/** Settings → Account: the signed-in user's open offer, or null. */
export const getMySaveOffer = query({
  args: {},
  handler: async (ctx): Promise<{ priceCents: number; listCents: number; offerEndsAt: number } | null> => {
    const userId = await resolveUserId(ctx);
    if (!userId) return null;
    if (!cancelSaveOfferCode()) return null;
    const now = Date.now();
    const offer = await openOffer(ctx, userId, now);
    if (!offer) return null;
    const sub = await ctx.db
      .query("subscriptions")
      .withIndex("by_dodoSubscriptionId", (q) => q.eq("dodoSubscriptionId", offer.dodoSubscriptionId))
      .first();
    // Withdrawn in the portal, or already switched: nothing to offer.
    if (!sub || sub.userId !== userId || sub.planKey !== "pro_monthly" || !isCancellationScheduled(sub)) return null;
    return { priceCents: CANCEL_SAVE_OFFER_PRICE_CENTS, listCents: PRO_ANNUAL.priceCents!, offerEndsAt: offer.offerEndsAt! };
  },
});

/**
 * Read-only count of what a live scan would offer now, without the Dodo
 * reason check: the scan's candidates, quiet hour and ledger skip included.
 */
export const previewCancelSaveOffer = internalQuery({
  args: {},
  handler: async (ctx) => {
    const now = Date.now();
    const tally: Record<string, number> = {};
    for (const sub of await unseenCandidates(ctx, now)) {
      const verdict = await evaluate(ctx, sub, now, "scan");
      const key = verdict.ok ? "would_check_reason" : verdict.reason;
      tally[key] = (tally[key] ?? 0) + 1;
    }
    return { sending: sendingEnabled(now), publicPromoRunning: publicPromoRunning(now), tally };
  },
});

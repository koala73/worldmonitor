/**
 * Pro Monthly → Pro Yearly in-place switch nudges (#12150).
 *
 * Two lifecycle emails, sent once each per subscription, timed from the
 * subscription's FIRST succeeded paid charge:
 *
 *   day14  ~14 days in: the buyer has experienced Pro for two weeks and is
 *          well before the Month-2 renewal.
 *   day25  ~25 days in: a few days before Month-2 billing, only while the
 *          subscription is still an active Pro Monthly and not switched.
 *
 * The audience is exactly what Settings' own switch accepts: the pure guard
 * `selectPlanChangeCandidate("pro_annual", …)` from payments/billing.ts is
 * the core of the decision, extended with the exclusions the guard does not
 * see (an on_hold sibling, a comp floor, a scheduled cancel recorded only as
 * `cancelScheduledAt`, suppressions, an in-progress deletion, an Enterprise
 * seat).
 *
 * Idempotency lives in `monthlySwitchNudgeEmails`, one row per
 * (dodoSubscriptionId, stage): the daily scan inserts the claim in the same
 * transaction that schedules the send, so overlapping ticks can never
 * schedule a stage twice, and the hot `subscriptions` documents are never
 * written for this. A claim whose send fails is retried by a later scan for
 * up to CLAIM_RETRY_MAX_AGE_MS, then abandoned; the Resend idempotency key is
 * fixed per (subscription, stage), so a repeat cannot deliver twice.
 *
 * Gated OFF by default: nothing is claimed or sent unless
 * MONTHLY_SWITCH_NUDGE_ENABLED is exactly "true" (flipped only after #12146's
 * $239/yr Pro Annual price is live) and RESEND_API_KEY is set.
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
import { isAccountDeleting } from "../accountDeletion/guard";
import { PRODUCT_CATALOG } from "../config/productCatalog";
import { findEmailSuppression } from "../emailSuppressions";
import { buildUnsubscribeUrl, listUnsubscribeHeaders } from "../lib/emailUnsubscribe";
import { liveMemberAccount } from "../lib/enterpriseAccounts";
import { sendResendEmail } from "../lib/resendEmail";
import { selectPlanChangeCandidate } from "./billing";
import { isCancellationScheduled, resolveBillingRecipient } from "./subscriptionHelpers";
import {
  reserveResendSlotWithOccRetry,
  resendPacingWaitMs,
  SEND_SPACING_MS,
} from "./subscriptionEmails";
import {
  buildMonthlySwitchNudgeEmail,
  type MonthlySwitchNudgeStage,
} from "./monthlySwitchNudgeCopy";

const DAY_MS = 86_400_000;
const APP_ORIGIN = "https://www.worldmonitor.app";
const MARKETING_FROM = "World Monitor <news@worldmonitor.app>";
const ENGAGEMENT_KIND = "lifecycle";
const RESEND_TAG_VALUE = /^[A-Za-z0-9_-]{1,256}$/;

/**
 * Convex env flag. OFF unless it is exactly "true": the campaign merges
 * before #12146's Pro Annual repricing is live, and is flipped on after it.
 */
export const MONTHLY_SWITCH_NUDGE_ENABLED_ENV = "MONTHLY_SWITCH_NUDGE_ENABLED";

export function isMonthlySwitchNudgeEnabled(): boolean {
  return process.env[MONTHLY_SWITCH_NUDGE_ENABLED_ENV] === "true";
}

/** Day-14 is sent from 14 days after the first paid charge… */
export const DAY14_MIN_AGE_MS = 14 * DAY_MS;
/** …day-25 from 25 days (5 days before a 30-day Month-2 billing)… */
export const DAY25_MIN_AGE_MS = 25 * DAY_MS;
/** …and neither after a month plus a catch-up week; a lapsed window sends nothing. */
export const NUDGE_MAX_AGE_MS = 35 * DAY_MS;

/** The stage due at this age of the first paid charge, or null outside both windows. */
export function stageForAge(ageMs: number): MonthlySwitchNudgeStage | null {
  if (!Number.isFinite(ageMs) || ageMs < DAY14_MIN_AGE_MS) return null;
  if (ageMs < DAY25_MIN_AGE_MS) return "day14";
  if (ageMs < NUDGE_MAX_AGE_MS) return "day25";
  return null;
}

/**
 * How many of a user's oldest payment events are read to find the first
 * succeeded charge. A monthly subscriber writes ~12 a year, so this covers
 * many years; a user past it is skipped rather than nudged on a guess.
 */
export const FIRST_CHARGE_EVENT_LIMIT = 200;

/** Subscriptions one page of the scan reads. */
export const SUBSCRIPTIONS_PAGE_SIZE = 100;
/** A claim not settled this long after its last attempt may be sent again. */
export const CLAIM_LEASE_MS = 30 * 60_000;
/** After this long an unsettled claim is abandoned: no email, no more retries. */
export const CLAIM_RETRY_MAX_AGE_MS = 6 * 60 * 60_000;

const stageValidator = v.union(v.literal("day14"), v.literal("day25"));

export type NudgeSkipReason =
  | "disabled"
  | "no_api_key"
  | "not_active_pro_monthly"
  | "cancel_scheduled"
  | "account_deleting"
  | "on_hold"
  | "already_switched"
  | "not_switchable"
  | "comped"
  | "no_first_charge"
  | "not_due"
  | "already_sent"
  | "claim_in_flight"
  | "claim_expired"
  | "no_claim"
  | "address_changed"
  | "no_email"
  | "suppressed";

export type SwitchNudgeVerdict =
  | { ok: true; userId: string; email: string; firstChargeAt: number }
  | { ok: false; reason: NudgeSkipReason };

const skip = (reason: NudgeSkipReason): { ok: false; reason: NudgeSkipReason } => ({
  ok: false,
  reason,
});

/**
 * A scheduled cancellation is recorded twice: Dodo's flag in the stored
 * payload, which the switch selection reads, and `cancelScheduledAt`, stamped
 * when the cancel was scheduled. Either one excludes.
 */
function withCancelStamp(sub: Doc<"subscriptions">): Doc<"subscriptions"> {
  if (sub.status !== "active" || sub.cancelScheduledAt === undefined) return sub;
  const payload = (sub.rawPayload ?? {}) as Record<string, unknown>;
  return { ...sub, rawPayload: { ...payload, cancel_at_next_billing_date: true } };
}

/** The subscription's first succeeded charge, paid or not (a $0 one is a comp). */
async function firstSucceededCharge(
  ctx: QueryCtx | MutationCtx,
  sub: Doc<"subscriptions">,
): Promise<Doc<"paymentEvents"> | null> {
  const events = await ctx.db
    .query("paymentEvents")
    .withIndex("by_userId_occurredAt", (q) => q.eq("userId", sub.userId))
    .order("asc")
    .take(FIRST_CHARGE_EVENT_LIMIT);
  for (const event of events) {
    if (event.dodoSubscriptionId !== sub.dodoSubscriptionId) continue;
    if (event.type !== "charge" || event.status !== "succeeded") continue;
    return event;
  }
  return null;
}

/**
 * The one decision function: the scan, the send and tests all call it. It
 * answers for one active Pro Monthly subscription: may it be nudged, to which
 * address, and when was its first paid charge?
 */
export async function evaluateSwitchNudge(
  ctx: QueryCtx | MutationCtx,
  sub: Doc<"subscriptions">,
  now: number,
): Promise<SwitchNudgeVerdict> {
  if (sub.status !== "active" || sub.planKey !== "pro_monthly") {
    return skip("not_active_pro_monthly");
  }
  if (sub.cancelScheduledAt !== undefined || isCancellationScheduled(sub)) {
    return skip("cancel_scheduled");
  }
  if (await isAccountDeleting(ctx, sub.userId)) return skip("account_deleting");

  const siblings = await ctx.db
    .query("subscriptions")
    .withIndex("by_userId", (q) => q.eq("userId", sub.userId))
    .collect();
  // A failed payment Dodo may still retry: the dunning emails own that
  // conversation, and the switch would bill a second relationship.
  if (siblings.some((row) => row.status === "on_hold")) return skip("on_hold");

  const candidate = selectPlanChangeCandidate("pro_annual", siblings.map(withCancelStamp), now);
  if (!candidate.ok) {
    return skip(candidate.reason === "ALREADY_PRO_ANNUAL" ? "already_switched" : "not_switchable");
  }
  // One nudge per account: only the subscription Settings would actually switch.
  if (candidate.dodoSubscriptionId !== sub.dodoSubscriptionId) return skip("not_switchable");

  // An Enterprise seat already carries Pro-level access; no switch to sell.
  if (await liveMemberAccount(ctx, sub.userId, now)) return skip("not_switchable");

  const entitlement = await ctx.db
    .query("entitlements")
    .withIndex("by_userId", (q) => q.eq("userId", sub.userId))
    .first();
  if ((entitlement?.compUntil ?? 0) > now) return skip("comped");

  const firstCharge = await firstSucceededCharge(ctx, sub);
  if (!firstCharge) return skip("no_first_charge");
  // A $0 charge is a comp, not a $39.99 subscription.
  if (firstCharge.amount <= 0) return skip("comped");

  const user = await ctx.db
    .query("users")
    .withIndex("by_userId", (q) => q.eq("userId", sub.userId))
    .first();
  const loginEmail = (user?.normalizedEmail ?? user?.email ?? "").trim();
  const billingEmail = (await resolveBillingRecipient(ctx, sub)).trim();
  const recipient = loginEmail.includes("@")
    ? loginEmail
    : billingEmail.includes("@")
      ? billingEmail
      : null;
  if (!recipient) return skip("no_email");
  // Marketing mail: any suppression on any address this account uses stops it.
  const addresses = new Set(
    [loginEmail, billingEmail]
      .filter((address) => address.includes("@"))
      .map((address) => address.toLowerCase()),
  );
  for (const address of addresses) {
    if (await findEmailSuppression(ctx, address)) return skip("suppressed");
  }

  return { ok: true, userId: sub.userId, email: recipient, firstChargeAt: firstCharge.occurredAt };
}

// ───────────────────────────────────────────────────────────────────────────
// Scan
// ───────────────────────────────────────────────────────────────────────────

type TablePage<T> = { page: T[]; isDone: boolean; continueCursor: string };

/** One page of active subscriptions, in index order. */
export const _activeSubscriptionsPage = internalQuery({
  args: { cursor: v.union(v.string(), v.null()) },
  handler: async (ctx, { cursor }): Promise<TablePage<{ dodoSubscriptionId: string; planKey: string }>> => {
    const page = await ctx.db
      .query("subscriptions")
      .withIndex("by_status", (q) => q.eq("status", "active"))
      .paginate({ cursor, numItems: SUBSCRIPTIONS_PAGE_SIZE });
    return {
      page: page.page.map((sub) => ({ dodoSubscriptionId: sub.dodoSubscriptionId, planKey: sub.planKey })),
      isDone: page.isDone,
      continueCursor: page.continueCursor,
    };
  },
});

type ClaimTally = {
  claimed: Record<MonthlySwitchNudgeStage, number>;
  retried: number;
  skipped: Partial<Record<NudgeSkipReason, number>>;
};

function emptyTally(): ClaimTally {
  return { claimed: { day14: 0, day25: 0 }, retried: 0, skipped: {} };
}

/**
 * Claims and schedules the due stages for one page of active subscriptions.
 * The ledger row and the scheduled send are written in this one transaction,
 * so a concurrent tick sees the claim and schedules nothing.
 */
export const _claimMonthlySwitchNudges = internalMutation({
  args: { dodoSubscriptionIds: v.array(v.string()), slotStart: v.optional(v.number()) },
  handler: async (ctx, args): Promise<ClaimTally & { nextSlot: number }> => {
    const now = Date.now();
    const tally = emptyTally();
    let slot = args.slotStart ?? 0;
    const bump = (reason: NudgeSkipReason) => {
      tally.skipped[reason] = (tally.skipped[reason] ?? 0) + 1;
    };
    const schedule = async (dodoSubscriptionId: string, stage: MonthlySwitchNudgeStage) => {
      await ctx.scheduler.runAfter(
        slot * SEND_SPACING_MS,
        internal.payments.monthlySwitchNudges.sendMonthlySwitchNudge,
        { dodoSubscriptionId, stage },
      );
      slot += 1;
    };

    if (!isMonthlySwitchNudgeEnabled()) return { ...tally, nextSlot: slot };

    for (const dodoSubscriptionId of args.dodoSubscriptionIds) {
      const sub = await ctx.db
        .query("subscriptions")
        .withIndex("by_dodoSubscriptionId", (q) => q.eq("dodoSubscriptionId", dodoSubscriptionId))
        .unique();
      if (!sub) {
        bump("not_active_pro_monthly");
        continue;
      }
      const verdict = await evaluateSwitchNudge(ctx, sub, now);
      if (!verdict.ok) {
        bump(verdict.reason);
        continue;
      }
      const stage = stageForAge(now - verdict.firstChargeAt);
      if (!stage) {
        bump("not_due");
        continue;
      }
      const existing = await ctx.db
        .query("monthlySwitchNudgeEmails")
        .withIndex("by_subscription_stage", (q) =>
          q.eq("dodoSubscriptionId", dodoSubscriptionId).eq("stage", stage),
        )
        .first();
      if (existing) {
        if (existing.status === "sent") {
          bump("already_sent");
          continue;
        }
        if (existing.status === "abandoned") {
          bump("claim_expired");
          continue;
        }
        if (now - existing.claimedAt >= CLAIM_RETRY_MAX_AGE_MS) {
          await ctx.db.patch(existing._id, { status: "abandoned" });
          bump("claim_expired");
          continue;
        }
        if (now - (existing.attemptAt ?? existing.claimedAt) < CLAIM_LEASE_MS) {
          bump("claim_in_flight");
          continue;
        }
        await ctx.db.patch(existing._id, { attemptAt: now });
        await schedule(dodoSubscriptionId, stage);
        tally.retried += 1;
        continue;
      }
      await ctx.db.insert("monthlySwitchNudgeEmails", {
        dodoSubscriptionId,
        userId: sub.userId,
        stage,
        status: "claimed",
        claimedAt: now,
        attemptAt: now,
        email: verdict.email,
      });
      await schedule(dodoSubscriptionId, stage);
      tally.claimed[stage] += 1;
    }
    return { ...tally, nextSlot: slot };
  },
});

/**
 * Daily cron: walk every active subscription once and hand the Pro Monthly
 * ones to the claim step. With the flag off (or no Resend key) it counts
 * nothing and writes nothing.
 */
export const runMonthlySwitchNudgeScan = internalAction({
  args: {},
  handler: async (ctx) => {
    const enabled = isMonthlySwitchNudgeEnabled() && Boolean(process.env.RESEND_API_KEY);
    const tally = emptyTally();
    let pages = 0;
    let nextSlot = 0;
    if (enabled) {
      let cursor: string | null = null;
      while (true) {
        const page: TablePage<{ dodoSubscriptionId: string; planKey: string }> = await ctx.runQuery(
          internal.payments.monthlySwitchNudges._activeSubscriptionsPage,
          { cursor },
        );
        pages += 1;
        const ids = page.page
          .filter((row) => row.planKey === "pro_monthly")
          .map((row) => row.dodoSubscriptionId);
        if (ids.length > 0) {
          const result: ClaimTally & { nextSlot: number } = await ctx.runMutation(
            internal.payments.monthlySwitchNudges._claimMonthlySwitchNudges,
            { dodoSubscriptionIds: ids, slotStart: nextSlot },
          );
          nextSlot = result.nextSlot;
          tally.claimed.day14 += result.claimed.day14;
          tally.claimed.day25 += result.claimed.day25;
          tally.retried += result.retried;
          for (const [reason, count] of Object.entries(result.skipped)) {
            tally.skipped[reason as NudgeSkipReason] =
              (tally.skipped[reason as NudgeSkipReason] ?? 0) + (count ?? 0);
          }
        }
        if (page.isDone) break;
        cursor = page.continueCursor;
      }
    }
    const result = { enabled, pages, ...tally };
    console.log(JSON.stringify({ event: "monthly_switch_nudge_scan", ...result }));
    return result;
  },
});

// ───────────────────────────────────────────────────────────────────────────
// Send
// ───────────────────────────────────────────────────────────────────────────

/** The Settings → Account deep link the switch modal opens (#11463). */
export function monthlySwitchNudgeUrl(stage: MonthlySwitchNudgeStage): string {
  const params = new URLSearchParams({
    settings: "account",
    utm_source: "email",
    utm_medium: "lifecycle",
    utm_campaign: "monthly-to-annual-switch",
    utm_content: stage,
  });
  return `${APP_ORIGIN}/dashboard?${params.toString()}`;
}

/** What the send action may do with one claimed stage, re-read from live state. */
export const getMonthlySwitchNudgeContext = internalQuery({
  args: { dodoSubscriptionId: v.string(), stage: stageValidator },
  handler: async (ctx, args): Promise<SwitchNudgeVerdict> => {
    const claim = await ctx.db
      .query("monthlySwitchNudgeEmails")
      .withIndex("by_subscription_stage", (q) =>
        q.eq("dodoSubscriptionId", args.dodoSubscriptionId).eq("stage", args.stage),
      )
      .first();
    if (!claim || claim.status !== "claimed") return skip("no_claim");
    const sub = await ctx.db
      .query("subscriptions")
      .withIndex("by_dodoSubscriptionId", (q) => q.eq("dodoSubscriptionId", args.dodoSubscriptionId))
      .unique();
    if (!sub) return skip("not_active_pro_monthly");
    const now = Date.now();
    const verdict = await evaluateSwitchNudge(ctx, sub, now);
    if (!verdict.ok) return verdict;
    const age = now - verdict.firstChargeAt;
    const minAge = args.stage === "day14" ? DAY14_MIN_AGE_MS : DAY25_MIN_AGE_MS;
    if (age < minAge || age >= NUDGE_MAX_AGE_MS) return skip("not_due");
    if (
      claim.email !== undefined &&
      claim.email.trim().toLowerCase() !== verdict.email.trim().toLowerCase()
    ) {
      return skip("address_changed");
    }
    return verdict;
  },
});

/** Marks a claim sent. False when the claim is gone or already closed. */
export const markMonthlySwitchNudgeSent = internalMutation({
  args: { dodoSubscriptionId: v.string(), stage: stageValidator },
  handler: async (ctx, args): Promise<boolean> => {
    const claim = await ctx.db
      .query("monthlySwitchNudgeEmails")
      .withIndex("by_subscription_stage", (q) =>
        q.eq("dodoSubscriptionId", args.dodoSubscriptionId).eq("stage", args.stage),
      )
      .first();
    if (!claim || claim.status !== "claimed") return false;
    await ctx.db.patch(claim._id, { status: "sent", sentAt: Date.now() });
    return true;
  },
});

/** Ends a claim without sending, so the stage is never retried. */
export const abandonMonthlySwitchNudgeClaim = internalMutation({
  args: { dodoSubscriptionId: v.string(), stage: stageValidator },
  handler: async (ctx, args): Promise<void> => {
    const claim = await ctx.db
      .query("monthlySwitchNudgeEmails")
      .withIndex("by_subscription_stage", (q) =>
        q.eq("dodoSubscriptionId", args.dodoSubscriptionId).eq("stage", args.stage),
      )
      .first();
    if (claim && claim.status === "claimed") {
      await ctx.db.patch(claim._id, { status: "abandoned" });
    }
  },
});

/**
 * Sends one claimed stage. The flag, the key and live eligibility are read
 * before the pacing wait and again after it: the user can switch, cancel,
 * unsubscribe or delete their account while the send is queued.
 */
export const sendMonthlySwitchNudge = internalAction({
  args: { dodoSubscriptionId: v.string(), stage: stageValidator },
  handler: async (ctx, args): Promise<{ sent: boolean; reason?: string }> => {
    const apiKey = process.env.RESEND_API_KEY;
    const resolve = async () => {
      if (!isMonthlySwitchNudgeEnabled()) return skip("disabled");
      if (!apiKey) return skip("no_api_key");
      return ctx.runQuery(internal.payments.monthlySwitchNudges.getMonthlySwitchNudgeContext, args);
    };

    const first = await resolve();
    if (!first.ok) return { sent: false, reason: first.reason };

    const slotAt = await reserveResendSlotWithOccRetry(() =>
      ctx.runMutation(internal.payments.subscriptionEmails.reserveResendSlot, {}),
    );
    const waitMs = resendPacingWaitMs(slotAt, Date.now());
    if (waitMs > 0) await new Promise((resolveWait) => setTimeout(resolveWait, waitMs));

    const ready = await resolve();
    if (!ready.ok) {
      if (ready.reason === "address_changed") {
        await ctx.runMutation(
          internal.payments.monthlySwitchNudges.abandonMonthlySwitchNudgeClaim,
          args,
        );
      }
      return { sent: false, reason: ready.reason };
    }

    const monthly = PRODUCT_CATALOG.pro_monthly;
    const annual = PRODUCT_CATALOG.pro_annual;
    if (typeof monthly?.priceCents !== "number" || typeof annual?.priceCents !== "number") {
      return { sent: false, reason: "catalog_unavailable" };
    }
    const unsubscribeUrl = await buildUnsubscribeUrl(ready.userId, "marketing");
    const built = buildMonthlySwitchNudgeEmail({
      stage: args.stage,
      monthlyPriceCents: monthly.priceCents,
      annualPriceCents: annual.priceCents,
      ctaUrl: monthlySwitchNudgeUrl(args.stage),
      unsubscribeUrl,
    });

    const result = await sendResendEmail(ctx, {
      apiKey: apiKey!,
      from: MARKETING_FROM,
      to: ready.email,
      subject: built.subject,
      html: built.html,
      text: built.text,
      purpose: "marketing",
      headers: listUnsubscribeHeaders(unsubscribeUrl),
      ...(RESEND_TAG_VALUE.test(ready.userId)
        ? {
            tags: [
              { name: "wm_uid", value: ready.userId },
              { name: "wm_kind", value: ENGAGEMENT_KIND },
              { name: "wm_step", value: args.stage },
            ],
          }
        : {}),
      // Fixed per (subscription, stage): a retried attempt is the same request.
      idempotencyKey: `monthly-switch-nudge/${args.dodoSubscriptionId}/${args.stage}`,
      stillWanted: async () => {
        const again = await resolve();
        return again.ok && again.email.trim().toLowerCase() === ready.email.trim().toLowerCase();
      },
    });
    if (!result.sent) return { sent: false, reason: result.reason };

    await ctx.runMutation(internal.payments.monthlySwitchNudges.markMonthlySwitchNudgeSent, args);
    console.log(JSON.stringify({ event: "monthly_switch_nudge_sent", ...args }));
    return { sent: true };
  },
});

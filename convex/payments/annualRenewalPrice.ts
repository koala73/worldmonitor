/**
 * Moves existing Pro Yearly subscriptions to the current price before they
 * renew. Changing a product's price at Dodo never changes the subscriptions
 * already on it, so without this they renew at the price they started on.
 *
 * Each one is a change-plan to the same product with do_not_bill: nothing is
 * charged or credited, the renewal date stays, and the next renewal uses the
 * product's current price. Quoted live on all renewing subscriptions on
 * 2027-01-01 before this was written.
 *
 * Why 30 days ahead and not all at once: a plan change credits unused time at
 * the subscription's stored price, so lowering it early would shrink that
 * credit for a customer who upgrades mid-year. Why not later: Dodo sends its
 * renewal reminder, with the amount, 7 days before.
 *
 * The daily run only reports until ANNUAL_RENEWAL_REPRICING_ENABLED is "true"
 * in the Convex environment. To try one subscription first:
 *
 *   npx convex run payments/annualRenewalPrice:repriceAnnualRenewals \
 *     '{"subscriptionId":"sub_...","apply":true}'
 *
 * Live-verified on a single Pro Yearly subscription on 2027-01-01: Dodo moves
 * recurring_pre_tax_amount to the current catalog price, flips tax_inclusive
 * to false, preserves next_billing_date, resets previous_billing_date to the
 * move timestamp, and records a zero-amount payment while still prorating
 * subsequent upgrades against the annual cycle length. Read-back verifies
 * product_id, recurring_pre_tax_amount, active status, no active discount, and
 * unchanged next_billing_date.
 *
 * Without "apply" the same command only reports what it would do. A move cannot
 * be undone, because Dodo no longer sells the old price. So a customer who would
 * not clearly pay less is left alone.
 *
 * A customer left alone for a cheaper discount is checked again at each renewal,
 * because the old full price returns when the discount ends. The last such
 * discount known on 2027-01-01 covers the May 2028 renewal, so the job has
 * nothing left to do after May 2029. Delete it then.
 */
import { ConvexError, v } from "convex/values";
import { internal } from "../_generated/api";
import { internalAction, internalQuery } from "../_generated/server";
import { PRODUCT_CATALOG } from "../config/productCatalog";
import { ResendSendError, sendResendEmail } from "../lib/resendEmail";
import { getDodoClient } from "./billing";
import { formatAccessEndDate } from "./cancellationEmailCopy";
import { billingDeletionForUser, resolveBillingRecipient } from "./subscriptionHelpers";

const RENEWAL_EMAIL_FROM = "World Monitor <noreply@worldmonitor.app>";
const RENEWAL_SUPPORT_EMAIL = "support@worldmonitor.app";
/** Staggers scheduled price-drop notices to stay well under Resend's 10 req/s cap. */
const RENEWAL_EMAIL_SPACING_MS = 250;
/** Bounded retry delays for transient Resend 5xx/timeout failures (same Idempotency-Key). */
const RENEWAL_EMAIL_RETRY_DELAYS_MS: readonly number[] = [60_000, 300_000];
const CURRENCY_SYMBOL: Record<string, string> = {
  USD: "$", EUR: "€", GBP: "£", CAD: "$", AUD: "$", JPY: "¥", INR: "₹",
};

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatMoney(amountMinor: number, currency: string): string {
  const cur = currency.toUpperCase();
  const symbol = CURRENCY_SYMBOL[cur] ?? "";
  const divisor = cur === "JPY" || cur === "KRW" ? 1 : 100;
  const major = (amountMinor / divisor).toFixed(divisor === 1 ? 0 : 2);
  return symbol ? `${symbol}${major} ${cur}` : `${major} ${cur}`;
}

/**
 * Customer notice sent right after a Pro Yearly renewal price drop (30 days
 * before renewal) so the subscriber knows why Dodo emailed a plan-change
 * confirmation and a $0 receipt.
 */
export function buildAnnualRenewalPriceDropEmail(args: {
  newAmountMinor: number;
  currency: string;
  nextBillingDateIso: string;
}): { subject: string; html: string } {
  const priceLabel = escapeHtml(formatMoney(args.newAmountMinor, args.currency));
  const nextMs = Date.parse(args.nextBillingDateIso);
  const renewalDate = Number.isFinite(nextMs) ? formatAccessEndDate(nextMs) : escapeHtml(args.nextBillingDateIso);
  return {
    subject: "Your World Monitor Pro Yearly renewal price has been lowered",
    html: `
<div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; max-width: 600px; margin: 0 auto; background: #0a0a0a; color: #e0e0e0;">
  <div style="background: #4ade80; height: 4px;"></div>
  <div style="padding: 40px 32px 0;">
    <table cellpadding="0" cellspacing="0" border="0" style="margin: 0 auto 32px;">
      <tr>
        <td style="width: 40px; height: 40px; vertical-align: middle;">
          <img src="https://www.worldmonitor.app/favico/android-chrome-192x192.png" width="40" height="40" alt="WorldMonitor" style="border-radius: 50%; display: block;" />
        </td>
        <td style="padding-left: 12px;">
          <div style="font-size: 16px; font-weight: 800; color: #fff; letter-spacing: -0.5px;">WORLD MONITOR</div>
        </td>
      </tr>
    </table>
    <div style="background: #111; border: 1px solid #1a1a1a; border-left: 3px solid #4ade80; padding: 20px 24px; margin-bottom: 24px;">
      <p style="font-size: 18px; font-weight: 600; color: #fff; margin: 0 0 10px;">Your Pro Yearly renewal is now ${priceLabel}.</p>
      <p style="font-size: 14px; color: #ccc; margin: 0 0 12px; line-height: 1.5;">We lowered World Monitor Pro Yearly to $239/year and automatically updated your subscription ahead of your <strong style="color: #fff;">${renewalDate}</strong> renewal so you get the lower rate.</p>
      <p style="font-size: 14px; color: #ccc; margin: 0 0 12px; line-height: 1.5;">Your next renewal on <strong style="color: #fff;">${renewalDate}</strong> is now <strong style="color: #fff;">${priceLabel}</strong> (before applicable tax). Nothing else changes &mdash; your access continues uninterrupted.</p>
      <p style="font-size: 13px; color: #999; margin: 0; line-height: 1.5;">You were not charged today. Dodo Payments automatically sends a plan-change confirmation and a $0 receipt when a renewal price is updated &mdash; no action is needed on your part.</p>
    </div>
    <div style="text-align: center; margin-bottom: 28px;">
      <a href="https://www.worldmonitor.app" style="display: inline-block; background: #4ade80; color: #0a0a0a; padding: 14px 36px; text-decoration: none; font-weight: 800; font-size: 13px; text-transform: uppercase; letter-spacing: 1.5px; border-radius: 2px;">Open Dashboard</a>
    </div>
    <p style="font-size: 11px; color: #666; text-align: center; margin: 0 0 20px;">Questions? Reply to this email or contact <a href="mailto:${RENEWAL_SUPPORT_EMAIL}" style="color: #4ade80;">${RENEWAL_SUPPORT_EMAIL}</a>.</p>
  </div>
  <div style="border-top: 1px solid #1a1a1a; padding: 24px 32px; text-align: center;">
    <p style="font-size: 11px; color: #444; margin: 0; line-height: 1.6;">
      You're receiving this because your World Monitor Pro Yearly renewal price was lowered.<br />
      <a href="https://www.worldmonitor.app" style="color: #4ade80; text-decoration: none;">www.worldmonitor.app</a>
    </p>
  </div>
</div>`,
  };
}

/**
 * Resolves the billing recipient for a repriced subscription, honoring any
 * user-repaired billing email and failing closed when ownership cannot be
 * verified from Convex billing tables against accountDeletions.
 */
export const resolveRenewalEmailRecipient = internalQuery({
  args: {
    dodoSubscriptionId: v.string(),
    fallbackEmail: v.optional(v.string()),
    fallbackCustomerId: v.optional(v.string()),
  },
  handler: async (ctx, args): Promise<string | null> => {
    const sub = await ctx.db
      .query("subscriptions")
      .withIndex("by_dodoSubscriptionId", (q) => q.eq("dodoSubscriptionId", args.dodoSubscriptionId))
      .unique();
    if (sub) {
      if (await billingDeletionForUser(ctx, sub.userId)) return null;
      const resolved = await resolveBillingRecipient(ctx, sub);
      if (resolved && resolved.includes("@")) return resolved;
      const fallback = args.fallbackEmail?.trim() ?? "";
      return fallback.includes("@") ? fallback : null;
    }

    if (args.fallbackCustomerId) {
      const customer = await ctx.db
        .query("customers")
        .withIndex("by_dodoCustomerId", (q) => q.eq("dodoCustomerId", args.fallbackCustomerId!))
        .first();
      if (customer) {
        if (await billingDeletionForUser(ctx, customer.userId)) return null;
        const storedEmail = customer.email.trim();
        if (storedEmail.includes("@")) return storedEmail;
        const fallback = args.fallbackEmail?.trim() ?? "";
        return fallback.includes("@") ? fallback : null;
      }
    }
    // Fail closed when no Convex subscription or customer owner can be checked against accountDeletions.
    return null;
  },
});

function isTransientResendError(err: unknown): boolean {
  if (err instanceof ResendSendError) {
    return err.status >= 500 || err.status === 408 || err.status === 429;
  }
  return true;
}

/**
 * Scheduled delivery for the per-customer renewal price-drop notice. Runs
 * outside the repricing loop so email latency never holds the claim lock or
 * consumes RUN_BUDGET_MS, retries transient failures under the same
 * Idempotency-Key, and re-checks deletion/recipient on every retry.
 */
export const sendAnnualRenewalPriceDropEmail = internalAction({
  args: {
    dodoSubscriptionId: v.string(),
    newAmountMinor: v.number(),
    currency: v.string(),
    nextBillingDateIso: v.string(),
    fallbackEmail: v.optional(v.string()),
    fallbackCustomerId: v.optional(v.string()),
    attempt: v.optional(v.number()),
  },
  handler: async (ctx, args): Promise<{ sent: boolean }> => {
    const resendApiKey = process.env.RESEND_API_KEY;
    if (!resendApiKey) return { sent: false };
    const attempt = args.attempt ?? 1;
    const resolveRecipient = () =>
      ctx.runQuery(internal.payments.annualRenewalPrice.resolveRenewalEmailRecipient, {
        dodoSubscriptionId: args.dodoSubscriptionId,
        fallbackEmail: args.fallbackEmail,
        fallbackCustomerId: args.fallbackCustomerId,
      });
    try {
      const recipient = await resolveRecipient();
      if (!recipient) return { sent: false };
      const email = buildAnnualRenewalPriceDropEmail({
        newAmountMinor: args.newAmountMinor,
        currency: args.currency,
        nextBillingDateIso: args.nextBillingDateIso,
      });
      const result = await sendResendEmail(ctx, {
        apiKey: resendApiKey,
        from: RENEWAL_EMAIL_FROM,
        to: recipient,
        subject: email.subject,
        html: email.html,
        purpose: "transactional",
        idempotencyKey: `annual-renewal-reprice-${args.dodoSubscriptionId}-${args.nextBillingDateIso.slice(0, 10)}`,
        stillWanted: async () => (await resolveRecipient()) === recipient,
      });
      return { sent: result.sent };
    } catch (emailErr) {
      const retryDelayMs = isTransientResendError(emailErr)
        ? RENEWAL_EMAIL_RETRY_DELAYS_MS[attempt - 1]
        : undefined;
      if (retryDelayMs !== undefined) {
        try {
          await ctx.scheduler.runAfter(
            retryDelayMs,
            internal.payments.annualRenewalPrice.sendAnnualRenewalPriceDropEmail,
            { ...args, attempt: attempt + 1 },
          );
        } catch (scheduleErr) {
          console.error(
            `[billing] annual renewal reprice failed to schedule notice retry for ${args.dodoSubscriptionId}:`,
            scheduleErr instanceof Error ? scheduleErr.message : String(scheduleErr),
          );
        }
      }
      console.error(
        `[billing] annual renewal reprice notice email failed for ${args.dodoSubscriptionId} (attempt ${attempt}):`,
        emailErr instanceof Error ? emailErr.message : String(emailErr),
      );
      return { sent: false };
    }
  },
});

const DAY_MS = 86_400_000;
/** When the product's price changed at Dodo. Subscriptions made later were sold at the new price. */
export const PRO_ANNUAL_PRICE_CHANGED_AT = Date.parse("2027-01-01T10:39:20Z");
export const REPRICE_WINDOW_MS = 30 * DAY_MS;
/** With the job off or failing, a renewal this close is reported as an error. */
export const REPRICE_ALERT_WINDOW_MS = 14 * DAY_MS;
/**
 * The next bill must fall by at least this share. It keeps exchange-rate
 * movement from moving the same subscription twice, which would email the
 * customer each time. The smallest real drop is about 15%.
 */
const MIN_DROP_SHARE = 0.05;
const DODO_TIMEOUT_MS = 15_000;
/** Stops well inside Convex's 10-minute action limit; the next daily run continues. */
export const RUN_BUDGET_MS = 8 * 60_000;

export interface RenewalSubscription {
  subscription_id: string;
  product_id: string;
  status: string;
  quantity: number;
  currency: string;
  recurring_pre_tax_amount: number;
  tax_inclusive?: boolean | null;
  discount_id?: string | null;
  discounts?: ReadonlyArray<{ cycles_remaining?: unknown } | null> | null;
  created_at: string;
  previous_billing_date: string;
  next_billing_date: string;
  cancel_at_next_billing_date?: boolean | null;
  addons?: readonly unknown[] | null;
  scheduled_change?: unknown;
  customer?: { customer_id?: string | null; email?: string | null } | null;
  metadata?: Record<string, string> | null;
}

export interface RenewalPreview {
  immediate_charge: { summary: { total_amount: number; customer_credits?: number | null } };
  new_plan: {
    product_id?: string;
    recurring_pre_tax_amount: number;
    currency: string;
    next_billing_date: string;
    tax_inclusive?: boolean | null;
    discount_id?: string | null;
    discounts?: ReadonlyArray<{ cycles_remaining?: unknown } | null> | null;
  };
  future_payments?: ReadonlyArray<{ amount?: number | null; tax?: number | null; currency?: string | null }> | null;
}

/** True when a subscription or quoted plan still carries an active discount. */
function hasActiveDiscount(holder: {
  discount_id?: string | null;
  discounts?: ReadonlyArray<{ cycles_remaining?: unknown } | null> | null;
}): boolean {
  if (Array.isArray(holder.discounts)) {
    if (holder.discounts.length > 0) {
      return holder.discounts.some((d) => d?.cycles_remaining !== 0);
    }
  }
  return typeof holder.discount_id === "string" && holder.discount_id !== "";
}

/**
 * True when Dodo definitely refused a request with a non-ambiguous client error.
 * Excludes 408 (Request Timeout), 409 (pending plan change conflict), and 429
 * (rate limited) so the claim lock holds while state may still be settling.
 */
function isTerminalProviderRefusal(err: unknown): boolean {
  const status = (err as { status?: unknown } | null)?.status;
  return typeof status === "number" && status >= 400 && status < 500 && status !== 408 && status !== 409 && status !== 429;
}

/** Narrows an SDK Subscription or list entry to RenewalSubscription (SDK types omit live `discounts`). */
function toRenewalSubscription(raw: object): RenewalSubscription {
  return raw as RenewalSubscription;
}

/** Narrows an SDK preview response to RenewalPreview (SDK types omit live `future_payments`). */
function toRenewalPreview(raw: object): RenewalPreview {
  return raw as RenewalPreview;
}

/** Why a subscription is not in this run at all, or null when it is. */
export function skipReason(sub: RenewalSubscription, now: number, anyRenewalDate: boolean): string | null {
  const renewsAt = Date.parse(sub.next_billing_date);
  if (sub.product_id !== PRODUCT_CATALOG.pro_annual!.dodoProductId) return "other_product";
  if (sub.status !== "active") return "not_active";
  if (sub.cancel_at_next_billing_date === true) return "cancelling";
  if (!(Date.parse(sub.created_at) < PRO_ANNUAL_PRICE_CHANGED_AT)) return "sold_at_current_price";
  if (!(renewsAt > now)) return "renewing_now";
  if (!anyRenewalDate && renewsAt > now + REPRICE_WINDOW_MS) return "not_due";
  // A change that omits add-ons removes them, and one change at a time.
  if (sub.addons?.length) return "has_addons";
  if (sub.scheduled_change) return "has_scheduled_change";
  return null;
}

export type RenewalDecision =
  | { action: "move"; newAmount: number }
  /** The customer would not clearly pay less. Expected for a few; not an error. */
  | { action: "keep" }
  /** The quote is not the free, same-date change this job is allowed to make. */
  | { action: "refuse"; reason: string };

export function decideRenewalMove(sub: RenewalSubscription, preview: RenewalPreview): RenewalDecision {
  const { summary } = preview.immediate_charge;
  const plan = preview.new_plan;
  if (summary.total_amount !== 0 || (summary.customer_credits ?? 0) !== 0) {
    return { action: "refuse", reason: "the change is not free" };
  }
  if (plan.currency !== sub.currency) return { action: "refuse", reason: "the currency changes" };
  if (!(Math.abs(Date.parse(plan.next_billing_date) - Date.parse(sub.next_billing_date)) < 60_000)) {
    return { action: "refuse", reason: "the renewal date changes" };
  }
  const listCents = PRODUCT_CATALOG.pro_annual!.priceCents! * sub.quantity;
  if (plan.currency === "USD" && plan.recurring_pre_tax_amount !== listCents) {
    return { action: "refuse", reason: "Dodo's price is not the catalog price" };
  }
  if (hasActiveDiscount(plan)) {
    return { action: "refuse", reason: "the quoted plan still carries a discount" };
  }
  // The stored price is the next bill: a discount lowers it only while a cycle
  // is unused. The current price is before tax, and some older subscriptions include it,
  // so compare what the customer pays. The next payment can be quoted in
  // another currency than the plan, so only its tax rate is used.
  const next = preview.future_payments?.[0];
  if (typeof next?.amount !== "number" || next.amount <= 0) {
    return { action: "refuse", reason: "the next payment is not quoted" };
  }
  // Only a tax-inclusive price needs the rate; otherwise it applies to both sides.
  if (sub.tax_inclusive && typeof next.tax !== "number") {
    return { action: "refuse", reason: "the tax on the next payment is not quoted" };
  }
  const tax = next.tax ?? 0;
  if (tax < 0 || next.amount <= tax) {
    return { action: "refuse", reason: "the next payment tax exceeds or equals the total" };
  }
  if (
    typeof next.currency === "string" &&
    next.currency === plan.currency &&
    Math.abs((next.amount - tax) - plan.recurring_pre_tax_amount) > 1
  ) {
    return { action: "refuse", reason: "the next payment does not match the quoted plan price" };
  }
  const taxRate = tax / (next.amount - tax);
  const newTotal = plan.recurring_pre_tax_amount * (plan.tax_inclusive === true ? 1 : 1 + taxRate);
  const oldTotal = sub.recurring_pre_tax_amount * (sub.tax_inclusive ? 1 : 1 + taxRate);
  return newTotal <= oldTotal * (1 - MIN_DROP_SHARE)
    ? { action: "move", newAmount: plan.recurring_pre_tax_amount }
    : { action: "keep" };
}

export interface RepriceSummary {
  applied: boolean;
  due: number;
  moved: string[];
  /** Moved subscriptions whose customer price-drop notice was scheduled. */
  emailsScheduled: string[];
  /** Would move, in a run that only reports. */
  wouldMove: string[];
  kept: string[];
  /** Another plan change holds the subscription; tried again on the next run. */
  busy: string[];
  failed: Array<{ subscriptionId: string; renewsAt: string; reason: string }>;
}

export const repriceAnnualRenewals = internalAction({
  args: {
    /** Overrides the environment switch. A run naming one subscription ignores the switch. */
    apply: v.optional(v.boolean()),
    /** Only this subscription, whatever its renewal date. Every other check still holds. */
    subscriptionId: v.optional(v.string()),
  },
  handler: async (ctx, args): Promise<RepriceSummary> => {
    const startedAt = Date.now();
    const namedId = args.subscriptionId === undefined ? undefined : args.subscriptionId.trim();
    if (args.subscriptionId !== undefined && !namedId) {
      throw new ConvexError({ kind: "SUBSCRIPTION_NOT_REPRICEABLE", reason: "empty_subscription_id" });
    }
    const isNamedRun = namedId !== undefined;
    const apply = args.apply ??
      (!isNamedRun && process.env.ANNUAL_RENEWAL_REPRICING_ENABLED === "true");
    const productId = PRODUCT_CATALOG.pro_annual!.dodoProductId!;
    const client = getDodoClient({ timeout: DODO_TIMEOUT_MS, maxRetries: 0 });

    const subscriptions: RenewalSubscription[] = [];
    if (isNamedRun) {
      const sub = toRenewalSubscription(await client.subscriptions.retrieve(namedId));
      const reason = skipReason(sub, startedAt, true);
      if (reason) throw new ConvexError({ kind: "SUBSCRIPTION_NOT_REPRICEABLE", reason });
      subscriptions.push(sub);
    } else {
      const listAll = async () => {
        const listed: RenewalSubscription[] = [];
        for await (const sub of client.subscriptions.list({ product_id: productId, status: "active", page_size: 100 })) {
          listed.push(toRenewalSubscription(sub));
          if (Date.now() - startedAt > RUN_BUDGET_MS) {
            throw new Error("subscription listing exceeded run budget");
          }
        }
        return listed;
      };
      try {
        subscriptions.push(...await listAll());
      } catch (err) {
        // Retry once on a transient upstream blip while time remains in the budget.
        if (isTerminalProviderRefusal(err) || Date.now() - startedAt > RUN_BUDGET_MS) throw err;
        subscriptions.push(...await listAll());
      }
    }
    const due = subscriptions
      .filter((sub) => skipReason(sub, startedAt, isNamedRun) === null)
      .sort((a, b) => Date.parse(a.next_billing_date) - Date.parse(b.next_billing_date));

    const summary: RepriceSummary = {
      applied: apply, due: due.length, moved: [], emailsScheduled: [], wouldMove: [], kept: [], busy: [], failed: [],
    };
    const params = (sub: RenewalSubscription) => ({
      product_id: productId,
      quantity: sub.quantity,
      proration_billing_mode: "do_not_bill" as const,
      effective_at: "immediately" as const,
    });

    for (const listed of due) {
      const id = listed.subscription_id;
      if (Date.now() - startedAt > RUN_BUDGET_MS) {
        summary.failed.push({ subscriptionId: id, renewsAt: listed.next_billing_date, reason: "run out of time" });
        continue;
      }
      // The same claim a customer's own plan change takes, so the two never overlap.
      const claimedAt = Date.now();
      if (apply && !(await ctx.runMutation(internal.payments.billing.claimProBusinessUpgrade, {
        dodoSubscriptionId: id, now: claimedAt,
      }))) {
        summary.busy.push(id);
        continue;
      }
      // Sent, and not known to have been refused or applied.
      let unsettled = false;
      let movedNotice: {
        dodoSubscriptionId: string;
        newAmountMinor: number;
        currency: string;
        nextBillingDateIso: string;
        fallbackEmail?: string;
        fallbackCustomerId?: string;
      } | null = null;
      try {
        // Re-read under the claim: it shows add-ons, which the listing leaves
        // out, and any cancellation or change made since.
        const sub = toRenewalSubscription(await client.subscriptions.retrieve(id));
        if (skipReason(sub, Date.now(), isNamedRun) !== null) continue;
        const preview = toRenewalPreview(await client.subscriptions.previewChangePlan(id, params(sub)));
        const decision = decideRenewalMove(sub, preview);
        if (decision.action === "refuse") throw new Error(decision.reason);
        if (decision.action === "keep") {
          summary.kept.push(id);
        } else if (!apply) {
          summary.wouldMove.push(id);
        } else {
          unsettled = true;
          try {
            await client.subscriptions.changePlan(id, params(sub));
          } catch (err) {
            if (isTerminalProviderRefusal(err)) unsettled = false;
            throw err;
          }
          const after = toRenewalSubscription(await client.subscriptions.retrieve(id));
          if (
            after.product_id !== productId ||
            after.recurring_pre_tax_amount !== decision.newAmount ||
            after.status !== "active" ||
            hasActiveDiscount(after) ||
            // Dodo resets previous_billing_date to the move timestamp on do_not_bill
            // plan changes (verified live 2027-01-01) while keeping next_billing_date
            // and prorating future upgrades against the annual cycle length.
            !(Math.abs(Date.parse(after.next_billing_date) - Date.parse(sub.next_billing_date)) < 60_000)
          ) {
            throw new Error("the subscription does not read back as quoted after the change");
          }
          unsettled = false;
          summary.moved.push(id);
          movedNotice = {
            dodoSubscriptionId: id,
            newAmountMinor: after.recurring_pre_tax_amount,
            currency: after.currency,
            nextBillingDateIso: after.next_billing_date,
            fallbackEmail: typeof after.customer?.email === "string" ? after.customer.email : undefined,
            fallbackCustomerId: typeof after.customer?.customer_id === "string" ? after.customer.customer_id : undefined,
          };
        }
      } catch (err) {
        summary.failed.push({
          subscriptionId: id,
          renewsAt: listed.next_billing_date,
          reason: err instanceof Error ? err.message : String(err),
        });
      } finally {
        // As in runPlanChange: a change that may still apply holds the claim until it expires.
        // Guard the release so a transient mutation error does not abort later subscriptions.
        if (apply && !unsettled) {
          try {
            await ctx.runMutation(internal.payments.billing.releaseProBusinessUpgrade, {
              dodoSubscriptionId: id,
              expectedClaimedAt: claimedAt,
            });
          } catch (releaseErr) {
            console.error(
              `[billing] annual renewal reprice failed to release claim for ${id}:`,
              releaseErr instanceof Error ? releaseErr.message : String(releaseErr),
            );
          }
        }
      }
      if (movedNotice && process.env.RESEND_API_KEY) {
        try {
          await ctx.scheduler.runAfter(
            summary.emailsScheduled.length * RENEWAL_EMAIL_SPACING_MS,
            internal.payments.annualRenewalPrice.sendAnnualRenewalPriceDropEmail,
            movedNotice,
          );
          summary.emailsScheduled.push(id);
        } catch (scheduleErr) {
          console.error(
            `[billing] annual renewal reprice failed to schedule notice email for ${id}:`,
            scheduleErr instanceof Error ? scheduleErr.message : String(scheduleErr),
          );
        }
      }
    }

    console.log(JSON.stringify({ event: "annual_renewal_reprice", ...summary }));
    // console.error reaches Sentry. A run that only reports stays quiet until
    // a renewal at the old price is close.
    if (summary.failed.length > 0) {
      console.error(
        `[billing] annual renewal reprice failed for ${summary.failed.length} subscription(s), retried daily: ${JSON.stringify(summary.failed)}`,
      );
    }
    const close = new Set(due
      .filter((sub) => Date.parse(sub.next_billing_date) < startedAt + REPRICE_ALERT_WINDOW_MS)
      .map((sub) => sub.subscription_id));
    const waiting = summary.wouldMove.filter((id) => close.has(id));
    if (args.apply === undefined && !isNamedRun && waiting.length > 0) {
      console.error(
        `[billing] ANNUAL_RENEWAL_REPRICING_ENABLED is off and ${waiting.length} subscription(s) renew at the old price within 14 days: ${waiting.join(", ")}`,
      );
    }
    return summary;
  },
});

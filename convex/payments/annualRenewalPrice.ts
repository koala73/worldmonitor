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
import {
  EMAIL_ACCENT, emailButton, emailCard, emailFrame, emailHeading, emailNote, emailParagraph, escapeEmailHtml,
} from "../../shared/email-frame";
import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { internalAction, internalQuery } from "../_generated/server";
import { PRODUCT_CATALOG } from "../config/productCatalog";
import { isRetryableResendError, sendResendEmail } from "../lib/resendEmail";
import { getDodoClient } from "./billing";
import { formatAccessEndDate } from "./cancellationEmailCopy";
import { formatMoney } from "./subscriptionEmails";
import { billingDeletionForUser, resolveBillingRecipient } from "./subscriptionHelpers";

const RENEWAL_EMAIL_FROM = "World Monitor <noreply@worldmonitor.app>";
const RENEWAL_SUPPORT_EMAIL = "support@worldmonitor.app";
/**
 * The notice is queued before the change is sent, so it waits until the change
 * has settled: longer than the claim the job takes (2 minutes).
 */
const RENEWAL_EMAIL_DELAY_MS = 5 * 60_000;
/**
 * Waits between attempts. The first is longer than one attempt can take, and
 * they add up to less than the 24 hours Resend remembers an Idempotency-Key.
 */
const RENEWAL_EMAIL_RETRY_DELAYS_MS: readonly number[] = [2 * 60_000, 10 * 60_000, 60 * 60_000, 6 * 60 * 60_000];

/**
 * Customer notice sent after a Pro Yearly renewal price drop (30 days before
 * renewal) so the subscriber knows why Dodo emailed a plan-change confirmation
 * and a $0 receipt. It names only the customer's own price: the list price is
 * in dollars and changes with the catalog.
 */
export function buildAnnualRenewalPriceDropEmail(args: {
  newAmountMinor: number;
  currency: string;
  nextBillingDateIso: string;
}): { subject: string; html: string } {
  const price = formatMoney(args.newAmountMinor, args.currency);
  const nextMs = Date.parse(args.nextBillingDateIso);
  const renewalDate = Number.isFinite(nextMs) ? formatAccessEndDate(nextMs) : args.nextBillingDateIso;
  const strong = (text: string) => `<strong style="color: #fff;">${escapeEmailHtml(text)}</strong>`;
  return {
    subject: "Your World Monitor Pro Yearly renewal price has been lowered",
    html: emailFrame({
      preheader: `Your renewal on ${renewalDate} is now ${price} before tax. You were not charged for this change.`,
      kicker: "Billing",
      bodyHtml: `${emailHeading(`Your Pro Yearly renewal is now ${price} before tax.`)}
      ${emailCard(`${emailParagraph("We lowered the price of World Monitor Pro Yearly and automatically updated your subscription, so you get the lower rate.")}
        ${emailParagraph(`Your next renewal on ${strong(renewalDate)} is now ${strong(price)}, plus any applicable tax. Nothing else changes &mdash; your access continues uninterrupted.`)}
        ${emailParagraph("You were not charged for this change. Dodo Payments automatically sends a plan-change confirmation and a $0 receipt when a renewal price is updated &mdash; no action is needed on your part.")}`)}
      ${emailButton("https://www.worldmonitor.app", "Open dashboard")}
      ${emailNote(`Questions? Reply to this email or contact <a href="mailto:${RENEWAL_SUPPORT_EMAIL}" style="color: ${EMAIL_ACCENT};">${RENEWAL_SUPPORT_EMAIL}</a>.`)}`,
      footerNote: "You're receiving this because your World Monitor Pro Yearly renewal price was lowered.",
    }),
  };
}

type RenewalEmailRecipient =
  | { email: string }
  | { email: null; reason: "no_subscription_row" | "account_deleting" | "no_address" };

/**
 * Who gets the notice. `dodoEmail` is the address Dodo holds now; it stands in
 * for the one in the row's last webhook, so the order in which the move's
 * webhooks and a corrected address arrive does not matter.
 */
export const resolveRenewalEmailRecipient = internalQuery({
  args: { dodoSubscriptionId: v.string(), dodoEmail: v.optional(v.string()) },
  handler: async (ctx, args): Promise<RenewalEmailRecipient> => {
    const sub = await ctx.db
      .query("subscriptions")
      .withIndex("by_dodoSubscriptionId", (q) => q.eq("dodoSubscriptionId", args.dodoSubscriptionId))
      .unique();
    // Without the row nothing says whether the account was deleted. Looking up
    // the Dodo customer instead is unsafe: a deleted buyer and a live account
    // can share one.
    if (!sub) return { email: null, reason: "no_subscription_row" };
    if (await billingDeletionForUser(ctx, sub.userId)) return { email: null, reason: "account_deleting" };
    const email = await resolveBillingRecipient(
      ctx,
      args.dodoEmail?.includes("@") ? { ...sub, rawPayload: { customer: { email: args.dodoEmail } } } : sub,
    );
    return email.includes("@") ? { email } : { email: null, reason: "no_address" };
  },
});

/**
 * Sends the notice once Dodo shows the quoted price. Queued before the change,
 * so it covers a change that applied although the call or its read-back failed.
 * Each attempt first queues the next one and cancels it when nothing is left to
 * do, so an attempt that is killed still has a successor. All attempts share
 * one Idempotency-Key.
 */
export const sendAnnualRenewalPriceDropEmail = internalAction({
  args: {
    dodoSubscriptionId: v.string(),
    newAmountMinor: v.number(),
    currency: v.string(),
    nextBillingDateIso: v.string(),
    attempt: v.optional(v.number()),
  },
  handler: async (ctx, args): Promise<{ sent: boolean }> => {
    const id = args.dodoSubscriptionId;
    const attempt = args.attempt ?? 1;
    const label = `[billing] annual renewal reprice notice for ${id} (attempt ${attempt} of ${RENEWAL_EMAIL_RETRY_DELAYS_MS.length + 1})`;
    const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

    const retryDelayMs = RENEWAL_EMAIL_RETRY_DELAYS_MS[attempt - 1];
    let next: Id<"_scheduled_functions"> | null = null;
    if (retryDelayMs !== undefined) {
      try {
        next = await ctx.scheduler.runAfter(
          retryDelayMs,
          internal.payments.annualRenewalPrice.sendAnnualRenewalPriceDropEmail,
          { ...args, attempt: attempt + 1 },
        );
      } catch (err) {
        console.error(`${label}: could not queue a retry: ${errorText(err)}`);
      }
    }
    const finish = async () => {
      if (!next) return;
      try {
        await ctx.scheduler.cancel(next);
      } catch (err) {
        // Harmless: Resend drops the repeat by its Idempotency-Key.
        console.error(`${label}: could not cancel the retry: ${errorText(err)}`);
      }
    };

    try {
      const apiKey = process.env.RESEND_API_KEY;
      if (!apiKey) {
        console.error(`${label}: not sent, RESEND_API_KEY is not set`);
        return { sent: false };
      }
      const client = getDodoClient({ timeout: DODO_TIMEOUT_MS, maxRetries: 0 });
      const readDodo = async () => toRenewalSubscription(await client.subscriptions.retrieve(id));
      const renewsAsQuoted = (sub: RenewalSubscription) =>
        matchesQuote(sub, args) && sub.cancel_at_next_billing_date !== true;
      const live = await readDodo();
      if (!renewsAsQuoted(live)) {
        console.log(`${label}: not sent, Dodo does not show a renewal at the quoted price`);
        return { sent: false };
      }
      const resolveRecipient = (sub: RenewalSubscription) =>
        ctx.runQuery(internal.payments.annualRenewalPrice.resolveRenewalEmailRecipient, {
          dodoSubscriptionId: id,
          dodoEmail: sub.customer?.email ?? undefined,
        });
      const recipient = await resolveRecipient(live);
      if (recipient.email === null) {
        const report = recipient.reason === "account_deleting" ? console.log : console.error;
        report(`${label}: not sent, ${recipient.reason}`);
        await finish();
        return { sent: false };
      }
      const to = recipient.email;
      const result = await sendResendEmail(ctx, {
        apiKey,
        from: RENEWAL_EMAIL_FROM,
        to,
        ...buildAnnualRenewalPriceDropEmail(args),
        purpose: "transactional",
        idempotencyKey: `annual-renewal-reprice-${id}-${args.nextBillingDateIso.slice(0, 10)}`,
        stillWanted: async () => {
          const now = await readDodo();
          return renewsAsQuoted(now) && (await resolveRecipient(now)).email === to;
        },
      });
      if (!result.sent) {
        console.log(`${label}: not sent, ${result.reason}`);
        // "withdrawn" leaves the next attempt queued: it checks everything again,
        // so a corrected address or a withdrawn cancellation still gets the
        // notice. A suppressed address is final unless it was corrected meanwhile.
        if (result.reason === "suppressed") {
          const latest = await resolveRecipient(await readDodo());
          if (latest.email === null || latest.email === to) await finish();
        }
        return { sent: false };
      }
      await finish();
      return { sent: true };
    } catch (err) {
      console.error(`${label} failed: ${errorText(err)}`);
      if (!isRetryableResendError(err)) await finish();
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
  customer?: { email?: string | null } | null;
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

/** What a move must leave behind. Also the arguments of the customer's notice. */
interface QuotedRenewal {
  newAmountMinor: number;
  currency: string;
  nextBillingDateIso: string;
}

/**
 * True when Dodo shows the subscription renewing as quoted. previous_billing_date
 * is not compared: Dodo resets it to the move timestamp on do_not_bill plan
 * changes (verified live 2027-01-01) while keeping next_billing_date and
 * prorating future upgrades against the annual cycle length.
 */
function matchesQuote(sub: RenewalSubscription, quoted: QuotedRenewal): boolean {
  return sub.product_id === PRODUCT_CATALOG.pro_annual!.dodoProductId &&
    sub.recurring_pre_tax_amount === quoted.newAmountMinor &&
    sub.currency === quoted.currency &&
    sub.status === "active" &&
    !hasActiveDiscount(sub) &&
    Math.abs(Date.parse(sub.next_billing_date) - Date.parse(quoted.nextBillingDateIso)) < 60_000;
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
  /** Notices queued. Each is sent only if Dodo then shows the new price, and logs why when it is not. */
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
          const quoted: QuotedRenewal = {
            newAmountMinor: decision.newAmount, currency: sub.currency, nextBillingDateIso: sub.next_billing_date,
          };
          // Queued first: once the price has moved, later runs leave this
          // subscription alone and nothing else would tell the customer. If
          // queueing fails, nothing was changed and the next run tries again.
          const noticeId = await ctx.scheduler.runAfter(
            RENEWAL_EMAIL_DELAY_MS,
            internal.payments.annualRenewalPrice.sendAnnualRenewalPriceDropEmail,
            { dodoSubscriptionId: id, ...quoted },
          );
          summary.emailsScheduled.push(id);
          unsettled = true;
          try {
            await client.subscriptions.changePlan(id, params(sub));
          } catch (err) {
            if (isTerminalProviderRefusal(err)) {
              unsettled = false;
              summary.emailsScheduled.pop();
              // If this fails, the notice finds the old price and sends nothing.
              await ctx.scheduler.cancel(noticeId).catch(() => {});
            }
            throw err;
          }
          const after = toRenewalSubscription(await client.subscriptions.retrieve(id));
          if (!matchesQuote(after, quoted)) {
            throw new Error("the subscription does not read back as quoted after the change");
          }
          unsettled = false;
          summary.moved.push(id);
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

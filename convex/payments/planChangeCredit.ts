/**
 * Credit for the unused part of a billing period on an in-place plan change.
 *
 * Dodo's prorated_immediately credits the subscription's stored recurring
 * price. That is not always what the period was sold for: once a discount's
 * last cycle is used, the stored price is back at list while the running
 * period was billed at the discounted price, and a discount added for the next
 * renewal lowers the stored price while the running period was billed at list.
 *
 * When the running period was sold for less than the stored price, the change
 * goes out as full_immediately with a single-cycle code worth the credit for
 * the price the period was sold at. Dodo then computes the charge and its tax.
 */

/** Marks codes made here. They carry a credit, not a lower price, so later changes skip them. */
export const PLAN_CHANGE_CREDIT_CODE_PREFIX = "WMCR";

const DAY_MS = 86_400_000;
const SHARE_EPSILON = 1e-9;

interface DiscountHolder {
  discount_id?: unknown;
  discounts?: unknown;
}

/**
 * The share of the price left after the listed percentage discounts, or null
 * when they cannot be read as percentages (a flat amount, or an id without
 * its details). The caller must not guess then.
 */
function shareAfterDiscounts(holder: DiscountHolder): number | null {
  const discounts = Array.isArray(holder.discounts) ? holder.discounts : [];
  if (discounts.length === 0) return holder.discount_id ? null : 1;
  let share = 1;
  for (const entry of discounts as Array<{ type?: unknown; amount?: unknown; code?: unknown } | null>) {
    if (typeof entry?.code === "string" && entry.code.startsWith(PLAN_CHANGE_CREDIT_CODE_PREFIX)) continue;
    if (entry?.type !== "percentage" || typeof entry.amount !== "number") return null;
    if (!Number.isInteger(entry.amount) || entry.amount < 0 || entry.amount > 10_000) return null;
    share *= 1 - entry.amount / 10_000;
  }
  return share;
}

/**
 * What the running period was sold for, as a share of the subscription's
 * stored price: 1 or more when the stored price does not exceed it, null when
 * it cannot be told.
 */
export function periodPriceShare(subscription: DiscountHolder, periodPayment: DiscountHolder): number | null {
  const paid = shareAfterDiscounts(periodPayment);
  // Dodo drops a used-up discount from the subscription; one still listed no
  // longer lowers its price. An expired code does while cycles remain. The
  // payment keeps its discount either way, so this applies to the subscription only.
  const listed = Array.isArray(subscription.discounts) ? subscription.discounts : [];
  const active = listed.filter((d: { cycles_remaining?: unknown } | null) => d?.cycles_remaining !== 0);
  const stored = listed.length > 0 && active.length === 0 ? 1 : shareAfterDiscounts({ ...subscription, discounts: active });
  if (paid === null || stored === null) return null;
  // A stored price of zero earns no credit from Dodo either.
  if (stored < SHARE_EPSILON) return 1;
  const share = paid / stored;
  return share > 1 - SHARE_EPSILON ? 1 : share;
}

/** Two timestamps this close are the same instant. */
const SAME_INSTANT_MS = 5_000;

interface PeriodPayment {
  payment_id?: unknown;
  created_at?: unknown;
  service_periods?: unknown;
}

/**
 * The payment that bought the running period: the one whose service period
 * starts when the subscription's period did, else the latest one made since (a
 * renewal collected late starts the period at another instant). A payment from
 * before the period is never used: it was for an earlier one.
 */
export function findPeriodPaymentId(
  payments: readonly PeriodPayment[],
  subscriptionId: string,
  periodStart: string,
): string | null {
  const startMs = Date.parse(periodStart);
  const withId = payments.filter((p): p is PeriodPayment & { payment_id: string } =>
    typeof p.payment_id === "string" && p.payment_id !== "");
  const exact = withId.find((p) => Array.isArray(p.service_periods) &&
    (p.service_periods as Array<{ subscription_id?: unknown; starts_at?: unknown } | null>).some((period) =>
      period?.subscription_id === subscriptionId &&
      Math.abs(Date.parse(String(period.starts_at)) - startMs) < SAME_INSTANT_MS));
  if (exact) return exact.payment_id;
  const latest = withId.filter((p) => Date.parse(String(p.created_at)) > startMs - SAME_INSTANT_MS).sort((a, b) =>
    (Date.parse(String(b.created_at)) || 0) - (Date.parse(String(a.created_at)) || 0))[0];
  return latest?.payment_id ?? null;
}

/**
 * The credit as basis points off the new plan's first period. Time left is
 * counted from the start of the UTC day, so a quote and its confirm agree, and
 * both roundings favour the customer. Null when the inputs make no sense or
 * the credit exceeds the new price, which one period cannot carry.
 */
export function planChangeCreditBps(args: {
  storedPrice: number;
  share: number;
  newPrice: number;
  periodStart: string;
  periodEnd: string;
  now: number;
}): number | null {
  const start = Date.parse(args.periodStart);
  const end = Date.parse(args.periodEnd);
  if (!(end > start) || !(args.newPrice > 0) || !(args.storedPrice >= 0)) return null;
  const from = Math.max(start, startOfUtcDay(args.now));
  const fractionLeft = Math.min(1, Math.max(0, (end - from) / (end - start)));
  const bps = Math.ceil((args.storedPrice * args.share * fractionLeft * 10_000) / args.newPrice - 1e-6);
  return bps >= 0 && bps <= 10_000 ? bps : null;
}

export function startOfUtcDay(now: number): number {
  return Math.floor(now / DAY_MS) * DAY_MS;
}

/**
 * How far back a confirm looks for its quote's day. Without it, a quote shown
 * before midnight UTC and confirmed after would charge a day more than shown.
 */
export const CREDIT_CONFIRM_GRACE_MS = 3_600_000;

/** When a day's code stops working: past the last confirm that may still use it. */
export function creditCodeExpiry(now: number): string {
  return new Date(startOfUtcDay(now) + DAY_MS + 2 * CREDIT_CONFIRM_GRACE_MS).toISOString();
}

/**
 * The same quote always maps to the same code, so previews do not pile up
 * codes and a confirm reuses its quote's. Keyed, so it cannot be derived from
 * ids a customer can see. Dodo allows 16 characters.
 */
export async function planChangeCreditCode(
  secret: string,
  parts: { subscriptionId: string; toProductId: string; periodStart: string; bps: number; now: number; attempt: number },
): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
  );
  const payload = [
    "plan-change-credit", parts.subscriptionId, parts.toProductId, parts.periodStart, parts.bps, startOfUtcDay(parts.now), parts.attempt,
  ].join("|");
  const digest = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(payload)));
  const hex = Array.from(digest.slice(0, 6), (b) => b.toString(16).padStart(2, "0")).join("");
  return `${PLAN_CHANGE_CREDIT_CODE_PREFIX}${hex.toUpperCase()}`;
}

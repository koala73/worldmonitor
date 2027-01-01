/**
 * Subscription lifecycle emails via Resend.
 *
 * Scheduled from webhook mutations (handleSubscriptionActive) so email
 * delivery does not block webhook processing.
 */

import { v, type Infer, type ObjectType } from "convex/values";
import { internalAction, internalMutation, internalQuery } from "../_generated/server";
import type { ActionCtx } from "../_generated/server";
import { internal } from "../_generated/api";
import { PRODUCT_CATALOG } from "../config/productCatalog";
import { buildCancellationConfirmEmail } from "./cancellationEmailCopy";
import { findEmailSuppression, isSuppressionReasonBlocked } from "../emailSuppressions";
import { signDunningPortalToken } from "../lib/identitySigning";
import { buildUnsubscribeUrl, listUnsubscribeHeaders } from "../lib/emailUnsubscribe";
import { lookupVerifiedAccountEmail } from "../lib/notificationEmail";
import { ResendSendError, sendResendEmail, type EmailPurpose } from "../lib/resendEmail";
import { extractDomain, isCorporateDomain } from "../lib/emailDomain";
import {
  normalizeAgentClientSource,
  normalizeMcpClientName,
  type AgentClientSource,
} from "../../shared/agent-client-source";
import { isReservedEmailDomain } from "../../shared/free-email-domains";
import {
  accessEndAt,
  billingDeletionForEvent,
  billingDeletionForUser,
  isCancellationScheduled,
  isCoveringAt,
  resolveBillingRecipient,
} from "./subscriptionHelpers";
import { formatAccessEndDate } from "./cancellationEmailCopy";

export { formatAccessEndDate } from "./cancellationEmailCopy";

const FROM = "World Monitor <noreply@worldmonitor.app>";
// Marketing sender (audit check 4): winback is a marketing email, so it goes
// from news@ like the launch broadcast, with a one-click unsubscribe.
const MARKETING_FROM = "World Monitor <news@worldmonitor.app>";
const ADMIN_EMAIL = "elie@worldmonitor.app";

const PLAN_DISPLAY: Record<string, string> = {
  free: "Free",
  pro_monthly: "Pro (Monthly)",
  pro_monthly_mcp: "Pro (Monthly)",
  pro_annual: "Pro (Annual)",
  pro_business_monthly: "Pro Business (Monthly)",
  pro_business_annual: "Pro Business (Annual)",
  api_starter: "API Starter (Monthly)",
  api_starter_annual: "API Starter (Annual)",
  api_business: "API Business",
  api_business_annual: "API Business (Annual)",
  enterprise: "Enterprise",
};

// Allowlist for the Pro welcome shell. Anything outside this set (free, api_*,
// future tiers) falls back to the neutral "Welcome to {planName}!" shell +
// 4-card generic grid — safer than a deny-list that would silently opt-in
// every new plan key added to PLAN_DISPLAY without a matching update here.
// See `featureCardsHtml` and `userWelcomeHtml` for the parallel gates.
const PRO_PLANS = new Set([
  "pro_monthly",
  "pro_monthly_mcp",
  "pro_annual",
  "pro_business_monthly",
  "pro_business_annual",
]);

/**
 * All lifecycle mail goes through the shared Resend helper, which checks the
 * local suppression table before every POST (welcome, reactivation and the
 * sign-in pointer used to skip it). FROM is a noreply address, so
 * customer-facing sends pass ADMIN_EMAIL as reply_to: the "Reply to this
 * email" support copy only routes correctly with an explicit reply_to. Admin
 * notifications pass `replyTo: null` so replies don't self-loop back to
 * ADMIN_EMAIL. Returns false when the recipient is suppressed.
 */
async function sendEmailWithDetails(
  ctx: Pick<ActionCtx, "runQuery">,
  apiKey: string,
  to: string,
  subject: string,
  html: string,
  options: {
    replyTo: string | null;
    purpose?: EmailPurpose;
    from?: string;
    cc?: readonly string[];
    headers?: Record<string, string>;
    idempotencyKey?: string;
  },
): Promise<{ sent: boolean; cc: string[] }> {
  try {
    const result = await sendResendEmail(ctx, {
      apiKey,
      from: options.from ?? FROM,
      to,
      ...(options.cc && options.cc.length > 0 ? { cc: options.cc } : {}),
      subject,
      html,
      replyTo: options.replyTo,
      purpose: options.purpose ?? "transactional",
      headers: options.headers,
      ...(options.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}),
    });
    if (!result.sent) return { sent: false, cc: [] };
    return { sent: true, cc: result.cc ?? [] };
  } catch (err) {
    const msg = err instanceof ResendSendError
      ? `[subscriptionEmails] Resend ${err.status}: ${err.body}`
      : `[subscriptionEmails] Resend request failed: ${err instanceof Error ? err.message : String(err)}`;
    console.error(msg);
    throw new Error(msg);
  }
}

async function sendEmail(
  ctx: Pick<ActionCtx, "runQuery">,
  apiKey: string,
  to: string,
  subject: string,
  html: string,
  options: {
    replyTo: string | null;
    purpose?: EmailPurpose;
    from?: string;
    cc?: readonly string[];
    headers?: Record<string, string>;
    idempotencyKey?: string;
  },
): Promise<boolean> {
  const { sent } = await sendEmailWithDetails(ctx, apiKey, to, subject, html, options);
  return sent;
}

function featureCardsHtml(planKey: string): string {
  // Pro allowlist must match the shell gate in userWelcomeHtml — otherwise a
  // `free` or unknown-tier user gets the neutral headline + "Open Dashboard"
  // CTA but still sees the 6-card Pro marketing grid below. API + unknown
  // tiers fall through to the 4-card generic grid (safe: no Pro-only claims).
  if (!PRO_PLANS.has(planKey)) {
    return `
      <tr>
        <td style="width: 50%; padding: 12px; vertical-align: top;">
          <div style="background: #111; border: 1px solid #1a1a1a; padding: 16px; height: 100%;">
            <div style="font-size: 20px; margin-bottom: 8px;">&#128273;</div>
            <div style="font-size: 13px; font-weight: 700; color: #fff; margin-bottom: 4px;">Full API Access</div>
            <div style="font-size: 12px; color: #888; line-height: 1.4;">30+ services, one API key</div>
          </div>
        </td>
        <td style="width: 50%; padding: 12px; vertical-align: top;">
          <div style="background: #111; border: 1px solid #1a1a1a; padding: 16px; height: 100%;">
            <div style="font-size: 20px; margin-bottom: 8px;">&#9889;</div>
            <div style="font-size: 13px; font-weight: 700; color: #fff; margin-bottom: 4px;">Near-Real-Time Data</div>
            <div style="font-size: 12px; color: #888; line-height: 1.4;">Priority pipeline with sub-60s refresh</div>
          </div>
        </td>
      </tr>
      <tr>
        <td style="width: 50%; padding: 12px; vertical-align: top;">
          <div style="background: #111; border: 1px solid #1a1a1a; padding: 16px; height: 100%;">
            <div style="font-size: 20px; margin-bottom: 8px;">&#129504;</div>
            <div style="font-size: 13px; font-weight: 700; color: #fff; margin-bottom: 4px;">AI Analyst</div>
            <div style="font-size: 12px; color: #888; line-height: 1.4;">Morning briefs, flash alerts, pattern detection</div>
          </div>
        </td>
        <td style="width: 50%; padding: 12px; vertical-align: top;">
          <div style="background: #111; border: 1px solid #1a1a1a; padding: 16px; height: 100%;">
            <div style="font-size: 20px; margin-bottom: 8px;">&#128232;</div>
            <div style="font-size: 13px; font-weight: 700; color: #fff; margin-bottom: 4px;">Multi-Channel Alerts</div>
            <div style="font-size: 12px; color: #888; line-height: 1.4;">Slack, Telegram, WhatsApp, Email, Discord</div>
          </div>
        </td>
      </tr>`;
  }
  // Pro plans: signature-first grid — leads with WM Analyst, Custom Widgets, MCP
  // (the three differentiators the old email buried), followed by Brief +
  // Delivery + 50+ Panels. Source of truth: docs/plans/pro-welcome-email-playground.html.
  return `
      <tr>
        <td style="width: 50%; padding: 12px; vertical-align: top;">
          <div style="background: #111; border: 1px solid #1a1a1a; padding: 16px; height: 100%;">
            <div style="font-size: 20px; margin-bottom: 8px;">&#129302;</div>
            <div style="font-size: 13px; font-weight: 700; color: #fff; margin-bottom: 4px;">WM Analyst</div>
            <div style="font-size: 12px; color: #888; line-height: 1.4;">Chat with your monitor. Ask anything, get cited answers.</div>
          </div>
        </td>
        <td style="width: 50%; padding: 12px; vertical-align: top;">
          <div style="background: #111; border: 1px solid #1a1a1a; padding: 16px; height: 100%;">
            <div style="font-size: 20px; margin-bottom: 8px;">&#129513;</div>
            <div style="font-size: 13px; font-weight: 700; color: #fff; margin-bottom: 4px;">Create Custom Widgets</div>
            <div style="font-size: 12px; color: #888; line-height: 1.4;">Describe a widget in plain English &mdash; AI builds it live.</div>
          </div>
        </td>
      </tr>
      <tr>
        <td style="width: 50%; padding: 12px; vertical-align: top;">
          <div style="background: #111; border: 1px solid #1a1a1a; padding: 16px; height: 100%;">
            <div style="font-size: 20px; margin-bottom: 8px;">&#128268;</div>
            <div style="font-size: 13px; font-weight: 700; color: #fff; margin-bottom: 4px;">MCP Integration</div>
            <div style="font-size: 12px; color: #888; line-height: 1.4;">Connect Claude Desktop, Cursor, or any MCP client to your monitor.</div>
          </div>
        </td>
        <td style="width: 50%; padding: 12px; vertical-align: top;">
          <div style="background: #111; border: 1px solid #1a1a1a; padding: 16px; height: 100%;">
            <div style="font-size: 20px; margin-bottom: 8px;">&#9728;&#65039;</div>
            <div style="font-size: 13px; font-weight: 700; color: #fff; margin-bottom: 4px;">Daily AI Brief</div>
            <div style="font-size: 12px; color: #888; line-height: 1.4;">Your morning intel, topic-grouped, before your coffee.</div>
          </div>
        </td>
      </tr>
      <tr>
        <td style="width: 50%; padding: 12px; vertical-align: top;">
          <div style="background: #111; border: 1px solid #1a1a1a; padding: 16px; height: 100%;">
            <div style="font-size: 20px; margin-bottom: 8px;">&#128236;</div>
            <div style="font-size: 13px; font-weight: 700; color: #fff; margin-bottom: 4px;">Multi-Channel Delivery</div>
            <div style="font-size: 12px; color: #888; line-height: 1.4;">Slack, Telegram, WhatsApp, Email, Discord.</div>
          </div>
        </td>
        <td style="width: 50%; padding: 12px; vertical-align: top;">
          <div style="background: #111; border: 1px solid #1a1a1a; padding: 16px; height: 100%;">
            <div style="font-size: 20px; margin-bottom: 8px;">&#128208;</div>
            <div style="font-size: 13px; font-weight: 700; color: #fff; margin-bottom: 4px;">50+ Pro Panels</div>
            <div style="font-size: 12px; color: #888; line-height: 1.4;">50+ panels across markets, geopolitics, supply chain, climate.</div>
          </div>
        </td>
      </tr>`;
}

/**
 * Minimal HTML-escape for user-influenced strings (email addresses) that get
 * interpolated into email markup. Addresses come from Clerk identities and
 * buyer-typed Dodo checkout fields — treat both as untrusted display text.
 */
function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Mask a login address for disclosure to the UNVERIFIED checkout inbox:
 * "login@example.com" → "l•••@example.com". Recognizable to its owner,
 * useless to a stranger who received the pointer because the buyer typo'd
 * the checkout address. The full address is only ever written to the login
 * inbox itself and to the admin alert.
 */
function maskEmail(address: string): string {
  const at = address.indexOf("@");
  if (at <= 1) return address;
  return `${address[0]}•••${address.slice(at)}`;
}

/**
 * Best-effort sign-in pointer to the checkout inbox (#6330). The buyer typed
 * this address at checkout and demonstrably watches it (it also receives the
 * Dodo receipt) — without this, the only inbox they may check goes silent
 * while the welcome lands somewhere they may not think to look. The address
 * is buyer-typed and may be one Resend rejects outright (typo'd domain), so
 * a failure here must never propagate — log and continue.
 */
async function sendSignInPointer(
  ctx: Pick<ActionCtx, "runQuery">,
  apiKey: string,
  checkoutEmail: string,
  loginEmail: string,
  planName: string,
  idempotencyKey?: string,
): Promise<void> {
  try {
    const sent = await sendEmail(
      ctx,
      apiKey,
      checkoutEmail,
      `Your World Monitor subscription is active — where to sign in`,
      `<div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; max-width: 600px; margin: 0 auto; background: #0a0a0a; color: #e0e0e0;">
        <div style="background: #4ade80; height: 4px;"></div>
        <div style="padding: 40px 32px;">
          <p style="font-size: 22px; font-weight: 700; color: #fff; margin: 0 0 12px;">Payment received — you're all set.</p>
          <p style="font-size: 14px; color: #999; line-height: 1.5; margin: 0 0 12px;">Your ${planName} subscription is active. This address (${escapeHtml(checkoutEmail)}) is the billing contact for the subscription.</p>
          <p style="font-size: 14px; color: #999; line-height: 1.5; margin: 0 0 24px;">To open your dashboard, sign in with <strong style="color: #fff;">${escapeHtml(maskEmail(loginEmail))}</strong> — your sign-in code will arrive in that inbox.</p>
          <div style="text-align: center;">
            <a href="https://worldmonitor.app" style="display: inline-block; background: #4ade80; color: #0a0a0a; padding: 14px 36px; text-decoration: none; font-weight: 800; font-size: 13px; text-transform: uppercase; letter-spacing: 1.5px; border-radius: 2px;">Open World Monitor</a>
          </div>
          <p style="font-size: 11px; color: #666; text-align: center; margin: 24px 0 0;">Questions? Reply to this email or contact ${ADMIN_EMAIL}.</p>
        </div>
      </div>`,
      { replyTo: ADMIN_EMAIL, ...(idempotencyKey ? { idempotencyKey } : {}) },
    );
    if (sent) console.log(`[subscriptionEmails] Sign-in pointer sent to checkout address`);
  } catch (err) {
    console.error(
      `[subscriptionEmails] Sign-in pointer to checkout address failed (continuing): ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

function userWelcomeHtml(planName: string, planKey: string, signInEmail?: string): string {
  const isPro = PRO_PLANS.has(planKey);
  // Pro path: one first step (pick when the daily brief arrives and which
  // countries alert), above the feature list, with a button that opens exactly
  // that setting. API path preserved byte-for-byte pending a separate refresh.
  // Referral block deliberately omitted — the /referrals page + credit-granting
  // logic are still Phase 9 (Todo #223). Reinstate in a follow-up once live.
  const headline = isPro
    ? `Welcome to ${planName} — your intel, delivered.`
    : `Welcome to ${planName}!`;
  const ctaLabel = isPro ? "Set Up Your Daily Brief" : "Open Dashboard";
  const ctaHref = isPro ? "https://www.worldmonitor.app/dashboard?settings=notifications" : "https://www.worldmonitor.app";
  const ctaHtml = `
    <div style="text-align: center; margin-bottom: 28px;">
      <a href="${ctaHref}" style="display: inline-block; background: #4ade80; color: #0a0a0a; padding: 14px 36px; text-decoration: none; font-weight: 800; font-size: 13px; text-transform: uppercase; letter-spacing: 1.5px; border-radius: 2px;">${ctaLabel}</a>
    </div>`;
  const firstStepHtml = isPro
    ? `
    <p style="font-size: 14px; color: #ccc; margin: 0 0 16px; line-height: 1.5; text-align: center;">Start here: choose when your daily brief arrives and which countries send you alerts.</p>${ctaHtml}`
    : "";
  const supportLine = isPro
    ? `<p style="font-size: 11px; color: #666; text-align: center; margin: 0 0 20px;">Questions? Reply to this email or ping <a href="mailto:${ADMIN_EMAIL}" style="color: #4ade80;">${ADMIN_EMAIL}</a>.</p>`
    : "";
  return `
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

    <div style="background: #111; border: 1px solid #1a1a1a; border-left: 3px solid #4ade80; padding: 20px 24px; margin-bottom: 28px;">
      <p style="font-size: 18px; font-weight: 600; color: #fff; margin: 0 0 8px;">${headline}</p>
      <p style="font-size: 14px; color: #999; margin: 0; line-height: 1.5;">${isPro ? "Your subscription is now active." : "Your subscription is now active. Here's what's unlocked:"}</p>
      ${
        signInEmail
          ? `<p style="font-size: 13px; color: #999; margin: 12px 0 0; line-height: 1.5;">Sign in with <strong style="color: #fff;">${escapeHtml(signInEmail)}</strong> — the address you entered at checkout is kept as your billing contact.</p>`
          : ""
      }
    </div>

    ${firstStepHtml}
    <table cellpadding="0" cellspacing="0" border="0" width="100%" style="margin-bottom: 28px;">
      ${featureCardsHtml(planKey)}
    </table>
    ${isPro ? "" : ctaHtml}
    ${supportLine}
  </div>

  <div style="border-top: 1px solid #1a1a1a; padding: 24px 32px; text-align: center;">
    <div style="margin-bottom: 16px;">
      <a href="https://x.com/worldmonitorai" style="color: #8a8a8a; text-decoration: none; font-size: 12px; margin: 0 12px;">X / Twitter</a>
      <a href="https://www.youtube.com/@WorldMonitorai" style="color: #8a8a8a; text-decoration: none; font-size: 12px; margin: 0 12px;">YouTube</a>
      <a href="https://github.com/koala73/worldmonitor" style="color: #8a8a8a; text-decoration: none; font-size: 12px; margin: 0 12px;">GitHub</a>
    </div>
    <p style="font-size: 11px; color: #444; margin: 0; line-height: 1.6;">
      World Monitor \u2014 Real-time intelligence for a connected world.<br />
      <a href="https://worldmonitor.app" style="color: #4ade80; text-decoration: none;">worldmonitor.app</a>
    </p>
  </div>
</div>`;
}

/**
 * Format a minor-unit amount (cents) into "$X.XX USD" / "€X.XX EUR" etc.
 * Falls back to "<amount> <currency>" if the currency lacks a known symbol.
 */
const CURRENCY_SYMBOL: Record<string, string> = {
  USD: "$", EUR: "€", GBP: "£", CAD: "$", AUD: "$", JPY: "¥", INR: "₹",
};
/**
 * Currencies Dodo sends in whole units, because they have no minor unit.
 * List: https://docs.dodopayments.com/integrations/datafast
 */
const ZERO_DECIMAL_CURRENCIES = new Set([
  "BIF", "CLP", "DJF", "GNF", "JPY", "KMF", "KRW", "MGA", "PYG", "RWF", "UGX", "VND", "VUV", "XAF", "XOF", "XPF",
]);
export function formatMoney(amountMinor: number, currency: string): string {
  const cur = currency.toUpperCase();
  const symbol = CURRENCY_SYMBOL[cur] ?? "";
  const divisor = ZERO_DECIMAL_CURRENCIES.has(cur) ? 1 : 100;
  const major = (amountMinor / divisor).toFixed(divisor === 1 ? 0 : 2);
  return symbol ? `${symbol}${major} ${cur}` : `${major} ${cur}`;
}

/**
 * The settled charge behind an admin alert, read from the `payment.succeeded`
 * row. Subscription events carry only the renewal price: once a one-cycle code
 * like BLACKFRIDAY is spent, `recurring_pre_tax_amount` is the list price and
 * the discount fields are gone, so the charge, its tax and the code exist only
 * on the payment (Black Friday 2026: $144 purchases alerted as $359.99).
 */
export const alertChargeValidator = v.object({
  amount: v.number(),
  currency: v.string(),
  tax: v.optional(v.number()),
  discountId: v.optional(v.string()),
});
type AlertCharge = Infer<typeof alertChargeValidator>;

// In production the payment.succeeded carries the same timestamp as the
// subscription event it settles. The window reaches only a minute back, so a
// renewal settled minutes before an upgrade is not taken for the upgrade's
// charge, and ten minutes forward for a late payment.
const CHARGE_MATCH_BEFORE_MS = 60_000;
const CHARGE_MATCH_AFTER_MS = 10 * 60_000;
// payment.succeeded usually lands within a second of the subscription event,
// after the alert job has started, so an alert that misses it looks once more.
export const CHARGE_RETRY_MS = 30_000;

export const findAlertCharge = internalQuery({
  args: { userId: v.string(), subscriptionId: v.string(), at: v.number() },
  handler: async (ctx, args): Promise<AlertCharge | null> => {
    const rows = await ctx.db
      .query("paymentEvents")
      .withIndex("by_userId_occurredAt", (q) =>
        q.eq("userId", args.userId)
          .gte("occurredAt", args.at - CHARGE_MATCH_BEFORE_MS)
          .lte("occurredAt", args.at + CHARGE_MATCH_AFTER_MS))
      .collect();
    const charges = rows.filter((r) =>
      r.type === "charge" && r.status === "succeeded" && r.dodoSubscriptionId === args.subscriptionId);
    const charge = charges[charges.length - 1];
    if (!charge) return null;
    const raw = charge.rawPayload as { tax?: unknown; discount_id?: unknown } | null;
    return {
      amount: charge.amount,
      currency: charge.currency,
      tax: typeof raw?.tax === "number" ? raw.tax : undefined,
      discountId: typeof raw?.discount_id === "string" && raw.discount_id ? raw.discount_id : undefined,
    };
  },
});

/** The charge for an alert, or null when it is not recorded (or cannot be looked up). */
async function lookUpAlertCharge(
  ctx: ActionCtx,
  args: { userId: string; subscriptionId?: string; eventAt?: number },
): Promise<AlertCharge | null> {
  if (!args.subscriptionId || typeof args.eventAt !== "number") return null;
  return await ctx.runQuery(internal.payments.subscriptionEmails.findAlertCharge, {
    userId: args.userId,
    subscriptionId: args.subscriptionId,
    at: args.eventAt,
  });
}

function chargedMoney(charge: AlertCharge): string {
  const tax = charge.tax && charge.tax > 0 ? ` (incl. ${formatMoney(charge.tax, charge.currency)} tax)` : "";
  return `${formatMoney(charge.amount, charge.currency)}${tax}`;
}

/**
 * Build the Amount/Discount rows for the admin notification: what the
 * customer was charged, how it compares to the catalog list price (did they
 * pay full price or use a code), and the renewal when it differs. Without a
 * recorded charge only the renewal price is known, and it is labelled as such.
 */
function buildPriceRowsHtml(args: {
  planKey: string;
  recurringPreTaxAmount?: number;
  currency?: string;
  taxInclusive?: boolean;
  discountId?: string;
  charge?: AlertCharge;
}): string {
  const rows: string[] = [];
  const currency = args.currency ?? "USD";
  const renewal = args.recurringPreTaxAmount;
  const renewalTaxNote = args.taxInclusive ? " (tax incl.)" : " (pre-tax)";
  const listCents = PRODUCT_CATALOG[args.planKey]?.priceCents;
  const charge = args.charge;

  if (charge) {
    const paid = charge.amount - (charge.tax ?? 0);
    rows.push(
      `<tr><td style="color: #888; padding-right: 16px;">Amount Paid:</td><td style="color: #fff;">${chargedMoney(charge)}</td></tr>`,
    );
    // List Price / Saved comparison is USD-only. PRODUCT_CATALOG.priceCents is
    // hard-coded in USD, so subtracting it from a non-USD `paid` (Dodo's
    // adaptive-currency mode bills EUR/GBP/etc.) would produce a meaningless
    // delta with the wrong currency label. Skip the comparison rows in that
    // case rather than show misleading numbers — Amount Paid + Discount are
    // still rendered. The list price is pre-tax, so it is compared with the
    // charge less its tax.
    if (
      charge.currency.toUpperCase() === "USD" &&
      typeof listCents === "number" &&
      listCents > 0 &&
      listCents !== paid
    ) {
      const savedCents = listCents - paid;
      const pct = Math.round((savedCents / listCents) * 100);
      rows.push(
        `<tr><td style="color: #888; padding-right: 16px;">List Price:</td><td style="color: #fff;">${formatMoney(listCents, "USD")}</td></tr>`,
      );
      if (savedCents > 0) {
        rows.push(
          `<tr><td style="color: #888; padding-right: 16px;">Saved:</td><td style="color: #4ade80;">${formatMoney(savedCents, "USD")} (${pct}% off)</td></tr>`,
        );
      }
    }
    if (typeof renewal === "number" && (renewal !== paid || currency.toUpperCase() !== charge.currency.toUpperCase())) {
      rows.push(
        `<tr><td style="color: #888; padding-right: 16px;">Renews At:</td><td style="color: #fff;">${formatMoney(renewal, currency)}${renewalTaxNote}</td></tr>`,
      );
    }
  } else if (typeof renewal === "number") {
    rows.push(
      `<tr><td style="color: #888; padding-right: 16px;">Renewal Price:</td><td style="color: #fff;">${formatMoney(renewal, currency)}${renewalTaxNote}</td></tr>`,
    );
  }
  const discountId = charge?.discountId ?? args.discountId;
  if (discountId) {
    rows.push(
      `<tr><td style="color: #888; padding-right: 16px;">Discount:</td><td style="color: #fff; font-size: 12px;">${escapeHtml(discountId)}</td></tr>`,
    );
  }
  return rows.join("");
}

/**
 * Send welcome email to user + admin notification on new subscription.
 * Scheduled from handleSubscriptionActive via ctx.scheduler.
 */
export const canSendBillingEmail = internalQuery({
  args: { userId: v.string() },
  handler: async (ctx, args) => !(await billingDeletionForUser(ctx, args.userId)),
});

/**
 * Where a new subscriber came from, gathered at the webhook boundary
 * (`buildConversionContext`) from the checkout's Dodo metadata, the billing
 * address and the users row. Admin-only: the customer welcome never reads it.
 * `purchasedAt` is the activation event time, so day counts stay stable no
 * matter when the scheduled send runs.
 */
export const conversionContextValidator = v.object({
  purchasedAt: v.number(),
  acquisition: v.optional(v.object({
    source: v.optional(v.string()),
    medium: v.optional(v.string()),
    campaign: v.optional(v.string()),
    referrer: v.optional(v.string()),
    landing: v.optional(v.string()),
    path: v.optional(v.string()),
    firstSeen: v.optional(v.string()),
  })),
  mcpAttribution: v.optional(v.string()),
  mcpClientSource: v.optional(v.string()),
  mcpClientName: v.optional(v.string()),
  mcpConnectedClientSource: v.optional(v.string()),
  mcpConnectedClientName: v.optional(v.string()),
  referralCode: v.optional(v.string()),
  referrerEmail: v.optional(v.string()),
  billingCountry: v.optional(v.string()),
  accountFirstSeenAt: v.optional(v.number()),
});
export type ConversionContext = Infer<typeof conversionContextValidator>;

function adminRow(label: string, value: string): string {
  return `<tr><td style="color: #888; padding-right: 16px;">${label}:</td><td style="color: #fff;">${escapeHtml(value)}</td></tr>`;
}

function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** "2026-03-11 (10 days before purchase)", counted in UTC calendar days. */
function dayBeforePurchase(day: string, purchasedAt: number): string {
  const days = Math.round((Date.parse(`${utcDay(purchasedAt)}T00:00:00Z`) - Date.parse(`${day}T00:00:00Z`)) / DAY_MS);
  if (!Number.isFinite(days) || days < 0) return day;
  if (days === 0) return `${day} (same day as purchase)`;
  return `${day} (${days} day${days === 1 ? "" : "s"} before purchase)`;
}

const OWN_DOMAIN = "worldmonitor.app";

// Stored utm_source tokens are dash-normalized (`chatgpt.com` → `chatgpt-com`).
const AI_ASSISTANT_SOURCES: ReadonlyMap<string, string> = new Map([
  ["chatgpt-com", "ChatGPT"],
  ["chat-openai-com", "ChatGPT"],
  ["openai", "ChatGPT"],
  ["perplexity", "Perplexity"],
  ["perplexity-ai", "Perplexity"],
  ["claude", "Claude"],
  ["claude-ai", "Claude"],
  ["anthropic", "Claude"],
  ["copilot", "Copilot"],
  ["copilot-com", "Copilot"],
  ["copilot-microsoft-com", "Copilot"],
  ["gemini", "Gemini"],
  ["gemini-google-com", "Gemini"],
  ["grok", "Grok"],
  ["grok-com", "Grok"],
  ["deepseek", "DeepSeek"],
  ["chat-deepseek-com", "DeepSeek"],
  ["meta-ai", "Meta AI"],
  ["poe", "Poe"],
]);

function sourceLabel(source: string | undefined): string | undefined {
  const name = source ? AI_ASSISTANT_SOURCES.get(source) : undefined;
  return name ? `${name} (${source})` : source;
}

const MCP_CLIENT_LABELS: Record<AgentClientSource, string> = {
  chatgpt: "ChatGPT",
  claude: "Claude",
  codex: "Codex",
  cursor: "Cursor",
  gemini: "Gemini",
  "grok-bot": "Grok",
  perplexity: "Perplexity",
  other: "Other MCP client",
};

function formatMcpClientLabel(source: AgentClientSource, rawName?: string): string {
  if (source !== "other") return MCP_CLIENT_LABELS[source];
  return normalizeMcpClientName(rawName) ?? MCP_CLIENT_LABELS.other;
}

function conversionRowsHtml(conversion: ConversionContext): string {
  const { acquisition, purchasedAt } = conversion;
  const rows: string[] = [];
  const sourceParts = [sourceLabel(acquisition?.source), acquisition?.medium, acquisition?.campaign].filter(Boolean);
  if (sourceParts.length > 0) rows.push(adminRow("Source", sourceParts.join(" / ")));
  else if (!acquisition && !conversion.mcpAttribution && !conversion.referralCode) {
    rows.push(adminRow("Source", "not captured"));
  }
  if (acquisition?.referrer) {
    // ChatGPT tags cited links with utm_source but sends no Referer, so a
    // tagged first touch records "direct" even though the link named its source.
    // "direct" also covers a referrer that failed host validation, hence "recorded".
    const taggedWithoutReferrer = acquisition.referrer === "direct" && Boolean(acquisition.source);
    // Our own host as the referrer means the record was written on a second
    // page view; the page the visitor entered on was never captured.
    const internal = acquisition.referrer === OWN_DOMAIN || acquisition.referrer.endsWith(`.${OWN_DOMAIN}`);
    rows.push(adminRow(
      "Referrer",
      taggedWithoutReferrer
        ? "none recorded (source from utm tag)"
        : internal ? `${acquisition.referrer} (internal link; the entry page was not recorded)` : acquisition.referrer,
    ));
  }
  const landingPage = acquisition?.path && acquisition.landing
    ? `${acquisition.path} (${acquisition.landing})`
    : acquisition?.path ?? acquisition?.landing;
  if (landingPage) rows.push(adminRow("Landing Page", landingPage));
  if (acquisition?.firstSeen) {
    // The first-touch record is a per-browser cookie (90-day TTL, captured
    // since 2026-10-24), so an account can predate it by months. Say so rather
    // than print a "first visit" later than the account's first sighting.
    const accountIsOlder = typeof conversion.accountFirstSeenAt === "number"
      && utcDay(conversion.accountFirstSeenAt) < acquisition.firstSeen;
    const firstVisit = dayBeforePurchase(acquisition.firstSeen, purchasedAt);
    rows.push(adminRow("First Visit", accountIsOlder ? `${firstVisit} in this browser; the account is older` : firstVisit));
  }
  if (conversion.mcpAttribution) {
    rows.push(adminRow("MCP Funnel", conversion.mcpAttribution));
    const source = normalizeAgentClientSource(conversion.mcpClientSource);
    const connectedSource = normalizeAgentClientSource(conversion.mcpConnectedClientSource);
    const client = source ? formatMcpClientLabel(source, conversion.mcpClientName)
      : connectedSource ? `${formatMcpClientLabel(connectedSource, conversion.mcpConnectedClientName)} (connected client)`
      : "not captured";
    rows.push(adminRow("MCP Client", client));
  }
  if (conversion.referralCode) {
    rows.push(adminRow(
      "Referral",
      conversion.referrerEmail ? `${conversion.referralCode} (${conversion.referrerEmail})` : conversion.referralCode,
    ));
  }
  if (conversion.billingCountry) rows.push(adminRow("Billing Country", conversion.billingCountry));
  if (typeof conversion.accountFirstSeenAt === "number") {
    rows.push(adminRow("Account First Seen", dayBeforePurchase(utcDay(conversion.accountFirstSeenAt), purchasedAt)));
  }
  return rows.join("");
}

const sendSubscriptionEmailsArgs = {
  userEmail: v.string(),
  planKey: v.string(),
  userId: v.string(),
  // Optional: previously rendered as a "Subscription:" row in the admin
  // email, now dropped (opaque sub_… IDs were never the question being
  // answered when the email landed). Kept as v.optional so any in-flight
  // scheduled action enqueued before this deploy still validates on retry.
  subscriptionId: v.optional(v.string()),
  recurringPreTaxAmount: v.optional(v.number()),
  currency: v.optional(v.string()),
  taxInclusive: v.optional(v.boolean()),
  discountId: v.optional(v.string()),
  // The subscription.active event time, used to find the payment.succeeded
  // row for the admin alert. Optional so jobs queued before it still validate.
  eventAt: v.optional(v.number()),
  // Filled in by the alert job once it has looked the charge up.
  charge: v.optional(alertChargeValidator),
  // #6330: set only when the Dodo checkout email differs from the login
  // email in `userEmail`. Adds the sign-in line to the welcome, a pointer
  // email to the checkout inbox, and the Billing Email row for admin.
  checkoutEmail: v.optional(v.string()),
  // Corporate domains on which `userId` already held an active paid-through
  // subscription before this activation (snapshotted in the activation
  // mutation so back-to-back checkouts never hide the first expansion alert).
  // Optional so jobs queued before this field existed still validate.
  priorCorporateDomains: v.optional(v.array(v.string())),
  // Optional so jobs queued before this field existed still validate.
  conversion: v.optional(conversionContextValidator),
  // Set when this activation brings back a customer whose earlier paid access
  // had ended: when that access ended. Marks the admin alert as a return.
  returningAfter: v.optional(v.number()),
};

/** The admin "New Subscription" alert: what was bought, by whom, and from where. */
export function adminNewSubscriptionHtml(args: ObjectType<typeof sendSubscriptionEmailsArgs>): string {
  const planName = PLAN_DISPLAY[args.planKey] ?? args.planKey;
  const priceRows = buildPriceRowsHtml({
    planKey: args.planKey,
    recurringPreTaxAmount: args.recurringPreTaxAmount,
    currency: args.currency,
    taxInclusive: args.taxInclusive,
    discountId: args.discountId,
    charge: args.charge,
  });
  const returning = typeof args.returningAfter === "number";
  return `<div style="font-family: monospace; padding: 20px; background: #0a0a0a; color: #e0e0e0;">
        <p style="color: #4ade80; font-size: 16px; font-weight: bold;">${returning ? "Returning Subscriber" : "New Subscription"}</p>
        <table style="font-size: 14px; line-height: 1.8;">
          <tr><td style="color: #888; padding-right: 16px;">Plan:</td><td style="color: #fff;">${planName}</td></tr>
          <tr><td style="color: #888; padding-right: 16px;">Email:</td><td style="color: #fff;">${escapeHtml(args.userEmail)}</td></tr>
          ${args.checkoutEmail ? `<tr><td style="color: #888; padding-right: 16px;">Billing Email:</td><td style="color: #fff;">${escapeHtml(args.checkoutEmail)}</td></tr>` : ""}
          ${priceRows}
          ${returning ? adminRow("Previous Access Ended", utcDay(args.returningAfter as number)) : ""}
          ${args.conversion ? conversionRowsHtml(args.conversion) : ""}
          <tr><td style="color: #888; padding-right: 16px;">User ID:</td><td style="color: #fff; font-size: 12px;">${escapeHtml(args.userId)}</td></tr>
        </table>
      </div>`;
}

export const sendSubscriptionEmails = internalAction({
  args: sendSubscriptionEmailsArgs,
  handler: async (ctx, args) => {
    const canSend = () => ctx.runQuery(internal.payments.subscriptionEmails.canSendBillingEmail, { userId: args.userId });
    if (!await canSend()) return;
    const apiKey = process.env.RESEND_API_KEY;
    if (!apiKey) {
      console.error("[subscriptionEmails] RESEND_API_KEY not set");
      return;
    }

    const planName = PLAN_DISPLAY[args.planKey] ?? args.planKey;

    // Each of the three sends is independently guarded: a rejection or outage
    // on any one of them must not swallow the others. A scheduled
    // internalAction is not auto-retried, so an unguarded throw is a permanent
    // loss of everything sequenced after it — the welcome (customer), the
    // pointer (customer's checkout inbox), and the admin alert (the only ops
    // signal that a paid conversion happened) each matter on their own.

    const eventKey = `${args.subscriptionId ?? args.userId}/${args.eventAt ?? args.planKey}`;

    // 1. Welcome email to user. reply_to routes "Reply to this email" (in the
    // Pro support line) to ADMIN_EMAIL — FROM is noreply@ and Gmail honours
    // Reply-To over From when both are present.
    try {
      const sent = await sendEmail(
        ctx,
        apiKey,
        args.userEmail,
        `Welcome to World Monitor ${planName}`,
        userWelcomeHtml(planName, args.planKey, args.checkoutEmail ? args.userEmail : undefined),
        { replyTo: ADMIN_EMAIL, idempotencyKey: `sub-welcome/${eventKey}` },
      );
      if (sent) console.log(`[subscriptionEmails] Welcome email sent to ${args.userEmail}`);
    } catch (err) {
      console.error(
        `[subscriptionEmails] Welcome email failed (continuing): ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    // 1b. Sign-in pointer to the checkout inbox (#6330) — see sendSignInPointer.
    if (!await canSend()) return;
    if (args.checkoutEmail) {
      await sendSignInPointer(
        ctx,
        apiKey,
        args.checkoutEmail,
        args.userEmail,
        planName,
        `sub-signin-pointer/${eventKey}`,
      );
    }

    // 2. Admin notification — leads with what the user actually paid (and how
    // it compares to list price) instead of the opaque subscription_id, which
    // is rarely the question being asked when this email lands.
    if (!await canSend()) return;
    await sendAdminNewSubscriptionAlert(ctx, apiKey, args, { final: false });

    // 3. Admin corporate-domain expansion alert — fires when a 2nd+ distinct
    // paid user subscribes from the same non-free corporate domain so sales/ops
    // can offer team consolidation (API Business / Enterprise seats).
    if (!await canSend()) return;
    await sendAdminCorporateExpansionAlerts(ctx, apiKey, args);
  },
});

const CORPORATE_PEER_PAGE_SIZE = 100;
const CORPORATE_PEER_MAX_PAGES = 50;
const CORPORATE_PEER_HTML_CAP = 20;

export type CorporateDomainPeer = {
  userId: string;
  email: string;
  planKey: string;
};

/**
 * Extract unique corporate domains eligible for multi-seat expansion alerts
 * from a new subscriber's login and billing emails. Excludes free/consumer
 * providers, disposable domains (via `isCorporateDomain`), RFC 2606 reserved
 * domains, and `worldmonitor.app`.
 */
export function extractCorporateDomainsForExpansion(
  userEmail: string,
  checkoutEmail?: string,
): string[] {
  const seen = new Set<string>();
  const domains: string[] = [];
  for (const raw of [userEmail, checkoutEmail]) {
    if (!raw || !isCorporateDomain(raw)) continue;
    const domain = extractDomain(raw);
    if (!domain) continue;
    if (isReservedEmailDomain(domain)) continue;
    if (domain === OWN_DOMAIN || domain.endsWith(`.${OWN_DOMAIN}`)) continue;
    if (seen.has(domain)) continue;
    seen.add(domain);
    domains.push(domain);
  }
  return domains;
}

/**
 * Bounded paginated scan of active, paid-through subscriptions for other
 * distinct users sharing `domain` (on either their billing or login email).
 */
export const scanCorporateDomainPeerPage = internalQuery({
  args: {
    domain: v.string(),
    excludeUserId: v.string(),
    newSubscriptionId: v.optional(v.string()),
    skipPriorCheck: v.optional(v.boolean()),
    asOf: v.number(),
    cursor: v.optional(v.union(v.string(), v.null())),
  },
  handler: async (ctx, args) => {
    // Fallback for in-flight jobs queued before `priorCorporateDomains` was
    // snapshotted in the activation mutation: check on page 0 whether the buyer
    // already held another active paid-through subscription on this domain.
    if (!args.cursor && !args.skipPriorCheck) {
      const ownSubs = await ctx.db
        .query("subscriptions")
        .withIndex("by_userId", (q) => q.eq("userId", args.excludeUserId))
        .collect();
      const ownUser = await ctx.db
        .query("users")
        .withIndex("by_userId", (q) => q.eq("userId", args.excludeUserId))
        .first();
      const ownLoginEmail = (ownUser?.normalizedEmail ?? ownUser?.email)?.trim() || "";
      const ownLoginMatches = ownLoginEmail !== "" && extractDomain(ownLoginEmail) === args.domain;
      let priorMatchingCount = 0;
      for (const sub of ownSubs) {
        if (sub.status !== "active" || sub.currentPeriodEnd <= args.asOf) continue;
        if (args.newSubscriptionId && sub.dodoSubscriptionId === args.newSubscriptionId) continue;
        if (ownLoginMatches) {
          priorMatchingCount++;
          continue;
        }
        const ownBilling = await resolveBillingRecipient(ctx, sub);
        if (ownBilling && extractDomain(ownBilling) === args.domain) {
          priorMatchingCount++;
        }
      }
      const alreadyCounted = args.newSubscriptionId
        ? priorMatchingCount >= 1
        : priorMatchingCount >= 2;
      if (alreadyCounted) {
        return {
          alreadyCounted: true,
          peers: [] as CorporateDomainPeer[],
          continueCursor: "",
          isDone: true,
        };
      }
    }

    const page = await ctx.db
      .query("subscriptions")
      .withIndex("by_status_currentPeriodEnd", (q) =>
        q.eq("status", "active").gt("currentPeriodEnd", args.asOf),
      )
      .paginate({ numItems: CORPORATE_PEER_PAGE_SIZE, cursor: args.cursor ?? null });

    const peers: CorporateDomainPeer[] = [];
    const matchedUsers = new Set<string>();
    const loginEmailCache = new Map<string, string | null>();

    for (const sub of page.page) {
      if (sub.userId === args.excludeUserId) continue;
      if (sub.userId.startsWith("deleted:")) continue;
      if (matchedUsers.has(sub.userId)) continue;

      const billingEmail = await resolveBillingRecipient(ctx, sub);
      if (billingEmail && extractDomain(billingEmail) === args.domain) {
        matchedUsers.add(sub.userId);
        peers.push({ userId: sub.userId, email: billingEmail, planKey: sub.planKey });
        continue;
      }

      let loginEmail = loginEmailCache.get(sub.userId);
      if (loginEmail === undefined) {
        const userRow = await ctx.db
          .query("users")
          .withIndex("by_userId", (q) => q.eq("userId", sub.userId))
          .first();
        loginEmail = (userRow?.normalizedEmail ?? userRow?.email)?.trim() || null;
        loginEmailCache.set(sub.userId, loginEmail);
      }
      if (loginEmail && extractDomain(loginEmail) === args.domain) {
        matchedUsers.add(sub.userId);
        peers.push({ userId: sub.userId, email: loginEmail, planKey: sub.planKey });
      }
    }

    return {
      alreadyCounted: false,
      peers,
      continueCursor: page.continueCursor,
      isDone: page.isDone,
    };
  },
});

export function adminCorporateExpansionHtml(args: {
  domain: string;
  totalPaidUsers: number;
  truncated?: boolean;
  newSubscriber: {
    userId: string;
    email: string;
    checkoutEmail?: string;
    planKey: string;
  };
  existingPeers: CorporateDomainPeer[];
}): string {
  const planName = PLAN_DISPLAY[args.newSubscriber.planKey] ?? args.newSubscriber.planKey;
  const countLabel = `${args.totalPaidUsers}${args.truncated ? "+" : ""}`;
  const visiblePeers = args.existingPeers.slice(0, CORPORATE_PEER_HTML_CAP);
  const hiddenCount = args.existingPeers.length - visiblePeers.length;
  const peerRows = visiblePeers
    .map((peer) => {
      const peerPlan = PLAN_DISPLAY[peer.planKey] ?? peer.planKey;
      return `<tr>
        <td style="color: #fff; padding-right: 16px;">${escapeHtml(peer.email)}</td>
        <td style="color: #ccc; padding-right: 16px;">${escapeHtml(peerPlan)}</td>
        <td style="color: #888; font-size: 12px;">${escapeHtml(peer.userId)}</td>
      </tr>`;
    })
    .join("");
  const moreRow = hiddenCount > 0
    ? `<tr><td colspan="3" style="color: #888; padding-top: 6px;">…and ${hiddenCount} more active paid user${hiddenCount === 1 ? "" : "s"}</td></tr>`
    : "";

  return `<div style="font-family: monospace; padding: 20px; background: #0a0a0a; color: #e0e0e0;">
        <p style="color: #fbbf24; font-size: 16px; font-weight: bold;">Corporate Domain Expansion Signal</p>
        <p style="color: #ccc; font-size: 13px; margin: 0 0 14px;">${escapeHtml(countLabel)} distinct active paid users now share <strong>@${escapeHtml(args.domain)}</strong> — candidate for team / Enterprise seat consolidation.</p>
        <table style="font-size: 14px; line-height: 1.8; margin-bottom: 16px;">
          <tr><td style="color: #888; padding-right: 16px;">Domain:</td><td style="color: #fff;">${escapeHtml(args.domain)}</td></tr>
          <tr><td style="color: #888; padding-right: 16px;">Active Paid Users:</td><td style="color: #fbbf24; font-weight: bold;">${escapeHtml(countLabel)}</td></tr>
          <tr><td style="color: #888; padding-right: 16px;">New Subscriber:</td><td style="color: #fff;">${escapeHtml(args.newSubscriber.email)} (${escapeHtml(planName)})</td></tr>
          ${args.newSubscriber.checkoutEmail ? `<tr><td style="color: #888; padding-right: 16px;">Billing Email:</td><td style="color: #fff;">${escapeHtml(args.newSubscriber.checkoutEmail)}</td></tr>` : ""}
          <tr><td style="color: #888; padding-right: 16px;">New User ID:</td><td style="color: #fff; font-size: 12px;">${escapeHtml(args.newSubscriber.userId)}</td></tr>
        </table>
        <p style="color: #888; font-size: 12px; text-transform: uppercase; letter-spacing: 0.05em; margin: 0 0 6px;">Existing Active Paid Users on @${escapeHtml(args.domain)}</p>
        <table style="font-size: 13px; line-height: 1.7;">
          ${peerRows}
          ${moreRow}
        </table>
      </div>`;
}

async function sendAdminCorporateExpansionAlerts(
  ctx: ActionCtx,
  apiKey: string,
  args: ObjectType<typeof sendSubscriptionEmailsArgs>,
): Promise<void> {
  const domains = extractCorporateDomainsForExpansion(args.userEmail, args.checkoutEmail);
  if (domains.length === 0) return;

  const hasPriorSnapshot = args.priorCorporateDomains !== undefined;
  const priorSet = new Set(args.priorCorporateDomains ?? []);
  const now = Date.now();
  const asOf = typeof args.eventAt === "number" ? Math.min(now, args.eventAt) : now;

  for (const domain of domains) {
    if (priorSet.has(domain)) continue;
    try {
      const peersByUserId = new Map<string, CorporateDomainPeer>();
      let cursor: string | null = null;
      let isDone = false;
      for (let pageIndex = 0; pageIndex < CORPORATE_PEER_MAX_PAGES; pageIndex++) {
        const page: {
          alreadyCounted: boolean;
          peers: CorporateDomainPeer[];
          continueCursor: string;
          isDone: boolean;
        } = await ctx.runQuery(internal.payments.subscriptionEmails.scanCorporateDomainPeerPage, {
          domain,
          excludeUserId: args.userId,
          newSubscriptionId: args.subscriptionId,
          skipPriorCheck: hasPriorSnapshot,
          asOf,
          cursor,
        });
        if (page.alreadyCounted) {
          peersByUserId.clear();
          isDone = true;
          break;
        }
        for (const peer of page.peers) {
          if (!peersByUserId.has(peer.userId)) peersByUserId.set(peer.userId, peer);
        }
        isDone = page.isDone;
        if (isDone) break;
        cursor = page.continueCursor;
      }

      if (peersByUserId.size === 0) continue;

      const totalPaidUsers = peersByUserId.size + 1;
      const truncated = !isDone;
      const safeDomain = domain.replace(/[\r\n\0]/g, "");
      const countLabel = `${totalPaidUsers}${truncated ? "+" : ""}`;
      await sendEmail(
        ctx,
        apiKey,
        ADMIN_EMAIL,
        `[WM] Corporate Expansion: ${countLabel} paid users at ${safeDomain}`,
        adminCorporateExpansionHtml({
          domain: safeDomain,
          totalPaidUsers,
          truncated,
          newSubscriber: {
            userId: args.userId,
            email: args.userEmail,
            checkoutEmail: args.checkoutEmail,
            planKey: args.planKey,
          },
          existingPeers: [...peersByUserId.values()],
        }),
        {
          replyTo: null,
          idempotencyKey: `sub-corp-expansion/${args.subscriptionId ?? args.userId}/${safeDomain}`,
        },
      );
      console.log(
        `[subscriptionEmails] Corporate expansion alert sent for ${safeDomain} (${countLabel} paid users)`,
      );
    } catch (err) {
      // sentry-coverage-ok best-effort admin expansion signal in Convex action (no silent-capture helper; must not abort sibling domain checks)
      console.error(
        `[subscriptionEmails] Corporate expansion alert failed for ${domain} (continuing): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}

/**
 * Send the admin new-subscription alert with the recorded charge. When the
 * payment has not landed yet, the first attempt hands off to
 * `sendAdminNewSubscriptionAlertRetry` instead of reporting the renewal price
 * as if it were the payment; the retry sends whatever it finds.
 */
async function sendAdminNewSubscriptionAlert(
  ctx: ActionCtx,
  apiKey: string,
  args: ObjectType<typeof sendSubscriptionEmailsArgs>,
  opts: { final: boolean },
): Promise<void> {
  const planName = PLAN_DISPLAY[args.planKey] ?? args.planKey;
  try {
    const charge = args.charge ?? await lookUpAlertCharge(ctx, args);
    if (!charge && !opts.final && args.subscriptionId && typeof args.eventAt === "number") {
      await ctx.scheduler.runAfter(
        CHARGE_RETRY_MS,
        internal.payments.subscriptionEmails.sendAdminNewSubscriptionAlertRetry,
        args,
      );
      return;
    }
    await sendEmail(
      ctx,
      apiKey,
      ADMIN_EMAIL,
      `[WM] New User Subscribed to ${planName}${typeof args.returningAfter === "number" ? " — returning customer" : ""}`,
      adminNewSubscriptionHtml({ ...args, charge: charge ?? undefined }),
      {
        replyTo: null,
        idempotencyKey: `sub-admin-new/${args.subscriptionId ?? args.userId}/${args.eventAt ?? args.planKey}`,
      },
    );
    console.log(`[subscriptionEmails] Admin notification sent for ${args.userEmail}`);
  } catch (err) {
    console.error(
      `[subscriptionEmails] Admin notification failed (continuing): ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * The admin alert for a returning customer's paid activation. The customer
 * gets the welcome-back email instead of the first-purchase welcome, but the
 * purchase is still a paid conversion admin must see, and the alert keeps the
 * "[WM] New User Subscribed" subject so subscription counts include it.
 */
export const sendReturningSubscriberAdminAlert = internalAction({
  args: sendSubscriptionEmailsArgs,
  handler: async (ctx, args) => {
    if (!await ctx.runQuery(internal.payments.subscriptionEmails.canSendBillingEmail, { userId: args.userId })) return;
    const apiKey = process.env.RESEND_API_KEY;
    if (!apiKey) {
      console.error("[subscriptionEmails] RESEND_API_KEY not set");
      return;
    }
    await sendAdminNewSubscriptionAlert(ctx, apiKey, args, { final: false });
  },
});

/** The second and last look for the charge behind a new-subscription alert. */
export const sendAdminNewSubscriptionAlertRetry = internalAction({
  args: sendSubscriptionEmailsArgs,
  handler: async (ctx, args) => {
    if (!await ctx.runQuery(internal.payments.subscriptionEmails.canSendBillingEmail, { userId: args.userId })) return;
    const apiKey = process.env.RESEND_API_KEY;
    if (!apiKey) {
      console.error("[subscriptionEmails] RESEND_API_KEY not set");
      return;
    }
    await sendAdminNewSubscriptionAlert(ctx, apiKey, args, { final: true });
  },
});

const PERIOD_LABEL: Record<string, string> = { monthly: "month", annual: "year" };

function priceWithPeriod(amount: number, currency: string, planKey: string): string {
  const period = PERIOD_LABEL[PRODUCT_CATALOG[planKey]?.billingPeriod ?? ""];
  return period ? `${formatMoney(amount, currency)} / ${period}` : formatMoney(amount, currency);
}

function signedMoney(amountMinor: number, currency: string): string {
  return `${amountMinor < 0 ? "-" : "+"}${formatMoney(Math.abs(amountMinor), currency)}`;
}

/**
 * The price delta, per period when both plans bill on the same period and
 * annualized otherwise. Null when either price is unknown or the currencies
 * differ (no meaningful subtraction).
 */
function planPriceChange(args: PlanUpgradeEmailArgs): string | null {
  const { oldAmount, oldCurrency } = args;
  // A discounted first period is a one-off; the ongoing change is against the list renewal.
  const renewal = discountedRenewal(args);
  const newAmount = renewal ? renewal.amount : args.newAmount;
  const newCurrency = renewal ? renewal.currency : args.newCurrency;
  if (typeof oldAmount !== "number" || typeof newAmount !== "number" || !oldCurrency || !newCurrency) return null;
  if (oldCurrency.toUpperCase() !== newCurrency.toUpperCase()) return null;
  const fromPeriod = PRODUCT_CATALOG[args.fromPlanKey]?.billingPeriod;
  const toPeriod = PRODUCT_CATALOG[args.toPlanKey]?.billingPeriod;
  if (fromPeriod === toPeriod) {
    const period = PERIOD_LABEL[toPeriod ?? ""];
    const delta = signedMoney(newAmount - oldAmount, newCurrency);
    return period ? `${delta} / ${period}` : delta;
  }
  const perYear = (amount: number, period: string | undefined) => (period === "monthly" ? amount * 12 : amount);
  return `${signedMoney(perYear(newAmount, toPeriod) - perYear(oldAmount, fromPeriod), newCurrency)} / year (annualized)`;
}

/** The target plan's list price when the new amount is a discounted first period, else null. */
function discountedRenewal(args: PlanUpgradeEmailArgs): { amount: number; currency: string } | null {
  if (!args.newDiscounted) return null;
  const list = PRODUCT_CATALOG[args.toPlanKey]?.priceCents;
  return typeof list === "number" && list > 0 ? { amount: list, currency: "USD" } : null;
}

const sendPlanUpgradeAdminEmailArgs = {
  userId: v.string(),
  userEmail: v.optional(v.string()),
  fromPlanKey: v.string(),
  toPlanKey: v.string(),
  oldAmount: v.optional(v.number()),
  oldCurrency: v.optional(v.string()),
  oldIsListPrice: v.optional(v.boolean()),
  newAmount: v.optional(v.number()),
  newCurrency: v.optional(v.string()),
  newDiscounted: v.optional(v.boolean()),
  // Used to find the switch's own charge (prorated, with any code applied).
  // Optional so jobs queued before these fields still validate.
  subscriptionId: v.optional(v.string()),
  eventAt: v.optional(v.number()),
  charge: v.optional(alertChargeValidator),
  chargeRetried: v.optional(v.boolean()),
};
type PlanUpgradeEmailArgs = ObjectType<typeof sendPlanUpgradeAdminEmailArgs>;

export function planUpgradeSubject(args: Pick<PlanUpgradeEmailArgs, "fromPlanKey" | "toPlanKey">): string {
  const name = (key: string) => PLAN_DISPLAY[key] ?? key;
  return `[WM] Plan Upgrade: ${name(args.fromPlanKey)} → ${name(args.toPlanKey)}`;
}

export function adminPlanUpgradeHtml(args: PlanUpgradeEmailArgs): string {
  const rows = [
    adminRow("From", PLAN_DISPLAY[args.fromPlanKey] ?? args.fromPlanKey),
    adminRow("To", PLAN_DISPLAY[args.toPlanKey] ?? args.toPlanKey),
  ];
  if (typeof args.oldAmount === "number") {
    const price = priceWithPeriod(args.oldAmount, args.oldCurrency ?? "USD", args.fromPlanKey);
    rows.push(adminRow("Old Price", args.oldIsListPrice ? `${price} (list price)` : price));
  }
  if (typeof args.newAmount === "number") {
    const price = priceWithPeriod(args.newAmount, args.newCurrency ?? "USD", args.toPlanKey);
    const period = PERIOD_LABEL[PRODUCT_CATALOG[args.toPlanKey]?.billingPeriod ?? ""] ?? "period";
    rows.push(adminRow("New Price", args.newDiscounted ? `${price} (discounted first ${period})` : price));
  }
  const renewal = discountedRenewal(args);
  if (renewal) {
    rows.push(adminRow("Renews At", `${priceWithPeriod(renewal.amount, renewal.currency, args.toPlanKey)} (list price)`));
  }
  if (args.charge) {
    rows.push(adminRow("Charged Now", chargedMoney(args.charge)));
    if (args.charge.discountId) rows.push(adminRow("Discount", args.charge.discountId));
  }
  const change = planPriceChange(args);
  if (change) rows.push(adminRow("Change", change));
  if (args.userEmail) rows.push(adminRow("Email", args.userEmail));
  rows.push(`<tr><td style="color: #888; padding-right: 16px;">User ID:</td><td style="color: #fff; font-size: 12px;">${escapeHtml(args.userId)}</td></tr>`);
  return `<div style="font-family: monospace; padding: 20px; background: #0a0a0a; color: #e0e0e0;">
        <p style="color: #4ade80; font-size: 16px; font-weight: bold;">Plan Upgrade</p>
        <table style="font-size: 14px; line-height: 1.8;">
          ${rows.join("\n          ")}
        </table>
      </div>`;
}

/** Admin-only alert for an existing subscriber moving to a higher plan. */
export const sendPlanUpgradeAdminEmail = internalAction({
  args: sendPlanUpgradeAdminEmailArgs,
  handler: async (ctx, args) => {
    if (!await ctx.runQuery(internal.payments.subscriptionEmails.canSendBillingEmail, { userId: args.userId })) return;
    const apiKey = process.env.RESEND_API_KEY;
    if (!apiKey) {
      console.error("[subscriptionEmails] RESEND_API_KEY not set");
      return;
    }
    const charge = args.charge ?? await lookUpAlertCharge(ctx, args);
    if (!charge && !args.chargeRetried && args.subscriptionId && typeof args.eventAt === "number") {
      await ctx.scheduler.runAfter(
        CHARGE_RETRY_MS,
        internal.payments.subscriptionEmails.sendPlanUpgradeAdminEmail,
        { ...args, chargeRetried: true },
      );
      return;
    }
    await sendEmail(
      ctx,
      apiKey,
      ADMIN_EMAIL,
      planUpgradeSubject(args),
      adminPlanUpgradeHtml({ ...args, charge: charge ?? undefined }),
      {
        replyTo: null,
        idempotencyKey: `sub-plan-upgrade/${args.subscriptionId ?? args.userId}/${args.toPlanKey}/${args.eventAt ?? "once"}`,
      },
    );
    console.log(`[subscriptionEmails] Plan upgrade notification sent for ${args.userId}`);
  },
});

const sendDisputeAdminAlertArgs = {
  eventType: v.union(
    v.literal("dispute.opened"),
    v.literal("dispute.won"),
    v.literal("dispute.lost"),
    v.literal("dispute.accepted"),
    v.literal("dispute.expired"),
    v.literal("dispute.closed"),
  ),
  userId: v.string(),
  disputeId: v.optional(v.string()),
  paymentId: v.string(),
  subscriptionId: v.optional(v.string()),
  planKey: v.optional(v.string()),
  amount: v.number(),
  currency: v.string(),
  reason: v.optional(v.string()),
  customerName: v.optional(v.string()),
  customerEmail: v.optional(v.string()),
  attempt: v.optional(v.number()),
};
type DisputeAlertArgs = ObjectType<typeof sendDisputeAdminAlertArgs>;

// Delays before retries 2..5 of a failed dispute alert. The webhook has
// already committed, so these retries are the only path to the inbox. The
// total (~2.6h) stays inside Resend's 24h idempotency window, so an attempt
// that timed out after Resend accepted it cannot produce a second email.
const DISPUTE_ALERT_RETRY_MS = [60_000, 5 * 60_000, 30 * 60_000, 2 * 60 * 60_000];

const DISPUTE_OUTCOME: Record<DisputeAlertArgs["eventType"], string> = {
  "dispute.opened": "opened",
  "dispute.won": "won",
  "dispute.lost": "lost",
  "dispute.accepted": "accepted (funds returned)",
  "dispute.expired": "expired (funds returned)",
  "dispute.closed": "closed",
};

export function disputeAlertSubject(args: DisputeAlertArgs): string {
  const who = args.customerName || args.customerEmail || args.userId;
  const reason = args.reason ? ` (${args.reason})` : "";
  return `[WM] Chargeback ${DISPUTE_OUTCOME[args.eventType]}: ${formatMoney(args.amount, args.currency)}, ${who}${reason}`;
}

export function adminDisputeAlertHtml(args: DisputeAlertArgs): string {
  const rows = [
    adminRow("Status", DISPUTE_OUTCOME[args.eventType]),
    adminRow("Amount", formatMoney(args.amount, args.currency)),
    adminRow("Reason", args.reason || "not given"),
  ];
  if (args.customerName) rows.push(adminRow("Customer", args.customerName));
  if (args.customerEmail) rows.push(adminRow("Email", args.customerEmail));
  if (args.planKey) rows.push(adminRow("Plan", PLAN_DISPLAY[args.planKey] ?? args.planKey));
  if (args.disputeId) rows.push(adminRow("Dispute", args.disputeId));
  rows.push(adminRow("Payment", args.paymentId));
  if (args.subscriptionId) rows.push(adminRow("Subscription", args.subscriptionId));
  rows.push(adminRow("User ID", args.userId));
  const action = args.eventType === "dispute.opened"
    ? `<p style="color: #e0e0e0; font-size: 13px;">Respond in the Dodo dashboard (Disputes) before the deadline shown on the dispute.</p>`
    : "";
  return `<div style="font-family: monospace; padding: 20px; background: #0a0a0a; color: #e0e0e0;">
        <p style="color: #f87171; font-size: 16px; font-weight: bold;">Chargeback ${DISPUTE_OUTCOME[args.eventType]}</p>
        ${action}
        <table style="font-size: 14px; line-height: 1.8;">
          ${rows.join("\n          ")}
        </table>
      </div>`;
}

/**
 * Admin-only alert for every dispute event. A chargeback carries a response
 * deadline, so it must reach the inbox, not only the paymentEvents table.
 * Not gated on account deletion: a deleted account can still dispute, and the
 * customer block is retained billing evidence (see redactBillingPayload).
 */
export const sendDisputeAdminAlert = internalAction({
  args: sendDisputeAdminAlertArgs,
  handler: async (ctx, args) => {
    const apiKey = process.env.RESEND_API_KEY;
    if (!apiKey) {
      console.error("[subscriptionEmails] RESEND_API_KEY not set — dispute alert not sent");
      return;
    }
    const attempt = args.attempt ?? 1;
    let sent: boolean;
    try {
      sent = await sendEmail(
        ctx,
        apiKey,
        ADMIN_EMAIL,
        disputeAlertSubject(args),
        adminDisputeAlertHtml(args),
        {
          replyTo: null,
          idempotencyKey: `dispute-alert/${args.disputeId ?? args.paymentId}/${args.eventType}`,
        },
      );
    } catch (err) {
      const delay = DISPUTE_ALERT_RETRY_MS[attempt - 1];
      if (delay === undefined) {
        console.error(
          `[subscriptionEmails] dispute alert for ${args.disputeId ?? args.paymentId} (${args.eventType}) failed after ${attempt} attempts`,
        );
        throw err;
      }
      await ctx.scheduler.runAfter(delay, internal.payments.subscriptionEmails.sendDisputeAdminAlert, {
        ...args,
        attempt: attempt + 1,
      });
      return;
    }
    if (!sent) console.warn(`[subscriptionEmails] dispute alert skipped: ${ADMIN_EMAIL} is suppressed`);
  },
});

/**
 * Confirm a subscription.active transition that restored a previously
 * non-active subscription. This sends customer mail only; the webhook
 * schedules `sendReturningSubscriberAdminAlert` alongside it for admin.
 */
export const sendReactivationEmail = internalAction({
  args: {
    // Legacy queued jobs lack an owner; skip them instead of mailing a deleted account.
    userId: v.optional(v.string()),
    userEmail: v.string(),
    planKey: v.string(),
    subscriptionId: v.optional(v.string()),
    eventAt: v.optional(v.number()),
    // #6330: same contract as sendSubscriptionEmails — set only when the Dodo
    // checkout email differs from the login email in `userEmail`. A returning
    // checkout is exactly as capable of alias divergence as a first one.
    checkoutEmail: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const userId = args.userId;
    if (!userId) return;
    const canSend = () => ctx.runQuery(internal.payments.subscriptionEmails.canSendBillingEmail, { userId });
    if (!await canSend()) return;
    const apiKey = process.env.RESEND_API_KEY;
    if (!apiKey) {
      console.error("[subscriptionEmails] RESEND_API_KEY not set");
      return;
    }

    const planName = PLAN_DISPLAY[args.planKey] ?? args.planKey;
    const eventKey = `${args.subscriptionId ?? userId}/${args.eventAt ?? args.planKey}`;
    const signInLine = args.checkoutEmail
      ? `<p style="font-size: 13px; color: #999; line-height: 1.5; margin: 0 0 24px;">Sign in with <strong style="color: #fff;">${escapeHtml(args.userEmail)}</strong> — the address you entered at checkout is kept as your billing contact.</p>`
      : "";
    try {
      const sent = await sendEmail(
        ctx,
        apiKey,
        args.userEmail,
        `Welcome back to World Monitor ${planName}`,
        `<div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; max-width: 600px; margin: 0 auto; background: #0a0a0a; color: #e0e0e0;">
        <div style="background: #4ade80; height: 4px;"></div>
        <div style="padding: 40px 32px;">
          <p style="font-size: 22px; font-weight: 700; color: #fff; margin: 0 0 12px;">Welcome back.</p>
          <p style="font-size: 14px; color: #999; line-height: 1.5; margin: 0 0 ${args.checkoutEmail ? "12px" : "24px"};">Your ${planName} subscription is active again and your premium access has been restored.</p>
          ${signInLine}
          <div style="text-align: center;">
            <a href="https://worldmonitor.app/dashboard" style="display: inline-block; background: #4ade80; color: #0a0a0a; padding: 14px 36px; text-decoration: none; font-weight: 800; font-size: 13px; text-transform: uppercase; letter-spacing: 1.5px; border-radius: 2px;">Open World Monitor</a>
          </div>
          <p style="font-size: 11px; color: #666; text-align: center; margin: 24px 0 0;">Questions? Reply to this email or contact ${ADMIN_EMAIL}.</p>
        </div>
      </div>`,
        { replyTo: ADMIN_EMAIL, idempotencyKey: `sub-reactivation/${eventKey}` },
      );
      if (sent) console.log(`[subscriptionEmails] Reactivation email sent to ${args.userEmail}`);
    } catch (err) {
      console.error(
        `[subscriptionEmails] Reactivation email failed (continuing): ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    // Sign-in pointer to the checkout inbox — same rationale as the welcome
    // path (#6330); best-effort by construction.
    if (!await canSend()) return;
    if (args.checkoutEmail) {
      await sendSignInPointer(
        ctx,
        apiKey,
        args.checkoutEmail,
        args.userEmail,
        planName,
        `sub-reactivation-pointer/${eventKey}`,
      );
    }
  },
});

// ===========================================================================
// Dunning + winback lifecycle (#4932)
//
// on_hold (payment failed):  day-0 email scheduled by the webhook handler,
// day-6 and day-14 reminders and a day-21 final notice scheduled by the daily
// cron scan. Measured from live Dodo retry history (Apr–Dec 2026), Dodo's own
// on-hold emails fire on days 1, 3, 5 and 7 and its 8-attempt retry schedule
// finishes at day 22.5 (retries at 0.5, 1.5, 3.5, 6.5, 10.5, 15.5 and 22.5d):
//   - day-6 runs on the first daily scan at >=6d (up to 24h before paid access
//     pauses on day 7, less if the hold began shortly after a scan or pacing
//     delays delivery) without colliding with Dodo's day-5/day-7 mail
//   - day-14 runs ahead of Dodo's day-15.5 retry #7
//   - day-21 final notice runs up to 36h before Dodo's final day-22.5 retry #8
// Every send is re-validated against live state (still on_hold, same episode,
// recipient not suppressed, step not already sent) so recovery/replay races
// are safe.
//
// cancelled: one winback email ~30 days after ACCESS ends (currentPeriodEnd
// — not cancelledAt: an annual who cancels months early must still get it
// once access actually lapses), and only if the user has no other covering
// subscription. Window-capped at 60 days so the first deploy doesn't
// mass-mail historic churn.
// ===========================================================================

const DAY_MS = 86_400_000;
// The scan retries an unsent day-0 only once the hold is at least this old.
// Younger holds belong to the webhook's own send, which may still be in its
// Resend slot wait; a scan copy started then could pass the ledger check
// before either records and send the email twice.
export const DUNNING_DAY0_RETRY_MIN_AGE_MS = 60 * 60 * 1000;
// Lookback before episodeAnchor when reading `paymentEvents` for the episode's
// latest failed charge — tolerates `payment.failed` arriving slightly ahead of
// `subscription.on_hold` without ever bleeding in a prior billing cycle's code.
const FAILURE_EVENT_LOOKBACK_MS = 60 * 60 * 1000;
// Active schedule: day 0 (webhook), day 6, day 14, day 21 (final notice).
export const DUNNING_DAY6_AGE_MS = 6 * DAY_MS;
export const DUNNING_DAY14_AGE_MS = 14 * DAY_MS;
export const DUNNING_DAY21_AGE_MS = 21 * DAY_MS;
// Retired schedules: the scan no longer enqueues day-3, day-7, day-10, day-18
// or day-25. The steps stay valid so sends queued before a schedule change
// still run and ledger rows still parse.
export const DUNNING_DAY3_AGE_MS = 3 * DAY_MS;
export const DUNNING_DAY7_AGE_MS = 7 * DAY_MS;
export const DUNNING_DAY10_AGE_MS = 10 * DAY_MS;
export const DUNNING_DAY18_AGE_MS = 18 * DAY_MS;
export const DUNNING_DAY25_AGE_MS = 25 * DAY_MS;
// A hold whose paid period already ended is dunned only within this window,
// so a stale or very late on_hold row never gets a backlog final notice.
export const DUNNING_ENDED_PERIOD_MAX_AGE_MS = DUNNING_DAY21_AGE_MS + 3 * DAY_MS;
// Winback window bounds, measured from currentPeriodEnd (access end).
export const WINBACK_MIN_AGE_MS = 30 * DAY_MS;
export const WINBACK_MAX_AGE_MS = 60 * DAY_MS;
// How long after `cancelledAt` the daily scan will still retry an unsent
// cancellation confirmation (#7314, PR #7328 review). This is a RETRY window,
// not a backfill: an annual subscriber who cancelled months ago is still paid
// through, so an unbounded sweep would mail every historic canceller on the
// first tick after deploy — the same trap WINBACK_MAX_AGE_MS exists to avoid.
// Three days outlives a multi-day Resend outage while keeping the message
// timely enough to still be about a cancellation the subscriber remembers.
export const CANCELLATION_CONFIRM_RETRY_MAX_AGE_MS = 3 * DAY_MS;

/**
 * Dodo / card-network decline codes where automatic retries on the same card
 * will not recover the subscription (verified against Apr–Dec 2026 live Dodo
 * renewal episodes: INVALID_ACCOUNT, INCORRECT_NUMBER, SUBSCRIPTION_NOT_ACTIVE,
 * MANDATE_REQUIRED_SYSTEM had 0% same-card recovery and stopped after 1 fail;
 * TRANSACTION_NOT_ALLOWED indicates the card blocks recurring charges).
 * Soft declines (INSUFFICIENT_FUNDS, CARD_DECLINED, CARD_VELOCITY_EXCEEDED,
 * NETWORK_TIMEOUT, etc.) are deliberately excluded so retryable holds keep the
 * standard copy.
 */
export const HARD_DECLINE_ERROR_CODES: ReadonlySet<string> = new Set([
  "INVALID_ACCOUNT",
  "INCORRECT_NUMBER",
  "EXPIRED_CARD",
  "LOST_CARD",
  "STOLEN_CARD",
  "PICKUP_CARD",
  "RESTRICTED_CARD",
  "FRAUDULENT",
  "PAYMENT_METHOD_UNSUPPORTED",
  "TRANSACTION_NOT_ALLOWED",
  "SUBSCRIPTION_NOT_ACTIVE",
  "MANDATE_REQUIRED_SYSTEM",
]);

export function isHardDeclineErrorCode(code: string | null | undefined): boolean {
  if (typeof code !== "string") return false;
  const normalized = code.trim().toUpperCase();
  return normalized.length > 0 && HARD_DECLINE_ERROR_CODES.has(normalized);
}

export function extractPaymentErrorCode(rawPayload: unknown): string | null {
  if (!rawPayload || typeof rawPayload !== "object") return null;
  const record = rawPayload as Record<string, unknown>;
  const raw = record.error_code ?? record.failure_code;
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

const APP_ORIGIN = "https://www.worldmonitor.app";
const DASHBOARD_URL = `${APP_ORIGIN}/dashboard`;
const PRICING_URL = `${APP_ORIGIN}/pro#pricing`;
const DUNNING_PORTAL_PATH = "/api/customer-portal";

// Resend caps at 10 requests/second.
// Original bug (WORLDMONITOR-VH): sends were scheduled at runAfter(0) and burst
// concurrently; the 11th+ threw an uncaught 429 out of sendEmail, and since the
// throw precedes the ledger write those rows re-burst next tick and compounded.
export const SEND_SPACING_MS = 250;

// Shared-cursor key in the generic `counters` table: the epoch-ms timestamp of
// the next free Resend send slot for the dunning/winback fleet. Exported so
// tests can park a future slot and mutate state during the uncapped wait.
export const RESEND_SLOT_COUNTER = "dunning_resend_next_slot";

const dunningStepValidator = v.union(
  v.literal("dunning_day0"),
  v.literal("dunning_day3"),
  v.literal("dunning_day6"),
  v.literal("dunning_day7"),
  v.literal("dunning_day10"),
  v.literal("dunning_day14"),
  v.literal("dunning_day18"),
  v.literal("dunning_day21"),
  v.literal("dunning_day25"),
  v.literal("winback_day30"),
  v.literal("cancellation_confirm"),
);
type DunningStep =
  | "dunning_day0"
  | "dunning_day3"
  | "dunning_day6"
  | "dunning_day7"
  | "dunning_day10"
  | "dunning_day14"
  | "dunning_day18"
  | "dunning_day21"
  | "dunning_day25"
  | "winback_day30"
  | "cancellation_confirm";

/** Everything the send action needs to decide + address one email. */
export const getDunningContext = internalQuery({
  args: { dodoSubscriptionId: v.string() },
  handler: async (ctx, args) => {
    const sub = await ctx.db
      .query("subscriptions")
      .withIndex("by_dodoSubscriptionId", (q) =>
        q.eq("dodoSubscriptionId", args.dodoSubscriptionId),
      )
      .unique();
    if (!sub || await billingDeletionForUser(ctx, sub.userId)) return null;

    const email = await resolveBillingRecipient(ctx, sub);
    const billingSuppression = email ? await findEmailSuppression(ctx, email) : null;
    const user = await ctx.db
      .query("users")
      .withIndex("by_userId", (q) => q.eq("userId", sub.userId))
      .first();
    const rawLoginEmail = (user?.normalizedEmail ?? user?.email ?? "").trim();
    const loginEmail = rawLoginEmail.includes("@") ? rawLoginEmail : null;
    const loginSuppression =
      loginEmail && loginEmail.toLowerCase() !== email.toLowerCase()
        ? await findEmailSuppression(ctx, loginEmail)
        : billingSuppression;

    const now = Date.now();
    const siblingSubs = await ctx.db
      .query("subscriptions")
      .withIndex("by_userId", (q) => q.eq("userId", sub.userId))
      .collect();
    const hasLiveSub = siblingSubs.some(
      (s) => s.dodoSubscriptionId !== sub.dodoSubscriptionId && isCoveringAt(s, now),
    );

    // Entitlement coverage beyond subscriptions (PR #4935 review round 4):
    // the recompute preserves a standing comp floor (entitlements.compUntil)
    // and its validUntil is the max over ALL coverage sources — a comped
    // user with an ended subscription is still entitled and must not get
    // "your access has ended".
    const entitlement = await ctx.db
      .query("entitlements")
      .withIndex("by_userId", (q) => q.eq("userId", sub.userId))
      .first();
    const entitlementCoveredUntil = Math.max(
      entitlement?.validUntil ?? 0,
      entitlement?.compUntil ?? 0,
    );

    const episodeAnchor = sub.onHoldAt ?? sub.updatedAt;
    let failureCode: string | null = null;
    if (sub.status === "on_hold") {
      // Bounded range-read over this episode's failed charges (latest first).
      // Lookback tolerates `payment.failed` landing slightly ahead of
      // `subscription.on_hold`; taking the latest failed charge lets a card
      // swap mid-episode transition cleanly between hard and soft declines.
      const recentPayments = await ctx.db
        .query("paymentEvents")
        .withIndex("by_userId_occurredAt", (q) =>
          q
            .eq("userId", sub.userId)
            .gte("occurredAt", episodeAnchor - FAILURE_EVENT_LOOKBACK_MS),
        )
        .order("desc")
        .take(25);
      const latestFailedCharge = recentPayments.find(
        (event) =>
          event.dodoSubscriptionId === sub.dodoSubscriptionId &&
          event.type === "charge" &&
          event.status === "failed",
      );
      failureCode = extractPaymentErrorCode(latestFailedCharge?.rawPayload);
    }

    return {
      userId: sub.userId,
      planKey: sub.planKey,
      status: sub.status,
      episodeAnchor,
      cancelledAt: sub.cancelledAt ?? null,
      cancelScheduledAt: isCancellationScheduled(sub) ? (sub.cancelScheduledAt ?? null) : null,
      currentPeriodEnd: sub.currentPeriodEnd,
      // Paid access from this subscription: shorter than currentPeriodEnd for
      // a failed renewal inside its access grace (see accessEndAt).
      accessEndsAt: accessEndAt(sub),
      email,
      loginEmail,
      billingEmailSuppressionReason: billingSuppression?.reason ?? null,
      loginEmailSuppressionReason: loginSuppression?.reason ?? null,
      hasLiveSub,
      entitlementCoveredUntil,
      failureCode,
      isHardDecline: isHardDeclineErrorCode(failureCode),
    };
  },
});

/** Whether a dunning email's portal token may still mint a session. */
export const hasOpenDunningHold = internalQuery({
  args: { userId: v.string() },
  handler: async (ctx, args) => {
    const subs = await ctx.db
      .query("subscriptions")
      .withIndex("by_userId", (q) => q.eq("userId", args.userId))
      .collect();
    return subs.some((s) => s.status === "on_hold");
  },
});

export const wasDunningStepSent = internalQuery({
  args: {
    dodoSubscriptionId: v.string(),
    step: dunningStepValidator,
    episodeAt: v.number(),
  },
  handler: async (ctx, args) => {
    const hasStep = async (step: DunningStep) =>
      (await ctx.db
        .query("dunningEmails")
        .withIndex("by_sub_step_episode", (q) =>
          q
            .eq("dodoSubscriptionId", args.dodoSubscriptionId)
            .eq("step", step)
            .eq("episodeAt", args.episodeAt),
        )
        .first()) !== null;
    if (await hasStep(args.step)) return true;
    // Enforce every final-notice promise (active day-21 and retired day-7 /
    // day-25) at send time as well as in the daily scan: once any final notice
    // is recorded for an episode, no queued reminder or legacy final notice may
    // follow it.
    if (args.step.startsWith("dunning_")) {
      for (const finalStep of ["dunning_day7", "dunning_day21", "dunning_day25"] as const) {
        if (args.step !== finalStep && (await hasStep(finalStep))) return true;
      }
    }
    return false;
  },
});

const dunningPayloadValidator = v.object({
  idempotencyKey: v.string(),
  to: v.string(),
  cc: v.optional(v.array(v.string())),
  from: v.optional(v.string()),
  replyTo: v.optional(v.string()),
  subject: v.string(),
  html: v.string(),
  headers: v.optional(v.record(v.string(), v.string())),
  purpose: v.union(v.literal("transactional"), v.literal("marketing")),
});

type StoredDunningPayload = {
  idempotencyKey: string;
  to: string;
  cc?: string[];
  from?: string;
  replyTo?: string;
  subject: string;
  html: string;
  headers?: Record<string, string>;
  purpose: EmailPurpose;
};

/**
 * Resend's Idempotency-Key window is 24h; pending payloads older than 48h can
 * never replay against Resend and are pruned in bounded batches on write and
 * during the daily dunning scan.
 */
const DUNNING_PAYLOAD_TTL_MS = 48 * 60 * 60 * 1000;
const DUNNING_PAYLOAD_PRUNE_BATCH = 50;

/**
 * Persists the rendered dunning payload before sending, or returns the
 * previously stored payload on retry so Resend always sees the exact same
 * body, recipients, and Idempotency-Key across UTC midnight or Clerk blips.
 * When `resolveSend` transitions to a different recipient (e.g. login-email
 * fallback after the stored billing address bounced), the stored payload is
 * replaced under a distinct `/fallback` key so the fallback sends in the same
 * invocation instead of failing on the suppressed address.
 */
export const storeOrLoadDunningPayload = internalMutation({
  args: {
    userId: v.string(),
    dodoSubscriptionId: v.string(),
    step: dunningStepValidator,
    episodeAt: v.number(),
    payload: dunningPayloadValidator,
  },
  handler: async (
    ctx,
    args,
  ): Promise<{ alreadySent: true } | { alreadySent: false; payload: StoredDunningPayload }> => {
    const deletion = await billingDeletionForEvent(ctx, { subscription_id: args.dodoSubscriptionId });
    if (deletion) return { alreadySent: true };

    const now = Date.now();
    const expired = await ctx.db
      .query("dunningEmailPayloads")
      .withIndex("by_lastAttemptAt", (q) => q.lt("lastAttemptAt", now - DUNNING_PAYLOAD_TTL_MS))
      .take(DUNNING_PAYLOAD_PRUNE_BATCH);
    for (const row of expired) await ctx.db.delete(row._id);

    const sentRow = await ctx.db
      .query("dunningEmails")
      .withIndex("by_sub_step_episode", (q) =>
        q
          .eq("dodoSubscriptionId", args.dodoSubscriptionId)
          .eq("step", args.step)
          .eq("episodeAt", args.episodeAt),
      )
      .first();
    if (sentRow) return { alreadySent: true };

    const existing = await ctx.db
      .query("dunningEmailPayloads")
      .withIndex("by_sub_step_episode", (q) =>
        q
          .eq("dodoSubscriptionId", args.dodoSubscriptionId)
          .eq("step", args.step)
          .eq("episodeAt", args.episodeAt),
      )
      .first();
    if (existing) {
      if (existing.to.toLowerCase() !== args.payload.to.toLowerCase()) {
        const nextGen = existing.generation + 1;
        const replacement: StoredDunningPayload = {
          ...args.payload,
          idempotencyKey: `${args.payload.idempotencyKey}/fallback/${nextGen}`,
        };
        await ctx.db.replace(existing._id, {
          userId: args.userId,
          dodoSubscriptionId: args.dodoSubscriptionId,
          step: args.step,
          episodeAt: args.episodeAt,
          ...replacement,
          generation: nextGen,
          createdAt: existing.createdAt,
          lastAttemptAt: now,
        });
        return { alreadySent: false, payload: replacement };
      }
      await ctx.db.patch(existing._id, { lastAttemptAt: now });
      return {
        alreadySent: false,
        payload: {
          idempotencyKey: existing.idempotencyKey,
          to: existing.to,
          ...(existing.cc ? { cc: existing.cc } : {}),
          ...(existing.from ? { from: existing.from } : {}),
          ...(existing.replyTo ? { replyTo: existing.replyTo } : {}),
          subject: existing.subject,
          html: existing.html,
          ...(existing.headers ? { headers: existing.headers } : {}),
          purpose: existing.purpose,
        },
      };
    }

    await ctx.db.insert("dunningEmailPayloads", {
      userId: args.userId,
      dodoSubscriptionId: args.dodoSubscriptionId,
      step: args.step,
      episodeAt: args.episodeAt,
      ...args.payload,
      generation: 0,
      createdAt: now,
      lastAttemptAt: now,
    });
    return { alreadySent: false, payload: args.payload };
  },
});

export const clearDunningPayload = internalMutation({
  args: {
    dodoSubscriptionId: v.string(),
    step: dunningStepValidator,
    episodeAt: v.number(),
  },
  handler: async (ctx, args) => {
    const existing = await ctx.db
      .query("dunningEmailPayloads")
      .withIndex("by_sub_step_episode", (q) =>
        q
          .eq("dodoSubscriptionId", args.dodoSubscriptionId)
          .eq("step", args.step)
          .eq("episodeAt", args.episodeAt),
      )
      .collect();
    for (const row of existing) await ctx.db.delete(row._id);
  },
});

export const recordDunningStepSent = internalMutation({
  args: {
    dodoSubscriptionId: v.string(),
    step: dunningStepValidator,
    episodeAt: v.number(),
    email: v.string(),
  },
  handler: async (ctx, args) => {
    const deletion = await billingDeletionForEvent(ctx, { subscription_id: args.dodoSubscriptionId });
    // Deleted accounts keep the dunning ledger row with the real recipient
    // email as retained billing evidence (owner decision 2026-09-21), but a
    // tombstoned subscription must never trigger or fund another send.
    if (deletion) return;
    const pendingPayloads = await ctx.db
      .query("dunningEmailPayloads")
      .withIndex("by_sub_step_episode", (q) =>
        q
          .eq("dodoSubscriptionId", args.dodoSubscriptionId)
          .eq("step", args.step)
          .eq("episodeAt", args.episodeAt),
      )
      .collect();
    for (const row of pendingPayloads) await ctx.db.delete(row._id);

    const existing = await ctx.db
      .query("dunningEmails")
      .withIndex("by_sub_step_episode", (q) =>
        q
          .eq("dodoSubscriptionId", args.dodoSubscriptionId)
          .eq("step", args.step)
          .eq("episodeAt", args.episodeAt),
      )
      .first();
    if (existing) return;
    await ctx.db.insert("dunningEmails", {
      dodoSubscriptionId: args.dodoSubscriptionId,
      step: args.step,
      episodeAt: args.episodeAt,
      email: args.email,
      sentAt: Date.now(),
    });
  },
});

function dunningEmailShell(headline: string, bodyHtml: string, ctaLabel: string, ctaHref: string, footerNote: string, unsubscribeUrl?: string | null): string {
  // `undefined`: payment-failure mail, no line. `null`: a marketing email whose
  // one-click URL could not be signed (EMAIL_UNSUBSCRIBE_SECRET unset); keep
  // a visible support opt-out instead of dropping the line.
  const unsubscribeLine = unsubscribeUrl
    ? `<a href="${escapeHtml(unsubscribeUrl)}" style="color: #666; text-decoration: underline;">Unsubscribe from World Monitor product emails</a><br />`
    : unsubscribeUrl === null
    ? `<a href="mailto:support@worldmonitor.app?subject=Unsubscribe%20from%20product%20emails" style="color: #666; text-decoration: underline;">Email support to unsubscribe from product emails</a><br />`
    : "";
  return `
<div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; max-width: 600px; margin: 0 auto; background: #0a0a0a; color: #e0e0e0;">
  <div style="background: #f59e0b; height: 4px;"></div>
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
    <div style="background: #111; border: 1px solid #1a1a1a; border-left: 3px solid #f59e0b; padding: 20px 24px; margin-bottom: 28px;">
      <p style="font-size: 18px; font-weight: 600; color: #fff; margin: 0 0 8px;">${headline}</p>
      ${bodyHtml}
    </div>
    <div style="text-align: center; margin-bottom: 28px;">
      <a href="${ctaHref}" style="display: inline-block; background: #f59e0b; color: #0a0a0a; padding: 14px 36px; text-decoration: none; font-weight: 800; font-size: 13px; text-transform: uppercase; letter-spacing: 1.5px; border-radius: 2px;">${ctaLabel}</a>
    </div>
    <p style="font-size: 11px; color: #666; text-align: center; margin: 0 0 20px;">Questions? Reply to this email or ping <a href="mailto:${ADMIN_EMAIL}" style="color: #f59e0b;">${ADMIN_EMAIL}</a>.</p>
  </div>
  <div style="border-top: 1px solid #1a1a1a; padding: 24px 32px; text-align: center;">
    <p style="font-size: 11px; color: #444; margin: 0; line-height: 1.6;">
      ${footerNote}<br />
      ${unsubscribeLine}<a href="https://worldmonitor.app" style="color: #f59e0b; text-decoration: none;">worldmonitor.app</a>
    </p>
  </div>
</div>`;
}

/**
 * Subject + body per step. Exported for tests (subject strings are the
 * cheapest stable assertion surface for "which step went out").
 */
export function buildDunningEmail(
  step: DunningStep,
  planName: string,
  ctaUrl: string,
  accessUntil?: number,
  paidUntil?: number,
  unsubscribeUrl?: string | null,
  bouncedBillingEmail?: string,
  hardDecline = false,
): { subject: string; html: string } {
  const stillCovered = typeof accessUntil === "number" && accessUntil > Date.now();
  // Access can outlive the paid period (a comp grant), so the "ends with your
  // paid period" wording is only true while the paid period itself covers.
  const paidCovered = paidUntil === undefined ? stillCovered : paidUntil > Date.now();
  // When another coverage source (e.g. a comp grant) outlives this
  // subscription's own grace/paid deadline, use the subscription's `paidUntil`
  // for payment-fix deadlines rather than promising the later comp date.
  const hasExtendedOtherCoverage =
    stillCovered && paidCovered && typeof paidUntil === "number" && typeof accessUntil === "number" && accessUntil > paidUntil;
  const deadlineUntil = paidCovered && typeof paidUntil === "number" ? paidUntil : accessUntil;
  const bounceNoteHtml = bouncedBillingEmail
    ? `<p style="font-size: 13px; color: #999; margin: 12px 0 0; line-height: 1.5;">Sent to your sign-in email because billing messages to <strong style="color: #fff;">${escapeHtml(bouncedBillingEmail)}</strong> bounced — update your billing email in World Monitor Settings so future receipts and payment notices reach you.</p>`
    : "";
  const ctaLabel = hardDecline ? "Add a new payment method" : "Update payment method";
  switch (step) {
    case "cancellation_confirm":
      return buildCancellationConfirmEmail(planName, ctaUrl, accessUntil, bouncedBillingEmail);
    case "dunning_day0": {
      if (hardDecline) {
        return {
          subject: stillCovered
            ? `Action needed: your card was declined — add a new card to keep World Monitor`
            : `Action needed: your card was declined — add a new card to restore access`,
          html: dunningEmailShell(
            "Your card was permanently declined.",
            (stillCovered && paidCovered
              ? `<p style="font-size: 14px; color: #999; margin: 0; line-height: 1.5;">Your ${planName} charge was rejected by your bank or card issuer, so automatic retries won't go through. ${hasExtendedOtherCoverage ? `Your access continues for now; add a different payment method before ${formatAccessEndDate(deadlineUntil!)}` : `Your access continues until ${formatAccessEndDate(deadlineUntil!)} — add a different payment method before then`} and your subscription resumes immediately. No new checkout needed.</p>`
              : stillCovered
              ? `<p style="font-size: 14px; color: #999; margin: 0; line-height: 1.5;">Your ${planName} charge was rejected by your bank or card issuer, so automatic retries won't go through. Your access continues until ${formatAccessEndDate(accessUntil!)}; add a different payment method to resume your subscription without a new checkout.</p>`
              : `<p style="font-size: 14px; color: #999; margin: 0; line-height: 1.5;">Your ${planName} charge was rejected by your bank or card issuer, so automatic retries won't go through. Paid access has already ended. Add a different payment method to restore briefs, alerts and Pro panels immediately. No new checkout needed.</p>`) + bounceNoteHtml,
            ctaLabel,
            ctaUrl,
            "You're receiving this because a payment on your World Monitor subscription was declined.",
          ),
        };
      }
      return {
        subject: stillCovered
          ? `Your World Monitor payment failed — access continues while you fix it`
          : `Your World Monitor payment failed — update your card to restore access`,
        html: dunningEmailShell(
          "Your latest payment didn't go through.",
          (stillCovered
            ? `<p style="font-size: 14px; color: #999; margin: 0; line-height: 1.5;">Your ${planName} subscription is paused because the last charge failed — usually an expired card or a bank decline. Your access continues until ${formatAccessEndDate(accessUntil!)}: update your payment method before then and the subscription resumes automatically. No new checkout needed.</p>`
            : `<p style="font-size: 14px; color: #999; margin: 0; line-height: 1.5;">Your ${planName} subscription is paused because the last charge failed — usually an expired card or a bank decline. Paid access has already ended. Update your payment method to restore briefs, alerts and Pro panels. No new checkout needed.</p>`) + bounceNoteHtml,
          ctaLabel,
          ctaUrl,
          "You're receiving this because a payment on your World Monitor subscription failed.",
        ),
      };
    }
    case "dunning_day6": {
      const pausesSoon = stillCovered && paidCovered && !hasExtendedOtherCoverage;
      const subject = pausesSoon
        ? `Reminder: your ${planName} access pauses soon — ${hardDecline ? "add a new payment method" : "update your payment method"}`
        : stillCovered
        ? `Reminder: ${hardDecline ? "add a new payment method" : "update your payment method"} to keep ${planName}`
        : `Reminder: ${hardDecline ? "add a new payment method" : "update your payment method"} to restore ${planName}`;
      const headline = hardDecline
        ? "Action needed — automatic retries won't fix this card."
        : pausesSoon
        ? "Your access pauses soon — 2 minutes to fix."
        : "Still paused — 2 minutes to fix.";
      const bodyHtml = pausesSoon
        ? hardDecline
          ? `<p style="font-size: 14px; color: #999; margin: 0; line-height: 1.5;">Your ${planName} card was rejected by your bank, so automatic retries won't succeed, and your access pauses on ${formatAccessEndDate(deadlineUntil!)}. Adding a different payment method takes about two minutes and keeps briefs, alerts and your Pro panels running.</p>`
          : `<p style="font-size: 14px; color: #999; margin: 0; line-height: 1.5;">Your ${planName} payment is still failing, and your access pauses on ${formatAccessEndDate(deadlineUntil!)}. Updating your card takes about two minutes and keeps briefs, alerts and your Pro panels running without interruption.</p>`
        : stillCovered && paidCovered
        ? hardDecline
          ? `<p style="font-size: 14px; color: #999; margin: 0; line-height: 1.5;">Your ${planName} card was rejected by your bank, so automatic retries won't succeed. Your access continues for now; add a different payment method before ${formatAccessEndDate(deadlineUntil!)} to keep your ${planName} subscription running.</p>`
          : `<p style="font-size: 14px; color: #999; margin: 0; line-height: 1.5;">Your ${planName} payment is still failing. Your access continues for now; update your card before ${formatAccessEndDate(deadlineUntil!)} to keep your ${planName} subscription running.</p>`
        : stillCovered
        ? hardDecline
          ? `<p style="font-size: 14px; color: #999; margin: 0; line-height: 1.5;">Your ${planName} card was rejected by your bank, so automatic retries won't succeed. Your access continues for now; once it ends, briefs, alerts and your Pro panels stop. Adding a different payment method takes about two minutes and keeps everything running.</p>`
          : `<p style="font-size: 14px; color: #999; margin: 0; line-height: 1.5;">Your ${planName} payment is still failing. Your access continues for now; once it ends, briefs, alerts and your Pro panels stop. Updating your card takes about two minutes and keeps everything running.</p>`
        : hardDecline
        ? `<p style="font-size: 14px; color: #999; margin: 0; line-height: 1.5;">Your ${planName} card was rejected by your bank, so automatic retries won't succeed and briefs, alerts and your Pro panels are off. Adding a different payment method takes about two minutes and restores everything instantly.</p>`
        : `<p style="font-size: 14px; color: #999; margin: 0; line-height: 1.5;">Your ${planName} payment is still failing, so briefs, alerts and your Pro panels are off. Updating your card takes about two minutes and restores everything instantly.</p>`;
      return {
        subject,
        html: dunningEmailShell(
          headline,
          bodyHtml + bounceNoteHtml,
          ctaLabel,
          ctaUrl,
          "You're receiving this because a payment on your World Monitor subscription failed.",
        ),
      };
    }
    case "dunning_day3":
    case "dunning_day10":
    case "dunning_day14":
    case "dunning_day18": {
      const isSecondReminder = step === "dunning_day14" || step === "dunning_day18";
      const subject = isSecondReminder
        ? `Your ${planName} payment is still failing — ${stillCovered ? (hardDecline ? "add a new card to keep it" : "update your card to keep it") : (hardDecline ? "add a new card to restore it" : "update your card to restore it")}`
        : stillCovered
        ? `Reminder: ${hardDecline ? "add a new payment method" : "update your payment method"} to keep ${planName}`
        : `Reminder: ${hardDecline ? "add a new payment method" : "update your payment method"} to restore ${planName}`;
      const headline = hardDecline
        ? "Still paused — a new payment method is required."
        : isSecondReminder
        ? "Still paused — the fix takes 2 minutes."
        : "Still paused — 2 minutes to fix.";
      const hardNote = hardDecline
        ? " because the card was rejected by your bank (automatic retries won't succeed)"
        : "";
      const fixVerb = hardDecline ? "Adding a different payment method" : "Updating your card";
      return {
        subject,
        html: dunningEmailShell(
          headline,
          (stillCovered && paidCovered
            ? `<p style="font-size: 14px; color: #999; margin: 0; line-height: 1.5;">Your ${planName} payment is still failing${hardNote}. Once your paid period ends, briefs, alerts and your Pro panels stop. ${fixVerb} takes about two minutes and restores everything instantly.</p>`
            : stillCovered
            ? `<p style="font-size: 14px; color: #999; margin: 0; line-height: 1.5;">Your ${planName} payment is still failing${hardNote}. Your access continues for now; once it ends, briefs, alerts and your Pro panels stop. ${fixVerb} takes about two minutes and keeps everything running.</p>`
            : `<p style="font-size: 14px; color: #999; margin: 0; line-height: 1.5;">Your ${planName} payment is still failing${hardNote}, so briefs, alerts and your Pro panels are off. ${fixVerb} takes about two minutes and restores everything instantly.</p>`) + bounceNoteHtml,
          ctaLabel,
          ctaUrl,
          "You're receiving this because a payment on your World Monitor subscription failed.",
        ),
      };
    }
    case "dunning_day7":
    case "dunning_day21":
    case "dunning_day25": {
      const pausedFor =
        step === "dunning_day25" ? "for over three weeks"
        : step === "dunning_day21" ? "for three weeks"
        : "for a week";
      const hardSuffix = hardDecline
        ? " Because your bank permanently declined the card on file, automatic retries won't recover it — add a different payment method"
        : " Update your payment method";
      return {
        subject: `Final notice: your World Monitor ${planName} subscription is paused`,
        html: dunningEmailShell(
          "Last reminder from us.",
          (stillCovered && paidCovered
            ? `<p style="font-size: 14px; color: #999; margin: 0; line-height: 1.5;">This is the last email about this — your ${planName} subscription has been paused ${pausedFor} over a failed payment.${hardSuffix} to keep your briefs, alerts and dashboards; otherwise access ends with your paid period.</p>`
            : stillCovered
            ? `<p style="font-size: 14px; color: #999; margin: 0; line-height: 1.5;">This is the last email about this — your ${planName} subscription has been paused ${pausedFor} over a failed payment. Your access continues for now;${hardDecline ? " because your bank permanently declined the card on file, automatic retries won't recover it — add a different payment method" : " update your payment method"} to keep your briefs, alerts and dashboards after it ends.</p>`
            : `<p style="font-size: 14px; color: #999; margin: 0; line-height: 1.5;">This is the last email about this — your ${planName} subscription has been paused ${pausedFor} over a failed payment.${hardSuffix} to restore your briefs, alerts and dashboards.</p>`) + bounceNoteHtml,
          ctaLabel,
          ctaUrl,
          "This is the final payment reminder for this billing episode — we won't email about it again.",
        ),
      };
    }
    case "winback_day30":
      return {
        subject: `Your World Monitor ${planName} access has ended — rejoin in one click`,
        html: dunningEmailShell(
          "The map kept running. You're missed.",
          `<p style="font-size: 14px; color: #999; margin: 0; line-height: 1.5;">Your ${planName} subscription ended about a month ago. The briefs, WM Analyst and your alert rules are exactly where you left them — rejoining takes one click and your setup is restored.</p>`,
          "Rejoin World Monitor",
          ctaUrl,
          "This is a one-time note — we won't send more emails about this subscription.",
          unsubscribeUrl,
        ),
      };
  }
}

/**
 * Token-bucket pacer for Resend POSTs across the whole dunning/winback fleet.
 *
 * Returns the epoch-ms instant at which the caller may perform its Resend POST.
 * sendDunningEmail calls this immediately before the send and waits until the
 * returned slot, so concurrent sends POST >= SEND_SPACING_MS apart.
 * Single-row OCC makes concurrent reservations serialize, so no two callers
 * get overlapping slots. The cursor floors at `now`, so after any idle gap
 * the next send fires immediately instead of sleeping toward a stale future slot.
 *
 * When many sends reserve at once, Convex's in-mutation OCC retries can
 * exhaust (WORLDMONITOR-17R / 17S).
 * Callers MUST use `reserveResendSlotWithOccRetry` so a fresh mutation
 * attempt (with jittered backoff) absorbs that exhaustion instead of
 * dropping the dunning send for the tick.
 */
export const reserveResendSlot = internalMutation({
  args: {},
  handler: async (ctx): Promise<number> => {
    const row = await ctx.db
      .query("counters")
      .withIndex("by_name", (q) => q.eq("name", RESEND_SLOT_COUNTER))
      .unique();
    const now = Date.now();
    const slotAt = Math.max(now, row?.value ?? 0);
    const nextSlotAt = slotAt + SEND_SPACING_MS;
    if (row) await ctx.db.patch(row._id, { value: nextSlotAt });
    else await ctx.db.insert("counters", { name: RESEND_SLOT_COUNTER, value: nextSlotAt });
    return slotAt;
  },
});

/**
 * Convex permanent OCC failure after the mutation's built-in retries are spent.
 * Matches Convex's message text (docs.convex.dev/error#1); there is no error
 * code to key on. If Convex rewords it, this returns false and the send fails
 * as it did before the retry existed: the action throws before the Resend POST
 * and writes no ledger row.
 */
export function isConvexOccExhaustedError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return (
    msg.includes("changed while this mutation was being run") &&
    msg.includes("on every subsequent retry")
  );
}

// Action-level ladder around reserveResendSlot. Each attempt is a fresh
// mutation with its own OCC retry budget; jitter spreads concurrent losers
// so they do not re-herd on the same tick (WORLDMONITOR-17R).
export const RESEND_SLOT_OCC_MAX_ATTEMPTS = 8;
export const RESEND_SLOT_OCC_BASE_DELAY_MS = 25;

export async function reserveResendSlotWithOccRetry(
  run: () => Promise<number>,
  opts?: {
    sleep?: (ms: number) => Promise<void>;
    maxAttempts?: number;
    baseDelayMs?: number;
    random?: () => number;
  },
): Promise<number> {
  const maxAttempts = opts?.maxAttempts ?? RESEND_SLOT_OCC_MAX_ATTEMPTS;
  const baseDelayMs = opts?.baseDelayMs ?? RESEND_SLOT_OCC_BASE_DELAY_MS;
  const sleep =
    opts?.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const random = opts?.random ?? Math.random;
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
    throw new Error("reserveResendSlotWithOccRetry: maxAttempts must be a positive integer");
  }
  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await run();
    } catch (err) {
      lastError = err;
      if (!isConvexOccExhaustedError(err) || attempt === maxAttempts) throw err;
      const delay = Math.round(
        baseDelayMs * 2 ** (attempt - 1) * (0.5 + random()),
      );
      await sleep(delay);
    }
  }
  throw lastError;
}

/**
 * The wait (ms) a send owes before its reserved Resend slot. Deliberately
 * UNCAPPED: a large legitimate backlog reserves proportionally distant slots, so
 * clamping the wait would let the tail — every reservation past cap/SEND_SPACING_MS
 * — wake together and re-burst, the exact collapse a fixed ceiling caused
 * (WORLDMONITOR-VH re-review P2). Safe to leave uncapped because
 * `counters[RESEND_SLOT_COUNTER]` is single-writer (reserveResendSlot only) and
 * only ever advances by SEND_SPACING_MS, so it can never be corruptly far in the
 * future — there is no runaway state to defend against. Exported for testing.
 */
export function resendPacingWaitMs(slotAt: number, now: number): number {
  return Math.max(0, slotAt - now);
}

type DunningContext = {
  userId: string;
  planKey: string;
  status: string;
  episodeAnchor: number;
  cancelledAt: number | null;
  cancelScheduledAt: number | null;
  currentPeriodEnd: number;
  accessEndsAt: number;
  email: string;
  loginEmail: string | null;
  billingEmailSuppressionReason: "bounce" | "complaint" | "manual" | "unsubscribe" | null;
  loginEmailSuppressionReason: "bounce" | "complaint" | "manual" | "unsubscribe" | null;
  hasLiveSub: boolean;
  entitlementCoveredUntil: number;
  failureCode: string | null;
  isHardDecline: boolean;
};

type DunningSkipReason =
  | "unknown_subscription"
  | "not_cancelled"
  | "stale_episode"
  | "not_covering"
  | "still_entitled"
  | "resubscribed"
  | "too_old"
  | "recovered"
  | "no_email"
  | "suppressed"
  | "already_sent";

function logDunningSkip(fields: {
  dodoSubscriptionId: string;
  step: DunningStep;
  episodeAt: number;
  reason: string;
}): void {
  console.log(JSON.stringify({
    event: "dunning_skip",
    dodoSubscriptionId: fields.dodoSubscriptionId,
    step: fields.step,
    episodeAt: fields.episodeAt,
    reason: fields.reason,
  }));
}

/**
 * Live-state gates for a detached send. The Resend wait is uncapped, so
 * eligibility / episode / coverage can change while queued — this is run
 * before the pacer and again immediately after it (PR #7328 review).
 */
function evaluateDunningEligibility(
  step: DunningStep,
  episodeAt: number,
  sub: DunningContext,
  now: number,
): { ok: true } | { ok: false; reason: DunningSkipReason } {
  if (step === "winback_day30") {
    // Winback only for genuinely-gone users: still cancelled, paid period
    // actually over, and no other covering subscription on the account.
    if (sub.status !== "cancelled") return { ok: false, reason: "not_cancelled" };
    // Same stale-episode discipline as dunning (PR #4935 review round 2,
    // finding 1): a pending winback scheduled for cancellation T1 must not
    // fire after the row moved to a different cancellation episode T2 —
    // the T2 window gets its own ledger entry and its own single send.
    if (sub.cancelledAt !== episodeAt) return { ok: false, reason: "stale_episode" };
    if (sub.currentPeriodEnd > now) return { ok: false, reason: "still_entitled" };
    // Comp floor / recomputed entitlement window (round-4 F5): a comped
    // user is covered even with every subscription ended.
    if (sub.entitlementCoveredUntil > now) return { ok: false, reason: "still_entitled" };
    if (sub.hasLiveSub) return { ok: false, reason: "resubscribed" };
    return { ok: true };
  }
  if (step === "cancellation_confirm") {
    // Mirror-image of the winback guards: this email is only correct while
    // the cancelled sub is STILL covering. Re-checked here, not just at
    // schedule time, because the action runs detached — a reactivation or
    // an expiry can land in between, and "your access continues until
    // <past date>" is worse than saying nothing. A portal cancel keeps the
    // row active until period end, so its episode is the scheduled-cancel
    // anchor (null once the cancel is withdrawn).
    const cancellationEpisode = sub.status === "cancelled" ? sub.cancelledAt : sub.cancelScheduledAt;
    if (sub.status !== "cancelled" && cancellationEpisode === null) {
      return { ok: false, reason: "not_cancelled" };
    }
    if (cancellationEpisode !== episodeAt) return { ok: false, reason: "stale_episode" };
    // accessEndsAt, not currentPeriodEnd: a cancel during a failed-renewal
    // hold promises access only to the end of the hold's grace.
    if (sub.accessEndsAt <= now) return { ok: false, reason: "not_covering" };
    return { ok: true };
  }
  // Dunning only while THIS episode is still open — a recovery or a
  // newer episode (different anchor) invalidates the scheduled send.
  // A period that ended at or before the hold start is a failed renewal and
  // stays dunned. A period that ends after the hold start means access
  // lapsed mid-dunning, so later steps skip as not_covering.
  if (sub.status !== "on_hold") return { ok: false, reason: "recovered" };
  if (sub.episodeAnchor !== episodeAt) return { ok: false, reason: "stale_episode" };
  if (sub.currentPeriodEnd <= now && sub.currentPeriodEnd > episodeAt) {
    return { ok: false, reason: "not_covering" };
  }
  // An ended-period hold whose user already bought another subscription must
  // not be told to fix this one: restoring it would bill them twice.
  if (sub.currentPeriodEnd <= now && sub.hasLiveSub) {
    return { ok: false, reason: "resubscribed" };
  }
  // Keep the retired 28-day cutoff for queued `dunning_day25` sends so
  // in-flight pre-deploy jobs are not dropped as too_old by the 24-day window.
  const endedPeriodMaxAgeMs =
    step === "dunning_day25"
      ? DUNNING_DAY25_AGE_MS + 3 * DAY_MS
      : DUNNING_ENDED_PERIOD_MAX_AGE_MS;
  if (sub.currentPeriodEnd <= now && now - episodeAt > endedPeriodMaxAgeMs) {
    return { ok: false, reason: "too_old" };
  }
  return { ok: true };
}

export const sendDunningEmail = internalAction({
  args: {
    dodoSubscriptionId: v.string(),
    step: dunningStepValidator,
    episodeAt: v.number(),
  },
  handler: async (ctx, args) => {
    const apiKey = process.env.RESEND_API_KEY;
    if (!apiKey) {
      console.error("[dunning] RESEND_API_KEY not set — skipping");
      logDunningSkip({ ...args, reason: "no_api_key" });
      return { sent: false, reason: "no_api_key" as const };
    }

    const isWinback = args.step === "winback_day30";
    const isDunningStep = args.step.startsWith("dunning_");
    const purpose: EmailPurpose = isWinback ? "marketing" : "transactional";

    const resolveSend = async (): Promise<
      | { ok: true; sub: DunningContext; recipientEmail: string; checkVerifiedLoginCc: boolean; bouncedBillingEmail?: string }
      | { ok: false; reason: DunningSkipReason }
    > => {
      const sub = await ctx.runQuery(
        internal.payments.subscriptionEmails.getDunningContext,
        { dodoSubscriptionId: args.dodoSubscriptionId },
      );
      if (!sub) return { ok: false, reason: "unknown_subscription" };
      const eligibility = evaluateDunningEligibility(
        args.step,
        args.episodeAt,
        sub,
        Date.now(),
      );
      if (!eligibility.ok) return eligibility;

      let recipientEmail = sub.email;
      let checkVerifiedLoginCc = false;
      let bouncedBillingEmail: string | undefined;

      if (!recipientEmail) {
        if (!isWinback && sub.loginEmail) {
          if (isSuppressionReasonBlocked(sub.loginEmailSuppressionReason, "transactional")) {
            return { ok: false, reason: "suppressed" };
          }
          recipientEmail = sub.loginEmail;
        } else {
          console.warn(`[dunning] no resolvable email for ${args.dodoSubscriptionId} — skipping ${args.step}`);
          return { ok: false, reason: "no_email" };
        }
      } else if (isSuppressionReasonBlocked(sub.billingEmailSuppressionReason, purpose)) {
        // A typo'd or dead checkout email hard-bounces and gets suppressed
        // both at Dodo and in Resend, leaving the subscriber with zero
        // failed-payment notices. Fall back to their verified Clerk sign-in
        // email when the billing address was suppressed specifically for a
        // bounce — never bypass a spam complaint, manual block, or marketing
        // opt-out.
        const canFallbackToLogin =
          !isWinback &&
          sub.billingEmailSuppressionReason === "bounce" &&
          sub.loginEmail !== null &&
          sub.loginEmail.toLowerCase() !== recipientEmail.toLowerCase() &&
          !isSuppressionReasonBlocked(sub.loginEmailSuppressionReason, "transactional");
        if (!canFallbackToLogin) return { ok: false, reason: "suppressed" };
        bouncedBillingEmail = recipientEmail;
        recipientEmail = sub.loginEmail!;
      } else if (isDunningStep) {
        // Buyers often enter a separate corporate/finance billing inbox at
        // checkout that does not bounce, or later change their Clerk primary
        // email before `users.normalizedEmail` refreshes. Always check the
        // live verified primary email in Clerk for dunning steps so a stale
        // `users` mirror never suppresses the CC, while failing closed if
        // Clerk is unavailable or the primary is unverified.
        checkVerifiedLoginCc = true;
      }

      const alreadySent = await ctx.runQuery(
        internal.payments.subscriptionEmails.wasDunningStepSent,
        args,
      );
      if (alreadySent) return { ok: false, reason: "already_sent" };
      return { ok: true, sub, recipientEmail, checkVerifiedLoginCc, bouncedBillingEmail };
    };

    const first = await resolveSend();
    if (!first.ok) {
      logDunningSkip({ ...args, reason: first.reason });
      return { sent: false, reason: first.reason };
    }

    // Direct Dodo session links expire in ~24h, which is shorter than the
    // day-3 / day-7 reminders. Quantize the signing timestamp to the UTC day
    // so retries or overlapping runs within the same day produce the exact
    // same portal link and HTML under the same Resend Idempotency-Key.
    const portalDay = Math.floor(Date.now() / DAY_MS);
    let ctaUrl = isWinback ? PRICING_URL : DASHBOARD_URL;
    if (!isWinback && args.step !== "cancellation_confirm") {
      try {
        const token = await signDunningPortalToken(first.sub.userId, portalDay * DAY_MS);
        ctaUrl = `${APP_ORIGIN}${DUNNING_PORTAL_PATH}?t=${encodeURIComponent(token)}`;
      } catch (err) {
        // Degrade, never drop the send: the tokenless route 302s to
        // /dashboard?billing=portal, which opens the portal after sign-in.
        // console.log, not warn:
        // Convex has no silent-capture helper for the Sentry-coverage gate.
        console.log(
          `[dunning] portal token sign failed for ${args.dodoSubscriptionId} (${err instanceof Error ? err.message : String(err)}) — falling back to sign-in portal route`,
        );
        ctaUrl = `${APP_ORIGIN}${DUNNING_PORTAL_PATH}`;
      }
    }

    const slotAt = await reserveResendSlotWithOccRetry(() =>
      ctx.runMutation(internal.payments.subscriptionEmails.reserveResendSlot, {}),
    );
    const waitMs = resendPacingWaitMs(slotAt, Date.now());
    if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs));

    // Re-read after the uncapped wait. Resume / expiry / a new cancellation
    // episode / suppression / a concurrent ledger write can all land while
    // queued; sending the pre-wait snapshot would be the wrong email.
    const fresh = await resolveSend();
    if (!fresh.ok) {
      logDunningSkip({ ...args, reason: fresh.reason });
      return { sent: false, reason: fresh.reason };
    }

    const planName = PLAN_DISPLAY[fresh.sub.planKey] ?? fresh.sub.planKey;
    // Winback is marketing: one-click unsubscribe (RFC 8058) + footer link,
    // sent from news@. Null when EMAIL_UNSUBSCRIBE_SECRET is unset.
    const unsubscribeUrl = isWinback
      ? await buildUnsubscribeUrl(fresh.sub.userId, "marketing")
      : undefined;
    const { subject, html } = buildDunningEmail(
      args.step,
      planName,
      ctaUrl,
      args.step === "cancellation_confirm"
        ? fresh.sub.accessEndsAt
        : Math.max(fresh.sub.accessEndsAt, fresh.sub.entitlementCoveredUntil),
      fresh.sub.accessEndsAt,
      unsubscribeUrl,
      fresh.bouncedBillingEmail,
      fresh.sub.isHardDecline,
    );
    let ccEmails: string[] = [];
    if (fresh.checkVerifiedLoginCc) {
      try {
        const verifiedLogin = (
          await lookupVerifiedAccountEmail(fresh.sub.userId, { allowMissingUser: true })
        )?.trim();
        if (
          verifiedLogin &&
          verifiedLogin.includes("@") &&
          verifiedLogin.toLowerCase() !== fresh.recipientEmail.toLowerCase()
        ) {
          ccEmails = [verifiedLogin];
        }
      } catch (err) {
        // Fail closed on CC: never send a portal link to an unverified address,
        // and never let a Clerk lookup blip drop primary billing dunning.
        console.log(
          `[dunning] verified login lookup unavailable for ${args.dodoSubscriptionId} (${err instanceof Error ? err.message : String(err)}) — sending to billing email only`,
        );
      }
    }

    const candidateHeaders = isWinback ? listUnsubscribeHeaders(unsubscribeUrl) : undefined;
    const candidatePayload: StoredDunningPayload = {
      idempotencyKey: `dunning/${args.dodoSubscriptionId}/${args.step}/${args.episodeAt}`,
      to: fresh.recipientEmail,
      ...(ccEmails.length > 0 ? { cc: ccEmails } : {}),
      ...(isWinback ? { from: MARKETING_FROM } : {}),
      replyTo: ADMIN_EMAIL,
      subject,
      html,
      ...(candidateHeaders ? { headers: candidateHeaders } : {}),
      purpose,
    };

    const stored = await ctx.runMutation(
      internal.payments.subscriptionEmails.storeOrLoadDunningPayload,
      {
        userId: fresh.sub.userId,
        ...args,
        payload: candidatePayload,
      },
    );
    if (stored.alreadySent) {
      logDunningSkip({ ...args, reason: "already_sent" });
      return { sent: false, reason: "already_sent" as const };
    }
    const delivery = stored.payload;

    const sendResult = await sendEmailWithDetails(ctx, apiKey, delivery.to, delivery.subject, delivery.html, {
      replyTo: delivery.replyTo ?? ADMIN_EMAIL,
      purpose: delivery.purpose,
      idempotencyKey: delivery.idempotencyKey,
      ...(delivery.cc && delivery.cc.length > 0 ? { cc: delivery.cc } : {}),
      ...(delivery.from ? { from: delivery.from } : {}),
      ...(delivery.headers ? { headers: delivery.headers } : {}),
    });
    if (!sendResult.sent) {
      await ctx.runMutation(internal.payments.subscriptionEmails.clearDunningPayload, args);
      // resolveSend already checked suppression; this only fires when a
      // suppression landed in the narrow window after the re-read.
      logDunningSkip({ ...args, reason: "suppressed" });
      return { sent: false, reason: "suppressed" as const };
    }
    await ctx.runMutation(internal.payments.subscriptionEmails.recordDunningStepSent, {
      ...args,
      email: delivery.to,
    });
    console.log(
      fresh.bouncedBillingEmail
        ? `[dunning] sent ${args.step} for ${args.dodoSubscriptionId} (login-email fallback after billing bounce)`
        : sendResult.cc.length > 0
          ? `[dunning] sent ${args.step} for ${args.dodoSubscriptionId} (cc verified login email on billing/login mismatch)`
          : `[dunning] sent ${args.step} for ${args.dodoSubscriptionId}`,
    );
    return { sent: true as const };
  },
});

/**
 * Daily cron: schedule every due, unsent dunning/winback step.
 *
 * At most ONE step per subscription per tick (the latest due one), so a
 * subscription that entered on_hold before this feature deployed gets a
 * single catch-up email, never a day-3 + day-7 double-send. Pre-existing
 * rows without `onHoldAt` anchor on `updatedAt` (their last on_hold event).
 */
export const runDunningScan = internalMutation({
  args: {},
  handler: async (ctx) => {
    const now = Date.now();
    const expiredPayloads = await ctx.db
      .query("dunningEmailPayloads")
      .withIndex("by_lastAttemptAt", (q) => q.lt("lastAttemptAt", now - DUNNING_PAYLOAD_TTL_MS))
      .take(DUNNING_PAYLOAD_PRUNE_BATCH);
    for (const row of expiredPayloads) await ctx.db.delete(row._id);

    const due: Array<{ dodoSubscriptionId: string; step: DunningStep; episodeAt: number }> = [];

    const onHold = await ctx.db
      .query("subscriptions")
      .withIndex("by_status", (q) => q.eq("status", "on_hold"))
      .collect();
    for (const sub of onHold) {
      const episodeAt = sub.onHoldAt ?? sub.updatedAt;
      const age = now - episodeAt;
      // Mirrors the too_old send gate so ancient holds are not rescheduled daily.
      if (sub.currentPeriodEnd <= now && age > DUNNING_ENDED_PERIOD_MAX_AGE_MS) continue;
      // Day-0 is first enqueued by the on_hold webhook, but a send that throws
      // (Resend error, exhausted slot OCC, RESEND_API_KEY missing at webhook
      // time) leaves no ledger row and is never auto-retried. Retry it here
      // until day-6 takes over; the ledger pre-check below skips a day-0
      // that already went out.
      const step: DunningStep | null =
        age >= DUNNING_DAY21_AGE_MS ? "dunning_day21"
        : age >= DUNNING_DAY14_AGE_MS ? "dunning_day14"
        : age >= DUNNING_DAY6_AGE_MS ? "dunning_day6"
        : age >= DUNNING_DAY0_RETRY_MIN_AGE_MS ? "dunning_day0"
        : null;
      if (!step) continue;
      const hasStepSent = (priorStep: DunningStep) =>
        ctx.db
          .query("dunningEmails")
          .withIndex("by_sub_step_episode", (q) =>
            q
              .eq("dodoSubscriptionId", sub.dodoSubscriptionId)
              .eq("step", priorStep)
              .eq("episodeAt", episodeAt),
          )
          .first();
      // An episode already sent a retired "final notice" (day-7 or day-25) was
      // promised no more email about it; it stays on the old schedule's end.
      // This includes a day-0 retry: a day-0 that failed before the final
      // notice must not follow it.
      if ((await hasStepSent("dunning_day7")) || (await hasStepSent("dunning_day25"))) continue;
      // In-flight rollout guard: an episode that already received a later
      // reminder under the retired day-10/day-18 schedule waits for the next
      // forward step instead of receiving an earlier-named catch-up email right
      // after (e.g. day-6 on day 11 after day-10, or day-14 on day 19 after day-18).
      if (step === "dunning_day6" && ((await hasStepSent("dunning_day10")) || (await hasStepSent("dunning_day18")))) {
        continue;
      }
      if (step === "dunning_day14" && (await hasStepSent("dunning_day18"))) {
        continue;
      }
      due.push({ dodoSubscriptionId: sub.dodoSubscriptionId, step, episodeAt });
    }

    // Range-read ONLY the winback window via the compound index — cancelled
    // is an accumulating terminal status, and a bare collect() over it would
    // eventually blow Convex's per-transaction read cap and kill the whole
    // scan (PR #4935 review finding 2). The window is measured from
    // currentPeriodEnd (ACCESS end), not cancelledAt, so annual subscribers
    // who cancel months before expiry become eligible once their access
    // actually lapses instead of never (review round 2, finding 3).
    const cancelled = await ctx.db
      .query("subscriptions")
      .withIndex("by_status_currentPeriodEnd", (q) =>
        q
          .eq("status", "cancelled")
          .gte("currentPeriodEnd", now - WINBACK_MAX_AGE_MS)
          .lte("currentPeriodEnd", now - WINBACK_MIN_AGE_MS),
      )
      .collect();
    for (const sub of cancelled) {
      // cancelledAt is the episode identity (matches the send action's
      // stale-episode guard). Rows without it are legacy pre-cancelledAt
      // data with no stable episode key — skip rather than anchor on the
      // drift-prone updatedAt.
      if (sub.cancelledAt === undefined) continue;
      due.push({ dodoSubscriptionId: sub.dodoSubscriptionId, step: "winback_day30", episodeAt: sub.cancelledAt });
    }

    // Durable retry for the cancellation confirmation (#7314, PR #7328
    // review). The webhook enqueues it once, on the enteringCancelled
    // transition — but sendEmail throws BEFORE the ledger write and
    // internalActions are not auto-retried, so a transient Resend error (or a
    // RESEND_API_KEY missing at webhook time) would otherwise lose that
    // customer's confirmation permanently. Every other step in this module
    // recovers through this scan; this one now does too.
    //
    // The still-covering filter is DISJOINT from the winback range above —
    // currentPeriodEnd >= now versus lapsed 30-60 days — so no subscription
    // can be due for both steps in the same tick.
    //
    // Bound the READ by cancelledAt, not currentPeriodEnd. An annual who
    // cancelled months ago stays paid-through until period end, so a
    // currentPeriodEnd >= now collect() would re-read that row every day
    // for the rest of the year and can exceed Convex's per-transaction
    // read cap (PR #7328 review). The three-day retry window is the
    // natural cohort; period-end is then an in-memory still-covering check.
    const recentCancellations = await ctx.db
      .query("subscriptions")
      .withIndex("by_status_cancelledAt", (q) =>
        q
          .eq("status", "cancelled")
          .gte("cancelledAt", now - CANCELLATION_CONFIRM_RETRY_MAX_AGE_MS),
      )
      .collect();
    const paidThroughCancelled: typeof recentCancellations = [];
    for (const sub of recentCancellations) {
      // Same rule as winback: no cancelledAt means no stable episode key.
      // The index omits missing fields; this guard keeps episodeAt typed.
      if (sub.cancelledAt === undefined) continue;
      if (accessEndAt(sub) < now) continue;
      paidThroughCancelled.push(sub);
      due.push({
        dodoSubscriptionId: sub.dodoSubscriptionId,
        step: "cancellation_confirm",
        episodeAt: sub.cancelledAt,
      });
    }
    const recentScheduledCancels = await ctx.db
      .query("subscriptions")
      .withIndex("by_status_cancelScheduledAt", (q) =>
        q
          .eq("status", "active")
          .gte("cancelScheduledAt", now - CANCELLATION_CONFIRM_RETRY_MAX_AGE_MS),
      )
      .collect();
    for (const sub of recentScheduledCancels) {
      if (sub.cancelScheduledAt === undefined || !isCancellationScheduled(sub)) continue;
      if (sub.currentPeriodEnd < now) continue;
      paidThroughCancelled.push(sub);
      due.push({
        dodoSubscriptionId: sub.dodoSubscriptionId,
        step: "cancellation_confirm",
        episodeAt: sub.cancelScheduledAt,
      });
    }

    let scheduled = 0;
    for (const item of due) {
      // Ledger pre-check keeps the steady-state tick write-free; the send
      // action re-checks anyway, so a race here only costs a no-op action.
      const existing = await ctx.db
        .query("dunningEmails")
        .withIndex("by_sub_step_episode", (q) =>
          q
            .eq("dodoSubscriptionId", item.dodoSubscriptionId)
            .eq("step", item.step)
            .eq("episodeAt", item.episodeAt),
        )
        .first();
      if (existing) continue;
      // Stagger to stay under Resend's 10 req/s limit (see SEND_SPACING_MS):
      // `scheduled` is the running index, so sends fire at 0ms, 250ms, 500ms, ...
      await ctx.scheduler.runAfter(
        scheduled * SEND_SPACING_MS,
        internal.payments.subscriptionEmails.sendDunningEmail,
        item,
      );
      scheduled += 1;
    }

    console.log(
      `[dunning] scan: ${onHold.length} on_hold, ${cancelled.length} cancelled, ${paidThroughCancelled.length} paid-through cancelled, ${scheduled} sends scheduled`,
    );
    return {
      onHold: onHold.length,
      cancelled: cancelled.length,
      paidThroughCancelled: paidThroughCancelled.length,
      scheduled,
    };
  },
});

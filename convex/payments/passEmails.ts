/**
 * Mail for one-time Pro passes (pro_pass_30d, sold so buyers in China can pay
 * with WeChat Pay). A pass has no subscription, so the subscription welcome,
 * the admin "New Subscription" alert and Dodo's renewal mail never fire for
 * it. These three sends replace them: the buyer's confirmation, the admin
 * alert, and a reminder before the pass ends, since nothing renews it.
 *
 * Buyers are mostly in China, so customer copy is in English and Simplified
 * Chinese in the same message.
 */

import { v } from "convex/values";
import { internalAction, internalMutation, internalQuery } from "../_generated/server";
import { internal } from "../_generated/api";
import type { QueryCtx } from "../_generated/server";
import { getEntitlementFeatures, PRODUCT_CATALOG } from "../config/productCatalog";
import { formatAccessEndDate } from "./cancellationEmailCopy";
import { ResendSendError, sendResendEmail } from "../lib/resendEmail";
import {
  accessEndAt,
  billingDeletionForUser,
  hasAccessAt,
  passCoverageFromPayments,
  passPaymentRows,
  passReminderRecipient,
} from "./subscriptionHelpers";

const FROM = "World Monitor <noreply@worldmonitor.app>";
const ADMIN_EMAIL = "elie@worldmonitor.app";
const DASHBOARD_URL = "https://www.worldmonitor.app/";
const PRICING_URL = "https://www.worldmonitor.app/pro#pricing";
// A reminder is for the pass end it was booked for. Coverage that moved past
// it (another pass, a subscription) means the buyer already kept Pro.
const SAME_END_TOLERANCE_MS = 60_000;

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** "2026年12月4日", from the same UTC day as formatAccessEndDate. */
export function formatAccessEndDateZh(epochMs: number): string {
  const d = new Date(epochMs);
  return `${d.getUTCFullYear()}年${d.getUTCMonth() + 1}月${d.getUTCDate()}日`;
}

function passEmailShell(parts: {
  headline: string;
  bodyEn: string;
  bodyZh: string;
  ctaLabel: string;
  ctaHref: string;
}): string {
  return `
<div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Microsoft YaHei', sans-serif; max-width: 600px; margin: 0 auto; background: #0a0a0a; color: #e0e0e0;">
  <div style="background: #4ade80; height: 4px;"></div>
  <div style="padding: 40px 32px 0;">
    <div style="font-size: 16px; font-weight: 800; color: #fff; letter-spacing: -0.5px; text-align: center; margin-bottom: 32px;">WORLD MONITOR</div>
    <div style="background: #111; border: 1px solid #1a1a1a; border-left: 3px solid #4ade80; padding: 20px 24px; margin-bottom: 28px;">
      <p style="font-size: 18px; font-weight: 600; color: #fff; margin: 0 0 12px;">${parts.headline}</p>
      <p style="font-size: 14px; line-height: 1.6; color: #ccc; margin: 0 0 12px;">${parts.bodyEn}</p>
      <p style="font-size: 14px; line-height: 1.8; color: #ccc; margin: 0;">${parts.bodyZh}</p>
    </div>
    <div style="text-align: center; margin-bottom: 28px;">
      <a href="${parts.ctaHref}" style="display: inline-block; background: #4ade80; color: #0a0a0a; padding: 14px 36px; text-decoration: none; font-weight: 800; font-size: 13px; letter-spacing: 1px; border-radius: 2px;">${parts.ctaLabel}</a>
    </div>
    <p style="font-size: 11px; color: #666; text-align: center; margin: 0 0 20px;">Questions? Reply to this email. / 如有疑问，请直接回复此邮件。</p>
  </div>
</div>`;
}

export function passPurchaseEmail(accessUntil: number): { subject: string; html: string } {
  const en = formatAccessEndDate(accessUntil);
  const zh = formatAccessEndDateZh(accessUntil);
  return {
    subject: `World Monitor Pro is active until ${en} / Pro 已开通至 ${zh}`,
    html: passEmailShell({
      headline: `Pro is active until ${en} (UTC)`,
      bodyEn: `Thanks for your payment. It was a one-time payment for 30 days of Pro, so nothing renews and you will not be charged again. To keep Pro after ${en}, buy another 30 days or subscribe on the World Monitor pricing page.`,
      bodyZh: `感谢您的付款。Pro 已开通，有效期至 ${zh}（UTC）。这是一次性付款，不会自动续费，也不会再次扣款。如需在到期后继续使用 Pro，请在定价页面再购买 30 天或选择订阅。`,
      ctaLabel: "Open dashboard / 打开仪表板",
      ctaHref: DASHBOARD_URL,
    }),
  };
}

export function passExpiryReminderEmail(accessUntil: number): { subject: string; html: string } {
  const en = formatAccessEndDate(accessUntil);
  const zh = formatAccessEndDateZh(accessUntil);
  return {
    subject: `Your World Monitor Pro ends on ${en} / 您的 Pro 将于 ${zh} 到期`,
    html: passEmailShell({
      headline: `Your Pro ends on ${en} (UTC)`,
      bodyEn: `Your 30 days of Pro end on ${en}. They do not renew. To keep Pro, buy another 30 days with WeChat Pay or subscribe on the pricing page.`,
      bodyZh: `您的 Pro 将于 ${zh}（UTC）到期，不会自动续费。如需继续使用 Pro，请在定价页面使用微信支付再购买 30 天，或选择订阅。`,
      ctaLabel: "Keep Pro / 续用 Pro",
      ctaHref: PRICING_URL,
    }),
  };
}

export function adminPassPurchaseHtml(args: {
  userId: string;
  userEmail?: string;
  paymentId: string;
  planKey: string;
  amount: number;
  currency: string;
  accessUntil: number;
}): string {
  const row = (label: string, value: string) =>
    `<tr><td style="color: #888; padding-right: 16px;">${label}:</td><td style="color: #fff;">${escapeHtml(value)}</td></tr>`;
  return `<div style="font-family: monospace; padding: 20px; background: #0a0a0a; color: #e0e0e0;">
        <p style="color: #4ade80; font-size: 16px; font-weight: bold;">New Pro pass (one-time)</p>
        <table style="font-size: 14px; line-height: 1.8;">
          ${row("Plan", PRODUCT_CATALOG[args.planKey]?.displayName ?? args.planKey)}
          ${row("Email", args.userEmail ?? "unknown")}
          ${row("Charged", `${(args.amount / 100).toFixed(2)} ${args.currency}`)}
          ${row("Access Until", `${formatAccessEndDate(args.accessUntil)} (UTC)`)}
          ${row("Payment", args.paymentId)}
          ${row("User ID", args.userId)}
        </table>
      </div>`;
}

async function send(
  ctx: Parameters<typeof sendResendEmail>[0],
  to: string,
  subject: string,
  html: string,
  options: { replyTo: string | null; idempotencyKey: string },
): Promise<boolean> {
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) {
    console.error(`[passEmails] RESEND_API_KEY not set; "${subject}" not sent`);
    return false;
  }
  try {
    const result = await sendResendEmail(ctx, {
      apiKey,
      from: FROM,
      to,
      subject,
      html,
      replyTo: options.replyTo,
      purpose: "transactional",
      idempotencyKey: options.idempotencyKey,
    });
    // A suppressed recipient counts as handled: sending again cannot reach them.
    if (!result.sent) console.warn("[passEmails] recipient is suppressed; email skipped");
    return true;
  } catch (err) {
    // sentry-coverage-ok: console.error is forwarded by Convex auto-Sentry.
    const msg = err instanceof ResendSendError ? `Resend ${err.status}` : err instanceof Error ? err.message : String(err);
    console.error(`[passEmails] send failed: ${msg}`);
    return false;
  }
}

/** Reminders already sent for this pass end, within the end-date tolerance. */
async function reminderSentFor(
  ctx: QueryCtx,
  userId: string,
  accessUntil: number,
): Promise<boolean> {
  return (await ctx.db.query("passReminderSends")
    .withIndex("by_userId_accessUntil", (q) => q.eq("userId", userId)
      .gte("accessUntil", accessUntil - SAME_END_TOLERANCE_MS)
      .lte("accessUntil", accessUntil + SAME_END_TOLERANCE_MS))
    .first()) !== null;
}

export const canSendPassEmail = internalQuery({
  args: { userId: v.string() },
  handler: async (ctx, args) => !(await billingDeletionForUser(ctx, args.userId)),
});

export const sendPassPurchaseEmails = internalAction({
  args: {
    userId: v.string(),
    userEmail: v.optional(v.string()),
    paymentId: v.string(),
    planKey: v.string(),
    amount: v.number(),
    currency: v.string(),
    accessUntil: v.number(),
  },
  handler: async (ctx, args) => {
    if (!await ctx.runQuery(internal.payments.passEmails.canSendPassEmail, { userId: args.userId })) return;
    // Admin first: the first WeChat Pay purchase is the only end-to-end proof
    // the pass works, and nobody on the team can pay with WeChat to test it.
    await send(ctx, ADMIN_EMAIL, `New Pro pass: ${args.userEmail ?? args.userId}`, adminPassPurchaseHtml(args), {
      replyTo: null,
      idempotencyKey: `pass-admin/${args.paymentId}`,
    });
    if (!args.userEmail) {
      console.warn(`[passEmails] no recipient for pass payment ${args.paymentId}; buyer confirmation skipped`);
      return;
    }
    const { subject, html } = passPurchaseEmail(args.accessUntil);
    await send(ctx, args.userEmail, subject, html, {
      replyTo: ADMIN_EMAIL,
      idempotencyKey: `pass-purchase/${args.paymentId}`,
    });
  },
});

/**
 * Whether the pass that ends at `accessUntil` is still what ends the user's
 * Pro, and where to send the reminder (passReminderRecipient, resolved now;
 * the address booked with the job only when that finds none).
 */
export const passReminderState = internalQuery({
  args: {
    userId: v.string(),
    grantsPlanKey: v.string(),
    accessUntil: v.number(),
    fallbackEmail: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    if (await billingDeletionForUser(ctx, args.userId)) return { send: false as const };
    const now = Date.now();
    const rows = await passPaymentRows(ctx, args.userId);
    const pass = passCoverageFromPayments(rows, now)
      .find((c) => c.planKey === args.grantsPlanKey);
    if (!pass || Math.abs(pass.currentPeriodEnd - args.accessUntil) > SAME_END_TOLERANCE_MS) {
      return { send: false as const };
    }
    // Booked again for an end that was already reminded (a partial refund
    // rebooks every pass end); Resend's idempotency key lasts only 24 hours.
    if (await reminderSentFor(ctx, args.userId, args.accessUntil)) return { send: false as const };
    const entitlement = await ctx.db.query("entitlements")
      .withIndex("by_userId", (q) => q.eq("userId", args.userId)).first();
    // Another source (a subscription, a comp) keeps Pro past the pass.
    if (entitlement && entitlement.validUntil > args.accessUntil + SAME_END_TOLERANCE_MS) {
      return { send: false as const };
    }
    // The entitlement holds only the winning source, which can be a higher
    // tier that ends first while a Pro subscription runs on past the pass.
    const passTier = getEntitlementFeatures(args.grantsPlanKey).tier;
    const subscriptions = await ctx.db.query("subscriptions")
      .withIndex("by_userId", (q) => q.eq("userId", args.userId)).collect();
    const continues = subscriptions.some((sub) =>
      hasAccessAt(sub, now)
      && accessEndAt(sub) > args.accessUntil + SAME_END_TOLERANCE_MS
      && PRODUCT_CATALOG[sub.planKey] !== undefined
      && getEntitlementFeatures(sub.planKey).tier >= passTier);
    if (continues) return { send: false as const };
    const recipient = await passReminderRecipient(ctx, args.userId, rows) || (args.fallbackEmail ?? "").trim();
    if (!recipient) return { send: false as const };
    return { send: true as const, recipient };
  },
});

export const sendPassExpiryReminder = internalAction({
  args: {
    userId: v.string(),
    userEmail: v.string(),
    // Jobs booked while #11791 was live carry this; ignored. Remove once no
    // pending sendPassExpiryReminder job in _scheduled_functions has it.
    emailVerifiedAt: v.optional(v.number()),
    grantsPlanKey: v.string(),
    accessUntil: v.number(),
  },
  handler: async (ctx, args) => {
    const state = await ctx.runQuery(internal.payments.passEmails.passReminderState, {
      userId: args.userId,
      grantsPlanKey: args.grantsPlanKey,
      accessUntil: args.accessUntil,
      fallbackEmail: args.userEmail,
    });
    if (!state.send) return;
    const { subject, html } = passExpiryReminderEmail(args.accessUntil);
    const sent = await send(ctx, state.recipient, subject, html, {
      replyTo: ADMIN_EMAIL,
      idempotencyKey: `pass-reminder/${args.userId}/${args.accessUntil}`,
    });
    if (sent) {
      await ctx.runMutation(internal.payments.passEmails.recordPassReminderSent, {
        userId: args.userId,
        accessUntil: args.accessUntil,
      });
    }
  },
});

export const recordPassReminderSent = internalMutation({
  args: { userId: v.string(), accessUntil: v.number() },
  handler: async (ctx, args) => {
    // A deletion that began while Resend answered may already have cleared
    // this table; a row written now would outlive the account.
    if (await billingDeletionForUser(ctx, args.userId)) return;
    if (await reminderSentFor(ctx, args.userId, args.accessUntil)) return;
    await ctx.db.insert("passReminderSends", { ...args, sentAt: Date.now() });
  },
});

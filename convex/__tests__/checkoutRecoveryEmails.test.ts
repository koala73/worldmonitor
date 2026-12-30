import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { v } from "convex/values";
import schema from "../schema";
import { internal } from "../_generated/api";
import { internalMutation } from "../_generated/server";
import { PRODUCT_CATALOG, getEntitlementFeatures } from "../config/productCatalog";
import { readEngagementTags } from "../emailEngagement";
import { buildResendEmailPayload, setResendRetrySleepForTests } from "../lib/resendEmail";
import {
  CHECKOUT_RECOVERY_CLAIM_LEASE_MS,
  CHECKOUT_RECOVERY_CLAIM_RETRY_MAX_AGE_MS,
  CHECKOUT_RECOVERY_D1_DELAY_MS,
  CHECKOUT_RECOVERY_D1_MAX_AGE_MS,
  CHECKOUT_RECOVERY_D2_DELAY_MS,
  CHECKOUT_RECOVERY_D2_MAX_AGE_MS,
  CHECKOUT_RECOVERY_EPISODE_CAP_MS,
  CHECKOUT_RECOVERY_EPISODE_SPAN_MS,
  CHECKOUT_RECOVERY_FLAG,
  CHECKOUT_RECOVERY_SCAN_BATCH,
  isAuthFailureErrorCode,
  isAuthFailurePayment,
} from "../payments/checkoutRecoveryEmails";
import { buildCheckoutRecoveryEmail } from "../payments/checkoutRecoveryEmailCopy";

vi.mock('../../shared/promo-campaign', async () => (await import('../../tests/fixtures/black-friday-promo')).promoModule());

const modules = import.meta.glob("../**/*.ts");

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
// After the Black Friday offer window, so list prices apply.
const T0 = Date.UTC(2027, 0, 12, 10, 0, 0);

const USER_ID = "user_recover_1";
const EMAIL = "buyer@example.com";
const PRO_MONTHLY = PRODUCT_CATALOG.pro_monthly!.dodoProductId!;
const PRO_ANNUAL = PRODUCT_CATALOG.pro_annual!.dodoProductId!;
const PRO_MONTHLY_MCP = PRODUCT_CATALOG.pro_monthly_mcp!.dodoProductId!;
const PRO_BUSINESS_MONTHLY = PRODUCT_CATALOG.pro_business_monthly!.dodoProductId!;

type T = ReturnType<typeof convexTest>;

/**
 * The module map with one function replaced. `make` gets the real handler so
 * the replacement can fail first and then behave normally. convex-test
 * resolves `ctx.runMutation` through this map, so the real action hits it.
 */
function withOverride(
  name: string,
  modulePath: string,
  make: (real: (ctx: unknown, args: unknown) => Promise<unknown>) => unknown,
): typeof modules {
  return {
    ...modules,
    [modulePath]: async () => {
      const actual = (await modules[modulePath]!()) as Record<string, { _handler: (ctx: unknown, args: unknown) => Promise<unknown> }>;
      return { ...actual, [name]: make(actual[name]!._handler) };
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
  // Stubs, so teardown puts back whatever the worker had before.
  vi.stubEnv("RESEND_API_KEY", "re_test");
  vi.stubEnv("EMAIL_UNSUBSCRIBE_SECRET", "unsubscribe-secret-for-tests-0123456789");
  vi.stubEnv("CONVEX_SITE_URL", "https://example.convex.site");
  // Sending is on unless the switch says otherwise.
  vi.stubEnv(CHECKOUT_RECOVERY_FLAG, undefined);
  // Sending is the default, so a test that forgets its Resend mock must not
  // reach the network.
  vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unmocked fetch in test"));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

function mockResend() {
  return vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async () => new Response(JSON.stringify({ id: "email_1" }), { status: 200 }));
}

type Send = {
  from: string;
  to: string[];
  subject: string;
  html: string;
  text?: string;
  headers?: Record<string, string>;
  tags?: Array<{ name: string; value: string }>;
  reply_to?: string;
  cc?: unknown;
  bcc?: unknown;
  idempotencyKey: string | undefined;
  rawBody: string;
};

/** Every request made to Resend, whoever it is addressed to. */
function resendSends(fetchMock: ReturnType<typeof mockResend>): Send[] {
  return fetchMock.mock.calls
    .filter(([url]) => String(url).includes("api.resend.com"))
    .map(([, init]) => ({
      ...(JSON.parse(String((init as RequestInit).body)) as Omit<Send, "idempotencyKey" | "rawBody">),
      idempotencyKey: ((init as RequestInit).headers as Record<string, string>)["Idempotency-Key"],
      rawBody: String((init as RequestInit).body),
    }));
}

/** The one button in the email: the only link to the dashboard. */
function buttonHref(html: string): string {
  const match = html.match(/href="(https:\/\/www\.worldmonitor\.app\/dashboard\?[^"]+)"/);
  if (!match) throw new Error("no dashboard button in the email");
  return match[1]!.replace(/&amp;/g, "&");
}

async function seedUser(t: T, overrides: Partial<{ userId: string; email: string | null; launchStampAt: number; lastDayStampAt: number }> = {}) {
  const email = overrides.email === undefined ? EMAIL : overrides.email;
  await t.run(async (ctx) => {
    await ctx.db.insert("users", {
      userId: overrides.userId ?? USER_ID,
      ...(email ? { email, normalizedEmail: email.toLowerCase() } : {}),
      firstSeenAt: Date.now() - HOUR_MS,
      lastSeenAt: Date.now(),
      ...(overrides.launchStampAt !== undefined
        ? { blackFridayLaunchWave: "bf-test", blackFridayLaunchWaveAssignedAt: overrides.launchStampAt }
        : {}),
      ...(overrides.lastDayStampAt !== undefined
        ? { blackFridayLastDayWave: "bf-test", blackFridayLastDayWaveAssignedAt: overrides.lastDayStampAt }
        : {}),
    });
  });
}

async function seedSession(
  t: T,
  overrides: Partial<{ userId: string; productId: string; occurredAt: number; anonymous: boolean }> = {},
) {
  await t.run(async (ctx) => {
    await ctx.db.insert("checkoutSessionEvents", {
      userId: overrides.userId ?? USER_ID,
      productId: overrides.productId ?? PRO_MONTHLY,
      sessionId: `cks_${Math.random().toString(36).slice(2)}`,
      anonymous: overrides.anonymous ?? false,
      occurredAt: overrides.occurredAt ?? Date.now(),
    });
  });
}

async function seedPayment(
  t: T,
  status: "succeeded" | "failed" | "processing" | "requires_customer_action" | "cancelled",
  overrides: Partial<{
    userId: string;
    occurredAt: number;
    dodoPaymentId: string;
    planKey: string;
    rawPayload: Record<string, unknown>;
  }> = {},
) {
  await t.run(async (ctx) => {
    await ctx.db.insert("paymentEvents", {
      userId: overrides.userId ?? USER_ID,
      dodoPaymentId: overrides.dodoPaymentId ?? "pay_recover_1",
      type: "charge",
      amount: 3999,
      currency: "USD",
      status,
      planKey: overrides.planKey ?? "pro_monthly",
      rawPayload: overrides.rawPayload ?? {},
      occurredAt: overrides.occurredAt ?? Date.now(),
    });
  });
}

async function runScan(t: T) {
  const result = await t.mutation(internal.payments.checkoutRecoveryEmails.runCheckoutRecoveryScan, {});
  await t.finishAllScheduledFunctions(vi.runAllTimers);
  return result;
}

function ledgerRows(t: T) {
  return t.run(async (ctx) => ctx.db.query("checkoutRecoveryEmails").collect());
}

/** A user with one unfinished Pro Monthly checkout, old enough for D1. */
async function seedAbandonedCheckout(t: T) {
  await seedUser(t);
  await seedSession(t, { occurredAt: Date.now() - CHECKOUT_RECOVERY_D1_DELAY_MS - 5 * MINUTE_MS });
}

/** Runs D1, then moves the clock to just after the D2 mark (24 hours after D1 went out). */
async function sendD1ThenReachD2(t: T) {
  await seedAbandonedCheckout(t);
  const episodeAt = Date.now() - CHECKOUT_RECOVERY_D1_DELAY_MS - 5 * MINUTE_MS;
  await runScan(t);
  vi.setSystemTime(Date.now() + CHECKOUT_RECOVERY_D2_DELAY_MS + 10 * MINUTE_MS);
  return episodeAt;
}

describe("D1: the recovery email", () => {
  test("goes out once, names the plan and price, and resumes that product", async () => {
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    await seedAbandonedCheckout(t);

    const first = await runScan(t);
    expect(first).toMatchObject({ enabled: true, d1: { scheduled: 1 } });

    const sends = resendSends(fetchMock);
    expect(sends).toHaveLength(1);
    const send = sends[0]!;
    expect(send.to).toEqual([EMAIL]);
    expect(send.from).toContain("news@worldmonitor.app");
    expect(send.subject).toContain("Pro Monthly");
    expect(send.html).toContain("Pro Monthly");
    expect(send.html).toContain("$39.99 a month");
    expect(send.text).toContain("$39.99 a month");

    const href = new URL(buttonHref(send.html));
    expect(href.pathname).toBe("/dashboard");
    expect(href.searchParams.get("checkoutProduct")).toBe(PRO_MONTHLY);
    // One action: the button is the only link into the product.
    expect(send.html.match(/href="https:\/\/www\.worldmonitor\.app\//g)).toHaveLength(1);

    // Marketing mail: one-click unsubscribe header and a footer link.
    expect(send.headers?.["List-Unsubscribe"]).toMatch(/^<https:\/\/example\.convex\.site\/email\/unsubscribe\?t=/);
    expect(send.headers?.["List-Unsubscribe-Post"]).toBe("List-Unsubscribe=One-Click");
    expect(send.html).toContain("https://example.convex.site/email/unsubscribe?t=");

    // Click tracking (#11530/#11532) maps the event to the user by these tags.
    expect(readEngagementTags(send.tags)).toEqual({ userId: USER_ID, kind: "checkout_recovery" });
    expect(send.idempotencyKey).toContain(USER_ID);

    // Later ticks do not send it again.
    await runScan(t);
    vi.setSystemTime(Date.now() + 15 * MINUTE_MS);
    await runScan(t);
    expect(resendSends(fetchMock)).toHaveLength(1);

    const rows = await ledgerRows(t);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ userId: USER_ID, step: "d1", status: "sent", productId: PRO_MONTHLY });
    // The stored email, with its address, is gone once Resend has accepted it.
    expect(rows[0]!.payload).toBeUndefined();
  });

  test("waits 45 minutes after the checkout session", async () => {
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    await seedUser(t);
    await seedSession(t, { occurredAt: Date.now() - CHECKOUT_RECOVERY_D1_DELAY_MS + 5 * MINUTE_MS });

    await runScan(t);
    expect(resendSends(fetchMock)).toHaveLength(0);

    vi.setSystemTime(Date.now() + 10 * MINUTE_MS);
    await runScan(t);
    expect(resendSends(fetchMock)).toHaveLength(1);
  });

  test("a checkout older than the D1 window is not mailed, so enabling sends no backlog", async () => {
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    await seedUser(t);
    await seedSession(t, { occurredAt: Date.now() - CHECKOUT_RECOVERY_D1_MAX_AGE_MS - MINUTE_MS });

    await runScan(t);
    expect(resendSends(fetchMock)).toHaveLength(0);
    expect(await ledgerRows(t)).toHaveLength(0);
  });

  test("sessions within 24 hours are one episode: one email, for the last product chosen", async () => {
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    await seedUser(t);
    const firstAt = Date.now() - 3 * HOUR_MS;
    await seedSession(t, { occurredAt: firstAt, productId: PRO_MONTHLY });
    await seedSession(t, { occurredAt: Date.now() - 50 * MINUTE_MS, productId: PRO_ANNUAL });

    await runScan(t);
    const sends = resendSends(fetchMock);
    expect(sends).toHaveLength(1);
    expect(new URL(buttonHref(sends[0]!.html)).searchParams.get("checkoutProduct")).toBe(PRO_ANNUAL);
    expect(sends[0]!.html).toContain("$239.00 a year");
    expect((await ledgerRows(t))[0]).toMatchObject({ episodeAt: firstAt });

    // A third try two hours later belongs to the same episode.
    vi.setSystemTime(Date.now() + 2 * HOUR_MS);
    await seedSession(t, { occurredAt: Date.now() - 50 * MINUTE_MS });
    await runScan(t);
    expect(resendSends(fetchMock)).toHaveLength(1);
  });

  test("holds while the buyer is still trying: a session in the last 45 minutes delays D1", async () => {
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    await seedUser(t);
    await seedSession(t, { occurredAt: Date.now() - 2 * HOUR_MS });
    await seedSession(t, { occurredAt: Date.now() - 10 * MINUTE_MS });

    await runScan(t);
    expect(resendSends(fetchMock)).toHaveLength(0);

    vi.setSystemTime(Date.now() + 40 * MINUTE_MS);
    await runScan(t);
    expect(resendSends(fetchMock)).toHaveLength(1);
  });

  test("no email after a succeeded payment", async () => {
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    await seedAbandonedCheckout(t);
    await seedPayment(t, "succeeded", { occurredAt: Date.now() - 30 * MINUTE_MS });

    const result = await runScan(t);
    expect(resendSends(fetchMock)).toHaveLength(0);
    expect(result.d1.skipped).toEqual({ paid: 1 });
  });

  test("no email when a failed payment was followed by a success", async () => {
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    await seedAbandonedCheckout(t);
    await seedPayment(t, "failed", { occurredAt: Date.now() - 40 * MINUTE_MS, dodoPaymentId: "pay_a" });
    await seedPayment(t, "succeeded", { occurredAt: Date.now() - 20 * MINUTE_MS, dodoPaymentId: "pay_b" });

    await runScan(t);
    expect(resendSends(fetchMock)).toHaveLength(0);
  });

  test("a failed payment with no later success gets the email", async () => {
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    await seedAbandonedCheckout(t);
    await seedPayment(t, "requires_customer_action", { occurredAt: Date.now() - 44 * MINUTE_MS });
    await seedPayment(t, "failed", { occurredAt: Date.now() - 40 * MINUTE_MS });

    await runScan(t);
    expect(resendSends(fetchMock)).toHaveLength(1);
  });

  test("a payment left at the 3DS step gets the email", async () => {
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    await seedAbandonedCheckout(t);
    await seedPayment(t, "requires_customer_action", { occurredAt: Date.now() - 44 * MINUTE_MS });

    await runScan(t);
    expect(resendSends(fetchMock)).toHaveLength(1);
  });

  test("no email for a cancelled payment", async () => {
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    await seedAbandonedCheckout(t);
    await seedPayment(t, "requires_customer_action", { occurredAt: Date.now() - 44 * MINUTE_MS });
    await seedPayment(t, "cancelled", { occurredAt: Date.now() - 40 * MINUTE_MS });

    const result = await runScan(t);
    expect(resendSends(fetchMock)).toHaveLength(0);
    expect(result.d1.skipped).toEqual({ cancelled: 1 });
  });

  test("no email while a payment is still processing", async () => {
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    await seedAbandonedCheckout(t);
    await seedPayment(t, "processing", { occurredAt: Date.now() - 40 * MINUTE_MS });

    await runScan(t);
    expect(resendSends(fetchMock)).toHaveLength(0);
  });

  test("an earlier payment still processing holds the email even after a later one failed", async () => {
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    await seedAbandonedCheckout(t);
    await seedPayment(t, "processing", { occurredAt: Date.now() - 44 * MINUTE_MS, dodoPaymentId: "pay_first" });
    await seedPayment(t, "failed", { occurredAt: Date.now() - 20 * MINUTE_MS, dodoPaymentId: "pay_second" });

    const result = await runScan(t);
    expect(resendSends(fetchMock)).toHaveLength(0);
    expect(result.d1.skipped).toEqual({ payment_processing: 1 });
  });

  test("an Enterprise seat blocks the email only while its contract is live", async () => {
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    await seedAbandonedCheckout(t);
    const seat = async (userId: string, contractEnd: number) => {
      await t.run(async (ctx) => {
        const accountId = await ctx.db.insert("enterpriseAccounts", {
          name: `Acme ${userId}`,
          contractStart: Date.now() - 400 * DAY_MS,
          contractEnd,
          dailyRequestAllowance: 1000,
          perMinuteBurst: 60,
          monthlyInputTokens: 1,
          monthlyOutputTokens: 1,
          overagePerThousandRequestsUsd: 0,
          overagePerMillionInputTokensUsd: 0,
          overagePerMillionOutputTokensUsd: 0,
          breakerMultiple: 2,
          seatCap: 5,
          allowedProviders: [],
          createdAt: Date.now(),
          updatedAt: Date.now(),
        });
        await ctx.db.insert("enterpriseMembers", { accountId, userId, status: "active", role: "member", updatedAt: Date.now() });
      });
    };
    // Contract ended a month ago; the membership row is still active.
    await seat(USER_ID, Date.now() - 30 * DAY_MS);
    await seedUser(t, { userId: "user_live_seat", email: "seat@example.com" });
    await seedSession(t, { userId: "user_live_seat", occurredAt: Date.now() - 50 * MINUTE_MS });
    await seat("user_live_seat", Date.now() + 30 * DAY_MS);

    const result = await runScan(t);
    const sends = resendSends(fetchMock);
    expect(sends).toHaveLength(1);
    expect(sends[0]!.to).toEqual([EMAIL]);
    expect(result.d1.skipped).toEqual({ entitled: 1 });
  });

  test("no email when the user has an active paid entitlement", async () => {
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    await seedAbandonedCheckout(t);
    await t.run(async (ctx) => {
      await ctx.db.insert("entitlements", {
        userId: USER_ID,
        planKey: "pro_monthly",
        features: getEntitlementFeatures("pro_monthly"),
        validUntil: Date.now() + 20 * DAY_MS,
        updatedAt: Date.now(),
      });
    });

    const result = await runScan(t);
    expect(resendSends(fetchMock)).toHaveLength(0);
    expect(result.d1.skipped).toEqual({ entitled: 1 });
  });

  test("no email when the user has a complimentary grant or a covering subscription", async () => {
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    await seedAbandonedCheckout(t);
    await t.run(async (ctx) => {
      await ctx.db.insert("entitlements", {
        userId: USER_ID,
        planKey: "free",
        features: getEntitlementFeatures("free"),
        validUntil: 0,
        compUntil: Date.now() + 5 * DAY_MS,
        updatedAt: Date.now(),
      });
    });
    await seedUser(t, { userId: "user_recover_sub", email: "sub@example.com" });
    await seedSession(t, { userId: "user_recover_sub", occurredAt: Date.now() - 50 * MINUTE_MS });
    await t.run(async (ctx) => {
      await ctx.db.insert("subscriptions", {
        userId: "user_recover_sub",
        dodoSubscriptionId: "sub_recover_1",
        dodoProductId: PRO_MONTHLY,
        planKey: "pro_monthly",
        status: "active",
        currentPeriodStart: Date.now() - DAY_MS,
        currentPeriodEnd: Date.now() + 29 * DAY_MS,
        rawPayload: {},
        updatedAt: Date.now(),
      });
    });

    const result = await runScan(t);
    expect(resendSends(fetchMock)).toHaveLength(0);
    expect(result.d1.skipped).toEqual({ entitled: 2 });
  });

  test("a free entitlement row does not count as paid access", async () => {
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    await seedAbandonedCheckout(t);
    await t.run(async (ctx) => {
      await ctx.db.insert("entitlements", {
        userId: USER_ID,
        planKey: "free",
        features: getEntitlementFeatures("free"),
        validUntil: Date.now() + 365 * DAY_MS,
        updatedAt: Date.now(),
      });
    });

    await runScan(t);
    expect(resendSends(fetchMock)).toHaveLength(1);
  });

  test.each(["unsubscribe", "bounce", "complaint"] as const)("no email to a suppressed address (%s)", async (reason) => {
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    await seedAbandonedCheckout(t);
    await t.run(async (ctx) => {
      await ctx.db.insert("emailSuppressions", { normalizedEmail: EMAIL, reason, suppressedAt: Date.now() });
    });

    const result = await runScan(t);
    expect(resendSends(fetchMock)).toHaveLength(0);
    expect(result.d1.skipped).toEqual({ suppressed: 1 });
    expect(await ledgerRows(t)).toHaveLength(0);
  });

  test("an address suppressed after the scan claimed the send still gets nothing", async () => {
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    await seedAbandonedCheckout(t);

    await t.mutation(internal.payments.checkoutRecoveryEmails.runCheckoutRecoveryScan, {});
    await t.run(async (ctx) => {
      await ctx.db.insert("emailSuppressions", { normalizedEmail: EMAIL, reason: "unsubscribe", suppressedAt: Date.now() });
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    expect(resendSends(fetchMock)).toHaveLength(0);
    expect(await ledgerRows(t)).toHaveLength(0);
  });

  test("skips anonymous sessions, accounts with no email, accounts being deleted and channel-only plans", async () => {
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    const at = Date.now() - 50 * MINUTE_MS;
    await seedSession(t, { userId: "anon_1", anonymous: true, occurredAt: at });
    await seedUser(t, { userId: "user_no_email", email: null });
    await seedSession(t, { userId: "user_no_email", occurredAt: at });
    await seedUser(t, { userId: "user_deleting", email: "gone@example.com" });
    await seedSession(t, { userId: "user_deleting", occurredAt: at });
    await t.run(async (ctx) => {
      await ctx.db.insert("accountDeletions", {
        userId: "user_deleting",
        userIdHash: "hash",
        source: "self",
        status: "pending",
        step: "personal",
        startedAt: Date.now(),
        updatedAt: Date.now(),
      });
    });
    await seedUser(t, { userId: "user_mcp", email: "mcp@example.com" });
    await seedSession(t, { userId: "user_mcp", occurredAt: at, productId: PRO_MONTHLY_MCP });

    const result = await runScan(t);
    expect(resendSends(fetchMock)).toHaveLength(0);
    expect(result.d1.skipped).toEqual({ no_email: 1, account_deleting: 1, unsupported_product: 1 });
  });

  test("a send with no claim does nothing, so a replayed send cannot deliver a second copy", async () => {
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    await seedAbandonedCheckout(t);
    const episodeAt = Date.now() - CHECKOUT_RECOVERY_D1_DELAY_MS - 5 * MINUTE_MS;
    const send = () =>
      t.action(internal.payments.checkoutRecoveryEmails.sendCheckoutRecoveryEmail, {
        userId: USER_ID,
        step: "d1",
        episodeAt,
      });

    // Never claimed by the scan.
    expect(await send()).toEqual({ sent: false, reason: "no_claim" });
    expect(resendSends(fetchMock)).toHaveLength(0);

    // Claimed and sent; the same send run again finds no open claim.
    await runScan(t);
    expect(resendSends(fetchMock)).toHaveLength(1);
    vi.setSystemTime(Date.now() + MINUTE_MS);
    expect(await send()).toEqual({ sent: false, reason: "no_claim" });
    expect(resendSends(fetchMock)).toHaveLength(1);
    expect(await ledgerRows(t)).toMatchObject([{ step: "d1", status: "sent" }]);
  });

  test("a failure before the Resend call leaves the claim, and it is sent after the lease", async () => {
    const fetchMock = mockResend();
    let failSlot = true;
    const t = convexTest(schema, withOverride("reserveResendSlot", "../payments/subscriptionEmails.ts", (real) =>
      internalMutation({
        args: {},
        handler: async (ctx): Promise<number> => {
          if (failSlot) throw new Error("slot counter unavailable");
          return (await real(ctx, {})) as number;
        },
      })));
    await seedAbandonedCheckout(t);
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    await runScan(t);
    expect(resendSends(fetchMock)).toHaveLength(0);
    expect(await ledgerRows(t)).toMatchObject([{ step: "d1", status: "claimed" }]);

    failSlot = false;
    vi.setSystemTime(Date.now() + CHECKOUT_RECOVERY_CLAIM_LEASE_MS + MINUTE_MS);
    expect((await runScan(t)).retried).toBe(1);
    expect(resendSends(fetchMock)).toHaveLength(1);
    expect(await ledgerRows(t)).toMatchObject([{ step: "d1", status: "sent" }]);
  });

  test("a Resend failure leaves the claim; the retry posts the identical request once the lease is up", async () => {
    const t = convexTest(schema, modules);
    await seedAbandonedCheckout(t);
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockImplementationOnce(async () => new Response("boom", { status: 500 }))
      .mockImplementation(async () => new Response(JSON.stringify({ id: "email_2" }), { status: 200 }));
    // convex-test logs a failed scheduled function instead of rethrowing it.
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    await runScan(t);
    expect(await ledgerRows(t)).toMatchObject([{ step: "d1", status: "claimed", payload: { to: EMAIL } }]);

    // The next tick is inside the lease: nothing is re-sent, nothing re-claimed.
    vi.setSystemTime(Date.now() + 15 * MINUTE_MS);
    expect(await runScan(t)).toMatchObject({ retried: 0, d1: { scheduled: 0 } });

    vi.setSystemTime(Date.now() + 20 * MINUTE_MS);
    expect((await runScan(t)).retried).toBe(1);
    await runScan(t);
    const sends = resendSends(fetchMock as ReturnType<typeof mockResend>);
    expect(sends).toHaveLength(2);
    expect(sends[1]!.idempotencyKey).toBe(sends[0]!.idempotencyKey);
    expect(sends[1]!.rawBody).toBe(sends[0]!.rawBody);
    expect(await ledgerRows(t)).toMatchObject([{ step: "d1", status: "sent" }]);
  });

  test("a retry sends the stored email even when the price has changed since", async () => {
    // Inside the Black Friday 2026 window, so the first attempt quotes the offer.
    vi.setSystemTime(Date.UTC(2026, 11, 6, 20, 0, 0));
    const t = convexTest(schema, modules);
    await seedUser(t);
    await seedSession(t, { occurredAt: Date.now() - 50 * MINUTE_MS, productId: PRO_ANNUAL });
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockImplementationOnce(async () => {
        throw new TypeError("socket hang up");
      })
      .mockImplementation(async () => new Response(JSON.stringify({ id: "email_3" }), { status: 200 }));
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await runScan(t);

    // The offer ends on 6 Dec at 23:45 UTC; a freshly built email would quote list price.
    vi.setSystemTime(Date.UTC(2026, 11, 7, 0, 30, 0));
    expect((await runScan(t)).retried).toBe(1);

    const sends = resendSends(fetchMock as ReturnType<typeof mockResend>);
    expect(sends).toHaveLength(2);
    expect(sends[1]!.rawBody).toBe(sends[0]!.rawBody);
    expect(sends[1]!.html).toContain("$95.60 for the first year");
    expect(await ledgerRows(t)).toMatchObject([{ step: "d1", status: "sent" }]);
  });

  test("a stored email is never replayed to an address the account has replaced", async () => {
    const t = convexTest(schema, modules);
    await seedAbandonedCheckout(t);
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockImplementationOnce(async () => {
        throw new TypeError("socket hang up");
      })
      .mockImplementation(async () => new Response(JSON.stringify({ id: "email_6" }), { status: 200 }));
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await runScan(t);
    expect(await ledgerRows(t)).toMatchObject([{ status: "claimed", payload: { to: EMAIL } }]);

    await t.run(async (ctx) => {
      const user = await ctx.db.query("users").withIndex("by_userId", (q) => q.eq("userId", USER_ID)).first();
      await ctx.db.patch(user!._id, { email: "new@example.com", normalizedEmail: "new@example.com" });
    });
    vi.setSystemTime(Date.now() + CHECKOUT_RECOVERY_CLAIM_LEASE_MS + MINUTE_MS);
    await runScan(t);

    // No second request, to either address; the row stays, without the email.
    expect(resendSends(fetchMock as ReturnType<typeof mockResend>)).toHaveLength(1);
    const rows = await ledgerRows(t);
    expect(rows).toMatchObject([{ step: "d1", status: "abandoned" }]);
    expect(rows[0]!.payload).toBeUndefined();

    // And it is not picked up again.
    vi.setSystemTime(Date.now() + HOUR_MS);
    expect((await runScan(t)).retried).toBe(0);
    expect(resendSends(fetchMock as ReturnType<typeof mockResend>)).toHaveLength(1);
  });

  test("an address replaced while Resend is rate limiting stops the repeat", async () => {
    const t = convexTest(schema, modules);
    await seedAbandonedCheckout(t);
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockImplementationOnce(async () => new Response("slow down", { status: 429 }))
      .mockImplementation(async () => new Response(JSON.stringify({ id: "email_7" }), { status: 200 }));
    const restoreSleep = setResendRetrySleepForTests(async () => {
      await t.run(async (ctx) => {
        const user = await ctx.db.query("users").withIndex("by_userId", (q) => q.eq("userId", USER_ID)).first();
        await ctx.db.patch(user!._id, { email: "new@example.com", normalizedEmail: "new@example.com" });
      });
    });
    try {
      await runScan(t);
    } finally {
      restoreSleep();
    }
    expect(resendSends(fetchMock as ReturnType<typeof mockResend>)).toHaveLength(1);
  });

  test("Resend accepted the email but recording it failed: the retry records it and D2 follows", async () => {
    const fetchMock = mockResend();
    let failMark = true;
    const t = convexTest(schema, withOverride("markCheckoutRecoverySent", "../payments/checkoutRecoveryEmails.ts", (real) =>
      internalMutation({
        args: { userId: v.string(), step: v.union(v.literal("d1"), v.literal("d2")), episodeAt: v.number() },
        handler: async (ctx, args): Promise<boolean> => {
          if (failMark) throw new Error("write failed");
          return (await real(ctx, args)) as boolean;
        },
      })));
    await seedAbandonedCheckout(t);
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    await runScan(t);
    expect(resendSends(fetchMock)).toHaveLength(1);
    expect(await ledgerRows(t)).toMatchObject([{ step: "d1", status: "claimed" }]);

    failMark = false;
    vi.setSystemTime(Date.now() + CHECKOUT_RECOVERY_CLAIM_LEASE_MS + MINUTE_MS);
    await runScan(t);
    // The same request again: Resend answers it from its idempotency record.
    const sends = resendSends(fetchMock);
    expect(sends).toHaveLength(2);
    expect(sends[1]!.idempotencyKey).toBe(sends[0]!.idempotencyKey);
    expect(sends[1]!.rawBody).toBe(sends[0]!.rawBody);
    expect(await ledgerRows(t)).toMatchObject([{ step: "d1", status: "sent" }]);

    vi.setSystemTime(Date.now() + CHECKOUT_RECOVERY_D2_DELAY_MS + MINUTE_MS);
    expect((await runScan(t)).d2.scheduled).toBe(1);
  });

  test("a buyer who pays while Resend is rate limiting gets no email on the retry", async () => {
    const t = convexTest(schema, modules);
    await seedAbandonedCheckout(t);
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockImplementationOnce(async () => new Response("slow down", { status: 429 }))
      .mockImplementation(async () => new Response(JSON.stringify({ id: "email_4" }), { status: 200 }));
    // The buyer pays during the wait before the POST is repeated.
    const restoreSleep = setResendRetrySleepForTests(async () => {
      await seedPayment(t, "succeeded", { occurredAt: Date.now() });
    });
    try {
      await runScan(t);
    } finally {
      restoreSleep();
    }

    expect(resendSends(fetchMock as ReturnType<typeof mockResend>)).toHaveLength(1);
    expect(await ledgerRows(t)).toHaveLength(0);
  });

  test("a 429 with the buyer still unpaid is retried and sent", async () => {
    const t = convexTest(schema, modules);
    await seedAbandonedCheckout(t);
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockImplementationOnce(async () => new Response("slow down", { status: 429 }))
      .mockImplementation(async () => new Response(JSON.stringify({ id: "email_5" }), { status: 200 }));
    const restoreSleep = setResendRetrySleepForTests(async () => undefined);
    try {
      await runScan(t);
    } finally {
      restoreSleep();
    }

    expect(resendSends(fetchMock as ReturnType<typeof mockResend>)).toHaveLength(2);
    expect(await ledgerRows(t)).toMatchObject([{ step: "d1", status: "sent" }]);
  });
});

describe("a step held for something temporary", () => {
  test("D1: a payment still processing holds it, and it goes out once the payment fails", async () => {
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    await seedAbandonedCheckout(t);
    await seedPayment(t, "processing", { occurredAt: Date.now() - 40 * MINUTE_MS });

    await runScan(t);
    expect(resendSends(fetchMock)).toHaveLength(0);
    expect(await ledgerRows(t)).toMatchObject([{ step: "d1", status: "held" }]);

    // The cursor has passed the session; only the held row brings it back.
    vi.setSystemTime(Date.now() + 15 * MINUTE_MS);
    await seedPayment(t, "failed", { occurredAt: Date.now() - 5 * MINUTE_MS });
    const result = await runScan(t);
    expect(result.d1).toMatchObject({ scheduled: 1 });
    expect(resendSends(fetchMock)).toHaveLength(1);
    expect(await ledgerRows(t)).toMatchObject([{ step: "d1", status: "sent" }]);
  });

  test("D1: the hold is dropped when the payment succeeds", async () => {
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    await seedAbandonedCheckout(t);
    await seedPayment(t, "processing", { occurredAt: Date.now() - 40 * MINUTE_MS });
    await runScan(t);

    vi.setSystemTime(Date.now() + 15 * MINUTE_MS);
    await seedPayment(t, "succeeded", { occurredAt: Date.now() - 5 * MINUTE_MS });
    await runScan(t);
    expect(resendSends(fetchMock)).toHaveLength(0);
    expect(await ledgerRows(t)).toHaveLength(0);
  });

  test("D1: the hold ends with the send window", async () => {
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    await seedAbandonedCheckout(t);
    await seedPayment(t, "processing", { occurredAt: Date.now() - 40 * MINUTE_MS });
    await runScan(t);

    vi.setSystemTime(Date.now() + CHECKOUT_RECOVERY_D1_MAX_AGE_MS + MINUTE_MS);
    await seedPayment(t, "failed", { occurredAt: Date.now() - 5 * MINUTE_MS });
    await runScan(t);
    expect(resendSends(fetchMock)).toHaveLength(0);
    expect(await ledgerRows(t)).toHaveLength(0);
  });

  test("D1: a hold made by a late scan still ends six hours after the checkout", async () => {
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    await seedUser(t);
    const checkoutAt = Date.now() - 5 * HOUR_MS;
    await seedSession(t, { occurredAt: checkoutAt });
    await seedPayment(t, "processing", { occurredAt: checkoutAt + 5 * MINUTE_MS });
    // First scan five hours after the checkout: held.
    await runScan(t);
    expect(await ledgerRows(t)).toMatchObject([{ status: "held", expiresAt: checkoutAt + CHECKOUT_RECOVERY_D1_MAX_AGE_MS }]);

    // Two hours on the payment fails, seven hours after the checkout.
    vi.setSystemTime(Date.now() + 2 * HOUR_MS);
    await seedPayment(t, "failed", { occurredAt: Date.now() - 5 * MINUTE_MS });
    await runScan(t);
    expect(resendSends(fetchMock)).toHaveLength(0);
    expect(await ledgerRows(t)).toHaveLength(0);
  });

  test("D1: two sessions in one batch make one hold, timed from the later session", async () => {
    mockResend();
    const t = convexTest(schema, modules);
    await seedUser(t);
    const firstAt = Date.now() - 3 * HOUR_MS;
    const secondAt = Date.now() - HOUR_MS;
    await seedSession(t, { occurredAt: firstAt });
    await seedSession(t, { occurredAt: secondAt, productId: PRO_ANNUAL });
    await seedPayment(t, "processing", { occurredAt: secondAt + 5 * MINUTE_MS });

    await runScan(t);
    expect(await ledgerRows(t)).toMatchObject([
      { step: "d1", status: "held", expiresAt: secondAt + CHECKOUT_RECOVERY_D1_MAX_AGE_MS, productId: PRO_ANNUAL },
    ]);
  });

  test("D2: a hold ends 48 hours after D1 was sent", async () => {
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    await seedAbandonedCheckout(t);
    await runScan(t);
    const d1SentAt = Date.now();
    // D2 comes due late in its window, while the buyer is mid-checkout.
    vi.setSystemTime(d1SentAt + CHECKOUT_RECOVERY_D2_MAX_AGE_MS - 20 * MINUTE_MS);
    await seedSession(t, { occurredAt: Date.now() - 10 * MINUTE_MS });
    await runScan(t);
    expect((await ledgerRows(t)).find((row) => row.step === "d2")).toMatchObject({
      status: "held",
      expiresAt: d1SentAt + CHECKOUT_RECOVERY_D2_MAX_AGE_MS,
    });

    // Quiet 45 minutes later, but that is past the window.
    vi.setSystemTime(Date.now() + 45 * MINUTE_MS);
    await runScan(t);
    expect(resendSends(fetchMock)).toHaveLength(1);
    expect((await ledgerRows(t)).map((row) => `${row.step}:${row.status}`)).toEqual(["d1:sent"]);
  });

  test("a held step does not count as an email: it leaves the episode and the cap alone", async () => {
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    await seedAbandonedCheckout(t);
    await seedPayment(t, "processing", { occurredAt: Date.now() - 40 * MINUTE_MS, dodoPaymentId: "pay_held" });
    await runScan(t);
    await runScan(t);
    expect(await ledgerRows(t)).toHaveLength(1);

    // The payment fails and the buyer tries again an hour later: one D1.
    vi.setSystemTime(Date.now() + HOUR_MS);
    await seedPayment(t, "failed", { occurredAt: Date.now() - 55 * MINUTE_MS, dodoPaymentId: "pay_held" });
    await seedSession(t, { occurredAt: Date.now() - 50 * MINUTE_MS });
    await runScan(t);
    await runScan(t);
    expect(resendSends(fetchMock)).toHaveLength(1);
    expect((await ledgerRows(t)).map((row) => row.status)).toEqual(["sent"]);
  });

  test("D1: a second session passing the cursor while still held adds no second hold", async () => {
    mockResend();
    const t = convexTest(schema, modules);
    await seedAbandonedCheckout(t);
    await seedPayment(t, "processing", { occurredAt: Date.now() - 40 * MINUTE_MS });
    await runScan(t);

    vi.setSystemTime(Date.now() + HOUR_MS);
    const secondAt = Date.now() - 50 * MINUTE_MS;
    await seedSession(t, { occurredAt: secondAt });
    await runScan(t);
    // One hold, and its window now runs from the later session.
    expect(await ledgerRows(t)).toMatchObject([
      { step: "d1", status: "held", expiresAt: secondAt + CHECKOUT_RECOVERY_D1_MAX_AGE_MS },
    ]);
  });

  test("D2: a buyer mid-checkout when it comes due gets it once they have gone quiet", async () => {
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    await sendD1ThenReachD2(t);
    await seedSession(t, { occurredAt: Date.now() - 10 * MINUTE_MS });

    const first = await runScan(t);
    expect(first.d2.skipped).toEqual({ not_quiet: 1 });
    expect(resendSends(fetchMock)).toHaveLength(1);

    vi.setSystemTime(Date.now() + 45 * MINUTE_MS);
    await runScan(t);
    expect(resendSends(fetchMock)).toHaveLength(2);
    expect((await ledgerRows(t)).map((row) => `${row.step}:${row.status}`).sort()).toEqual(["d1:sent", "d2:sent"]);
  });

  test("D2: the hold is dropped when the buyer pays", async () => {
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    await sendD1ThenReachD2(t);
    await seedSession(t, { occurredAt: Date.now() - 10 * MINUTE_MS });
    await runScan(t);

    vi.setSystemTime(Date.now() + 45 * MINUTE_MS);
    await seedPayment(t, "succeeded", { occurredAt: Date.now() - 30 * MINUTE_MS });
    await runScan(t);
    expect(resendSends(fetchMock)).toHaveLength(1);
    expect((await ledgerRows(t)).map((row) => `${row.step}:${row.status}`)).toEqual(["d1:sent"]);
  });
});

describe("a confirmed send ends there", () => {
  /** Names of every function the scheduler has been handed, in order. */
  const scheduledNames = (t: T) =>
    t.run(async (ctx) => (await ctx.db.system.query("_scheduled_functions").collect()).map((job) => job.name));

  test("marking a row sent schedules nothing, and Resend hears only about the buyer", async () => {
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    await sendD1ThenReachD2(t);

    // D1: one scheduled function, the send itself, and one request.
    expect(await scheduledNames(t)).toEqual(["payments/checkoutRecoveryEmails:sendCheckoutRecoveryEmail"]);
    expect(resendSends(fetchMock)).toHaveLength(1);

    await runScan(t);
    await runScan(t);
    // D2: one more of each, and nothing after.
    expect(await scheduledNames(t)).toEqual([
      "payments/checkoutRecoveryEmails:sendCheckoutRecoveryEmail",
      "payments/checkoutRecoveryEmails:sendCheckoutRecoveryEmail",
    ]);
    const sends = resendSends(fetchMock);
    expect(sends).toHaveLength(2);
    for (const send of sends) {
      expect(send.to).toEqual([EMAIL]);
      expect(send.cc).toBeUndefined();
      expect(send.bcc).toBeUndefined();
      expect(send.from).toContain("news@worldmonitor.app");
    }
    expect((await ledgerRows(t)).map((row) => `${row.step}:${row.status}`).sort()).toEqual(["d1:sent", "d2:sent"]);
  });

  test("the mark-sent mutation by itself schedules nothing", async () => {
    const t = convexTest(schema, modules);
    const episodeAt = Date.now() - HOUR_MS;
    await t.run(async (ctx) => {
      await ctx.db.insert("checkoutRecoveryEmails", {
        userId: USER_ID,
        step: "d1",
        episodeAt,
        productId: PRO_MONTHLY,
        status: "claimed",
        claimedAt: Date.now() - MINUTE_MS,
        payload: { to: EMAIL, subject: "s", html: "<p>h</p>", text: "t", unsubscribeUrl: null },
      });
    });

    expect(
      await t.mutation(internal.payments.checkoutRecoveryEmails.markCheckoutRecoverySent, {
        userId: USER_ID,
        step: "d1",
        episodeAt,
      }),
    ).toBe(true);
    expect(await scheduledNames(t)).toEqual([]);
    const rows = await ledgerRows(t);
    expect(rows).toMatchObject([{ status: "sent" }]);
    expect(rows[0]!.payload).toBeUndefined();
  });

  test("a claim stored while the owner notice existed still validates and sends as stored", async () => {
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    await seedUser(t);
    const episodeAt = Date.now() - CHECKOUT_RECOVERY_CLAIM_LEASE_MS - HOUR_MS;
    await seedSession(t, { occurredAt: episodeAt });
    await t.run(async (ctx) => {
      await ctx.db.insert("checkoutRecoveryEmails", {
        userId: USER_ID,
        step: "d1",
        episodeAt,
        productId: PRO_MONTHLY,
        status: "claimed",
        claimedAt: Date.now() - CHECKOUT_RECOVERY_CLAIM_LEASE_MS - MINUTE_MS,
        // The three extra fields the removed notice used.
        payload: {
          to: EMAIL,
          subject: "Stored subject",
          html: "<p>stored</p>",
          text: "stored",
          unsubscribeUrl: null,
          planName: "Pro Monthly",
          price: "$39.99 a month",
          ctaUrl: "https://www.worldmonitor.app/dashboard",
        },
      });
    });

    expect((await runScan(t)).retried).toBe(1);
    const sends = resendSends(fetchMock);
    expect(sends).toHaveLength(1);
    expect(sends[0]).toMatchObject({ to: [EMAIL], subject: "Stored subject", html: "<p>stored</p>" });
    expect(sends[0]!.rawBody).not.toContain("planName");
    expect(await scheduledNames(t)).toEqual(["payments/checkoutRecoveryEmails:sendCheckoutRecoveryEmail"]);
    expect(await ledgerRows(t)).toMatchObject([{ status: "sent" }]);
  });
});

describe("the scan cursor", () => {
  test("D1: accounts past one batch are reached on the next tick, not left to age out", async () => {
    mockResend();
    const t = convexTest(schema, modules);
    const total = CHECKOUT_RECOVERY_SCAN_BATCH + 50;
    const base = Date.now() - 2 * HOUR_MS;
    await t.run(async (ctx) => {
      for (let i = 0; i < total; i++) {
        await ctx.db.insert("users", {
          userId: `user_bulk_${i}`,
          email: `bulk${i}@example.com`,
          normalizedEmail: `bulk${i}@example.com`,
          firstSeenAt: base,
          lastSeenAt: base,
        });
        await ctx.db.insert("checkoutSessionEvents", {
          userId: `user_bulk_${i}`,
          productId: PRO_MONTHLY,
          anonymous: false,
          occurredAt: base + i * 1000,
        });
      }
    });
    const scan = () => t.mutation(internal.payments.checkoutRecoveryEmails.runCheckoutRecoveryScan, {});

    const first = await scan();
    expect(first).toMatchObject({ more: true, d1: { scheduled: CHECKOUT_RECOVERY_SCAN_BATCH } });
    // The first batch is all claimed now; the cursor moves past it.
    const second = await scan();
    expect(second).toMatchObject({ more: false, d1: { scheduled: 50 } });
    expect(await ledgerRows(t)).toHaveLength(total);
    expect((await scan()).d1).toEqual({ wouldSend: 0, scheduled: 0, skipped: {} });
  });

  test("D2: sent D1 rows past one batch are reached on the next tick", async () => {
    mockResend();
    const t = convexTest(schema, modules);
    const total = CHECKOUT_RECOVERY_SCAN_BATCH + 50;
    const sentBase = Date.now() - CHECKOUT_RECOVERY_D2_DELAY_MS - 2 * HOUR_MS;
    await t.run(async (ctx) => {
      for (let i = 0; i < total; i++) {
        await ctx.db.insert("users", {
          userId: `user_d2_${i}`,
          email: `d2bulk${i}@example.com`,
          normalizedEmail: `d2bulk${i}@example.com`,
          firstSeenAt: sentBase,
          lastSeenAt: sentBase,
        });
        await ctx.db.insert("checkoutRecoveryEmails", {
          userId: `user_d2_${i}`,
          step: "d1",
          episodeAt: sentBase - HOUR_MS + i * 1000,
          productId: PRO_MONTHLY,
          status: "sent",
          claimedAt: sentBase + i * 1000,
          sentAt: sentBase + i * 1000,
        });
      }
    });
    const scan = () => t.mutation(internal.payments.checkoutRecoveryEmails.runCheckoutRecoveryScan, {});

    expect(await scan()).toMatchObject({ more: true, d2: { scheduled: CHECKOUT_RECOVERY_SCAN_BATCH } });
    expect(await scan()).toMatchObject({ more: false, d2: { scheduled: 50 } });
    expect((await ledgerRows(t)).filter((row) => row.step === "d2")).toHaveLength(total);
  });

  test("with the switch on but no Resend key, nothing is claimed and the cursor does not move", async () => {
    vi.stubEnv("RESEND_API_KEY", undefined);
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    await seedAbandonedCheckout(t);

    expect(await runScan(t)).toMatchObject({ enabled: false, d1: { wouldSend: 1, scheduled: 0 } });
    expect(await ledgerRows(t)).toHaveLength(0);
    expect(await t.run(async (ctx) => ctx.db.query("counters").collect())).toHaveLength(0);

    // The key arrives before the next tick: the checkout is still mailed.
    vi.stubEnv("RESEND_API_KEY", "re_test");
    vi.setSystemTime(Date.now() + 15 * MINUTE_MS);
    await runScan(t);
    expect(resendSends(fetchMock)).toHaveLength(1);
  });

  test("a dry run does not move the cursor", async () => {
    vi.stubEnv(CHECKOUT_RECOVERY_FLAG, "true");
    const t = convexTest(schema, modules);
    await seedAbandonedCheckout(t);
    await runScan(t);
    await runScan(t);
    expect(await t.run(async (ctx) => ctx.db.query("counters").collect())).toHaveLength(0);
  });
});

describe("D2: the follow-up", () => {
  test.each([
    [null, "no_payment"],
    ["failed", "failed"],
    ["requires_customer_action", "authentication"],
    ["processing", "payment_processing"],
  ] as const)("monthly treatment with %s payment status", async (status, outcome) => {
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    const userId = "user_recover_2";
    await seedUser(t, { userId });
    await seedSession(t, { userId, occurredAt: T0 - HOUR_MS });
    await runScan(t);
    if (status) await seedPayment(t, status, { userId });
    vi.setSystemTime(T0 + CHECKOUT_RECOVERY_D2_DELAY_MS + MINUTE_MS);
    const preview = await t.query(internal.payments.checkoutRecoveryEmails.previewCheckoutRecovery, { lookbackHours: 72 });
    await runScan(t);
    await runScan(t);
    const sends = resendSends(fetchMock);
    if (status === "processing") {
      expect(preview.rows[0]?.d2).toBe("payment_processing");
      expect(sends).toHaveLength(1);
      return;
    }
    expect(sends).toHaveLength(2);
    const followUp = sends[1]!;
    expect(new URL(buttonHref(followUp.html)).searchParams.get("checkoutProduct")).toBe(PRO_MONTHLY);
    expect(followUp.subject).toContain("Pro Monthly");
    expect(followUp.text).toContain("$39.99 a month");
    expect(followUp.text?.includes("bank verification")).toBe(outcome === "authentication");
    expect(preview.rows[0]).toMatchObject({ d2Payment: outcome, d2Offer: "pro_monthly" });
    expect((await ledgerRows(t)).find(row => row.step === "d2")?.productId).toBe(PRO_MONTHLY);
  });

  test("D2 reports the selected plan's cancellation even if another plan failed later", async () => {
    mockResend();
    const t = convexTest(schema, modules);
    await seedUser(t);
    await seedSession(t, { occurredAt: T0 - HOUR_MS });
    await runScan(t);
    await seedPayment(t, "cancelled", { occurredAt: T0 });
    vi.setSystemTime(T0 + CHECKOUT_RECOVERY_D2_DELAY_MS + MINUTE_MS);
    await seedPayment(t, "failed", { planKey: "pro_annual", dodoPaymentId: "pay_annual" });
    const preview = await t.query(internal.payments.checkoutRecoveryEmails.previewCheckoutRecovery, { lookbackHours: 72 });
    expect(preview.rows[0]).toMatchObject({ d2: "would_send", d2Payment: "cancelled" });
  });

  test("a monthly treatment account retries a frozen annual email as annual", async () => {
    const fetchMock = mockResend();
    const logs = vi.spyOn(console, "log").mockImplementation(() => {});
    const t = convexTest(schema, modules);
    const userId = "user_recover_2";
    const episodeAt = T0 - HOUR_MS;
    await seedUser(t, { userId });
    await seedSession(t, { userId, occurredAt: episodeAt });
    await runScan(t);
    vi.setSystemTime(T0 + CHECKOUT_RECOVERY_D2_DELAY_MS + HOUR_MS);
    await t.run(async (ctx) => {
      await ctx.db.insert("checkoutRecoveryEmails", {
        userId, step: "d2", episodeAt, productId: PRO_ANNUAL, status: "claimed",
        claimedAt: Date.now() - CHECKOUT_RECOVERY_CLAIM_LEASE_MS - MINUTE_MS,
        payload: { to: EMAIL, subject: "Pro Annual", html: "<p>Annual</p>", text: "Annual", unsubscribeUrl: null },
      });
    });
    await runScan(t);
    expect(resendSends(fetchMock)[1]).toMatchObject({
      subject: "Pro Annual", idempotencyKey: `checkout-recovery/${userId}/d2/${episodeAt}`,
    });
    expect(logs).toHaveBeenCalledWith(expect.stringContaining('"planKey":"pro_annual"'));
  });

  test("annual control goes out once at 24 hours, then the episode stops", async () => {
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    const episodeAt = await sendD1ThenReachD2(t);

    const result = await runScan(t);
    expect(result).toMatchObject({ d2: { scheduled: 1 } });
    const sends = resendSends(fetchMock);
    expect(sends).toHaveLength(2);
    const d2 = sends[1]!;
    expect(d2.subject).toContain("Pro Annual");
    expect(d2.html).toContain("$239.00 a year");
    // 12 x 39.99 - 239.00
    expect(d2.html).toContain("$240.88 a year, against paying monthly");
    expect(d2.subject).toContain("$240.88 less than paying monthly");
    expect(new URL(buttonHref(d2.html)).searchParams.get("checkoutProduct")).toBe(PRO_ANNUAL);
    expect(readEngagementTags(d2.tags)).toEqual({ userId: USER_ID, kind: "checkout_recovery" });
    expect(d2.idempotencyKey).not.toBe(sends[0]!.idempotencyKey);

    await runScan(t);
    vi.setSystemTime(Date.now() + 6 * HOUR_MS);
    await runScan(t);
    vi.setSystemTime(episodeAt + 3 * DAY_MS);
    await runScan(t);
    expect(resendSends(fetchMock)).toHaveLength(2);
    expect((await ledgerRows(t)).map((row) => `${row.step}:${row.status}`).sort()).toEqual(["d1:sent", "d2:sent"]);
  });

  test("does not go out before 24 hours", async () => {
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    await seedAbandonedCheckout(t);
    await runScan(t);

    vi.setSystemTime(Date.now() + 22 * HOUR_MS);
    await runScan(t);
    expect(resendSends(fetchMock)).toHaveLength(1);
  });

  test("is not sent late: more than 48 hours after D1 there is no D2", async () => {
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    await seedAbandonedCheckout(t);
    await runScan(t);

    vi.setSystemTime(Date.now() + CHECKOUT_RECOVERY_D2_MAX_AGE_MS + MINUTE_MS);
    const result = await runScan(t);
    expect(resendSends(fetchMock)).toHaveLength(1);
    expect(result.d2).toMatchObject({ wouldSend: 0, scheduled: 0 });
  });

  test("a D1 that was claimed but never sent gets no D2", async () => {
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    await seedUser(t);
    const episodeAt = Date.now() - CHECKOUT_RECOVERY_D2_DELAY_MS - HOUR_MS;
    await seedSession(t, { occurredAt: episodeAt });
    await t.run(async (ctx) => {
      await ctx.db.insert("checkoutRecoveryEmails", {
        userId: USER_ID,
        step: "d1",
        episodeAt,
        productId: PRO_MONTHLY,
        status: "claimed",
        claimedAt: episodeAt + CHECKOUT_RECOVERY_D1_DELAY_MS,
      });
    });

    const result = await runScan(t);
    expect(resendSends(fetchMock)).toHaveLength(0);
    expect(result.d2).toEqual({ wouldSend: 0, scheduled: 0, skipped: {} });

    // Even handed straight to the decision, a claimed D1 is not a sent one.
    await t.run(async (ctx) => {
      await ctx.db.insert("checkoutRecoveryEmails", {
        userId: USER_ID,
        step: "d2",
        episodeAt,
        productId: PRO_ANNUAL,
        status: "claimed",
        claimedAt: Date.now(),
      });
    });
    expect(
      await t.query(internal.payments.checkoutRecoveryEmails.getCheckoutRecoveryContext, {
        userId: USER_ID,
        step: "d2",
        episodeAt,
      }),
    ).toEqual({ ok: false, reason: "no_d1" });
  });

  test("stays a day behind a D1 that went out late in the episode", async () => {
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    await seedUser(t);
    // First try while sending is off, so it gets no D1.
    vi.stubEnv(CHECKOUT_RECOVERY_FLAG, "true");
    const firstAt = Date.now() - 50 * MINUTE_MS;
    await seedSession(t, { occurredAt: firstAt });
    await runScan(t);
    // Second try 20 hours later, with sending on: D1 goes out now.
    vi.stubEnv(CHECKOUT_RECOVERY_FLAG, undefined);
    vi.setSystemTime(firstAt + 20 * HOUR_MS + 50 * MINUTE_MS);
    await seedSession(t, { occurredAt: firstAt + 20 * HOUR_MS });
    await runScan(t);
    expect(resendSends(fetchMock)).toHaveLength(1);
    const d1SentAt = Date.now();
    expect(await ledgerRows(t)).toMatchObject([{ step: "d1", episodeAt: firstAt, status: "sent" }]);

    // 24 hours after the first session is only about 3 hours after D1.
    vi.setSystemTime(firstAt + CHECKOUT_RECOVERY_D2_DELAY_MS + 30 * MINUTE_MS);
    await runScan(t);
    expect(resendSends(fetchMock)).toHaveLength(1);

    vi.setSystemTime(d1SentAt + CHECKOUT_RECOVERY_D2_DELAY_MS + MINUTE_MS);
    await runScan(t);
    expect(resendSends(fetchMock)).toHaveLength(2);
  });

  test("is skipped when the user paid after D1", async () => {
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    await sendD1ThenReachD2(t);
    await seedPayment(t, "succeeded", { occurredAt: Date.now() - 2 * HOUR_MS });

    const result = await runScan(t);
    expect(resendSends(fetchMock)).toHaveLength(1);
    expect(result.d2.skipped).toEqual({ paid: 1 });
  });

  test("is skipped when the user unsubscribed after D1", async () => {
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    await sendD1ThenReachD2(t);
    await t.mutation(internal.emailUnsubscribe.applyUnsubscribe, { userId: USER_ID, list: "marketing" });

    await runScan(t);
    expect(resendSends(fetchMock)).toHaveLength(1);
  });

  test.each(["launch", "last-day"] as const)(
    "is skipped when a Black Friday %s wave stamped the account in the previous 24 hours",
    async (send) => {
      const fetchMock = mockResend();
      const t = convexTest(schema, modules);
      await sendD1ThenReachD2(t);
      await t.run(async (ctx) => {
        const user = await ctx.db.query("users").withIndex("by_userId", (q) => q.eq("userId", USER_ID)).first();
        await ctx.db.patch(
          user!._id,
          send === "launch"
            ? { blackFridayLaunchWave: "w1", blackFridayLaunchWaveAssignedAt: Date.now() - 3 * HOUR_MS }
            : { blackFridayLastDayWave: "w1", blackFridayLastDayWaveAssignedAt: Date.now() - 3 * HOUR_MS },
        );
      });

      const result = await runScan(t);
      expect(resendSends(fetchMock)).toHaveLength(1);
      expect(result.d2.skipped).toEqual({ black_friday_recent: 1 });
    },
  );

  test("is skipped when the Black Friday stamp sits on the waitlist row for the same address", async () => {
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    await sendD1ThenReachD2(t);
    await t.run(async (ctx) => {
      await ctx.db.insert("registrations", {
        email: EMAIL,
        normalizedEmail: EMAIL,
        registeredAt: Date.now() - 40 * DAY_MS,
        blackFridayLaunchWave: "w1",
        blackFridayLaunchWaveAssignedAt: Date.now() - HOUR_MS,
      });
    });

    await runScan(t);
    expect(resendSends(fetchMock)).toHaveLength(1);
  });

  test("a Black Friday stamp older than 24 hours does not block it", async () => {
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    await sendD1ThenReachD2(t);
    await t.run(async (ctx) => {
      const user = await ctx.db.query("users").withIndex("by_userId", (q) => q.eq("userId", USER_ID)).first();
      await ctx.db.patch(user!._id, { blackFridayLaunchWave: "w1", blackFridayLaunchWaveAssignedAt: Date.now() - 25 * HOUR_MS });
    });

    await runScan(t);
    expect(resendSends(fetchMock)).toHaveLength(2);
  });

  test("is skipped when the stuck-payment email already followed up on this checkout", async () => {
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    await sendD1ThenReachD2(t);
    await seedPayment(t, "requires_customer_action", { occurredAt: Date.now() - 23 * HOUR_MS, dodoPaymentId: "pay_stuck" });
    await t.run(async (ctx) => {
      await ctx.db.insert("paymentReconciliationAttempts", {
        dodoPaymentId: "pay_stuck",
        userId: USER_ID,
        action: "customer_notified",
        observedStatus: "requires_customer_action",
        pendingOccurredAt: Date.now() - 23 * HOUR_MS,
        reconciledAt: Date.now() - 12 * HOUR_MS,
      });
    });

    const result = await runScan(t);
    expect(resendSends(fetchMock)).toHaveLength(1);
    expect(result.d2.skipped).toEqual({ stuck_payment_notified: 1 });
  });

  test("offers the plan from its own episode, not from a checkout started after it", async () => {
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    await seedAbandonedCheckout(t);
    const episodeAt = Date.now() - CHECKOUT_RECOVERY_D1_DELAY_MS - 5 * MINUTE_MS;
    await runScan(t);
    const d1SentAt = Date.now();
    // A different plan, tried after this episode's 24 hours.
    await seedSession(t, {
      occurredAt: episodeAt + CHECKOUT_RECOVERY_EPISODE_SPAN_MS + 10 * MINUTE_MS,
      productId: PRO_BUSINESS_MONTHLY,
    });

    vi.setSystemTime(d1SentAt + CHECKOUT_RECOVERY_D2_DELAY_MS + HOUR_MS);
    await runScan(t);
    const sends = resendSends(fetchMock);
    expect(sends).toHaveLength(2);
    expect(sends[1]!.subject).toContain("Pro Annual");
    expect(new URL(buttonHref(sends[1]!.html)).searchParams.get("checkoutProduct")).toBe(PRO_ANNUAL);
  });

  test("a buyer who chose the annual plan gets a plain follow-up for the same plan", async () => {
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    await seedUser(t);
    const episodeAt = Date.now() - 50 * MINUTE_MS;
    await seedSession(t, { occurredAt: episodeAt, productId: PRO_ANNUAL });
    await runScan(t);
    vi.setSystemTime(Date.now() + CHECKOUT_RECOVERY_D2_DELAY_MS + MINUTE_MS);
    await runScan(t);

    const sends = resendSends(fetchMock);
    expect(sends).toHaveLength(2);
    expect(sends[1]!.html).toContain("$239.00 a year");
    expect(sends[1]!.html).not.toContain("Saving");
    expect(sends[1]!.subject).not.toContain("less than paying monthly");
    expect(new URL(buttonHref(sends[1]!.html)).searchParams.get("checkoutProduct")).toBe(PRO_ANNUAL);
  });
});

describe("a claim its send never settled", () => {
  /** A D1 claim left open, as if the send died after the scan claimed it. */
  async function seedOpenClaim(t: T, claimedAgoMs: number, extra: { attemptAt?: number } = {}) {
    await seedUser(t);
    const episodeAt = Date.now() - claimedAgoMs - CHECKOUT_RECOVERY_D1_DELAY_MS;
    await seedSession(t, { occurredAt: episodeAt });
    await t.run(async (ctx) => {
      await ctx.db.insert("checkoutRecoveryEmails", {
        userId: USER_ID,
        step: "d1",
        episodeAt,
        productId: PRO_MONTHLY,
        status: "claimed",
        claimedAt: Date.now() - claimedAgoMs,
        ...extra,
      });
    });
    return episodeAt;
  }

  test("is sent after the lease, under the claim's idempotency key, and recorded", async () => {
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    const episodeAt = await seedOpenClaim(t, CHECKOUT_RECOVERY_CLAIM_LEASE_MS + MINUTE_MS);

    const result = await runScan(t);
    expect(result.retried).toBe(1);
    const sends = resendSends(fetchMock);
    expect(sends).toHaveLength(1);
    expect(sends[0]!.idempotencyKey).toBe(`checkout-recovery/${USER_ID}/d1/${episodeAt}`);
    expect(await ledgerRows(t)).toMatchObject([{ step: "d1", status: "sent", episodeAt }]);

    vi.setSystemTime(Date.now() + HOUR_MS);
    expect((await runScan(t)).retried).toBe(0);
    expect(resendSends(fetchMock)).toHaveLength(1);
  });

  test("is left alone while the lease is running", async () => {
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    await seedOpenClaim(t, CHECKOUT_RECOVERY_CLAIM_LEASE_MS - MINUTE_MS);

    expect((await runScan(t)).retried).toBe(0);
    expect(resendSends(fetchMock)).toHaveLength(0);
    expect(await ledgerRows(t)).toMatchObject([{ status: "claimed" }]);
  });

  test("waits a full lease after each attempt, and is never sent once it is too old", async () => {
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    // Claimed two hours ago, last attempted ten minutes ago.
    await seedOpenClaim(t, 2 * HOUR_MS, { attemptAt: Date.now() - 10 * MINUTE_MS });
    await seedUser(t, { userId: "user_old_claim", email: "oldclaim@example.com" });
    await t.run(async (ctx) => {
      await ctx.db.insert("checkoutRecoveryEmails", {
        userId: "user_old_claim",
        step: "d1",
        episodeAt: Date.now() - 10 * HOUR_MS,
        productId: PRO_MONTHLY,
        status: "claimed",
        claimedAt: Date.now() - CHECKOUT_RECOVERY_CLAIM_RETRY_MAX_AGE_MS - MINUTE_MS,
      });
    });

    expect((await runScan(t)).retried).toBe(0);
    expect(resendSends(fetchMock)).toHaveLength(0);

    vi.setSystemTime(Date.now() + CHECKOUT_RECOVERY_CLAIM_LEASE_MS);
    expect((await runScan(t)).retried).toBe(1);
    expect(resendSends(fetchMock).map((send) => send.to)).toEqual([[EMAIL]]);
  });

  test("past the retry window it is abandoned and its stored email is cleared", async () => {
    mockResend();
    const t = convexTest(schema, modules);
    await seedUser(t);
    await t.run(async (ctx) => {
      await ctx.db.insert("checkoutRecoveryEmails", {
        userId: USER_ID,
        step: "d1",
        episodeAt: Date.now() - 8 * HOUR_MS,
        productId: PRO_MONTHLY,
        status: "claimed",
        claimedAt: Date.now() - CHECKOUT_RECOVERY_CLAIM_RETRY_MAX_AGE_MS - MINUTE_MS,
        payload: { to: EMAIL, subject: "s", html: "<p>h</p>", text: "t", unsubscribeUrl: null },
      });
    });

    await runScan(t);
    const rows = await ledgerRows(t);
    expect(rows).toMatchObject([{ status: "abandoned" }]);
    expect(rows[0]!.payload).toBeUndefined();
  });

  test("its stored email is cleared past the retry window even with sending switched off", async () => {
    vi.stubEnv(CHECKOUT_RECOVERY_FLAG, "true");
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    await seedUser(t);
    const insertClaim = (userId: string, claimedAgoMs: number) =>
      t.run(async (ctx) => {
        await ctx.db.insert("checkoutRecoveryEmails", {
          userId,
          step: "d1",
          episodeAt: Date.now() - claimedAgoMs - HOUR_MS,
          productId: PRO_MONTHLY,
          status: "claimed",
          claimedAt: Date.now() - claimedAgoMs,
          payload: { to: EMAIL, subject: "s", html: "<p>h</p>", text: "t", unsubscribeUrl: null },
        });
      });
    await insertClaim("user_expired", CHECKOUT_RECOVERY_CLAIM_RETRY_MAX_AGE_MS + MINUTE_MS);
    await insertClaim("user_recent", HOUR_MS);

    expect((await runScan(t)).retried).toBe(0);
    expect(resendSends(fetchMock)).toHaveLength(0);
    const rows = await ledgerRows(t);
    const expired = rows.find((row) => row.userId === "user_expired")!;
    expect(expired.status).toBe("abandoned");
    expect(expired.payload).toBeUndefined();
    // Inside the window it is left as it was, unsent.
    expect(rows.find((row) => row.userId === "user_recent")).toMatchObject({ status: "claimed", payload: { to: EMAIL } });
  });

  test("abandoned rows, however many, take no place in the scan's read of live claims", async () => {
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    await t.run(async (ctx) => {
      // More abandoned rows than one batch, older and newer than the live ones.
      for (let i = 0; i < CHECKOUT_RECOVERY_SCAN_BATCH + 20; i++) {
        await ctx.db.insert("checkoutRecoveryEmails", {
          userId: `user_dead_${i}`,
          step: "d1",
          episodeAt: Date.now() - i * MINUTE_MS,
          productId: PRO_MONTHLY,
          status: "abandoned",
          claimedAt: i % 2 === 0 ? Date.now() - 30 * DAY_MS : Date.now() - MINUTE_MS,
        });
      }
      // An expired claim that still holds its email.
      await ctx.db.insert("checkoutRecoveryEmails", {
        userId: "user_expired",
        step: "d1",
        episodeAt: Date.now() - 9 * HOUR_MS,
        productId: PRO_MONTHLY,
        status: "claimed",
        claimedAt: Date.now() - CHECKOUT_RECOVERY_CLAIM_RETRY_MAX_AGE_MS - HOUR_MS,
        payload: { to: "expired@example.com", subject: "s", html: "<p>h</p>", text: "t", unsubscribeUrl: null },
      });
    });
    // A live claim past its lease.
    await seedOpenClaim(t, CHECKOUT_RECOVERY_CLAIM_LEASE_MS + MINUTE_MS);

    expect((await runScan(t)).retried).toBe(1);
    expect(resendSends(fetchMock)).toHaveLength(1);
    const expired = (await ledgerRows(t)).find((row) => row.userId === "user_expired")!;
    expect(expired.status).toBe("abandoned");
    expect(expired.payload).toBeUndefined();
  });

  test("is not retried while sending is off", async () => {
    vi.stubEnv(CHECKOUT_RECOVERY_FLAG, "true");
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    await seedOpenClaim(t, CHECKOUT_RECOVERY_CLAIM_LEASE_MS + MINUTE_MS);

    expect((await runScan(t)).retried).toBe(0);
    expect(resendSends(fetchMock)).toHaveLength(0);
    expect(await ledgerRows(t)).toMatchObject([{ status: "claimed" }]);
  });

  test("is dropped, not sent, when the buyer paid in the meantime", async () => {
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    await seedOpenClaim(t, CHECKOUT_RECOVERY_CLAIM_LEASE_MS + MINUTE_MS);
    await seedPayment(t, "succeeded", { occurredAt: Date.now() - 10 * MINUTE_MS });

    expect((await runScan(t)).retried).toBe(1);
    expect(resendSends(fetchMock)).toHaveLength(0);
    expect(await ledgerRows(t)).toHaveLength(0);
  });
});

describe("episode cap", () => {
  test("a new checkout inside 14 days gets nothing; one after 14 days starts a new episode", async () => {
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    const episodeAt = await sendD1ThenReachD2(t);
    await runScan(t);
    expect(resendSends(fetchMock)).toHaveLength(2);

    vi.setSystemTime(episodeAt + 5 * DAY_MS);
    await seedSession(t, { occurredAt: Date.now() - 50 * MINUTE_MS });
    const capped = await runScan(t);
    expect(resendSends(fetchMock)).toHaveLength(2);
    expect(capped.d1.skipped).toEqual({ episode_cap: 1 });

    // A try just inside the 14 days, then one just after: the new episode
    // starts at the later one.
    vi.setSystemTime(episodeAt + CHECKOUT_RECOVERY_EPISODE_CAP_MS + HOUR_MS);
    await seedSession(t, { occurredAt: episodeAt + CHECKOUT_RECOVERY_EPISODE_CAP_MS - HOUR_MS });
    const secondEpisodeAt = Date.now() - 50 * MINUTE_MS;
    await seedSession(t, { occurredAt: secondEpisodeAt });
    await runScan(t);
    expect(resendSends(fetchMock)).toHaveLength(3);
    const rows = await ledgerRows(t);
    expect(rows.filter((row) => row.step === "d1").map((row) => row.episodeAt).sort()).toEqual([episodeAt, secondEpisodeAt]);
  });
});

describe("kill switch", () => {
  test("on by default: with no switch set, the scan sends", async () => {
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    await seedAbandonedCheckout(t);
    expect(process.env[CHECKOUT_RECOVERY_FLAG]).toBeUndefined();

    expect(await runScan(t)).toMatchObject({ enabled: true, d1: { scheduled: 1 } });
    expect(resendSends(fetchMock)).toHaveLength(1);
  });

  test("switched off: the scan counts what it would send and writes nothing", async () => {
    vi.stubEnv(CHECKOUT_RECOVERY_FLAG, "true");
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    await seedAbandonedCheckout(t);

    const result = await runScan(t);
    expect(result).toMatchObject({ enabled: false, d1: { wouldSend: 1, scheduled: 0 } });
    expect(resendSends(fetchMock)).toHaveLength(0);
    expect(await ledgerRows(t)).toHaveLength(0);
  });

  test.each(["1", "TRUE", "yes", "false", ""])("only the exact value true switches sending off (%j)", async (value) => {
    vi.stubEnv(CHECKOUT_RECOVERY_FLAG, value);
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    await seedAbandonedCheckout(t);

    await runScan(t);
    expect(resendSends(fetchMock)).toHaveLength(1);
  });

  test("dry-run ticks do not use up the send: switching back on sends D1 exactly once", async () => {
    vi.stubEnv(CHECKOUT_RECOVERY_FLAG, "true");
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    await seedAbandonedCheckout(t);
    await runScan(t);
    await runScan(t);

    vi.stubEnv(CHECKOUT_RECOVERY_FLAG, undefined);
    await runScan(t);
    await runScan(t);
    expect(resendSends(fetchMock)).toHaveLength(1);
  });

  test("turned off after the scan claimed a send: the queued send does not go out", async () => {
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    await seedAbandonedCheckout(t);

    await t.mutation(internal.payments.checkoutRecoveryEmails.runCheckoutRecoveryScan, {});
    vi.stubEnv(CHECKOUT_RECOVERY_FLAG, "true");
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    expect(resendSends(fetchMock)).toHaveLength(0);
    expect(await ledgerRows(t)).toHaveLength(0);
  });

  test("the preview query reports the dry run without sending or writing", async () => {
    vi.stubEnv(CHECKOUT_RECOVERY_FLAG, "true");
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    // Due for D1 now.
    await seedAbandonedCheckout(t);
    // Started two days ago and never paid: D1 and D2 would both have gone.
    await seedUser(t, { userId: "user_old", email: "old@example.com" });
    await seedSession(t, { userId: "user_old", occurredAt: Date.now() - 2 * DAY_MS, productId: PRO_ANNUAL });
    // Paid: nothing.
    await seedUser(t, { userId: "user_paid", email: "paid@example.com" });
    await seedSession(t, { userId: "user_paid", occurredAt: Date.now() - 3 * HOUR_MS });
    await seedPayment(t, "succeeded", { userId: "user_paid", occurredAt: Date.now() - 2 * HOUR_MS, dodoPaymentId: "pay_paid" });

    const preview = await t.query(internal.payments.checkoutRecoveryEmails.previewCheckoutRecovery, { lookbackHours: 72 });
    expect(preview).toMatchObject({
      enabled: false,
      accounts: 3,
      d1: { wouldSend: 2, skipped: { paid: 1 } },
      d2Projected: { wouldSend: 1 },
      d2Due: { wouldSend: 0, waiting: 0, skipped: {} },
    });
    expect(preview.rows.find((row) => row.userId === "user_old")).toMatchObject({ d2: "would_send", d2Basis: "projected" });
    expect(preview.rows.find((row) => row.userId === USER_ID)).toMatchObject({ d1: "would_send", planKey: "pro_monthly" });
    expect(JSON.stringify(preview)).not.toContain("@");
    expect(resendSends(fetchMock)).toHaveLength(0);
    expect(await ledgerRows(t)).toHaveLength(0);
  });
});

describe("preview after sending is on", () => {
  test("an account whose D1 went reports what will happen to its D2", async () => {
    mockResend();
    const t = convexTest(schema, modules);
    const episodeAt = await sendD1ThenReachD2(t);

    const preview = () =>
      t.query(internal.payments.checkoutRecoveryEmails.previewCheckoutRecovery, { lookbackHours: 96 });

    const due = await preview();
    expect(due.d2Due).toEqual({ wouldSend: 1, waiting: 0, skipped: {} });
    expect(due.d2Projected).toEqual({ wouldSend: 0, skipped: {} });
    expect(due.rows).toMatchObject([
      { userId: USER_ID, d1: "already_handled", d2: "would_send", d2Basis: "sent_d1", episodeAt },
    ]);

    // A new checkout after the episode's 24 hours turns D1 into episode_cap;
    // the follow-up to the D1 that went out is still due.
    await seedSession(t, { occurredAt: Date.now() - 50 * MINUTE_MS });
    const capped = await preview();
    expect(capped.rows).toMatchObject([{ d1: "episode_cap", d2: "would_send", d2Basis: "sent_d1" }]);
    expect(capped.d2Due.wouldSend).toBe(1);

    await seedPayment(t, "succeeded", { occurredAt: Date.now() - HOUR_MS });
    expect((await preview()).d2Due).toEqual({ wouldSend: 0, waiting: 0, skipped: { paid: 1 } });
  });

  test("a D1 sent under 24 hours ago is waiting, and one sent over 48 hours ago is no longer reported", async () => {
    mockResend();
    const t = convexTest(schema, modules);
    await seedAbandonedCheckout(t);
    await runScan(t);
    const preview = () =>
      t.query(internal.payments.checkoutRecoveryEmails.previewCheckoutRecovery, { lookbackHours: 96 });

    vi.setSystemTime(Date.now() + 2 * HOUR_MS);
    const early = await preview();
    expect(early.d2Due).toEqual({ wouldSend: 0, waiting: 1, skipped: {} });
    expect(early.rows).toMatchObject([{ d2: "waiting", d2Basis: "sent_d1" }]);

    vi.setSystemTime(Date.now() + CHECKOUT_RECOVERY_D2_MAX_AGE_MS);
    const late = await preview();
    expect(late.d2Due).toEqual({ wouldSend: 0, waiting: 0, skipped: {} });
    expect(late.rows[0]!.d2).toBeUndefined();
  });
});

describe("email copy", () => {
  const proMonthly = { planName: "Pro Monthly", priceCents: 3999, period: "monthly" as const };
  const proAnnual = { planName: "Pro Annual", priceCents: 23900, period: "annual" as const };
  const ctaUrl = "https://www.worldmonitor.app/dashboard?checkoutProduct=pdt_x&utm_source=email";

  test("uses the WorldMonitor frame and escapes what it is given", () => {
    const { html } = buildCheckoutRecoveryEmail({
      step: "d1",
      chosen: { ...proMonthly, planName: "Pro <Monthly>" },
      offered: { ...proMonthly, planName: "Pro <Monthly>" },
      ctaUrl,
      unsubscribeUrl: "https://example.convex.site/email/unsubscribe?t=a&b=1",
    });
    expect(html).toMatch(/^<!DOCTYPE html>/);
    expect(html).toContain("WORLD MONITOR");
    expect(html).toContain(">Checkout</span>");
    expect(html).not.toMatch(/<style/i);
    expect(html).toContain("Pro &lt;Monthly&gt;");
    expect(html).not.toContain("Pro <Monthly>");
    expect(html).toContain('href="https://www.worldmonitor.app/dashboard?checkoutProduct=pdt_x&amp;utm_source=email"');
    expect(html).toContain('href="https://example.convex.site/email/unsubscribe?t=a&amp;b=1"');
    expect(html).toContain(">Finish checkout</a>");
  });

  test("without a signed unsubscribe link the footer still offers a way out", () => {
    const { html, text } = buildCheckoutRecoveryEmail({ step: "d1", chosen: proMonthly, offered: proMonthly, ctaUrl, unsubscribeUrl: null });
    expect(html).toContain("mailto:support@worldmonitor.app?subject=Unsubscribe");
    expect(text).toContain("support@worldmonitor.app");
  });

  test("D2 says it is the last email about this checkout", () => {
    const { html, text } = buildCheckoutRecoveryEmail({ step: "d2", chosen: proMonthly, offered: proAnnual, ctaUrl, unsubscribeUrl: null });
    expect(html).toContain("last email about this checkout");
    expect(text).toContain("last email about this checkout");
  });

  test("a running promotion shows the price the button charges and when it ends", () => {
    const { html, subject } = buildCheckoutRecoveryEmail({
      step: "d2",
      chosen: proMonthly,
      offered: { ...proAnnual, promo: { priceCents: 9560, endsAtMs: Date.UTC(2026, 11, 4, 23, 45, 0) } },
      ctaUrl,
      unsubscribeUrl: null,
    });
    expect(html).toContain("$95.60 for the first year, then $239.00 a year");
    expect(html).toContain("4 Dec 2026, 23:45 UTC");
    // 12 x 39.99 - 95.60
    expect(html).toContain("$384.28");
    expect(subject).toContain("$95.60");
  });

  test("the send prices an annual plan at the running promotion", async () => {
    // Inside the Black Friday 2026 window (shared/promo-campaign.ts).
    vi.setSystemTime(Date.UTC(2026, 11, 1, 10, 0, 0));
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    await seedUser(t);
    await seedSession(t, { occurredAt: Date.now() - 50 * MINUTE_MS, productId: PRO_ANNUAL });

    await runScan(t);
    const sends = resendSends(fetchMock);
    expect(sends).toHaveLength(1);
    expect(sends[0]!.html).toContain("$95.60 for the first year, then $239.00 a year");
  });

  test("authFailure D1 explains bank verification failed and suggests Apple Pay, Google Pay, or another card", () => {
    const auth = buildCheckoutRecoveryEmail({
      step: "d1",
      chosen: proMonthly,
      offered: proMonthly,
      ctaUrl,
      unsubscribeUrl: null,
      authFailure: true,
    });
    expect(auth.subject).toContain("bank verification");
    expect(auth.preheader).toContain("Apple Pay, Google Pay");
    expect(auth.html).toContain("bank or card issuer did not finish verifying");
    expect(auth.html).toContain("Apple Pay, Google Pay, or a different card");
    expect(auth.text).toContain("Apple Pay, Google Pay, or a different card");
    expect(auth.html).toContain(">Finish checkout</a>");

    const plain = buildCheckoutRecoveryEmail({
      step: "d1",
      chosen: proMonthly,
      offered: proMonthly,
      ctaUrl,
      unsubscribeUrl: null,
    });
    expect(plain.subject).toContain("not finished");
    expect(plain.html).not.toContain("Apple Pay");
    expect(plain.text).not.toContain("Apple Pay");
  });

  test("authFailure D2 includes the wallet fallback tip on both annual-upgrade and same-plan emails", () => {
    const annualOffer = buildCheckoutRecoveryEmail({
      step: "d2",
      chosen: proMonthly,
      offered: proAnnual,
      ctaUrl,
      unsubscribeUrl: null,
      authFailure: true,
    });
    expect(annualOffer.subject).toContain("Pro Annual");
    expect(annualOffer.html).toContain("did not clear bank verification");
    expect(annualOffer.html).toContain("Apple Pay, Google Pay, or a different card");
    expect(annualOffer.text).toContain("Apple Pay, Google Pay, or a different card");
    expect(annualOffer.html).toContain("last email about this checkout");

    const samePlan = buildCheckoutRecoveryEmail({
      step: "d2",
      chosen: proAnnual,
      offered: proAnnual,
      ctaUrl,
      unsubscribeUrl: null,
      authFailure: true,
    });
    expect(samePlan.preheader).toContain("Apple Pay, Google Pay");
    expect(samePlan.html).toContain("did not clear bank verification");
    expect(samePlan.html).toContain("Apple Pay, Google Pay, or a different card");
    expect(samePlan.text).toContain("Apple Pay, Google Pay, or a different card");
    expect(samePlan.html).toContain("last email about this checkout");
  });
});

describe("3DS authentication failure recovery", () => {
  test("classifies AUTHENTICATION_FAILURE, AUTHENTICATION_TIMEOUT, and requires_customer_action only", () => {
    expect(isAuthFailureErrorCode("AUTHENTICATION_FAILURE")).toBe(true);
    expect(isAuthFailureErrorCode(" authentication_timeout ")).toBe(true);
    expect(isAuthFailureErrorCode("CARD_DECLINED")).toBe(false);
    expect(isAuthFailureErrorCode("INSUFFICIENT_FUNDS")).toBe(false);
    expect(isAuthFailureErrorCode("")).toBe(false);
    expect(isAuthFailureErrorCode(null)).toBe(false);

    expect(isAuthFailurePayment({ status: "failed", rawPayload: { error_code: "AUTHENTICATION_FAILURE" } })).toBe(true);
    expect(isAuthFailurePayment({ status: "failed", rawPayload: { failure_code: "AUTHENTICATION_TIMEOUT" } })).toBe(true);
    expect(isAuthFailurePayment({ status: "requires_customer_action", rawPayload: {} })).toBe(true);
    expect(isAuthFailurePayment({ status: "failed", rawPayload: { error_code: "CARD_DECLINED" } })).toBe(false);
    expect(isAuthFailurePayment({ status: "failed", rawPayload: {} })).toBe(false);
    expect(isAuthFailurePayment({ status: "cancelled", rawPayload: { error_code: "AUTHENTICATION_FAILURE" } })).toBe(false);
    expect(isAuthFailurePayment(null)).toBe(false);
  });

  test("AUTHENTICATION_FAILURE sends 3DS wallet-fallback copy on both D1 and D2", async () => {
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    await seedAbandonedCheckout(t);
    await seedPayment(t, "failed", {
      occurredAt: Date.now() - 40 * MINUTE_MS,
      rawPayload: { error_code: "AUTHENTICATION_FAILURE" },
    });

    await runScan(t);
    const d1Sends = resendSends(fetchMock);
    expect(d1Sends).toHaveLength(1);
    expect(d1Sends[0]!.subject).toContain("bank verification");
    expect(d1Sends[0]!.html).toContain("Apple Pay, Google Pay, or a different card");
    expect(d1Sends[0]!.text).toContain("Apple Pay, Google Pay, or a different card");

    vi.setSystemTime(Date.now() + CHECKOUT_RECOVERY_D2_DELAY_MS + 10 * MINUTE_MS);
    await runScan(t);
    const allSends = resendSends(fetchMock);
    expect(allSends).toHaveLength(2);
    expect(allSends[1]!.subject).toContain("Pro Annual");
    expect(allSends[1]!.html).toContain("did not clear bank verification");
    expect(allSends[1]!.html).toContain("Apple Pay, Google Pay, or a different card");
    expect(allSends[1]!.text).toContain("Apple Pay, Google Pay, or a different card");
  });

  test("AUTHENTICATION_TIMEOUT sends 3DS wallet-fallback copy", async () => {
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    await seedAbandonedCheckout(t);
    await seedPayment(t, "failed", {
      occurredAt: Date.now() - 40 * MINUTE_MS,
      rawPayload: { error_code: "AUTHENTICATION_TIMEOUT" },
    });

    await runScan(t);
    const sends = resendSends(fetchMock);
    expect(sends).toHaveLength(1);
    expect(sends[0]!.subject).toContain("bank verification");
    expect(sends[0]!.html).toContain("Apple Pay, Google Pay, or a different card");
  });

  test("requires_customer_action sends 3DS wallet-fallback copy", async () => {
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    await seedAbandonedCheckout(t);
    await seedPayment(t, "requires_customer_action", {
      dodoPaymentId: "pay_3ds_pending",
      occurredAt: Date.now() - 44 * MINUTE_MS,
    });

    await runScan(t);
    const sends = resendSends(fetchMock);
    expect(sends).toHaveLength(1);
    expect(sends[0]!.subject).toContain("bank verification");
    expect(sends[0]!.html).toContain("Apple Pay, Google Pay, or a different card");
  });

  test("non-3DS declines keep standard recovery copy", async () => {
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    await seedAbandonedCheckout(t);
    await seedPayment(t, "failed", {
      occurredAt: Date.now() - 40 * MINUTE_MS,
      rawPayload: { error_code: "CARD_DECLINED" },
    });

    await runScan(t);
    const sends = resendSends(fetchMock);
    expect(sends).toHaveLength(1);
    expect(sends[0]!.subject).toContain("not finished");
    expect(sends[0]!.html).not.toContain("Apple Pay");
    expect(sends[0]!.text).not.toContain("bank verification");
  });

  test("AUTHENTICATION_FAILURE followed by a non-3DS decline uses standard copy", async () => {
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    await seedAbandonedCheckout(t);
    await seedPayment(t, "failed", {
      dodoPaymentId: "pay_auth_first",
      occurredAt: Date.now() - 42 * MINUTE_MS,
      rawPayload: { error_code: "AUTHENTICATION_FAILURE" },
    });
    await seedPayment(t, "failed", {
      dodoPaymentId: "pay_nsf_second",
      occurredAt: Date.now() - 38 * MINUTE_MS,
      rawPayload: { error_code: "INSUFFICIENT_FUNDS" },
    });

    await runScan(t);
    const sends = resendSends(fetchMock);
    expect(sends).toHaveLength(1);
    expect(sends[0]!.subject).toContain("not finished");
    expect(sends[0]!.html).not.toContain("Apple Pay");
  });

  test("CARD_DECLINED followed by AUTHENTICATION_FAILURE at the same timestamp uses 3DS copy", async () => {
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    await seedAbandonedCheckout(t);
    const tieAt = Date.now() - 40 * MINUTE_MS;
    await seedPayment(t, "failed", {
      dodoPaymentId: "pay_tie_1",
      occurredAt: tieAt,
      rawPayload: { error_code: "CARD_DECLINED" },
    });
    await seedPayment(t, "failed", {
      dodoPaymentId: "pay_tie_2",
      occurredAt: tieAt,
      rawPayload: { error_code: "AUTHENTICATION_FAILURE" },
    });

    await runScan(t);
    const sends = resendSends(fetchMock);
    expect(sends).toHaveLength(1);
    expect(sends[0]!.subject).toContain("bank verification");
    expect(sends[0]!.html).toContain("Apple Pay, Google Pay, or a different card");
  });

  test("an AUTHENTICATION_FAILURE from an earlier episode does not taint a new episode", async () => {
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    await seedAbandonedCheckout(t);
    await seedPayment(t, "failed", {
      dodoPaymentId: "pay_old_episode",
      occurredAt: Date.now() - 2 * DAY_MS,
      rawPayload: { error_code: "AUTHENTICATION_FAILURE" },
    });

    await runScan(t);
    const sends = resendSends(fetchMock);
    expect(sends).toHaveLength(1);
    expect(sends[0]!.subject).toContain("not finished");
    expect(sends[0]!.html).not.toContain("Apple Pay");
  });

  test("an AUTHENTICATION_FAILURE after the episode's 24-hour window does not alter D2 copy", async () => {
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    const episodeAt = await sendD1ThenReachD2(t);
    // Buyer starts a new checkout on another plan after the original 24h episode
    // and fails 3DS; quiet period passes before D2 scans.
    const laterAt = episodeAt + CHECKOUT_RECOVERY_EPISODE_SPAN_MS + 30 * MINUTE_MS;
    await seedSession(t, { occurredAt: laterAt, productId: PRO_BUSINESS_MONTHLY });
    await seedPayment(t, "failed", {
      dodoPaymentId: "pay_after_episode",
      occurredAt: laterAt + MINUTE_MS,
      planKey: "pro_business_monthly",
      rawPayload: { error_code: "AUTHENTICATION_FAILURE" },
    });
    vi.setSystemTime(laterAt + CHECKOUT_RECOVERY_D1_DELAY_MS + 10 * MINUTE_MS);

    await runScan(t);
    const sends = resendSends(fetchMock);
    expect(sends).toHaveLength(2);
    expect(sends[1]!.subject).toContain("Pro Annual");
    expect(sends[1]!.html).not.toContain("bank verification");
    expect(sends[1]!.html).not.toContain("Apple Pay");
  });

  test("an AUTHENTICATION_FAILURE on a different plan earlier in the same episode does not taint the newer chosen plan", async () => {
    const fetchMock = mockResend();
    const t = convexTest(schema, modules);
    await seedUser(t);
    await seedSession(t, { occurredAt: Date.now() - 3 * HOUR_MS, productId: PRO_MONTHLY });
    await seedPayment(t, "failed", {
      dodoPaymentId: "pay_monthly_3ds",
      occurredAt: Date.now() - 2 * HOUR_MS - 50 * MINUTE_MS,
      planKey: "pro_monthly",
      rawPayload: { error_code: "AUTHENTICATION_FAILURE" },
    });
    // Buyer switches to Pro Annual and leaves without submitting a charge.
    await seedSession(t, { occurredAt: Date.now() - 50 * MINUTE_MS, productId: PRO_ANNUAL });

    await runScan(t);
    const sends = resendSends(fetchMock);
    expect(sends).toHaveLength(1);
    expect(sends[0]!.subject).toContain("Pro Annual");
    expect(sends[0]!.subject).toContain("not finished");
    expect(sends[0]!.html).not.toContain("Apple Pay");
  });

  test("retrying a stored 3DS claim logs the stored authFailure variant even after a later non-3DS decline", async () => {
    let attempt = 0;
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      attempt += 1;
      if (attempt === 1) return new Response("upstream error", { status: 500 });
      return new Response(JSON.stringify({ id: "re_retry_ok" }), { status: 200 });
    });
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const t = convexTest(schema, modules);
      await seedAbandonedCheckout(t);
      await seedPayment(t, "failed", {
        dodoPaymentId: "pay_auth_initial",
        occurredAt: Date.now() - 40 * MINUTE_MS,
        rawPayload: { error_code: "AUTHENTICATION_FAILURE" },
      });

      // Attempt 1 stores the 3DS payload and fails with HTTP 500, leaving the claim open.
      await runScan(t);
      expect(resendSends(fetchMock)).toHaveLength(1);
      const afterFirst = await ledgerRows(t);
      expect(afterFirst).toHaveLength(1);
      expect(afterFirst[0]).toMatchObject({ status: "claimed" });
      expect(afterFirst[0]?.payload?.authFailure).toBe(true);

      // A later non-3DS decline flips live ready.authFailure to false,
      // while the stored claim payload still carries the 3DS copy.
      await seedPayment(t, "failed", {
        dodoPaymentId: "pay_decline_later",
        occurredAt: Date.now() + 5 * MINUTE_MS,
        rawPayload: { error_code: "CARD_DECLINED" },
      });

      vi.setSystemTime(Date.now() + CHECKOUT_RECOVERY_CLAIM_LEASE_MS + MINUTE_MS);
      await runScan(t);

      const sends = resendSends(fetchMock);
      expect(sends).toHaveLength(2);
      expect(sends[1]!.subject).toContain("bank verification");
      expect(sends[1]!.html).toContain("Apple Pay, Google Pay, or a different card");

      const sentLogs = logSpy.mock.calls
        .map((call) => {
          try {
            return JSON.parse(String(call[0])) as Record<string, unknown>;
          } catch {
            return null;
          }
        })
        .filter((entry): entry is Record<string, unknown> => entry?.event === "checkout_recovery_sent");
      expect(sentLogs).toHaveLength(1);
      expect(sentLogs[0]!.authFailure).toBe(true);
    } finally {
      logSpy.mockRestore();
    }
  });

  test("retrying a pre-PR stored claim without authFailure logs false even if live state is a 3DS failure", async () => {
    const fetchMock = mockResend();
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const t = convexTest(schema, modules);
      await seedAbandonedCheckout(t);
      const episodeAt = Date.now() - CHECKOUT_RECOVERY_D1_DELAY_MS - 5 * MINUTE_MS;
      await seedPayment(t, "failed", {
        dodoPaymentId: "pay_auth_live",
        occurredAt: Date.now() - 40 * MINUTE_MS,
        rawPayload: { error_code: "AUTHENTICATION_FAILURE" },
      });
      await t.run(async (ctx) => {
        await ctx.db.insert("checkoutRecoveryEmails", {
          userId: USER_ID,
          step: "d1",
          episodeAt,
          productId: PRO_MONTHLY,
          status: "claimed",
          claimedAt: Date.now() - CHECKOUT_RECOVERY_CLAIM_LEASE_MS - MINUTE_MS,
          payload: {
            to: EMAIL,
            subject: "Your Pro Monthly checkout is not finished",
            html: "<p>Legacy standard copy</p>",
            text: "Legacy standard copy",
            unsubscribeUrl: null,
          },
        });
      });

      await runScan(t);
      expect(resendSends(fetchMock)).toHaveLength(1);
      expect(resendSends(fetchMock)[0]!.subject).toBe("Your Pro Monthly checkout is not finished");

      const sentLogs = logSpy.mock.calls
        .map((call) => {
          try {
            return JSON.parse(String(call[0])) as Record<string, unknown>;
          } catch {
            return null;
          }
        })
        .filter((entry): entry is Record<string, unknown> => entry?.event === "checkout_recovery_sent");
      expect(sentLogs).toHaveLength(1);
      expect(sentLogs[0]!.authFailure).toBe(false);
    } finally {
      logSpy.mockRestore();
    }
  });
});

describe("shared plumbing", () => {
  test("Resend payloads carry tags only when given", () => {
    const base = { apiKey: "k", from: "a@b.c", to: "x@y.z", subject: "s", html: "<p>h</p>", purpose: "marketing" as const };
    expect("tags" in buildResendEmailPayload(base)).toBe(false);
    expect(buildResendEmailPayload({ ...base, tags: [{ name: "wm_kind", value: "checkout_recovery" }] }).tags).toEqual([
      { name: "wm_kind", value: "checkout_recovery" },
    ]);
  });

  test("click tracking accepts the checkout_recovery kind", () => {
    expect(readEngagementTags({ wm_uid: "user_1", wm_kind: "checkout_recovery" })).toEqual({
      userId: "user_1",
      kind: "checkout_recovery",
    });
  });
});

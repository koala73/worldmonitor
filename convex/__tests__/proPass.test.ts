import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import schema from "../schema";
import { internal } from "../_generated/api";
import { PRODUCT_CATALOG } from "../config/productCatalog";
import { signCheckoutLoginEmail, signUserId } from "../lib/identitySigning";
import { passCoverageForUser, passCoverageFromPayments } from "../payments/subscriptionHelpers";
import { formatAccessEndDateZh, passExpiryReminderEmail, passPurchaseEmail } from "../payments/passEmails";

const modules = import.meta.glob("../**/*.ts");

const DAY_MS = 86_400_000;
const USER_ID = "user_pass_buyer_001";
const CUSTOMER_ID = "cust_pass_001";

// Fake timers keep the purchase emails and the reminder in the scheduler
// queue, where the tests read them, instead of running after the test ends.
beforeEach(() => {
  vi.useFakeTimers({ now: Date.UTC(2026, 11, 4, 12) });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

type Row = Parameters<typeof passCoverageFromPayments>[0][number];

function charge(paymentId: string, paidAt: number, overrides: Partial<Row> = {}): Row {
  return {
    dodoPaymentId: paymentId,
    type: "charge",
    status: "succeeded",
    amount: 19900,
    planKey: "pro_pass_30d",
    rawPayload: {},
    occurredAt: paidAt,
    ...overrides,
  };
}

describe("passCoverageFromPayments", () => {
  const now = Date.UTC(2026, 11, 4);

  test("one pass covers 30 days of Pro Monthly from the payment", () => {
    expect(passCoverageFromPayments([charge("pay_1", now - DAY_MS)], now)).toEqual([
      { planKey: "pro_monthly", currentPeriodEnd: now + 29 * DAY_MS },
    ]);
  });

  test("a pass bought before the last one ends extends it instead of overlapping", () => {
    const rows = [charge("pay_1", now - 20 * DAY_MS), charge("pay_2", now - 5 * DAY_MS)];
    expect(passCoverageFromPayments(rows, now)[0]!.currentPeriodEnd).toBe(now + 40 * DAY_MS);
  });

  test("a pass bought after a gap starts from its own payment", () => {
    const rows = [charge("pay_1", now - 60 * DAY_MS), charge("pay_2", now - 2 * DAY_MS)];
    expect(passCoverageFromPayments(rows, now)[0]!.currentPeriodEnd).toBe(now + 28 * DAY_MS);
  });

  test("a payment delivered twice counts once", () => {
    const rows = [charge("pay_1", now - DAY_MS), charge("pay_1", now - DAY_MS + 5_000)];
    expect(passCoverageFromPayments(rows, now)[0]!.currentPeriodEnd).toBe(now + 29 * DAY_MS);
  });

  test("a full refund removes the pass, a partial refund keeps it", () => {
    const refund = (amount: number): Row => ({ ...charge("pay_1", now), type: "refund", amount });
    expect(passCoverageFromPayments([charge("pay_1", now - DAY_MS), refund(19900)], now)).toEqual([]);
    expect(passCoverageFromPayments([charge("pay_1", now - DAY_MS), refund(5000)], now)).toHaveLength(1);
  });

  test("the same refund delivered twice counts once", () => {
    const refund = (refundId: string): Row => ({ ...charge("pay_1", now), type: "refund", amount: 10000, rawPayload: { refund_id: refundId } });
    expect(passCoverageFromPayments([charge("pay_1", now - DAY_MS), refund("ref_1"), refund("ref_1")], now)).toHaveLength(1);
    expect(passCoverageFromPayments([charge("pay_1", now - DAY_MS), refund("ref_1"), refund("ref_2")], now)).toEqual([]);
  });

  test("a refund Dodo marks full removes the pass even with no amount", () => {
    const refund: Row = { ...charge("pay_1", now), type: "refund", amount: 0, rawPayload: { refund_id: "ref_1", is_partial: false, amount: null } };
    expect(passCoverageFromPayments([charge("pay_1", now - DAY_MS), refund], now)).toEqual([]);
  });

  test("an explicitly partial refund keeps the pass until refunds reach the full charge", () => {
    const refund = (refundId: string, amount: number): Row => ({ ...charge("pay_1", now), type: "refund", amount, rawPayload: { refund_id: refundId, is_partial: true } });
    expect(passCoverageFromPayments([charge("pay_1", now - DAY_MS), refund("ref_1", 19701)], now)).toHaveLength(1);
    expect(passCoverageFromPayments([charge("pay_1", now - DAY_MS), refund("ref_1", 19701), refund("ref_2", 199)], now)).toEqual([]);
  });

  test("a lost dispute removes the pass", () => {
    const rows = [charge("pay_1", now - DAY_MS), charge("pay_1", now, { status: "dispute_lost" })];
    expect(passCoverageFromPayments(rows, now)).toEqual([]);
  });

  test("an ended pass is not returned", () => {
    expect(passCoverageFromPayments([charge("pay_1", now - 31 * DAY_MS)], now)).toEqual([]);
  });

  test("the product in the cart identifies a pass when the plan metadata is missing", () => {
    const productId = PRODUCT_CATALOG.pro_pass_30d.dodoProductId!;
    const rows = [charge("pay_1", now - DAY_MS, { planKey: undefined, rawPayload: { product_cart: [{ product_id: productId, quantity: 1 }] } })];
    expect(passCoverageFromPayments(rows, now)).toHaveLength(1);
  });

  test("subscription charges and pending pass payments grant nothing", () => {
    const rows = [
      charge("pay_sub", now - DAY_MS, { planKey: "pro_monthly" }),
      charge("pay_pending", now - DAY_MS, { status: "processing" }),
      charge("pay_failed", now - DAY_MS, { status: "failed" }),
    ];
    expect(passCoverageFromPayments(rows, now)).toEqual([]);
  });
});

function passPayment(
  eventType: "payment.succeeded" | "refund.succeeded",
  overrides: Record<string, unknown> = {},
) {
  return {
    type: eventType,
    business_id: "biz_test",
    timestamp: new Date().toISOString(),
    data: {
      payload_type: eventType === "refund.succeeded" ? "Refund" : "Payment",
      payment_id: "pay_pass_001",
      subscription_id: null,
      total_amount: 19900,
      currency: "CNY",
      payment_method_type: "we_chat_pay",
      customer: { customer_id: CUSTOMER_ID, email: "buyer@example.com", name: "Buyer" },
      metadata: { wm_user_id: USER_ID, wm_plan_key: "pro_pass_30d" },
      ...overrides,
    },
  };
}

async function deliver(
  t: ReturnType<typeof convexTest>,
  webhookId: string,
  payload: ReturnType<typeof passPayment>,
  timestamp: number,
) {
  await t.mutation(internal.payments.webhookMutations.processWebhookEvent, {
    webhookId,
    eventType: payload.type,
    rawPayload: payload,
    timestamp,
  });
}

async function setup() {
  const t = convexTest(schema, modules);
  await t.run(async (ctx) => {
    await ctx.db.insert("customers", {
      userId: USER_ID,
      dodoCustomerId: CUSTOMER_ID,
      email: "buyer@example.com",
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
  });
  return t;
}

async function entitlement(t: ReturnType<typeof convexTest>) {
  return t.run((ctx) => ctx.db.query("entitlements")
    .withIndex("by_userId", (q) => q.eq("userId", USER_ID)).first());
}

describe("pass payment webhooks", () => {
  test("a succeeded pass payment grants 30 days of Pro Monthly with no subscription", async () => {
    const t = await setup();
    const paidAt = Date.now();
    await deliver(t, "wh_pass_1", passPayment("payment.succeeded"), paidAt);

    const row = await entitlement(t);
    expect(row?.planKey).toBe("pro_monthly");
    expect(await t.query(internal.entitlements.getEntitlementsByUserId, { userId: USER_ID }))
      .not.toHaveProperty("monthlySubscriptionUntil");
    expect(row?.features.tier).toBe(1);
    expect(row!.validUntil).toBe(paidAt + 30 * DAY_MS);
    expect(await t.run((ctx) => ctx.db.query("subscriptions").collect())).toHaveLength(0);
  });

  test("the purchase mails the admin and buyer once, and books the expiry reminder", async () => {
    const t = await setup();
    const paidAt = Date.now();
    await deliver(t, "wh_pass_1", passPayment("payment.succeeded"), paidAt);
    await deliver(t, "wh_pass_1_redelivery", passPayment("payment.succeeded"), paidAt + 1_000);

    const scheduled = await t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect());
    const names = scheduled.map((job) => job.name);
    expect(names.filter((name) => name.includes("sendPassPurchaseEmails"))).toHaveLength(1);
    const reminder = scheduled.find((job) => job.name.includes("sendPassExpiryReminder"));
    expect(reminder?.scheduledTime).toBe(paidAt + 27 * DAY_MS);
    expect((await entitlement(t))!.validUntil).toBe(paidAt + 30 * DAY_MS);
  });

  test("a full refund of the pass removes the access", async () => {
    const t = await setup();
    const paidAt = Date.now();
    await deliver(t, "wh_pass_1", passPayment("payment.succeeded"), paidAt);
    await deliver(t, "wh_pass_refund", passPayment("refund.succeeded", { refund_id: "ref_1" }), paidAt + DAY_MS);

    const row = await entitlement(t);
    expect(row?.planKey).toBe("free");
  });

  test("a refund with no metadata finds the buyer from the pass charge", async () => {
    // Production shape: the purchase resolves from signed checkout metadata,
    // no customers row exists (only subscription handlers write one), and the
    // refund payload carries no metadata.
    process.env.DODO_IDENTITY_SIGNING_SECRET = "pass-refund-signing-secret";
    try {
      const t = convexTest(schema, modules);
      const paidAt = Date.now();
      const signed = { wm_user_id: USER_ID, wm_user_id_sig: await signUserId(USER_ID), wm_plan_key: "pro_pass_30d" };
      await deliver(t, "wh_pass_1", passPayment("payment.succeeded", { metadata: signed }), paidAt);
      expect((await entitlement(t))?.planKey).toBe("pro_monthly");

      await deliver(t, "wh_pass_refund", passPayment("refund.succeeded", { refund_id: "ref_1", metadata: {} }), paidAt + DAY_MS);
      expect((await entitlement(t))?.planKey).toBe("free");
      expect(await t.run((ctx) => ctx.db.query("unattributedPaymentEvents").collect())).toHaveLength(0);
    } finally {
      delete process.env.DODO_IDENTITY_SIGNING_SECRET;
    }
  });

  for (const outcome of ["dispute.lost", "dispute.accepted", "dispute.expired"] as const) {
    test(`a ${outcome} chargeback removes the pass`, async () => {
      const t = await setup();
      const paidAt = Date.now();
      await deliver(t, "wh_pass_1", passPayment("payment.succeeded"), paidAt);
      expect((await entitlement(t))?.planKey).toBe("pro_monthly");
      await t.mutation(internal.payments.webhookMutations.processWebhookEvent, {
        webhookId: `wh_${outcome}`,
        eventType: outcome,
        rawPayload: { type: outcome, data: { ...passPayment("payment.succeeded").data, payload_type: "Dispute", dispute_id: "dsp_1" } },
        timestamp: paidAt + DAY_MS,
      });
      expect((await entitlement(t))?.planKey).toBe("free");
    });
  }

  test("a pass found only from the cart product still grants access", async () => {
    const t = await setup();
    const productId = PRODUCT_CATALOG.pro_pass_30d.dodoProductId!;
    await deliver(t, "wh_pass_cart", passPayment("payment.succeeded", {
      metadata: { wm_user_id: USER_ID },
      product_cart: [{ product_id: productId, quantity: 1 }],
    }), Date.now());
    expect((await entitlement(t))?.planKey).toBe("pro_monthly");
  });

  test("a sole pass schedules a coverage recheck at its end", async () => {
    const t = await setup();
    const paidAt = Date.now();
    await deliver(t, "wh_pass_1", passPayment("payment.succeeded"), paidAt);
    const row = await entitlement(t);
    expect(row?.coverageRecheckJobId).toBeDefined();
    const job = await t.run((ctx) => ctx.db.system.get(row!.coverageRecheckJobId!));
    expect(job?.scheduledTime).toBe(paidAt + 30 * DAY_MS);
  });

  test("the purchase email goes to the signed login email when it is newer than the users row", async () => {
    process.env.DODO_IDENTITY_SIGNING_SECRET = "pass-email-signing-secret";
    try {
      const t = await setup();
      const paidAt = Date.now();
      await t.run((ctx) => ctx.db.insert("users", {
        userId: USER_ID, email: "old@example.com", firstSeenAt: paidAt - 10 * DAY_MS, lastSeenAt: paidAt - 5 * DAY_MS,
      }));
      const metadata = {
        wm_user_id: USER_ID,
        wm_plan_key: "pro_pass_30d",
        wm_login_email: "new@example.com",
        wm_login_email_sig: await signCheckoutLoginEmail(USER_ID, "new@example.com", paidAt - 60_000),
      };
      await deliver(t, "wh_pass_1", passPayment("payment.succeeded", { metadata }), paidAt);
      const scheduled = await t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect());
      const purchase = scheduled.find((job) => job.name.includes("sendPassPurchaseEmails"));
      expect((purchase?.args[0] as { userEmail?: string }).userEmail).toBe("new@example.com");
      // The reminder must not fall back to the older users-row address.
      const reminder = scheduled.find((job) => job.name.includes("sendPassExpiryReminder"));
      const booked = reminder?.args[0] as { userEmail: string };
      expect(booked.userEmail).toBe("new@example.com");
      const state = await t.query(internal.payments.passEmails.passReminderState, {
        userId: USER_ID,
        grantsPlanKey: "pro_monthly",
        accessUntil: paidAt + 30 * DAY_MS,
        fallbackEmail: booked.userEmail,
      });
      expect(state).toEqual({ send: true, recipient: "new@example.com" });

      // A refund of a later stacked pass rebooks from the purchase's verified address too.
      await deliver(t, "wh_pass_2", passPayment("payment.succeeded", { payment_id: "pay_pass_002", metadata: { wm_user_id: USER_ID, wm_plan_key: "pro_pass_30d" } }), paidAt + DAY_MS);
      await deliver(t, "wh_pass_refund_2", passPayment("refund.succeeded", { payment_id: "pay_pass_002", refund_id: "ref_2", metadata: {} }), paidAt + 2 * DAY_MS);
      const rebooked = (await t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect()))
        .filter((job) => job.name.includes("sendPassExpiryReminder"))
        .map((job) => (job.args[0] as { userEmail: string }).userEmail);
      expect(rebooked.every((email) => email === "new@example.com")).toBe(true);
    } finally {
      delete process.env.DODO_IDENTITY_SIGNING_SECRET;
    }
  });

  test("a subscription payment is not mistaken for a pass", async () => {
    const t = await setup();
    await deliver(
      t,
      "wh_sub_payment",
      passPayment("payment.succeeded", {
        subscription_id: "sub_unrelated",
        metadata: { wm_user_id: USER_ID, wm_plan_key: "pro_monthly" },
      }),
      Date.now(),
    );
    expect(await entitlement(t)).toBeNull();
  });
});

describe("pass expiry reminder", () => {
  test("is skipped once another pass has moved the end date", async () => {
    const t = await setup();
    const paidAt = Date.now();
    await deliver(t, "wh_pass_1", passPayment("payment.succeeded"), paidAt);
    await deliver(t, "wh_pass_2", passPayment("payment.succeeded", { payment_id: "pay_pass_002" }), paidAt + DAY_MS);

    const first = await t.query(internal.payments.passEmails.passReminderState, {
      userId: USER_ID,
      grantsPlanKey: "pro_monthly",
      accessUntil: paidAt + 30 * DAY_MS,
    });
    const second = await t.query(internal.payments.passEmails.passReminderState, {
      userId: USER_ID,
      grantsPlanKey: "pro_monthly",
      accessUntil: paidAt + 60 * DAY_MS,
      fallbackEmail: "buyer@example.com",
    });
    expect(first.send).toBe(false);
    expect(second.send).toBe(true);
  });

  test("is sent to the address on the account when it is sent", async () => {
    const t = await setup();
    const paidAt = Date.now();
    await deliver(t, "wh_pass_1", passPayment("payment.succeeded"), paidAt);
    await t.run((ctx) => ctx.db.insert("users", {
      userId: USER_ID, email: "changed@example.com", firstSeenAt: paidAt, lastSeenAt: paidAt + DAY_MS,
    }));
    const state = await t.query(internal.payments.passEmails.passReminderState, {
      userId: USER_ID,
      grantsPlanKey: "pro_monthly",
      accessUntil: paidAt + 30 * DAY_MS,
    });
    expect(state).toEqual({ send: true, recipient: "changed@example.com" });
  });

  test("a settings write that leaves the email alone does not revive an older address", async () => {
    process.env.DODO_IDENTITY_SIGNING_SECRET = "pass-email-signing-secret";
    try {
      const t = await setup();
      const paidAt = Date.now();
      const userRowId = await t.run((ctx) => ctx.db.insert("users", {
        userId: USER_ID, email: "old@example.com", firstSeenAt: paidAt - 10 * DAY_MS,
        lastSeenAt: paidAt - 5 * DAY_MS, emailSeenAt: paidAt - 5 * DAY_MS,
      }));
      const metadata = {
        wm_user_id: USER_ID, wm_plan_key: "pro_pass_30d", wm_login_email: "new@example.com",
        wm_login_email_sig: await signCheckoutLoginEmail(USER_ID, "new@example.com", paidAt - 60_000),
      };
      await deliver(t, "wh_pass_1", passPayment("payment.succeeded", { metadata }), paidAt);
      // setBriefLanguage-style write: bumps lastSeenAt, email untouched.
      await t.run((ctx) => ctx.db.patch(userRowId, { briefLanguage: "zh", lastSeenAt: paidAt + DAY_MS }));
      const state = await t.query(internal.payments.passEmails.passReminderState, {
        userId: USER_ID, grantsPlanKey: "pro_monthly", accessUntil: paidAt + 30 * DAY_MS,
      });
      expect(state).toEqual({ send: true, recipient: "new@example.com" });
    } finally {
      delete process.env.DODO_IDENTITY_SIGNING_SECRET;
    }
  });

  test("with no login email the latest checkout address wins", async () => {
    const t = await setup();
    const paidAt = Date.now();
    const noLogin = { wm_user_id: USER_ID, wm_plan_key: "pro_pass_30d" };
    await deliver(t, "wh_pass_1", passPayment("payment.succeeded", { metadata: noLogin, customer: { customer_id: CUSTOMER_ID, email: "first@example.com", name: "B" } }), paidAt);
    await deliver(t, "wh_pass_2", passPayment("payment.succeeded", { payment_id: "pay_pass_002", metadata: noLogin, customer: { customer_id: CUSTOMER_ID, email: "second@example.com", name: "B" } }), paidAt + DAY_MS);
    const state = await t.query(internal.payments.passEmails.passReminderState, {
      userId: USER_ID, grantsPlanKey: "pro_monthly", accessUntil: paidAt + 60 * DAY_MS, fallbackEmail: "first@example.com",
    });
    expect(state).toEqual({ send: true, recipient: "second@example.com" });
  });

  test("a reminder booked before a later verified purchase sends to the later address", async () => {
    process.env.DODO_IDENTITY_SIGNING_SECRET = "pass-email-signing-secret";
    try {
      const t = await setup();
      const paidAt = Date.now();
      const signed = async (email: string, issuedAt: number) => ({
        wm_user_id: USER_ID, wm_plan_key: "pro_pass_30d", wm_login_email: email,
        wm_login_email_sig: await signCheckoutLoginEmail(USER_ID, email, issuedAt),
      });
      await deliver(t, "wh_pass_a", passPayment("payment.succeeded", { metadata: await signed("a@example.com", paidAt - 60_000) }), paidAt);
      await deliver(t, "wh_pass_b", passPayment("payment.succeeded", { payment_id: "pay_pass_002", metadata: await signed("b@example.com", paidAt + DAY_MS - 60_000) }), paidAt + DAY_MS);
      await deliver(t, "wh_refund_b", passPayment("refund.succeeded", { payment_id: "pay_pass_002", refund_id: "ref_b", metadata: {} }), paidAt + 2 * DAY_MS);
      // A's original job still carries a@example.com for the restored day-30 end.
      const state = await t.query(internal.payments.passEmails.passReminderState, {
        userId: USER_ID, grantsPlanKey: "pro_monthly", accessUntil: paidAt + 30 * DAY_MS, fallbackEmail: "a@example.com",
      });
      expect(state).toEqual({ send: true, recipient: "b@example.com" });
    } finally {
      delete process.env.DODO_IDENTITY_SIGNING_SECRET;
    }
  });

  test("a reminder booked by the previous deploy still runs", async () => {
    const t = await setup();
    // #11791 booked jobs with emailVerifiedAt; they must pass validation.
    // accessUntil matches no pass, so the job ends before any send.
    await expect(t.action(internal.payments.passEmails.sendPassExpiryReminder, {
      userId: USER_ID,
      userEmail: "buyer@example.com",
      emailVerifiedAt: Date.now(),
      grantsPlanKey: "pro_monthly",
      accessUntil: Date.now() + 30 * DAY_MS,
    } as never)).resolves.toBeNull();
  });

  test("a partial refund after the reminder went out does not send it again", async () => {
    vi.stubEnv("RESEND_API_KEY", "re_test");
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockImplementation(async () => new Response(JSON.stringify({ id: "email_1" }), { status: 200 }));
    try {
      const t = await setup();
      const paidAt = Date.now();
      const end = paidAt + 30 * DAY_MS;
      await deliver(t, "wh_pass_1", passPayment("payment.succeeded"), paidAt);
      const reminder = {
        userId: USER_ID, userEmail: "buyer@example.com", grantsPlanKey: "pro_monthly", accessUntil: end,
      };
      vi.setSystemTime(paidAt + 27 * DAY_MS);
      await t.action(internal.payments.passEmails.sendPassExpiryReminder, reminder);
      // Two days later, past Resend's 24-hour idempotency window, a partial
      // refund leaves the end where it was and books the reminder again.
      vi.setSystemTime(paidAt + 29 * DAY_MS);
      await deliver(
        t,
        "wh_pass_partial",
        passPayment("refund.succeeded", { refund_id: "ref_partial", is_partial: true, total_amount: 100 }),
        paidAt + 29 * DAY_MS,
      );
      expect((await entitlement(t))!.validUntil).toBe(end);
      await t.action(internal.payments.passEmails.sendPassExpiryReminder, reminder);

      const reminderSends = fetchMock.mock.calls.filter(([url, init]) =>
        String(url).includes("api.resend.com")
        && String(((init as RequestInit).headers as Record<string, string>)["Idempotency-Key"]).startsWith("pass-reminder/"));
      expect(reminderSends).toHaveLength(1);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  test("a reminder that finishes sending after the account is deleted records nothing", async () => {
    const t = await setup();
    // Deletion started while Resend was still answering the send.
    await t.run((ctx) => ctx.db.insert("accountDeletions", {
      userId: USER_ID, userIdHash: "hash", source: "self", status: "pending", step: "external",
      startedAt: Date.now(), updatedAt: Date.now(),
    }));
    await t.mutation(internal.payments.passEmails.recordPassReminderSent, {
      userId: USER_ID, accessUntil: Date.now() + 30 * DAY_MS,
    });
    expect(await t.run((ctx) => ctx.db.query("passReminderSends").collect())).toHaveLength(0);
  });

  test("refunding one of two stacked passes books a reminder for the new end", async () => {
    const t = await setup();
    const paidAt = Date.now();
    await deliver(t, "wh_pass_1", passPayment("payment.succeeded"), paidAt);
    await deliver(t, "wh_pass_2", passPayment("payment.succeeded", { payment_id: "pay_pass_002" }), paidAt + DAY_MS);
    // Refund the first pass: the second now runs from its own payment.
    await deliver(t, "wh_pass_refund", passPayment("refund.succeeded", { refund_id: "ref_1" }), paidAt + 2 * DAY_MS);

    const newEnd = paidAt + DAY_MS + 30 * DAY_MS;
    expect((await entitlement(t))!.validUntil).toBe(newEnd);
    const reminders = (await t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect()))
      .filter((job) => job.name.includes("sendPassExpiryReminder"));
    const rebooked = reminders.find((job) => (job.args[0] as { accessUntil: number }).accessUntil === newEnd);
    expect(rebooked?.scheduledTime).toBe(newEnd - 3 * DAY_MS);
    const state = await t.query(internal.payments.passEmails.passReminderState, {
      userId: USER_ID,
      grantsPlanKey: "pro_monthly",
      accessUntil: newEnd,
      fallbackEmail: "buyer@example.com",
    });
    expect(state.send).toBe(true);
  });
});

describe("pass coverage edge cases", () => {
  test("a Pro subscription that outlives the pass skips the reminder even when a higher tier ends first", async () => {
    const t = await setup();
    const paidAt = Date.now();
    await deliver(t, "wh_pass_1", passPayment("payment.succeeded"), paidAt);
    await t.run(async (ctx) => {
      for (const [id, planKey, end] of [
        ["sub_business", "pro_business_monthly", paidAt + 29 * DAY_MS],
        ["sub_pro", "pro_monthly", paidAt + 60 * DAY_MS],
      ] as const) {
        await ctx.db.insert("subscriptions", {
          userId: USER_ID,
          dodoSubscriptionId: id,
          dodoProductId: PRODUCT_CATALOG[planKey].dodoProductId!,
          planKey,
          status: "active",
          currentPeriodStart: paidAt,
          currentPeriodEnd: end,
          rawPayload: {},
          updatedAt: paidAt,
        });
      }
      await ctx.db.patch((await ctx.db.query("entitlements").withIndex("by_userId", (q) => q.eq("userId", USER_ID)).first())!._id, {
        planKey: "pro_business_monthly",
        validUntil: paidAt + 29 * DAY_MS,
      });
    });
    const state = await t.query(internal.payments.passEmails.passReminderState, {
      userId: USER_ID,
      grantsPlanKey: "pro_monthly",
      accessUntil: paidAt + 30 * DAY_MS,
    });
    expect(state.send).toBe(false);
  });

  test("passes bought long ago still count when a stack of them runs past today", async () => {
    const t = await setup();
    const now = Date.now();
    const start = now - 410 * DAY_MS;
    await t.run(async (ctx) => {
      for (let i = 0; i < 14; i++) {
        await ctx.db.insert("paymentEvents", {
          userId: USER_ID,
          dodoPaymentId: `pay_stack_${i}`,
          type: "charge",
          amount: 19900,
          currency: "CNY",
          status: "succeeded",
          planKey: "pro_pass_30d",
          rawPayload: {},
          occurredAt: start + i * 60_000,
        });
      }
    });
    const coverage = await t.run((ctx) => passCoverageForUser(ctx, USER_ID, now));
    expect(coverage).toEqual([{ planKey: "pro_monthly", currentPeriodEnd: start + 13 * 60_000 + 420 * DAY_MS - 13 * 60_000 }]);
  });

  test("a refund that pulls the end inside the reminder window books a reminder now", async () => {
    const t = await setup();
    const paidAt = Date.now();
    await deliver(t, "wh_pass_1", passPayment("payment.succeeded"), paidAt);
    await deliver(t, "wh_pass_2", passPayment("payment.succeeded", { payment_id: "pay_pass_002" }), paidAt + DAY_MS);
    vi.setSystemTime(paidAt + 28 * DAY_MS);
    await deliver(
      t,
      "wh_pass_refund_2",
      passPayment("refund.succeeded", { payment_id: "pay_pass_002", refund_id: "ref_2" }),
      paidAt + 28 * DAY_MS,
    );
    const reminder = (await t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect()))
      .find((job) => job.name.includes("sendPassExpiryReminder")
        && (job.args[0] as { accessUntil: number }).accessUntil === paidAt + 30 * DAY_MS
        && job.scheduledTime === paidAt + 28 * DAY_MS);
    expect(reminder).toBeDefined();
  });
});

describe("pass emails", () => {
  const end = Date.UTC(2027, 0, 3, 9);

  test("the confirmation names the end date in English and Chinese and says nothing renews", () => {
    const { subject, html } = passPurchaseEmail(end);
    expect(subject).toContain("3 January 2027");
    expect(subject).toContain("2027年1月3日");
    expect(html).toContain("not be charged again");
    expect(html).toContain("不会自动续费");
  });

  test("the reminder links to the pricing page", () => {
    expect(passExpiryReminderEmail(end).html).toContain("https://www.worldmonitor.app/pro#pricing");
  });

  test("the Chinese date uses the UTC day", () => {
    expect(formatAccessEndDateZh(Date.UTC(2026, 11, 31, 23, 30))).toBe("2026年12月31日");
  });
});

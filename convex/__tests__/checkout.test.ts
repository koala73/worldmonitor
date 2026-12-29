import { convexTest } from "convex-test";
import { expect, test, describe } from "vitest";
import schema from "../schema";
import { api, internal } from "../_generated/api";
import { LEGACY_PRODUCT_ALIASES, PRODUCT_CATALOG } from "../config/productCatalog";

const modules = import.meta.glob("../**/*.ts");

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const BASE_TIMESTAMP = new Date("2026-03-21T10:00:00Z").getTime();
const TEST_USER_ID = "user_checkout_test_001";
const TEST_CUSTOMER_ID = "cust_checkout_e2e";

/**
 * Helper to call the seedProductPlans mutation and return plans list.
 */
async function seedAndListPlans(t: ReturnType<typeof convexTest>) {
  await t.mutation(internal.payments.seedProductPlans.seedProductPlans, {});
  return t.query(api.payments.seedProductPlans.listProductPlans, {});
}

/**
 * Helper to seed a customer record that maps dodoCustomerId to userId.
 * This mirrors the production flow where checkout metadata or a prior
 * subscription.active event populates the customers table.
 */
async function seedCustomer(t: ReturnType<typeof convexTest>) {
  await t.run(async (ctx) => {
    await ctx.db.insert("customers", {
      userId: TEST_USER_ID,
      dodoCustomerId: TEST_CUSTOMER_ID,
      email: "test@example.com",
      createdAt: BASE_TIMESTAMP,
      updatedAt: BASE_TIMESTAMP,
    });
  });
}

/**
 * Helper to simulate a subscription webhook event.
 * The seeded customer mapping mirrors production renewals where Dodo
 * customer ownership can be resolved even when metadata is absent.
 */
async function simulateSubscriptionWebhook(
  t: ReturnType<typeof convexTest>,
  opts: {
    webhookId: string;
    subscriptionId: string;
    productId: string;
    customerId?: string;
    previousBillingDate?: string;
    nextBillingDate?: string;
    timestamp?: number;
  },
) {
  await t.mutation(
    internal.payments.webhookMutations.processWebhookEvent,
    {
      webhookId: opts.webhookId,
      eventType: "subscription.active",
      rawPayload: {
        type: "subscription.active",
        data: {
          subscription_id: opts.subscriptionId,
          product_id: opts.productId,
          customer: {
            customer_id: opts.customerId ?? TEST_CUSTOMER_ID,
          },
          previous_billing_date:
            opts.previousBillingDate ?? new Date().toISOString(),
          next_billing_date:
            opts.nextBillingDate ??
            new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
          metadata: {},
        },
      },
      timestamp: opts.timestamp ?? BASE_TIMESTAMP,
    },
  );
}

// ---------------------------------------------------------------------------
// E2E Contract Tests: Checkout -> Webhook -> Entitlements
// ---------------------------------------------------------------------------

describe("E2E checkout-to-entitlement contract", () => {
  const mappedProducts = [
    ...Object.values(PRODUCT_CATALOG)
      .filter((plan) => plan.dodoProductId)
      .map((plan) => [plan.dodoProductId!, plan.planKey]),
    ...Object.entries(LEGACY_PRODUCT_ALIASES),
  ];

  for (const seeded of [false, true]) {
    test.each(mappedProducts)(`maps %s to exact %s features (seeded=${seeded})`, async (productId, planKey) => {
      const t = convexTest(schema, modules);
      if (seeded) await seedAndListPlans(t);
      await seedCustomer(t);
      await simulateSubscriptionWebhook(t, {
        webhookId: "wh_product_matrix",
        subscriptionId: "sub_product_matrix",
        productId,
      });
      const entitlement = await t.query(internal.entitlements.getEntitlementsByUserId, {
        userId: TEST_USER_ID,
      });
      expect(entitlement.planKey).toBe(planKey);
      expect(entitlement.features).toEqual(PRODUCT_CATALOG[planKey].features);
    });
  }

  // An unknown product must never grant more than the lowest paid plan. The
  // event is still accepted (no webhook 500), the product ID is stored for the
  // operator repair, and the plan is pro_monthly, not Enterprise.
  test.each(["pdt_unmapped_investigation", "not-a-product-id"])(
    "a new subscription on unmapped %s gets the lowest paid plan, not Enterprise",
    async (productId) => {
      const t = convexTest(schema, modules);
      await seedAndListPlans(t);
      await seedCustomer(t);
      await simulateSubscriptionWebhook(t, {
        webhookId: "wh_unmapped",
        subscriptionId: "sub_unmapped",
        productId,
      });
      const entitlement = await t.query(internal.entitlements.getEntitlementsByUserId, {
        userId: TEST_USER_ID,
      });
      expect(entitlement.planKey).toBe("pro_monthly");
      expect(entitlement.features).toEqual(PRODUCT_CATALOG.pro_monthly.features);
      expect(entitlement.features.apiAccess).toBe(false);
      const sub = await t.run((ctx) => ctx.db.query("subscriptions")
        .withIndex("by_dodoSubscriptionId", (q) => q.eq("dodoSubscriptionId", "sub_unmapped")).unique());
      expect(sub?.planKey).toBe("pro_monthly");
      expect(sub?.dodoProductId).toBe(productId);
    },
  );

  test("an existing subscription moved to an unmapped product keeps its known plan", async () => {
    const t = convexTest(schema, modules);
    await seedAndListPlans(t);
    await seedCustomer(t);
    await simulateSubscriptionWebhook(t, {
      webhookId: "wh_known_first",
      subscriptionId: "sub_migrated",
      productId: PRODUCT_CATALOG.api_business.dodoProductId!,
    });
    await simulateSubscriptionWebhook(t, {
      webhookId: "wh_unknown_after",
      subscriptionId: "sub_migrated",
      productId: "pdt_operator_repriced",
      timestamp: BASE_TIMESTAMP + 1000,
    });
    const entitlement = await t.query(internal.entitlements.getEntitlementsByUserId, {
      userId: TEST_USER_ID,
    });
    expect(entitlement.planKey).toBe("api_business");
    const sub = await t.run((ctx) => ctx.db.query("subscriptions")
      .withIndex("by_dodoSubscriptionId", (q) => q.eq("dodoSubscriptionId", "sub_migrated")).unique());
    expect(sub?.planKey).toBe("api_business");
    expect(sub?.dodoProductId).toBe("pdt_operator_repriced");
  });

  test("a plan change to an unmapped product keeps the known plan", async () => {
    const t = convexTest(schema, modules);
    await seedAndListPlans(t);
    await seedCustomer(t);
    await simulateSubscriptionWebhook(t, {
      webhookId: "wh_plan_known",
      subscriptionId: "sub_plan_change",
      productId: PRODUCT_CATALOG.api_starter.dodoProductId!,
    });
    await t.mutation(internal.payments.webhookMutations.processWebhookEvent, {
      webhookId: "wh_plan_unknown",
      eventType: "subscription.plan_changed",
      rawPayload: {
        type: "subscription.plan_changed",
        data: {
          subscription_id: "sub_plan_change",
          product_id: "pdt_operator_repriced",
          customer: { customer_id: TEST_CUSTOMER_ID },
          metadata: {},
        },
      },
      timestamp: BASE_TIMESTAMP + 1000,
    });
    const entitlement = await t.query(internal.entitlements.getEntitlementsByUserId, {
      userId: TEST_USER_ID,
    });
    expect(entitlement.planKey).toBe("api_starter");
    const sub = await t.run((ctx) => ctx.db.query("subscriptions")
      .withIndex("by_dodoSubscriptionId", (q) => q.eq("dodoSubscriptionId", "sub_plan_change")).unique());
    expect(sub?.planKey).toBe("api_starter");
    expect(sub?.dodoProductId).toBe("pdt_operator_repriced");
  });

  test("repairSubscriptionsForProduct applies a mapping added after the webhook", async () => {
    const t = convexTest(schema, modules);
    await seedAndListPlans(t);
    await seedCustomer(t);
    await simulateSubscriptionWebhook(t, {
      webhookId: "wh_repair",
      subscriptionId: "sub_repair",
      productId: "pdt_mapped_later",
    });
    expect((await t.query(internal.entitlements.getEntitlementsByUserId, { userId: TEST_USER_ID })).planKey)
      .toBe("pro_monthly");

    // Still unmapped: the repair refuses and changes nothing.
    await expect(t.mutation(internal.payments.seedProductPlans.repairSubscriptionsForProduct, {
      dodoProductId: "pdt_mapped_later",
    })).rejects.toThrow(/still unmapped/);

    await t.run(async (ctx) => {
      await ctx.db.insert("productPlans", {
        dodoProductId: "pdt_mapped_later",
        planKey: "api_business",
        displayName: "API Business (repriced)",
        isActive: true,
      });
    });
    const result = await t.mutation(internal.payments.seedProductPlans.repairSubscriptionsForProduct, {
      dodoProductId: "pdt_mapped_later",
    });
    expect(result).toMatchObject({ planKey: "api_business", matched: 1, repaired: 1, isDone: true });
    const entitlement = await t.query(internal.entitlements.getEntitlementsByUserId, {
      userId: TEST_USER_ID,
    });
    expect(entitlement.planKey).toBe("api_business");
    expect(entitlement.features).toEqual(PRODUCT_CATALOG.api_business.features);

    // Idempotent.
    expect(await t.mutation(internal.payments.seedProductPlans.repairSubscriptionsForProduct, {
      dodoProductId: "pdt_mapped_later",
    })).toMatchObject({ planKey: "api_business", matched: 1, repaired: 0, isDone: true });
  });

  test("repairSubscriptionsForProduct pages through a large product with a cursor", async () => {
    const t = convexTest(schema, modules);
    await t.run(async (ctx) => {
      await ctx.db.insert("productPlans", {
        dodoProductId: "pdt_mapped_later",
        planKey: "api_starter",
        displayName: "API Starter (repriced)",
        isActive: true,
      });
      for (const n of [1, 2, 3]) {
        await ctx.db.insert("subscriptions", {
          userId: `user_page_${n}`,
          dodoSubscriptionId: `sub_page_${n}`,
          dodoProductId: "pdt_mapped_later",
          planKey: "pro_monthly",
          status: "active",
          currentPeriodStart: BASE_TIMESTAMP,
          currentPeriodEnd: BASE_TIMESTAMP + 30 * 24 * 60 * 60 * 1000,
          rawPayload: {},
          updatedAt: BASE_TIMESTAMP,
        });
      }
    });
    let cursor: string | null = null;
    let pages = 0;
    let repaired = 0;
    for (;;) {
      const page: { repaired: number; isDone: boolean; continueCursor: string } = await t.mutation(
        internal.payments.seedProductPlans.repairSubscriptionsForProduct,
        { dodoProductId: "pdt_mapped_later", cursor, numItems: 2 },
      );
      pages++;
      repaired += page.repaired;
      if (page.isDone) break;
      cursor = page.continueCursor;
    }
    expect(pages).toBe(2);
    expect(repaired).toBe(3);
    const plans = await t.run((ctx) => ctx.db.query("subscriptions").collect());
    expect(plans.map((row) => row.planKey)).toEqual(["api_starter", "api_starter", "api_starter"]);
  });

  test("repairSubscriptionsForProduct corrects a deleted account's row without recreating its entitlement", async () => {
    const t = convexTest(schema, modules);
    const tombstone = "deleted:hash_repair_case";
    await t.run(async (ctx) => {
      await ctx.db.insert("productPlans", {
        dodoProductId: "pdt_mapped_later",
        planKey: "api_business",
        displayName: "API Business (repriced)",
        isActive: true,
      });
      await ctx.db.insert("subscriptions", {
        userId: tombstone,
        dodoSubscriptionId: "sub_deleted_owner",
        dodoProductId: "pdt_mapped_later",
        planKey: "pro_monthly",
        status: "active",
        currentPeriodStart: BASE_TIMESTAMP,
        currentPeriodEnd: BASE_TIMESTAMP + 30 * 24 * 60 * 60 * 1000,
        rawPayload: {},
        updatedAt: BASE_TIMESTAMP,
      });
    });
    const result = await t.mutation(internal.payments.seedProductPlans.repairSubscriptionsForProduct, {
      dodoProductId: "pdt_mapped_later",
    });
    expect(result).toMatchObject({ planKey: "api_business", matched: 1, repaired: 1, isDone: true });
    const rows = await t.run(async (ctx) => ({
      sub: await ctx.db.query("subscriptions")
        .withIndex("by_dodoSubscriptionId", (q) => q.eq("dodoSubscriptionId", "sub_deleted_owner")).unique(),
      entitlement: await ctx.db.query("entitlements")
        .withIndex("by_userId", (q) => q.eq("userId", tombstone)).first(),
    }));
    expect(rows.sub?.planKey).toBe("api_business");
    expect(rows.entitlement).toBeNull();
  });

  test("product plans can be seeded and queried", async () => {
    const t = convexTest(schema, modules);

    const plans = await seedAndListPlans(t);

    // Should have at least 5 plans: pro_monthly, pro_annual, api_starter, api_business, enterprise
    expect(plans.length).toBeGreaterThanOrEqual(5);

    // Verify key plans exist
    const proMonthly = plans.find((p) => p.planKey === "pro_monthly");
    expect(proMonthly).toBeDefined();
    expect(proMonthly!.displayName).toBe("Pro Monthly");

    const proAnnual = plans.find((p) => p.planKey === "pro_annual");
    expect(proAnnual).toBeDefined();
    expect(proAnnual!.displayName).toBe("Pro Annual");

    const apiStarter = plans.find((p) => p.planKey === "api_starter");
    expect(apiStarter).toBeDefined();

    const apiBusiness = plans.find((p) => p.planKey === "api_business");
    expect(apiBusiness).toBeDefined();

    const enterprise = plans.find((p) => p.planKey === "enterprise");
    expect(enterprise).toBeDefined();
  });

  test("checkout -> subscription.active webhook -> entitlements granted for pro_monthly", async () => {
    const t = convexTest(schema, modules);

    // Step 1: Seed product plans + customer mapping
    const plans = await seedAndListPlans(t);
    await seedCustomer(t);
    const proMonthly = plans.find((p) => p.planKey === "pro_monthly");
    expect(proMonthly).toBeDefined();

    // Step 2: Simulate subscription.active webhook (with wm_user_id metadata)
    const futureDate = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
    await simulateSubscriptionWebhook(t, {
      webhookId: "wh_checkout_e2e_001",
      subscriptionId: "sub_checkout_e2e_001",
      productId: proMonthly!.dodoProductId,
      nextBillingDate: futureDate.toISOString(),
    });

    // Step 3: Query entitlements for the real user (not fallback)
    const entitlements = await t.query(
      internal.entitlements.getEntitlementsByUserId,
      { userId: TEST_USER_ID },
    );

    // Step 4: Assert pro_monthly entitlements
    expect(entitlements.planKey).toBe("pro_monthly");
    expect(entitlements.features.tier).toBe(1);
    expect(entitlements.features.apiAccess).toBe(false);
    expect(entitlements.features.maxDashboards).toBe(10);
  });

  test("checkout -> subscription.active webhook -> entitlements granted for api_starter", async () => {
    const t = convexTest(schema, modules);

    // Step 1: Seed product plans + customer mapping
    const plans = await seedAndListPlans(t);
    await seedCustomer(t);
    const apiStarter = plans.find((p) => p.planKey === "api_starter");
    expect(apiStarter).toBeDefined();

    // Step 2: Simulate subscription.active webhook
    const futureDate = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
    await simulateSubscriptionWebhook(t, {
      webhookId: "wh_checkout_e2e_002",
      subscriptionId: "sub_checkout_e2e_002",
      productId: apiStarter!.dodoProductId,
      nextBillingDate: futureDate.toISOString(),
    });

    // Step 3: Query entitlements
    const entitlements = await t.query(
      internal.entitlements.getEntitlementsByUserId,
      { userId: TEST_USER_ID },
    );

    // Step 4: Assert api_starter entitlements
    expect(entitlements.planKey).toBe("api_starter");
    expect(entitlements.features.tier).toBe(2);
    expect(entitlements.features.apiAccess).toBe(true);
    expect(entitlements.features.apiRateLimit).toBeGreaterThan(0);
    expect(entitlements.features.apiRateLimit).toBe(60);
    expect(entitlements.features.maxDashboards).toBe(25);
  });

  test("expired entitlements fall back to free tier", async () => {
    const t = convexTest(schema, modules);

    // Step 1: Seed product plans + customer mapping
    const plans = await seedAndListPlans(t);
    await seedCustomer(t);
    const proMonthly = plans.find((p) => p.planKey === "pro_monthly");
    expect(proMonthly).toBeDefined();

    // Step 2: Simulate webhook with billing dates both in the past (expired)
    const pastStart = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000); // 60 days ago
    const pastEnd = new Date(Date.now() - 1 * 24 * 60 * 60 * 1000); // 1 day ago

    await simulateSubscriptionWebhook(t, {
      webhookId: "wh_checkout_e2e_003",
      subscriptionId: "sub_checkout_e2e_003",
      productId: proMonthly!.dodoProductId,
      previousBillingDate: pastStart.toISOString(),
      nextBillingDate: pastEnd.toISOString(),
    });

    // Step 3: Query entitlements -- should return free tier (expired)
    const entitlements = await t.query(
      internal.entitlements.getEntitlementsByUserId,
      { userId: TEST_USER_ID },
    );

    // Step 4: Assert free tier defaults
    expect(entitlements.planKey).toBe("free");
    expect(entitlements.features.tier).toBe(0);
    expect(entitlements.features.apiAccess).toBe(false);
    expect(entitlements.validUntil).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// #4438 — pending-payment guard enforcement in the checkout action. The blocked
// path returns BEFORE any Dodo/signing call, so it is testable without a Dodo
// key. DODO_API_KEY / DODO_IDENTITY_SIGNING_SECRET are intentionally unset in
// the test env, so any path that reaches _createCheckoutSession rejects — which
// is exactly how we prove the bypass and different-tier paths got PAST the guard.
// ---------------------------------------------------------------------------

const NOW = Date.now();
const MIN_MS = 60 * 1000;

async function seedPendingPayment(
  t: ReturnType<typeof convexTest>,
  opts: { planKey: string; suffix: string; occurredAt?: number },
) {
  await t.run(async (ctx) => {
    await ctx.db.insert("paymentEvents", {
      userId: TEST_USER_ID,
      dodoPaymentId: `pay_pending_${opts.suffix}`,
      type: "charge",
      amount: 3999,
      currency: "USD",
      status: "requires_customer_action",
      planKey: opts.planKey,
      rawPayload: {},
      occurredAt: opts.occurredAt ?? NOW - 2 * MIN_MS,
    });
  });
}

describe("checkout action pending-payment enforcement (#4438)", () => {
  test("internalCreateCheckout returns a PAYMENT_IN_PROGRESS block for a recent pending same-tier payment", async () => {
    const t = convexTest(schema, modules);
    await seedPendingPayment(t, { planKey: "pro_monthly", suffix: "block" });

    const result = await t.action(
      internal.payments.checkout.internalCreateCheckout,
      {
        userId: TEST_USER_ID,
        productId: PRODUCT_CATALOG.pro_annual.dodoProductId!,
      },
    );

    expect(result).toMatchObject({
      blocked: true,
      code: "PAYMENT_IN_PROGRESS",
    });
  });

  test("subscription guard wins: an active same-tier subscription is returned before the pending guard fires", async () => {
    const t = convexTest(schema, modules);
    // Both a pending payment AND an active subscription in the Pro tier group.
    await seedPendingPayment(t, { planKey: "pro_monthly", suffix: "precedence" });
    await t.run(async (ctx) => {
      await ctx.db.insert("subscriptions", {
        userId: TEST_USER_ID,
        dodoSubscriptionId: "sub_precedence_001",
        dodoProductId: PRODUCT_CATALOG.pro_monthly.dodoProductId!,
        planKey: "pro_monthly",
        status: "active",
        currentPeriodStart: NOW - 5 * MIN_MS,
        currentPeriodEnd: NOW + 30 * 24 * 60 * MIN_MS,
        rawPayload: {},
        updatedAt: NOW,
      });
    });

    const result = await t.action(
      internal.payments.checkout.internalCreateCheckout,
      {
        userId: TEST_USER_ID,
        productId: PRODUCT_CATALOG.pro_annual.dodoProductId!,
      },
    );

    expect(result).toMatchObject({
      blocked: true,
      code: "ACTIVE_SUBSCRIPTION_EXISTS",
    });
  });

  test("bypassPendingGuard skips the pending block (reaches session creation)", async () => {
    const t = convexTest(schema, modules);
    await seedPendingPayment(t, { planKey: "pro_monthly", suffix: "bypass" });

    // With bypass, the guard is skipped; the action proceeds to session
    // creation, which rejects because Dodo/signing secrets are unset in tests.
    // The point is that it did NOT short-circuit with a PAYMENT_IN_PROGRESS block.
    await expect(
      t.action(internal.payments.checkout.internalCreateCheckout, {
        userId: TEST_USER_ID,
        productId: PRODUCT_CATALOG.pro_annual.dodoProductId!,
        bypassPendingGuard: true,
      }),
    ).rejects.toThrow();
  });

  test("a pending Pro payment does not block an API checkout (different tier group)", async () => {
    const t = convexTest(schema, modules);
    await seedPendingPayment(t, { planKey: "pro_monthly", suffix: "cross_tier" });

    // Different tier group → pending guard does not fire → proceeds to session
    // creation → rejects on the missing Dodo/signing secrets (never returns a block).
    await expect(
      t.action(internal.payments.checkout.internalCreateCheckout, {
        userId: TEST_USER_ID,
        productId: PRODUCT_CATALOG.api_starter.dodoProductId!,
      }),
    ).rejects.toThrow();
  });
});

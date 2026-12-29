/**
 * Checkout for the one-time Pro pass (pro_pass_30d). Dodo shows WeChat Pay
 * only when the session lists it, so the pass session must send the method
 * list and a subscription session must not. The pass is Pro access, so an
 * active Pro subscription blocks it like any second Pro checkout, and it is
 * never sold to an anonymous buyer.
 *
 * Mocks `../lib/dodo` as checkoutAcquisitionMetadata.test.ts does.
 */
import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { internal } from "../_generated/api";
import { PRODUCT_CATALOG, resolveProductToPlan } from "../config/productCatalog";
import { createDodoCheckoutSession } from "../lib/dodo";
import schema from "../schema";

vi.mock("../lib/dodo", () => ({
  CHECKOUT_PROVIDER_ATTEMPT_TIMEOUT_MS: 3_500,
  createDodoCheckoutSession: vi.fn(),
}));

const modules = import.meta.glob("../**/*.ts");
const PASS_PRODUCT_ID = PRODUCT_CATALOG.pro_pass_30d.dodoProductId!;
const USER_ID = "user_pass_checkout";

function capturedSession(): Record<string, unknown> {
  expect(createDodoCheckoutSession).toHaveBeenCalledTimes(1);
  return vi.mocked(createDodoCheckoutSession).mock.calls[0][0] as Record<string, unknown>;
}

beforeEach(() => {
  process.env.DODO_IDENTITY_SIGNING_SECRET = "pass-checkout-signing-secret";
  vi.mocked(createDodoCheckoutSession).mockResolvedValue({
    checkout_url: "https://checkout.example/session",
  });
});

afterEach(() => {
  vi.mocked(createDodoCheckoutSession).mockReset();
  vi.restoreAllMocks();
  delete process.env.DODO_IDENTITY_SIGNING_SECRET;
});

describe("pro pass checkout", () => {
  test("the pass product id resolves to the pass plan", () => {
    expect(PASS_PRODUCT_ID).toMatch(/^pdt_/);
    expect(resolveProductToPlan(PASS_PRODUCT_ID)).toBe("pro_pass_30d");
  });

  test("the pass session offers only WeChat Pay, bills in CNY and tags the pass plan", async () => {
    const t = convexTest(schema, modules);
    await t.action(internal.payments.checkout.internalCreateCheckout, {
      userId: USER_ID,
      productId: PASS_PRODUCT_ID,
    });
    const session = capturedSession();
    // WeChat only, billed in CNY: Dodo offers WeChat Pay only for USD or CNY
    // billing, so a buyer billed in AED would otherwise see no way to pay.
    expect(session.allowed_payment_method_types).toEqual(["we_chat_pay"]);
    expect(session.billing_currency).toBe("CNY");
    expect(session.product_cart).toEqual([{ product_id: PASS_PRODUCT_ID, quantity: 1 }]);
    expect(session.metadata).toMatchObject({ wm_user_id: USER_ID, wm_plan_key: "pro_pass_30d" });
  });

  test("a subscription session sends no payment method list or currency", async () => {
    const t = convexTest(schema, modules);
    await t.action(internal.payments.checkout.internalCreateCheckout, {
      userId: USER_ID,
      productId: PRODUCT_CATALOG.pro_monthly.dodoProductId!,
    });
    const session = capturedSession();
    expect(session.allowed_payment_method_types).toBeUndefined();
    expect(session.billing_currency).toBeUndefined();
  });

  test("an active Pro subscription blocks the pass", async () => {
    const t = convexTest(schema, modules);
    const now = Date.now();
    await t.run(async (ctx) => {
      await ctx.db.insert("subscriptions", {
        userId: USER_ID,
        dodoSubscriptionId: "sub_pass_block_001",
        dodoProductId: PRODUCT_CATALOG.pro_monthly.dodoProductId!,
        planKey: "pro_monthly",
        status: "active",
        currentPeriodStart: now - 60_000,
        currentPeriodEnd: now + 30 * 86_400_000,
        rawPayload: {},
        updatedAt: now,
      });
    });
    const result = await t.action(internal.payments.checkout.internalCreateCheckout, {
      userId: USER_ID,
      productId: PASS_PRODUCT_ID,
    });
    expect(result).toMatchObject({ blocked: true, code: "ACTIVE_SUBSCRIPTION_EXISTS" });
    expect(createDodoCheckoutSession).not.toHaveBeenCalled();
  });

  test("an anonymous buyer cannot buy the pass", async () => {
    const t = convexTest(schema, modules);
    await expect(
      t.action(internal.payments.checkout.internalCreateCheckout, {
        userId: "3f2b8c1e-9a4d-4e7b-8c2a-1d5e6f7a8b9c",
        productId: PASS_PRODUCT_ID,
      }),
    ).rejects.toThrow(/Sign in to buy this product/);
    expect(createDodoCheckoutSession).not.toHaveBeenCalled();
  });
});

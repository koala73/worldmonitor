import { convexTest } from "convex-test";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { internal } from "../_generated/api";
import { LEGACY_PRODUCT_ALIASES, PRODUCT_CATALOG } from "../config/productCatalog";
import { createDodoCheckoutSession } from "../lib/dodo";
import { getFeaturesForPlan } from "../lib/entitlements";
import schema from "../schema";

// Mock only the provider transport; checkout, guards and persistence are real.
vi.mock("../lib/dodo", () => ({
  CHECKOUT_PROVIDER_ATTEMPT_TIMEOUT_MS: 3_500,
  createDodoCheckoutSession: vi.fn(),
}));

const modules = import.meta.glob("../**/*.ts");
const buyer = { subject: "user_product_admission", tokenIdentifier: "clerk|user_product_admission" };
beforeEach(() => {
  vi.stubEnv("DODO_IDENTITY_SIGNING_SECRET", "synthetic-product-admission-secret");
});

afterEach(() => {
  vi.mocked(createDodoCheckoutSession).mockReset();
  vi.unstubAllEnvs();
});

const sellable = Object.values(PRODUCT_CATALOG).filter((p) => p.dodoProductId && p.currentForCheckout && p.selfServe);
const allowed = sellable.filter((p) => p.offerChannel === undefined);
const mcpOnly = sellable.filter((p) => p.offerChannel === "mcp");
const rejected = [
  ...Object.values(PRODUCT_CATALOG).filter((p) => p.dodoProductId && (!p.currentForCheckout || !p.selfServe)).map((p) => p.dodoProductId!),
  ...Object.keys(LEGACY_PRODUCT_ALIASES),
  "pdt_unmapped_investigation", "not-a-product-id", "pro_monthly", "", "constructor", "__proto__",
];

const invoke = (
  t: ReturnType<typeof convexTest>,
  productId: string,
  bypassPendingGuard = false,
  extra: { attributionSource?: string; checkoutChannel?: "mcp" } = {},
) => t.action(internal.payments.checkout.internalCreateCheckout, { userId: buyer.subject, productId, bypassPendingGuard, ...extra });

test("the catalog has an MCP-only plan to guard", () => {
  expect(mcpOnly.length).toBeGreaterThan(0);
});

test.each(mcpOnly)("rejects MCP-only $planKey without the MCP checkout channel", async (plan) => {
  const t = convexTest(schema, modules);
  // The MCP campaign marker alone is what a crafted web checkout can send.
  for (const attributionSource of [undefined, "web", "mcp-paid-funnel"]) {
    await expect(invoke(t, plan.dodoProductId!, false, { attributionSource })).rejects.toThrow("INVALID_CHECKOUT_PRODUCT");
  }
  expect(createDodoCheckoutSession).not.toHaveBeenCalled();
});

test.each(mcpOnly)("admits MCP-only $planKey from the MCP funnel and tags it", async (plan) => {
  const t = convexTest(schema, modules);
  vi.mocked(createDodoCheckoutSession).mockResolvedValue({ checkout_url: "https://checkout.example/session" });
  await expect(invoke(t, plan.dodoProductId!, false, { attributionSource: "mcp-paid-funnel", checkoutChannel: "mcp" })).resolves.toEqual({ checkout_url: "https://checkout.example/session" });
  const payload = vi.mocked(createDodoCheckoutSession).mock.calls[0][0];
  expect(payload.product_cart).toEqual([{ product_id: plan.dodoProductId, quantity: 1 }]);
  expect(payload.metadata?.wm_plan_key).toBe(plan.planKey);
  expect(payload.metadata?.wm_attribution).toBe("mcp-paid-funnel");
});

test.each(allowed)("admits $planKey", async (plan) => {
  const t = convexTest(schema, modules);
  vi.mocked(createDodoCheckoutSession).mockResolvedValue({ checkout_url: "https://checkout.example/session" });
  await expect(invoke(t, plan.dodoProductId!)).resolves.toEqual({ checkout_url: "https://checkout.example/session" });
  expect(createDodoCheckoutSession).toHaveBeenCalledTimes(1);
  const payload = vi.mocked(createDodoCheckoutSession).mock.calls[0][0];
  expect(payload.product_cart).toEqual([{ product_id: plan.dodoProductId, quantity: 1 }]);
  expect(payload.metadata?.wm_plan_key).toBe(plan.planKey);
});

test.each(rejected)("rejects %s before provider or storage effects", async (productId) => {
  const t = convexTest(schema, modules);
  for (const bypass of [false, true]) {
    await expect(invoke(t, productId, bypass)).rejects.toThrow("INVALID_CHECKOUT_PRODUCT");
  }
  expect(createDodoCheckoutSession).not.toHaveBeenCalled();
  for (const table of ["entitlements", "subscriptions", "users"] as const) {
    expect(await t.run((ctx) => ctx.db.query(table).collect())).toEqual([]);
  }
});

test("relay returns a non-retryable product rejection", async () => {
  vi.stubEnv("CONVEX_TENANT_RELAY_SECRET", "synthetic-relay-secret");
  const t = convexTest(schema, modules);
  const response = await t.fetch("/relay/create-checkout", {
    method: "POST",
    headers: { Authorization: "Bearer synthetic-relay-secret", "Content-Type": "application/json" },
    body: JSON.stringify({ userId: buyer.subject, productId: Object.keys(LEGACY_PRODUCT_ALIASES)[0] }),
  });
  expect(response.status).toBe(400);
  expect(await response.json()).toEqual({ error: "INVALID_CHECKOUT_PRODUCT" });
  expect(createDodoCheckoutSession).not.toHaveBeenCalled();
});

test.each([
  { clients: ["Connected via Claude"], direct: undefined, directName: undefined, channel: "mcp", expected: { wm_mcp_connected_client: "claude" } },
  { clients: ["Connected via Perplexity"], direct: undefined, directName: undefined, channel: "mcp", expected: { wm_mcp_connected_client: "perplexity" } },
  { clients: ["Connected via Hermes Agent"], direct: undefined, directName: undefined, isChatGpt: false, channel: "mcp", expected: { wm_mcp_connected_client: "other", wm_mcp_connected_client_name: "Hermes Agent" } },
  { clients: ["Connected via Claude", "Connected via ChatGPT"], direct: undefined, directName: undefined, channel: "mcp", expected: { wm_mcp_connected_client: "claude" } },
  { clients: ["Connected via Claude", "Connected via Cursor"], direct: undefined, directName: undefined, channel: "mcp", expected: {} },
  { clients: ["Connected via ChatGPT"], direct: undefined, directName: undefined, isChatGpt: true, channel: "mcp", expected: { wm_mcp_connected_client: "chatgpt" } },
  { clients: ["Connected via Unknown Client"], direct: undefined, directName: undefined, channel: "mcp", expected: {} },
  { clients: ["Connected via Claude"], direct: "cursor", directName: "Cursor", channel: "mcp", expected: { wm_mcp_client: "cursor" } },
  { clients: ["Connected via Claude"], direct: "perplexity", directName: "Perplexity", channel: "mcp", expected: { wm_mcp_client: "perplexity" } },
  { clients: ["Connected via Claude"], direct: "other", directName: "Hermes Agent", channel: "mcp", expected: { wm_mcp_client: "other", wm_mcp_client_name: "Hermes Agent" } },
  { clients: ["Connected via Claude"], direct: "other", directName: "Unknown Client", channel: "mcp", expected: { wm_mcp_client: "other" } },
  { clients: ["Connected via Claude"], direct: "cursor", directName: "Cursor", channel: undefined, expected: {} },
])("relay records MCP client evidence for $clients with source $direct ($directName) and channel $channel", async ({ clients, direct, directName, isChatGpt, channel, expected }) => {
  vi.stubEnv("CONVEX_TENANT_RELAY_SECRET", "synthetic-relay-secret");
  vi.mocked(createDodoCheckoutSession).mockResolvedValue({ checkout_url: "https://checkout.example/session" });
  const t = convexTest(schema, modules);
  await t.run(async (ctx) => {
    for (const name of clients) {
      await ctx.db.insert("mcpProTokens", {
        userId: buyer.subject,
        name,
        ...(isChatGpt !== undefined ? { isChatGpt } : {}),
        createdAt: Date.now(),
      });
    }
  });

  const response = await t.fetch("/relay/create-checkout", {
    method: "POST",
    headers: { Authorization: "Bearer synthetic-relay-secret", "Content-Type": "application/json" },
    body: JSON.stringify({
      userId: buyer.subject,
      productId: channel ? PRODUCT_CATALOG.pro_monthly_mcp.dodoProductId : PRODUCT_CATALOG.pro_monthly.dodoProductId,
      attributionSource: "mcp-upgrade-web",
      checkoutChannel: channel,
      mcpClientSource: direct,
      mcpClientName: directName,
    }),
  });
  expect(response.status).toBe(200);
  const metadata = vi.mocked(createDodoCheckoutSession).mock.calls[0][0].metadata ?? {};
  expect(Object.fromEntries(Object.entries(metadata).filter(([key]) => key.startsWith("wm_mcp_")))).toEqual(expected);
});

test("relay upgrades legacy Perplexity grant stored with clientSource=other to perplexity", async () => {
  vi.stubEnv("CONVEX_TENANT_RELAY_SECRET", "synthetic-relay-secret");
  vi.mocked(createDodoCheckoutSession).mockResolvedValue({ checkout_url: "https://checkout.example/session" });
  const t = convexTest(schema, modules);
  await t.run(async (ctx) => {
    await ctx.db.insert("mcpProTokens", {
      userId: buyer.subject,
      name: "Connected via Perplexity",
      clientSource: "other",
      isChatGpt: false,
      createdAt: Date.now(),
    });
  });

  const response = await t.fetch("/relay/create-checkout", {
    method: "POST",
    headers: { Authorization: "Bearer synthetic-relay-secret", "Content-Type": "application/json" },
    body: JSON.stringify({
      userId: buyer.subject,
      productId: PRODUCT_CATALOG.pro_monthly_mcp.dodoProductId,
      attributionSource: "mcp-upgrade-web",
      checkoutChannel: "mcp",
    }),
  });
  expect(response.status).toBe(200);
  const metadata = vi.mocked(createDodoCheckoutSession).mock.calls[0][0].metadata ?? {};
  expect(Object.fromEntries(Object.entries(metadata).filter(([key]) => key.startsWith("wm_mcp_")))).toEqual({
    wm_mcp_connected_client: "perplexity",
  });
});

test.each(["currentForCheckout", "selfServe"] as const)("requires %s independently", async (flag) => {
  const plan = PRODUCT_CATALOG.pro_monthly;
  const original = plan[flag];
  plan[flag] = false;
  try {
    const t = convexTest(schema, modules);
    await expect(t.action(internal.payments.checkout.internalCreateCheckout, {
      userId: buyer.subject,
      productId: plan.dodoProductId!,
    })).rejects.toThrow("INVALID_CHECKOUT_PRODUCT");
    expect(createDodoCheckoutSession).not.toHaveBeenCalled();
  } finally {
    plan[flag] = original;
  }
});

const PRO_MONTHLY_MCP_PRODUCT_ID = PRODUCT_CATALOG.pro_monthly_mcp!.dodoProductId!;
const DAY_MS = 24 * 60 * 60 * 1000;

test.each([
  ["active pro_business_monthly", "pro_business_monthly", "active"],
  ["active api_starter", "api_starter", "active"],
  ["on_hold api_business", "api_business", "on_hold"],
  ["cancelled-but-paid-through pro_monthly", "pro_monthly", "cancelled"],
] as const)(
  "blocks pro_monthly_mcp checkout for %s subscription across all plan families",
  async (_label, existingPlanKey, status) => {
    const t = convexTest(schema, modules);
    const now = Date.now();
    await t.run(async (ctx) => {
      await ctx.db.insert("subscriptions", {
        userId: buyer.subject,
        dodoSubscriptionId: `sub_${existingPlanKey}_${status}`,
        dodoProductId: PRODUCT_CATALOG[existingPlanKey]!.dodoProductId!,
        planKey: existingPlanKey,
        status,
        currentPeriodStart: now - DAY_MS,
        currentPeriodEnd: now + 14 * DAY_MS,
        rawPayload: {},
        updatedAt: now,
      });
    });

    const result = await invoke(t, PRO_MONTHLY_MCP_PRODUCT_ID, false, {
      checkoutChannel: "mcp",
      attributionSource: "mcp-upgrade-web",
    });

    expect(result).toMatchObject({
      blocked: true,
      code: "ACTIVE_SUBSCRIPTION_EXISTS",
      subscription: {
        planKey: existingPlanKey,
        status,
      },
    });
    expect(createDodoCheckoutSession).not.toHaveBeenCalled();
  },
);

test.each(["pro_pass_30d", "enterprise", "pro_monthly"] as const)(
  "blocks pro_monthly_mcp checkout for subscription-less active %s entitlement with subscription: null and hasBillingPortal: false",
  async (planKey) => {
    vi.stubEnv("CONVEX_TENANT_RELAY_SECRET", "synthetic-relay-secret");
    const t = convexTest(schema, modules);
    const now = Date.now();
    await t.run(async (ctx) => {
      await ctx.db.insert("entitlements", {
        userId: buyer.subject,
        planKey,
        features: getFeaturesForPlan(planKey),
        validUntil: now + 15 * DAY_MS,
        updatedAt: now,
      });
    });

    const response = await t.fetch("/relay/create-checkout", {
      method: "POST",
      headers: { Authorization: "Bearer synthetic-relay-secret", "Content-Type": "application/json" },
      body: JSON.stringify({
        userId: buyer.subject,
        productId: PRO_MONTHLY_MCP_PRODUCT_ID,
        checkoutChannel: "mcp",
        attributionSource: "mcp-upgrade-web",
      }),
    });

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      error: "ACTIVE_SUBSCRIPTION_EXISTS",
      subscription: null,
      entitlementPlanKey: planKey,
      hasBillingPortal: false,
    });
    expect(createDodoCheckoutSession).not.toHaveBeenCalled();
  },
);

test("blocks pro_monthly_mcp checkout for cross-family non-expired pending payment", async () => {
  const t = convexTest(schema, modules);
  const now = Date.now();
  await t.run(async (ctx) => {
    await ctx.db.insert("paymentEvents", {
      userId: buyer.subject,
      dodoPaymentId: "pay_pending_api_starter",
      type: "charge",
      amount: 19900,
      currency: "USD",
      status: "processing",
      planKey: "api_starter",
      rawPayload: {},
      occurredAt: now - 60_000,
    });
  });

  const result = await invoke(t, PRO_MONTHLY_MCP_PRODUCT_ID, false, {
    checkoutChannel: "mcp",
    attributionSource: "mcp-upgrade-web",
  });

  expect(result).toMatchObject({
    blocked: true,
    code: "PAYMENT_IN_PROGRESS",
    pendingPayment: {
      planKey: "api_starter",
    },
  });
  expect(createDodoCheckoutSession).not.toHaveBeenCalled();
});

test("allows pro_monthly_mcp checkout for confirmed-lapsed account with expired subscription and entitlement", async () => {
  const t = convexTest(schema, modules);
  const now = Date.now();
  await t.run(async (ctx) => {
    await ctx.db.insert("subscriptions", {
      userId: buyer.subject,
      dodoSubscriptionId: "sub_expired_pro",
      dodoProductId: PRODUCT_CATALOG.pro_monthly.dodoProductId!,
      planKey: "pro_monthly",
      status: "cancelled",
      currentPeriodStart: now - 40 * DAY_MS,
      currentPeriodEnd: now - 10 * DAY_MS,
      rawPayload: {},
      updatedAt: now - 10 * DAY_MS,
    });
    await ctx.db.insert("entitlements", {
      userId: buyer.subject,
      planKey: "pro_monthly",
      features: getFeaturesForPlan("pro_monthly"),
      validUntil: now - 10 * DAY_MS,
      updatedAt: now - 10 * DAY_MS,
    });
  });
  vi.mocked(createDodoCheckoutSession).mockResolvedValue({ checkout_url: "https://checkout.example/lapsed" });

  await expect(
    invoke(t, PRO_MONTHLY_MCP_PRODUCT_ID, false, {
      checkoutChannel: "mcp",
      attributionSource: "mcp-upgrade-web",
    }),
  ).resolves.toEqual({ checkout_url: "https://checkout.example/lapsed" });
});

test("relay /relay/create-checkout maps ACCOUNT_DELETION_IN_PROGRESS to HTTP 409", async () => {
  vi.stubEnv("CONVEX_TENANT_RELAY_SECRET", "synthetic-relay-secret");
  const t = convexTest(schema, modules);
  await t.run(async (ctx) => {
    await ctx.db.insert("accountDeletions", {
      userId: buyer.subject,
      userIdHash: "f".repeat(64),
      source: "self",
      status: "pending",
      step: "personal",
      dodoSubscriptionIds: [],
      cancelledDodoSubscriptionIds: [],
      startedAt: Date.now(),
      updatedAt: Date.now(),
    });
  });

  const response = await t.fetch("/relay/create-checkout", {
    method: "POST",
    headers: { Authorization: "Bearer synthetic-relay-secret", "Content-Type": "application/json" },
    body: JSON.stringify({
      userId: buyer.subject,
      productId: PRO_MONTHLY_MCP_PRODUCT_ID,
      checkoutChannel: "mcp",
    }),
  });

  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({
    error: "ACCOUNT_DELETION_IN_PROGRESS",
    message: expect.any(String),
  });
  expect(createDodoCheckoutSession).not.toHaveBeenCalled();
});

test("returns subscription block (not null hasBillingPortal:false) when user holds both active subscription and entitlement", async () => {
  const t = convexTest(schema, modules);
  const now = Date.now();
  await t.run(async (ctx) => {
    await ctx.db.insert("subscriptions", {
      userId: buyer.subject,
      dodoSubscriptionId: "sub_both_pro",
      dodoProductId: PRODUCT_CATALOG.pro_monthly.dodoProductId!,
      planKey: "pro_monthly",
      status: "active",
      currentPeriodStart: now - DAY_MS,
      currentPeriodEnd: now + 29 * DAY_MS,
      rawPayload: {},
      updatedAt: now,
    });
    await ctx.db.insert("entitlements", {
      userId: buyer.subject,
      planKey: "pro_monthly",
      features: getFeaturesForPlan("pro_monthly"),
      validUntil: now + 29 * DAY_MS,
      updatedAt: now,
    });
  });

  const result = await invoke(t, PRO_MONTHLY_MCP_PRODUCT_ID, false, {
    checkoutChannel: "mcp",
    attributionSource: "mcp-upgrade-web",
  });

  expect(result).toMatchObject({
    blocked: true,
    code: "ACTIVE_SUBSCRIPTION_EXISTS",
    subscription: { planKey: "pro_monthly", status: "active" },
  });
  expect("hasBillingPortal" in (result as Record<string, unknown>)).toBe(false);
  expect(createDodoCheckoutSession).not.toHaveBeenCalled();
});

test("admits pro_monthly_mcp checkout when account holds an active tier-0 free entitlement row", async () => {
  const t = convexTest(schema, modules);
  const now = Date.now();
  await t.run(async (ctx) => {
    await ctx.db.insert("entitlements", {
      userId: buyer.subject,
      planKey: "free",
      features: getFeaturesForPlan("free"),
      validUntil: now + 30 * DAY_MS,
      updatedAt: now,
    });
  });
  vi.mocked(createDodoCheckoutSession).mockResolvedValue({ checkout_url: "https://checkout.example/free-row" });

  await expect(
    invoke(t, PRO_MONTHLY_MCP_PRODUCT_ID, false, {
      checkoutChannel: "mcp",
      attributionSource: "mcp-upgrade-web",
    }),
  ).resolves.toEqual({ checkout_url: "https://checkout.example/free-row" });
});

test("subscription-less pro_pass_30d entitlement does not block non-MCP pro_monthly or api_starter checkout", async () => {
  const t = convexTest(schema, modules);
  const now = Date.now();
  await t.run(async (ctx) => {
    await ctx.db.insert("entitlements", {
      userId: buyer.subject,
      planKey: "pro_pass_30d",
      features: getFeaturesForPlan("pro_pass_30d"),
      validUntil: now + 15 * DAY_MS,
      updatedAt: now,
    });
  });
  vi.mocked(createDodoCheckoutSession).mockResolvedValue({ checkout_url: "https://checkout.example/regular" });

  for (const planKey of ["pro_monthly", "api_starter"] as const) {
    await expect(invoke(t, PRODUCT_CATALOG[planKey].dodoProductId!)).resolves.toEqual({
      checkout_url: "https://checkout.example/regular",
    });
  }
});

test("ignores bypassPendingGuard for pro_monthly_mcp when cross-family payment is pending, and admits once resolved", async () => {
  const t = convexTest(schema, modules);
  const now = Date.now();
  await t.run(async (ctx) => {
    await ctx.db.insert("paymentEvents", {
      userId: buyer.subject,
      dodoPaymentId: "pay_pending_cross_family",
      type: "charge",
      amount: 19900,
      currency: "USD",
      status: "processing",
      planKey: "api_starter",
      rawPayload: {},
      occurredAt: now - 60_000,
    });
  });

  const blocked = await invoke(t, PRO_MONTHLY_MCP_PRODUCT_ID, true, {
    checkoutChannel: "mcp",
    attributionSource: "mcp-upgrade-web",
  });
  expect(blocked).toMatchObject({
    blocked: true,
    code: "PAYMENT_IN_PROGRESS",
    pendingPayment: { planKey: "api_starter" },
  });
  expect(createDodoCheckoutSession).not.toHaveBeenCalled();

  await t.run(async (ctx) => {
    await ctx.db.insert("paymentEvents", {
      userId: buyer.subject,
      dodoPaymentId: "pay_pending_cross_family",
      type: "charge",
      amount: 19900,
      currency: "USD",
      status: "failed",
      planKey: "api_starter",
      rawPayload: {},
      occurredAt: now - 30_000,
    });
  });
  vi.mocked(createDodoCheckoutSession).mockResolvedValue({ checkout_url: "https://checkout.example/after-resolved" });

  await expect(
    invoke(t, PRO_MONTHLY_MCP_PRODUCT_ID, false, {
      checkoutChannel: "mcp",
      attributionSource: "mcp-upgrade-web",
    }),
  ).resolves.toEqual({ checkout_url: "https://checkout.example/after-resolved" });
});

test("rejects anonymous userId for pro_monthly_mcp checkout", async () => {
  const t = convexTest(schema, modules);
  await expect(
    t.action(internal.payments.checkout.internalCreateCheckout, {
      userId: "11111111-1111-4111-8111-111111111111",
      productId: PRO_MONTHLY_MCP_PRODUCT_ID,
      checkoutChannel: "mcp",
      attributionSource: "mcp-upgrade-web",
    }),
  ).rejects.toThrow("INVALID_CHECKOUT_PRODUCT");
  expect(createDodoCheckoutSession).not.toHaveBeenCalled();
});

import { convexTest } from "convex-test";
import { afterEach, describe, expect, test, vi } from "vitest";
import schema from "../schema";
import { internal } from "../_generated/api";
import { MCP_UPGRADE_WEB_ATTRIBUTION_SOURCE } from "../../shared/mcp-attribution";
import {
  adminCorporateExpansionHtml,
  adminNewSubscriptionHtml,
  extractCorporateDomainsForExpansion,
} from "../payments/subscriptionEmails";

const modules = import.meta.glob("../**/*.ts");

const PURCHASED_AT = new Date("2026-03-21T10:00:00Z").getTime();
const DAY_MS = 86_400_000;

type ResendSend = { to: string[]; subject: string; html: string };

afterEach(() => {
  delete process.env.RESEND_API_KEY;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function mockResend() {
  vi.useFakeTimers();
  process.env.RESEND_API_KEY = "re_test";
  const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}", { status: 200 }));
  return () => fetchMock.mock.calls
    .filter(([url]) => String(url) === "https://api.resend.com/emails")
    .map(([, init]) => JSON.parse(String((init as RequestInit).body)) as ResendSend);
}

async function seedPlan(t: ReturnType<typeof convexTest>) {
  await t.run(async (ctx) => {
    await ctx.db.insert("productPlans", {
      dodoProductId: "pdt_test_pro",
      planKey: "pro_monthly",
      displayName: "Pro Monthly",
      isActive: true,
    });
  });
}

async function activate(
  t: ReturnType<typeof convexTest>,
  data: Record<string, unknown>,
) {
  const userId = (data.metadata as { wm_user_id?: string } | undefined)?.wm_user_id ?? "user_buyer";
  const customer = data.customer as { customer_id?: string; email?: string } | undefined;
  const dodoCustomerId = customer?.customer_id ?? "cust_conv_001";
  const customerEmail = customer?.email ?? "buyer@example.com";
  await t.run(async (ctx) => {
    await ctx.db.insert("customers", {
      userId,
      dodoCustomerId,
      email: customerEmail,
      createdAt: PURCHASED_AT,
      updatedAt: PURCHASED_AT,
    });
  });
  await t.mutation(internal.payments.webhookMutations.processWebhookEvent, {
    webhookId: `wh_${Math.random().toString(36).slice(2)}`,
    eventType: "subscription.active",
    rawPayload: {
      type: "subscription.active",
      business_id: "biz_test",
      timestamp: new Date(PURCHASED_AT).toISOString(),
      data: {
        payload_type: "Subscription",
        subscription_id: "sub_conv_001",
        product_id: "pdt_test_pro",
        status: "active",
        customer: { customer_id: "cust_conv_001", email: "buyer@example.com", name: "Buyer" },
        previous_billing_date: "2026-03-21T00:00:00Z",
        next_billing_date: "2026-04-21T00:00:00Z",
        recurring_pre_tax_amount: 3999,
        currency: "USD",
        ...data,
      },
    },
    timestamp: PURCHASED_AT,
  });
}

const CONVERSION_LABELS = [
  "Source:",
  "Referrer:",
  "Landing Page:",
  "First Visit:",
  "MCP Funnel:",
  "MCP Client:",
  "Referral:",
  "Billing Country:",
  "Account First Seen:",
];

describe("admin new-subscription email: conversion context", () => {
  test("a fully attributed checkout reaches the admin email as one row per signal", async () => {
    const sends = mockResend();
    const t = convexTest(schema, modules);
    await seedPlan(t);
    await t.run(async (ctx) => {
      await ctx.db.insert("users", {
        userId: "user_buyer",
        email: "buyer@example.com",
        normalizedEmail: "buyer@example.com",
        firstSeenAt: PURCHASED_AT - 35 * DAY_MS,
        lastSeenAt: PURCHASED_AT,
      });
      await ctx.db.insert("users", {
        userId: "user_referrer",
        email: "referrer@example.com",
        normalizedEmail: "referrer@example.com",
        firstSeenAt: PURCHASED_AT - 200 * DAY_MS,
        lastSeenAt: PURCHASED_AT,
      });
      await ctx.db.insert("userReferralCodes", {
        userId: "user_referrer",
        code: "friend42",
        createdAt: PURCHASED_AT - 100 * DAY_MS,
      });
    });

    await activate(t, {
      metadata: {
        wm_user_id: "user_buyer",
        wm_acq_source: "twitter",
        wm_acq_medium: "social",
        wm_acq_campaign: "launch",
        wm_acq_referrer: "t.co",
        wm_acq_landing: "pricing",
        wm_acq_first_seen: "2026-03-11",
        wm_attribution: MCP_UPGRADE_WEB_ATTRIBUTION_SOURCE,
        wm_mcp_client: "claude",
        affonso_referral: "friend42",
      },
      billing: { country: "LB", city: "Beirut", street: "x", state: "x", zipcode: "x" },
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    const admin = sends().find((send) => send.subject.startsWith("[WM] New User Subscribed"));
    expect(admin?.to).toEqual(["elie@worldmonitor.app"]);
    const html = admin?.html ?? "";
    expect(html).toMatch(/Source:<\/td><td[^>]*>twitter \/ social \/ launch</);
    expect(html).toMatch(/Referrer:<\/td><td[^>]*>t\.co</);
    expect(html).toMatch(/Landing Page:<\/td><td[^>]*>pricing</);
    expect(html).toMatch(/First Visit:<\/td><td[^>]*>2026-03-11 \(10 days before purchase\) in this browser; the account is older</);
    expect(html).toMatch(new RegExp(`MCP Funnel:</td><td[^>]*>${MCP_UPGRADE_WEB_ATTRIBUTION_SOURCE}<`));
    expect(html).toMatch(/MCP Client:<\/td><td[^>]*>Claude</);
    expect(html).toMatch(/Referral:<\/td><td[^>]*>friend42 \(referrer@example\.com\)</);
    expect(html).toMatch(/Billing Country:<\/td><td[^>]*>LB</);
    expect(html).toMatch(/Account First Seen:<\/td><td[^>]*>2026-02-14 \(35 days before purchase\)</);
    expect(html).not.toContain("not captured");
  });

  test.each([
    { source: "perplexity", sourceName: undefined, connected: undefined, connectedName: undefined, expected: "Perplexity" },
    { source: undefined, sourceName: undefined, connected: "chatgpt", connectedName: undefined, expected: "ChatGPT (connected client)" },
    { source: undefined, sourceName: undefined, connected: "cursor", connectedName: undefined, expected: "Cursor (connected client)" },
    { source: "other", sourceName: "Hermes Agent", connected: undefined, connectedName: undefined, expected: "Hermes Agent" },
    { source: undefined, sourceName: undefined, connected: "other", connectedName: "Muse", expected: "Muse (connected client)" },
    { source: "other", sourceName: "Unknown Client", connected: undefined, connectedName: undefined, expected: "Other MCP client" },
    { source: "other", sourceName: undefined, connected: undefined, connectedName: undefined, expected: "Other MCP client" },
    { source: "<malformed>", sourceName: undefined, connected: undefined, connectedName: undefined, expected: "not captured" },
    { source: undefined, sourceName: undefined, connected: undefined, connectedName: undefined, expected: "not captured" },
  ])("shows MCP client evidence as $expected", async ({ source, sourceName, connected, connectedName, expected }) => {
    const sends = mockResend();
    const t = convexTest(schema, modules);
    await seedPlan(t);
    await activate(t, {
      metadata: {
        wm_user_id: "user_buyer",
        wm_attribution: MCP_UPGRADE_WEB_ATTRIBUTION_SOURCE,
        ...(source ? { wm_mcp_client: source } : {}),
        ...(sourceName ? { wm_mcp_client_name: sourceName } : {}),
        ...(connected ? { wm_mcp_connected_client: connected } : {}),
        ...(connectedName ? { wm_mcp_connected_client_name: connectedName } : {}),
      },
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    const html = sends().find((send) => send.subject.startsWith("[WM] New User Subscribed"))?.html;
    expect(html?.match(/MCP Client:<\/td><td[^>]*>([^<]+)</)?.[1]).toBe(expected);
  });

  test("the customer welcome email carries none of the conversion rows", async () => {
    const sends = mockResend();
    const t = convexTest(schema, modules);
    await seedPlan(t);

    await activate(t, {
      metadata: {
        wm_user_id: "user_buyer",
        wm_acq_source: "twitter",
        wm_acq_referrer: "t.co",
        wm_attribution: MCP_UPGRADE_WEB_ATTRIBUTION_SOURCE,
        wm_mcp_client: "claude",
        affonso_referral: "friend42",
      },
      billing: { country: "LB" },
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    const all = sends();
    const welcome = all.find((send) => send.subject.startsWith("Welcome to World Monitor"));
    expect(welcome?.to).toEqual(["buyer@example.com"]);
    for (const label of CONVERSION_LABELS) expect(welcome?.html).not.toContain(label);
    expect(welcome?.html).not.toContain("friend42");
    expect(welcome?.html).not.toContain("t.co");
    expect(all.find((send) => send.subject.startsWith("[WM] New User Subscribed"))?.html).toContain("friend42");
  });

  test("a checkout with no acquisition, MCP or referral metadata says so", async () => {
    const sends = mockResend();
    const t = convexTest(schema, modules);
    await seedPlan(t);

    await activate(t, { metadata: { wm_user_id: "user_buyer" } });
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    const html = sends().find((send) => send.subject.startsWith("[WM] New User Subscribed"))?.html ?? "";
    expect(html).toMatch(/Source:<\/td><td[^>]*>not captured</);
    expect(html).not.toContain("Referrer:");
    expect(html).not.toContain("Billing Country:");
  });

  test("the exact landing path from the checkout metadata reaches the admin email", async () => {
    const sends = mockResend();
    const t = convexTest(schema, modules);
    await seedPlan(t);

    await activate(t, {
      metadata: {
        wm_user_id: "user_buyer",
        wm_acq_referrer: "chatgpt.com",
        wm_acq_landing: "countries",
        wm_acq_path: "/countries/iran/",
      },
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    const html = sends().find((send) => send.subject.startsWith("[WM] New User Subscribed"))?.html ?? "";
    expect(html).toMatch(/Landing Page:<\/td><td[^>]*>\/countries\/iran\/ \(countries\)</);
  });

  test("a crafted landing path in the checkout metadata never reaches the admin email", async () => {
    const sends = mockResend();
    const t = convexTest(schema, modules);
    await seedPlan(t);

    await activate(t, {
      metadata: {
        wm_user_id: "user_buyer",
        wm_acq_landing: "countries",
        wm_acq_path: "/countries/<img src=x>/",
      },
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    const html = sends().find((send) => send.subject.startsWith("[WM] New User Subscribed"))?.html ?? "";
    expect(html).toMatch(/Landing Page:<\/td><td[^>]*>countries</);
    expect(html).not.toContain("img");
  });
});

describe("adminNewSubscriptionHtml", () => {
  const base = {
    userEmail: "buyer@example.com",
    planKey: "pro_monthly",
    userId: "user_buyer",
  };

  test("a direct visit is a captured source, not a missing one", () => {
    const html = adminNewSubscriptionHtml({
      ...base,
      conversion: { purchasedAt: PURCHASED_AT, acquisition: { referrer: "direct", firstSeen: "2026-03-21" } },
    });
    expect(html).toMatch(/Referrer:<\/td><td[^>]*>direct</);
    expect(html).toMatch(/First Visit:<\/td><td[^>]*>2026-03-21 \(same day as purchase\)</);
    expect(html).not.toContain("not captured");
  });

  test("a tagged link with no referrer header does not read as a direct visit", () => {
    const html = adminNewSubscriptionHtml({
      ...base,
      conversion: {
        purchasedAt: PURCHASED_AT,
        acquisition: { source: "chatgpt-com", referrer: "direct", landing: "dashboard", firstSeen: "2026-03-20" },
      },
    });
    expect(html).toMatch(/Source:<\/td><td[^>]*>ChatGPT \(chatgpt-com\)</);
    expect(html).toMatch(/Referrer:<\/td><td[^>]*>none recorded \(source from utm tag\)</);
    expect(html).not.toMatch(/Referrer:<\/td><td[^>]*>direct</);
  });

  test("a medium or campaign tag without utm_source keeps the direct referrer", () => {
    const html = adminNewSubscriptionHtml({
      ...base,
      conversion: { purchasedAt: PURCHASED_AT, acquisition: { medium: "email", referrer: "direct" } },
    });
    expect(html).toMatch(/Referrer:<\/td><td[^>]*>direct</);
  });

  test("an AI assistant source reads by its product name, with the stored tag beside it", () => {
    const sourceRow = (source: string, extra: Record<string, string> = {}) => adminNewSubscriptionHtml({
      ...base,
      conversion: { purchasedAt: PURCHASED_AT, acquisition: { source, ...extra } },
    }).match(/Source:<\/td><td[^>]*>([^<]*)</)?.[1];
    expect(sourceRow("chatgpt-com")).toBe("ChatGPT (chatgpt-com)");
    expect(sourceRow("perplexity-ai")).toBe("Perplexity (perplexity-ai)");
    expect(sourceRow("claude-ai", { medium: "referral" })).toBe("Claude (claude-ai) / referral");
    expect(sourceRow("twitter", { medium: "social" })).toBe("twitter / social");
    expect(sourceRow("constructor")).toBe("constructor");
    expect(sourceRow("tostring")).toBe("tostring");
  });

  test("the landing page row names the exact path and its family", () => {
    const html = adminNewSubscriptionHtml({
      ...base,
      conversion: {
        purchasedAt: PURCHASED_AT,
        acquisition: { referrer: "direct", landing: "countries", path: "/countries/iran/" },
      },
    });
    expect(html).toMatch(/Landing Page:<\/td><td[^>]*>\/countries\/iran\/ \(countries\)</);
  });

  test("a record written before the path existed shows the family alone", () => {
    const html = adminNewSubscriptionHtml({
      ...base,
      conversion: { purchasedAt: PURCHASED_AT, acquisition: { referrer: "direct", landing: "countries" } },
    });
    expect(html).toMatch(/Landing Page:<\/td><td[^>]*>countries</);
  });

  test("a referral alone counts as a captured source", () => {
    const html = adminNewSubscriptionHtml({
      ...base,
      conversion: { purchasedAt: PURCHASED_AT, referralCode: "friend42" },
    });
    expect(html).toMatch(/Referral:<\/td><td[^>]*>friend42</);
    expect(html).not.toContain("not captured");
  });

  test("escapes every conversion value", () => {
    const html = adminNewSubscriptionHtml({
      ...base,
      conversion: {
        purchasedAt: PURCHASED_AT,
        referralCode: "<b>code</b>",
        referrerEmail: "<script>alert(1)</script>@example.com",
        billingCountry: "<i>",
      },
    });
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<b>code</b>");
    expect(html).not.toContain("<i>");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;@example.com");
    expect(html).toContain("&lt;b&gt;code&lt;/b&gt;");
  });

  test("a job queued before conversion context existed renders without conversion rows", () => {
    const html = adminNewSubscriptionHtml(base);
    for (const label of CONVERSION_LABELS) expect(html).not.toContain(label);
    expect(html).toContain("buyer@example.com");
  });
  test("a browser first visit newer than the account says the account is older", () => {
    // Prod 2026-11-13: account seen 2026-07-24, attribution cookie set on the
    // purchase day. "First Visit" alone contradicted "Account First Seen".
    const html = adminNewSubscriptionHtml({
      ...base,
      conversion: {
        purchasedAt: PURCHASED_AT,
        acquisition: { referrer: "worldmonitor.app", landing: "dashboard", path: "/dashboard", firstSeen: "2026-03-21" },
        accountFirstSeenAt: PURCHASED_AT - 112 * DAY_MS,
      },
    });
    expect(html).toMatch(/First Visit:<\/td><td[^>]*>2026-03-21 \(same day as purchase\) in this browser; the account is older</);
    expect(html).toMatch(/Account First Seen:<\/td><td[^>]*>2025-11-29 \(112 days before purchase\)</);
  });

  test("a first visit on or before the account day keeps the plain wording", () => {
    const html = adminNewSubscriptionHtml({
      ...base,
      conversion: {
        purchasedAt: PURCHASED_AT,
        acquisition: { referrer: "t.co", firstSeen: "2026-03-11" },
        accountFirstSeenAt: Date.parse("2026-03-11T23:00:00Z"),
      },
    });
    expect(html).toMatch(/First Visit:<\/td><td[^>]*>2026-03-11 \(10 days before purchase\)</);
    expect(html).not.toContain("in this browser");
  });

  test("a worldmonitor.app referrer reads as an internal link, not a source", () => {
    for (const referrer of ["worldmonitor.app", "finance.worldmonitor.app"]) {
      const html = adminNewSubscriptionHtml({
        ...base,
        conversion: { purchasedAt: PURCHASED_AT, acquisition: { referrer } },
      });
      expect(html).toContain(`Referrer:</td><td style="color: #fff;">${referrer} (internal link; the entry page was not recorded)<`);
    }
    const external = adminNewSubscriptionHtml({
      ...base,
      conversion: { purchasedAt: PURCHASED_AT, acquisition: { referrer: "notworldmonitor.app" } },
    });
    expect(external).toMatch(/Referrer:<\/td><td[^>]*>notworldmonitor\.app</);
  });
});

describe("Pro welcome email", () => {
  async function welcomeFor(data: Record<string, unknown>) {
    const sends = mockResend();
    const t = convexTest(schema, modules);
    await seedPlan(t);
    await activate(t, data);
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const welcome = sends().find((send) => send.subject.startsWith("Welcome to World Monitor"));
    expect(welcome).toBeDefined();
    return welcome!.html;
  }

  test("leads with one first step whose button opens notification settings", async () => {
    const html = await welcomeFor({});
    expect(html).toContain('href="https://www.worldmonitor.app/dashboard?settings=notifications"');
    expect(html).toContain("Set Up Your Daily Brief");
    expect(html).not.toContain("Open My Brief");
    // The step comes before the feature list.
    expect(html.indexOf("Set Up Your Daily Brief")).toBeLessThan(html.indexOf("WM Analyst"));
  });

  test("states no renewal price or date", async () => {
    const html = await welcomeFor({});
    expect(html).not.toContain("Renews at");
    expect(html).not.toContain("$39.99");
    expect(html).not.toContain("21 April 2026");
  });

  test("links the World Monitor X account, not a personal one", async () => {
    const html = await welcomeFor({});
    expect(html).toContain('href="https://x.com/worldmonitorai"');
    expect(html).not.toContain("x.com/eliehabib");
  });

  test("links the World Monitor YouTube channel in the footer", async () => {
    const html = await welcomeFor({});
    expect(html).toContain('href="https://www.youtube.com/@WorldMonitorai"');
    // Footer links need at least 4.5:1 contrast on the dark footer (#8a8a8a is about 5.5:1).
    expect(html).toMatch(/<a href="https:\/\/www\.youtube\.com\/@WorldMonitorai" style="color: #8a8a8a;/);
    expect(html).not.toMatch(/<a href="[^"]*" style="color: #(?:555|666);/);
  });
});

describe("admin corporate-domain expansion alert", () => {
  async function seedActiveSub(
    t: ReturnType<typeof convexTest>,
    opts: {
      userId: string;
      subId: string;
      billingEmail: string;
      loginEmail?: string;
      planKey?: string;
      status?: "active" | "cancelled" | "expired" | "on_hold";
      currentPeriodEnd?: number;
    },
  ) {
    await t.run(async (ctx) => {
      if (opts.loginEmail) {
        await ctx.db.insert("users", {
          userId: opts.userId,
          email: opts.loginEmail,
          normalizedEmail: opts.loginEmail.toLowerCase(),
          firstSeenAt: PURCHASED_AT - 30 * DAY_MS,
          lastSeenAt: PURCHASED_AT - DAY_MS,
        });
      }
      await ctx.db.insert("subscriptions", {
        userId: opts.userId,
        dodoSubscriptionId: opts.subId,
        dodoCustomerId: `cust_${opts.userId}`,
        dodoProductId: "pdt_test_pro",
        planKey: opts.planKey ?? "pro_monthly",
        status: opts.status ?? "active",
        currentPeriodStart: PURCHASED_AT - 5 * DAY_MS,
        currentPeriodEnd: opts.currentPeriodEnd ?? PURCHASED_AT + 25 * DAY_MS,
        rawPayload: { customer: { email: opts.billingEmail } },
        updatedAt: PURCHASED_AT - 5 * DAY_MS,
      });
    });
  }

  test("alerts admin when a 2nd distinct paid user subscribes from the same corporate domain", async () => {
    const sends = mockResend();
    const t = convexTest(schema, modules);
    await seedPlan(t);
    await seedActiveSub(t, {
      userId: "user_alice",
      subId: "sub_alice",
      billingEmail: "alice@acme-intel.com",
      loginEmail: "alice@acme-intel.com",
      planKey: "pro_annual",
    });

    await activate(t, {
      subscription_id: "sub_bob",
      customer: { customer_id: "cust_bob", email: "bob@acme-intel.com", name: "Bob" },
      metadata: { wm_user_id: "user_bob" },
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    const all = sends();
    const expansion = all.find((s) => s.subject.startsWith("[WM] Corporate Expansion:"));
    expect(expansion).toBeDefined();
    expect(expansion!.to).toEqual(["elie@worldmonitor.app"]);
    expect(expansion!.subject).toBe("[WM] Corporate Expansion: 2 paid users at acme-intel.com");
    expect(expansion!.html).toContain("acme-intel.com");
    expect(expansion!.html).toContain("bob@acme-intel.com");
    expect(expansion!.html).toContain("alice@acme-intel.com");
    expect(expansion!.html).toContain("Pro (Annual)");
    expect(expansion!.html).toContain("user_alice");

    const welcome = all.find((s) => s.subject.startsWith("Welcome to World Monitor"));
    expect(welcome?.html).not.toContain("alice@acme-intel.com");
    expect(welcome?.html).not.toContain("Corporate Domain Expansion");
  });

  test("does not alert for the 1st paid user on a corporate domain", async () => {
    const sends = mockResend();
    const t = convexTest(schema, modules);
    await seedPlan(t);

    await activate(t, {
      subscription_id: "sub_solo",
      customer: { customer_id: "cust_solo", email: "solo@acme-intel.com", name: "Solo" },
      metadata: { wm_user_id: "user_solo" },
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    expect(sends().find((s) => s.subject.startsWith("[WM] Corporate Expansion:"))).toBeUndefined();
  });

  test("does not alert when the same user already holds another active subscription on that domain", async () => {
    const sends = mockResend();
    const t = convexTest(schema, modules);
    await seedPlan(t);
    await seedActiveSub(t, {
      userId: "user_same",
      subId: "sub_same_1",
      billingEmail: "alice@acme-intel.com",
      loginEmail: "alice@acme-intel.com",
    });

    await activate(t, {
      subscription_id: "sub_same_2",
      customer: { customer_id: "cust_same", email: "alice@acme-intel.com", name: "Alice" },
      metadata: { wm_user_id: "user_same" },
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    expect(sends().find((s) => s.subject.startsWith("[WM] Corporate Expansion:"))).toBeUndefined();
  });

  test("does not re-alert when an existing multi-seat domain member buys a second subscription", async () => {
    const sends = mockResend();
    const t = convexTest(schema, modules);
    await seedPlan(t);
    // Alice and Bob are both already active paid users at acme-intel.com.
    await seedActiveSub(t, {
      userId: "user_alice",
      subId: "sub_alice_1",
      billingEmail: "alice@acme-intel.com",
      loginEmail: "alice@acme-intel.com",
    });
    await seedActiveSub(t, {
      userId: "user_bob",
      subId: "sub_bob_1",
      billingEmail: "bob@acme-intel.com",
      loginEmail: "bob@acme-intel.com",
    });

    // Alice buys another plan — paid user count at acme-intel.com is still 2.
    await activate(t, {
      subscription_id: "sub_alice_2",
      customer: { customer_id: "cust_alice_2", email: "alice@acme-intel.com", name: "Alice" },
      metadata: { wm_user_id: "user_alice" },
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    expect(sends().find((s) => s.subject.startsWith("[WM] Corporate Expansion:"))).toBeUndefined();
  });

  test("still alerts when a user with only a personal-domain sub buys a new sub billed to a corporate domain with a peer", async () => {
    const sends = mockResend();
    const t = convexTest(schema, modules);
    await seedPlan(t);
    await seedActiveSub(t, {
      userId: "user_bob",
      subId: "sub_bob_1",
      billingEmail: "bob@acme-intel.com",
      loginEmail: "bob@acme-intel.com",
    });
    // Alice previously paid only under a personal Gmail address.
    await seedActiveSub(t, {
      userId: "user_alice",
      subId: "sub_alice_personal",
      billingEmail: "alice@gmail.com",
      loginEmail: "alice@gmail.com",
    });

    await activate(t, {
      subscription_id: "sub_alice_corp",
      customer: { customer_id: "cust_alice_corp", email: "finance@acme-intel.com", name: "Alice" },
      metadata: { wm_user_id: "user_alice" },
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    const expansion = sends().find((s) => s.subject.startsWith("[WM] Corporate Expansion:"));
    expect(expansion?.subject).toBe("[WM] Corporate Expansion: 2 paid users at acme-intel.com");
  });

  test("does not alert for free/consumer email domains or worldmonitor.app", async () => {
    const sends = mockResend();
    const t = convexTest(schema, modules);
    await seedPlan(t);
    await seedActiveSub(t, {
      userId: "user_gmail_1",
      subId: "sub_gmail_1",
      billingEmail: "one@gmail.com",
      loginEmail: "one@gmail.com",
    });
    await seedActiveSub(t, {
      userId: "user_wm_1",
      subId: "sub_wm_1",
      billingEmail: "team1@worldmonitor.app",
      loginEmail: "team1@worldmonitor.app",
    });

    await activate(t, {
      subscription_id: "sub_gmail_2",
      customer: { customer_id: "cust_g2", email: "two@gmail.com", name: "Two" },
      metadata: { wm_user_id: "user_gmail_2" },
    });
    await activate(t, {
      subscription_id: "sub_wm_2",
      customer: { customer_id: "cust_w2", email: "team2@worldmonitor.app", name: "Team 2" },
      metadata: { wm_user_id: "user_wm_2" },
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    expect(sends().find((s) => s.subject.startsWith("[WM] Corporate Expansion:"))).toBeUndefined();
  });

  test("ignores cancelled or expired subscriptions on the same corporate domain", async () => {
    const sends = mockResend();
    const t = convexTest(schema, modules);
    await seedPlan(t);
    await seedActiveSub(t, {
      userId: "user_cancelled",
      subId: "sub_cancelled",
      billingEmail: "old@acme-intel.com",
      status: "cancelled",
      currentPeriodEnd: PURCHASED_AT + 10 * DAY_MS,
    });
    await seedActiveSub(t, {
      userId: "user_expired",
      subId: "sub_expired",
      billingEmail: "lapsed@acme-intel.com",
      status: "active",
      currentPeriodEnd: PURCHASED_AT - DAY_MS,
    });

    await activate(t, {
      subscription_id: "sub_fresh",
      customer: { customer_id: "cust_fresh", email: "fresh@acme-intel.com", name: "Fresh" },
      metadata: { wm_user_id: "user_fresh" },
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    expect(sends().find((s) => s.subject.startsWith("[WM] Corporate Expansion:"))).toBeUndefined();
  });

  test("detects corporate-domain peers across login vs billing email mismatches", async () => {
    const sends = mockResend();
    const t = convexTest(schema, modules);
    await seedPlan(t);
    // Existing peer billed to personal Gmail, logged in with corporate email.
    await seedActiveSub(t, {
      userId: "user_peer",
      subId: "sub_peer",
      billingEmail: "personal.card@gmail.com",
      loginEmail: "analyst@acme-intel.com",
    });
    // New buyer logs in with Gmail, pays with corporate finance inbox.
    await t.run(async (ctx) => {
      await ctx.db.insert("users", {
        userId: "user_new",
        email: "newuser@gmail.com",
        normalizedEmail: "newuser@gmail.com",
        firstSeenAt: PURCHASED_AT - 5 * DAY_MS,
        lastSeenAt: PURCHASED_AT,
      });
    });

    await activate(t, {
      subscription_id: "sub_new",
      customer: { customer_id: "cust_new", email: "finance@acme-intel.com", name: "Finance" },
      metadata: { wm_user_id: "user_new" },
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    const expansion = sends().find((s) => s.subject.startsWith("[WM] Corporate Expansion:"));
    expect(expansion?.subject).toBe("[WM] Corporate Expansion: 2 paid users at acme-intel.com");
    expect(expansion?.html).toContain("analyst@acme-intel.com");
    expect(expansion?.html).toContain("finance@acme-intel.com");
  });

  test("sends exactly one expansion alert when a new 2nd user completes two checkouts before either email action runs", async () => {
    const sends = mockResend();
    const t = convexTest(schema, modules);
    await seedPlan(t);
    await seedActiveSub(t, {
      userId: "user_alice",
      subId: "sub_alice_1",
      billingEmail: "alice@acme-intel.com",
      loginEmail: "alice@acme-intel.com",
    });

    // Bob activates two subscriptions back-to-back before scheduled actions run.
    await activate(t, {
      subscription_id: "sub_bob_1",
      customer: { customer_id: "cust_bob_1", email: "bob@acme-intel.com", name: "Bob" },
      metadata: { wm_user_id: "user_bob" },
    });
    await activate(t, {
      subscription_id: "sub_bob_2",
      customer: { customer_id: "cust_bob_2", email: "bob@acme-intel.com", name: "Bob" },
      metadata: { wm_user_id: "user_bob" },
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    const expansions = sends().filter((s) => s.subject.startsWith("[WM] Corporate Expansion:"));
    expect(expansions).toHaveLength(1);
    expect(expansions[0]!.subject).toBe("[WM] Corporate Expansion: 2 paid users at acme-intel.com");
  });

  test("extractCorporateDomainsForExpansion filters free, disposable, reserved, and own domains", () => {
    expect(extractCorporateDomainsForExpansion("a@gmail.com", "b@outlook.com")).toEqual([]);
    expect(extractCorporateDomainsForExpansion("a@mailinator.com")).toEqual([]);
    expect(extractCorporateDomainsForExpansion("a@example.com", "b@worldmonitor.app")).toEqual([]);
    expect(extractCorporateDomainsForExpansion("a@dept.example.com", "b@acme.test")).toEqual([]);
    expect(extractCorporateDomainsForExpansion("a@sub.worldmonitor.app")).toEqual([]);
    expect(extractCorporateDomainsForExpansion("a@Acme-Intel.com", "billing@acme-intel.com")).toEqual(["acme-intel.com"]);
    expect(extractCorporateDomainsForExpansion("a@acme-intel.com", "finance@parent-corp.io")).toEqual([
      "acme-intel.com",
      "parent-corp.io",
    ]);
  });

  test("adminCorporateExpansionHtml escapes HTML and marks truncated counts with +", () => {
    const html = adminCorporateExpansionHtml({
      domain: "acme.com",
      totalPaidUsers: 3,
      truncated: true,
      newSubscriber: {
        userId: "user_<script>",
        email: "new@acme.com",
        planKey: "pro_monthly",
      },
      existingPeers: [
        { userId: "user_1", email: "a@acme.com", planKey: "pro_annual" },
        { userId: "user_2", email: "b@acme.com", planKey: "pro_business_monthly" },
      ],
    });
    expect(html).toContain("3+");
    expect(html).toContain("user_&lt;script&gt;");
    expect(html).not.toContain("<script>");
  });
});

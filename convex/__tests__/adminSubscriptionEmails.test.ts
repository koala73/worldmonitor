import { convexTest } from "convex-test";
import { afterEach, describe, expect, test, vi } from "vitest";
import schema from "../schema";
import { internal } from "../_generated/api";
import { MCP_ATTRIBUTION_SOURCE } from "../../shared/mcp-attribution";
import { adminNewSubscriptionHtml } from "../payments/subscriptionEmails";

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
  await t.run(async (ctx) => {
    await ctx.db.insert("customers", {
      userId,
      dodoCustomerId: "cust_conv_001",
      email: "buyer@example.com",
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
        wm_attribution: MCP_ATTRIBUTION_SOURCE,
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
    expect(html).toMatch(new RegExp(`MCP Funnel:</td><td[^>]*>${MCP_ATTRIBUTION_SOURCE}<`));
    expect(html).toMatch(/Referral:<\/td><td[^>]*>friend42 \(referrer@example\.com\)</);
    expect(html).toMatch(/Billing Country:<\/td><td[^>]*>LB</);
    expect(html).toMatch(/Account First Seen:<\/td><td[^>]*>2026-02-14 \(35 days before purchase\)</);
    expect(html).not.toContain("not captured");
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
        wm_attribution: MCP_ATTRIBUTION_SOURCE,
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

  test("states the renewal price, period and date", async () => {
    const html = await welcomeFor({});
    expect(html).toContain("Renews at $39.99 USD / month (pre-tax) on 21 April 2026");
  });

  test("a spent discount names the renewal price Dodo reports", async () => {
    const html = await welcomeFor({ discount_id: "dsc_blackfriday", discount_cycles_remaining: 0, recurring_pre_tax_amount: 3999 });
    expect(html).toContain("Renews at $39.99 USD / month (pre-tax) on 21 April 2026");
  });

  test("a discount with no cycle count states no renewal price", async () => {
    const html = await welcomeFor({ discount_id: "dsc_unknown", recurring_pre_tax_amount: 1999 });
    expect(html).not.toContain("Renews at");
  });

  test("a first-period discount names the list renewal, not the discounted amount", async () => {
    // Pro Monthly lists at $39.99; Dodo reports the discounted $19.99 while the cycle remains.
    const html = await welcomeFor({ discount_id: "dsc_first", discount_cycles_remaining: 1, recurring_pre_tax_amount: 1999 });
    expect(html).toContain("Renews at $39.99 USD / month (pre-tax) on 21 April 2026");
    expect(html).not.toContain("$19.99");
  });

  test("a first-period discount billed in another currency states no renewal price", async () => {
    const html = await welcomeFor({ discount_id: "dsc_first", discount_cycles_remaining: 1, recurring_pre_tax_amount: 1899, currency: "EUR" });
    expect(html).not.toContain("Renews at");
  });

  test("a first-period discount with no currency states no renewal price", async () => {
    const html = await welcomeFor({ discount_id: "dsc_first", discount_cycles_remaining: 1, recurring_pre_tax_amount: 1999, currency: undefined });
    expect(html).not.toContain("Renews at");
  });

  test("a multi-cycle discount states no renewal price", async () => {
    const html = await welcomeFor({ discount_id: "dsc_three", discount_cycles_remaining: 3, recurring_pre_tax_amount: 1999 });
    expect(html).not.toContain("Renews at");
  });

  test("omits the renewal line when Dodo sends no renewal price", async () => {
    const html = await welcomeFor({ recurring_pre_tax_amount: undefined });
    expect(html).not.toContain("Renews at");
  });

  test("a missing renewal date keeps the price and drops only the date", async () => {
    const html = await welcomeFor({ next_billing_date: undefined });
    expect(html).toContain("Renews at $39.99 USD / month (pre-tax). Cancel any time");
    expect(html).not.toMatch(/Renews at [^<]* on /);
  });

  test("an unparsable renewal date is not replaced by a guessed one", async () => {
    const html = await welcomeFor({ next_billing_date: "not-a-date" });
    expect(html).toContain("Renews at $39.99 USD / month (pre-tax). Cancel any time");
    expect(html).not.toMatch(/Renews at [^<]* on /);
  });

  test("links the World Monitor X account, not a personal one", async () => {
    const html = await welcomeFor({});
    expect(html).toContain('href="https://x.com/worldmonitorai"');
    expect(html).not.toContain("x.com/eliehabib");
  });
});

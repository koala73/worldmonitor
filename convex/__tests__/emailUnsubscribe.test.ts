/**
 * One-click unsubscribe (RFC 8058): signed token, GET confirm page that never
 * changes state, POST that unsubscribes without login, per-list effect, the
 * pre-signed URLs on /relay/channels, and the winback headers.
 */

import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import schema from "../schema";
import { internal } from "../_generated/api";
import {
  buildContactUnsubscribeUrl,
  buildUnsubscribeUrl,
  listUnsubscribeHeaders,
  signContactUnsubscribeToken,
  signUnsubscribeToken,
  verifyUnsubscribeToken,
} from "../lib/emailUnsubscribe";
import { WINBACK_MIN_AGE_MS, buildDunningEmail } from "../payments/subscriptionEmails";

const modules = import.meta.glob("../**/*.ts");
const SECRET = "test-email-unsubscribe-secret-0123456789";
const USER = "user_unsub_1";
const EMAIL = "reader@example.com";
const DAY_MS = 86_400_000;

beforeEach(() => {
  vi.stubEnv("EMAIL_UNSUBSCRIBE_SECRET", SECRET);
  vi.stubEnv("CONVEX_SITE_URL", "https://synthetic.convex.site");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function seedRules(t: ReturnType<typeof convexTest>) {
  await t.run(async (ctx) => {
    const base = { userId: USER, enabled: true, eventTypes: [], sensitivity: "high" as const, updatedAt: 1 };
    await ctx.db.insert("alertRules", { ...base, variant: "full", channels: ["email", "telegram"], digestMode: "daily" });
    await ctx.db.insert("alertRules", { ...base, variant: "tech", channels: ["email", "slack"] });
    await ctx.db.insert("alertRules", { ...base, variant: "finance", channels: ["email"], digestMode: "realtime" });
  });
}

async function channelsByVariant(t: ReturnType<typeof convexTest>) {
  const rules = await t.run((ctx) => ctx.db.query("alertRules").collect());
  return Object.fromEntries(rules.map((r) => [r.variant, r.channels]));
}

function pathOf(url: string): string {
  const u = new URL(url);
  return `${u.pathname}${u.search}`;
}

describe("token", () => {
  test("round-trips and carries no email address", async () => {
    const token = await signUnsubscribeToken(USER, "brief");
    expect(token).toMatch(/^v1\.[A-Za-z0-9_-]+\.[0-9a-f]{64}$/);
    expect(token).not.toContain("@");
    expect(await verifyUnsubscribeToken(token)).toEqual({ userId: USER, list: "brief" });
  });

  test("rejects tampering, a wrong secret and garbage", async () => {
    const token = (await signUnsubscribeToken(USER, "alerts"))!;
    const [v, payload, sig] = token.split(".");
    const forged = `${v}.${Buffer.from(JSON.stringify({ u: "someone_else", l: "alerts" })).toString("base64url")}.${sig}`;
    expect(await verifyUnsubscribeToken(forged)).toBeNull();
    expect(await verifyUnsubscribeToken(`${v}.${payload}.${"0".repeat(64)}`)).toBeNull();
    expect(await verifyUnsubscribeToken("nope")).toBeNull();
    expect(await verifyUnsubscribeToken(null)).toBeNull();
    vi.stubEnv("EMAIL_UNSUBSCRIBE_SECRET", "a-different-secret-0123456789");
    expect(await verifyUnsubscribeToken(token)).toBeNull();
  });

  test("no secret means no token and no URL (send degrades, never fails)", async () => {
    vi.stubEnv("EMAIL_UNSUBSCRIBE_SECRET", "");
    expect(await signUnsubscribeToken(USER, "brief")).toBeNull();
    expect(await buildUnsubscribeUrl(USER, "brief")).toBeNull();
  });

  test("URL and RFC 8058 headers", async () => {
    const url = (await buildUnsubscribeUrl(USER, "marketing"))!;
    expect(url.startsWith("https://synthetic.convex.site/email/unsubscribe?t=v1.")).toBe(true);
    expect(listUnsubscribeHeaders(url)).toEqual({
      "List-Unsubscribe": `<${url}>`,
      "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
    });
    expect(listUnsubscribeHeaders(null)).toBeUndefined();
    expect(listUnsubscribeHeaders("http://insecure.example/x")).toBeUndefined();
  });
});

describe("/email/unsubscribe", () => {
  test("GET shows a confirm form and changes nothing (link scanners prefetch)", async () => {
    const t = convexTest(schema, modules);
    await seedRules(t);
    const url = (await buildUnsubscribeUrl(USER, "brief"))!;
    const res = await t.fetch(pathOf(url), { method: "GET" });
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    const html = await res.text();
    expect(html).toContain('method="post"');
    expect(html).toContain("daily brief");
    expect(html).toContain('href="https://www.worldmonitor.app/dashboard?settings=notifications"');
    expect(html).toContain('mailto:support@worldmonitor.app?subject=Unsubscribe%20from%20product%20emails');
    expect((await channelsByVariant(t)).full).toEqual(["email", "telegram"]);
  });

  test("one-click POST for the brief drops email from digest rules only", async () => {
    const t = convexTest(schema, modules);
    await seedRules(t);
    const url = (await buildUnsubscribeUrl(USER, "brief"))!;
    const res = await t.fetch(pathOf(url), {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: "List-Unsubscribe=One-Click",
    });
    expect(res.status).toBe(200);
    expect(await channelsByVariant(t)).toEqual({
      full: ["telegram"],
      tech: ["email", "slack"],
      finance: ["email"],
    });
    // Idempotent: a second POST (Gmail retries) is still 200.
    expect((await t.fetch(pathOf(url), { method: "POST", body: "List-Unsubscribe=One-Click" })).status).toBe(200);
  });

  test("POST for alerts drops email from real-time rules only", async () => {
    const t = convexTest(schema, modules);
    await seedRules(t);
    const url = (await buildUnsubscribeUrl(USER, "alerts"))!;
    expect((await t.fetch(pathOf(url), { method: "POST", body: "List-Unsubscribe=One-Click" })).status).toBe(200);
    expect(await channelsByVariant(t)).toEqual({
      full: ["email", "telegram"],
      tech: ["slack"],
      finance: [],
    });
  });

  test("the confirm form's token-in-body POST works too", async () => {
    const t = convexTest(schema, modules);
    await seedRules(t);
    const token = (await signUnsubscribeToken(USER, "alerts"))!;
    const res = await t.fetch("/email/unsubscribe", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: `t=${encodeURIComponent(token)}`,
    });
    expect(res.status).toBe(200);
    expect((await channelsByVariant(t)).finance).toEqual([]);
  });

  test("an invalid token is a 400 on GET and POST and changes nothing", async () => {
    const t = convexTest(schema, modules);
    await seedRules(t);
    expect((await t.fetch("/email/unsubscribe?t=v1.bad.sig", { method: "GET" })).status).toBe(400);
    expect((await t.fetch("/email/unsubscribe?t=v1.bad.sig", { method: "POST" })).status).toBe(400);
    expect((await t.fetch("/email/unsubscribe", { method: "POST" })).status).toBe(400);
    expect((await channelsByVariant(t)).finance).toEqual(["email"]);
  });

  test("marketing POST suppresses marketing mail but not account mail", async () => {
    const t = convexTest(schema, modules);
    await t.run(async (ctx) => {
      await ctx.db.insert("users", { userId: USER, email: "Reader@Example.com", firstSeenAt: 1, lastSeenAt: 1 });
    });
    const url = (await buildUnsubscribeUrl(USER, "marketing"))!;
    expect((await t.fetch(pathOf(url), { method: "POST", body: "List-Unsubscribe=One-Click" })).status).toBe(200);
    expect(await t.query(internal.emailSuppressions.isEmailSuppressed, { email: EMAIL, purpose: "marketing" })).toBe(true);
    expect(await t.query(internal.emailSuppressions.isEmailSuppressed, { email: EMAIL, purpose: "transactional" })).toBe(false);
  });

  test("marketing unsubscribe never downgrades a bounce", async () => {
    const t = convexTest(schema, modules);
    await t.run(async (ctx) => {
      await ctx.db.insert("users", { userId: USER, email: EMAIL, firstSeenAt: 1, lastSeenAt: 1 });
      await ctx.db.insert("emailSuppressions", { normalizedEmail: EMAIL, reason: "bounce", suppressedAt: 1 });
    });
    await t.mutation(internal.emailUnsubscribe.applyUnsubscribe, { userId: USER, list: "marketing" });
    const rows = await t.run((ctx) => ctx.db.query("emailSuppressions").collect());
    expect(rows.map((r) => r.reason)).toEqual(["bounce"]);
  });
});

describe("/relay/channels", () => {
  test("email channels carry pre-signed brief and alerts URLs", async () => {
    vi.stubEnv("CONVEX_NOTIFICATION_RELAY_SECRET", "delivery-secret");
    vi.stubEnv("CONVEX_TENANT_RELAY_SECRET", "tenant-secret");
    const t = convexTest(schema, modules);
    await t.run(async (ctx) => {
      await ctx.db.insert("notificationChannels", {
        userId: USER, channelType: "email", email: EMAIL,
        emailOwnership: "verified_account", verified: true, linkedAt: 1,
      });
      await ctx.db.insert("notificationChannels", {
        userId: USER, channelType: "telegram", chatId: "chat-1",
        telegramOwnership: "verified_callback", verified: true, linkedAt: 1,
      });
    });
    const res = await t.fetch("/relay/channels", {
      method: "POST",
      headers: { Authorization: "Bearer delivery-secret", "Content-Type": "application/json" },
      body: JSON.stringify({ userId: USER }),
    });
    const channels = (await res.json()) as Array<{
      channelType: string;
      unsubscribeUrls?: { brief: string; alerts: string; discovery_drop: string };
    }>;
    const email = channels.find((c) => c.channelType === "email")!;
    expect(await verifyUnsubscribeToken(new URL(email.unsubscribeUrls!.brief).searchParams.get("t")))
      .toEqual({ userId: USER, list: "brief" });
    expect(await verifyUnsubscribeToken(new URL(email.unsubscribeUrls!.alerts).searchParams.get("t")))
      .toEqual({ userId: USER, list: "alerts" });
    expect(await verifyUnsubscribeToken(new URL(email.unsubscribeUrls!.discovery_drop).searchParams.get("t")))
      .toEqual({ userId: USER, list: "discovery_drop" });
    expect(channels.find((c) => c.channelType === "telegram")!.unsubscribeUrls).toBeUndefined();

    // forAlerts: true omits opted-out alerts email while regular /relay/channels preserves email for briefs
    await t.run(async (ctx) => {
      await ctx.db.insert("users", { userId: USER, email: EMAIL, alertsEmailOptOut: true, firstSeenAt: 1, lastSeenAt: 1 });
    });
    const briefChannels = (await (await t.fetch("/relay/channels", {
      method: "POST",
      headers: { Authorization: "Bearer delivery-secret", "Content-Type": "application/json" },
      body: JSON.stringify({ userId: USER }),
    })).json()) as Array<{ channelType: string }>;
    expect(briefChannels.some((c) => c.channelType === "email")).toBe(true);

    const alertChannels = (await (await t.fetch("/relay/channels", {
      method: "POST",
      headers: { Authorization: "Bearer delivery-secret", "Content-Type": "application/json" },
      body: JSON.stringify({ userId: USER, forAlerts: true, deliveryChannels: ["email", "telegram"] }),
    })).json()) as Array<{ channelType: string }>;
    expect(alertChannels.map((c) => c.channelType)).toEqual(["telegram"]);

    // Re-enabling email on a realtime alert rule in settings clears alertsEmailOptOut
    await t.mutation(internal.alertRules.setAlertRulesForUser, {
      userId: USER,
      variant: "full",
      enabled: true,
      eventTypes: ["conflict"],
      channels: ["email", "telegram"],
      countries: ["EG"],
    });
    expect(await t.query(internal.investigations.isAlertsEmailOptedOut, { userId: USER })).toBe(false);
  });
});

describe("winback", () => {
  test("goes from news@ with one-click headers and a footer link", async () => {
    vi.useFakeTimers();
    vi.stubEnv("RESEND_API_KEY", "re_test");
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}", { status: 200 }));
    const t = convexTest(schema, modules);
    await t.run(async (ctx) => {
      await ctx.db.insert("subscriptions", {
        userId: USER,
        dodoSubscriptionId: "sub_unsub_1",
        dodoProductId: "pdt_test",
        planKey: "pro_monthly",
        status: "cancelled",
        currentPeriodStart: Date.now() - 80 * DAY_MS,
        currentPeriodEnd: Date.now() - (WINBACK_MIN_AGE_MS + 5 * DAY_MS),
        cancelledAt: Date.now() - 80 * DAY_MS,
        rawPayload: { subscription_id: "sub_unsub_1", customer: { email: EMAIL } },
        updatedAt: Date.now() - 1000,
      });
    });

    await t.mutation(internal.payments.subscriptionEmails.runDunningScan, {});
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    const sends = fetchMock.mock.calls
      .filter(([url]) => String(url) === "https://api.resend.com/emails")
      .map(([, init]) => JSON.parse(String((init as RequestInit).body)));
    expect(sends).toHaveLength(1);
    const send = sends[0];
    expect(send.from).toBe("World Monitor <news@worldmonitor.app>");
    expect(send.reply_to).toBe("elie@worldmonitor.app");
    expect(send.headers["List-Unsubscribe-Post"]).toBe("List-Unsubscribe=One-Click");
    const url = /^<(https:\/\/[^>]+)>$/.exec(send.headers["List-Unsubscribe"])![1]!;
    expect(await verifyUnsubscribeToken(new URL(url).searchParams.get("t"))).toEqual({ userId: USER, list: "marketing" });
    expect(send.html).toContain("Unsubscribe from World Monitor product emails");

    // Following the link stops the next winback-class (marketing) send.
    await t.mutation(internal.emailUnsubscribe.applyUnsubscribe, { userId: USER, list: "marketing" });
    expect(await t.query(internal.emailSuppressions.isEmailSuppressed, { email: EMAIL, purpose: "marketing" })).toBe(true);
  });

  test("without the secret, winback has an explicit support opt-out and no header", () => {
    const { html } = buildDunningEmail("winback_day30", "Pro (Monthly)", "https://www.worldmonitor.app/pro", undefined, undefined, null);
    expect(html).toContain('href="mailto:support@worldmonitor.app?subject=Unsubscribe%20from%20product%20emails"');
    expect(html).toContain("Email support to unsubscribe from product emails");
    expect(html).not.toContain("https://www.worldmonitor.app/settings");
    const dunning = buildDunningEmail("dunning_day3", "Pro (Monthly)", "https://www.worldmonitor.app/dashboard");
    expect(dunning.html).not.toContain("Unsubscribe%20from%20product%20emails");
    expect(dunning.html).not.toContain("Unsubscribe from World Monitor product emails");
    expect(listUnsubscribeHeaders(null)).toBeUndefined();
  });

  test("marketing unsubscribe covers every subscription checkout address", async () => {
    const t = convexTest(schema, modules);
    await t.run(async (ctx) => {
      for (let i = 0; i < 25; i++) {
        await ctx.db.insert("subscriptions", {
          userId: USER,
          dodoSubscriptionId: `sub_many_${i}`,
          dodoProductId: "pdt_test",
          planKey: "pro_monthly",
          status: "cancelled",
          currentPeriodStart: 1,
          currentPeriodEnd: 2,
          rawPayload: { customer: { email: `checkout${i}@example.com` } },
          updatedAt: 1,
        });
      }
    });
    await t.mutation(internal.emailUnsubscribe.applyUnsubscribe, { userId: USER, list: "marketing" });
    expect(await t.query(internal.emailSuppressions.isEmailSuppressed, { email: "checkout24@example.com", purpose: "marketing" })).toBe(true);
  });

  test("payment-failure dunning stays on noreply@ without unsubscribe headers", async () => {
    vi.useFakeTimers();
    vi.stubEnv("RESEND_API_KEY", "re_test");
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}", { status: 200 }));
    const t = convexTest(schema, modules);
    await t.run(async (ctx) => {
      await ctx.db.insert("subscriptions", {
        userId: USER,
        dodoSubscriptionId: "sub_unsub_2",
        dodoProductId: "pdt_test",
        planKey: "pro_monthly",
        status: "on_hold",
        onHoldAt: Date.now() - 2 * 60 * 60 * 1000,
        currentPeriodStart: Date.now() - 20 * DAY_MS,
        currentPeriodEnd: Date.now() + 10 * DAY_MS,
        rawPayload: { subscription_id: "sub_unsub_2", customer: { email: EMAIL } },
        updatedAt: Date.now() - 1000,
      });
    });
    await t.mutation(internal.payments.subscriptionEmails.runDunningScan, {});
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const sends = fetchMock.mock.calls
      .filter(([url]) => String(url) === "https://api.resend.com/emails")
      .map(([, init]) => JSON.parse(String((init as RequestInit).body)));
    expect(sends.length).toBeGreaterThan(0);
    for (const send of sends) {
      expect(send.from).toBe("World Monitor <noreply@worldmonitor.app>");
      expect(send.headers).toBeUndefined();
    }
  });
});

describe("discovery_drop unsubscribe and relay targets", () => {
  test("discovery_drop one-click opt-out updates users.discoveryDropOptOut without altering alertRules or emailSuppressions", async () => {
    vi.stubEnv("CONVEX_NOTIFICATION_RELAY_SECRET", "delivery-secret");
    const t = convexTest(schema, modules);
    await t.run(async (ctx) => {
      await ctx.db.insert("users", {
        userId: USER,
        email: EMAIL,
        normalizedEmail: EMAIL,
        firstSeenAt: 1,
        lastSeenAt: 1,
      });
      await ctx.db.insert("alertRules", {
        userId: USER,
        enabled: true,
        variant: "finance",
        eventTypes: ["rss_alert"],
        countries: ["EG"],
        sensitivity: "high",
        channels: ["email"],
        digestMode: "realtime",
        updatedAt: 1,
      });
      await ctx.db.insert("followedCountries", {
        userId: USER,
        country: "EG",
        addedAt: 1,
      });
      await ctx.db.insert("entitlements", {
        userId: USER,
        planKey: "pro_monthly",
        features: {
          tier: 1,
          apiAccess: true,
          apiRateLimit: 100,
          maxDashboards: 10,
          prioritySupport: false,
          exportFormats: ["csv"],
          mcpAccess: true,
          embedAccess: false,
        },
        validUntil: Date.now() + DAY_MS,
        updatedAt: Date.now(),
      });
      await ctx.db.insert("notificationChannels", {
        userId: USER,
        channelType: "email",
        email: EMAIL,
        emailOwnership: "verified_account",
        verified: true,
        linkedAt: 1,
      });
    });

    const beforeRes = await t.fetch("/relay/investigations/drop-targets", {
      method: "POST",
      headers: { Authorization: "Bearer delivery-secret", "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(beforeRes.status).toBe(200);
    const beforeJson = (await beforeRes.json()) as {
      recipients: Array<{ userId: string; countries: string[]; unsubscribeUrl: string }>;
    };
    expect(beforeJson.recipients).toHaveLength(1);
    expect(beforeJson.recipients[0]?.countries).toEqual(["EG"]);

    const tokenUrl = beforeJson.recipients[0]!.unsubscribeUrl;
    const getRes = await t.fetch(`/email/unsubscribe${new URL(tokenUrl).search}`, { method: "GET" });
    expect(getRes.status).toBe(200);
    const userBeforePost = await t.run((ctx) =>
      ctx.db.query("users").withIndex("by_userId", (q) => q.eq("userId", USER)).first(),
    );
    expect(userBeforePost?.discoveryDropOptOut).toBeUndefined();

    const postRes = await t.fetch(`/email/unsubscribe${new URL(tokenUrl).search}`, { method: "POST" });
    expect(postRes.status).toBe(200);

    await t.run(async (ctx) => {
      const user = await ctx.db.query("users").withIndex("by_userId", (q) => q.eq("userId", USER)).first();
      expect(user?.discoveryDropOptOut).toBe(true);
      const rules = await ctx.db.query("alertRules").withIndex("by_user", (q) => q.eq("userId", USER)).collect();
      expect(rules[0]?.channels).toEqual(["email"]);
    });
    expect(await t.query(internal.emailSuppressions.isEmailSuppressed, { email: EMAIL, purpose: "marketing" })).toBe(false);

    const afterRes = await t.fetch("/relay/investigations/drop-targets", {
      method: "POST",
      headers: { Authorization: "Bearer delivery-secret", "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect((await afterRes.json()) as { recipients: unknown[] }).toEqual({ recipients: [] });

    const engaged = await t.mutation(internal.emailEngagement.recordEmailEngagement, {
      webhookEventId: "evt_drop_click_1",
      userId: USER,
      kind: "discovery_drop",
      eventType: "email.clicked",
      occurredAt: Date.now(),
    });
    expect(engaged.inserted).toBe(true);
  });

  test("/relay/investigations/tripwire-subscribers returns verified channels for active Pro subscribers", async () => {
    vi.stubEnv("CONVEX_NOTIFICATION_RELAY_SECRET", "delivery-secret");
    const t = convexTest(schema, modules);
    await t.run(async (ctx) => {
      await ctx.db.insert("entitlements", {
        userId: USER,
        planKey: "pro_monthly",
        features: {
          tier: 1,
          apiAccess: true,
          apiRateLimit: 100,
          maxDashboards: 10,
          prioritySupport: false,
          exportFormats: ["csv"],
          mcpAccess: true,
          embedAccess: false,
        },
        validUntil: Date.now() + DAY_MS,
        updatedAt: Date.now(),
      });
      await ctx.db.insert("notificationChannels", {
        userId: USER,
        channelType: "email",
        email: EMAIL,
        emailOwnership: "verified_account",
        verified: true,
        linkedAt: 1,
      });
      await ctx.db.insert("investigationSubscriptions", {
        investigationId: "inv-tripwire-sub-1",
        userId: USER,
        createdAt: 1,
        updatedAt: 1,
      });
    });

    const res = await t.fetch("/relay/investigations/tripwire-subscribers", {
      method: "POST",
      headers: { Authorization: "Bearer delivery-secret", "Content-Type": "application/json" },
      body: JSON.stringify({ investigationId: "inv-tripwire-sub-1" }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      subscribers: Array<{ userId: string; emailOptedOut: boolean; channels: Array<{ channelType: string }> }>;
    };
    expect(body.subscribers).toHaveLength(1);
    expect(body.subscribers[0]?.userId).toBe(USER);
    expect(body.subscribers[0]?.emailOptedOut).toBe(false);
    expect(body.subscribers[0]?.channels[0]?.channelType).toBe("email");

    // Clicking one-click alerts unsubscribe removes email delivery for tripwire subscribers too
    await t.run(async (ctx) => {
      await ctx.db.insert("users", { userId: USER, email: EMAIL, firstSeenAt: 1, lastSeenAt: 1 });
      await ctx.db.insert("notificationChannels", {
        userId: USER,
        channelType: "webhook",
        webhookEnvelope: "enc-hook",
        verified: true,
        linkedAt: 1,
      });
    });
    const alertsUnsubUrl = (await buildUnsubscribeUrl(USER, "alerts"))!;
    expect((await t.fetch(pathOf(alertsUnsubUrl), { method: "POST", body: "List-Unsubscribe=One-Click" })).status).toBe(200);
    const afterUnsub = (await (await t.fetch("/relay/investigations/tripwire-subscribers", {
      method: "POST",
      headers: { Authorization: "Bearer delivery-secret", "Content-Type": "application/json" },
      body: JSON.stringify({ investigationId: "inv-tripwire-sub-1" }),
    })).json()) as {
      subscribers: Array<{ userId: string; emailOptedOut: boolean; channels: Array<{ channelType: string; deliveryAttempt?: { sequence: number } }> }>;
    };
    expect(afterUnsub.subscribers).toHaveLength(1);
    expect(afterUnsub.subscribers[0]?.emailOptedOut).toBe(true);
    expect(afterUnsub.subscribers[0]?.channels.map((c) => c.channelType)).toEqual(["webhook"]);
    expect(afterUnsub.subscribers[0]?.channels[0]?.deliveryAttempt?.sequence).toBe(1);
  });
});

describe("v2 non-account contact unsubscribe (RFC 8058)", () => {
  test("v2 token carries doc id and list with zero PII and rejects tampering", async () => {
    const token = await signContactUnsubscribeToken("registration", "reg_doc_123");
    expect(token).toMatch(/^v2\.[A-Za-z0-9_-]+\.[0-9a-f]{64}$/);
    expect(token).not.toContain("@");
    expect(await verifyUnsubscribeToken(token)).toEqual({
      targetTable: "registration",
      docId: "reg_doc_123",
      list: "marketing",
    });

    const [version, , sig] = token!.split(".");
    const forgedPayload = Buffer.from(
      JSON.stringify({ t: "registration", id: "reg_other", l: "marketing" }),
    ).toString("base64url");
    expect(await verifyUnsubscribeToken(`${version}.${forgedPayload}.${sig}`)).toBeNull();
  });

  test("GET renders confirm page without mutating state, POST suppresses registration email without downgrading bounce", async () => {
    const t = convexTest(schema, modules);
    const regId = await t.run(async (ctx) =>
      ctx.db.insert("registrations", {
        email: "Waitlist@Acme.io",
        normalizedEmail: "waitlist@acme.io",
        registeredAt: 1,
      }),
    );

    const url = (await buildContactUnsubscribeUrl("registration", regId))!;
    expect(url).toContain("/email/unsubscribe?t=v2.");
    expect(url).not.toContain("waitlist@acme.io");

    const getRes = await t.fetch(pathOf(url), { method: "GET" });
    expect(getRes.status).toBe(200);
    expect(await getRes.text()).toContain("Unsubscribe");
    expect(await t.run((ctx) => ctx.db.query("emailSuppressions").collect())).toEqual([]);

    const postRes = await t.fetch(pathOf(url), {
      method: "POST",
      body: "List-Unsubscribe=One-Click",
    });
    expect(postRes.status).toBe(200);
    const suppressions = await t.run((ctx) => ctx.db.query("emailSuppressions").collect());
    expect(suppressions).toHaveLength(1);
    expect(suppressions[0]).toMatchObject({
      normalizedEmail: "waitlist@acme.io",
      reason: "unsubscribe",
      source: "one-click-unsubscribe:marketing:registration",
    });
    expect(typeof suppressions[0]?.unsubscribedAt).toBe("number");

    const repeat = await t.mutation(internal.emailUnsubscribe.applyContactUnsubscribe, {
      targetTable: "registration",
      docId: regId,
      list: "marketing",
    });
    expect(repeat).toEqual({ changed: 0 });

    const bouncedRegId = await t.run(async (ctx) => {
      await ctx.db.insert("emailSuppressions", {
        normalizedEmail: "bounced@acme.io",
        reason: "bounce",
        suppressedAt: 1,
        source: "resend-webhook:e1",
      });
      return ctx.db.insert("registrations", {
        email: "bounced@acme.io",
        normalizedEmail: "bounced@acme.io",
        registeredAt: 1,
      });
    });
    const bouncedToken = (await signContactUnsubscribeToken("registration", bouncedRegId))!;
    const aliasPost = await t.fetch(`/email/unsubscribe?token=${encodeURIComponent(bouncedToken)}`, {
      method: "POST",
      body: "List-Unsubscribe=One-Click",
    });
    expect(aliasPost.status).toBe(200);
    const bouncedRow = await t.run((ctx) =>
      ctx.db
        .query("emailSuppressions")
        .withIndex("by_normalized_email", (q) => q.eq("normalizedEmail", "bounced@acme.io"))
        .first(),
    );
    expect(bouncedRow?.reason).toBe("bounce");
    expect(typeof bouncedRow?.unsubscribedAt).toBe("number");
  });
});

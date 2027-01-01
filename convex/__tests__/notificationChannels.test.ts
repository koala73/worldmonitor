import { convexTest } from "convex-test";
import { afterEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "../_generated/api";
import schema from "../schema";
import { channelTypeValidator } from "../constants";
import {
  deactivateChannel,
  deactivateChannelForUser,
  deleteChannel,
  deleteChannelForUser,
} from "../notificationChannels";

const modules = import.meta.glob("../**/*.ts");
type TestUser = ReturnType<ReturnType<typeof convexTest>["withIdentity"]>;
const notificationChannelFns = (internal as any).notificationChannels;
const originalFetch = globalThis.fetch;
const originalUpstashUrl = process.env.UPSTASH_REDIS_REST_URL;
const originalUpstashToken = process.env.UPSTASH_REDIS_REST_TOKEN;
const originalRelaySecret = process.env.CONVEX_TENANT_RELAY_SECRET;
const originalDeliveryRelaySecret = process.env.CONVEX_NOTIFICATION_RELAY_SECRET;
const originalClerkSecret = process.env.CLERK_SECRET_KEY;

const USER = {
  subject: "user-tests-notification-channels",
  tokenIdentifier: "clerk|user-tests-notification-channels",
  email: "pro-user@example.com",
  emailVerified: true,
};

describe("delivery failure lifecycle", () => {
  async function setup() {
    vi.useFakeTimers();
    process.env.CONVEX_NOTIFICATION_RELAY_SECRET = "delivery-secret";
    const t = convexTest(schema, modules);
    const id = await t.run(ctx => ctx.db.insert("notificationChannels", {
      userId: USER.subject, channelType: "webhook", webhookEnvelope: "encrypted",
      verified: true, linkedAt: 1,
    }));
    const begin = async () => {
      const response = await t.fetch("/relay/channels", {
        method: "POST", headers: { Authorization: "Bearer delivery-secret", "Content-Type": "application/json" },
        body: JSON.stringify({ userId: USER.subject, deliveryChannels: ["webhook"] }),
      });
      const channels = await response.json();
      return channels.find((channel: { _id: string }) => channel._id === id)?.deliveryAttempt?.sequence as number | undefined;
    };
    const complete = (sequence: number | undefined, error?: string, linkedAt = 1) => t.fetch("/relay/delivery-result", {
      method: "POST",
      headers: { Authorization: "Bearer delivery-secret", "Content-Type": "application/json" },
      body: JSON.stringify({ userId: USER.subject, channelType: "webhook",
        delivery: { channelId: id, linkedAt, sequence, error: error ?? null } }),
    });
    const report = async (error?: string, linkedAt = 1) => complete(await begin(), error, linkedAt);
    return { t, id, begin, complete, report, row: () => t.run(ctx => ctx.db.get(id)) };
  }

  test("a lost success report cannot join the old streak after a new worker reads channels", async () => {
    const { begin, complete, report, row } = await setup();
    for (let i = 0; i < 9; i++) await report("HTTP 503");
    vi.setSystemTime(Date.now() + 25 * 60 * 60 * 1000);
    await begin(); // Provider succeeded, but its result was lost before Convex saw it.
    const restartedWorkerAttempt = await begin();
    await complete(restartedWorkerAttempt, "HTTP 503");
    expect(await row()).toMatchObject({ verified: true, deliveryFailure: { count: 1 } });
  });

  test("overlapping held and realtime attempts cannot disable before a delayed success", async () => {
    const { begin, complete, report, row } = await setup();
    for (let i = 0; i < 9; i++) await report("HTTP 503");
    vi.setSystemTime(Date.now() + 25 * 60 * 60 * 1000);
    const heldAttempt = await begin();
    const realtimeAttempt = await begin();
    await complete(realtimeAttempt, "HTTP 503");
    expect(await row()).toMatchObject({ verified: true, deliveryFailure: { count: 1 } });
    await complete(heldAttempt);
    expect(await row()).toMatchObject({ verified: true, deliveryFailure: { count: 1 } });
  });

  test("transient failures need both ten attempts and a 24 hour streak", async () => {
    vi.useFakeTimers();
    const { report, row } = await setup();
    for (let i = 0; i < 10; i++) expect((await report("DNS lookup failed")).status).toBe(200);
    expect(await row()).toMatchObject({ verified: true, deliveryFailure: { count: 10 } });
    vi.setSystemTime(Date.now() + 24 * 60 * 60 * 1000);
    await report("DNS lookup failed");
    expect(await row()).toMatchObject({ verified: false, deliveryFailure: { count: 11 } });
  });

  test("a success clears the streak and an old result cannot disable a re-saved channel", async () => {
    const { t, id, report, row } = await setup();
    await report("HTTP 503");
    await report();
    expect((await row())?.verified).toBe(true);
    expect((await row())?.deliveryFailure).toBeUndefined();
    await t.run(ctx => ctx.db.patch(id, { linkedAt: 2 }));
    await report("HTTP 401");
    expect((await row())?.verified).toBe(true);
  });

  test.each([401, 403, 404, 410])("HTTP %s disables once and schedules one notice", async status => {
    const { t, report, row } = await setup();
    await report(`HTTP ${status}`);
    expect((await row())?.verified).toBe(false);
    const first = await row();
    await report(`HTTP ${status}`);
    expect(await row()).toEqual(first);
    const scheduled = await t.run(ctx => ctx.db.system.query("_scheduled_functions").collect());
    expect(scheduled).toHaveLength(1);
  });

  test("elapsed time alone does not disable, and saving clears failure state", async () => {
    const { t, report, row } = await setup();
    await report("HTTP 503");
    vi.setSystemTime(Date.now() + 25 * 60 * 60 * 1000);
    await report("HTTP 503");
    expect((await row())?.verified).toBe(true);
    await seedEntitlement(t);
    await t.mutation(notificationChannelFns.setChannelForUser, {
      userId: USER.subject, channelType: "webhook", webhookEnvelope: "new-envelope",
    });
    expect((await row())?.verified).toBe(true);
    expect((await row())?.deliveryFailure).toBeUndefined();
    await report("HTTP 401");
    expect((await row())?.verified).toBe(true);
  });

  test("a successful digest batch resets a day-old realtime failure streak", async () => {
    const { t, id, begin, report, row } = await setup();
    for (let i = 0; i < 9; i++) await report("HTTP 503");
    vi.setSystemTime(Date.now() + 25 * 60 * 60 * 1000);
    const sequence = await begin();
    expect((await t.fetch("/relay/delivery-result", {
      method: "POST", headers: { Authorization: "Bearer delivery-secret", "Content-Type": "application/json" },
      body: JSON.stringify({ results: [{ userId: USER.subject, channelType: "webhook",
        delivery: { channelId: id, linkedAt: 1, sequence, error: null } }] }),
    })).status).toBe(200);
    await report("HTTP 503");
    expect(await row()).toMatchObject({ verified: true, deliveryFailure: { count: 1, firstFailedAt: Date.now() } });
  });

  test("duplicate completions count once and invalid batches cannot partially complete an attempt", async () => {
    const { t, id, begin, row } = await setup();
    let sequence = await begin();
    const send = (results: unknown[]) => t.fetch("/relay/delivery-result", {
      method: "POST", headers: { Authorization: "Bearer delivery-secret", "Content-Type": "application/json" },
      body: JSON.stringify({ results }),
    });
    const result = (error: string | null) => ({ userId: USER.subject, channelType: "webhook",
      delivery: { channelId: id, linkedAt: 1, sequence, error } });
    expect((await send([result("HTTP 503"), result(null), result("Request timed out")])).status).toBe(200);
    expect((await row())?.deliveryFailure).toMatchObject({ count: 1, lastError: "HTTP 503" });
    sequence = await begin();
    for (const invalid of [[], Array(101).fill(result(null)), [result(null), result("private host")]]) {
      expect((await send(invalid)).status).toBe(400);
      expect((await row())?.deliveryFailure?.count).toBe(1);
      expect((await row())?.deliveryAttempt?.pending).toBe(true);
    }
  });

  test("an older terminal result cannot disable after a newer success", async () => {
    const { begin, complete, row } = await setup();
    const older = await begin();
    const newer = await begin();
    await complete(newer);
    await complete(older, "HTTP 401");
    expect((await row())?.verified).toBe(true);
    expect((await row())?.deliveryFailure).toBeUndefined();
  });

  test("a lost acknowledgement can be replayed without incrementing the failure count", async () => {
    const { begin, complete, row } = await setup();
    const sequence = await begin();
    await complete(sequence, "HTTP 503");
    await complete(sequence, "HTTP 503");
    expect((await row())?.deliveryFailure?.count).toBe(1);
    await complete(await begin(), "HTTP 503");
    expect((await row())?.deliveryFailure?.count).toBe(2);
  });

  test("legacy reads stay read-only and legacy results cannot disable during rollout", async () => {
    const { t, id, begin, complete, row } = await setup();
    await t.run(ctx => ctx.db.patch(id, { deliveryFailure: {
      count: 9, firstFailedAt: Date.now() - 25 * 60 * 60 * 1000, lastError: "HTTP 503",
    } }));
    const before = await row();
    expect((await t.fetch("/relay/channels", {
      method: "POST", headers: { Authorization: "Bearer delivery-secret", "Content-Type": "application/json" },
      body: JSON.stringify({ userId: USER.subject }),
    })).status).toBe(200);
    expect(await row()).toEqual(before);
    await complete(undefined, "HTTP 401");
    expect(await row()).toEqual(before);
    await complete(await begin(), "HTTP 503");
    expect(await row()).toMatchObject({ verified: true, deliveryFailure: { count: 1 } });
  });

  test("only selected channels reserve attempts and invalid requests leave state intact", async () => {
    const { t, begin, complete, row } = await setup();
    const request = (deliveryChannels: unknown, authorized = true) => t.fetch("/relay/channels", {
      method: "POST", headers: { "Content-Type": "application/json", ...(authorized ? { Authorization: "Bearer delivery-secret" } : {}) },
      body: JSON.stringify({ userId: USER.subject, deliveryChannels }),
    });
    expect((await request(["slack"])).status).toBe(200);
    expect((await row())?.deliveryAttempt).toBeUndefined();
    await begin();
    const before = await row();
    expect((await request(["webhook"], false)).status).toBe(401);
    for (const invalid of [null, "webhook", ["unknown"], Array(9).fill("webhook")]) {
      expect((await request(invalid)).status).toBe(400);
    }
    for (const invalid of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect((await complete(invalid, "HTTP 401")).status).toBe(400);
    }
    expect(await row()).toEqual(before);
  });

  test("rejects untrusted callers and unsanitized error details", async () => {
    const { t, report, row } = await setup();
    const response = await t.fetch("/relay/delivery-result", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({}),
    });
    expect(response.status).toBe(401);
    expect((await report("DNS failure at private.example?token=secret")).status).toBe(400);
    expect((await row())?.verified).toBe(true);
    expect((await row())?.deliveryFailure).toBeUndefined();
  });

  test.each([false, true])("scheduled notice uses the account address and stable idempotency after retry=%s", async retry => {
    const { t, report } = await setup();
    const oldKey = process.env.RESEND_API_KEY;
    process.env.CLERK_SECRET_KEY = "test-clerk";
    process.env.RESEND_API_KEY = "test-resend";
    const sends: Array<{ headers: Headers; body: Record<string, unknown> }> = [];
    globalThis.fetch = vi.fn(async (url, init) => {
      if (String(url).startsWith("https://api.clerk.com/")) return Response.json({
        id: USER.subject, primary_email_address_id: "primary",
        email_addresses: [{ id: "primary", email_address: "account@example.com", verification: { status: "verified" } }],
      });
      expect(String(url)).toBe("https://api.resend.com/emails");
      sends.push({ headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) });
      if (retry && sends.length === 1) return Response.json({ error: "temporary" }, { status: 503 });
      return Response.json({ id: "email-1" });
    });
    try {
      await report("HTTP 401");
      await report("HTTP 401");
      await t.finishAllScheduledFunctions(vi.runAllTimers);
      expect(sends).toHaveLength(retry ? 2 : 1);
      expect(sends[0].body.to).toEqual(["account@example.com"]);
      expect(sends[0].body.text).toContain("HTTP 401");
      expect(sends[0].body.text).toContain("/dashboard?settings=notifications");
      expect(sends[0].headers.get("Idempotency-Key")).toMatch(/^channel-disabled-/);
      expect(new Set(sends.map(send => send.headers.get("Idempotency-Key"))).size).toBe(1);
    } finally {
      if (oldKey === undefined) delete process.env.RESEND_API_KEY;
      else process.env.RESEND_API_KEY = oldKey;
    }
  });
});

describe("notificationChannels legacy alert-rule delivery validation", () => {
  test.each(["all", "high"])("returns recovery guidance without saving realtime + %s", async sensitivity => {
    process.env.CONVEX_TENANT_RELAY_SECRET = "relay-secret";
    const t = convexTest(schema, modules);
    const id = await t.run(ctx => ctx.db.insert("alertRules", {
      userId: USER.subject,
      variant: "full",
      enabled: true,
      eventTypes: [],
      sensitivity: "critical",
      channels: [],
      digestMode: "realtime",
      updatedAt: 1,
    }));
    const before = await t.run(ctx => ctx.db.get(id));
    const save = (value: string) => t.fetch("/relay/notification-channels", {
      method: "POST",
      headers: { Authorization: "Bearer relay-secret", "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "set-alert-rules",
        userId: USER.subject,
        variant: "full",
        enabled: false,
        eventTypes: [],
        sensitivity: value,
        channels: [],
      }),
    });

    const rejected = await save(sensitivity);
    expect(rejected.status).toBe(400);
    expect(await rejected.json()).toEqual({
      error: "INCOMPATIBLE_DELIVERY",
      message: "Real-time delivery is for Critical events only. "
        + "To receive High or All events, choose a digest cadence (Daily, Twice daily, or Weekly).",
    });
    expect(await t.run(ctx => ctx.db.get(id))).toEqual(before);

    const recovered = await save("critical");
    expect(recovered.status).toBe(200);
    expect(await recovered.json()).toEqual({ ok: true, enabled: false });
    expect(await t.run(ctx => ctx.db.get(id))).toMatchObject({ enabled: false, sensitivity: "critical" });
  });
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalUpstashUrl === undefined) delete process.env.UPSTASH_REDIS_REST_URL;
  else process.env.UPSTASH_REDIS_REST_URL = originalUpstashUrl;
  if (originalUpstashToken === undefined) delete process.env.UPSTASH_REDIS_REST_TOKEN;
  else process.env.UPSTASH_REDIS_REST_TOKEN = originalUpstashToken;
  if (originalRelaySecret === undefined) delete process.env.CONVEX_TENANT_RELAY_SECRET;
  else process.env.CONVEX_TENANT_RELAY_SECRET = originalRelaySecret;
  if (originalDeliveryRelaySecret === undefined) delete process.env.CONVEX_NOTIFICATION_RELAY_SECRET;
  else process.env.CONVEX_NOTIFICATION_RELAY_SECRET = originalDeliveryRelaySecret;
  if (originalClerkSecret === undefined) delete process.env.CLERK_SECRET_KEY;
  else process.env.CLERK_SECRET_KEY = originalClerkSecret;
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function seedEntitlement(
  t: ReturnType<typeof convexTest>,
  tier = 1,
  validUntil = Date.now() + 30 * 24 * 60 * 60 * 1000,
) {
  await t.run(async (ctx) => {
    const existing = await ctx.db
      .query("entitlements")
      .withIndex("by_userId", (q) => q.eq("userId", USER.subject))
      .unique();
    const entitlement = {
      userId: USER.subject,
      planKey: tier >= 1 ? "pro_monthly" : "free",
      features: {
        tier,
        maxDashboards: 10,
        apiAccess: true,
        apiRateLimit: 1000,
        prioritySupport: true,
        exportFormats: ["json", "csv"],
      },
      validUntil,
      updatedAt: Date.now(),
    };
    if (existing) {
      await ctx.db.replace(existing._id, entitlement);
    } else {
      await ctx.db.insert("entitlements", entitlement);
    }
  });
}

describe("notificationChannels — Convex entitlement gate", () => {
  // Creation paths gate on the caller's alert-ladder channel set (#4273):
  // the free set (web push + email) is open to every account, everything
  // else is a structured upgrade denial. Identity-scoped internals since the
  // public surface was retired; production writes go through the edge relay.
  // Deletion/deactivation are internal and ungated — covered by the "live
  // delete/deactivate" suite below (#8430).
  const guardedMutations: Array<[string, (asUser: TestUser) => Promise<unknown>]> = [
    ["setChannel (slack)", (asUser: TestUser) =>
      asUser.mutation(internal.notificationChannels.setChannel, {
        channelType: "slack",
        webhookEnvelope: "enc",
      })],
    ["createPairingToken", (asUser: TestUser) =>
      asUser.mutation(internal.notificationChannels.createPairingToken, {
        variant: "full",
      })],
  ];

  describe.each([
    ["missing", async (_t: ReturnType<typeof convexTest>) => {
      // Intentionally leave the entitlement table empty.
    }],
    ["expired", (t: ReturnType<typeof convexTest>) =>
      seedEntitlement(t, 1, Date.now() - 1_000)],
    ["tier-0", (t: ReturnType<typeof convexTest>) => seedEntitlement(t, 0)],
  ])("%s entitlement", (_entitlementState, arrangeEntitlement) => {
    test.each(guardedMutations)(
      "%s rejects an authenticated non-Pro caller with the ladder denial",
      async (_name, invoke) => {
        const t = convexTest(schema, modules);
        await arrangeEntitlement(t);
        const asUser = t.withIdentity(USER);

        await expect(invoke(asUser)).rejects.toThrow(
          /ALERT_CHANNEL_UPGRADE_REQUIRED/,
        );
      },
    );

    test("email channel creation is on the free ladder and succeeds (#4273)", async () => {
      const t = convexTest(schema, modules);
      await arrangeEntitlement(t);
      const asUser = t.withIdentity({ ...USER, email: "free-user@example.com", emailVerified: true });

      await asUser.mutation(internal.notificationChannels.setChannel, {
        channelType: "email",
        email: "free-user@example.com",
      });
      const channels = await t.run(async (ctx) =>
        ctx.db
          .query("notificationChannels")
          .withIndex("by_user_channel", (q) => q.eq("userId", USER.subject).eq("channelType", "email"))
          .collect(),
      );
      expect(channels).toHaveLength(1);
    });
  });

  test("claimPairingToken rejects a token whose owner is no longer Pro", async () => {
    const t = convexTest(schema, modules);
    await seedEntitlement(t);
    const asProUser = t.withIdentity(USER);
    const pairing = await asProUser.mutation(
      internal.notificationChannels.createPairingToken,
      { variant: "full" },
    );
    await t.mutation(internal.notificationChannels.stagePairingToken, { token: pairing.token, chatId: "12345" });
    await seedEntitlement(t, 1, Date.now() - 1_000);

    await expect(
      t.mutation(internal.notificationChannels.claimPairingToken, {
        token: pairing.token,
        chatId: "12345",
      }),
    ).resolves.toEqual({ ok: false, reason: "PRO_REQUIRED" });

    const state = await t.run(async (ctx) => ({
      token: await ctx.db
        .query("telegramPairingTokens")
        .withIndex("by_token", (q) => q.eq("token", pairing.token))
        .unique(),
      channels: await ctx.db
        .query("notificationChannels")
        .withIndex("by_user", (q) => q.eq("userId", USER.subject))
        .collect(),
    }));
    expect(state.token?.used).toBe(false);
    expect(state.channels).toEqual([]);
  });

  test("PRO callers retain access to every entitlement-gated identity-scoped mutation", async () => {
    const t = convexTest(schema, modules);
    await seedEntitlement(t);
    const asProUser = t.withIdentity(USER);

    await asProUser.mutation(internal.notificationChannels.setChannel, {
      channelType: "email",
      email: "pro-user@example.com",
    });
    const pairing = await asProUser.mutation(
      internal.notificationChannels.createPairingToken,
      { variant: "full" },
    );
    await t.mutation(internal.notificationChannels.stagePairingToken, { token: pairing.token, chatId: "12345" });
    const claimed = await t.mutation(
      internal.notificationChannels.claimPairingToken,
      { token: pairing.token, chatId: "12345" },
    );

    const channels = await asProUser.query(
      api.notificationChannels.getChannels,
      {},
    );
    expect(pairing.token).toHaveLength(43);
    expect(claimed).toEqual({ ok: true, reason: null });
    expect(channels).toMatchObject([
      { channelType: "email", email: "pro-user@example.com", verified: true },
      { channelType: "telegram", chatId: "12345", verified: true },
    ]);
  });
});

describe("notificationChannels — live delete/deactivate (ungated)", () => {
  test("deleteChannelForUser works without Pro and scopes to the target user", async () => {
    const t = convexTest(schema, modules);
    const otherUser = "user-tests-notification-channels-other";
    await t.run(async (ctx) => {
      for (const userId of [USER.subject, otherUser]) {
        await ctx.db.insert("notificationChannels", {
          userId,
          channelType: "email",
          email: `${userId}@example.com`,
          verified: true,
          linkedAt: Date.now(),
        });
        await ctx.db.insert("alertRules", {
          userId,
          variant: "full",
          enabled: true,
          eventTypes: [],
          sensitivity: "high",
          channels: ["email", "telegram"],
          updatedAt: Date.now(),
        });
      }
    });

    await t.mutation(notificationChannelFns.deleteChannelForUser, {
      userId: USER.subject,
      channelType: "email",
    });

    await t.run(async (ctx) => {
      const remaining = await ctx.db.query("notificationChannels").collect();
      expect(remaining).toHaveLength(1);
      expect(remaining[0]).toMatchObject({
        userId: otherUser,
        channelType: "email",
      });
      const rules = await ctx.db.query("alertRules").collect();
      const mine = rules.find((r) => r.userId === USER.subject)!;
      const theirs = rules.find((r) => r.userId === otherUser)!;
      expect(mine.channels).toEqual(["telegram"]);
      expect(theirs.channels).toEqual(["email", "telegram"]);
    });
  });

  test("webhook signing secret is stored, hidden from the settings read and served to delivery", async () => {
    process.env.CONVEX_TENANT_RELAY_SECRET = "relay-secret";
    process.env.CONVEX_NOTIFICATION_RELAY_SECRET = "delivery-secret";
    const t = convexTest(schema, modules);
    await seedEntitlement(t);
    const post = (path: string, secret: string, body: Record<string, unknown>) => t.fetch(path, {
      method: "POST",
      headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

    const set = await post("/relay/notification-channels", "relay-secret", {
      action: "set-channel",
      userId: USER.subject,
      channelType: "webhook",
      webhookEnvelope: "v1:url-envelope",
      webhookSecret: "v1:secret-envelope",
    });
    expect(set.status).toBe(200);

    const settings = await (await post("/relay/notification-channels", "relay-secret", {
      action: "get",
      userId: USER.subject,
    })).json() as { channels: Array<Record<string, unknown>> };
    const webhook = settings.channels.find((c) => c.channelType === "webhook")!;
    expect(webhook.webhookSigned).toBe(true);
    expect(webhook).not.toHaveProperty("webhookSecret");
    expect(webhook).not.toHaveProperty("webhookEnvelope");
    const direct = await t.withIdentity(USER).query(api.notificationChannels.getChannels, {});
    expect(direct).toEqual(settings.channels);

    const delivery = await (await post("/relay/channels", "delivery-secret", { userId: USER.subject })).json() as Array<Record<string, unknown>>;
    expect(delivery.find((c) => c.channelType === "webhook")).toMatchObject({
      webhookSecret: "v1:secret-envelope",
      webhookEnvelope: "v1:url-envelope",
    });
  });

  test("a non-webhook set-channel cannot smuggle a signing secret", async () => {
    process.env.CONVEX_TENANT_RELAY_SECRET = "relay-secret";
    const t = convexTest(schema, modules);
    await seedEntitlement(t);
    const res = await t.fetch("/relay/notification-channels", {
      method: "POST",
      headers: { Authorization: "Bearer relay-secret", "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "set-channel",
        userId: USER.subject,
        channelType: "slack",
        webhookEnvelope: "v1:slack-envelope",
        webhookSecret: "v1:secret-envelope",
      }),
    });
    expect(res.status).toBe(200);
    await t.run(async (ctx) => {
      const [slack] = await ctx.db.query("notificationChannels").collect();
      expect(slack).not.toHaveProperty("webhookSecret");
    });
  });

  test("relay delete-channel removes the channel without a Pro entitlement", async () => {
    process.env.CONVEX_TENANT_RELAY_SECRET = "relay-secret";
    const t = convexTest(schema, modules);
    await t.run(async (ctx) => {
      await ctx.db.insert("notificationChannels", {
        userId: USER.subject,
        channelType: "webhook",
        webhookEnvelope: "encrypted",
        verified: true,
        linkedAt: Date.now(),
      });
      await ctx.db.insert("alertRules", {
        userId: USER.subject,
        variant: "full",
        enabled: true,
        eventTypes: [],
        sensitivity: "high",
        channels: ["webhook", "email"],
        updatedAt: Date.now(),
      });
    });

    const response = await t.fetch("/relay/notification-channels", {
      method: "POST",
      headers: {
        Authorization: "Bearer relay-secret",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        action: "delete-channel",
        userId: USER.subject,
        channelType: "webhook",
      }),
    });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true });

    expect(
      await t.query(notificationChannelFns.getChannelsByUserId, {
        userId: USER.subject,
      }),
    ).toEqual([]);
    await t.run(async (ctx) => {
      const rule = await ctx.db
        .query("alertRules")
        .withIndex("by_user", (q) => q.eq("userId", USER.subject))
        .unique();
      expect(rule?.channels).toEqual(["email"]);
    });
  });

  test("relay deactivate marks the channel unverified without Pro", async () => {
    process.env.CONVEX_NOTIFICATION_RELAY_SECRET = "delivery-secret";
    const t = convexTest(schema, modules);
    await t.run(async (ctx) => {
      await ctx.db.insert("notificationChannels", {
        userId: USER.subject,
        channelType: "telegram",
        chatId: "12345",
        verified: true,
        linkedAt: Date.now(),
      });
    });

    const response = await t.fetch("/relay/deactivate", {
      method: "POST",
      headers: {
        Authorization: "Bearer delivery-secret",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        userId: USER.subject,
        channelType: "telegram",
      }),
    });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true });

    expect(
      await t.query(notificationChannelFns.getChannelsByUserId, {
        userId: USER.subject,
      }),
    ).toMatchObject([{ channelType: "telegram", verified: false }]);
  });

  test("a Teams channel round-trips through set-channel, alert rules and relay deactivate (#9215)", async () => {
    process.env.CONVEX_TENANT_RELAY_SECRET = "relay-secret";
    process.env.CONVEX_NOTIFICATION_RELAY_SECRET = "delivery-secret";
    const t = convexTest(schema, modules);
    await seedEntitlement(t);
    const post = (path: string, secret: string, body: Record<string, unknown>) => t.fetch(path, {
      method: "POST",
      headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

    const set = await post("/relay/notification-channels", "relay-secret", {
      action: "set-channel",
      userId: USER.subject,
      channelType: "teams",
      webhookEnvelope: "v1:teams-envelope",
      webhookSecret: "v1:secret-envelope",
    });
    expect(set.status).toBe(200);
    await expect(set.json()).resolves.toMatchObject({ ok: true, isNew: true });

    const rules = await post("/relay/notification-channels", "relay-secret", {
      action: "set-alert-rules",
      userId: USER.subject,
      variant: "full",
      enabled: true,
      eventTypes: [],
      sensitivity: "critical",
      channels: ["teams"],
    });
    expect(rules.status).toBe(200);

    const delivery = await (await post("/relay/channels", "delivery-secret", { userId: USER.subject })).json() as Array<Record<string, unknown>>;
    const teams = delivery.find((c) => c.channelType === "teams");
    expect(teams).toMatchObject({ channelType: "teams", webhookEnvelope: "v1:teams-envelope", verified: true });
    expect(teams).not.toHaveProperty("webhookSecret");

    const deactivate = await post("/relay/deactivate", "delivery-secret", { userId: USER.subject, channelType: "teams" });
    expect(deactivate.status).toBe(200);
    expect(
      await t.query(notificationChannelFns.getChannelsByUserId, { userId: USER.subject }),
    ).toMatchObject([{ channelType: "teams", verified: false }]);
    await t.run(async (ctx) => {
      const rule = await ctx.db
        .query("alertRules")
        .withIndex("by_user", (q) => q.eq("userId", USER.subject))
        .unique();
      expect(rule?.channels).toEqual(["teams"]);
    });
  });

  test("relay deactivate turns off a generic webhook whose endpoint is gone (#9264)", async () => {
    process.env.CONVEX_NOTIFICATION_RELAY_SECRET = "delivery-secret";
    const t = convexTest(schema, modules);
    await t.run(async (ctx) => {
      await ctx.db.insert("notificationChannels", {
        userId: USER.subject,
        channelType: "webhook",
        webhookEnvelope: "v1:webhook-envelope",
        verified: true,
        linkedAt: Date.now(),
      });
    });

    const response = await t.fetch("/relay/deactivate", {
      method: "POST",
      headers: { Authorization: "Bearer delivery-secret", "Content-Type": "application/json" },
      body: JSON.stringify({ userId: USER.subject, channelType: "webhook" }),
    });
    expect(response.status).toBe(200);
    expect(
      await t.query(notificationChannelFns.getChannelsByUserId, { userId: USER.subject }),
    ).toMatchObject([{ channelType: "webhook", verified: false }]);
  });

  test("relay deactivate leaves a link the user made after the refused send (#12996)", async () => {
    process.env.CONVEX_NOTIFICATION_RELAY_SECRET = "delivery-secret";
    const t = convexTest(schema, modules);
    const link = (linkedAt: number) => t.run((ctx) => ctx.db.insert("notificationChannels", {
      userId: USER.subject, channelType: "telegram", chatId: "12345", verified: true, linkedAt,
    }));
    const deactivate = async (of: Record<string, unknown>) => (await t.fetch("/relay/deactivate", {
      method: "POST",
      headers: { Authorization: "Bearer delivery-secret", "Content-Type": "application/json" },
      body: JSON.stringify({ userId: USER.subject, channelType: "telegram", ...of }),
    })).status;
    const verified = () => t.run(async (ctx) => (await ctx.db.query("notificationChannels").unique())?.verified);

    const oldId = await link(1000);
    // Pairing again reuses the row, and disconnecting first makes a new one.
    await t.run((ctx) => ctx.db.patch(oldId, { linkedAt: 2000 }));
    expect(await deactivate({ channelId: oldId, linkedAt: 1000 })).toBe(200);
    expect(await verified()).toBe(true);
    await t.run((ctx) => ctx.db.delete(oldId));
    const newId = await link(2000);
    expect(await deactivate({ channelId: oldId, linkedAt: 2000 })).toBe(200);
    expect(await verified()).toBe(true);

    for (const malformed of [{ channelId: 1 }, { linkedAt: "2000" }, { channelId: null }]) {
      expect(await deactivate(malformed)).toBe(400);
    }
    expect(await verified()).toBe(true);

    expect(await deactivate({ channelId: newId, linkedAt: 2000 })).toBe(200);
    expect(await verified()).toBe(false);
  });

  test("relay deactivate accepts every channel type the schema stores, and nothing else", async () => {
    process.env.CONVEX_NOTIFICATION_RELAY_SECRET = "delivery-secret";
    const t = convexTest(schema, modules);
    const deactivate = (channelType: string) => t.fetch("/relay/deactivate", {
      method: "POST",
      headers: { Authorization: "Bearer delivery-secret", "Content-Type": "application/json" },
      body: JSON.stringify({ userId: USER.subject, channelType }),
    });
    for (const { value } of channelTypeValidator.members) {
      expect((await deactivate(value)).status, value).toBe(200);
    }
    for (const unknown of ["sms", "", "WEBHOOK", "__proto__"]) {
      expect((await deactivate(unknown)).status, unknown).toBe(400);
    }
  });

  test("deleteChannel and deactivateChannel are internal, not public", () => {
    const deleteRegistered = deleteChannel as unknown as {
      isInternal?: boolean;
      isPublic?: boolean;
    };
    const deactivateRegistered = deactivateChannel as unknown as {
      isInternal?: boolean;
      isPublic?: boolean;
    };
    expect(deleteRegistered.isInternal).toBe(true);
    expect(deleteRegistered.isPublic).toBeUndefined();
    expect(deactivateRegistered.isInternal).toBe(true);
    expect(deactivateRegistered.isPublic).toBeUndefined();
    expect(deleteChannelForUser.isInternal).toBe(true);
    expect(deactivateChannelForUser.isInternal).toBe(true);
  });
});

describe("notificationChannels — durable first-connect welcome", () => {
  function installQueueMock() {
    process.env.UPSTASH_REDIS_REST_URL = "https://upstash.test";
    process.env.UPSTASH_REDIS_REST_TOKEN = "upstash-token";
    // Mint a fresh Response per call: a shared instance's body can only be
    // consumed once, so a second successful enqueue in the same test would
    // read an already-consumed body and spawn a spurious retry chain.
    return vi.spyOn(globalThis, "fetch").mockImplementation(
      async () => Response.json({ result: 1 }),
    );
  }

  function queuedEvent(fetchMock: ReturnType<typeof installQueueMock>) {
    const [input, init] = fetchMock.mock.calls[0]!;
    const command = JSON.parse(String(init?.body)) as unknown[];
    return {
      url: String(input),
      init,
      command,
      message: JSON.parse(String(command[5])),
    };
  }

  test("schedules an email welcome with the channel insert and not on retry", async () => {
    vi.useFakeTimers();
    const fetchMock = installQueueMock();
    const t = convexTest(schema, modules);
    await seedEntitlement(t);

    await expect(t.mutation(notificationChannelFns.setChannelForUser, {
      userId: USER.subject,
      channelType: "email",
      email: "first-connect@example.com",
      verifiedAccountEmail: "first-connect@example.com",
      scheduleWelcome: true,
    })).resolves.toEqual({ isNew: true });
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(queuedEvent(fetchMock)).toMatchObject({
      url: "https://upstash.test",
      init: {
        method: "POST",
        headers: {
          Authorization: "Bearer upstash-token",
          "User-Agent": "worldmonitor-convex/1.0",
          "Content-Type": "application/json",
        },
      },
      command: [
        "EVAL",
        expect.stringMatching(/redis\.call\('TYPE'[\s\S]*redis\.pcall\('LPUSH'[\s\S]*redis\.call\('DEL'/),
        2,
        expect.stringMatching(/^wm:channel-welcome:/),
        "wm:events:queue:welcome-v2",
        expect.any(String),
        86400,
      ],
      message: {
        eventType: "channel_welcome",
        userId: USER.subject,
        channelType: "email",
        welcomeId: expect.any(String),
      },
    });

    await expect(t.mutation(notificationChannelFns.setChannelForUser, {
      userId: USER.subject,
      channelType: "email",
      email: "first-connect@example.com",
      verifiedAccountEmail: "first-connect@example.com",
      scheduleWelcome: true,
    })).resolves.toEqual({ isNew: false });
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test("negotiates and schedules through the registered relay", async () => {
    vi.useFakeTimers();
    const fetchMock = installQueueMock();
    process.env.CONVEX_TENANT_RELAY_SECRET = "relay-secret";
    const t = convexTest(schema, modules);
    // The slack channel below sits past the free ladder (#4273), so the
    // relay caller must hold a paid entitlement — in production the edge
    // gate guarantees that before this action is reached.
    await seedEntitlement(t);
    const headers = {
      Authorization: "Bearer relay-secret",
      "Content-Type": "application/json",
    };

    const capability = await t.fetch("/relay/notification-channels", {
      method: "POST",
      headers,
      body: JSON.stringify({
        action: "welcome-scheduling-capability",
        userId: USER.subject,
      }),
    });
    expect(capability.status).toBe(200);
    await expect(capability.json()).resolves.toEqual({
      durableWelcomeScheduling: true,
    });

    const mutation = await t.fetch("/relay/notification-channels", {
      method: "POST",
      headers,
      body: JSON.stringify({
        action: "set-channel",
        userId: USER.subject,
        channelType: "slack",
        webhookEnvelope: "encrypted-slack-credential",
        scheduleWelcome: true,
      }),
    });
    expect(mutation.status).toBe(200);
    await expect(mutation.json()).resolves.toEqual({
      ok: true,
      isNew: true,
      durableWelcomeScheduling: true,
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(queuedEvent(fetchMock).message).toEqual({
      eventType: "channel_welcome",
      userId: USER.subject,
      channelType: "slack",
      welcomeId: expect.any(String),
    });
  });

  test("does not turn a same-endpoint web-push retry into a new connection", async () => {
    vi.useFakeTimers();
    const fetchMock = installQueueMock();
    const t = convexTest(schema, modules);
    const args = {
      userId: USER.subject,
      endpoint: "https://fcm.googleapis.com/push/subscription-1",
      p256dh: "p256dh",
      auth: "auth",
      userAgent: "Chrome",
      scheduleWelcome: true,
    };

    await expect(t.mutation(
      notificationChannelFns.setWebPushChannelForUser,
      args,
    )).resolves.toEqual({ isNew: true });
    await expect(t.mutation(
      notificationChannelFns.setWebPushChannelForUser,
      args,
    )).resolves.toEqual({ isNew: false });
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(queuedEvent(fetchMock).message).toEqual({
      eventType: "channel_welcome",
      userId: USER.subject,
      channelType: "web_push",
      welcomeId: expect.any(String),
    });
  });

  test("preserves the old-edge relay response without scheduling a duplicate", async () => {
    vi.useFakeTimers();
    const fetchMock = installQueueMock();
    process.env.CONVEX_TENANT_RELAY_SECRET = "relay-secret";
    const t = convexTest(schema, modules);
    await seedEntitlement(t);

    const response = await t.fetch("/relay/notification-channels", {
      method: "POST",
      headers: {
        Authorization: "Bearer relay-secret",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        action: "set-channel",
        userId: USER.subject,
        channelType: "slack",
        webhookEnvelope: "encrypted-slack-credential",
      }),
    });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      ok: true,
      isNew: true,
      durableWelcomeScheduling: false,
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    expect(fetchMock).not.toHaveBeenCalled();
  });

  test("retries a transient enqueue failure with the same atomic dedupe key", async () => {
    vi.useFakeTimers();
    const fetchMock = installQueueMock();
    fetchMock.mockRejectedValueOnce(new Error("temporary Upstash timeout"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const t = convexTest(schema, modules);
    await seedEntitlement(t);

    await expect(t.mutation(notificationChannelFns.setChannelForUser, {
      userId: USER.subject,
      channelType: "email",
      email: "retry-enqueue@example.com",
      verifiedAccountEmail: "retry-enqueue@example.com",
      scheduleWelcome: true,
    })).resolves.toEqual({ isNew: true });
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const commands = fetchMock.mock.calls.map(([, init]) =>
      JSON.parse(String(init?.body)) as unknown[]
    );
    expect(commands[0]?.[3]).toMatch(/^wm:channel-welcome:/);
    expect(commands[1]?.[3]).toBe(commands[0]?.[3]);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  test("treats an ambiguous committed enqueue as a deduplicated success", async () => {
    vi.useFakeTimers();
    const fetchMock = installQueueMock();
    fetchMock
      .mockRejectedValueOnce(new Error("response lost after atomic enqueue"))
      .mockResolvedValueOnce(Response.json({ result: 0 }));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const t = convexTest(schema, modules);
    await seedEntitlement(t);

    await expect(t.mutation(notificationChannelFns.setChannelForUser, {
      userId: USER.subject,
      channelType: "email",
      email: "ambiguous-enqueue@example.com",
      verifiedAccountEmail: "ambiguous-enqueue@example.com",
      scheduleWelcome: true,
    })).resolves.toEqual({ isNew: true });
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const commands = fetchMock.mock.calls.map(([, init]) =>
      JSON.parse(String(init?.body)) as unknown[]
    );
    expect(commands[1]?.[3]).toBe(commands[0]?.[3]);
    expect(commands[1]?.[0]).toBe("EVAL");
  });

  test("retries after an atomic enqueue error without poisoning the claim", async () => {
    vi.useFakeTimers();
    process.env.UPSTASH_REDIS_REST_URL = "https://upstash.test";
    process.env.UPSTASH_REDIS_REST_TOKEN = "upstash-token";
    const claims = new Set<string>();
    const queuedMessages: string[] = [];
    let failNextPush = true;
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(
      async (_input, init) => {
        const command = JSON.parse(String(init?.body)) as unknown[];
        const script = String(command[1]);
        const claimKey = String(command[3]);
        const message = String(command[5]);
        if (claims.has(claimKey)) return Response.json({ result: 0 });
        claims.add(claimKey);
        if (failNextPush) {
          failNextPush = false;
          const pushIndex = script.indexOf("redis.pcall('LPUSH'");
          const cleanupIndex = script.indexOf("redis.call('DEL'", pushIndex);
          if (pushIndex >= 0 && cleanupIndex > pushIndex) {
            claims.delete(claimKey);
          }
          return Response.json({ result: -2 });
        }
        queuedMessages.unshift(message);
        return Response.json({ result: queuedMessages.length });
      },
    );
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const t = convexTest(schema, modules);
    await seedEntitlement(t);

    await expect(t.mutation(notificationChannelFns.setChannelForUser, {
      userId: USER.subject,
      channelType: "email",
      email: "script-error@example.com",
      verifiedAccountEmail: "script-error@example.com",
      scheduleWelcome: true,
    })).resolves.toEqual({ isNew: true });
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(claims.size).toBe(1);
    expect(queuedMessages).toHaveLength(1);
    expect(JSON.parse(queuedMessages[0]!)).toMatchObject({
      eventType: "channel_welcome",
      userId: USER.subject,
    });
  });

  test("drops a retry after its channel connection has been replaced", async () => {
    vi.useFakeTimers();
    const fetchMock = installQueueMock();
    const t = convexTest(schema, modules);
    await seedEntitlement(t);

    await expect(t.mutation(notificationChannelFns.setChannelForUser, {
      userId: USER.subject,
      channelType: "email",
      email: "old-connection@example.com",
      verifiedAccountEmail: "old-connection@example.com",
      scheduleWelcome: true,
    })).resolves.toEqual({ isNew: true });
    await t.run(async (ctx) => {
      const oldChannel = await ctx.db
        .query("notificationChannels")
        .withIndex("by_user_channel", (q) =>
          q.eq("userId", USER.subject).eq("channelType", "email"),
        )
        .unique();
      if (!oldChannel) throw new Error("missing scheduled channel");
      await ctx.db.delete(oldChannel._id);
      await ctx.db.insert("notificationChannels", {
        userId: USER.subject,
        channelType: "email",
        email: "replacement@example.com",
        verified: true,
        linkedAt: Date.now(),
      });
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    expect(fetchMock).not.toHaveBeenCalled();
  });

  test("cleans up all prior web-push owners without reading unrelated channels", async () => {
    // Allow the caller and matching subscriptions, but not a full channel scan.
    const t = convexTest({ schema, modules, transactionLimits: { documentsRead: 8 } });
    const endpoint = "https://fcm.googleapis.com/push/shared";
    const push = { channelType: "web_push" as const, endpoint, p256dh: "key", auth: "auth", verified: true, linkedAt: 1 };
    const { caller, first, second, email } = await t.run(async ({ db }) => {
      for (let i = 0; i < 16; i++) {
        await db.insert("notificationChannels", { ...push, userId: `other-${i}`, endpoint: `${endpoint}-${i}` });
      }
      return {
        caller: await db.insert("notificationChannels", { ...push, userId: USER.subject }),
        first: await db.insert("notificationChannels", { ...push, userId: "prior-1" }),
        second: await db.insert("notificationChannels", { ...push, userId: "prior-2" }),
        email: await db.insert("notificationChannels", {
          userId: "prior-1", channelType: "email", email: "prior@example.com", verified: true, linkedAt: 1,
        }),
      };
    });

    await expect(t.mutation(internal.notificationChannels.setWebPushChannelForUser, {
      userId: USER.subject, endpoint, p256dh: "rotated", auth: "auth",
    })).resolves.toEqual({ isNew: false });
    await t.run(async ({ db }) => {
      expect(await db.get(caller)).toMatchObject({ endpoint, p256dh: "rotated" });
      expect(await db.get(first)).toBeNull();
      expect(await db.get(second)).toBeNull();
      expect(await db.get(email)).not.toBeNull();
      expect(await db.query("notificationChannels").withIndex("by_user", q => q.eq("userId", "other-0")).unique())
        .toMatchObject({ endpoint: `${endpoint}-0` });
    });
  });

  test("transfers a shared endpoint to another account as a fresh connection", async () => {
    vi.useFakeTimers();
    const fetchMock = installQueueMock();
    const t = convexTest(schema, modules);
    await seedEntitlement(t);
    const endpoint = "https://fcm.googleapis.com/push/shared-device";
    const otherUser = "user-tests-notification-channels-b";

    await expect(t.mutation(notificationChannelFns.setWebPushChannelForUser, {
      userId: USER.subject,
      endpoint,
      p256dh: "p256dh-a",
      auth: "auth-a",
      scheduleWelcome: true,
    })).resolves.toEqual({ isNew: true });
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    await expect(t.mutation(notificationChannelFns.setWebPushChannelForUser, {
      userId: otherUser,
      endpoint,
      p256dh: "p256dh-b",
      auth: "auth-b",
      scheduleWelcome: true,
    })).resolves.toEqual({ isNew: true });
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    // The prior owner's row is deleted; only the new account keeps the endpoint.
    await t.run(async (ctx) => {
      const rows = (await ctx.db.query("notificationChannels").collect()).filter(
        (row) => row.channelType === "web_push" && row.endpoint === endpoint,
      );
      expect(rows).toHaveLength(1);
      expect(rows[0]!.userId).toBe(otherUser);
    });

    // Both first connects welcome their own account, in order.
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const welcomedUsers = fetchMock.mock.calls.map(([, init]) => {
      const command = JSON.parse(String(init?.body)) as unknown[];
      return (JSON.parse(String(command[5])) as { userId: string }).userId;
    });
    expect(welcomedUsers).toEqual([USER.subject, otherUser]);
  });

  test("stops retrying after the final scheduled attempt fails", async () => {
    vi.useFakeTimers();
    process.env.UPSTASH_REDIS_REST_URL = "https://upstash.test";
    process.env.UPSTASH_REDIS_REST_TOKEN = "upstash-token";
    const fetchMock = vi.spyOn(globalThis, "fetch").mockRejectedValue(
      new Error("Upstash unreachable"),
    );
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const t = convexTest(schema, modules);
    await seedEntitlement(t);

    await expect(t.mutation(notificationChannelFns.setChannelForUser, {
      userId: USER.subject,
      channelType: "email",
      email: "retry-exhausted@example.com",
      verifiedAccountEmail: "retry-exhausted@example.com",
      scheduleWelcome: true,
    })).resolves.toEqual({ isNew: true });
    // The terminal attempt (attempt 5, no successor) rethrows inside the
    // scheduler; drain everything and tolerate that final rejection so the
    // attempt-count assertions below stay the teeth of this test.
    try {
      await t.finishAllScheduledFunctions(vi.runAllTimers);
    } catch {
      // expected: terminal attempt propagates its enqueue failure
    }

    // Initial attempt + 5 scheduled retries, then no further successor.
    expect(fetchMock).toHaveBeenCalledTimes(6);
    const retryWarns = warn.mock.calls.filter(([message]) =>
      String(message).includes("queueChannelWelcome"),
    );
    // Attempts 1-5 warn-and-retry; the terminal attempt rethrows instead.
    expect(retryWarns).toHaveLength(5);
  });
});

describe("notificationChannels — email ownership", () => {
  test.each([
    { email: "owner@example.com", emailVerified: true, destination: "unrelated@example.com" },
    { email: "owner@example.com", emailVerified: false, destination: "owner@example.com" },
    { email: "owner@example.com", emailVerified: undefined, destination: "owner@example.com" },
  ])("public setter rejects missing or mismatched proof: %j", async ({ destination, ...claims }) => {
    const t = convexTest(schema, modules);
    await seedEntitlement(t);
    await expect(t.withIdentity({ ...USER, ...claims }).mutation(internal.notificationChannels.setChannel, {
      channelType: "email", email: destination,
    })).rejects.toThrow(/EMAIL_OWNERSHIP_REQUIRED/);
    expect(await t.query(notificationChannelFns.getChannelsByUserId, { userId: USER.subject })).toEqual([]);
  });

  test("internal setter cannot promote an arbitrary email without proof", async () => {
    const t = convexTest(schema, modules);
    await seedEntitlement(t);
    await expect(t.mutation(notificationChannelFns.setChannelForUser, {
      userId: USER.subject, channelType: "email", email: "unrelated@example.com",
    })).rejects.toThrow(/EMAIL_OWNERSHIP_REQUIRED/);
    expect(await t.query(notificationChannelFns.getChannelsByUserId, { userId: USER.subject })).toEqual([]);
  });

  test("verified identity email persists ownership proof", async () => {
    const t = convexTest(schema, modules);
    await seedEntitlement(t);
    await t.withIdentity({ ...USER, email: "owner@example.com", emailVerified: true }).mutation(internal.notificationChannels.setChannel, {
      channelType: "email", email: "owner@example.com",
    });
    expect(await t.query(notificationChannelFns.getChannelsByUserId, { userId: USER.subject })).toMatchObject([
      { email: "owner@example.com", verified: true, emailOwnership: "verified_account" },
    ]);
  });

  test("legacy verified flags are not delivery proof and rows remain unchanged", async () => {
    const t = convexTest(schema, modules);
    const id = await t.run(ctx => ctx.db.insert("notificationChannels", {
      userId: USER.subject, channelType: "email", email: "unrelated@example.com", verified: true, linkedAt: 1,
    }));
    expect(await t.query(notificationChannelFns.getChannelsByUserId, { userId: USER.subject })).toMatchObject([
      { email: "unrelated@example.com", verified: false, ownershipMissing: true },
    ]);
    expect(await t.run(ctx => ctx.db.get(id))).toMatchObject({ verified: true, linkedAt: 1 });
  });
});

describe("notificationChannels — relay email ownership", () => {
  test.each([
    { destination: "unrelated@example.com", status: "verified", expected: 400 },
    { destination: "owner@example.com", status: "unverified", expected: 400 },
    { destination: "owner@example.com", status: "verified", expected: 200 },
  ])("server verifies Clerk primary email: %j", async ({ destination, status, expected }) => {
    process.env.CONVEX_TENANT_RELAY_SECRET = "relay-secret";
    process.env.CLERK_SECRET_KEY = "fake-clerk-secret";
    const t = convexTest(schema, modules);
    await seedEntitlement(t);
    const clerk = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      expect(String(url)).toBe(`https://api.clerk.com/v1/users/${USER.subject}`);
      expect(init?.headers).toMatchObject({ Authorization: "Bearer fake-clerk-secret" });
      return Response.json({ id: USER.subject, primary_email_address_id: "primary", email_addresses: [
        { id: "primary", email_address: "owner@example.com", verification: { status } },
        { id: "other", email_address: "unrelated@example.com", verification: { status: "unverified" } },
      ] });
    });
    const response = await t.fetch("/relay/notification-channels", {
      method: "POST", headers: { Authorization: "Bearer relay-secret", "Content-Type": "application/json" },
      body: JSON.stringify({ action: "set-channel", userId: USER.subject, channelType: "email", email: destination,
        verifiedAccountEmail: destination, emailVerified: true, emailOwnership: "verified_account" }),
    });
    expect(response.status).toBe(expected);
    expect(clerk).toHaveBeenCalledTimes(1);
    const channels = await t.query(notificationChannelFns.getChannelsByUserId, { userId: USER.subject });
    expect(channels).toMatchObject(expected === 200 ? [{ email: "owner@example.com", verified: true, emailOwnership: "verified_account" }] : []);
  });

  test.each(["missing-secret", "provider-error", "wrong-user"])("fails closed when verification is unavailable: %s", async failure => {
    process.env.CONVEX_TENANT_RELAY_SECRET = "relay-secret";
    process.env.CLERK_SECRET_KEY = "fake-clerk-secret";
    if (failure === "missing-secret") delete process.env.CLERK_SECRET_KEY;
    const t = convexTest(schema, modules);
    await seedEntitlement(t);
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => failure === "provider-error"
      ? new Response("unavailable", { status: 503 })
      : Response.json({ id: "different-user", primary_email_address_id: "primary", email_addresses: [
        { id: "primary", email_address: "owner@example.com", verification: { status: "verified" } },
      ] }));
    const response = await t.fetch("/relay/notification-channels", {
      method: "POST", headers: { Authorization: "Bearer relay-secret", "Content-Type": "application/json" },
      body: JSON.stringify({ action: "set-channel", userId: USER.subject, channelType: "email", email: "owner@example.com" }),
    });
    expect(response.status).toBe(500);
    expect(await t.query(notificationChannelFns.getChannelsByUserId, { userId: USER.subject })).toEqual([]);
  });
});

describe("notificationChannels — Notion OAuth channel", () => {
  test("set-notion-oauth stores encrypted tokens, redacts them from get, and supports config + delivery state updates", async () => {
    process.env.CONVEX_TENANT_RELAY_SECRET = "relay-secret";
    process.env.CONVEX_NOTIFICATION_RELAY_SECRET = "delivery-secret";
    const t = convexTest(schema, modules);
    await seedEntitlement(t);

    const connectRes = await t.fetch("/relay/notification-channels", {
      method: "POST",
      headers: { Authorization: "Bearer relay-secret", "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "set-notion-oauth",
        userId: USER.subject,
        tokenEnvelope: "v1:encrypted-access",
        refreshTokenEnvelope: "v1:encrypted-refresh",
        tokenExpiresAt: 1_900_000_000_000,
        notionWorkspaceName: "Intel Desk",
        notionWorkspaceId: "ws-1",
        notionBotId: "bot-1",
      }),
    });
    expect(connectRes.status).toBe(200);
    expect(await connectRes.json()).toEqual({ ok: true, isNew: true, hasTarget: false, durableWelcomeScheduling: false });

    const getRes = await t.fetch("/relay/notification-channels", {
      method: "POST",
      headers: { Authorization: "Bearer relay-secret", "Content-Type": "application/json" },
      body: JSON.stringify({ action: "get", userId: USER.subject }),
    });
    expect(getRes.status).toBe(200);
    const getBody = await getRes.json() as { channels: Array<Record<string, unknown>> };
    expect(getBody.channels).toHaveLength(1);
    expect(getBody.channels[0]).toMatchObject({
      channelType: "notion",
      verified: true,
      notionWorkspaceName: "Intel Desk",
      notionWriteMode: "create_page",
    });
    expect(getBody.channels[0]!.tokenEnvelope).toBeUndefined();
    expect(getBody.channels[0]!.refreshTokenEnvelope).toBeUndefined();
    expect(getBody.channels[0]!.tokenExpiresAt).toBeUndefined();

    const configRes = await t.fetch("/relay/notification-channels", {
      method: "POST",
      headers: { Authorization: "Bearer relay-secret", "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "set-notion-config",
        userId: USER.subject,
        notionTargetId: "11111111-1111-1111-1111-111111111111",
        notionTargetType: "data_source",
        notionTargetTitle: "Daily Briefs",
        notionTitleProperty: "Brief Title",
        notionWriteMode: "update_latest_brief",
      }),
    });
    expect(configRes.status).toBe(200);

    const rawChannels = await t.query(notificationChannelFns.getChannelsByUserId, { userId: USER.subject });
    expect(rawChannels[0]).toMatchObject({
      channelType: "notion",
      notionTargetId: "11111111-1111-1111-1111-111111111111",
      notionTargetType: "data_source",
      notionTargetTitle: "Daily Briefs",
      notionTitleProperty: "Brief Title",
      notionWriteMode: "update_latest_brief",
    });
    const linkedAt = rawChannels[0]!.linkedAt;
    const gen1 = (rawChannels[0] as Record<string, unknown>).notionTargetGeneration as number;
    expect(gen1).toBe(1);

    // Stale expectedLinkedAt is rejected without modifying stored state (with matching targetId/gen so linkedAt is sole guard).
    const staleStateRes = await t.fetch("/relay/notion-state", {
      method: "POST",
      headers: { Authorization: "Bearer delivery-secret", "Content-Type": "application/json" },
      body: JSON.stringify({
        userId: USER.subject,
        expectedLinkedAt: linkedAt - 1,
        expectedTargetId: "11111111-1111-1111-1111-111111111111",
        expectedTargetGeneration: gen1,
        notionLatestBriefPageId: "22222222-2222-2222-2222-222222222222",
      }),
    });
    expect(staleStateRes.status).toBe(200);
    expect(await staleStateRes.json()).toEqual({ ok: true, updated: false });
    const afterStale = await t.query(notificationChannelFns.getChannelsByUserId, { userId: USER.subject });
    expect((afterStale[0] as Record<string, unknown>).notionLatestBriefPageId).toBeUndefined();

    // Matching expectedLinkedAt + expectedTargetId + expectedTargetGeneration updates rotated tokens and latest-brief page ID.
    const stateRes = await t.fetch("/relay/notion-state", {
      method: "POST",
      headers: { Authorization: "Bearer delivery-secret", "Content-Type": "application/json" },
      body: JSON.stringify({
        userId: USER.subject,
        expectedLinkedAt: linkedAt,
        expectedTargetId: "11111111-1111-1111-1111-111111111111",
        expectedTargetGeneration: gen1,
        tokenEnvelope: "v1:rotated-access",
        refreshTokenEnvelope: "v1:rotated-refresh",
        notionLatestBriefPageId: "22222222-2222-2222-2222-222222222222",
      }),
    });
    expect(stateRes.status).toBe(200);
    expect(await stateRes.json()).toEqual({ ok: true, updated: true });

    const afterState = await t.query(notificationChannelFns.getChannelsByUserId, { userId: USER.subject });
    expect(afterState[0]).toMatchObject({
      tokenEnvelope: "v1:rotated-access",
      refreshTokenEnvelope: "v1:rotated-refresh",
      notionLatestBriefPageId: "22222222-2222-2222-2222-222222222222",
    });

    // Stale expectedLinkedAt on set-notion-config returns 409 NOTION_CONNECTION_CHANGED.
    const conflictConfigRes = await t.fetch("/relay/notification-channels", {
      method: "POST",
      headers: { Authorization: "Bearer relay-secret", "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "set-notion-config",
        userId: USER.subject,
        expectedLinkedAt: linkedAt - 1,
        notionTargetId: "33333333-3333-3333-3333-333333333333",
        notionTargetType: "page",
        notionWriteMode: "update_latest_brief",
      }),
    });
    expect(conflictConfigRes.status).toBe(409);

    // Re-running OAuth for the same workspace + same explicit target preserves notionLatestBriefPageId.
    const reauthSameTarget = await t.fetch("/relay/notification-channels", {
      method: "POST",
      headers: { Authorization: "Bearer relay-secret", "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "set-notion-oauth",
        userId: USER.subject,
        tokenEnvelope: "v1:rotated-access",
        refreshTokenEnvelope: "v1:rotated-refresh",
        notionWorkspaceName: "Intel Desk",
        notionWorkspaceId: "ws-1",
        notionTargetId: "11111111-1111-1111-1111-111111111111",
        notionTargetType: "data_source",
        notionTargetTitle: "Daily Briefs",
      }),
    });
    expect(reauthSameTarget.status).toBe(200);
    const afterSameTargetReauth = await t.query(notificationChannelFns.getChannelsByUserId, { userId: USER.subject });
    expect(afterSameTargetReauth[0]).toMatchObject({
      notionLatestBriefPageId: "22222222-2222-2222-2222-222222222222",
    });
    const currentLinkedAt = afterSameTargetReauth[0]!.linkedAt;

    // Reserve a delivery for target A before switching to target B.
    const reservedForA = await t.mutation(internal.notificationChannels.beginChannelDeliveries, {
      userId: USER.subject,
      channelTypes: ["notion"],
    });
    const seqForA = (reservedForA[0] as Record<string, unknown>).deliveryAttempt as { sequence: number; pending: boolean };
    expect(seqForA.pending).toBe(true);

    // Changing destination clears notionLatestBriefPageId and supersedes target A's pending reservation.
    const retargetRes = await t.fetch("/relay/notification-channels", {
      method: "POST",
      headers: { Authorization: "Bearer relay-secret", "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "set-notion-config",
        userId: USER.subject,
        notionTargetId: "33333333-3333-3333-3333-333333333333",
        notionTargetType: "page",
        notionTargetTitle: "Brief Hub",
        notionWriteMode: "update_latest_brief",
      }),
    });
    expect(retargetRes.status).toBe(200);

    // Target A's late HTTP 404 delivery result must be ignored and MUST NOT disable target B.
    await t.mutation(internal.notificationChannels.recordDeliveryResult, {
      results: [{
        userId: USER.subject,
        channelType: "notion",
        delivery: {
          channelId: String(reservedForA[0]!._id),
          linkedAt: currentLinkedAt,
          sequence: seqForA.sequence,
          error: "HTTP 404",
        },
      }],
    });

    // Switch back from B to A: destination generation advances again so a stale gen-1 write for A is still rejected.
    const switchBackToA = await t.fetch("/relay/notification-channels", {
      method: "POST",
      headers: { Authorization: "Bearer relay-secret", "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "set-notion-config",
        userId: USER.subject,
        expectedLinkedAt: currentLinkedAt,
        notionTargetId: "11111111-1111-1111-1111-111111111111",
        notionTargetType: "data_source",
        notionTargetTitle: "Daily Briefs",
        notionWriteMode: "update_latest_brief",
      }),
    });
    expect(switchBackToA.status).toBe(200);

    // An in-flight delivery from older generation 1 of target A cannot write its page ID onto generation 3.
    const staleGenWrite = await t.fetch("/relay/notion-state", {
      method: "POST",
      headers: { Authorization: "Bearer delivery-secret", "Content-Type": "application/json" },
      body: JSON.stringify({
        userId: USER.subject,
        expectedLinkedAt: currentLinkedAt,
        expectedTargetId: "11111111-1111-1111-1111-111111111111",
        expectedTargetGeneration: gen1,
        notionLatestBriefPageId: "44444444-4444-4444-4444-444444444444",
      }),
    });
    expect(staleGenWrite.status).toBe(200);
    expect(await staleGenWrite.json()).toEqual({ ok: true, updated: false });

    const afterRetarget = await t.query(notificationChannelFns.getChannelsByUserId, { userId: USER.subject });
    expect(afterRetarget[0]).toMatchObject({
      notionTargetId: "11111111-1111-1111-1111-111111111111",
      notionTargetType: "data_source",
      notionTargetGeneration: gen1 + 2,
      verified: true,
    });
    expect((afterRetarget[0] as Record<string, unknown>).deliveryFailure).toBeUndefined();
    expect((afterRetarget[0] as Record<string, unknown>).notionLatestBriefPageId).toBeUndefined();
    // Next reservation for target B uses a strictly higher sequence number without reuse.
    const reservedForB = await t.mutation(internal.notificationChannels.beginChannelDeliveries, {
      userId: USER.subject,
      channelTypes: ["notion"],
    });
    const seqForB = (reservedForB[0] as Record<string, unknown>).deliveryAttempt as { sequence: number; pending: boolean };
    expect(seqForB.sequence).toBeGreaterThan(seqForA.sequence + 1);
    expect(seqForB.pending).toBe(true);
  });
});

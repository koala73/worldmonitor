import { convexTest } from "convex-test";
import { expect, test, describe } from "vitest";
import schema from "../schema";
import { api, internal } from "../_generated/api";
import { getFeaturesForPlan } from "../lib/entitlements";

const modules = import.meta.glob("../**/*.ts");

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const NOW = Date.now();
const FUTURE = NOW + 86400000 * 30; // 30 days from now
const PAST = NOW - 86400000; // 1 day ago

async function seedEntitlement(
  t: ReturnType<typeof convexTest>,
  overrides: {
    userId?: string;
    planKey?: string;
    validUntil?: number;
    updatedAt?: number;
  } = {},
) {
  const planKey = overrides.planKey ?? "pro_monthly";
  await t.run(async (ctx) => {
    await ctx.db.insert("entitlements", {
      userId: overrides.userId ?? "user-test",
      planKey,
      features: getFeaturesForPlan(planKey),
      validUntil: overrides.validUntil ?? FUTURE,
      updatedAt: overrides.updatedAt ?? NOW,
    });
  });
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("entitlement query", () => {
  test("only prompts the eligible owner of an enabled legacy Telegram rule until confirmation", async () => {
    const t = convexTest(schema, modules);
    const userId = "user-test";
    const owner = t.withIdentity({ subject: userId });
    const snapshot = () => owner.query(api.entitlements.getEntitlementsForUser, {});
    const rule = await t.run(async ctx => {
      await ctx.db.insert("notificationChannels", {
        userId, channelType: "telegram", verified: true, chatId: "12345", linkedAt: PAST,
      });
      return ctx.db.insert("alertRules", {
        userId, variant: "full", enabled: true, channels: ["telegram"], digestMode: "daily",
        sensitivity: "high", eventTypes: [], updatedAt: NOW,
      });
    });
    expect(await snapshot()).not.toHaveProperty("telegramReconnectRequired");
    // A digest trial enables daily briefs but does not grant Telegram pairing.
    await t.run(ctx => ctx.db.insert("digestTrials", {
      userId, source: "settings", startedAt: NOW, endsAt: FUTURE,
    }));
    expect(await snapshot()).toHaveProperty("digestTrialEndsAt", FUTURE);
    expect(await snapshot()).not.toHaveProperty("telegramReconnectRequired");
    await seedEntitlement(t);
    expect(await snapshot()).toHaveProperty("telegramReconnectRequired", true);
    await seedEntitlement(t, { userId: "other" });
    expect(await t.withIdentity({ subject: "other" }).query(api.entitlements.getEntitlementsForUser, {}))
      .not.toHaveProperty("telegramReconnectRequired");
    await t.run(ctx => ctx.db.patch(rule, { enabled: false }));
    expect(await snapshot()).not.toHaveProperty("telegramReconnectRequired");
    // Real-time delivery drops a legacy row as well, so real-time rules prompt too.
    await t.run(ctx => ctx.db.patch(rule, { enabled: true, digestMode: "realtime" }));
    expect(await snapshot()).toHaveProperty("telegramReconnectRequired", true);
    await t.run(ctx => ctx.db.patch(rule, { digestMode: undefined }));
    expect(await snapshot()).toHaveProperty("telegramReconnectRequired", true);
    await t.run(ctx => ctx.db.patch(rule, { digestMode: "weekly", channels: ["email"] }));
    expect(await snapshot()).not.toHaveProperty("telegramReconnectRequired");
    await t.run(ctx => ctx.db.patch(rule, { channels: ["telegram"] }));
    const { token } = await t.mutation(internal.notificationChannels.createPairingTokenForUser, { userId });
    await t.mutation(internal.notificationChannels.stagePairingToken, { token, chatId: "67890" });
    expect(await snapshot()).toHaveProperty("telegramReconnectRequired", true);
    await t.mutation(internal.notificationChannels.claimPairingToken, { token, chatId: "67890" });
    expect(await snapshot()).not.toHaveProperty("telegramReconnectRequired");
  });

  test("prompts a free owner of an enabled legacy email rule until the account email is linked", async () => {
    const t = convexTest(schema, modules);
    const userId = "user-email";
    const owner = t.withIdentity({ subject: userId });
    const snapshot = () => owner.query(api.entitlements.getEntitlementsForUser, {});
    const rule = await t.run(async ctx => {
      await ctx.db.insert("notificationChannels", {
        userId, channelType: "email", verified: true, email: "owner@example.com", linkedAt: PAST,
      });
      return ctx.db.insert("alertRules", {
        userId, variant: "full", enabled: true, channels: ["email"], digestMode: "realtime",
        sensitivity: "critical", eventTypes: [], updatedAt: NOW,
      });
    });
    // Email is a free channel, so the free plan is prompted without an entitlement row.
    const free = await snapshot();
    expect(free.planKey).toBe("free");
    expect(free).toHaveProperty("emailReconnectRequired", true);
    expect(free).not.toHaveProperty("telegramReconnectRequired");
    await seedEntitlement(t, { userId });
    expect(await snapshot()).toHaveProperty("emailReconnectRequired", true);
    expect(await t.withIdentity({ subject: "other" }).query(api.entitlements.getEntitlementsForUser, {}))
      .not.toHaveProperty("emailReconnectRequired");
    await t.run(ctx => ctx.db.patch(rule, { enabled: false }));
    expect(await snapshot()).not.toHaveProperty("emailReconnectRequired");
    await t.run(ctx => ctx.db.patch(rule, { enabled: true, channels: ["web_push"] }));
    expect(await snapshot()).not.toHaveProperty("emailReconnectRequired");
    await t.run(ctx => ctx.db.patch(rule, { channels: ["email"] }));
    // Reconnecting cannot restore mail the owner opted out of or that the address blocks.
    const user = await t.run(ctx => ctx.db.insert("users", { userId, firstSeenAt: PAST, lastSeenAt: NOW, alertsEmailOptOut: true }));
    expect(await snapshot()).not.toHaveProperty("emailReconnectRequired");
    await t.run(ctx => ctx.db.patch(user, { alertsEmailOptOut: false }));
    expect(await snapshot()).toHaveProperty("emailReconnectRequired", true);
    const suppression = await t.run(ctx => ctx.db.insert("emailSuppressions", {
      normalizedEmail: "owner@example.com", reason: "bounce", suppressedAt: NOW,
    }));
    expect(await snapshot()).not.toHaveProperty("emailReconnectRequired");
    await t.run(ctx => ctx.db.patch(suppression, { reason: "unsubscribe" }));
    expect(await snapshot()).toHaveProperty("emailReconnectRequired", true);
    // Reconnecting links the account email, so only a block on that address hides the prompt.
    await t.run(async ctx => {
      await ctx.db.patch(suppression, { reason: "bounce" });
      await ctx.db.patch(user, { email: "New@example.com" });
    });
    expect(await snapshot()).toHaveProperty("emailReconnectRequired", true);
    await t.run(ctx => ctx.db.patch(suppression, { normalizedEmail: "new@example.com" }));
    expect(await snapshot()).not.toHaveProperty("emailReconnectRequired");
    await t.run(ctx => ctx.db.delete(suppression));
    await t.mutation(internal.notificationChannels.setChannelForUser, {
      userId, channelType: "email", email: "owner@example.com", verifiedAccountEmail: "owner@example.com",
    });
    expect(await snapshot()).not.toHaveProperty("emailReconnectRequired");
  });

  test("public query returns free-tier defaults when unauthenticated", async () => {
    const t = convexTest(schema, modules);

    const result = await t.query(api.entitlements.getEntitlementsForUser, {});

    expect(result.planKey).toBe("free");
    expect(result.features.tier).toBe(0);
    expect(result.features.apiAccess).toBe(false);
    expect(result.validUntil).toBe(0);
  });

  test("returns free-tier defaults for unknown userId", async () => {
    const t = convexTest(schema, modules);

    const result = await t.query(internal.entitlements.getEntitlementsByUserId, {
      userId: "user-nonexistent",
    });

    expect(result.planKey).toBe("free");
    expect(result.features.tier).toBe(0);
    expect(result.features.apiAccess).toBe(false);
    expect(result.validUntil).toBe(0);
  });

  test("returns active entitlements for subscribed user", async () => {
    const t = convexTest(schema, modules);

    await seedEntitlement(t, {
      userId: "user-pro",
      planKey: "pro_monthly",
      validUntil: FUTURE,
    });

    const result = await t.query(internal.entitlements.getEntitlementsByUserId, {
      userId: "user-pro",
    });

    expect(result.planKey).toBe("pro_monthly");
    expect(result.features.tier).toBe(1);
    expect(result.features.historyDays).toBe(90);
    expect(result.features.apiAccess).toBe(false);
  });

  test("returns free-tier for expired entitlements", async () => {
    const t = convexTest(schema, modules);

    await seedEntitlement(t, {
      userId: "user-expired",
      planKey: "pro_monthly",
      validUntil: PAST,
    });

    const result = await t.query(internal.entitlements.getEntitlementsByUserId, {
      userId: "user-expired",
    });

    expect(result.planKey).toBe("free");
    expect(result.features.tier).toBe(0);
    expect(result.features.apiAccess).toBe(false);
    expect(result.validUntil).toBe(0);
  });

  test("returns correct tier for api_starter plan", async () => {
    const t = convexTest(schema, modules);

    await seedEntitlement(t, {
      userId: "user-api",
      planKey: "api_starter",
      validUntil: FUTURE,
    });

    const result = await t.query(internal.entitlements.getEntitlementsByUserId, {
      userId: "user-api",
    });

    expect(result.features.tier).toBe(2);
    expect(result.features.apiAccess).toBe(true);
  });

  test("returns correct tier for enterprise plan", async () => {
    const t = convexTest(schema, modules);

    await seedEntitlement(t, {
      userId: "user-enterprise",
      planKey: "enterprise",
      validUntil: FUTURE,
    });

    const result = await t.query(internal.entitlements.getEntitlementsByUserId, {
      userId: "user-enterprise",
    });

    expect(result.features.tier).toBe(3);
    expect(result.features.apiAccess).toBe(true);
    expect(result.features.prioritySupport).toBe(true);
  });

  test("getFeaturesForPlan throws on unknown plan key", () => {
    expect(() => getFeaturesForPlan("nonexistent_plan")).toThrow(
      /Unknown planKey "nonexistent_plan"/,
    );
  });

  test("mcpAccess: free is false, paid tiers are true (plan 2026-05-10-001)", () => {
    // Free tier — must NOT grant Pro MCP access.
    expect(getFeaturesForPlan("free").mcpAccess).toBe(false);

    // All paid tiers grant MCP access.
    expect(getFeaturesForPlan("pro_monthly").mcpAccess).toBe(true);
    expect(getFeaturesForPlan("pro_annual").mcpAccess).toBe(true);
    expect(getFeaturesForPlan("api_starter").mcpAccess).toBe(true);
    expect(getFeaturesForPlan("api_starter_annual").mcpAccess).toBe(true);
    expect(getFeaturesForPlan("api_business").mcpAccess).toBe(true);
    expect(getFeaturesForPlan("enterprise").mcpAccess).toBe(true);
  });

  test("read-time catalog merge surfaces mcpAccess on legacy rows lacking the field (reviewer round-2 P1.3)", async () => {
    const t = convexTest(schema, modules);

    // Simulate a pre-U10 entitlement row: pro_monthly plan, but the stored
    // features object is the OLD shape without mcpAccess. After read-time
    // merge with the catalog, the response should surface mcpAccess: true.
    await t.run(async (ctx) => {
      await ctx.db.insert("entitlements", {
        userId: "user-legacy",
        planKey: "pro_monthly",
        features: {
          tier: 1,
          apiAccess: false,
          apiRateLimit: 60,
          maxDashboards: 10,
          prioritySupport: false,
          exportFormats: ["csv"],
          // NO mcpAccess field — legacy shape
        },
        validUntil: FUTURE,
        updatedAt: NOW,
      });
    });

    const result = await t.query(internal.entitlements.getEntitlementsByUserId, {
      userId: "user-legacy",
    });

    expect(result.planKey).toBe("pro_monthly");
    expect(result.features.tier).toBe(1);
    expect(result.features.mcpAccess).toBe(true); // surfaced from catalog default
  });

  test("read-time catalog merge surfaces dashboard-AI allowance on legacy rows", async () => {
    const t = convexTest(schema, modules);

    await t.run(async (ctx) => {
      await ctx.db.insert("entitlements", {
        userId: "user-legacy-ai",
        planKey: "pro_business_monthly",
        features: {
          tier: 1,
          apiAccess: false,
          apiRateLimit: 0,
          maxDashboards: 25,
          prioritySupport: true,
          exportFormats: ["csv", "json", "pdf"],
          mcpAccess: true,
          // No planLimits — this row predates the catalog-backed limits.
        },
        validUntil: FUTURE,
        updatedAt: NOW,
      });
    });

    const result = await t.query(internal.entitlements.getEntitlementsByUserId, {
      userId: "user-legacy-ai",
    });

    expect(result.features.planLimits?.mcpCallsPerDay).toBe(250);
    expect(result.features.planLimits?.dashboardAiCallsPerDay).toBe(2_500);
  });

  test("read-time catalog merge: stored features win on conflict (per-user overrides preserved)", async () => {
    const t = convexTest(schema, modules);

    // If a stored row had mcpAccess: false (e.g. admin per-user override),
    // the merge must NOT clobber it with the catalog default.
    await t.run(async (ctx) => {
      await ctx.db.insert("entitlements", {
        userId: "user-override",
        planKey: "pro_monthly",
        features: {
          tier: 1,
          apiAccess: false,
          apiRateLimit: 60,
          maxDashboards: 10,
          prioritySupport: false,
          exportFormats: ["csv"],
          mcpAccess: false, // explicit override
        },
        validUntil: FUTURE,
        updatedAt: NOW,
      });
    });

    const result = await t.query(internal.entitlements.getEntitlementsByUserId, {
      userId: "user-override",
    });

    expect(result.features.mcpAccess).toBe(false); // override preserved
  });

  test("nested planLimits merges PER FIELD: override survives, new dimension inherits", async () => {
    const t = convexTest(schema, modules);

    // The other planLimits tests seed rows with no `planLimits` key at all, so
    // they pass under either merge order. This one seeds a genuine per-field
    // override alongside a MISSING new dimension -- the only shape that can
    // tell "spread catalog under stored" from "stored replaces catalog".
    await t.run(async (ctx) => {
      await ctx.db.insert("entitlements", {
        userId: "user-planlimits-override",
        planKey: "pro_business_monthly",
        features: {
          tier: 1,
          apiAccess: false,
          apiRateLimit: 0,
          maxDashboards: 25,
          prioritySupport: true,
          exportFormats: ["csv", "json", "pdf"],
          mcpAccess: true,
          planLimits: {
            apiRequestsPerDay: 0,
            apiBurstRequestsPerMinute: 0,
            mcpCallsPerDay: 999, // explicit per-user override
            mcpBurstRequestsPerMinute: 60,
            // dashboardAiCallsPerDay deliberately absent (pre-dates the field).
          },
        },
        validUntil: FUTURE,
        updatedAt: NOW,
      });
    });

    const result = await t.query(internal.entitlements.getEntitlementsByUserId, {
      userId: "user-planlimits-override",
    });

    // Stored member wins...
    expect(result.features.planLimits?.mcpCallsPerDay).toBe(999);
    // ...while the member the row never had inherits the catalog value. A
    // whole-object replacement would leave this undefined.
    expect(result.features.planLimits?.dashboardAiCallsPerDay).toBe(2_500);
    // Untouched siblings still come through.
    expect(result.features.planLimits?.mcpBurstRequestsPerMinute).toBe(60);
  });

  test("does not throw when duplicate entitlement rows exist for same userId", async () => {
    const t = convexTest(schema, modules);

    // Seed two rows for the same userId (simulates concurrent webhook retry scenario)
    await t.run(async (ctx) => {
      await ctx.db.insert("entitlements", {
        userId: "user-dup",
        planKey: "pro_monthly",
        features: getFeaturesForPlan("pro_monthly"),
        validUntil: FUTURE,
        updatedAt: NOW,
      });
      await ctx.db.insert("entitlements", {
        userId: "user-dup",
        planKey: "pro_monthly",
        features: getFeaturesForPlan("pro_monthly"),
        validUntil: FUTURE,
        updatedAt: NOW + 1,
      });
    });

    // Internal query must not throw (uses .first() not .unique())
    await expect(
      t.query(internal.entitlements.getEntitlementsByUserId, { userId: "user-dup" }),
    ).resolves.toMatchObject({ planKey: "pro_monthly" });
  });
});

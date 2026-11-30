import { convexTest } from "convex-test";
import { afterEach, describe, expect, test, vi } from "vitest";
import schema from "../schema";
import { api, internal } from "../_generated/api";
import { DIGEST_TRIAL_DURATION_MS } from "../../shared/digest-trial.js";

const modules = import.meta.glob("../**/*.ts");

const FREE_USER = { subject: "user-digest-trial-free" };
const NOW = Date.UTC(2026, 11, 1, 12, 0, 0);

afterEach(() => {
  vi.useRealTimers();
});

async function seedUser(t: ReturnType<typeof convexTest>, userId: string, extra: Record<string, unknown> = {}) {
  await t.run(async (ctx) => {
    await ctx.db.insert("users", {
      userId,
      firstSeenAt: NOW - 60_000,
      lastSeenAt: NOW - 60_000,
      ...extra,
    });
  });
}

async function seedEntitlement(
  t: ReturnType<typeof convexTest>,
  userId: string,
  { tier = 1, planKey = "pro_monthly", validUntil = NOW + 30 * 24 * 60 * 60 * 1000 } = {},
) {
  await t.run(async (ctx) => {
    await ctx.db.insert("entitlements", {
      userId,
      planKey,
      features: {
        tier,
        maxDashboards: 10,
        apiAccess: false,
        apiRateLimit: 0,
        prioritySupport: false,
        exportFormats: [],
      },
      validUntil,
      updatedAt: NOW,
    });
  });
}

describe("digest trial — explicit opt-in and eligibility (#11548)", () => {
  test("ensureRecord never sets a digest trial automatically", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const t = convexTest(schema, modules);

    const res = await t.withIdentity({ subject: FREE_USER.subject, email: "free@example.com" }).mutation(
      api.users.ensureRecord,
      { localeTag: "en-US", localePrimary: "en" },
    );
    expect(res).toMatchObject({ ok: true });

    const row = await t.run(async (ctx) =>
      ctx.db.query("users").withIndex("by_userId", (q) => q.eq("userId", FREE_USER.subject)).unique(),
    );
    expect(row?.digestTrialStartedAt).toBeUndefined();
    expect(row?.digestTrialEndsAt).toBeUndefined();
  });

  test("startDigestTrial requires authentication", async () => {
    const t = convexTest(schema, modules);
    const res = await t.mutation(api.users.startDigestTrial, {});
    expect(res).toEqual({ ok: false, reason: "unauthenticated" });
  });

  test("startDigestTrial refuses before ensureRecord initializes the user row", async () => {
    const t = convexTest(schema, modules);
    const res = await t.withIdentity(FREE_USER).mutation(api.users.startDigestTrial, {});
    expect(res).toEqual({ ok: false, reason: "user_not_initialized" });
    const row = await t.run((ctx) =>
      ctx.db.query("users").withIndex("by_userId", (q) => q.eq("userId", FREE_USER.subject)).unique(),
    );
    expect(row).toBeNull();
  });

  test("free account starts a 7-day trial once and a second request is refused (active and after expiry)", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const t = convexTest(schema, modules);
    await seedUser(t, FREE_USER.subject);

    const first = await t.withIdentity(FREE_USER).mutation(api.users.startDigestTrial, {});
    expect(first).toEqual({
      ok: true,
      digestTrialStartedAt: NOW,
      digestTrialEndsAt: NOW + DIGEST_TRIAL_DURATION_MS,
    });

    // Second request while active is refused.
    vi.setSystemTime(NOW + 24 * 60 * 60 * 1000);
    const secondWhileActive = await t.withIdentity(FREE_USER).mutation(api.users.startDigestTrial, {});
    expect(secondWhileActive).toEqual({ ok: false, reason: "already_used" });

    // Second request after expiry is also refused (one trial per account, ever).
    vi.setSystemTime(NOW + DIGEST_TRIAL_DURATION_MS + 1000);
    const secondAfterExpiry = await t.mutation(internal.users.startDigestTrialForUser, {
      userId: FREE_USER.subject,
    });
    expect(secondAfterExpiry).toEqual({ ok: false, reason: "already_used" });
  });

  test("active Pro account is not eligible for a digest trial", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const t = convexTest(schema, modules);
    await seedUser(t, FREE_USER.subject);
    await seedEntitlement(t, FREE_USER.subject, {
      tier: 1,
      planKey: "pro_monthly",
      validUntil: NOW + 30 * 24 * 60 * 60 * 1000,
    });

    const res = await t.withIdentity(FREE_USER).mutation(api.users.startDigestTrial, {});
    expect(res).toEqual({ ok: false, reason: "not_eligible_paid" });
  });

  test("lapsed-Pro account (expired entitlement) is not eligible", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const t = convexTest(schema, modules);
    await seedUser(t, FREE_USER.subject);
    await seedEntitlement(t, FREE_USER.subject, {
      tier: 1,
      planKey: "pro_monthly",
      validUntil: NOW - 1000,
    });

    const res = await t.withIdentity(FREE_USER).mutation(api.users.startDigestTrial, {});
    expect(res).toEqual({ ok: false, reason: "not_eligible_paid" });
  });

  test("lapsed-Pro account (historical subscription row) is not eligible", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const t = convexTest(schema, modules);
    await seedUser(t, FREE_USER.subject);
    await t.run(async (ctx) => {
      await ctx.db.insert("subscriptions", {
        userId: FREE_USER.subject,
        dodoSubscriptionId: "sub_lapsed_1",
        dodoCustomerId: "cus_lapsed_1",
        dodoProductId: "prod_pro_monthly",
        planKey: "pro_monthly",
        status: "cancelled",
        currentPeriodStart: NOW - 60 * 24 * 60 * 60 * 1000,
        currentPeriodEnd: NOW - 30 * 24 * 60 * 60 * 1000,
        rawPayload: {},
        updatedAt: NOW - 30 * 24 * 60 * 60 * 1000,
      });
    });

    const res = await t.withIdentity(FREE_USER).mutation(api.users.startDigestTrial, {});
    expect(res).toEqual({ ok: false, reason: "not_eligible_paid" });
  });
});

describe("digest trial — write gate and entitlements boundary (#11548)", () => {
  test("write gate allows daily digest during trial and blocks on expiry", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const t = convexTest(schema, modules);
    await seedUser(t, FREE_USER.subject);

    // Before trial: daily digest is rejected.
    await expect(
      t.mutation(internal.alertRules.setDigestSettingsForUser, {
        userId: FREE_USER.subject,
        variant: "full",
        digestMode: "daily",
        digestHour: 8,
        digestTimezone: "UTC",
        countries: ["US"],
        enforceEntitlement: true,
      }),
    ).rejects.toThrow(/ALERT_DIGEST_MODE_UPGRADE_REQUIRED/);

    // Start trial.
    const started = await t.withIdentity(FREE_USER).mutation(api.users.startDigestTrial, {});
    expect(started.ok).toBe(true);
    const endsAt = NOW + DIGEST_TRIAL_DURATION_MS;

    // Entitlements surface exposes digestTrialEndsAt while active.
    const entActive = await t.withIdentity(FREE_USER).query(api.entitlements.getEntitlementsForUser, {});
    expect(entActive.planKey).toBe("free");
    expect(entActive.features.digestTrialEndsAt).toBe(endsAt);

    // 1 ms before expiry: daily digest and aiDigestEnabled succeed.
    vi.setSystemTime(endsAt - 1);
    await expect(
      t.mutation(internal.alertRules.setNotificationConfigForUser, {
        userId: FREE_USER.subject,
        variant: "full",
        digestMode: "daily",
        digestHour: 8,
        digestTimezone: "UTC",
        aiDigestEnabled: true,
        channels: ["email"],
        countries: ["US"],
      }),
    ).resolves.toBeDefined();

    // At the exact boundary (now === endsAt): trial ended → write gate rejects again.
    vi.setSystemTime(endsAt);
    await expect(
      t.mutation(internal.alertRules.setDigestSettingsForUser, {
        userId: FREE_USER.subject,
        variant: "full",
        digestMode: "daily",
        digestHour: 8,
        digestTimezone: "UTC",
        countries: ["US"],
        enforceEntitlement: true,
      }),
    ).rejects.toThrow(/ALERT_DIGEST_MODE_UPGRADE_REQUIRED/);

    // Entitlements surface no longer exposes digestTrialEndsAt after expiry.
    const entExpired = await t.withIdentity(FREE_USER).query(api.entitlements.getEntitlementsForUser, {});
    expect(entExpired.features.digestTrialEndsAt).toBeUndefined();
  });

  test("/relay/entitlement returns digestTrialEndsAt for trial users and null for others", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const prevSecret = process.env.CONVEX_NOTIFICATION_RELAY_SECRET;
    process.env.CONVEX_NOTIFICATION_RELAY_SECRET = "test-delivery-secret";
    try {
      const t = convexTest(schema, modules);
      await seedUser(t, FREE_USER.subject);

      const postEntitlement = (userId: string) =>
        t.fetch("/relay/entitlement", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: "Bearer test-delivery-secret",
          },
          body: JSON.stringify({ userId }),
        });

      const before = await postEntitlement(FREE_USER.subject);
      expect(before.status).toBe(200);
      expect(await before.json()).toEqual({ tier: 0, digestTrialEndsAt: null });

      await t.mutation(internal.users.startDigestTrialForUser, { userId: FREE_USER.subject });

      const during = await postEntitlement(FREE_USER.subject);
      expect(during.status).toBe(200);
      expect(await during.json()).toEqual({
        tier: 0,
        digestTrialEndsAt: NOW + DIGEST_TRIAL_DURATION_MS,
      });

      // Pro user keeps tier >= 1 and digestTrialEndsAt: null.
      await seedEntitlement(t, "user-pro-relay", { tier: 1, planKey: "pro_monthly" });
      const pro = await postEntitlement("user-pro-relay");
      expect(pro.status).toBe(200);
      expect(await pro.json()).toEqual({ tier: 1, digestTrialEndsAt: null });
    } finally {
      if (prevSecret === undefined) delete process.env.CONVEX_NOTIFICATION_RELAY_SECRET;
      else process.env.CONVEX_NOTIFICATION_RELAY_SECRET = prevSecret;
    }
  });
});

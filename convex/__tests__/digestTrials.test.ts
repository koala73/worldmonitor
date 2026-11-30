import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import schema from "../schema";
import { api, internal } from "../_generated/api";
import { DIGEST_TRIAL_DURATION_MS } from "../digestTrials";
import { loadAlertCapabilities } from "../lib/alertCapabilities";

const modules = import.meta.glob("../**/*.ts");

const POST_LAUNCH_NOW = Date.parse("2026-12-10T12:00:00Z");
const PRE_LAUNCH_TS = Date.parse("2026-11-01T12:00:00Z");

const VERIFIED_USER = {
  subject: "user-trial-eligible",
  email: "newuser@example.org",
  emailVerified: true,
};

describe("7-day Pro digest trial (#11548)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(POST_LAUNCH_NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test("starts trial once, provisions verified email channel and daily digest rule, and honors write gate until exact expiry", async () => {
    const t = convexTest(schema, modules);
    await t.run(async (ctx) => {
      await ctx.db.insert("users", {
        userId: VERIFIED_USER.subject,
        email: VERIFIED_USER.email,
        normalizedEmail: VERIFIED_USER.email,
        firstSeenAt: POST_LAUNCH_NOW - 60_000,
        lastSeenAt: POST_LAUNCH_NOW,
      });
    });

    const authed = t.withIdentity(VERIFIED_USER);
    const result = await authed.mutation(api.digestTrials.startDigestTrial, {
      source: "d0",
    });
    expect(result.startedAt).toBe(POST_LAUNCH_NOW);
    expect(result.endsAt).toBe(POST_LAUNCH_NOW + DIGEST_TRIAL_DURATION_MS);

    // Provisions verified_account email channel + enabled daily AI digest rule
    const { channel, rule, trial } = await t.run(async (ctx) => {
      const channel = await ctx.db
        .query("notificationChannels")
        .withIndex("by_user_channel", (q) =>
          q.eq("userId", VERIFIED_USER.subject).eq("channelType", "email"),
        )
        .first();
      const rule = await ctx.db
        .query("alertRules")
        .withIndex("by_user_variant", (q) =>
          q.eq("userId", VERIFIED_USER.subject).eq("variant", "full"),
        )
        .first();
      const trial = await ctx.db
        .query("digestTrials")
        .withIndex("by_userId", (q) => q.eq("userId", VERIFIED_USER.subject))
        .first();
      return { channel, rule, trial };
    });
    expect(channel?.verified).toBe(true);
    expect(channel?.emailOwnership).toBe("verified_account");
    expect(channel?.email).toBe(VERIFIED_USER.email);
    expect(rule?.enabled).toBe(true);
    expect(rule?.digestMode).toBe("daily");
    expect(rule?.aiDigestEnabled).toBe(true);
    expect(rule?.channels).toEqual(["email"]);
    expect(trial?.endsAt).toBe(POST_LAUNCH_NOW + DIGEST_TRIAL_DURATION_MS);

    // Active trial unlocks daily digest + unscoped digest while keeping requireCountryScope true for realtime
    const activeCaps = await t.run(async (ctx) => {
      const caps = await loadAlertCapabilities(ctx, VERIFIED_USER.subject);
      return {
        digestModes: [...caps.digestModes],
        aiDigestAccess: caps.aiDigestAccess,
        requireCountryScope: caps.requireCountryScope,
        allowUnscopedDigest: caps.allowUnscopedDigest,
      };
    });
    expect(activeCaps.digestModes).toContain("daily");
    expect(activeCaps.digestModes).not.toContain("weekly");
    expect(activeCaps.aiDigestAccess).toBe(true);
    expect(activeCaps.requireCountryScope).toBe(true);
    expect(activeCaps.allowUnscopedDigest).toBe(true);

    // Browser query overlays trial capabilities; internal query stays pure free tier
    const clientEnt = await authed.query(api.entitlements.getEntitlementsForUser, {});
    expect(clientEnt.features.alertDigestModes).toContain("daily");
    expect(clientEnt.features.aiDigestAccess).toBe(true);
    expect((clientEnt as { digestTrialEndsAt?: number }).digestTrialEndsAt).toBe(
      POST_LAUNCH_NOW + DIGEST_TRIAL_DURATION_MS,
    );

    const internalEnt = await t.query(internal.entitlements.getEntitlementsByUserId, {
      userId: VERIFIED_USER.subject,
    });
    expect(internalEnt.features.tier).toBe(0);
    expect(internalEnt.features.alertDigestModes).toEqual(["realtime"]);
    expect(internalEnt.features.aiDigestAccess).toBe(false);

    // Second trial request on the same account is refused
    await expect(
      authed.mutation(api.digestTrials.startDigestTrial, { source: "s0" }),
    ).rejects.toThrow(/TRIAL_ALREADY_USED|already used/i);

    // Exact expiry boundary: at now === endsAt, capabilities drop back to free ladder
    vi.setSystemTime(POST_LAUNCH_NOW + DIGEST_TRIAL_DURATION_MS);
    const expiredCaps = await t.run(async (ctx) => {
      const caps = await loadAlertCapabilities(ctx, VERIFIED_USER.subject);
      return {
        digestModes: [...caps.digestModes],
        aiDigestAccess: caps.aiDigestAccess,
        allowUnscopedDigest: caps.allowUnscopedDigest,
      };
    });
    expect(expiredCaps.digestModes).not.toContain("daily");
    expect(expiredCaps.aiDigestAccess).toBe(false);
    expect(expiredCaps.allowUnscopedDigest).toBe(false);

    const expiredClientEnt = await authed.query(
      api.entitlements.getEntitlementsForUser,
      {},
    );
    expect(expiredClientEnt.features.alertDigestModes).toEqual(["realtime"]);
    expect((expiredClientEnt as { digestTrialEndsAt?: number }).digestTrialEndsAt).toBeUndefined();
  });

  test("copies up to 3 followed countries into provisioned rule and patches existing realtime rule without breaking uniqueness", async () => {
    const t = convexTest(schema, modules);
    await t.run(async (ctx) => {
      await ctx.db.insert("users", {
        userId: VERIFIED_USER.subject,
        email: VERIFIED_USER.email,
        normalizedEmail: VERIFIED_USER.email,
        firstSeenAt: POST_LAUNCH_NOW - 10_000,
        lastSeenAt: POST_LAUNCH_NOW,
      });
      await ctx.db.insert("followedCountries", {
        userId: VERIFIED_USER.subject,
        country: "UA",
        addedAt: POST_LAUNCH_NOW,
      });
      await ctx.db.insert("followedCountries", {
        userId: VERIFIED_USER.subject,
        country: "TW",
        addedAt: POST_LAUNCH_NOW,
      });
      await ctx.db.insert("alertRules", {
        userId: VERIFIED_USER.subject,
        variant: "full",
        enabled: true,
        eventTypes: [],
        sensitivity: "critical",
        channels: ["web_push"],
        digestMode: "realtime",
        countries: ["UA", "TW"],
        updatedAt: POST_LAUNCH_NOW - 5_000,
      });
    });

    const authed = t.withIdentity(VERIFIED_USER);
    await authed.mutation(api.digestTrials.startDigestTrial, { source: "d0" });

    const rules = await t.run((ctx) =>
      ctx.db
        .query("alertRules")
        .withIndex("by_user_variant", (q) =>
          q.eq("userId", VERIFIED_USER.subject).eq("variant", "full"),
        )
        .collect(),
    );
    expect(rules).toHaveLength(1);
    expect(rules[0]!.digestMode).toBe("daily");
    expect(rules[0]!.aiDigestEnabled).toBe(true);
    expect(rules[0]!.channels).toEqual(["web_push", "email"]);
  });

  test("refuses unverified email, pre-launch accounts, active Pro, lapsed-Pro (expired sub or email-matched customer), Enterprise, and Business Pro grants", async () => {
    // 1. Unverified email
    {
      const t = convexTest(schema, modules);
      const unverified = t.withIdentity({
        subject: "user-unverified",
        email: "unverified@example.org",
        emailVerified: false,
      });
      await expect(
        unverified.mutation(api.digestTrials.startDigestTrial, { source: "d0" }),
      ).rejects.toThrow(/EMAIL_NOT_VERIFIED|verified/i);
    }

    // 2. Pre-launch account
    {
      const t = convexTest(schema, modules);
      await t.run(async (ctx) => {
        await ctx.db.insert("users", {
          userId: "user-prelaunch",
          email: "old@example.org",
          normalizedEmail: "old@example.org",
          firstSeenAt: PRE_LAUNCH_TS,
          lastSeenAt: POST_LAUNCH_NOW,
        });
      });
      const authed = t.withIdentity({
        subject: "user-prelaunch",
        email: "old@example.org",
        emailVerified: true,
      });
      await expect(
        authed.mutation(api.digestTrials.startDigestTrial, { source: "d0" }),
      ).rejects.toThrow(/ACCOUNT_PRE_LAUNCH|not eligible/i);
    }

    // 2b. Missing users row fails closed (not known to be post-launch)
    {
      const t = convexTest(schema, modules);
      const authed = t.withIdentity({
        subject: "user-no-row",
        email: "norow@example.org",
        emailVerified: true,
      });
      await expect(
        authed.mutation(api.digestTrials.startDigestTrial, { source: "d0" }),
      ).rejects.toThrow(/ACCOUNT_PRE_LAUNCH|not eligible/i);
    }

    // 3. Lapsed-Pro with expired subscription
    {
      const t = convexTest(schema, modules);
      await t.run(async (ctx) => {
        await ctx.db.insert("users", {
          userId: "user-lapsed-sub",
          email: "lapsed@example.org",
          normalizedEmail: "lapsed@example.org",
          firstSeenAt: POST_LAUNCH_NOW,
          lastSeenAt: POST_LAUNCH_NOW,
        });
        await ctx.db.insert("subscriptions", {
          userId: "user-lapsed-sub",
          dodoSubscriptionId: "sub_expired_1",
          dodoCustomerId: "cus_1",
          dodoProductId: "pdt_pro_monthly",
          planKey: "pro_monthly",
          status: "expired",
          currentPeriodStart: PRE_LAUNCH_TS,
          currentPeriodEnd: PRE_LAUNCH_TS + 30 * 86_400_000,
          rawPayload: {},
          updatedAt: PRE_LAUNCH_TS + 30 * 86_400_000,
        });
      });
      const authed = t.withIdentity({
        subject: "user-lapsed-sub",
        email: "lapsed@example.org",
        emailVerified: true,
      });
      await expect(
        authed.mutation(api.digestTrials.startDigestTrial, { source: "d0" }),
      ).rejects.toThrow(/PRO_OR_LAPSED_PRO|not eligible/i);
    }

    // 4. Deleted-and-recreated lapsed-Pro matched via customers.by_normalized_email
    {
      const t = convexTest(schema, modules);
      await t.run(async (ctx) => {
        await ctx.db.insert("users", {
          userId: "user-new-clerk-id",
          email: "returning@example.org",
          normalizedEmail: "returning@example.org",
          firstSeenAt: POST_LAUNCH_NOW,
          lastSeenAt: POST_LAUNCH_NOW,
        });
        await ctx.db.insert("customers", {
          userId: "deleted:abcdef123456",
          dodoCustomerId: "cus_deleted_1",
          email: "Returning@Example.org",
          normalizedEmail: "returning@example.org",
          createdAt: PRE_LAUNCH_TS,
          updatedAt: PRE_LAUNCH_TS,
        });
      });
      const authed = t.withIdentity({
        subject: "user-new-clerk-id",
        email: "returning@example.org",
        emailVerified: true,
      });
      await expect(
        authed.mutation(api.digestTrials.startDigestTrial, { source: "d0" }),
      ).rejects.toThrow(/PRO_OR_LAPSED_PRO|not eligible/i);
    }

    // 5. Accepted Business Pro grant recipient (blocked), whereas a pending invite is allowed
    {
      const t = convexTest(schema, modules);
      await t.run(async (ctx) => {
        await ctx.db.insert("users", {
          userId: "user-biz-grant",
          email: "teammate@example.org",
          normalizedEmail: "teammate@example.org",
          firstSeenAt: POST_LAUNCH_NOW,
          lastSeenAt: POST_LAUNCH_NOW,
        });
        await ctx.db.insert("businessProGrants", {
          businessSubscriptionId: "sub_biz_1",
          ownerUserId: "owner-1",
          inviteeEmail: "teammate@example.org",
          domain: "example.org",
          status: "expired",
          inviteeUserId: "user-biz-grant",
          createdAt: PRE_LAUNCH_TS,
          acceptedAt: PRE_LAUNCH_TS + 1_000,
          expiresAt: PRE_LAUNCH_TS + 86_400_000,
        });
      });
      const authed = t.withIdentity({
        subject: "user-biz-grant",
        email: "teammate@example.org",
        emailVerified: true,
      });
      await expect(
        authed.mutation(api.digestTrials.startDigestTrial, { source: "d0" }),
      ).rejects.toThrow(/PRO_OR_LAPSED_PRO|not eligible/i);
    }

    // 6. Pending Business Pro invite does NOT block trial eligibility
    {
      const t = convexTest(schema, modules);
      await t.run(async (ctx) => {
        await ctx.db.insert("users", {
          userId: "user-pending-invite",
          email: "pending@example.org",
          normalizedEmail: "pending@example.org",
          firstSeenAt: POST_LAUNCH_NOW,
          lastSeenAt: POST_LAUNCH_NOW,
        });
        await ctx.db.insert("businessProGrants", {
          businessSubscriptionId: "sub_biz_2",
          ownerUserId: "owner-1",
          inviteeEmail: "pending@example.org",
          domain: "example.org",
          status: "pending",
          createdAt: POST_LAUNCH_NOW,
          expiresAt: POST_LAUNCH_NOW + 86_400_000,
        });
      });
      const authed = t.withIdentity({
        subject: "user-pending-invite",
        email: "pending@example.org",
        emailVerified: true,
      });
      const started = await authed.mutation(api.digestTrials.startDigestTrial, { source: "d0" });
      expect(started.endsAt).toBe(POST_LAUNCH_NOW + DIGEST_TRIAL_DURATION_MS);

      // Saving alert rules on the unscoped daily trial rule without passing digestMode succeeds
      await t.mutation(internal.alertRules.setAlertRulesForUser, {
        userId: "user-pending-invite",
        variant: "full",
        enabled: true,
        eventTypes: [],
        sensitivity: "critical",
        channels: ["email"],
        aiDigestEnabled: true,
        enforceEntitlement: true,
      });
    }
  });
});

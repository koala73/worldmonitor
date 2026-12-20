import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import schema from "../schema";
import { api, internal } from "../_generated/api";
import { DIGEST_TRIAL_DAY2_DEFER_MS, DIGEST_TRIAL_DURATION_MS } from "../digestTrials";
import { loadAlertCapabilities } from "../lib/alertCapabilities";

const modules = import.meta.glob("../**/*.ts");

const POST_LAUNCH_NOW = Date.parse("2026-12-10T12:00:00Z");
const MATURE_FIRST_SEEN_AT = POST_LAUNCH_NOW - DIGEST_TRIAL_DAY2_DEFER_MS;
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
        firstSeenAt: MATURE_FIRST_SEEN_AT,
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
        firstSeenAt: MATURE_FIRST_SEEN_AT,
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
          firstSeenAt: MATURE_FIRST_SEEN_AT,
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

  test("keeps an existing verified email channel instead of overwriting it with the login email", async () => {
    const t = convexTest(schema, modules);
    await t.run(async (ctx) => {
      await ctx.db.insert("users", {
        userId: VERIFIED_USER.subject,
        email: VERIFIED_USER.email,
        normalizedEmail: VERIFIED_USER.email,
        firstSeenAt: MATURE_FIRST_SEEN_AT,
        lastSeenAt: POST_LAUNCH_NOW,
      });
      await ctx.db.insert("notificationChannels", {
        userId: VERIFIED_USER.subject,
        channelType: "email",
        email: "earlier-account-address@example.org",
        emailOwnership: "verified_account",
        verified: true,
        linkedAt: POST_LAUNCH_NOW - 50_000,
      });
    });

    await t.withIdentity(VERIFIED_USER).mutation(api.digestTrials.startDigestTrial, { source: "d0" });

    const channels = await t.run((ctx) =>
      ctx.db
        .query("notificationChannels")
        .withIndex("by_user_channel", (q) => q.eq("userId", VERIFIED_USER.subject).eq("channelType", "email"))
        .collect(),
    );
    expect(channels).toHaveLength(1);
    expect(channels[0]!.email).toBe("earlier-account-address@example.org");
    expect(channels[0]!.linkedAt).toBe(POST_LAUNCH_NOW - 50_000);
  });

  test("upgrades a legacy (unverified-ownership) email channel to the verified login email", async () => {
    const t = convexTest(schema, modules);
    await t.run(async (ctx) => {
      await ctx.db.insert("users", {
        userId: VERIFIED_USER.subject,
        email: VERIFIED_USER.email,
        normalizedEmail: VERIFIED_USER.email,
        firstSeenAt: MATURE_FIRST_SEEN_AT,
        lastSeenAt: POST_LAUNCH_NOW,
      });
      await ctx.db.insert("notificationChannels", {
        userId: VERIFIED_USER.subject,
        channelType: "email",
        email: "typed-but-unproven@example.org",
        verified: true,
        linkedAt: POST_LAUNCH_NOW - 50_000,
      });
    });

    await t.withIdentity(VERIFIED_USER).mutation(api.digestTrials.startDigestTrial, { source: "d0" });

    const channel = await t.run((ctx) =>
      ctx.db
        .query("notificationChannels")
        .withIndex("by_user_channel", (q) => q.eq("userId", VERIFIED_USER.subject).eq("channelType", "email"))
        .unique(),
    );
    expect(channel?.email).toBe(VERIFIED_USER.email);
    expect(channel?.emailOwnership).toBe("verified_account");
  });

  async function seedRealtimeRuleUser(t: ReturnType<typeof convexTest>, enabled: boolean) {
    await t.run(async (ctx) => {
      await ctx.db.insert("users", {
        userId: VERIFIED_USER.subject,
        email: VERIFIED_USER.email,
        normalizedEmail: VERIFIED_USER.email,
        firstSeenAt: MATURE_FIRST_SEEN_AT,
        lastSeenAt: POST_LAUNCH_NOW,
      });
      await ctx.db.insert("alertRules", {
        userId: VERIFIED_USER.subject,
        variant: "full",
        enabled,
        eventTypes: [],
        sensitivity: "critical",
        channels: ["web_push"],
        digestMode: "realtime",
        countries: ["UA"],
        updatedAt: POST_LAUNCH_NOW - 5_000,
      });
    });
  }

  async function fullRule(t: ReturnType<typeof convexTest>) {
    return t.run((ctx) =>
      ctx.db
        .query("alertRules")
        .withIndex("by_user_variant", (q) => q.eq("userId", VERIFIED_USER.subject).eq("variant", "full"))
        .unique(),
    );
  }

  test("a real-time rule switched to the trial digest is restored when the trial ends", async () => {
    const t = convexTest(schema, modules);
    await seedRealtimeRuleUser(t, true);
    const authed = t.withIdentity(VERIFIED_USER);

    const started = await authed.mutation(api.digestTrials.startDigestTrial, { source: "d0" });
    expect(started.pausedRealtimeAlerts).toBe(true);
    const during = await authed.query(api.entitlements.getEntitlementsForUser, {});
    expect((during as { digestTrialPausedRealtime?: boolean }).digestTrialPausedRealtime).toBe(true);

    vi.setSystemTime(started.endsAt);
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    const rule = await fullRule(t);
    expect(rule?.digestMode).toBe("realtime");
    expect(rule?.enabled).toBe(true);
    expect(rule?.channels).toEqual(["web_push"]);
    expect(rule?.aiDigestEnabled).toBeUndefined();
    expect(rule?.countries).toEqual(["UA"]);
  });

  test("a paused real-time rule is enabled for the trial and paused again at expiry", async () => {
    const t = convexTest(schema, modules);
    await seedRealtimeRuleUser(t, false);
    const started = await t
      .withIdentity(VERIFIED_USER)
      .mutation(api.digestTrials.startDigestTrial, { source: "d0" });
    expect((await fullRule(t))?.enabled).toBe(true);

    vi.setSystemTime(started.endsAt);
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const rule = await fullRule(t);
    expect(rule?.digestMode).toBe("realtime");
    expect(rule?.enabled).toBe(false);
  });

  test("expiry leaves the rule alone when the user changed its delivery mode during the trial", async () => {
    const t = convexTest(schema, modules);
    await seedRealtimeRuleUser(t, true);
    const started = await t
      .withIdentity(VERIFIED_USER)
      .mutation(api.digestTrials.startDigestTrial, { source: "d0" });
    await t.run(async (ctx) => {
      const rule = await ctx.db
        .query("alertRules")
        .withIndex("by_user_variant", (q) => q.eq("userId", VERIFIED_USER.subject).eq("variant", "full"))
        .unique();
      await ctx.db.patch(rule!._id, { digestMode: "realtime", channels: ["email"], updatedAt: Date.now() });
    });

    vi.setSystemTime(started.endsAt);
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const rule = await fullRule(t);
    expect(rule?.digestMode).toBe("realtime");
    expect(rule?.channels).toEqual(["email"]);
  });

  test("a trial that created a new rule reports no paused real-time alerts", async () => {
    const t = convexTest(schema, modules);
    await t.run(async (ctx) => {
      await ctx.db.insert("users", {
        userId: VERIFIED_USER.subject,
        email: VERIFIED_USER.email,
        normalizedEmail: VERIFIED_USER.email,
        firstSeenAt: MATURE_FIRST_SEEN_AT,
        lastSeenAt: POST_LAUNCH_NOW,
      });
    });
    const started = await t
      .withIdentity(VERIFIED_USER)
      .mutation(api.digestTrials.startDigestTrial, { source: "d0" });
    expect(started.pausedRealtimeAlerts).toBe(false);
  });

  test("expiry keeps the daily digest for an account that upgraded to Pro during the trial", async () => {
    const t = convexTest(schema, modules);
    await seedRealtimeRuleUser(t, true);
    const started = await t
      .withIdentity(VERIFIED_USER)
      .mutation(api.digestTrials.startDigestTrial, { source: "d0" });
    await t.run(async (ctx) => {
      await ctx.db.insert("entitlements", {
        userId: VERIFIED_USER.subject,
        planKey: "pro_monthly",
        features: {
          tier: 1,
          maxDashboards: 10,
          apiAccess: false,
          apiRateLimit: 0,
          prioritySupport: false,
          exportFormats: [],
        },
        validUntil: started.endsAt + 30 * 86_400_000,
        updatedAt: Date.now(),
      });
    });

    vi.setSystemTime(started.endsAt);
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect((await fullRule(t))?.digestMode).toBe("daily");
  });

  test("the provisioned rule fits the account-wide free country cap with another variant's countries", async () => {
    const t = convexTest(schema, modules);
    await t.run(async (ctx) => {
      await ctx.db.insert("users", {
        userId: VERIFIED_USER.subject,
        email: VERIFIED_USER.email,
        normalizedEmail: VERIFIED_USER.email,
        firstSeenAt: MATURE_FIRST_SEEN_AT,
        lastSeenAt: POST_LAUNCH_NOW,
      });
      await ctx.db.insert("alertRules", {
        userId: VERIFIED_USER.subject,
        variant: "tech",
        enabled: true,
        eventTypes: [],
        sensitivity: "critical",
        channels: ["web_push"],
        digestMode: "realtime",
        countries: ["US", "CN", "IN"],
        updatedAt: POST_LAUNCH_NOW - 5_000,
      });
      for (const country of ["CN", "UA", "TW"]) {
        await ctx.db.insert("followedCountries", { userId: VERIFIED_USER.subject, country, addedAt: POST_LAUNCH_NOW });
      }
    });
    await t.withIdentity(VERIFIED_USER).mutation(api.digestTrials.startDigestTrial, { source: "d0" });

    const rules = await t.run((ctx) =>
      ctx.db.query("alertRules").withIndex("by_user", (q) => q.eq("userId", VERIFIED_USER.subject)).collect(),
    );
    const union = new Set(rules.filter((r) => r.enabled).flatMap((r) => r.countries ?? []));
    expect(union.size).toBeLessThanOrEqual(3);
    const full = rules.find((r) => r.variant === "full");
    // CN is already in the account's scope, so it is the one followed country that fits.
    expect(full?.countries).toEqual(["CN"]);
  });

  test("expiry keeps a rule disabled when the user turned it off during the trial", async () => {
    const t = convexTest(schema, modules);
    await seedRealtimeRuleUser(t, true);
    const started = await t
      .withIdentity(VERIFIED_USER)
      .mutation(api.digestTrials.startDigestTrial, { source: "d0" });
    await t.run(async (ctx) => {
      const rule = await ctx.db
        .query("alertRules")
        .withIndex("by_user_variant", (q) => q.eq("userId", VERIFIED_USER.subject).eq("variant", "full"))
        .unique();
      await ctx.db.patch(rule!._id, { enabled: false, updatedAt: Date.now() });
    });

    vi.setSystemTime(started.endsAt);
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const rule = await fullRule(t);
    expect(rule?.digestMode).toBe("realtime");
    expect(rule?.enabled).toBe(false);
  });

  test("the paused-real-time flag clears once the user switches the rule back to real-time", async () => {
    const t = convexTest(schema, modules);
    await seedRealtimeRuleUser(t, true);
    const authed = t.withIdentity(VERIFIED_USER);
    await authed.mutation(api.digestTrials.startDigestTrial, { source: "d0" });
    await t.run(async (ctx) => {
      const rule = await ctx.db
        .query("alertRules")
        .withIndex("by_user_variant", (q) => q.eq("userId", VERIFIED_USER.subject).eq("variant", "full"))
        .unique();
      await ctx.db.patch(rule!._id, { digestMode: "realtime", updatedAt: Date.now() });
    });
    const ent = await authed.query(api.entitlements.getEntitlementsForUser, {});
    expect((ent as { digestTrialPausedRealtime?: boolean }).digestTrialPausedRealtime).toBe(false);
  });

  test("enabling a paused full rule for the trial keeps the account within the free country cap, and expiry restores its scope", async () => {
    const t = convexTest(schema, modules);
    await t.run(async (ctx) => {
      await ctx.db.insert("users", {
        userId: VERIFIED_USER.subject,
        email: VERIFIED_USER.email,
        normalizedEmail: VERIFIED_USER.email,
        firstSeenAt: MATURE_FIRST_SEEN_AT,
        lastSeenAt: POST_LAUNCH_NOW,
      });
      await ctx.db.insert("alertRules", {
        userId: VERIFIED_USER.subject, variant: "tech", enabled: true, eventTypes: [],
        sensitivity: "critical", channels: ["web_push"], digestMode: "realtime",
        countries: ["US", "CN", "IN"], updatedAt: POST_LAUNCH_NOW - 5_000,
      });
      await ctx.db.insert("alertRules", {
        userId: VERIFIED_USER.subject, variant: "full", enabled: false, eventTypes: [],
        sensitivity: "critical", channels: ["web_push"], digestMode: "realtime",
        countries: ["UA", "CN", "PL"], updatedAt: POST_LAUNCH_NOW - 5_000,
      });
    });
    const started = await t
      .withIdentity(VERIFIED_USER)
      .mutation(api.digestTrials.startDigestTrial, { source: "d0" });
    const rules = await t.run((ctx) =>
      ctx.db.query("alertRules").withIndex("by_user", (q) => q.eq("userId", VERIFIED_USER.subject)).collect(),
    );
    const union = new Set(rules.filter((r) => r.enabled).flatMap((r) => r.countries ?? []));
    expect(union.size).toBeLessThanOrEqual(3);
    expect(rules.find((r) => r.variant === "full")?.countries).toEqual(["CN"]);

    vi.setSystemTime(started.endsAt);
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const full = await fullRule(t);
    expect(full?.enabled).toBe(false);
    expect(full?.countries).toEqual(["UA", "CN", "PL"]);
  });

  test("startDigestTrial falls back to matching webhook-verified enrollment when JWT omits email_verified, but rejects explicit false or mismatched email", async () => {
    const t = convexTest(schema, modules);
    await t.run(async (ctx) => {
      await ctx.db.insert("users", {
        userId: VERIFIED_USER.subject,
        email: VERIFIED_USER.email,
        normalizedEmail: VERIFIED_USER.email,
        firstSeenAt: MATURE_FIRST_SEEN_AT,
        lastSeenAt: POST_LAUNCH_NOW,
      });
      await ctx.db.insert("lifecycleEnrollments", {
        userId: VERIFIED_USER.subject,
        cohort: "treatment",
        enrolledAt: POST_LAUNCH_NOW - 60_000,
        emailVerifiedAt: POST_LAUNCH_NOW - 60_000,
        verifiedEmail: VERIFIED_USER.email,
      });
    });

    // Explicit false -> rejected even when enrollment has verifiedEmail
    await expect(
      t
        .withIdentity({
          subject: VERIFIED_USER.subject,
          email: VERIFIED_USER.email,
          emailVerified: false,
        })
        .mutation(api.digestTrials.startDigestTrial, { source: "d0" }),
    ).rejects.toThrow(/EMAIL_NOT_VERIFIED|verified account email/i);

    // Omitted claim with a different email -> rejected
    await expect(
      t
        .withIdentity({
          subject: VERIFIED_USER.subject,
          email: "other@example.org",
        })
        .mutation(api.digestTrials.startDigestTrial, { source: "d0" }),
    ).rejects.toThrow(/EMAIL_NOT_VERIFIED|verified account email/i);

    // Omitted claim with the exact same webhook-verified email -> succeeds
    const started = await t
      .withIdentity({
        subject: VERIFIED_USER.subject,
        email: VERIFIED_USER.email,
      })
      .mutation(api.digestTrials.startDigestTrial, { source: "d0" });
    expect(started.startedAt).toBe(POST_LAUNCH_NOW);
  });

  test("a fitting followed country is found past the first three follows", async () => {
    const t = convexTest(schema, modules);
    await t.run(async (ctx) => {
      await ctx.db.insert("users", {
        userId: VERIFIED_USER.subject,
        email: VERIFIED_USER.email,
        normalizedEmail: VERIFIED_USER.email,
        firstSeenAt: MATURE_FIRST_SEEN_AT,
        lastSeenAt: POST_LAUNCH_NOW,
      });
      await ctx.db.insert("alertRules", {
        userId: VERIFIED_USER.subject, variant: "tech", enabled: true, eventTypes: [],
        sensitivity: "critical", channels: ["web_push"], digestMode: "realtime",
        countries: ["US", "CN", "IN"], updatedAt: POST_LAUNCH_NOW - 5_000,
      });
      for (const country of ["UA", "TW", "PL", "CN"]) {
        await ctx.db.insert("followedCountries", { userId: VERIFIED_USER.subject, country, addedAt: POST_LAUNCH_NOW });
      }
    });
    await t.withIdentity(VERIFIED_USER).mutation(api.digestTrials.startDigestTrial, { source: "d0" });
    expect((await fullRule(t))?.countries).toEqual(["CN"]);
  });
  test("getMyDigestTrialStatus reports eligible, active, ended and ineligible accounts so the S0 link never offers a second trial", async () => {
    const t = convexTest(schema, modules);
    expect(await t.query(api.digestTrials.getMyDigestTrialStatus, {})).toEqual({ state: "signed_out" });
    // A brand-new account whose users row is not written yet is not pre-launch.
    expect(
      await t.withIdentity(VERIFIED_USER).query(api.digestTrials.getMyDigestTrialStatus, {}),
    ).toEqual({ state: "unknown" });

    await t.run(async (ctx) => {
      await ctx.db.insert("users", {
        userId: VERIFIED_USER.subject,
        email: VERIFIED_USER.email,
        normalizedEmail: VERIFIED_USER.email,
        firstSeenAt: POST_LAUNCH_NOW - 60_000,
        lastSeenAt: POST_LAUNCH_NOW,
      });
      await ctx.db.insert("users", {
        userId: "user-pre-launch",
        email: "old@example.org",
        normalizedEmail: "old@example.org",
        firstSeenAt: PRE_LAUNCH_TS,
        lastSeenAt: POST_LAUNCH_NOW,
      });
    });
    const authed = t.withIdentity(VERIFIED_USER);
    expect(await authed.query(api.digestTrials.getMyDigestTrialStatus, {})).toEqual({
      state: "eligible",
      day0Deferred: true,
    });

    // Non-S0 sources (and forged S0 without a sent legacy S0 email) are rejected server-side while account age < 48h
    await expect(
      authed.mutation(api.digestTrials.startDigestTrial, { source: "s1" }),
    ).rejects.toThrow(/TRIAL_DAY0_DEFERRED|48 hours/i);
    await expect(
      authed.mutation(api.digestTrials.startDigestTrial, { source: "s0" }),
    ).rejects.toThrow(/TRIAL_DAY0_DEFERRED|48 hours/i);

    // Already-delivered legacy S0 email links (status === "sent", offersTrial !== false) remain redeemable during the first 48h
    await t.run(async (ctx) => {
      await ctx.db.insert("lifecycleEmails", {
        userId: VERIFIED_USER.subject,
        stage: "s0",
        status: "sent",
        claimedAt: POST_LAUNCH_NOW - 30_000,
        sentAt: POST_LAUNCH_NOW - 20_000,
      });
    });
    expect(await authed.query(api.digestTrials.getMyDigestTrialStatus, {})).toEqual({
      state: "eligible",
      day0Deferred: true,
      s0Grandfathered: true,
    });
    await authed.mutation(api.digestTrials.startDigestTrial, { source: "s0" });
    const endsAt = POST_LAUNCH_NOW + DIGEST_TRIAL_DURATION_MS;
    expect(await authed.query(api.digestTrials.getMyDigestTrialStatus, {})).toEqual({
      state: "active",
      endsAt,
    });

    vi.setSystemTime(endsAt);
    expect(await authed.query(api.digestTrials.getMyDigestTrialStatus, {})).toEqual({
      state: "ended",
      endsAt,
    });

    const preLaunch = t.withIdentity({
      subject: "user-pre-launch",
      email: "old@example.org",
      emailVerified: true,
    });
    expect(await preLaunch.query(api.digestTrials.getMyDigestTrialStatus, {})).toEqual({
      state: "ineligible",
      reason: "ACCOUNT_PRE_LAUNCH",
    });
  });

  test("a second start reports the existing trial's end date so the client can show it instead of an error", async () => {
    const t = convexTest(schema, modules);
    await t.run(async (ctx) => {
      await ctx.db.insert("users", {
        userId: VERIFIED_USER.subject,
        email: VERIFIED_USER.email,
        normalizedEmail: VERIFIED_USER.email,
        firstSeenAt: MATURE_FIRST_SEEN_AT,
        lastSeenAt: POST_LAUNCH_NOW,
      });
    });
    const authed = t.withIdentity(VERIFIED_USER);
    const first = await authed.mutation(api.digestTrials.startDigestTrial, { source: "d0" });
    const refusal = await authed
      .mutation(api.digestTrials.startDigestTrial, { source: "s0" })
      .then(() => null, (err: unknown) => err as { data?: unknown });
    // convex-test hands the data back serialized; the browser client parses it.
    const data = typeof refusal?.data === "string" ? JSON.parse(refusal.data) : refusal?.data;
    expect(data).toEqual({
      code: "TRIAL_ALREADY_USED",
      message: "This account has already used its 7-day Pro digest trial.",
      endsAt: first.endsAt,
    });
  });

  test("getMyDigestTrialStatus includes lifecycle cohort when enrolled and startDigestTrial accepts soft_wall", async () => {
    const t = convexTest(schema, modules);
    await t.run(async (ctx) => {
      await ctx.db.insert("users", {
        userId: "user-holdout",
        email: "holdout@example.org",
        normalizedEmail: "holdout@example.org",
        firstSeenAt: POST_LAUNCH_NOW - 60_000,
        lastSeenAt: POST_LAUNCH_NOW,
      });
      await ctx.db.insert("lifecycleEnrollments", {
        userId: "user-holdout",
        cohort: "holdout",
        enrolledAt: POST_LAUNCH_NOW - 60_000,
      });
      await ctx.db.insert("users", {
        userId: "user-treatment",
        email: "treatment@example.org",
        normalizedEmail: "treatment@example.org",
        firstSeenAt: POST_LAUNCH_NOW - 60_000,
        lastSeenAt: POST_LAUNCH_NOW,
      });
      await ctx.db.insert("lifecycleEnrollments", {
        userId: "user-treatment",
        cohort: "treatment",
        enrolledAt: POST_LAUNCH_NOW - 60_000,
      });
    });

    const holdout = t.withIdentity({
      subject: "user-holdout",
      email: "holdout@example.org",
      emailVerified: true,
    });
    expect(await holdout.query(api.digestTrials.getMyDigestTrialStatus, {})).toEqual({
      state: "eligible",
      cohort: "holdout",
      day0Deferred: true,
    });

    const treatment = t.withIdentity({
      subject: "user-treatment",
      email: "treatment@example.org",
      emailVerified: true,
    });
    expect(await treatment.query(api.digestTrials.getMyDigestTrialStatus, {})).toEqual({
      state: "eligible",
      cohort: "treatment",
      day0Deferred: true,
    });

    // Once the account reaches Day 2 (>= 48h), day0Deferred clears for proactive surfaces.
    vi.setSystemTime(POST_LAUNCH_NOW + DIGEST_TRIAL_DAY2_DEFER_MS);
    expect(await treatment.query(api.digestTrials.getMyDigestTrialStatus, {})).toEqual({
      state: "eligible",
      cohort: "treatment",
    });

    const started = await treatment.mutation(api.digestTrials.startDigestTrial, {
      source: "soft_wall",
    });
    expect(started.endsAt).toBeGreaterThan(started.startedAt);
    const trialRow = await t.run(async (ctx) =>
      ctx.db
        .query("digestTrials")
        .withIndex("by_userId", (q) => q.eq("userId", "user-treatment"))
        .first(),
    );
    expect(trialRow?.source).toBe("soft_wall");
  });

  test("enforces the 48-hour server age rule across all sources (including un-grandfathered s0) while grandfathering pre-deploy trial-offering s0 sends", async () => {
    const t = convexTest(schema, modules);
    await t.run(async (ctx) => {
      await ctx.db.insert("users", {
        userId: "user-early",
        email: "early@example.org",
        normalizedEmail: "early@example.org",
        firstSeenAt: POST_LAUNCH_NOW - DIGEST_TRIAL_DAY2_DEFER_MS + 1,
        lastSeenAt: POST_LAUNCH_NOW,
      });
      await ctx.db.insert("users", {
        userId: "user-legacy-s0",
        email: "legacy-s0@example.org",
        normalizedEmail: "legacy-s0@example.org",
        firstSeenAt: POST_LAUNCH_NOW - 60_000,
        lastSeenAt: POST_LAUNCH_NOW,
      });
      // Pre-deploy S0 row: status === "sent" with offersTrial omitted (undefined)
      await ctx.db.insert("lifecycleEmails", {
        userId: "user-legacy-s0",
        stage: "s0",
        status: "sent",
        claimedAt: POST_LAUNCH_NOW - 55_000,
        sentAt: POST_LAUNCH_NOW - 50_000,
      });
    });

    const early = t.withIdentity({
      subject: "user-early",
      email: "early@example.org",
      emailVerified: true,
    });
    // All 5 sources — including caller-supplied source: "s0" without a sent trial-offering S0 ledger row — are deferred
    for (const source of ["d0", "s0", "s1", "settings", "soft_wall"] as const) {
      const refusal = await early
        .mutation(api.digestTrials.startDigestTrial, { source })
        .then(() => null, (err: unknown) => err as { data?: unknown });
      const data = typeof refusal?.data === "string" ? JSON.parse(refusal.data) : refusal?.data;
      expect(data).toEqual({
        code: "TRIAL_DAY0_DEFERRED",
        message: "The 7-day Pro digest trial opens 48 hours after signup.",
      });
    }

    // Even after a post-deploy watch-setup S0 email is sent (offersTrial: false), source: "s0" remains deferred
    await t.run(async (ctx) => {
      await ctx.db.insert("lifecycleEmails", {
        userId: "user-early",
        stage: "s0",
        status: "sent",
        claimedAt: POST_LAUNCH_NOW - 10_000,
        sentAt: POST_LAUNCH_NOW - 5_000,
        offersTrial: false,
      });
    });
    expect(await early.query(api.digestTrials.getMyDigestTrialStatus, {})).toEqual({
      state: "eligible",
      day0Deferred: true,
    });
    const postDeployS0Refusal = await early
      .mutation(api.digestTrials.startDigestTrial, { source: "s0" })
      .then(() => null, (err: unknown) => err as { data?: unknown });
    const postDeployS0Data =
      typeof postDeployS0Refusal?.data === "string"
        ? JSON.parse(postDeployS0Refusal.data)
        : postDeployS0Refusal?.data;
    expect(postDeployS0Data).toEqual({
      code: "TRIAL_DAY0_DEFERRED",
      message: "The 7-day Pro digest trial opens 48 hours after signup.",
    });

    // Meanwhile, a genuine pre-deploy S0 recipient (status === "sent", offersTrial !== false) is grandfathered
    const legacyS0 = t.withIdentity({
      subject: "user-legacy-s0",
      email: "legacy-s0@example.org",
      emailVerified: true,
    });
    expect(await legacyS0.query(api.digestTrials.getMyDigestTrialStatus, {})).toEqual({
      state: "eligible",
      day0Deferred: true,
      s0Grandfathered: true,
    });
    const legacyStarted = await legacyS0.mutation(api.digestTrials.startDigestTrial, {
      source: "s0",
    });
    expect(legacyStarted.startedAt).toBe(POST_LAUNCH_NOW);

    // Exact 48h boundary unlocks server-side startDigestTrial for S1
    vi.setSystemTime(POST_LAUNCH_NOW + 1);
    const started = await early.mutation(api.digestTrials.startDigestTrial, { source: "s1" });
    expect(started.startedAt).toBe(POST_LAUNCH_NOW + 1);
    expect(started.endsAt).toBe(POST_LAUNCH_NOW + 1 + DIGEST_TRIAL_DURATION_MS);
  });
});

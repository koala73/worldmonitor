import { convexTest } from "convex-test";
import { describe, expect, test } from "vitest";
import { api, internal } from "../_generated/api";
import schema from "../schema";
import { FLAGSHIP_BEATS, FREE_TIER_BEAT_LIMIT } from "../../shared/beats";

const modules = import.meta.glob("../**/*.*s");

describe("followedBeats (Convex)", () => {
  test("enforces 1-beat free cap, supports switching after remove, and unlocks all 6 for Pro", async () => {
    const t = convexTest(schema, modules);
    const freeUser = t.withIdentity({ subject: "user_free_beats" });

    expect(await freeUser.query(api.followedBeats.listBeats, {})).toEqual([]);

    const first = await freeUser.mutation(api.followedBeats.addBeat, { beat: "energy" });
    expect(first).toEqual({ ok: true, beats: ["energy"], count: 1 });

    // Idempotent re-add
    const dup = await freeUser.mutation(api.followedBeats.addBeat, { beat: "ENERGY" });
    expect(dup).toEqual({ ok: true, beats: ["energy"], count: 1 });

    // Second beat hits FREE_CAP
    // Returned, not thrown: Convex auto-Sentry forwards intentional throws.
    const capped = await freeUser.mutation(api.followedBeats.addBeat, { beat: "shipping" });
    expect(capped).toEqual({
      ok: false,
      reason: "FREE_CAP",
      currentCount: 1,
      limit: FREE_TIER_BEAT_LIMIT,
    });

    // Remove and switch to shipping
    const removed = await freeUser.mutation(api.followedBeats.removeBeat, { beat: "energy" });
    expect(removed).toEqual({ ok: true, beats: [], count: 0 });
    const switched = await freeUser.mutation(api.followedBeats.addBeat, { beat: "shipping" });
    expect(switched).toEqual({ ok: true, beats: ["shipping"], count: 1 });

    // Grant active Pro entitlement -> can follow all 6 beats
    await t.run(async (ctx) => {
      await ctx.db.insert("entitlements", {
        userId: "user_free_beats",
        planKey: "pro_monthly",
        validUntil: Date.now() + 86_400_000,
        updatedAt: Date.now(),
        features: {
          tier: 1,
          maxDashboards: 10,
          apiAccess: false,
          apiRateLimit: 0,
          prioritySupport: false,
          exportFormats: [],
        },
      });
    });

    for (const beat of FLAGSHIP_BEATS) {
      const res = await freeUser.mutation(api.followedBeats.addBeat, { beat: beat.id });
      expect(res.ok).toBe(true);
    }
    const all = await freeUser.query(api.followedBeats.listBeats, {});
    expect(all).toHaveLength(FLAGSHIP_BEATS.length);
    const internalAll = await t.query(internal.followedBeats.getFollowedBeatsForUser, {
      userId: "user_free_beats",
    });
    expect(internalAll).toEqual(all);
  });

  test("rejects invalid beat ids and merges anonymous beats within plan cap", async () => {
    const t = convexTest(schema, modules);
    const user = t.withIdentity({ subject: "user_merge_beats" });

    await expect(
      user.mutation(api.followedBeats.addBeat, { beat: "not-a-beat" }),
    ).rejects.toThrow();

    const merged = await user.mutation(api.followedBeats.mergeAnonymousBeats, {
      beats: ["cyber", "macro", "energy", "bogus"],
    });
    expect(merged).toEqual({ kept: 1, dropped: 2, beats: ["cyber"] });
    expect(await user.query(api.followedBeats.listBeats, {})).toEqual(["cyber"]);
  });

  test("mergeAnonymousBeats keeps every merged beat during an active digest trial and clamps to 1 once it expires", async () => {
    const t = convexTest(schema, modules);
    const now = Date.now();
    await t.run(async (ctx) => {
      await ctx.db.insert("digestTrials", {
        userId: "user_merge_trial_active",
        startedAt: now,
        endsAt: now + 7 * 24 * 60 * 60 * 1000,
        source: "soft_wall",
      });
      await ctx.db.insert("digestTrials", {
        userId: "user_merge_trial_expired",
        startedAt: now - 8 * 24 * 60 * 60 * 1000,
        endsAt: now - 1000,
        source: "soft_wall",
      });
    });

    const active = t.withIdentity({ subject: "user_merge_trial_active" });
    expect(
      await active.mutation(api.followedBeats.mergeAnonymousBeats, {
        beats: ["cyber", "macro", "energy"],
      }),
    ).toEqual({ kept: 3, dropped: 0, beats: ["cyber", "macro", "energy"] });

    const expired = t.withIdentity({ subject: "user_merge_trial_expired" });
    expect(
      await expired.mutation(api.followedBeats.mergeAnonymousBeats, {
        beats: ["cyber", "macro", "energy"],
      }),
    ).toEqual({ kept: 1, dropped: 2, beats: ["cyber"] });
  });

  test("returns empty list when signed out", async () => {
    const t = convexTest(schema, modules);
    expect(await t.query(api.followedBeats.listBeats, {})).toEqual([]);
  });

  test("listAllFollowedBeats paginates followed beats across users for relay enrichment", async () => {
    const t = convexTest(schema, modules);
    const u1 = t.withIdentity({ subject: "user_relay_beats_1" });
    const u2 = t.withIdentity({ subject: "user_relay_beats_2" });

    await u1.mutation(api.followedBeats.addBeat, { beat: "energy" });
    await u2.mutation(api.followedBeats.addBeat, { beat: "shipping" });

    const page = await t.query(internal.followedBeats.listAllFollowedBeats, {
      cursor: null,
      numItems: 50,
    });
    expect(page.isDone).toBe(true);
    expect(page.page).toEqual(
      expect.arrayContaining([
        { userId: "user_relay_beats_1", beats: ["energy"] },
        { userId: "user_relay_beats_2", beats: ["shipping"] },
      ]),
    );
  });

  test("a free user with a followed beat and zero countries can enable an alert rule without ALERT_COUNTRY_SCOPE_REQUIRED", async () => {
    const t = convexTest(schema, modules);
    const freeUser = t.withIdentity({ subject: "user_beat_only_rule" });

    // Without any country or beat, enabling a free realtime rule is refused.
    await expect(
      t.mutation(internal.alertRules.setNotificationConfigForUser, {
        userId: "user_beat_only_rule",
        variant: "full",
        enabled: true,
        eventTypes: [],
        sensitivity: "critical",
        channels: ["email"],
        digestMode: "realtime",
        countries: [],
      }),
    ).rejects.toThrow(/ALERT_COUNTRY_SCOPE_REQUIRED/);

    // Following 1 global beat satisfies the free scope requirement.
    await freeUser.mutation(api.followedBeats.addBeat, { beat: "energy" });
    await expect(
      t.mutation(internal.alertRules.setNotificationConfigForUser, {
        userId: "user_beat_only_rule",
        variant: "full",
        enabled: true,
        eventTypes: [],
        sensitivity: "critical",
        channels: ["email"],
        digestMode: "realtime",
        countries: [],
      }),
    ).resolves.toMatchObject({ enabled: true });
  });

  test("an active 7-day digest trial lifts the beat cap to all 6 beats, while an expired trial enforces the free 1-beat cap", async () => {
    const t = convexTest(schema, modules);
    const trialUser = t.withIdentity({ subject: "user_digest_trial_beats" });

    // Free user follows 1 beat; second beat hits FREE_CAP before trial starts.
    expect(await trialUser.mutation(api.followedBeats.addBeat, { beat: "energy" })).toEqual({
      ok: true,
      beats: ["energy"],
      count: 1,
    });
    expect(await trialUser.mutation(api.followedBeats.addBeat, { beat: "shipping" })).toEqual({
      ok: false,
      reason: "FREE_CAP",
      currentCount: 1,
      limit: 1,
    });

    // Active digest trial lifts beat cap to PAID_BEAT_LIMIT (6).
    const now = Date.now();
    await t.run(async (ctx) => {
      await ctx.db.insert("digestTrials", {
        userId: "user_digest_trial_beats",
        startedAt: now,
        endsAt: now + 7 * 24 * 60 * 60 * 1000,
        source: "soft_wall",
      });
    });

    expect(await trialUser.mutation(api.followedBeats.addBeat, { beat: "shipping" })).toEqual({
      ok: true,
      beats: ["energy", "shipping"],
      count: 2,
    });

    // Expired digest trial restores the free 1-beat cap for new additions.
    await t.run(async (ctx) => {
      const row = await ctx.db
        .query("digestTrials")
        .withIndex("by_userId", (q) => q.eq("userId", "user_digest_trial_beats"))
        .first();
      if (row) {
        await ctx.db.patch(row._id, { endsAt: now - 1000 });
      }
    });

    expect(await trialUser.mutation(api.followedBeats.addBeat, { beat: "cyber" })).toEqual({
      ok: false,
      reason: "FREE_CAP",
      currentCount: 2,
      limit: 1,
    });
  });
});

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

    expect(await freeUser.query(api.followedCountries.listBeats, {})).toEqual([]);

    const first = await freeUser.mutation(api.followedCountries.addBeat, { beat: "energy" });
    expect(first).toEqual({ ok: true, beats: ["energy"], count: 1 });

    // Idempotent re-add
    const dup = await freeUser.mutation(api.followedCountries.addBeat, { beat: "ENERGY" });
    expect(dup).toEqual({ ok: true, beats: ["energy"], count: 1 });

    // Second beat hits FREE_CAP
    const capErr = await freeUser
      .mutation(api.followedCountries.addBeat, { beat: "shipping" })
      .then(() => null, (err: unknown) => err as { data?: unknown });
    const capData = typeof capErr?.data === "string" ? JSON.parse(capErr.data) : capErr?.data;
    expect(capData).toEqual({
      kind: "FREE_CAP",
      currentCount: 1,
      limit: FREE_TIER_BEAT_LIMIT,
    });

    // Remove and switch to shipping
    const removed = await freeUser.mutation(api.followedCountries.removeBeat, { beat: "energy" });
    expect(removed).toEqual({ ok: true, beats: [], count: 0 });
    const switched = await freeUser.mutation(api.followedCountries.addBeat, { beat: "shipping" });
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
      const res = await freeUser.mutation(api.followedCountries.addBeat, { beat: beat.id });
      expect(res.ok).toBe(true);
    }
    const all = await freeUser.query(api.followedCountries.listBeats, {});
    expect(all).toHaveLength(FLAGSHIP_BEATS.length);
    const internalAll = await t.query(internal.followedCountries.getFollowedBeatsForUser, {
      userId: "user_free_beats",
    });
    expect(internalAll).toEqual(all);
  });

  test("rejects invalid beat ids and merges anonymous beats within plan cap", async () => {
    const t = convexTest(schema, modules);
    const user = t.withIdentity({ subject: "user_merge_beats" });

    await expect(
      user.mutation(api.followedCountries.addBeat, { beat: "not-a-beat" }),
    ).rejects.toThrow();

    const merged = await user.mutation(api.followedCountries.mergeAnonymousBeats, {
      beats: ["cyber", "macro", "energy", "bogus"],
    });
    expect(merged).toEqual({ kept: 1, dropped: 2, beats: ["cyber"] });
    expect(await user.query(api.followedCountries.listBeats, {})).toEqual(["cyber"]);
  });

  test("returns empty list when signed out", async () => {
    const t = convexTest(schema, modules);
    expect(await t.query(api.followedCountries.listBeats, {})).toEqual([]);
  });
});

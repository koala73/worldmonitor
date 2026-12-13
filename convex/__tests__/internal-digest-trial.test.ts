import { convexTest } from "convex-test";
import { describe, expect, test, beforeEach, afterEach } from "vitest";
import schema from "../schema";
import { internalDigestTrialHttpHandler } from "../http";
import type { ActionCtx } from "../_generated/server";

const modules = import.meta.glob("../**/*.ts");
const TEST_SECRET = "test-shared-secret-digest-trial";

describe("POST /api/internal-digest-trial", () => {
  const prevSecret = process.env.CONVEX_SERVER_SHARED_SECRET;

  beforeEach(() => {
    process.env.CONVEX_SERVER_SHARED_SECRET = TEST_SECRET;
  });

  afterEach(() => {
    if (prevSecret === undefined) {
      delete process.env.CONVEX_SERVER_SHARED_SECRET;
    } else {
      process.env.CONVEX_SERVER_SHARED_SECRET = prevSecret;
    }
  });

  test("rejects unauthorized or malformed requests", async () => {
    const t = convexTest(schema, modules);
    const ctx = {
      runQuery: (fn: never, args: never) => t.query(fn, args),
    } as unknown as ActionCtx;

    const unauth = await internalDigestTrialHttpHandler(
      ctx,
      new Request("https://example.convex.site/api/internal-digest-trial", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-convex-shared-secret": "wrong" },
        body: JSON.stringify({ userId: "user_1" }),
      }),
    );
    expect(unauth.status).toBe(401);

    const missingUser = await internalDigestTrialHttpHandler(
      ctx,
      new Request("https://example.convex.site/api/internal-digest-trial", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-convex-shared-secret": TEST_SECRET },
        body: JSON.stringify({}),
      }),
    );
    expect(missingUser.status).toBe(400);
  });

  test("returns active=true for active trial, active=false for expired or absent trial", async () => {
    const t = convexTest(schema, modules);
    const now = Date.now();
    const activeEndsAt = now + 5 * 24 * 60 * 60 * 1000;
    const expiredEndsAt = now - 60_000;

    await t.run(async (ctx) => {
      await ctx.db.insert("digestTrials", {
        userId: "user_active_trial",
        startedAt: now - 2 * 24 * 60 * 60 * 1000,
        endsAt: activeEndsAt,
        source: "soft_wall",
      });
      await ctx.db.insert("digestTrials", {
        userId: "user_expired_trial",
        startedAt: now - 8 * 24 * 60 * 60 * 1000,
        endsAt: expiredEndsAt,
        source: "d0",
      });
    });

    const ctx = {
      runQuery: (fn: never, args: never) => t.query(fn, args),
    } as unknown as ActionCtx;

    const call = (userId: string) =>
      internalDigestTrialHttpHandler(
        ctx,
        new Request("https://example.convex.site/api/internal-digest-trial", {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-convex-shared-secret": TEST_SECRET },
          body: JSON.stringify({ userId }),
        }),
      );

    const r1 = await call("user_active_trial");
    expect(r1.status).toBe(200);
    expect(await r1.json()).toEqual({ active: true, endsAt: activeEndsAt });

    const r2 = await call("user_expired_trial");
    expect(r2.status).toBe(200);
    expect(await r2.json()).toEqual({ active: false, endsAt: expiredEndsAt });

    const r3 = await call("user_no_trial");
    expect(r3.status).toBe(200);
    expect(await r3.json()).toEqual({ active: false, endsAt: null });
  });
});

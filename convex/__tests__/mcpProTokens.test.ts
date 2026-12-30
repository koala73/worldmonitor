import { convexTest } from "convex-test";
import { expect, test, describe, beforeEach, afterEach, vi } from "vitest";
import schema from "../schema";
import { api, internal } from "../_generated/api";
import { getFeaturesForPlan } from "../lib/entitlements";

const modules = import.meta.glob("../**/*.ts");

// ---------------------------------------------------------------------------
// Helpers (mirrors convex/__tests__/apiKeys.test.ts)
// ---------------------------------------------------------------------------

const NOW = Date.now();
const FUTURE = NOW + 86400000 * 30; // 30 days
const PAST = NOW - 86400000; // 1 day ago

const API_USER = { subject: "user-api", tokenIdentifier: "clerk|user-api" };
const PRO_USER = { subject: "user-pro", tokenIdentifier: "clerk|user-pro" };
const FREE_USER = { subject: "user-free", tokenIdentifier: "clerk|user-free" };
const OTHER_USER = { subject: "user-other", tokenIdentifier: "clerk|user-other" };

const SHARED_SECRET = "test-shared-secret";

async function seedProEntitlement(
  t: ReturnType<typeof convexTest>,
  userId: string,
  opts: { validUntil?: number } = {},
) {
  await t.run(async (ctx) => {
    await ctx.db.insert("entitlements", {
      userId,
      planKey: "pro_monthly",
      features: getFeaturesForPlan("pro_monthly"),
      validUntil: opts.validUntil ?? FUTURE,
      updatedAt: NOW,
    });
  });
}

async function seedApiEntitlement(
  t: ReturnType<typeof convexTest>,
  userId: string,
  opts: { validUntil?: number } = {},
) {
  await t.run(async (ctx) => {
    await ctx.db.insert("entitlements", {
      userId,
      planKey: "api_starter",
      features: getFeaturesForPlan("api_starter"),
      validUntil: opts.validUntil ?? FUTURE,
      updatedAt: NOW,
    });
  });
}

// ---------------------------------------------------------------------------
// issueProMcpToken (internal)
// ---------------------------------------------------------------------------

describe("issueProMcpToken", () => {
  test("succeeds for tier-1 (Pro) user", async () => {
    const t = convexTest(schema, modules);
    await seedProEntitlement(t, "user-pro");

    const result = await t.mutation(internal.mcpProTokens.issueProMcpToken, {
      userId: "user-pro",
      clientId: "claude-desktop",
      name: "Connected via Claude Desktop",
    });

    expect(result.tokenId).toBeTruthy();

    // Verify row exists with revokedAt unset
    const row = await t.run(async (ctx) => ctx.db.get(result.tokenId));
    expect(row).toBeTruthy();
    expect(row?.userId).toBe("user-pro");
    expect(row?.clientId).toBe("claude-desktop");
    expect(row?.name).toBe("Connected via Claude Desktop");
    expect(row?.revokedAt).toBeUndefined();
    expect(row?.createdAt).toBeGreaterThan(0);
  });

  test("persists redirectHost, isChatGpt, and codex clientSource when issued", async () => {
    const t = convexTest(schema, modules);
    const chatgpt = await t.mutation(internal.mcpProTokens.issueProMcpToken, {
      userId: "user-free",
      clientId: "https://chatgpt.com/oauth/client.json",
      name: "Connected via ChatGPT",
      redirectHost: "chatgpt.com",
      isChatGpt: true,
    });
    const codex = await t.mutation(internal.mcpProTokens.issueProMcpToken, {
      userId: "user-free",
      clientId: "https://chatgpt.com/oauth/codex/client.json",
      name: "Connected via OpenAI Codex CLI",
      redirectHost: "localhost",
      isChatGpt: false,
    });

    const chatgptRow = await t.run((ctx) => ctx.db.get(chatgpt.tokenId));
    const codexRow = await t.run((ctx) => ctx.db.get(codex.tokenId));
    expect(chatgptRow).toMatchObject({
      clientSource: "chatgpt",
      redirectHost: "chatgpt.com",
      isChatGpt: true,
    });
    expect(codexRow).toMatchObject({
      clientSource: "codex",
      redirectHost: "localhost",
      isChatGpt: false,
    });
  });

  test("succeeds for tier-2 (API) user — Pro is the floor not exclusive", async () => {
    const t = convexTest(schema, modules);
    await seedApiEntitlement(t, "user-api");

    const result = await t.mutation(internal.mcpProTokens.issueProMcpToken, {
      userId: "user-api",
    });
    expect(result.tokenId).toBeTruthy();
  });

  // #6716 — a CONFIRMED free account may hold a token. The row proves IDENTITY:
  // validateProMcpToken checks the grant and api/mcp/auth.ts
  // re-derives the entitlement on every gated call, admitting a non-subscriber
  // onto the metered allowance over cache-backed tools only. Inside Convex a
  // missing row is unambiguous — this is a direct ctx.db read, so there is no
  // "backend unconfigured" state to confuse with an absent row.
  test("issues for a user with no entitlement row (never subscribed) (#6716)", async () => {
    const t = convexTest(schema, modules);

    const { tokenId } = await t.mutation(internal.mcpProTokens.issueProMcpToken, {
      userId: "user-free",
    });
    expect(tokenId).toBeTruthy();
    const validated = await t.query(internal.mcpProTokens.validateProMcpToken, { tokenId });
    expect(validated?.userId).toBe("user-free");
  });

  test("issues for a churned subscriber whose coverage has ended (#6716)", async () => {
    // Mirrors getEntitlementsHandler's own normalisation — "Expired
    // entitlements fall back to free tier" — so the edge sees FREE_TIER_DEFAULTS
    // for this user and admits them. Refusing here would admit at the three
    // edge gates and then throw PRO_REQUIRED on the final step.
    //
    // Dunning does not reach this state: isCoveringAt keeps an `on_hold` row
    // covering, so it still has a future validUntil and full Pro access.
    const t = convexTest(schema, modules);
    await seedProEntitlement(t, "user-pro", { validUntil: PAST });

    const { tokenId } = await t.mutation(internal.mcpProTokens.issueProMcpToken, {
      userId: "user-pro",
    });
    expect(tokenId).toBeTruthy();
  });

  test("still rejects a COVERED row that lacks mcpAccess (#6716)", async () => {
    // Coverage has NOT ended here, so the churned normalisation does not apply
    // — this is a plan that simply does not include MCP, and it must fail closed.
    const t = convexTest(schema, modules);
    await t.run(async (ctx) => {
      await ctx.db.insert("entitlements", {
        userId: "user-no-mcp",
        planKey: "pro_monthly",
        features: { ...getFeaturesForPlan("pro_monthly"), tier: 1, mcpAccess: false },
        validUntil: FUTURE,
        updatedAt: NOW,
      });
    });

    await expect(
      t.mutation(internal.mcpProTokens.issueProMcpToken, { userId: "user-no-mcp" }),
    ).rejects.toThrow(/PRO_REQUIRED/);
  });

  test("issues for an active canonical free entitlement (#6716)", async () => {
    const t = convexTest(schema, modules);
    await t.run(async (ctx) => {
      await ctx.db.insert("entitlements", {
        userId: "user-free",
        planKey: "free",
        features: getFeaturesForPlan("free"),
        validUntil: FUTURE,
        updatedAt: NOW,
      });
    });

    const { tokenId } = await t.mutation(internal.mcpProTokens.issueProMcpToken, {
      userId: "user-free",
    });
    expect(tokenId).toBeTruthy();
    const rows = await t.run(async (ctx) => ctx.db.query("mcpProTokens").collect());
    expect(rows).toHaveLength(1);
  });

  test("rejects a stored Pro override with mcpAccess disabled", async () => {
    const t = convexTest(schema, modules);
    await t.run(async (ctx) => {
      await ctx.db.insert("entitlements", {
        userId: "user-pro",
        planKey: "pro_monthly",
        features: { ...getFeaturesForPlan("pro_monthly"), mcpAccess: false },
        validUntil: FUTURE,
        updatedAt: NOW,
      });
    });

    await expect(
      t.mutation(internal.mcpProTokens.issueProMcpToken, { userId: "user-pro" }),
    ).rejects.toThrow(/PRO_REQUIRED/);
    const rows = await t.run(async (ctx) => ctx.db.query("mcpProTokens").collect());
    expect(rows).toHaveLength(0);
  });

  test("merges the catalog mcpAccess default into a legacy Pro row", async () => {
    const t = convexTest(schema, modules);
    const { mcpAccess: _legacyMissing, ...legacyFeatures } = getFeaturesForPlan("pro_monthly");
    await t.run(async (ctx) => {
      await ctx.db.insert("entitlements", {
        userId: "user-pro",
        planKey: "pro_monthly",
        features: legacyFeatures,
        validUntil: FUTURE,
        updatedAt: NOW,
      });
    });

    const issued = await t.mutation(internal.mcpProTokens.issueProMcpToken, {
      userId: "user-pro",
    });
    expect(issued.tokenId).toBeTruthy();
  });

  test("ignores a large revoked-token history while rotating the bounded active set", async () => {
    const t = convexTest(schema, modules);
    await seedProEntitlement(t, "user-pro");
    await t.run(async (ctx) => {
      for (let i = 0; i < 250; i++) {
        await ctx.db.insert("mcpProTokens", {
          userId: "user-pro",
          name: `revoked-${i}`,
          createdAt: NOW - 10_000 - i,
          revokedAt: NOW - 5_000,
        });
      }
      for (let i = 0; i < 5; i++) {
        await ctx.db.insert("mcpProTokens", {
          userId: "user-pro",
          name: `active-${i}`,
          createdAt: NOW + i,
        });
      }
    });

    await t.mutation(internal.mcpProTokens.issueProMcpToken, { userId: "user-pro" });
    const rows = await t.withIdentity(PRO_USER).query(api.mcpProTokens.listProMcpTokens, {});
    expect(rows.filter((row) => !row.revokedAt)).toHaveLength(5);
    expect(rows.filter((row) => row.revokedAt)).toHaveLength(251);
  });

  test("still rejects an empty userId", async () => {
    // The one thing issuance does gate: it must bind to a real principal.
    const t = convexTest(schema, modules);

    await expect(
      t.mutation(internal.mcpProTokens.issueProMcpToken, { userId: "" }),
    ).rejects.toThrow(/INVALID_USER_ID/);
  });

  test("F5 convergence: 7 actives (race-leftover) → next issue trims to MAX", async () => {
    // Models the post-race state the F5 fix converges from: a brief
    // racing window left 7 active rows; the next issue call must trim
    // back to MAX (5) — that's the "eventually 5" guarantee.
    const t = convexTest(schema, modules);
    await seedProEntitlement(t, "user-pro");

    // Manually seed 7 active rows (more than one bounded query can repair).
    await t.run(async (ctx) => {
      const now = Date.now();
      for (let i = 0; i < 7; i++) {
        await ctx.db.insert("mcpProTokens", {
          userId: "user-pro",
          createdAt: now - (7 - i) * 1000, // oldest first
          name: `racing-slot-${i + 1}`,
        });
      }
    });

    // Next issue must converge: revoke 3 oldest, insert 1 new → 5 active.
    const eighth = await t.mutation(internal.mcpProTokens.issueProMcpToken, {
      userId: "user-pro",
      name: "post-race",
    });
    expect(eighth.tokenId).toBeTruthy();

    const rows = await t
      .withIdentity(PRO_USER)
      .query(api.mcpProTokens.listProMcpTokens, {});
    const active = rows.filter((r) => !r.revokedAt);
    expect(active).toHaveLength(5);
  });

  test("6th issue rotates oldest — caps active rows at 5", async () => {
    const t = convexTest(schema, modules);
    await seedProEntitlement(t, "user-pro");

    const ids: string[] = [];
    for (let i = 1; i <= 5; i++) {
      const r = await t.mutation(internal.mcpProTokens.issueProMcpToken, {
        userId: "user-pro",
        name: `slot-${i}`,
      });
      ids.push(r.tokenId);
    }

    // Sixth issue should rotate the oldest (slot-1) and return a new id
    const sixth = await t.mutation(internal.mcpProTokens.issueProMcpToken, {
      userId: "user-pro",
      name: "slot-6",
    });
    expect(sixth.tokenId).toBeTruthy();
    expect(ids).not.toContain(sixth.tokenId);

    // The oldest row must be revoked, NOT deleted (audit trail)
    const oldestRow = await t.run(async (ctx) => ctx.db.get(ids[0] as any));
    expect(oldestRow).toBeTruthy();
    expect(oldestRow?.revokedAt).toBeGreaterThan(0);

    // Active count is exactly 5
    const allRows = await t.withIdentity(PRO_USER).query(api.mcpProTokens.listProMcpTokens, {});
    const active = allRows.filter((r: any) => !r.revokedAt);
    expect(active).toHaveLength(5);
  });

  // Production 2026-11-07: two Claude reconnects revoked the Glama health-check
  // grant, the oldest-created row, one minute after it was last used, while
  // grants idle since October survived. The cap must evict the grant that has
  // gone unused longest, not the one created first.
  test("at the cap, the least recently used grant is revoked, not the oldest-created", async () => {
    const t = convexTest(schema, modules);
    await seedProEntitlement(t, "user-pro");
    const day = 86_400_000;
    const ids = await t.run(async (ctx) => {
      const seeded = [];
      // Created first, used a minute ago (an hourly health check).
      seeded.push(await ctx.db.insert("mcpProTokens", {
        userId: "user-pro", name: "Connected via Glama", createdAt: NOW - 20 * day, lastUsedAt: NOW - 60_000,
      }));
      // Used most recently a week ago.
      seeded.push(await ctx.db.insert("mcpProTokens", {
        userId: "user-pro", name: "Connected via ChatGPT", createdAt: NOW - 19 * day, lastUsedAt: NOW - 7 * day,
      }));
      // Never used since it was created 17 days ago: the least recently used.
      seeded.push(await ctx.db.insert("mcpProTokens", {
        userId: "user-pro", name: "Connected via MCP Inspector", createdAt: NOW - 17 * day,
      }));
      seeded.push(await ctx.db.insert("mcpProTokens", {
        userId: "user-pro", name: "Connected via Claude", createdAt: NOW - 6 * day, lastUsedAt: NOW - 3_600_000,
      }));
      seeded.push(await ctx.db.insert("mcpProTokens", {
        userId: "user-pro", name: "Connected via Claude", createdAt: NOW - 1_000,
      }));
      return seeded;
    });

    await t.mutation(internal.mcpProTokens.issueProMcpToken, { userId: "user-pro", name: "Connected via Claude" });

    const glama = await t.query(internal.mcpProTokens.validateProMcpToken, { tokenId: ids[0] as any });
    expect(glama?.userId).toBe("user-pro");
    const inspector = await t.run(async (ctx) => ctx.db.get(ids[2] as any));
    expect(inspector?.revokedAt).toBeGreaterThan(0);
    const rows = await t.withIdentity(PRO_USER).query(api.mcpProTokens.listProMcpTokens, {});
    expect(rows.filter((r: any) => !r.revokedAt)).toHaveLength(5);
  });

  // #9244: a CIMD client_id (a URL) is shared by every user of that client,
  // unlike a per-connection DCR id. Re-authorizing, including enough times to
  // rotate the cap, must only ever revoke the re-authorizing user's own rows.
  test("re-authorizing one user never revokes another user's grant under the same CIMD client_id", async () => {
    const t = convexTest(schema, modules);
    await seedProEntitlement(t, "user-pro");
    await seedProEntitlement(t, "user-other");
    const sharedClientId = "https://claude.ai/oauth/mcp-oauth-client-metadata";

    const other = await t.mutation(internal.mcpProTokens.issueProMcpToken, {
      userId: "user-other",
      clientId: sharedClientId,
      name: "Connected via Claude",
    });
    for (let i = 0; i < 7; i++) {
      await t.mutation(internal.mcpProTokens.issueProMcpToken, {
        userId: "user-pro",
        clientId: sharedClientId,
        name: "Connected via Claude",
      });
    }

    const validated = await t.query(internal.mcpProTokens.validateProMcpToken, { tokenId: other.tokenId });
    expect(validated?.userId).toBe("user-other");
    const otherRows = await t.withIdentity(OTHER_USER).query(api.mcpProTokens.listProMcpTokens, {});
    expect(otherRows.filter((r: any) => !r.revokedAt)).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// validateProMcpToken (internal)
// ---------------------------------------------------------------------------

describe("validateProMcpToken", () => {
  test("returns the user and host restriction for an active row", async () => {
    const t = convexTest(schema, modules);
    await seedProEntitlement(t, "user-pro");

    const issued = await t.mutation(internal.mcpProTokens.issueProMcpToken, {
      userId: "user-pro",
    });

    const result = await t.query(internal.mcpProTokens.validateProMcpToken, {
      tokenId: issued.tokenId,
    });
    expect(result).toEqual({ userId: "user-pro", claude: false });
  });

  test("returns null for revoked row", async () => {
    const t = convexTest(schema, modules);
    await seedProEntitlement(t, "user-pro");

    const issued = await t.mutation(internal.mcpProTokens.issueProMcpToken, {
      userId: "user-pro",
    });
    await t.withIdentity(PRO_USER).mutation(api.mcpProTokens.revokeProMcpToken, {
      tokenId: issued.tokenId,
    });

    const result = await t.query(internal.mcpProTokens.validateProMcpToken, {
      tokenId: issued.tokenId,
    });
    expect(result).toBeNull();
  });

  test("returns null for non-existent tokenId (real-shape id)", async () => {
    const t = convexTest(schema, modules);
    await seedProEntitlement(t, "user-pro");

    // Issue then delete to obtain a syntactically valid but non-existent id
    const issued = await t.mutation(internal.mcpProTokens.issueProMcpToken, {
      userId: "user-pro",
    });
    await t.run(async (ctx) => ctx.db.delete(issued.tokenId));

    const result = await t.query(internal.mcpProTokens.validateProMcpToken, {
      tokenId: issued.tokenId,
    });
    expect(result).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// revokeProMcpToken (public)
// ---------------------------------------------------------------------------

describe("revokeProMcpToken", () => {
  test("owner revoke sets revokedAt and subsequent validate returns null", async () => {
    const t = convexTest(schema, modules);
    await seedProEntitlement(t, "user-pro");

    const issued = await t.mutation(internal.mcpProTokens.issueProMcpToken, {
      userId: "user-pro",
    });

    const result = await t.withIdentity(PRO_USER).mutation(
      api.mcpProTokens.revokeProMcpToken,
      { tokenId: issued.tokenId },
    );
    expect(result).toEqual({ ok: true });

    const validated = await t.query(internal.mcpProTokens.validateProMcpToken, {
      tokenId: issued.tokenId,
    });
    expect(validated).toBeNull();
  });

  test("non-owner revoke throws NOT_FOUND (no leak)", async () => {
    const t = convexTest(schema, modules);
    await seedProEntitlement(t, "user-pro");

    const issued = await t.mutation(internal.mcpProTokens.issueProMcpToken, {
      userId: "user-pro",
    });

    await expect(
      t.withIdentity(OTHER_USER).mutation(api.mcpProTokens.revokeProMcpToken, {
        tokenId: issued.tokenId,
      }),
    ).rejects.toThrow(/NOT_FOUND/);
  });

  test("double revoke throws ALREADY_REVOKED", async () => {
    const t = convexTest(schema, modules);
    await seedProEntitlement(t, "user-pro");

    const issued = await t.mutation(internal.mcpProTokens.issueProMcpToken, {
      userId: "user-pro",
    });
    const asPro = t.withIdentity(PRO_USER);
    await asPro.mutation(api.mcpProTokens.revokeProMcpToken, {
      tokenId: issued.tokenId,
    });

    await expect(
      asPro.mutation(api.mcpProTokens.revokeProMcpToken, { tokenId: issued.tokenId }),
    ).rejects.toThrow(/ALREADY_REVOKED/);
  });
});

// ---------------------------------------------------------------------------
// listProMcpTokens (public)
// ---------------------------------------------------------------------------

describe("listProMcpTokens", () => {
  test("returns empty array for user with zero rows", async () => {
    const t = convexTest(schema, modules);
    const rows = await t.withIdentity(PRO_USER).query(api.mcpProTokens.listProMcpTokens, {});
    expect(rows).toEqual([]);
  });

  test("returns ALL rows (active + revoked) for transparency", async () => {
    const t = convexTest(schema, modules);
    await seedProEntitlement(t, "user-pro");

    const a = await t.mutation(internal.mcpProTokens.issueProMcpToken, {
      userId: "user-pro",
      name: "active-one",
    });
    const b = await t.mutation(internal.mcpProTokens.issueProMcpToken, {
      userId: "user-pro",
      name: "to-be-revoked",
    });
    await t.withIdentity(PRO_USER).mutation(api.mcpProTokens.revokeProMcpToken, {
      tokenId: b.tokenId,
    });

    const rows = await t.withIdentity(PRO_USER).query(api.mcpProTokens.listProMcpTokens, {});
    expect(rows).toHaveLength(2);
    expect(rows.find((r: any) => r.id === a.tokenId)?.revokedAt).toBeUndefined();
    expect(rows.find((r: any) => r.id === b.tokenId)?.revokedAt).toBeGreaterThan(0);
  });

  test("does not return other users' rows", async () => {
    const t = convexTest(schema, modules);
    await seedProEntitlement(t, "user-pro");

    await t.mutation(internal.mcpProTokens.issueProMcpToken, { userId: "user-pro" });

    const rows = await t.withIdentity(OTHER_USER).query(api.mcpProTokens.listProMcpTokens, {});
    expect(rows).toEqual([]);
  });

  test("returns empty array when called without auth identity (does not throw AUTH_REQUIRED)", async () => {
    // WORLDMONITOR-RD regression: this query is reactive (subscribed by
    // the settings UI), so it fires during transient unauth windows —
    // sign-out, initial page load before Clerk resolves, token-rotation
    // races. Throwing AUTH_REQUIRED from those races was paging via
    // Convex's server-side Sentry integration despite the
    // requireUserId() comment explicitly aiming to suppress N3-class
    // noise. Returning [] is observationally identical to "no tokens
    // yet" and removes the throw entirely.
    const t = convexTest(schema, modules);

    // Seed a token under a real user so we can prove the no-auth caller
    // gets empty (not the other user's row, not a throw).
    await seedProEntitlement(t, "user-pro");
    await t.mutation(internal.mcpProTokens.issueProMcpToken, { userId: "user-pro" });

    // No .withIdentity(...) — simulates the unauth race.
    const rows = await t.query(api.mcpProTokens.listProMcpTokens, {});
    expect(rows).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// touchProMcpTokenLastUsed (internal) — debounce
// ---------------------------------------------------------------------------

describe("touchProMcpTokenLastUsed", () => {
  test("sets lastUsedAt on first call", async () => {
    const t = convexTest(schema, modules);
    await seedProEntitlement(t, "user-pro");

    const issued = await t.mutation(internal.mcpProTokens.issueProMcpToken, {
      userId: "user-pro",
    });

    await t.mutation(internal.mcpProTokens.touchProMcpTokenLastUsed, {
      tokenId: issued.tokenId,
    });

    const rows = await t.withIdentity(PRO_USER).query(api.mcpProTokens.listProMcpTokens, {});
    const row = rows.find((r: any) => r.id === issued.tokenId);
    expect(row?.lastUsedAt).toBeGreaterThan(0);
  });

  test("debounces: second call within 5min does not bump lastUsedAt", async () => {
    const t = convexTest(schema, modules);
    await seedProEntitlement(t, "user-pro");

    const issued = await t.mutation(internal.mcpProTokens.issueProMcpToken, {
      userId: "user-pro",
    });

    await t.mutation(internal.mcpProTokens.touchProMcpTokenLastUsed, {
      tokenId: issued.tokenId,
    });
    const after1 = (await t.withIdentity(PRO_USER).query(api.mcpProTokens.listProMcpTokens, {}))
      .find((r: any) => r.id === issued.tokenId)?.lastUsedAt;

    // Immediate second call should be debounced
    await t.mutation(internal.mcpProTokens.touchProMcpTokenLastUsed, {
      tokenId: issued.tokenId,
    });
    const after2 = (await t.withIdentity(PRO_USER).query(api.mcpProTokens.listProMcpTokens, {}))
      .find((r: any) => r.id === issued.tokenId)?.lastUsedAt;

    expect(after1).toBe(after2);
  });

  test("no-op on revoked row (don't bump revoked tokens)", async () => {
    const t = convexTest(schema, modules);
    await seedProEntitlement(t, "user-pro");

    const issued = await t.mutation(internal.mcpProTokens.issueProMcpToken, {
      userId: "user-pro",
    });
    await t.withIdentity(PRO_USER).mutation(api.mcpProTokens.revokeProMcpToken, {
      tokenId: issued.tokenId,
    });

    // Should not throw and lastUsedAt must remain unset
    await t.mutation(internal.mcpProTokens.touchProMcpTokenLastUsed, {
      tokenId: issued.tokenId,
    });

    const rows = await t.withIdentity(PRO_USER).query(api.mcpProTokens.listProMcpTokens, {});
    const row = rows.find((r: any) => r.id === issued.tokenId);
    expect(row?.lastUsedAt).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// HTTP routes (service-to-service via x-convex-shared-secret)
// ---------------------------------------------------------------------------

describe("HTTP route /api/internal-issue-pro-mcp-token", () => {
  beforeEach(() => {
    process.env.CONVEX_SERVER_SHARED_SECRET = SHARED_SECRET;
  });
  afterEach(() => {
    delete process.env.CONVEX_SERVER_SHARED_SECRET;
  });

  test("rejects missing shared-secret with 401", async () => {
    const t = convexTest(schema, modules);
    const res = await t.fetch("/api/internal-issue-pro-mcp-token", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ userId: "user-pro" }),
    });
    expect(res.status).toBe(401);
  });

  test("rejects wrong shared-secret with 401", async () => {
    const t = convexTest(schema, modules);
    const res = await t.fetch("/api/internal-issue-pro-mcp-token", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-convex-shared-secret": "wrong",
      },
      body: JSON.stringify({ userId: "user-pro" }),
    });
    expect(res.status).toBe(401);
  });

  test("happy path: tier-1 user → 200 with tokenId", async () => {
    const t = convexTest(schema, modules);
    await seedProEntitlement(t, "user-pro");

    const res = await t.fetch("/api/internal-issue-pro-mcp-token", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-convex-shared-secret": SHARED_SECRET,
      },
      body: JSON.stringify({ userId: "user-pro", clientId: "cl", name: "n" }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { tokenId?: string };
    expect(body.tokenId).toBeTruthy();
  });

  test("tier-0 → 200, a token is issued (#6716)", async () => {
    const t = convexTest(schema, modules);

    const res = await t.fetch("/api/internal-issue-pro-mcp-token", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-convex-shared-secret": SHARED_SECRET,
      },
      body: JSON.stringify({ userId: "user-free" }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { tokenId?: string; error?: string };
    expect(body.error).toBeUndefined();
    expect(body.tokenId).toBeTruthy();
  });

  test("forwards redirectHost and isChatGpt to the stored token row", async () => {
    const t = convexTest(schema, modules);
    const res = await t.fetch("/api/internal-issue-pro-mcp-token", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-convex-shared-secret": SHARED_SECRET,
      },
      body: JSON.stringify({
        userId: "user-free",
        clientId: "https://chatgpt.com/oauth/client.json",
        name: "Connected via ChatGPT",
        redirectHost: "chatgpt.com",
        isChatGpt: true,
      }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { tokenId?: string };
    expect(body.tokenId).toBeTruthy();
    const row = await t.run((ctx) => ctx.db.get(body.tokenId as any));
    expect(row).toMatchObject({
      redirectHost: "chatgpt.com",
      isChatGpt: true,
      clientSource: "chatgpt",
    });
  });

  test("the route refuses without the shared secret", async () => {
    // This is a service-to-service endpoint; caller authentication remains an
    // independent prerequisite to the entitlement gate.
    const t = convexTest(schema, modules);

    const res = await t.fetch("/api/internal-issue-pro-mcp-token", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ userId: "user-free" }),
    });
    expect(res.status).not.toBe(200);
  });
});

describe("HTTP route /api/internal-validate-pro-mcp-token", () => {
  beforeEach(() => {
    process.env.CONVEX_SERVER_SHARED_SECRET = SHARED_SECRET;
  });
  afterEach(() => {
    delete process.env.CONVEX_SERVER_SHARED_SECRET;
  });

  test("rejects missing shared-secret with 401", async () => {
    const t = convexTest(schema, modules);
    const res = await t.fetch("/api/internal-validate-pro-mcp-token", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tokenId: "anything" }),
    });
    expect(res.status).toBe(401);
  });

  test("returns only the requested host restriction for each grant of the same user", async () => {
    const t = convexTest(schema, modules);
    for (const [grant, claude] of [
      [{ clientId: "https://claude.ai/oauth/mcp-oauth-client-metadata" }, true],
      [{ name: "Connected via Claude Desktop" }, true],
      [{ redirectHost: "claude.ai" }, true],
      [{ clientSource: "claude" }, true],
      [{ name: "Connected via Cursor" }, false],
    ] as const) {
      const tokenId = await t.run((ctx) => ctx.db.insert("mcpProTokens", {
        userId: "user-pro", createdAt: Date.now(), ...grant,
      }));
      const res = await t.fetch("/api/internal-validate-pro-mcp-token", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-convex-shared-secret": SHARED_SECRET },
        body: JSON.stringify({ tokenId, recordUsage: false, includeHostPolicy: true }),
      });
      expect(await res.json()).toEqual({ userId: "user-pro", claude });
    }
  });

  test.each([undefined, true, false])("active token validates with recordUsage=%s", async (recordUsage) => {
    vi.useFakeTimers();
    const t = convexTest(schema, modules);
    await seedProEntitlement(t, "user-pro");

    const issued = await t.mutation(internal.mcpProTokens.issueProMcpToken, {
      userId: "user-pro",
    });

    const res = await t.fetch("/api/internal-validate-pro-mcp-token", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-convex-shared-secret": SHARED_SECRET,
      },
      body: JSON.stringify({ tokenId: issued.tokenId, recordUsage }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { userId?: string } | null;
    expect(body).toEqual({ userId: "user-pro" });

    // The validate HTTP route schedules a fire-and-forget touch via
    // ctx.scheduler.runAfter(0, ...). Drain it deterministically with
    // fake timers so the lastUsedAt write doesn't escape the transaction
    // window and surface as an unhandled rejection during teardown.
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const row = await t.run((ctx) => ctx.db.get(issued.tokenId));
    if (recordUsage === false) expect(row?.lastUsedAt).toBeUndefined();
    else expect(row?.lastUsedAt).toEqual(expect.any(Number));
    vi.useRealTimers();
  });

  test("revoked token → null", async () => {
    vi.useFakeTimers();
    const t = convexTest(schema, modules);
    await seedProEntitlement(t, "user-pro");

    const issued = await t.mutation(internal.mcpProTokens.issueProMcpToken, {
      userId: "user-pro",
    });
    await t.withIdentity(PRO_USER).mutation(api.mcpProTokens.revokeProMcpToken, {
      tokenId: issued.tokenId,
    });

    const res = await t.fetch("/api/internal-validate-pro-mcp-token", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-convex-shared-secret": SHARED_SECRET,
      },
      body: JSON.stringify({ tokenId: issued.tokenId }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toBeNull();

    // Defensive: revoked path returns null and skips scheduling, but
    // drain regardless to keep this test resilient to future edits.
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    vi.useRealTimers();
  });

  // Touch scheduling gate — same OCC write-conflict class as
  // apiKeys:touchKeyLastUsed (see apiKeys.test.ts for the full mechanism
  // note). A validate inside the 5-min debounce must schedule nothing; the
  // observable is a deliberately late drain that would let a queued touch
  // write with a stale read.
  test("validate inside the debounce window schedules no touch; after expiry it does", async () => {
    const T0 = new Date("2026-08-13T00:00:00Z").getTime();
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    const random = vi.spyOn(Math, "random").mockReturnValue(0);
    const t = convexTest(schema, modules);
    await seedProEntitlement(t, "user-pro");
    const issued = await t.mutation(internal.mcpProTokens.issueProMcpToken, {
      userId: "user-pro",
    });

    const validate = () =>
      t.fetch("/api/internal-validate-pro-mcp-token", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-convex-shared-secret": SHARED_SECRET,
        },
        body: JSON.stringify({ tokenId: issued.tokenId }),
      });
    const readLastUsedAt = () =>
      t.run(async (ctx) => (await ctx.db.get(issued.tokenId))?.lastUsedAt);

    // Phase 1 — first validate: lastUsedAt unset → touch scheduled.
    expect((await validate()).status).toBe(200);
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(await readLastUsedAt()).toBe(T0);

    // Phase 2 — inside the window: drain only after the boundary; a queued
    // touch would write T0+6min, a gated route queued nothing.
    vi.setSystemTime(T0 + 2 * 60_000);
    expect((await validate()).status).toBe(200);
    vi.setSystemTime(T0 + 6 * 60_000);
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(await readLastUsedAt()).toBe(T0);

    // Phase 3 — after expiry the gate reopens.
    expect((await validate()).status).toBe(200);
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(await readLastUsedAt()).toBe(T0 + 6 * 60_000);
    random.mockRestore();
    vi.useRealTimers();
  });
});

describe("HTTP route /api/internal-revoke-pro-mcp-token", () => {
  beforeEach(() => {
    process.env.CONVEX_SERVER_SHARED_SECRET = SHARED_SECRET;
  });
  afterEach(() => {
    delete process.env.CONVEX_SERVER_SHARED_SECRET;
  });

  test("rejects missing shared-secret with 401", async () => {
    const t = convexTest(schema, modules);
    const res = await t.fetch("/api/internal-revoke-pro-mcp-token", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ userId: "user-pro", tokenId: "x" }),
    });
    expect(res.status).toBe(401);
  });

  test("owner-matched revoke → 200", async () => {
    const t = convexTest(schema, modules);
    await seedProEntitlement(t, "user-pro");
    const issued = await t.mutation(internal.mcpProTokens.issueProMcpToken, {
      userId: "user-pro",
    });

    const res = await t.fetch("/api/internal-revoke-pro-mcp-token", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-convex-shared-secret": SHARED_SECRET,
      },
      body: JSON.stringify({ userId: "user-pro", tokenId: issued.tokenId }),
    });
    expect(res.status).toBe(200);
  });

  test("non-owner userId mismatch → 404 NOT_FOUND", async () => {
    const t = convexTest(schema, modules);
    await seedProEntitlement(t, "user-pro");
    const issued = await t.mutation(internal.mcpProTokens.issueProMcpToken, {
      userId: "user-pro",
    });

    const res = await t.fetch("/api/internal-revoke-pro-mcp-token", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-convex-shared-secret": SHARED_SECRET,
      },
      body: JSON.stringify({ userId: "user-other", tokenId: issued.tokenId }),
    });
    expect(res.status).toBe(404);
  });
});

// ---------------------------------------------------------------------------
// Integration: userApiKeys table is untouched
// ---------------------------------------------------------------------------

describe("integration: userApiKeys table untouched", () => {
  test("issuing a Pro MCP token does not create a userApiKeys row", async () => {
    const t = convexTest(schema, modules);
    await seedProEntitlement(t, "user-pro");

    await t.mutation(internal.mcpProTokens.issueProMcpToken, { userId: "user-pro" });

    // Inspect the underlying table directly
    const apiKeys = await t.run(async (ctx) =>
      ctx.db
        .query("userApiKeys")
        .withIndex("by_userId", (q) => q.eq("userId", "user-pro"))
        .collect(),
    );
    expect(apiKeys).toEqual([]);
  });
});

describe("HTTP route /relay/mcp-grant-status", () => {
  const RELAY_SECRET = "test-tenant-relay-secret";

  beforeEach(() => {
    process.env.CONVEX_TENANT_RELAY_SECRET = RELAY_SECRET;
  });

  afterEach(() => {
    delete process.env.CONVEX_TENANT_RELAY_SECRET;
  });

  test("rejects unauthenticated or invalid bearer with 401", async () => {
    const t = convexTest(schema, modules);
    for (const headers of [
      { "Content-Type": "application/json" },
      { "Content-Type": "application/json", Authorization: "Bearer wrong-secret" },
    ]) {
      const res = await t.fetch("/relay/mcp-grant-status", {
        method: "POST",
        headers,
        body: JSON.stringify({ userId: "user-free" }),
      });
      expect(res.status).toBe(401);
    }
  });

  test("returns true for active non-ChatGPT grant and false for ChatGPT-only or unknown legacy grants", async () => {
    const t = convexTest(schema, modules);
    // Active non-ChatGPT grant (explicit isChatGpt: false)
    await t.mutation(internal.mcpProTokens.issueProMcpToken, {
      userId: "user-codex",
      clientId: "https://chatgpt.com/oauth/codex/client.json",
      name: "Connected via OpenAI Codex CLI",
      redirectHost: "localhost",
      isChatGpt: false,
    });
    // Active ChatGPT-only grant
    await t.mutation(internal.mcpProTokens.issueProMcpToken, {
      userId: "user-chatgpt",
      clientId: "https://chatgpt.com/oauth/client.json",
      name: "Connected via ChatGPT",
      redirectHost: "chatgpt.com",
      isChatGpt: true,
    });
    // Legacy rows without isChatGpt flag
    await t.run(async (ctx) => {
      await ctx.db.insert("mcpProTokens", {
        userId: "user-legacy-claude",
        name: "Connected via Claude Desktop",
        clientSource: "claude",
        createdAt: NOW,
      });
      await ctx.db.insert("mcpProTokens", {
        userId: "user-legacy-codex",
        name: "Connected via OpenAI Codex CLI",
        clientSource: "chatgpt",
        createdAt: NOW,
      });
      await ctx.db.insert("mcpProTokens", {
        userId: "user-legacy-chatgpt",
        name: "Connected via ChatGPT",
        clientSource: "chatgpt",
        createdAt: NOW,
      });
      await ctx.db.insert("mcpProTokens", {
        userId: "user-legacy-unknown",
        name: "Connected via Unknown Client",
        createdAt: NOW,
      });
      await ctx.db.insert("mcpProTokens", {
        userId: "user-revoked-only",
        name: "Connected via Claude Desktop",
        clientSource: "claude",
        isChatGpt: false,
        createdAt: NOW - 10_000,
        revokedAt: NOW - 1_000,
      });
    });

    const queryStatus = async (userId: string) => {
      const res = await t.fetch("/relay/mcp-grant-status", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${RELAY_SECRET}`,
        },
        body: JSON.stringify({ userId }),
      });
      expect(res.status).toBe(200);
      return (await res.json()) as { hasNonChatGptMcpGrant: boolean };
    };

    expect(await queryStatus("user-codex")).toEqual({ hasNonChatGptMcpGrant: true });
    expect(await queryStatus("user-legacy-claude")).toEqual({ hasNonChatGptMcpGrant: true });
    expect(await queryStatus("user-legacy-codex")).toEqual({ hasNonChatGptMcpGrant: true });
    expect(await queryStatus("user-chatgpt")).toEqual({ hasNonChatGptMcpGrant: false });
    expect(await queryStatus("user-legacy-chatgpt")).toEqual({ hasNonChatGptMcpGrant: false });
    expect(await queryStatus("user-legacy-unknown")).toEqual({ hasNonChatGptMcpGrant: false });
    expect(await queryStatus("user-revoked-only")).toEqual({ hasNonChatGptMcpGrant: false });
    expect(await queryStatus("user-none")).toEqual({ hasNonChatGptMcpGrant: false });
  });

  test("covers legacy redirectHost/clientId/clientSource fallbacks, CHATGPT_CLIENT_ID precedence, multi-grant aggregation, and 400 validation", async () => {
    const t = convexTest(schema, modules);
    await t.run(async (ctx) => {
      // Legacy rows with redirectHost but no isChatGpt flag
      await ctx.db.insert("mcpProTokens", {
        userId: "user-legacy-host-chatgpt",
        redirectHost: "chatgpt.com",
        createdAt: NOW,
      });
      await ctx.db.insert("mcpProTokens", {
        userId: "user-legacy-host-claude",
        redirectHost: "claude.ai",
        createdAt: NOW,
      });
      // CHATGPT_CLIENT_ID must override even an explicit isChatGpt: false
      await ctx.db.insert("mcpProTokens", {
        userId: "user-chatgpt-clientid-false",
        clientId: "https://chatgpt.com/oauth/client.json",
        redirectHost: "custom.example.com",
        isChatGpt: false,
        createdAt: NOW,
      });
      // Legacy row with CHATGPT_CLIENT_ID and no name/redirectHost
      await ctx.db.insert("mcpProTokens", {
        userId: "user-legacy-chatgpt-clientid",
        clientId: "https://chatgpt.com/oauth/client.json",
        createdAt: NOW,
      });
      // Legacy row with unrecognized name falling back to clientSource
      await ctx.db.insert("mcpProTokens", {
        userId: "user-legacy-source-fallback",
        name: "",
        clientSource: "claude",
        createdAt: NOW,
      });
      // Legacy rows whose name or source only classifies as `other` fail closed:
      // an unrecognized client_name is no evidence the client is not ChatGPT.
      await ctx.db.insert("mcpProTokens", {
        userId: "user-legacy-other-name",
        name: "Zed Editor",
        createdAt: NOW,
      });
      await ctx.db.insert("mcpProTokens", {
        userId: "user-legacy-other-source",
        name: "",
        clientSource: "other",
        createdAt: NOW,
      });
      // Multi-grant: active ChatGPT + active Codex -> true
      await ctx.db.insert("mcpProTokens", {
        userId: "user-multi-eligible",
        clientId: "https://chatgpt.com/oauth/client.json",
        redirectHost: "chatgpt.com",
        isChatGpt: true,
        createdAt: NOW - 5_000,
      });
      await ctx.db.insert("mcpProTokens", {
        userId: "user-multi-eligible",
        clientId: "https://codex.local/client.json",
        redirectHost: "localhost",
        isChatGpt: false,
        createdAt: NOW,
      });
      // Multi-grant: revoked Claude + active ChatGPT -> false
      await ctx.db.insert("mcpProTokens", {
        userId: "user-multi-revoked",
        redirectHost: "claude.ai",
        isChatGpt: false,
        createdAt: NOW - 10_000,
        revokedAt: NOW - 5_000,
      });
      await ctx.db.insert("mcpProTokens", {
        userId: "user-multi-revoked",
        redirectHost: "chatgpt.com",
        isChatGpt: true,
        createdAt: NOW,
      });
    });

    const postRaw = (body: string) =>
      t.fetch("/relay/mcp-grant-status", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${RELAY_SECRET}`,
        },
        body,
      });

    const queryStatus = async (userId: string) => {
      const res = await postRaw(JSON.stringify({ userId }));
      expect(res.status).toBe(200);
      return (await res.json()) as { hasNonChatGptMcpGrant: boolean };
    };

    expect(await queryStatus("user-legacy-host-chatgpt")).toEqual({ hasNonChatGptMcpGrant: false });
    expect(await queryStatus("user-legacy-host-claude")).toEqual({ hasNonChatGptMcpGrant: true });
    expect(await queryStatus("user-chatgpt-clientid-false")).toEqual({ hasNonChatGptMcpGrant: false });
    expect(await queryStatus("user-legacy-chatgpt-clientid")).toEqual({ hasNonChatGptMcpGrant: false });
    expect(await queryStatus("user-legacy-source-fallback")).toEqual({ hasNonChatGptMcpGrant: true });
    expect(await queryStatus("user-legacy-other-name")).toEqual({ hasNonChatGptMcpGrant: false });
    expect(await queryStatus("user-legacy-other-source")).toEqual({ hasNonChatGptMcpGrant: false });
    expect(await queryStatus("user-multi-eligible")).toEqual({ hasNonChatGptMcpGrant: true });
    expect(await queryStatus("user-multi-revoked")).toEqual({ hasNonChatGptMcpGrant: false });

    const invalidJson = await postRaw("not-json");
    expect(invalidJson.status).toBe(400);
    expect(await invalidJson.json()).toEqual({ error: "INVALID_JSON" });

    const arrayJson = await postRaw("[]");
    expect(arrayJson.status).toBe(400);
    expect(await arrayJson.json()).toEqual({ error: "INVALID_JSON" });

    for (const payload of [{}, { userId: "" }, { userId: 123 }]) {
      const missing = await postRaw(JSON.stringify(payload));
      expect(missing.status).toBe(400);
      expect(await missing.json()).toEqual({ error: "MISSING_FIELDS", required: ["userId"] });
    }
  });
});

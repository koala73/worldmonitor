/**
 * alertRules.tickers — watchlist ticker-scope persistence + normalization
 * tests (#4922 item e / U3). Server-side mirror of the U12 `countries`
 * field (see alertRules-countries.test.ts, the behavioural model).
 *
 * Covers:
 *  - normalize-on-write: trim, uppercase, regex filter, dedupe
 *  - shape: `^[A-Z][A-Z0-9&-]{0,11}(\.[A-Z]{1,3})?$` — plain symbols
 *    (AAPL), share-class/conglomerate forms (BRK-B, M&M.NS) and
 *    dot-suffixed listings incl. long NSE bases (RELIANCE.NS,
 *    BHARTIARTL.NS) pass; cashtag junk ($AAPL), carets (^GSPC),
 *    futures (GC=F) are silently dropped
 *  - cap at TICKERS_MAX (50) — throws on overflow
 *  - backward compat: omitted on insert → field absent on row
 *  - preserve-on-omit: caller omits `tickers` → existing value retained
 *  - explicit reset: caller passes [] → row stores []
 *  - internal mutations (setAlertRulesForUser, setNotificationConfigForUser)
 *    forward + normalize tickers — these are the API/http passthrough targets
 */

import { convexTest } from "convex-test";
import { afterEach, describe, expect, test, vi } from "vitest";
import schema from "../schema";
import { internal } from "../_generated/api";

const modules = import.meta.glob("../**/*.ts");

const USER = { subject: "user-tests-tickers", tokenIdentifier: "clerk|user-tests-tickers" };
const VARIANT = "full";

afterEach(() => vi.unstubAllEnvs());

async function seedProEntitlement(t: ReturnType<typeof convexTest>) {
  await t.run(async (ctx) => {
    await ctx.db.insert("entitlements", {
      userId: USER.subject,
      planKey: "pro_monthly",
      features: {
        tier: 1,
        maxDashboards: 10,
        apiAccess: true,
        apiRateLimit: 1000,
        prioritySupport: true,
        exportFormats: ["json", "csv"],
      },
      validUntil: Date.now() + 30 * 24 * 60 * 60 * 1000,
      updatedAt: Date.now(),
    });
  });
}

async function readRow(t: ReturnType<typeof convexTest>) {
  return await t.run(async (ctx) => {
    return await ctx.db
      .query("alertRules")
      .withIndex("by_user_variant", (q) => q.eq("userId", USER.subject).eq("variant", VARIANT))
      .unique();
  });
}

describe("alertRules.tickers — persistence + normalization", () => {
  test("plain symbol list is stored as-is", async () => {
    const t = convexTest(schema, modules);
    await seedProEntitlement(t);
    await t.mutation(internal.alertRules.setAlertRulesForUser, {
      userId: USER.subject,
      variant: VARIANT,
      enabled: true,
      eventTypes: ["watchlist_story_alert"],
      sensitivity: "critical",
      channels: [],
      tickers: ["AAPL", "MSFT"],
    });
    const row = await readRow(t);
    expect(row?.tickers).toEqual(["AAPL", "MSFT"]);
  });

  test("normalizes case + whitespace + dedupe (first-seen order)", async () => {
    const t = convexTest(schema, modules);
    await seedProEntitlement(t);
    await t.mutation(internal.alertRules.setAlertRulesForUser, {
      userId: USER.subject,
      variant: VARIANT,
      enabled: true,
      eventTypes: [],
      sensitivity: "critical",
      channels: [],
      tickers: ["aapl", "MSFT", "AAPL", "  nvda  "],
    });
    const row = await readRow(t);
    expect(row?.tickers).toEqual(["AAPL", "MSFT", "NVDA"]);
  });

  test("drops malformed shapes, keeps every extractor-emittable symbol shape", async () => {
    // Watchlist entries can carry index/futures notation the ticker
    // extractor never emits — those are silently dropped at the schema
    // layer rather than rejected (the relay's intersection just won't
    // match them). Every NON-INDEX shared/stocks.json shape must survive:
    // the extractor emits exactly those for company-name hits, so a shape
    // dropped here is a ticker that can never alert (#4922 U3 review fix —
    // the earlier {1,6}-base regex silently dropped RELIANCE.NS, BRK-B,
    // M&M.NS and 8 more dictionary symbols).
    const t = convexTest(schema, modules);
    await seedProEntitlement(t);
    await t.mutation(internal.alertRules.setAlertRulesForUser, {
      userId: USER.subject,
      variant: VARIANT,
      enabled: true,
      eventTypes: [],
      sensitivity: "critical",
      channels: [],
      tickers: [
        "^GSPC", "GC=F", "$AAPL", "", "WAYTOOLONGSYMBOL", "two words",
        "brk-b", "m&m.ns", "reliance.ns", "BHARTIARTL.NS", "infy.ns", "V",
      ],
    });
    const row = await readRow(t);
    expect(row?.tickers).toEqual([
      "BRK-B", "M&M.NS", "RELIANCE.NS", "BHARTIARTL.NS", "INFY.NS", "V",
    ]);
  });

  test("caps at 50 entries — throws TICKERS_LIMIT_EXCEEDED on 51", async () => {
    const t = convexTest(schema, modules);
    await seedProEntitlement(t);
    const symbols: string[] = [];
    const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
    outer: for (let i = 0; i < letters.length; i++) {
      for (let j = 0; j < letters.length; j++) {
        symbols.push(`${letters[i]}${letters[j]}X`);
        if (symbols.length >= 51) break outer;
      }
    }
    await expect(
      t.mutation(internal.alertRules.setAlertRulesForUser, {
        userId: USER.subject,
        variant: VARIANT,
        enabled: true,
        eventTypes: [],
        sensitivity: "critical",
        channels: [],
        tickers: symbols,
      }),
    ).rejects.toThrow(/TICKERS_LIMIT_EXCEEDED|capped at 50/);
  });

  test("backward compat: insert without tickers field → field absent on row", async () => {
    const t = convexTest(schema, modules);
    await seedProEntitlement(t);
    await t.mutation(internal.alertRules.setAlertRulesForUser, {
      userId: USER.subject,
      variant: VARIANT,
      enabled: true,
      eventTypes: [],
      sensitivity: "critical",
      channels: [],
    });
    const row = await readRow(t);
    expect(row).not.toBeNull();
    expect(row?.tickers).toBeUndefined();
  });

  test("preserve-on-omit: existing tickers:['AAPL'] + caller omits → row still has ['AAPL']", async () => {
    const t = convexTest(schema, modules);
    await seedProEntitlement(t);
    await t.mutation(internal.alertRules.setAlertRulesForUser, {
      userId: USER.subject,
      variant: VARIANT,
      enabled: true,
      eventTypes: ["watchlist_story_alert"],
      sensitivity: "critical",
      channels: [],
      tickers: ["AAPL"],
    });
    // Second write omits tickers (e.g. user toggled 'enabled' on the form).
    await t.mutation(internal.alertRules.setAlertRulesForUser, {
      userId: USER.subject,
      variant: VARIANT,
      enabled: false,
      eventTypes: ["watchlist_story_alert"],
      sensitivity: "critical",
      channels: [],
    });
    const row = await readRow(t);
    expect(row?.tickers).toEqual(["AAPL"]);
    expect(row?.enabled).toBe(false);
  });

  test("explicit reset: existing tickers:['AAPL'] + caller passes [] → row stores []", async () => {
    const t = convexTest(schema, modules);
    await seedProEntitlement(t);
    await t.mutation(internal.alertRules.setAlertRulesForUser, {
      userId: USER.subject,
      variant: VARIANT,
      enabled: true,
      eventTypes: [],
      sensitivity: "critical",
      channels: [],
      tickers: ["AAPL"],
    });
    await t.mutation(internal.alertRules.setAlertRulesForUser, {
      userId: USER.subject,
      variant: VARIANT,
      enabled: true,
      eventTypes: [],
      sensitivity: "critical",
      channels: [],
      tickers: [],
    });
    const row = await readRow(t);
    expect(row?.tickers).toEqual([]);
  });

  test("setAlertRulesForUser (internal, /notification-channels set-alert-rules path) forwards + normalizes tickers", async () => {
    const t = convexTest(schema, modules);
    await t.mutation(internal.alertRules.setAlertRulesForUser, {
      userId: USER.subject,
      variant: VARIANT,
      enabled: true,
      eventTypes: ["watchlist_story_alert"],
      sensitivity: "critical",
      channels: [],
      tickers: ["nvda", " AAPL", "NVDA"],
    });
    const row = await readRow(t);
    expect(row?.tickers).toEqual(["NVDA", "AAPL"]);
  });

  test("setNotificationConfigForUser also forwards + normalizes tickers", async () => {
    const t = convexTest(schema, modules);
    await seedProEntitlement(t);
    await t.mutation(internal.alertRules.setNotificationConfigForUser, {
      userId: USER.subject,
      variant: VARIANT,
      enabled: true,
      eventTypes: ["watchlist_story_alert"],
      sensitivity: "critical",
      channels: [],
      tickers: ["tsla", "  amd", "TSLA"],
    });
    const row = await readRow(t);
    expect(row?.tickers).toEqual(["TSLA", "AMD"]);
  });

  test("syncs tickers on an eligible free rule and preserves email opt-out", async () => {
    const t = convexTest(schema, modules);
    const userId = USER.subject;
    await t.mutation(internal.alertRules.setAlertRulesForUser, {
      userId, variant: VARIANT, enabled: true, eventTypes: ["watchlist_story_alert"],
      sensitivity: "critical", countries: ["US"], channels: ["email"], tickers: ["NVDA"],
    });
    await t.run(async (ctx) => {
      await ctx.db.insert("users", { userId, alertsEmailOptOut: true, firstSeenAt: 1, lastSeenAt: 1 });
    });

    await t.mutation(internal.alertRules.syncWatchlistTickersForUser, { userId, variant: VARIANT, tickers: ["MSFT"] });
    expect(await readRow(t)).toMatchObject({
      enabled: true, countries: ["US"], channels: ["email"], eventTypes: ["watchlist_story_alert"], tickers: ["MSFT"],
    });
    expect(await t.query(internal.investigations.isAlertsEmailOptedOut, { userId })).toBe(true);
  });

  test("ticker-only repair skips newer scopes and rules that no longer opt in", async () => {
    const t = convexTest(schema, modules);
    const key = { userId: USER.subject, variant: VARIANT };
    const repair = { ...key, tickers: ["NVDA"], expectedWatchlistTickers: [] };
    expect(await t.mutation(internal.alertRules.syncWatchlistTickersForUser, repair)).toBeNull();
    expect(await readRow(t)).toBeNull();

    await t.mutation(internal.alertRules.setAlertRulesForUser, {
      ...key, enabled: true, eventTypes: ["watchlist_story_alert"],
      sensitivity: "critical", countries: ["US"], channels: [], tickers: ["MSFT"],
    });
    // A skipped compare-and-set reports the scope it kept.
    expect(await t.mutation(internal.alertRules.syncWatchlistTickersForUser, repair)).toEqual({ tickers: ["MSFT"] });
    expect((await readRow(t))?.tickers).toEqual(["MSFT"]);
    vi.stubEnv("CONVEX_TENANT_RELAY_SECRET", "synthetic-gateway");
    const applied = await t.fetch("/relay/notification-channels", {
      method: "POST",
      headers: { Authorization: "Bearer synthetic-gateway", "Content-Type": "application/json" },
      body: JSON.stringify({ ...repair, action: "sync-watchlist-tickers", expectedWatchlistTickers: ["MSFT"] }),
    });
    expect(applied.status).toBe(200);
    expect(await applied.json()).toEqual({ ok: true, tickers: ["NVDA"] });
    expect((await readRow(t))?.tickers).toEqual(["NVDA"]);

    await t.mutation(internal.alertRules.setNotificationConfigForUser, { ...key, eventTypes: [], tickers: [] });
    expect(await t.mutation(internal.alertRules.syncWatchlistTickersForUser, repair)).toBeNull();
    expect(await readRow(t)).toMatchObject({ eventTypes: [], tickers: [] });
  });

  test.each([
    { countries: [], sensitivity: "critical" as const },
    { countries: ["US", "CA", "MX", "BR"], sensitivity: "critical" as const },
    { countries: ["US"], sensitivity: "all" as const },
  ])(
    "syncs a legacy free rule's tickers with stored scope $countries and sensitivity $sensitivity",
    async ({ countries, sensitivity }) => {
      const t = convexTest(schema, modules);
      const key = { userId: USER.subject, variant: VARIANT };
      const oldRule = {
        ...key, enabled: true, eventTypes: ["watchlist_story_alert"],
        sensitivity, digestMode: "realtime" as const,
        countries, channels: ["email" as const], tickers: [],
      };
      await t.run(async (ctx) => { await ctx.db.insert("alertRules", { ...oldRule, updatedAt: 1 }); });

      await t.mutation(internal.alertRules.syncWatchlistTickersForUser, { ...key, tickers: ["NVDA"] });

      expect(await readRow(t)).toMatchObject({ ...oldRule, tickers: ["NVDA"] });
    },
  );
});

import { describe, expect, test } from "vitest";
import { runDailyReadoutDispatch } from "../readouts/dispatch";
import type { AxiomRow } from "../readouts/adapters/axiom";
import { getSpecById } from "../readouts/specs/registry";

const spec = getSpecById("rss-country-compression")!;
const redis = {
  sent: 10e9, received: 150e9,
  get_bytes: 400_000, gets: 100,
  set_bytes: 100_000, sets: 10,
};
const routes = [
  { route: "/api/news/v1/list-country-headlines", requests: 120, ok: 100, failed: 0, p95_ms: 2000 },
  { route: "/api/news/v1/search-claim-headlines", requests: 120, ok: 100, failed: 0, p95_ms: 2000 },
  { route: "/api/news/v1/list-feed-digest", requests: 120, ok: 100, failed: 0, p95_ms: 800 },
];

function context(meter: AxiomRow = redis, traffic: AxiomRow[] = routes, partial = false) {
  return {
    now: Date.parse("2026-12-27T02:00:00Z"),
    date: "2026-12-27",
    period: "2026-12-27",
    budgetMs: 10_000,
    env: { AXIOM_QUERY_TOKEN: "test" },
    async fetchImpl(_url: string, init?: RequestInit) {
      const { apl, startTime, endTime } = JSON.parse(String(init?.body));
      expect(startTime).toBe("2026-12-26T00:00:00.000Z");
      expect(endTime).toBe("2026-12-27T00:00:00.000Z");
      const isRedis = apl.includes('event_type == "redis_bytes"');
      if (isRedis) {
        expect(apl).toContain('deployment_env == "production"');
        expect(apl).toContain('extend country = execution_plane == "vercel" and key_family == "rss:feed-country:v1:full:*"');
        expect(apl).toContain('sumif(redis_res_bytes, country and redis_command == "GET")');
        expect(apl).toContain('sumif(redis_req_bytes, country and redis_command == "SET")');
        expect(apl.match(/sumif\(commands,/g)).toHaveLength(2);
        expect(apl).not.toContain("calls");
      } else {
        expect(apl).toContain('event_type == "request" and execution_plane == "vercel-edge"');
        expect(apl).toContain('host in ("api.worldmonitor.app", "www.worldmonitor.app")');
        expect(apl).toContain('extend digest_warmer = route == "/api/news/v1/list-feed-digest" and origin_kind == "api-key" and auth_kind == "anon" and accept_language == "*" and user_agent == "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36"');
        expect(apl).toContain("ok = countif(status == 200 and not(digest_warmer))");
        expect(apl).toContain("percentileif(duration_ms, 95, status == 200 and not(digest_warmer)) by route");
        expect(apl).toContain("countif(status >= 500 and status < 600)");
      }
      const rows = isRedis ? [meter] : traffic;
      const names = Object.keys(rows[0] ?? {});
      return Response.json({
        status: { isPartial: isRedis && partial },
        tables: [{ fields: names.map((name) => ({ name })), columns: names.map((key) => rows.map((r) => r[key])) }],
      });
    },
  };
}

describe("RSS country compression daily readout", () => {
  test("compares the previous UTC day with frozen per-command baselines and excludes sparse media p95", async () => {
    expect(spec).toMatchObject({ cadence: { kind: "daily" }, retireOnFinal: false, window: { kind: "ongoing" } });
    const ev = await spec.evaluate(context(redis, [
      ...routes, { ...routes[0], route: "/api/news/v1/list-media-perspective", ok: 8, p95_ms: 99999 },
    ]));
    expect(ev).toMatchObject({
      phase: "running", verdict: "PASS", needsAction: false, immediateAlerts: [],
      primaryValue: "160.00 GB/day", vsPassKill: "4800.0 GB/30d within previous 5120 GB",
    });
    expect(ev.detailSlots[0]).toMatchObject({ rows: [
      { value: "160.00 vs 184.55 (-13.3%)" }, { value: ev.vsPassKill },
      { value: "4000 vs 7463 (-46.4%)" }, { value: "10000 vs 17985 (-44.4%)" },
    ] });
    expect(ev.detailSlots[1]).toMatchObject({ rows: expect.arrayContaining([
      ["list-media-perspective", "8", "low sample", "0/120"],
    ]) });
  });

  test("requires media perspective error coverage even without a latency baseline", async () => {
    const ev = await spec.evaluate(context(redis, routes));
    expect(ev).toMatchObject({ verdict: "INCONCLUSIVE", needsAction: true });
    expect(ev.cause).toBe("list-media-perspective missing");
  });

  test("compares raw values at the 30-day and +10% boundaries", async () => {
    const atLimit = [
      { ...routes[0], p95_ms: 2321.814 },
      routes[1]!,
      { ...routes[2], p95_ms: 952.49 },
      { ...routes[0], route: "/api/news/v1/list-media-perspective", ok: 8 },
    ];
    const below = await spec.evaluate(context({ ...redis, received: 160_666_666_666 }, atLimit));
    expect(below.verdict).toBe("PASS");
    const above = await spec.evaluate(context({ ...redis, received: 160_666_666_667 }, atLimit));
    expect(above.verdict).toBe("INCONCLUSIVE");
    expect(above.needsAction).toBe(true);
    expect(above.cause).toContain("above previous 5120 GB");
    const digestOver = atLimit.map((row) => row.route.endsWith("list-feed-digest") ? { ...row, p95_ms: 952.491 } : row);
    expect((await spec.evaluate(context(redis, digestOver))).verdict).toBe("KILL");
    atLimit[0]!.p95_ms += 0.001;
    expect((await spec.evaluate(context(redis, atLimit))).verdict).toBe("KILL");
  });

  test("keeps a breach in Needs You even with low and missing routes, and reports 5xx separately", async () => {
    const ctx = context(redis, [
      { ...routes[0], p95_ms: 2500 },
      { ...routes[1], ok: 99, p95_ms: 99999, failed: 2 },
    ]);
    const ev = await spec.evaluate(ctx);
    expect(ev.immediateAlerts).toEqual([]);
    expect(ev.guardrails.find((g) => g.id === "p95")?.summary).not.toContain("search-claim");
    const digest = await runDailyReadoutDispatch(
      { runQuery: async () => null, runMutation: async () => { throw Error("Unexpected write"); } },
      { date: ctx.date, dryRun: true },
      { ...ctx, specs: [spec] },
    );
    expect(digest.renderedData.activeRows[0]).toMatchObject({ phase: "running", verdict: "KILL" });
    expect(digest.renderedData.needsYou[0]).toMatchObject({
      severity: "red", cause: expect.stringContaining("list-country-headlines p95 2500"),
    });
    expect(digest.text).toContain("search-claim-headlines | 99 | low sample | 2/120");
    expect(digest.text).toContain("list-feed-digest | missing");
    expect(digest.html).toContain("Country GET response");
  });

  test("does not pass missing bytes, zero commands, missing latency or empty traffic", async () => {
    const ev = await spec.evaluate(context({ ...redis, received: null, gets: 0, set_bytes: null }, []));
    expect(ev).toMatchObject({ verdict: "INCONCLUSIVE", primaryNumeric: null, needsAction: true });
    expect(ev.cause).toMatch(/GET missing.*SET missing/);
    const bad = await spec.evaluate(context(redis, [{ ...routes[0], p95_ms: null }, ...routes.slice(1)]));
    expect(bad.cause).toContain("missing p95");
    expect(bad.verdict).toBe("INCONCLUSIVE");
  });

  test("flags 5xx even without a latency breach and withholds a verdict for sparse main routes", async () => {
    const errors = await spec.evaluate(context(redis, [{ ...routes[0], failed: 1 }, ...routes.slice(1)]));
    expect(errors).toMatchObject({ verdict: "INCONCLUSIVE", needsAction: true, immediateAlerts: [] });
    expect(errors.cause).toContain("list-country-headlines 1/120 5xx");
    const sparse = await spec.evaluate(context(redis, [{ ...routes[0], ok: 99 }, ...routes.slice(1)]));
    expect(sparse.verdict).toBe("INCONCLUSIVE");
    expect(sparse.cause).toContain("only 99 HTTP 200s");
  });

  test("rejects partial Axiom data without losing an independent route breach", async () => {
    const ev = await spec.evaluate(context(redis, [{ ...routes[0], p95_ms: 3000 }, ...routes.slice(1)], true));
    expect(ev).toMatchObject({ verdict: "BROKEN", primaryNumeric: null, immediateAlerts: [] });
    expect(ev.cause).toMatch(/list-country-headlines p95.*axiom_unexpected_body/);
  });
});

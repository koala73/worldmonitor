import { describe, expect, test } from "vitest";
import { runDailyReadoutDispatch } from "../readouts/dispatch";
import { getSpecById } from "../readouts/specs/registry";

const spec = getSpecById("x-posts")!;
const NOW = Date.parse("2027-01-02T02:00:00Z");
const MIN = 60_000;

/** The relay's record as it stood in production during the 2026-12-23 outage. */
const creditsOut = {
  fetchedAt: Date.parse("2026-12-23T19:45:00.261Z"),
  lastAttemptAt: NOW - 10 * MIN,
  recordCount: 200,
  generation: 10970,
  coverage: { expected: 65, polled: 65, failed: 0, attempted: 65, complete: false },
  sourceState: "degraded",
  errorCode: "X_CREDITS_EXHAUSTED",
};
const healthy = { fetchedAt: NOW - 10 * MIN, lastAttemptAt: NOW - 10 * MIN, recordCount: 200, sourceState: "ok" };
const failing = (errorCode: string, ageMin: number) => ({
  ...healthy, fetchedAt: NOW - ageMin * MIN, sourceState: "degraded", errorCode,
});
const japanOk = { fetchedAt: NOW - 5 * 60 * MIN, recordCount: 2, sourceState: "ok", stale: false };
const japanCreditsOut = {
  fetchedAt: 1798035384831, recordCount: 2, sourceState: "error", stale: true, errorCode: "JMOD_X_HTTP_402",
};

function context(feed: unknown, japan: unknown = japanOk, posts: string | null = "488", status = 200) {
  const text = (v: unknown) => (v === null || typeof v === "string" ? v : JSON.stringify(v));
  return {
    now: NOW,
    date: "2027-01-02",
    period: "2027-01-02",
    budgetMs: 10_000,
    env: { UPSTASH_REDIS_REST_URL: "https://redis.test", UPSTASH_REDIS_REST_TOKEN: "t" },
    async fetchImpl(_url: string, init?: RequestInit) {
      expect(JSON.parse(String(init?.body))).toEqual([[
        "MGET",
        "seed-meta:intelligence:x-feed:v1",
        "seed-meta:military:cross-strait-activity:japan-mod",
        "intelligence:x-post-budget:v1:day:2027-01-01",
      ]]);
      return Response.json([{ result: [text(feed), text(japan), posts] }], { status });
    },
  };
}

const evaluate = (...args: Parameters<typeof context>) => spec.evaluate(context(...args));
const digest = (ctx: ReturnType<typeof context>) =>
  runDailyReadoutDispatch(
    { runQuery: async () => null, runMutation: async () => { throw Error("Unexpected write"); } },
    { date: ctx.date, dryRun: true },
    { ...ctx, specs: [spec] },
  );

describe("X posts daily readout", () => {
  test("puts an exhausted-credit outage at the top of the digest email with the fix", async () => {
    const out = await digest(context(creditsOut, japanCreditsOut, "0"));
    expect(out.subject).toMatch(/^\[WM\] \[ALERT\]/);
    expect(out.renderedData.needsYou).toHaveLength(1);
    expect(out.renderedData.needsYou[0]).toMatchObject({
      severity: "red",
      label: "X posts have stopped",
      cause: expect.stringContaining("X API credits are used up"),
      nextAction: expect.stringContaining("console.x.com"),
    });
    for (const body of [out.html, out.text]) {
      expect(body).toContain("2026-12-23 19:45 UTC");
      expect(body).toContain("X_CREDITS_EXHAUSTED");
      expect(body).toContain("JMOD_X_HTTP_402");
      expect(body).toContain("console.x.com");
    }
  });

  test("sends one alert email per outage, keyed to the last successful pull", async () => {
    const day1 = (await evaluate(creditsOut)).immediateAlerts;
    const day2 = (await evaluate({ ...creditsOut, lastAttemptAt: NOW })).immediateAlerts;
    expect(day1).toHaveLength(1);
    expect(day1[0]).toMatchObject({
      dedupeScope: "event",
      subjectDetail: "X posts have stopped: X API credits are used up (last pull 2026-12-23 19:45 UTC)",
    });
    expect(day2[0]!.eventKey).toBe(day1[0]!.eventKey);
  });

  test("stays quiet when X is healthy", async () => {
    const ev = await evaluate(healthy);
    expect(ev).toMatchObject({
      verdict: "PASS", needsAction: false, immediateAlerts: [], primaryValue: "488 posts read on 2027-01-01",
    });
    expect(ev.guardrails.some((g) => g.triggered)).toBe(false);
    expect((await digest(context(healthy))).subject).not.toContain("ALERT");
  });

  test.each([
    ["X_CREDITS_EXHAUSTED", "console.x.com"],
    ["X_AUTH_FAILED", "X_BEARER_TOKEN"],
    ["X_MEMBERSHIP_DRIFT", "verify-x-accounts.mjs"],
  ])("reports %s at once, because it never clears by itself", async (code, action) => {
    const ev = await evaluate(failing(code, 20));
    expect(ev).toMatchObject({ verdict: "KILL", needsAction: true });
    expect(ev.nextAction).toContain(action);
    expect(ev.immediateAlerts).toHaveLength(1);
  });

  test("gives a failure X can clear two hours before calling it an outage", async () => {
    expect((await evaluate(failing("X_RATE_LIMITED", 45))).verdict).toBe("PASS");
    const delayed = await evaluate(failing("X_RATE_LIMITED", 120));
    expect(delayed).toMatchObject({ verdict: "INCONCLUSIVE", needsAction: true, immediateAlerts: [] });
    const down = await evaluate(failing("X_RATE_LIMITED", 121));
    expect(down.verdict).toBe("KILL");
    expect(down.cause).toContain("X_RATE_LIMITED");
    const unknown = await evaluate(failing("X_SOMETHING_NEW", 121));
    expect(unknown.verdict).toBe("KILL");
    expect(unknown.cause).toContain("X_SOMETHING_NEW");
  });

  test.each([["missing", null], ["malformed", "not json"], ["never successful", { ...healthy, fetchedAt: 0 }]])(
    "treats a %s relay record as an outage",
    async (_name, feed) => {
      const ev = await evaluate(feed);
      expect(ev).toMatchObject({ verdict: "KILL", needsAction: true });
      expect(ev.nextAction).toContain("ais-relay");
      expect(ev.immediateAlerts[0]).toMatchObject({ dedupeScope: "period" });
    },
  );

  test("says the check failed, not X, when Redis cannot be read", async () => {
    const ev = await evaluate(healthy, japanOk, "488", 401);
    expect(ev).toMatchObject({ verdict: "BROKEN", needsAction: true, immediateAlerts: [] });
    expect(ev.cause).toContain("Could not check X");
    const noCreds = await spec.evaluate({ ...context(healthy), env: {} });
    expect(noCreds.verdict).toBe("BROKEN");
  });

  test("flags a day with far fewer posts even though X works again by digest time", async () => {
    expect((await evaluate(healthy, japanOk, "400")).verdict).toBe("PASS");
    const low = await evaluate(healthy, japanOk, "399");
    expect(low).toMatchObject({ verdict: "INCONCLUSIVE", needsAction: true, immediateAlerts: [] });
    expect(low.cause).toContain("399 posts");
    expect((await evaluate(healthy, japanOk, null)).cause).toContain("no count");
  });

  test("flags a failed Japan read on its own, but not our own spending cap", async () => {
    const ev = await evaluate(healthy, { ...japanOk, sourceState: "error", errorCode: "JMOD_X_HTTP_402" });
    expect(ev).toMatchObject({ verdict: "INCONCLUSIVE", needsAction: true });
    expect(ev.cause).toContain("Japan");
    const capped = { ...japanOk, sourceState: "error", errorCode: "JMOD_X_BUDGET_UNAVAILABLE" };
    expect((await evaluate(healthy, capped)).verdict).toBe("PASS");
    expect((await evaluate(healthy, { ...capped, fetchedAt: NOW - 19 * 60 * MIN })).verdict).toBe("INCONCLUSIVE");
    expect((await evaluate(healthy, null)).verdict).toBe("INCONCLUSIVE");
  });
});

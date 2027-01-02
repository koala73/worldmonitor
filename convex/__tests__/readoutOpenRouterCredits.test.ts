import { describe, expect, test } from "vitest";
import {
  OPENROUTER_CREDITS_URL,
  OPENROUTER_KEY_URL,
  fetchOpenRouterCreditSnapshot,
  parseOpenRouterCredits,
  parseOpenRouterKey,
} from "../readouts/adapters/openrouter";
import { runDailyReadoutDispatch } from "../readouts/dispatch";
import { evaluateOpenRouterCredits } from "../readouts/specs/openRouterCredits";
import { getSpecById } from "../readouts/specs/registry";
import type { OpenRouterCreditSnapshot } from "../readouts/adapters/openrouter";
import { errorAdapterResult, okAdapterResult } from "../readouts/adapters/index";

const spec = getSpecById("openrouter-credits")!;
const NOW = Date.parse("2027-01-02T02:00:00Z");

/** The account at the 2027-01-02 08:50 UTC measurement: about $16.74 left at $7.40 a day. */
function snapshot(overrides: Partial<OpenRouterCreditSnapshot> = {}): OpenRouterCreditSnapshot {
  return {
    totalCredits: 2360,
    totalUsage: 2343.26,
    usageWeekly: 52.03,
    limitRemaining: 488.29,
    limit: 1000,
    ...overrides,
  };
}

function result(value: OpenRouterCreditSnapshot | null = snapshot()) {
  return value
    ? okAdapterResult("openrouter", value)
    : errorAdapterResult("openrouter", { code: "http_403", message: "openrouter credits returned HTTP 403", status: 403, retryable: false });
}

const evaluate = (value: OpenRouterCreditSnapshot | null = snapshot(), previousSnapshot?: unknown, period = "2027-01-02") =>
  evaluateOpenRouterCredits(result(value), { period, now: NOW, previousSnapshot });

function context(
  credits: unknown = { data: { total_credits: 2360, total_usage: 2343.26 } },
  key: unknown = { data: { usage_weekly: 52.03, limit_remaining: 488.29, limit: 1000 } },
  status = 200,
) {
  return {
    now: NOW,
    date: "2027-01-02",
    period: "2027-01-02",
    budgetMs: 10_000,
    env: {
      OPENROUTER_API_KEY: "sk-or-relay",
      OPENROUTER_MANAGEMENT_API_KEY: "sk-or-mgmt",
      UPSTASH_REDIS_REST_URL: "https://redis.test",
      UPSTASH_REDIS_REST_TOKEN: "t",
    },
    fetchImpl: async (url: string) =>
      Response.json(url === OPENROUTER_CREDITS_URL ? credits : key, { status }),
  };
}

const digest = (ctx: ReturnType<typeof context>) =>
  runDailyReadoutDispatch(
    { runQuery: async () => null, runMutation: async () => { throw Error("Unexpected write"); } },
    { date: ctx.date, dryRun: true },
    { ...ctx, specs: [spec] },
  );

describe("OpenRouter credit readout", () => {
  test("is registered in READOUT_SPECS as a daily ongoing spec for #13306", () => {
    expect(spec.id).toBe("openrouter-credits");
    expect(spec.linkedIssue).toBe(13306);
    expect(spec.cadence).toEqual({ kind: "daily" });
    expect(spec.window).toEqual({ kind: "ongoing" });
  });

  test("reports the measured 2.3 days left, puts it in Needs You, and sends one alert email", async () => {
    const out = await digest(context());
    expect(out.subject).toMatch(/^\[WM\] \[ALERT\]/);
    expect(out.renderedData.needsYou).toHaveLength(1);
    expect(out.renderedData.needsYou[0]).toMatchObject({
      severity: "red",
      label: "OpenRouter credit under 3 days",
      cause: expect.stringContaining("2.3 days left"),
      nextAction: expect.stringContaining("openrouter.ai/settings/credits"),
    });
    for (const body of [out.html, out.text]) {
      expect(body).toContain("$16.74");
      expect(body).toContain("$7.43 a day");
      expect(body).toContain("2.3 days left");
    }
    const ev = await spec.evaluate(context());
    expect(ev).toMatchObject({ verdict: "KILL", needsAction: true });
    expect(ev.immediateAlerts).toHaveLength(1);
    expect(ev.immediateAlerts[0]).toMatchObject({
      dedupeScope: "event",
      subjectDetail: "OpenRouter credit under 3 days: 2.3 days left ($16.74)",
    });
  });

  test("sends one alert per low-balance episode, and a new one after a top-up", async () => {
    const low = await evaluate(snapshot());
    const nextDay = await evaluate(snapshot({ totalUsage: 2350 }), low.snapshot, "2027-01-03");
    expect(nextDay.immediateAlerts[0]?.eventKey).toBe(low.immediateAlerts[0]?.eventKey);

    const toppedUp = await evaluate(snapshot({ totalUsage: 1800 }), nextDay.snapshot, "2027-01-04");
    expect(toppedUp).toMatchObject({ verdict: "PASS", needsAction: false, immediateAlerts: [] });

    const lowAgain = await evaluate(snapshot({ totalUsage: 2443.26 }), toppedUp.snapshot, "2027-01-05");
    expect(lowAgain.immediateAlerts).toHaveLength(1);
    expect(lowAgain.immediateAlerts[0]?.eventKey).not.toBe(low.immediateAlerts[0]?.eventKey);
  });

  test("is amber under a week of runway and stays quiet above it", () => {
    const watch = evaluate(snapshot({ totalUsage: 2330, usageWeekly: 45 }));
    expect(watch).toMatchObject({ verdict: "INCONCLUSIVE", needsAction: true, immediateAlerts: [] });
    expect(watch.cause).toContain("4.7 days left");

    const clear = evaluate(snapshot({ totalUsage: 2200, usageWeekly: 35 }));
    expect(clear).toMatchObject({ verdict: "PASS", needsAction: false, immediateAlerts: [] });
    expect(clear.cause).toBeUndefined();
  });

  test("calls an empty account red even when the relay recorded no spend", () => {
    const empty = evaluate(snapshot({ totalUsage: 2360, usageWeekly: 0 }));
    expect(empty).toMatchObject({ verdict: "KILL", needsAction: true });
    expect(empty.cause).toContain("$0.00 left");
    expect(empty.immediateAlerts).toHaveLength(1);
  });

  test("requests credits and the relay key separately, each with its own bearer", async () => {
    const calls: Array<{ url: string; auth: string }> = [];
    const res = await fetchOpenRouterCreditSnapshot({
      env: { OPENROUTER_API_KEY: "sk-or-relay", OPENROUTER_MANAGEMENT_API_KEY: "sk-or-mgmt" },
      fetchImpl: async (url, init) => {
        calls.push({ url, auth: String((init?.headers as Record<string, string>).Authorization) });
        return Response.json(
          url === OPENROUTER_CREDITS_URL
            ? { data: { total_credits: 2360, total_usage: 2343.26 } }
            : { data: { usage_weekly: 52.03, limit_remaining: 488.29, limit: 1000 } },
        );
      },
    });
    expect(res.value).toEqual(snapshot());
    expect(calls.sort((a, b) => a.url.localeCompare(b.url))).toEqual([
      { url: OPENROUTER_CREDITS_URL, auth: "Bearer sk-or-mgmt" },
      { url: OPENROUTER_KEY_URL, auth: "Bearer sk-or-relay" },
    ]);
  });

  test("falls back to the relay key for credits when no management key is set", async () => {
    const seen: string[] = [];
    await fetchOpenRouterCreditSnapshot({
      env: { OPENROUTER_API_KEY: "sk-or-relay" },
      fetchImpl: async (url, init) => {
        seen.push(`${url} ${String((init?.headers as Record<string, string>).Authorization)}`);
        return Response.json(
          url === OPENROUTER_CREDITS_URL
            ? { data: { total_credits: 10, total_usage: 1 } }
            : { data: { usage_weekly: 1, limit_remaining: null, limit: null } },
        );
      },
    });
    expect(seen).toContain(`${OPENROUTER_CREDITS_URL} Bearer sk-or-relay`);
  });

  test("says the check failed, not the account, when the key or the response is unusable", async () => {
    const denied = await spec.evaluate(context({}, {}, 403));
    expect(denied).toMatchObject({ verdict: "BROKEN", needsAction: true, immediateAlerts: [] });
    expect(denied.cause).toContain("Could not check OpenRouter credit");
    expect(denied.nextAction).toContain("OPENROUTER_MANAGEMENT_API_KEY");

    const noCreds = await spec.evaluate({ ...context(), env: {} });
    expect(noCreds).toMatchObject({ verdict: "BROKEN", needsAction: true });
    expect(noCreds.nextAction).toContain("OPENROUTER_API_KEY");

    const shape = await spec.evaluate(context({ data: { total_credits: "many" } }));
    expect(shape).toMatchObject({ verdict: "BROKEN", needsAction: true });
    expect(shape.cause).toContain("unexpected body");
  });

  test("rejects a malformed credits or key payload instead of reading zero spend", () => {
    expect(parseOpenRouterCredits({ data: { total_credits: 10, total_usage: -1 } })).toBeNull();
    expect(parseOpenRouterCredits({ data: null })).toBeNull();
    expect(parseOpenRouterKey({ data: { usage_weekly: null } })).toBeNull();
    expect(parseOpenRouterKey({ usage_weekly: 1 })).toBeNull();
    // A null key limit is allowed: the key can be unlimited.
    expect(parseOpenRouterKey({ data: { usage_weekly: 0, limit_remaining: null, limit: null } })).toEqual({
      usageWeekly: 0,
      limitRemaining: null,
      limit: null,
    });
  });

  test("a refused read does not page the owner, and keeps the open episode across it", async () => {
    const ev = await spec.evaluate(context({}, {}, 403));
    expect(ev.immediateAlerts).toEqual([]);
    expect(ev.guardrails).toEqual([]);

    const low = await evaluate(snapshot());
    const broken = evaluateOpenRouterCredits(result(null), {
      period: "2027-01-03",
      now: NOW,
      previousSnapshot: low.snapshot,
    });
    expect(broken.immediateAlerts).toEqual([]);
    expect(broken.snapshot).toEqual(low.snapshot);
    const stillLow = await evaluate(snapshot({ totalUsage: 2360 }), broken.snapshot, "2027-01-04");
    expect(stillLow.immediateAlerts[0]?.eventKey).toBe(low.immediateAlerts[0]?.eventKey);
  });
});

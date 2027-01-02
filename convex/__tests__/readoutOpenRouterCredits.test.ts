import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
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
import type { AdapterResult } from "../readouts/types";
import { errorAdapterResult, okAdapterResult } from "../readouts/adapters/index";
import { addUtcDays } from "../readouts/types";
import schema from "../schema";

const modules = import.meta.glob("../**/*.ts");
const spec = getSpecById("openrouter-credits")!;
const TODAY = "2027-01-02";
const at = (period: string) => Date.parse(`${period}T02:00:00Z`);
const DAY_MS = 24 * 60 * 60 * 1000;
const MEASURED_DAILY_BURN = 7.43;

/** The account on 2027-01-02: about $16.74 left; tests supply a daily sample of $7.43 spend. */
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

function result(value: OpenRouterCreditSnapshot | null = snapshot()): AdapterResult<OpenRouterCreditSnapshot> {
  return value
    ? okAdapterResult("openrouter", value)
    : errorAdapterResult("openrouter", { code: "http_403", message: "openrouter credits returned HTTP 403", status: 403, retryable: false });
}

/** Yesterday's sample, giving a one-day span with the requested burn. */
const history = (totalUsage: number, period: string, burn = MEASURED_DAILY_BURN) => ({
  episode: null,
  samples: [{
    day: addUtcDays(period, -1),
    at: at(period) - DAY_MS,
    usage: Math.max(0, totalUsage - burn),
  }],
});

const evaluate = (
  value: OpenRouterCreditSnapshot | null = snapshot(),
  previousSnapshot?: unknown,
  period = TODAY,
  currentSnapshot?: unknown,
) => evaluateOpenRouterCredits(result(value), {
  period,
  now: at(period),
  previousSnapshot: previousSnapshot !== undefined
    ? previousSnapshot
    : history(value?.totalUsage ?? snapshot().totalUsage, period),
  ...(currentSnapshot !== undefined ? { currentSnapshot } : {}),
});

function context(
  credits: unknown = { data: { total_credits: 2360, total_usage: 2343.26 } },
  key: unknown = { data: { usage: 2343.26, usage_weekly: 52.03, limit_remaining: 488.29, limit: 1000 } },
  status = 200,
) {
  return {
    now: at(TODAY),
    date: TODAY,
    period: TODAY,
    budgetMs: 10_000,
    previousSnapshot: history(2343.26, TODAY),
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
    {
      runQuery: async (_ref, args) =>
        "beforePeriod" in args ? { snapshot: history(2343.26, TODAY) } : null,
      runMutation: async () => { throw Error("Unexpected write"); },
    },
    { date: ctx.date, dryRun: true },
    { ...ctx, specs: [spec] },
  );

describe("OpenRouter credit readout", () => {
  beforeEach(() => {
    // The adapter falls back to process.env, so missing-credential cases must clear it.
    vi.stubEnv("OPENROUTER_API_KEY", undefined);
    vi.stubEnv("OPENROUTER_MANAGEMENT_API_KEY", undefined);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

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

    const toppedUp = await evaluate(
      snapshot({ totalCredits: 2460, totalUsage: 2350 }),
      nextDay.snapshot,
      "2027-01-04",
    );
    expect(toppedUp).toMatchObject({ verdict: "PASS", needsAction: false, immediateAlerts: [] });

    const lowAgain = await evaluate(
      snapshot({ totalCredits: 2460, totalUsage: 2443.26 }),
      toppedUp.snapshot,
      "2027-01-05",
    );
    expect(lowAgain.immediateAlerts).toHaveLength(1);
    expect(lowAgain.immediateAlerts[0]?.eventKey).not.toBe(low.immediateAlerts[0]?.eventKey);
  });

  test("gives a new episode its own key after a same-day top-up and relapse", async () => {
    const low = await evaluate(snapshot());
    // A same-day recompute confirms a top-up, which clears the episode.
    const toppedUp = await evaluateOpenRouterCredits(
      result(snapshot({ totalCredits: 2460, totalUsage: 2343.26 })),
      { period: TODAY, now: at(TODAY) + 60_000, previousSnapshot: low.snapshot },
    );
    expect(toppedUp).toMatchObject({ verdict: "PASS", immediateAlerts: [] });
    // A later recompute the same day finds credit low again: the new episode
    // must not reuse the already-sent key from the morning's alert.
    const relapse = await evaluateOpenRouterCredits(
      result(snapshot({ totalCredits: 2400, totalUsage: 2355 })),
      { period: TODAY, now: at(TODAY) + 120_000, previousSnapshot: toppedUp.snapshot },
    );
    expect(relapse.immediateAlerts).toHaveLength(1);
    expect(relapse.immediateAlerts[0]?.eventKey).not.toBe(low.immediateAlerts[0]?.eventKey);
    expect(relapse.snapshot).toMatchObject({
      episode: { eventKey: relapse.immediateAlerts[0]?.eventKey },
    });
  });

  test("is amber under a week of runway and stays quiet above it", () => {
    const watch = evaluate(snapshot({ totalUsage: 2330 }));
    expect(watch).toMatchObject({ verdict: "INCONCLUSIVE", needsAction: true, immediateAlerts: [] });
    expect(watch.cause).toContain("4.0 days left");

    const clear = evaluate(snapshot({ totalUsage: 2200 }));
    expect(clear).toMatchObject({ verdict: "PASS", needsAction: false, immediateAlerts: [] });
    expect(clear.cause).toBeUndefined();
  });

  test("calls an empty account red even when the relay recorded no spend", () => {
    // Two identical samples: spent 0, so no burn rate can be measured, yet the
    // account is empty and must still alert immediately.
    const empty = evaluate(snapshot({ totalUsage: 2360 }), {
      episode: null,
      samples: [{ day: "2027-01-01", at: at(TODAY) - DAY_MS, usage: 2360 }],
    });
    expect(empty).toMatchObject({ verdict: "KILL", needsAction: true });
    expect(empty.cause).toContain("$0.00 left");
    expect(empty.primaryValue).toContain("no spend in the last 1 day");
    expect(empty.immediateAlerts).toHaveLength(1);
    expect(empty.immediateAlerts[0]?.subjectDetail).toBe("OpenRouter credit under 3 days: account is empty ($0.00)");
  });

  test("uses timestamped samples across a Monday run instead of week-to-date usage_weekly", async () => {
    // Monday 02:00 UTC: usage_weekly holds only two hours of spend, so dividing it by 7
    // would report about $0.21 a day and a false PASS while the account has 2.3 days left.
    const monday = "2027-01-04";
    const mondayCtx = {
      ...context(),
      now: at(monday),
      date: monday,
      period: monday,
      previousSnapshot: history(2343.26, monday),
      fetchImpl: async (url: string) =>
        Response.json(
          url === OPENROUTER_CREDITS_URL
            ? { data: { total_credits: 2360, total_usage: 2343.26 } }
            : { data: { usage: 2343.26, usage_weekly: 1.5, limit_remaining: 488.29, limit: 1000 } },
        ),
    };
    const ev = await spec.evaluate(mondayCtx);
    expect(ev).toMatchObject({ verdict: "KILL", needsAction: true });
    expect(ev.cause).toContain("2.3 days left");
    expect(ev.immediateAlerts).toHaveLength(1);
  });

  test("on a first Monday run measures usage_weekly over the elapsed hours, not seven days", () => {
    // Monday 02:00 UTC: two hours elapsed. $1.50 since Monday is $18 a day, not $0.21.
    const monday = evaluateOpenRouterCredits(
      result(snapshot({ totalUsage: 2343.26, usageWeekly: 1.5 })),
      { period: "2027-01-04", now: at("2027-01-04") },
    );
    expect(monday).toMatchObject({ verdict: "KILL", needsAction: true });
    expect(monday.cause).toContain("0.9 days left");
    const facts = monday.detailSlots[0]!;
    expect(facts.kind).toBe("facts");
    if (facts.kind === "facts") {
      expect(facts.rows).toContainEqual({
        label: "Daily spend (measured)",
        value: "$18.00 a day over the 2 hours since Monday (relay key only)",
      });
    }
    expect(monday.snapshot).toEqual({
      episode: {
        eventKey: `openrouter_credit_low_2027-01-04_${at("2027-01-04")}`,
        seenAt: at("2027-01-04"),
        creditsAtOpen: 2360,
      },
      samples: [{ day: "2027-01-04", at: at("2027-01-04"), usage: 2343.26, credits: 2360 }],
    });
  });

  test("never reports PASS from the relay-key week-to-date fallback alone", () => {
    // A first run with a large balance and a low relay-key burn: the fallback
    // leaves out other keys on the account, so it cannot certify a PASS.
    const first = evaluateOpenRouterCredits(
      result(snapshot({ totalCredits: 2360, totalUsage: 1000, usageWeekly: 1.5 })),
      { period: "2027-01-04", now: at("2027-01-04") },
    );
    expect(first).toMatchObject({ verdict: "INCONCLUSIVE", needsAction: false, immediateAlerts: [] });
    const facts = first.detailSlots[0]!;
    expect(facts.kind).toBe("facts");
    if (facts.kind === "facts") {
      expect(facts.rows).toContainEqual({
        label: "Daily spend (measured)",
        value: expect.stringContaining("since Monday (relay key only)"),
      });
    }
  });

  test("measures elapsed hours between samples, not calendar days", () => {
    // A sample at 23:00 and a run at 02:00 are three hours apart, but $1.50 of
    // spend would read as $1.50 a day (8.8 days left) if divided by a full day.
    const lateYesterday = { day: "2027-01-01", at: Date.parse("2027-01-01T23:00:00Z"), usage: 2341.76 };
    const ev = evaluateOpenRouterCredits(
      result(snapshot({ totalUsage: 2343.26 })),
      { period: TODAY, now: at(TODAY), previousSnapshot: { episode: null, samples: [lateYesterday] } },
    );
    // $1.50 in three hours is $12 a day: $16.74 left is about 1.4 days, not 8.8.
    expect(ev).toMatchObject({ verdict: "KILL", needsAction: true });
    expect(ev.cause).toContain("1.4 days left");
    expect(ev.cause).toContain("$12.00 a day over the last 3 hours");
    expect(ev.immediateAlerts).toHaveLength(1);
  });

  test("measures account-wide total_usage so spend by another key still counts", () => {
    // The relay key's own usage is flat, but another key on the same account
    // spent $7.43 overnight: the balance dropped and the burn must include it.
    const ev = evaluateOpenRouterCredits(
      result(snapshot({ totalUsage: 2343.26, usageWeekly: 0 })),
      { period: TODAY, now: at(TODAY), previousSnapshot: history(2343.26, TODAY) },
    );
    expect(ev).toMatchObject({ verdict: "KILL", needsAction: true });
    expect(ev.cause).toContain("2.3 days left");
    expect(ev.cause).toContain("$7.43 a day");
  });

  test("drops samples older than eight days before calculating burn", () => {
    // A sample from 31 days ago must not become the baseline: 30 days of failed
    // reads leave it in store, and averaging over a month hides a recent spend spike.
    const staleSample = { day: "2026-12-02", at: at("2026-12-02"), usage: 100 };
    const ev = evaluateOpenRouterCredits(
      result(snapshot({ totalCredits: 110, totalUsage: 106, usageWeekly: 6 })),
      { period: TODAY, now: at(TODAY), previousSnapshot: { episode: null, samples: [staleSample] } },
    );
    // The stale 31-day sample is dropped, so burn comes from the week-to-date
    // fallback ($6 over the 5.1 days since Monday = $1.18 a day) and $4 left is
    // ~3.4 days, not the ~20.7 days / PASS the 31-day average would have reported.
    expect(ev.verdict).not.toBe("PASS");
    expect(ev.cause).toContain("$1.18 a day over the 5.1 days since Monday (relay key only)");
    const kept = ev.snapshot as { samples: Array<{ day: string }> };
    expect(kept.samples.map((s) => s.day)).toEqual([TODAY]);
  });

  test("first-day recompute keeps the earlier history as the baseline", () => {
    // A first sampling day has no earlier period, so today's row is the only
    // history. The recompute must still measure the earlier reading.
    const ev = evaluateOpenRouterCredits(
      result(snapshot({ totalCredits: 110, totalUsage: 106, usageWeekly: 0 })),
      {
        period: TODAY,
        now: at(TODAY) + 60 * 60 * 1000,
        currentSnapshot: {
          episode: null,
          samples: [{ day: TODAY, at: at(TODAY), usage: 100 }],
        },
      },
    );
    expect(ev).toMatchObject({ verdict: "KILL", needsAction: true });
    expect(ev.cause).toContain("$144.00 a day over the last 1 hour");
  });

  test("ignores a zero-spend recompute minutes later when deciding whether to clear an episode", () => {
    const open = { eventKey: "openrouter_credit_low_2027-01-02", seenAt: at(TODAY) };
    const ev = evaluateOpenRouterCredits(
      result(snapshot({ totalUsage: 2343.26 })),
      {
        period: TODAY,
        now: at(TODAY) + 10 * 60 * 1000,
        currentSnapshot: {
          episode: open,
          samples: [{ day: TODAY, at: at(TODAY), usage: 2343.26 }],
        },
      },
    );
    expect(ev.snapshot).toMatchObject({ episode: { eventKey: open.eventKey } });
  });

  test("uses a recent spend spike instead of averaging it away over a quiet week", () => {
    // $1 a day for six days, then $20 in the last day, $30 left.
    const quiet = Array.from({ length: 6 }, (_, i) => {
      const day = addUtcDays(TODAY, -(7 - i));
      return { day, at: at(day), usage: 2200 + i };
    });
    const yesterday = { day: addUtcDays(TODAY, -1), at: at(addUtcDays(TODAY, -1)), usage: 2205 };
    const ev = evaluateOpenRouterCredits(
      result(snapshot({ totalCredits: 2255, totalUsage: 2225 })),
      { period: TODAY, now: at(TODAY), previousSnapshot: { episode: null, samples: [...quiet.slice(0, 5), yesterday] } },
    );
    // At $20 a day only 1.5 days remain, not the 8.1 days the window average gives.
    expect(ev).toMatchObject({ verdict: "KILL", needsAction: true });
    expect(ev.cause).toContain("1.5 days left");
    expect(ev.cause).toContain("$20.00 a day");
  });

  test("does not pass a nearly empty account whose spend has stopped", () => {
    // $0.50 left and flat samples: OpenRouter refuses calls with HTTP 402, so
    // total_usage stops rising. The readout must stay low, not PASS.
    const flat = Array.from({ length: 8 }, (_, i) => {
      const day = addUtcDays(TODAY, -(7 - i));
      return { day, at: at(day), usage: 2360, credits: 2360 };
    });
    const ev = evaluateOpenRouterCredits(
      result(snapshot({ totalCredits: 2360.5, totalUsage: 2360 })),
      { period: TODAY, now: at(TODAY), previousSnapshot: { episode: null, samples: flat } },
    );
    expect(ev).toMatchObject({ verdict: "KILL", needsAction: true });
    expect(ev.primaryValue).toContain("$0.50 left");
  });

  test("keeps an open low episode on flat samples unless credits rose", () => {
    // Spend has stopped (HTTP 402) with $2 left; the flat window must not clear
    // the open episode until total_credits rises.
    const open = { eventKey: "openrouter_credit_low_2027-01-01", seenAt: at("2027-01-01") };
    const flat = Array.from({ length: 7 }, (_, i) => {
      const day = addUtcDays(TODAY, -(7 - i));
      return { day, at: at(day), usage: 2358, credits: 2360 };
    });
    const stalled = evaluateOpenRouterCredits(
      result(snapshot({ totalCredits: 2360, totalUsage: 2358 })),
      { period: TODAY, now: at(TODAY), previousSnapshot: { episode: open, samples: flat } },
    );
    expect(stalled).toMatchObject({ verdict: "KILL", needsAction: true });
    expect(stalled.immediateAlerts[0]?.eventKey).toBe(open.eventKey);

    const toppedUp = evaluateOpenRouterCredits(
      result(snapshot({ totalCredits: 2460, totalUsage: 2358 })),
      { period: TODAY, now: at(TODAY), previousSnapshot: { episode: open, samples: flat } },
    );
    expect(toppedUp).toMatchObject({ verdict: "PASS", immediateAlerts: [] });
    expect(toppedUp.snapshot).toMatchObject({ episode: null });
  });

  test("retains top-up evidence across a same-day recompute until a full-day flat measurement", () => {
    // $100.50 credits, $100 usage: $0.50 left opens a low episode on 2027-01-04,
    // its only sample taken at 02:00 UTC.
    const open = evaluateOpenRouterCredits(
      result(snapshot({ totalCredits: 100.5, totalUsage: 100, usageWeekly: 0 })),
      { period: "2027-01-04", now: at("2027-01-04") },
    );
    expect(open).toMatchObject({ verdict: "KILL", needsAction: true });
    // Same-day recompute an hour later after a $100 top-up: the reading replaces
    // the only pre-top-up sample, and the one-hour span is too short to clear the episode.
    const recomputed = evaluateOpenRouterCredits(
      result(snapshot({ totalCredits: 200.5, totalUsage: 100, usageWeekly: 0 })),
      {
        period: "2027-01-04",
        now: at("2027-01-04") + 60 * 60 * 1000,
        previousSnapshot: open.snapshot,
        currentSnapshot: open.snapshot,
      },
    );
    expect(recomputed.snapshot).toMatchObject({ episode: { eventKey: open.immediateAlerts[0]?.eventKey } });
    // Two days later with no spend: the full-day flat measurement confirms
    // recovery because the top-up is still on record.
    const recovered = evaluateOpenRouterCredits(
      result(snapshot({ totalCredits: 200.5, totalUsage: 100, usageWeekly: 0 })),
      {
        period: "2027-01-06",
        now: at("2027-01-06"),
        previousSnapshot: recomputed.snapshot,
      },
    );
    expect(recovered).toMatchObject({ verdict: "PASS", immediateAlerts: [] });
    expect(recovered.snapshot).toMatchObject({ episode: null });
  });

  test("an insufficient top-up followed by flat spend does not clear the episode", () => {
    // 2027-01-04: $0.50 left opens the low episode.
    const open = evaluateOpenRouterCredits(
      result(snapshot({ totalCredits: 100.5, totalUsage: 100, usageWeekly: 0 })),
      { period: "2027-01-04", now: at("2027-01-04") },
    );
    expect(open).toMatchObject({ verdict: "KILL" });
    // 2027-01-05: a $100 top-up, spent almost at once down to $1. Still low, so
    // the episode records the latest credits level, not the pre-top-up one.
    const insufficient = evaluateOpenRouterCredits(
      result(snapshot({ totalCredits: 200.5, totalUsage: 199.5, usageWeekly: 0 })),
      { period: "2027-01-05", now: at("2027-01-05"), previousSnapshot: open.snapshot },
    );
    expect(insufficient).toMatchObject({ verdict: "KILL", needsAction: true });
    expect(insufficient.immediateAlerts[0]?.eventKey).toBe(open.immediateAlerts[0]?.eventKey);
    expect(insufficient.snapshot).toMatchObject({ episode: { creditsAtOpen: 200.5 } });
    // 2027-01-13: the spend has left the sample window, so the retained samples
    // are flat at $1 left; the already-spent top-up must not clear the episode.
    const flat = Array.from({ length: 7 }, (_, i) => {
      const day = addUtcDays("2027-01-13", -(7 - i));
      return { day, at: at(day), usage: 199.5, credits: 200.5 };
    });
    const stalled = evaluateOpenRouterCredits(
      result(snapshot({ totalCredits: 200.5, totalUsage: 199.5, usageWeekly: 0 })),
      {
        period: "2027-01-13",
        now: at("2027-01-13"),
        previousSnapshot: {
          episode: (insufficient.snapshot as { episode: unknown }).episode,
          samples: flat,
        },
      },
    );
    expect(stalled).toMatchObject({ verdict: "KILL", needsAction: true });
    expect(stalled.immediateAlerts[0]?.eventKey).toBe(open.immediateAlerts[0]?.eventKey);
    expect(stalled.snapshot).toMatchObject({ episode: { eventKey: open.immediateAlerts[0]?.eventKey } });
  });

  test("reports unknown runway, not a false PASS, when no span has been measured yet", () => {
    // Exactly Monday 00:00 UTC: zero elapsed time and no earlier sample.
    const first = evaluateOpenRouterCredits(result(snapshot({ usageWeekly: 0 })), {
      period: "2027-01-04",
      now: Date.parse("2027-01-04T00:00:00Z"),
    });
    expect(first).toMatchObject({ verdict: "INCONCLUSIVE", needsAction: false, immediateAlerts: [] });
    expect(first.cause).toBeUndefined();
    expect(first.primaryValue).toContain("spend unknown");
    expect(first.snapshot).toEqual({
      episode: null,
      samples: [{ day: "2027-01-04", at: Date.parse("2027-01-04T00:00:00Z"), usage: 2343.26, credits: 2360 }],
    });

    // A prior open episode is kept while runway is unknown instead of being cleared.
    const open = { eventKey: "openrouter_credit_low_2027-01-02", seenAt: at(TODAY) };
    const stillOpen = evaluateOpenRouterCredits(result(snapshot({ usageWeekly: 0 })), {
      period: "2027-01-04",
      now: Date.parse("2027-01-04T00:00:00Z"),
      previousSnapshot: { episode: open, samples: [] },
    });
    expect(stillOpen.snapshot).toMatchObject({ episode: { eventKey: open.eventKey } });
    expect(stillOpen.immediateAlerts).toEqual([]);
  });

  test("keeps spend samples across a broken run so the next day still measures burn", async () => {
    const low = await evaluate(snapshot());
    const broken = evaluateOpenRouterCredits(result(null), {
      period: "2027-01-03",
      now: at("2027-01-03"),
      previousSnapshot: low.snapshot,
    });
    expect(broken.snapshot).toMatchObject({
      episode: (low.snapshot as { episode: unknown }).episode,
    });
    const kept = broken.snapshot as { samples: Array<{ day: string; usage: number }> };
    expect(kept.samples.map((s) => s.day)).toEqual(["2027-01-01", "2027-01-02"]);
    expect(kept.samples[1]!.usage).toBe(2343.26);
    const next = await evaluate(snapshot({ totalUsage: 2350 }), broken.snapshot, "2027-01-03");
    expect(next.primaryValue).toContain("days");
    expect(next.verdict).toBe("KILL");
  });

  test("same-day recompute after a failed read keeps today's open episode", async () => {
    const low = await evaluate(snapshot());
    const recomputed = evaluateOpenRouterCredits(result(null), {
      period: TODAY,
      now: at(TODAY),
      previousSnapshot: history(2343.26, TODAY),
      // A same-day recompute has no earlier period for today; the stored row is today's episode.
      currentSnapshot: low.snapshot,
    });
    expect(recomputed.snapshot).toEqual(low.snapshot);
  });

  test("dispatcher preserves today's episode across a same-day recompute and sends no second alert", async () => {
    const t = convexTest(schema, modules);
    const ctx = {
      runQuery: (ref: unknown, args: Record<string, unknown>) => t.query(ref as never, args as never),
      runMutation: (ref: unknown, args: Record<string, unknown>) => t.mutation(ref as never, args as never),
    };
    const alerts: string[] = [];
    let fail = false;
    const sendEmail = async (_ctx: unknown, input: { subject: string }) => {
      // The daily digest also uses the [WM] [ALERT] prefix on a red day; only
      // the immediate low-credit email is counted here.
      if (input.subject.includes("OpenRouter credit under 3 days")) alerts.push(input.subject);
      return { sent: true as const, id: `re_${alerts.length}` };
    };
    const env = {
      RESEND_API_KEY: "re_test",
      OPENROUTER_API_KEY: "sk-or-relay",
      OPENROUTER_MANAGEMENT_API_KEY: "sk-or-mgmt",
    };
    const fetchFor = (usage: number) => async (url: string) => {
      if (fail) return new Response("forbidden", { status: 403 });
      return Response.json(
        url === OPENROUTER_CREDITS_URL
          ? { data: { total_credits: 2360, total_usage: usage } }
          : { data: { usage: usage, usage_weekly: 52.03, limit_remaining: 488.29, limit: 1000 } },
      );
    };
    const dispatch = (
      date: string,
      fetchImpl: (url: string) => Promise<Response>,
      forceMode?: "recompute",
    ) => runDailyReadoutDispatch(
      ctx,
      { date, ...(forceMode ? { forceMode } : {}) },
      { now: at(date), specs: [spec], env, fetchImpl, sendEmail },
    );

    await dispatch("2027-01-01", fetchFor(2335.83));
    await dispatch("2027-01-02", fetchFor(2343.26));
    expect(alerts).toHaveLength(1);

    // A same-day recompute whose read fails must keep today's open episode in the ledger.
    fail = true;
    await dispatch(TODAY, fetchFor(2343.26), "recompute");
    fail = false;
    await dispatch("2027-01-03", fetchFor(2350));
    expect(alerts).toHaveLength(1);
  });

  test("requests credits and the relay key separately, each with its own bearer", async () => {
    const calls: Array<{ url: string; auth: string }> = [];
    const res = await fetchOpenRouterCreditSnapshot({
      env: { OPENROUTER_API_KEY: "sk-or-relay", OPENROUTER_MANAGEMENT_API_KEY: "sk-or-mgmt" },
      fetchImpl: async (url, init) => {
        calls.push({ url, auth: String((init?.headers as Record<string, string> | undefined)?.Authorization) });
        return Response.json(
          url === OPENROUTER_CREDITS_URL
            ? { data: { total_credits: 2360, total_usage: 2343.26 } }
            : { data: { usage: 2343.26, usage_weekly: 52.03, limit_remaining: 488.29, limit: 1000 } },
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
        seen.push(`${url} ${String((init?.headers as Record<string, string> | undefined)?.Authorization)}`);
        return Response.json(
          url === OPENROUTER_CREDITS_URL
            ? { data: { total_credits: 10, total_usage: 1 } }
            : { data: { usage: 1, usage_weekly: 1, limit_remaining: null, limit: null } },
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
      now: at("2027-01-03"),
      previousSnapshot: low.snapshot,
    });
    expect(broken.immediateAlerts).toEqual([]);
    expect(broken.snapshot).toEqual(low.snapshot);
    const stillLow = await evaluate(snapshot({ totalUsage: 2360 }), broken.snapshot, "2027-01-04");
    expect(stillLow.immediateAlerts[0]?.eventKey).toBe(low.immediateAlerts[0]?.eventKey);
  });
});

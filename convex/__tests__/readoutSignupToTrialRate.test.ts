import { convexTest } from "convex-test";
import { describe, expect, test } from "vitest";
import { internal } from "../_generated/api";
import type { ClerkSignupsSnapshot } from "../readouts/adapters/clerk";
import { errorAdapterResult, okAdapterResult } from "../readouts/adapters/index";
import type { DigestTrialsWindowSummary } from "../readouts/ledger";
import {
  SIGNUP_TRIAL_LOW_RATE_PCT,
  SIGNUP_TRIAL_MIN_7D_SIGNUPS,
  SIGNUP_TRIAL_MIN_DAILY_SIGNUPS,
  evaluateSignupToTrialRate,
  resolveCompleteUtcWindow,
  signupToTrialRateSpec,
} from "../readouts/specs/signupToTrialRate";
import schema from "../schema";

const modules = import.meta.glob("../**/*.ts");
const DAY_MS = 24 * 60 * 60 * 1000;

function makeClerkOk(
  days: Array<{ day: string; newAccounts: number; isFullDay?: boolean }>,
) {
  const mapped = days.map((d) => {
    const startMs = Date.parse(`${d.day}T00:00:00Z`);
    return {
      day: d.day,
      startMs,
      endMs: startMs + DAY_MS,
      isFullDay: d.isFullDay ?? true,
      newAccounts: d.newAccounts,
    };
  });
  const totalAccounts = mapped.reduce((sum, d) => sum + d.newAccounts, 0);
  const fullDays = mapped.filter((d) => d.isFullDay);
  const snapshot: ClerkSignupsSnapshot = {
    windowStartMs: mapped[0]?.startMs ?? 0,
    windowEndMs: mapped[mapped.length - 1]?.endMs ?? 0,
    days: mapped,
    totalAccounts,
    fullDaysCount: fullDays.length,
    fullDaysAccounts: fullDays.reduce((sum, d) => sum + d.newAccounts, 0),
  };
  return okAdapterResult(
    "clerk",
    snapshot,
    { complete: true, partial: false, truncated: false, slicesRead: mapped.length, slicesTotal: mapped.length },
    { asOfMs: Date.parse("2026-12-08T02:00:00Z"), ageMs: 0, stale: false },
  );
}

function makeTrialsOk(
  days: Array<{ day: string; d0: number; s0: number; s1?: number; soft_wall?: number; settings: number }>,
  truncated = false,
) {
  const mapped = days.map((d) => {
    const s1 = d.s1 ?? 0;
    const softWall = d.soft_wall ?? 0;
    return {
      day: d.day,
      total: d.d0 + d.s0 + s1 + softWall + d.settings,
      bySource: { d0: d.d0, s0: d.s0, s1, soft_wall: softWall, settings: d.settings },
    };
  });
  const bySource = {
    d0: mapped.reduce((s, d) => s + d.bySource.d0, 0),
    s0: mapped.reduce((s, d) => s + d.bySource.s0, 0),
    s1: mapped.reduce((s, d) => s + d.bySource.s1, 0),
    soft_wall: mapped.reduce((s, d) => s + d.bySource.soft_wall, 0),
    settings: mapped.reduce((s, d) => s + d.bySource.settings, 0),
  };
  const summary: DigestTrialsWindowSummary = {
    windowStartMs: Date.parse("2026-12-01T00:00:00Z"),
    windowEndMs: Date.parse("2026-12-08T00:00:00Z"),
    totalTrials: bySource.d0 + bySource.s0 + bySource.s1 + bySource.soft_wall + bySource.settings,
    bySource,
    days: mapped,
    truncated,
  };
  return okAdapterResult(
    "convex-table",
    summary,
    { complete: !truncated, partial: truncated, truncated },
    { asOfMs: Date.parse("2026-12-08T02:00:00Z"), ageMs: 0, stale: false },
  );
}

describe("signup-to-trial-rate daily readout", () => {
  test("collectDigestTrialsDailyWindow aggregates trials by UTC day and source within [startMs, endMs)", async () => {
    const t = convexTest(schema, modules);
    const startMs = Date.parse("2026-12-06T00:00:00Z");
    const endMs = Date.parse("2026-12-08T00:00:00Z");

    await t.run(async (ctx) => {
      // Before window (excluded)
      await ctx.db.insert("digestTrials", {
        userId: "u_before",
        startedAt: startMs - 1,
        endsAt: startMs - 1 + 7 * DAY_MS,
        source: "d0",
      });
      // Exact start boundary (included in 2026-12-06)
      await ctx.db.insert("digestTrials", {
        userId: "u_d6_d0",
        startedAt: startMs,
        endsAt: startMs + 7 * DAY_MS,
        source: "d0",
      });
      await ctx.db.insert("digestTrials", {
        userId: "u_d6_s0",
        startedAt: startMs + 3_600_000,
        endsAt: startMs + 3_600_000 + 7 * DAY_MS,
        source: "s0",
      });
      // 2026-12-07 rows
      await ctx.db.insert("digestTrials", {
        userId: "u_d7_d0",
        startedAt: Date.parse("2026-12-07T10:00:00Z"),
        endsAt: Date.parse("2026-12-07T10:00:00Z") + 7 * DAY_MS,
        source: "d0",
      });
      await ctx.db.insert("digestTrials", {
        userId: "u_d7_s1",
        startedAt: Date.parse("2026-12-07T12:00:00Z"),
        endsAt: Date.parse("2026-12-07T12:00:00Z") + 7 * DAY_MS,
        source: "s1",
      });
      await ctx.db.insert("digestTrials", {
        userId: "u_d7_soft_wall",
        startedAt: Date.parse("2026-12-07T15:00:00Z"),
        endsAt: Date.parse("2026-12-07T15:00:00Z") + 7 * DAY_MS,
        source: "soft_wall",
      });
      await ctx.db.insert("digestTrials", {
        userId: "u_d7_settings",
        startedAt: Date.parse("2026-12-07T23:59:59Z"),
        endsAt: Date.parse("2026-12-07T23:59:59Z") + 7 * DAY_MS,
        source: "settings",
      });
      // Exact end boundary (excluded because [startMs, endMs) is half-open)
      await ctx.db.insert("digestTrials", {
        userId: "u_end",
        startedAt: endMs,
        endsAt: endMs + 7 * DAY_MS,
        source: "d0",
      });
    });

    const summary = await t.query(internal.readouts.ledger.collectDigestTrialsDailyWindow, {
      startMs,
      endMs,
    });

    expect(summary.truncated).toBe(false);
    expect(summary.totalTrials).toBe(6);
    expect(summary.bySource).toEqual({ d0: 2, s0: 1, s1: 1, soft_wall: 1, settings: 1 });
    expect(summary.days).toEqual([
      { day: "2026-12-06", total: 2, bySource: { d0: 1, s0: 1, s1: 0, soft_wall: 0, settings: 0 } },
      { day: "2026-12-07", total: 4, bySource: { d0: 1, s0: 0, s1: 1, soft_wall: 1, settings: 1 } },
    ]);
  });

  test("evaluates daily & 7-day trial/signup percentages, lifecycle-flow split (including S1), and per-day table", () => {
    const clerkRes = makeClerkOk([
      { day: "2026-12-06", newAccounts: 100 },
      { day: "2026-12-07", newAccounts: 80 },
    ]);
    const trialsRes = makeTrialsOk([
      { day: "2026-12-06", d0: 15, s0: 2, s1: 1, settings: 2 },
      { day: "2026-12-07", d0: 16, s0: 1, s1: 1, settings: 2 },
    ]);

    const ev = evaluateSignupToTrialRate(clerkRes, trialsRes, {
      period: "2026-12-08",
      now: Date.parse("2026-12-08T02:00:00Z"),
    });

    expect(ev.verdict).toBe("PASS");
    expect(ev.needsAction).toBe(false);
    expect(ev.primaryNumeric).toBeCloseTo(25.0, 5);
    expect(ev.primaryValue).toBe("25.0% (20/80) · 7d 22.2% (40/180)");

    const snap = ev.snapshot as Record<string, unknown>;
    expect(snap.latestDay).toBe("2026-12-07");
    expect(snap.latestRatePct).toBeCloseTo(25.0, 5);
    expect(snap.latestSignupFlowRatePct).toBeCloseTo(22.5, 5);
    expect(snap.rollingRatePct).toBeCloseTo((40 / 180) * 100, 5);
    expect(snap.rollingSignupFlowRatePct).toBeCloseTo((36 / 180) * 100, 5);

    const table = ev.detailSlots.find((s) => s.kind === "table");
    expect(table?.kind).toBe("table");
    if (table?.kind === "table") {
      expect(table.headers).toEqual([
        "Day",
        "Signups",
        "New trials",
        "Trial %",
        "Lifecycle-flow %",
        "D0 / S0 / S1 / Soft-wall / Settings",
      ]);
      expect(table.rows).toEqual([
        ["2026-12-06", "100", "20", "20.0%", "18.0%", "15 / 2 / 1 / 0 / 2"],
        ["2026-12-07", "80", "20", "25.0%", "22.5%", "16 / 1 / 1 / 0 / 2"],
      ]);
    }
  });

  test("handles zero signups without NaN/Infinity", () => {
    const clerkRes = makeClerkOk([{ day: "2026-12-07", newAccounts: 0 }]);
    const trialsRes = makeTrialsOk([]);

    const ev = evaluateSignupToTrialRate(clerkRes, trialsRes, {
      period: "2026-12-08",
      now: Date.parse("2026-12-08T02:00:00Z"),
    });

    expect(ev.verdict).toBe("INCONCLUSIVE");
    expect(ev.needsAction).toBe(false);
    expect(ev.primaryNumeric).toBeNull();
    expect(ev.primaryValue).toBe("n/a (0 signups)");
  });

  test("triggers amber guardrail when an active signup day has 0 trials", () => {
    const clerkRes = makeClerkOk([
      { day: "2026-12-06", newAccounts: 80 },
      { day: "2026-12-07", newAccounts: SIGNUP_TRIAL_MIN_DAILY_SIGNUPS },
    ]);
    const trialsRes = makeTrialsOk([{ day: "2026-12-06", d0: 20, s0: 0, settings: 0 }]);

    const ev = evaluateSignupToTrialRate(clerkRes, trialsRes, {
      period: "2026-12-08",
      now: Date.parse("2026-12-08T02:00:00Z"),
    });

    expect(ev.verdict).toBe("INCONCLUSIVE");
    expect(ev.needsAction).toBe(true);
    expect(ev.guardrails.find((g) => g.id === "zero_trials_on_signups")?.triggered).toBe(true);
    expect(ev.primaryNumeric).toBe(0);
    expect(ev.primaryValue).toContain("0.0% (0/20)");
  });

  test("triggers amber guardrail when 7-day conversion rate falls below floor at sufficient sample", () => {
    const clerkRes = makeClerkOk([
      { day: "2026-12-06", newAccounts: SIGNUP_TRIAL_MIN_7D_SIGNUPS },
      { day: "2026-12-07", newAccounts: 150 },
    ]);
    // 2 / 250 = 0.80% < SIGNUP_TRIAL_LOW_RATE_PCT (1.0%)
    const trialsRes = makeTrialsOk([
      { day: "2026-12-06", d0: 0, s0: 0, s1: 1, settings: 0 },
      { day: "2026-12-07", d0: 0, s0: 0, s1: 1, settings: 0 },
    ]);

    const ev = evaluateSignupToTrialRate(clerkRes, trialsRes, {
      period: "2026-12-08",
      now: Date.parse("2026-12-08T02:00:00Z"),
    });

    expect(ev.verdict).toBe("INCONCLUSIVE");
    expect(ev.needsAction).toBe(true);
    expect(ev.guardrails.find((g) => g.id === "low_conversion_rate")?.triggered).toBe(true);
    expect(ev.cause).toContain(`${SIGNUP_TRIAL_LOW_RATE_PCT.toFixed(1)}%`);
  });

  test("prioritizes truncated_scan and suppresses false conversion warnings when cap leaves latest day empty", () => {
    const clerkRes = makeClerkOk([
      { day: "2026-12-06", newAccounts: 100 },
      { day: "2026-12-07", newAccounts: 80 },
    ]);
    // Truncated scan keeps earliest rows (2026-12-06), leaving 2026-12-07 empty and rolling rate low.
    const trialsRes = makeTrialsOk([{ day: "2026-12-06", d0: 4, s0: 0, settings: 0 }], true);

    const ev = evaluateSignupToTrialRate(clerkRes, trialsRes, {
      period: "2026-12-08",
      now: Date.parse("2026-12-08T02:00:00Z"),
    });

    expect(ev.verdict).toBe("INCONCLUSIVE");
    expect(ev.needsAction).toBe(true);
    expect(ev.guardrails.find((g) => g.id === "truncated_scan")?.triggered).toBe(true);
    expect(ev.guardrails.find((g) => g.id === "zero_trials_on_signups")?.triggered).toBe(false);
    expect(ev.guardrails.find((g) => g.id === "low_conversion_rate")?.triggered).toBe(false);
    expect(ev.primaryNumeric).toBeNull();
    expect(ev.primaryValue).toContain(">=");
    expect(ev.primaryValue).toContain("[truncated]");
    expect(ev.vsPassKill).toContain("truncated lower bound");
    expect(ev.cause).toContain("bounded cap");
    expect(ev.nextAction).toContain("cap");
  });

  test("returns BROKEN naming the failed source when Clerk or Convex fails", () => {
    const clerkErr = errorAdapterResult<ClerkSignupsSnapshot>("clerk", {
      code: "http_502",
      status: 502,
      message: "clerk 502",
      retryable: true,
    });
    const trialsOk = makeTrialsOk([{ day: "2026-12-07", d0: 5, s0: 1, settings: 0 }]);

    const ev = evaluateSignupToTrialRate(clerkErr, trialsOk, {
      period: "2026-12-08",
      now: Date.parse("2026-12-08T02:00:00Z"),
    });

    expect(ev.verdict).toBe("BROKEN");
    expect(ev.needsAction).toBe(true);
    expect(ev.vsPassKill).toBe("BROKEN (clerk)");
    expect(ev.guardrails.find((g) => g.id === "clerk_source")?.triggered).toBe(true);
    expect(ev.guardrails.find((g) => g.id === "convex_trials")?.triggered).toBe(false);
  });

  test("spec evaluate queries exact 7 complete UTC days [D-7 .. D-1] from Clerk and Convex", async () => {
    const date = "2026-12-08";
    const now = Date.parse("2026-12-08T02:00:00Z");
    const { windowStartMs, windowEndMs } = resolveCompleteUtcWindow(date, now);
    expect(windowStartMs).toBe(Date.parse("2026-12-01T00:00:00Z"));
    expect(windowEndMs).toBe(Date.parse("2026-12-08T00:00:00Z"));

    const clerkUrls: string[] = [];
    const queryCalls: Array<Record<string, unknown>> = [];

    const ev = await signupToTrialRateSpec.evaluate({
      now,
      date,
      period: date,
      budgetMs: 60_000,
      env: { CLERK_SECRET_KEY: "sk_test_123" },
      fetchImpl: async (input) => {
        clerkUrls.push(input);
        return new Response(JSON.stringify({ total_count: 50 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
      runQuery: async (_ref, args) => {
        queryCalls.push(args);
        const summary: DigestTrialsWindowSummary = {
          windowStartMs,
          windowEndMs,
          totalTrials: 70,
          bySource: { d0: 56, s0: 7, s1: 0, soft_wall: 0, settings: 7 },
          days: [
            { day: "2026-12-01", total: 10, bySource: { d0: 8, s0: 1, s1: 0, soft_wall: 0, settings: 1 } },
            { day: "2026-12-02", total: 10, bySource: { d0: 8, s0: 1, s1: 0, soft_wall: 0, settings: 1 } },
            { day: "2026-12-03", total: 10, bySource: { d0: 8, s0: 1, s1: 0, soft_wall: 0, settings: 1 } },
            { day: "2026-12-04", total: 10, bySource: { d0: 8, s0: 1, s1: 0, soft_wall: 0, settings: 1 } },
            { day: "2026-12-05", total: 10, bySource: { d0: 8, s0: 1, s1: 0, soft_wall: 0, settings: 1 } },
            { day: "2026-12-06", total: 10, bySource: { d0: 8, s0: 1, s1: 0, soft_wall: 0, settings: 1 } },
            { day: "2026-12-07", total: 10, bySource: { d0: 8, s0: 1, s1: 0, soft_wall: 0, settings: 1 } },
          ],
          truncated: false,
        };
        return summary;
      },
    });

    expect(clerkUrls).toHaveLength(7);
    expect(queryCalls).toEqual([{ startMs: windowStartMs, endMs: windowEndMs }]);
    expect(ev.verdict).toBe("PASS");
    expect(ev.primaryNumeric).toBeCloseTo(20.0, 5);
    expect(ev.primaryValue).toContain("20.0% (10/50)");
  });
});

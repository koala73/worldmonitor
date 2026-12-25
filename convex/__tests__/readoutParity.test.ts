import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, test } from "vitest";
import {
  type CohortMetrics,
  type LifecycleExperimentReadout,
  type SignupWindowMetrics,
  computeReturnLift,
  emptyCohortMetrics,
  emptyStages,
} from "../lifecycle/readout";
import { errorAdapterResult, okAdapterResult } from "../readouts/adapters/index";
import type { PreclassifierSummary, ScoreLogRow } from "../readouts/adapters/redisShadow";
import { finalizeSpecEvaluation } from "../readouts/dispatch";
import { renderDailyDigestEmail } from "../readouts/renderDigest";
import {
  CURRENT_FEED_CAP,
  MAX_CAPTURE_GAP_MS,
  MAX_GOOGLE_GAP_MS,
  PRECLASSIFIER_WINDOW,
  RUN_OVERDUE_MS,
  alertPreclassifierLossSpec,
  dayStatus,
  evaluateAlertPreclassifierLoss,
  windowDays,
} from "../readouts/specs/alertPreclassifierLoss";
import {
  STALE_DELIVERY_MS,
  evaluateAlertQuality,
  snapshotOf,
  summarizeAlertQuality,
} from "../readouts/specs/alertQuality";
import { evaluateLifecycleReadout } from "../readouts/specs/lifecycleExperiment";
import { READOUT_SPECS, toSpecMetadata, validateSpecRegistry } from "../readouts/specs/registry";
import {
  ANSWER_PAGE_QUESTION_IDS,
  evaluateSeoAnswerPages,
} from "../readouts/specs/seoAnswerPages";
import {
  ESCAPE_BASELINE,
  ESCAPE_EXPERIMENT_END_MS,
  ESCAPE_EXPERIMENT_START_MS,
  computeAccountRise,
  evaluateSignUpEscape,
} from "../readouts/specs/signUpEscape";
import type { DigestRenderedData, ReadoutSpecDefinition } from "../readouts/types";

const golden = JSON.parse(
  readFileSync(resolve(import.meta.dirname, "./fixtures/readoutGolden/golden.json"), "utf8"),
);

const DAY_MS = 24 * 60 * 60 * 1000;

function makeCleanPreclassifierDay(day: string, overrides: Partial<PreclassifierSummary> = {}): PreclassifierSummary {
  return {
    v: 1,
    day,
    generatedAt: Date.parse(`${day}T12:15:00Z`) + 2 * DAY_MS,
    referenceStories: { alertable: 150, all: 190 },
    lost: { stories: 3, critical: 0, high: 1 },
    notAlertableLost: 4,
    gates: { feed_cap: 3 },
    notAlertGates: { feed_cap: 4 },
    lostCritical: [],
    fuzzyCritical: 0,
    classifier: { llm: true, ready: true, verdicts: 3, wanted: 3, fallbacks: 0 },
    settled: true,
    coverage: {
      runs: 48,
      largestGapMs: 30 * 60_000,
      partial: false,
      googleRuns: 48,
      googleLargestGapMs: 30 * 60_000,
      feedFailures: 0,
    },
    capNeed: [],
    ...overrides,
  };
}

describe("golden parity across all five ported readouts + extensibility", () => {
  test("lifecycle-experiment compares treatment with holdout inside each sign-up window and flags the pooled headline", () => {
    const cohort = (windows: Array<Partial<SignupWindowMetrics>>): CohortMetrics => {
      const metrics = emptyCohortMetrics();
      windows.forEach((w, idx) => {
        Object.assign(metrics.signupWindows[idx]!, w);
        for (const key of Object.keys(w) as Array<keyof SignupWindowMetrics>) metrics[key] += w[key]!;
      });
      return metrics;
    };
    const treatment = cohort([
      {
        enrolled: 1000,
        d0Shown: 740,
        followedCountry: 140,
        trialStarted: 80,
        paid: 30,
        paidWithoutTrial: 26,
        paidWithTrial: 4,
        matureDay2: 1000,
        returnedDay2: 400,
        matureDay8: 500,
        returnedDay8: 200,
      },
      { enrolled: 260, d0Shown: 230, trialStarted: 40, matureDay2: 260, returnedDay2: 78 },
      { enrolled: 420, matureDay2: 60, returnedDay2: 20 },
    ]);
    const holdout = cohort([
      {
        enrolled: 250,
        followedCountry: 10,
        paid: 8,
        paidWithoutTrial: 8,
        matureDay2: 250,
        returnedDay2: 75,
        matureDay8: 125,
        returnedDay8: 40,
      },
      { enrolled: 65, matureDay2: 65, returnedDay2: 20 },
      { enrolled: 105, matureDay2: 19, returnedDay2: 9 }, // one account short of a return read
    ]);
    const now = Date.parse("2026-12-17T02:00:00Z");
    const lift = (mature: "matureDay2" | "matureDay8", returned: "returnedDay2" | "returnedDay8") =>
      computeReturnLift(
        { returned: treatment[returned], mature: treatment[mature] },
        { returned: holdout[returned], mature: holdout[mature] },
      );
    const readout: LifecycleExperimentReadout = {
      generatedAt: now,
      cutoffMs: 0,
      enabled: true,
      truncated: false,
      treatmentTruncated: false,
      holdoutTruncated: false,
      treatment,
      holdout,
      stages: emptyStages(),
      topSkipReasons: [],
      day8ReturnComparison: lift("matureDay8", "returnedDay8"),
      day2ReturnComparison: lift("matureDay2", "returnedDay2"),
    };
    Object.assign(treatment.firstDay[0]!, {
      signupUnknown: 7, mature: 900, enrolledAfterDayOne: 9, checkout: 30, shownBeforeCheckout: 6, paid: 18, monthly: 12,
      initiated: 45, attempted: 27, allPlansMinor: { USD: 54000, EUR: 9000 },
      monthlyMinor: { USD: 36000, EUR: 9000 },
    });
    Object.assign(holdout.firstDay[0]!, {
      mature: 240, initiated: 3, attempted: 2, paid: 2, monthly: 1, allPlansAmountUnknown: 1, monthlyMinor: { USD: 2400 },
    });
    const ev = evaluateLifecycleReadout(okAdapterResult("convex-table", readout), { period: "2026-12-17", now });

    const tables = ev.detailSlots.flatMap((s) =>
      s.kind === "table" && s.title.startsWith("Sign-up window") ? [s] : [],
    );
    expect(tables.map((s) => s.title)).toEqual([
      "Sign-up window 1 (#11606): Day-0 screen about 46 s after signup, with trial",
      "Sign-up window 2 (#12390): Day-0 screen seconds after signup, with trial",
      "Sign-up window 3 (#12506): no Day-0 screen, trial offered in the S1 email at 48 h",
    ]);
    expect(tables[0]!.headers).toEqual(["Signed up in this window", "Treatment", "Holdout"]);
    expect(tables[0]!.rows).toEqual([
      ["Enrolled", "1,000", "250"],
      ["Excluded from 24h · signup time unknown", "7", "0"],
      ["Included · enrolled at least 24h after signup", "9/900 (1.00%)", "0/240 (0.00%)"],
      ["24h checkout initiated · server", "45/900 (5.00%)", "3/240 (1.25%)"],
      ["24h hosted checkout", "30/900 (3.33%)", "0/240 (0.00%)"],
      ["  ↳ D0 recorded before checkout", "6/30 (20.0%)", "0/0 (n/a)"],
      ["24h payment attempted", "27/900 (3.00%)", "2/240 (0.83%)"],
      ["24h first paid · all plans", "18/900 (2.00%)", "2/240 (0.83%)"],
      ["24h first paid · monthly Pro", "12/900 (1.33%)", "1/240 (0.42%)"],
      ["24h all-plan receipts / signup", "EUR 0.100 + USD 0.600", "incomplete"],
      ["24h monthly Pro receipts / signup", "EUR 0.100 + USD 0.400", "USD 0.100"],
      ["D0 shown", "740 (74.0%)", "0 (0.0%)"],
      ["Followed country", "140 (14.0%)", "10 (4.0%)"],
      ["Started trial", "80 (8.0%)", "0 (0.0%)"],
      ["Active paid", "30 (3.0%)", "8 (3.2%)"],
      ["  ↳ Paid direct (no trial)", "26/920 (2.8%)", "8/250 (3.2%)"],
      ["  ↳ Started trial → paid", "4/80 (5.0%)", "0/0 (n/a)"],
      ["Day 2+ return", "400/1,000 (40.0%)", "75/250 (30.0%)"],
      ["Day 8+ return", "200/500 (40.0%)", "40/125 (32.0%)"],
    ]);
    expect(tables.map((s) => s.note)).toEqual([
      "Signed up 2026-12-04 21:45 to 2026-12-12 09:43 UTC. Day 2+ return: +10.0 pp, p=0.004. Day 8+ return: +8.0 pp, p=0.100.",
      "Signed up 2026-12-12 09:43 to 2026-12-14 07:24 UTC. Day 2+ return: -0.8 pp, p=0.904. Day 8+ return: too early (n=0 vs 0, need 20 per arm).",
      "Signed up 2026-12-14 07:24 to 2026-12-17 08:27 UTC. Day 2+ return: too early (n=60 vs 19, need 20 per arm). Day 8+ return: too early (n=0 vs 0, need 20 per arm).",
    ]);

    // The headline still reads the pooled cohorts, and says so.
    const headline = ev.detailSlots.find((s) => s.kind === "facts" && s.title === "Return lift comparison");
    expect(headline?.kind === "facts" ? headline.note : "").toContain("pools 3 different treatments");
    expect(ev.primaryValue).toBe("+8.0 pp (p=0.100)");
    expect(ev.needsAction).toBe(false);
    // The before/after table read #12506 switching the screen off as #12390 failing.
    expect(JSON.stringify(ev.detailSlots)).not.toContain("never shown");

    // With every account in one window there is nothing pooled to warn about.
    const single = evaluateLifecycleReadout(
      okAdapterResult("convex-table", { ...readout, treatment: cohort([{ enrolled: 10 }]), holdout: cohort([]) }),
      { period: "2026-12-17", now },
    );
    expect(JSON.stringify(single.detailSlots)).not.toContain("different treatments");
  });

  test("lifecycle-experiment cohort funnel splits Started trial -> Active paid vs Paid direct (no trial) and S1 sources", () => {
    const treatment = {
      ...emptyCohortMetrics(),
      enrolled: 1302,
      verified: 1302,
      d0Shown: 980,
      followedCountry: 178,
      trialStarted: 105,
      trialExpired: 6,
      trialSourceD0: 77,
      trialSourceS0: 18,
      trialSourceS1: 3,
      trialSourceSoftWall: 4,
      trialSourceSettings: 3,
      paid: 31,
      paidWithoutTrial: 27,
      paidWithTrial: 4,
      paidWithTrialWithin2h: 4,
      paidWithTrialBeforeExpiry: 0,
      paidAfterTrialExpired: 0,
    };
    const holdout = {
      ...emptyCohortMetrics(),
      enrolled: 314,
      verified: 314,
      followedCountry: 12,
      paid: 10,
      paidWithoutTrial: 10,
    };
    const readout: LifecycleExperimentReadout = {
      generatedAt: Date.parse("2026-12-14T02:00:00Z"),
      cutoffMs: Date.parse("2026-12-04T21:45:00Z"),
      enabled: true,
      truncated: false,
      treatmentTruncated: false,
      holdoutTruncated: false,
      treatment,
      holdout,
      stages: emptyStages(),
      topSkipReasons: [],
      day8ReturnComparison: computeReturnLift({ returned: 4, mature: 100 }, { returned: 1, mature: 22 }),
      day2ReturnComparison: computeReturnLift({ returned: 287, mature: 910 }, { returned: 69, mature: 226 }),
    };

    const ev = evaluateLifecycleReadout(okAdapterResult("convex-table", readout), {
      period: "2026-12-14",
      now: Date.parse("2026-12-14T02:00:00Z"),
    });

    const funnel = ev.detailSlots.find(
      (s) => s.kind === "table" && s.title === "Cohort funnel (80/20 split)",
    );
    expect(funnel?.kind).toBe("table");
    if (funnel?.kind === "table") {
      expect(funnel.rows).toContainEqual(["Active paid", "31 (2.4%)", "10 (3.2%)"]);
      expect(funnel.rows).toContainEqual(["  ↳ Paid direct (no trial)", "27/1,197 (2.3%)", "10/314 (3.2%)"]);
      expect(funnel.rows).toContainEqual(["  ↳ Started trial → paid", "4/105 (3.8%)", "0/0 (n/a)"]);
      expect(funnel.rows).toContainEqual(["  ↳ Trial → paid [0, 2h)", "4/105 (3.8%)", "0/0 (n/a)"]);
      expect(funnel.rows).toContainEqual(["  ↳ Trial → paid [2h, expiry)", "0/105 (0.0%)", "0/0 (n/a)"]);
      expect(funnel.rows).toContainEqual(["  ↳ Expired trial → paid (>= expiry)", "0/6 (0.0%)", "0/0 (n/a)"]);
    }

    const sources = ev.detailSlots.find(
      (s) => s.kind === "facts" && s.title === "D0 activation screen & trial sources (treatment)",
    );
    expect(sources?.kind).toBe("facts");
    if (sources?.kind === "facts") {
      const srcRow = sources.rows.find((r) => r.label === "Trial sources");
      expect(srcRow?.value).toBe("D0 77 · S0 18 · S1 3 · Soft-wall 4 · Settings 3");
    }

    // Payment-history truncation (`paymentTimingTruncated: true`, `truncated: false`) does NOT block PASS/KILL return-lift verdict
    const paymentTruncReadout: LifecycleExperimentReadout = {
      ...readout,
      truncated: false,
      paymentTimingTruncated: true,
      treatment: {
        ...treatment,
        matureDay8: 200,
        returnedDay8: 80,
        paidTimingUnclassified: 1,
      },
      holdout: {
        ...holdout,
        matureDay8: 50,
        returnedDay8: 10,
      },
      day8ReturnComparison: computeReturnLift({ returned: 80, mature: 200 }, { returned: 10, mature: 50 }),
    };
    const paymentTruncEv = evaluateLifecycleReadout(
      okAdapterResult("convex-table", paymentTruncReadout),
      { period: "2026-W52", now: Date.parse("2026-12-21T14:35:00Z") },
    );
    expect(paymentTruncEv.verdict).toBe("PASS");
    const caveatSlot = paymentTruncEv.detailSlots.find(
      (s) => s.kind === "alert_card" && s.label === "Experiment caveats",
    );
    expect(caveatSlot?.kind).toBe("alert_card");
    if (caveatSlot?.kind === "alert_card") {
      expect(caveatSlot.lines.join(" ")).toContain("Payment event history cap reached for 1 account(s)");
      expect(caveatSlot.lines.join(" ")).not.toContain("Pagination cap reached; counts below are lower bounds.");
    }
    const paymentTruncFunnel = paymentTruncEv.detailSlots.find(
      (s) => s.kind === "table" && s.title === "Cohort funnel (80/20 split)",
    );
    if (paymentTruncFunnel?.kind === "table") {
      expect(paymentTruncFunnel.rows).toContainEqual([
        "  ↳ Trial → paid (timing unclassified)",
        "1/105 (1.0%)",
        "0/0 (n/a)",
      ]);
    }
  });

  test("#11616 lifecycle-experiment parity: mature lift, early sample, wind-down, and holdout-leak immediate alert", () => {
    const buildReadout = (opts: {
      tMature: number;
      tRet: number;
      hMature: number;
      hRet: number;
      holdoutLeak?: number;
      enabled?: boolean;
    }): LifecycleExperimentReadout => {
      const treatment = {
        ...emptyCohortMetrics(),
        enrolled: opts.tMature + 10,
        matureDay8: opts.tMature,
        returnedDay8: opts.tRet,
        matureDay2: opts.tMature,
        returnedDay2: opts.tRet,
      };
      const holdout = {
        ...emptyCohortMetrics(),
        enrolled: opts.hMature + 5,
        matureDay8: opts.hMature,
        returnedDay8: opts.hRet,
        matureDay2: opts.hMature,
        returnedDay2: opts.hRet,
        holdoutLeakSent: opts.holdoutLeak ?? 0,
        holdoutLeakLatestAt: opts.holdoutLeak ? Date.parse("2026-12-20T09:00:00Z") : 0,
      };
      return {
        generatedAt: Date.parse("2026-12-21T14:35:00Z"),
        cutoffMs: Date.parse("2026-12-04T21:45:00Z"),
        enabled: opts.enabled ?? true,
        truncated: false,
        treatmentTruncated: false,
        holdoutTruncated: false,
        treatment,
        holdout,
        stages: emptyStages(),
        topSkipReasons: [],
        day8ReturnComparison: computeReturnLift(
          { returned: opts.tRet, mature: opts.tMature },
          { returned: opts.hRet, mature: opts.hMature },
        ),
        day2ReturnComparison: computeReturnLift(
          { returned: opts.tRet, mature: opts.tMature },
          { returned: opts.hRet, mature: opts.hMature },
        ),
      };
    };

    // Early sample (<20/arm) -> INCONCLUSIVE, running, needsAction false
    const early = evaluateLifecycleReadout(
      okAdapterResult("convex-table", buildReadout({ tMature: 15, tRet: 6, hMature: 10, hRet: 2 })),
      { period: "2026-W52", now: Date.parse("2026-12-21T14:35:00Z") },
    );
    expect(early.verdict).toBe("INCONCLUSIVE");
    expect(early.needsAction).toBe(false);
    expect(early.immediateAlerts).toHaveLength(0);

    // Significant positive lift (>=20/arm, +20 pp, p<0.01) -> PASS, needsAction true
    const pass = evaluateLifecycleReadout(
      okAdapterResult("convex-table", buildReadout({ tMature: 200, tRet: 80, hMature: 50, hRet: 10 })),
      { period: "2026-W52", now: Date.parse("2026-12-21T14:35:00Z") },
    );
    expect(pass.verdict).toBe("PASS");
    expect(pass.needsAction).toBe(true);
    expect(pass.primaryNumeric).toBeCloseTo(20, 4);

    // Holdout leak -> BROKEN + immediate red alert even during wind-down
    const degraded = buildReadout({ tMature: 200, tRet: 80, hMature: 50, hRet: 10, holdoutLeak: 2, enabled: false });
    degraded.firstDayUnavailable = true;
    degraded.treatment.signupWindows[0]!.enrolled = 210;
    const leak = evaluateLifecycleReadout(
      okAdapterResult("convex-table", degraded),
      { period: "2026-W52", now: Date.parse("2026-12-21T14:35:00Z") },
    );
    expect(leak.verdict).toBe("BROKEN");
    expect(JSON.stringify(leak.detailSlots)).toContain("First-day data unavailable");
    expect(JSON.stringify(leak.detailSlots)).not.toContain("24h hosted checkout");
    expect(leak.immediateAlerts).toHaveLength(1);
    expect(leak.immediateAlerts[0]?.eventKey).toBe(`holdout_leak_${Date.parse("2026-12-20T09:00:00Z")}`);

    // Active truncated scan must NEVER recommend rollout or retire as final (even with strong lift)
    const truncatedActive = evaluateLifecycleReadout(
      okAdapterResult("convex-table", {
        ...buildReadout({ tMature: 200, tRet: 80, hMature: 50, hRet: 10, enabled: true }),
        truncated: true,
        treatmentTruncated: true,
      }),
      {
        period: "2026-W52",
        now: Date.parse("2026-12-21T14:35:00Z"),
        latestEnrolledAt: Date.parse("2026-12-10T00:00:00Z"),
      },
    );
    expect(truncatedActive.verdict).toBe("INCONCLUSIVE");
    expect(truncatedActive.phase).toBe("running");

    // Wind-down final truncated scan emits a final INCONCLUSIVE readout (never PASS/KILL rollout)
    // so the experiment never vanishes silently at the 37d grace cutoff
    const truncatedWindDown = evaluateLifecycleReadout(
      okAdapterResult("convex-table", {
        ...buildReadout({ tMature: 200, tRet: 80, hMature: 50, hRet: 10, enabled: false }),
        truncated: true,
        treatmentTruncated: true,
      }),
      {
        period: "2026-W52",
        now: Date.parse("2026-12-21T14:35:00Z"),
        latestEnrolledAt: Date.parse("2026-11-01T00:00:00Z"),
      },
    );
    expect(truncatedWindDown.verdict).toBe("INCONCLUSIVE");
    expect(truncatedWindDown.phase).toBe("final");
    expect(truncatedWindDown.needsAction).toBe(true);
    expect(truncatedWindDown.nextAction).toContain("manual full-cohort check");
  });

  test("#11622 sign-up-escape parity: +4.94% kill boundary vs +15.0% pass boundary and source failure -> BROKEN", () => {
    // Verify exact frozen baseline and 4.94% (<5% kill) vs 15.0% (>=15% pass)
    expect(ESCAPE_BASELINE.accounts).toBe(golden.signUpEscape.baselineAccounts);
    const killRise = computeAccountRise(
      golden.signUpEscape.killCaseFullDayAccounts,
      golden.signUpEscape.killCaseFullDays * DAY_MS,
    )!;
    expect(killRise.risePct).toBeCloseTo(4.951, 2);
    expect(killRise.band).toBe("below_kill");

    const passRise = computeAccountRise(
      golden.signUpEscape.passCaseFullDayAccounts,
      golden.signUpEscape.passCaseFullDays * DAY_MS,
    )!;
    expect(passRise.risePct).toBeGreaterThanOrEqual(15.0);
    expect(passRise.band).toBe("at_or_above_pass");

    const umamiOk = okAdapterResult("umami", {
      windowStartMs: ESCAPE_EXPERIMENT_START_MS,
      windowEndMs: ESCAPE_EXPERIMENT_END_MS,
      days: [],
      totals: {
        "sign-up-escape-shown": 400,
        "sign-up-escape-clicked": 100,
        "sign-up-escape-completed": 60,
      },
      totalsBySurface: {
        "sign-up-escape-shown": { dashboard: 300, proPage: 100 },
        "sign-up-escape-clicked": { dashboard: 75, proPage: 25 },
        "sign-up-escape-completed": { dashboard: 45, proPage: 15 },
      },
    });
    const clerkPass = okAdapterResult("clerk", {
      windowStartMs: ESCAPE_EXPERIMENT_START_MS,
      windowEndMs: ESCAPE_EXPERIMENT_END_MS,
      days: [],
      totalAccounts: 1700,
      fullDaysCount: 13,
      fullDaysAccounts: 1560, // 120/d vs 102.714/d = +16.8%
    });

    const finalPass = evaluateSignUpEscape(umamiOk, clerkPass, {
      period: "2026-W51",
      now: ESCAPE_EXPERIMENT_END_MS + 1000,
    });
    expect(finalPass.verdict).toBe("PASS");
    expect(finalPass.phase).toBe("final");
    expect(finalPass.needsAction).toBe(true);
    expect(finalPass.nextAction).toContain("#11510");

    // Mid-window (day 3 of 14) MUST stay INCONCLUSIVE (running) whether above pass or below kill
    const midWindowPass = evaluateSignUpEscape(umamiOk, clerkPass, {
      period: "2026-W49",
      now: Date.parse("2026-12-02T09:48:00Z"),
    });
    expect(midWindowPass.verdict).toBe("INCONCLUSIVE");
    expect(midWindowPass.phase).toBe("running");
    expect(midWindowPass.needsAction).toBe(false);
    const clerkBelowKill = okAdapterResult("clerk", {
      windowStartMs: ESCAPE_EXPERIMENT_START_MS,
      windowEndMs: Date.parse("2026-12-02T09:48:00Z"),
      days: [],
      totalAccounts: 200,
      fullDaysCount: 1,
      fullDaysAccounts: 90, // 90/d vs 102.7/d = -12.4% (below +5% kill line)
    });
    const midWindowLow = evaluateSignUpEscape(umamiOk, clerkBelowKill, {
      period: "2026-W49",
      now: Date.parse("2026-12-02T09:48:00Z"),
    });
    expect(midWindowLow.verdict).toBe("INCONCLUSIVE");
    expect(midWindowLow.phase).toBe("running");
    expect(midWindowLow.needsAction).toBe(false);

    // Umami 524 error -> BROKEN (NEVER PASS) naming umami
    const umami524 = errorAdapterResult("umami", {
      code: "http_524",
      status: 524,
      message: "umami metrics (2026-12-05) returned HTTP 524",
      retryable: true,
    });
    const broken = evaluateSignUpEscape(umami524 as never, clerkPass, {
      period: "2026-W51",
      now: ESCAPE_EXPERIMENT_END_MS + 1000,
    });
    expect(broken.verdict).toBe("BROKEN");
    expect(broken.phase).toBe("running");
    expect(broken.cause).toContain("umami");
    expect(broken.cause).toContain("524");
  });

  test("#11623 alert-quality parity: freshness p50/p90/max, future skew, healthy ongoing monitor, empty-log & stale immediate alerts", () => {
    const rows = golden.alertQuality.rows as ScoreLogRow[];
    const summary = summarizeAlertQuality(rows, {
      generatedAt: golden.alertQuality.windowEndMs,
      windowStart: golden.alertQuality.windowStartMs,
      windowEnd: golden.alertQuality.windowEndMs,
      truncated: false,
      malformedRows: 0,
    });
    expect(summary.stats.dequeued).toBe(3);
    expect(summary.stats.critical).toBe(1);
    expect(summary.stats.deliveredAlerts).toBe(3);
    expect(summary.stats.deliveries).toBe(22);
    expect(summary.stats.lateDelivered).toBe(1);
    expect(summary.stats.staleDelivered).toBe(0);
    expect(summary.stats.futureDated).toBe(1);
    expect(summary.stats.ageMeasured).toBe(2);
    expect(summary.stats.ageP50Ms).toBe(3600_000);
    expect(summary.stats.ageP90Ms).toBe(3 * 3600_000);

    // Healthy ongoing week -> PASS, phase: running, needsAction: false
    const healthy = evaluateAlertQuality(
      okAdapterResult("redis-shadow", {
        windowStartMs: golden.alertQuality.windowStartMs,
        windowEndMs: golden.alertQuality.windowEndMs,
        rows,
        truncated: false,
        malformedRows: 0,
      }),
      {
        period: "2026-W50",
        now: golden.alertQuality.windowEndMs,
        previousSnapshot: snapshotOf(summary.stats, false),
      },
    );
    expect(healthy.verdict).toBe("PASS");
    expect(healthy.phase).toBe("running");
    expect(healthy.needsAction).toBe(false);
    expect(healthy.immediateAlerts).toHaveLength(0);

    // Empty score log -> BROKEN + immediate red alert
    const empty = evaluateAlertQuality(
      okAdapterResult("redis-shadow", {
        windowStartMs: golden.alertQuality.windowStartMs,
        windowEndMs: golden.alertQuality.windowEndMs,
        rows: [],
        truncated: false,
        malformedRows: 0,
      }),
      { period: "2026-W50", now: golden.alertQuality.windowEndMs },
    );
    expect(empty.verdict).toBe("BROKEN");
    expect(empty.immediateAlerts[0]?.eventKey).toBe("empty_score_log");

    // Stale >6h delivery -> KILL + immediate red alert
    const staleRow: ScoreLogRow = {
      ...rows[0]!,
      publishedAt: rows[0]!.ts - STALE_DELIVERY_MS - 60_000,
    };
    const stale = evaluateAlertQuality(
      okAdapterResult("redis-shadow", {
        windowStartMs: golden.alertQuality.windowStartMs,
        windowEndMs: golden.alertQuality.windowEndMs,
        rows: [staleRow],
        truncated: false,
        malformedRows: 0,
      }),
      { period: "2026-W50", now: golden.alertQuality.windowEndMs },
    );
    expect(stale.verdict).toBe("KILL");
    expect(stale.immediateAlerts[0]?.eventKey).toBe("stale_deliveries");
  });

  test("#12383 alert-preclassifier-loss live window restarts at 2026-12-15, the first full day after the Google retry fix", async () => {
    expect(PRECLASSIFIER_WINDOW).toEqual({ start: "2026-12-15", days: 7 });
    const days = windowDays();
    expect(days).toEqual([
      "2026-12-15",
      "2026-12-16",
      "2026-12-17",
      "2026-12-18",
      "2026-12-19",
      "2026-12-20",
      "2026-12-21",
    ]);
    expect(alertPreclassifierLossSpec.window).toEqual({
      kind: "fixed",
      startMs: Date.parse("2026-12-15T00:00:00Z"),
      endMs: Date.parse("2026-12-22T00:00:00Z"),
      days: 7,
    });

    // Runs the spec the way dispatch does: evaluate, then finalizeSpecEvaluation,
    // which holds a mid-window PASS at INCONCLUSIVE until the window ends.
    const delivered = async (now: number, date: string, cleanDays: string[]) => {
      const requestBodies: string[] = [];
      const raw = await alertPreclassifierLossSpec.evaluate({
        now,
        date,
        period: date,
        budgetMs: 30_000,
        env: { UPSTASH_REDIS_REST_URL: "https://redis.test", UPSTASH_REDIS_REST_TOKEN: "rtok" },
        fetchImpl: async (_url, init) => {
          requestBodies.push(String(init?.body));
          const summaries = days.map((d) => cleanDays.includes(d) ? JSON.stringify(makeCleanPreclassifierDay(d)) : null);
          const legacy = days.map(() => null as string | null);
          // A legacy rerun cannot replace v2. Still read days predating v2.
          if (summaries[0]) legacy[0] = JSON.stringify(makeCleanPreclassifierDay(days[0]!, { settled: false }));
          if (summaries[1]) {
            legacy[1] = summaries[1];
            summaries[1] = null;
          }
          return new Response(
            JSON.stringify([{ result: summaries }, { result: days.map(() => null) }, { result: legacy }]),
            { status: 200 },
          );
        },
      });
      const [summaryMget] = JSON.parse(requestBodies[0]!) as string[][];
      expect(summaryMget?.slice(1).map((key) => key.slice(-10))).toEqual(days);
      return { raw, shown: finalizeSpecEvaluation(alertPreclassifierLossSpec, raw, now) };
    };

    // The 2026-12-14 and 2026-12-15 digests come before any day of the window
    // has settled: waiting, with nothing to act on.
    for (const date of ["2026-12-14", "2026-12-15"]) {
      const waiting = await delivered(Date.parse(`${date}T02:00:00Z`), date, []);
      expect(waiting.shown.verdict).toBe("INCONCLUSIVE");
      expect(waiting.shown.phase).toBe("running");
      expect(waiting.shown.needsAction).toBe(false);
      expect(waiting.shown.guardrails.filter((g) => g.triggered)).toEqual([]);
    }

    // The 2026-12-17 12:15 UTC audit settles 2026-12-15. A clean day 1 is a raw
    // PASS, and the digest shows INCONCLUSIVE until the window ends.
    const dayOne = await delivered(Date.parse("2026-12-17T14:35:00Z"), "2026-12-17", ["2026-12-15"]);
    expect(dayOne.raw.verdict).toBe("PASS");
    expect(dayOne.shown.verdict).toBe("INCONCLUSIVE");
    expect(dayOne.shown.phase).toBe("running");
    expect(dayOne.shown.needsAction).toBe(false);
    expect(dayOne.shown.windowProgress).toBe("day 1 of 7 audited");
    const dayTwo = await delivered(Date.parse("2026-12-18T14:35:00Z"), "2026-12-18", days.slice(0, 2));
    expect(dayTwo.raw.verdict).toBe("PASS");
    expect(dayTwo.shown.windowProgress).toBe("day 2 of 7 audited");
  });

  test("#11625 alert-preclassifier-loss parity: gap boundaries, failure sentinel -> BROKEN, Days 1-6 KILL stays running then Day 7 final, 7/7 clean -> close #11492", () => {
    expect(CURRENT_FEED_CAP).toBe(5);
    // Scenarios below are pinned to the original Dec 6-12 window, not the live one.
    const FIXTURE_WINDOW = { start: "2026-12-06", days: 7 };
    const days = windowDays(FIXTURE_WINDOW);
    expect(days).toEqual([
      "2026-12-06",
      "2026-12-07",
      "2026-12-08",
      "2026-12-09",
      "2026-12-10",
      "2026-12-11",
      "2026-12-12",
    ]);

    // Gap boundary: exact 60m/90m is clean; +1ms is incomplete
    const exactBoundary = makeCleanPreclassifierDay("2026-12-06", {
      coverage: {
        runs: 48,
        largestGapMs: MAX_CAPTURE_GAP_MS,
        partial: false,
        googleRuns: 48,
        googleLargestGapMs: MAX_GOOGLE_GAP_MS,
        feedFailures: 0,
      },
    });
    expect(dayStatus(exactBoundary)).toBe("clean");
    const overGap = makeCleanPreclassifierDay("2026-12-06", {
      coverage: { ...exactBoundary.coverage, largestGapMs: MAX_CAPTURE_GAP_MS + 1 },
    });
    expect(dayStatus(overGap)).toBe("incomplete");

    // 1. All 7 days clean -> PASS / final / close #11492
    const allCleanSummaries = Object.fromEntries(days.map((d) => [d, makeCleanPreclassifierDay(d)]));
    allCleanSummaries["2026-12-06"] = makeCleanPreclassifierDay("2026-12-06", { excludedRetrospectives: 1 });
    const noSentinels = Object.fromEntries(days.map((d) => [d, null]));
    const closeEval = evaluateAlertPreclassifierLoss(
      okAdapterResult("redis-shadow", {
        days,
        summariesByDay: allCleanSummaries,
        failureSentinelsByDay: noSentinels,
      }),
      { period: "2026-12-14", now: Date.parse("2026-12-14T14:35:00Z"), window: FIXTURE_WINDOW },
    );
    expect(closeEval.verdict).toBe("PASS");
    expect(closeEval.phase).toBe("final");
    expect(closeEval.nextAction).toContain("Close #11492");
    expect(JSON.stringify(closeEval.detailSlots)).toContain("Excluded retrospective headlines across audited days: 1");

    // 2. Day 2 lost critical while Days 3-7 pending -> KILL / phase: "running" (keeps cap sizing alive!)
    const day2Lost = makeCleanPreclassifierDay("2026-12-07", {
      gates: { feed_cap: 1 },
      lost: { stories: 4, critical: 1, high: 0 },
      lostCritical: [
        {
          title: "Critical strike missed",
          gate: "feed_cap",
          feeds: ["reuters-world"],
          rank: 9,
          firstSeenAt: Date.parse("2026-12-08T01:50:00Z"),
        },
      ],
      capNeed: [{ feed: "reuters-world", cap: 9, stories: 1, unranked: 0 }],
    });
    const partialKill = evaluateAlertPreclassifierLoss(
      okAdapterResult("redis-shadow", {
        days,
        summariesByDay: {
          ...Object.fromEntries(days.map((d) => [d, null])),
          "2026-12-06": makeCleanPreclassifierDay("2026-12-06"),
          "2026-12-07": day2Lost,
        },
        failureSentinelsByDay: noSentinels,
      }),
      { period: "2026-12-09", now: Date.parse("2026-12-09T14:35:00Z"), window: FIXTURE_WINDOW },
    );
    expect(partialKill.verdict).toBe("KILL");
    expect(partialKill.phase).toBe("running");
    expect(partialKill.immediateAlerts[0]?.eventKey).toBe("lost_critical_2026-12-07");
    expect(partialKill.immediateAlerts[0]?.dedupeScope).toBe("event");
    for (const slots of [partialKill.detailSlots, partialKill.immediateAlerts[0]?.detailSlots]) {
      expect(JSON.stringify(slots)).toContain("first reference 2026-12-08 01:50 UTC");
    }
    expect(partialKill.nextAction).toContain("reuters-world >= 9");

    // Same lost critical once Day 7 has settled -> phase: "final"
    const finalKill = evaluateAlertPreclassifierLoss(
      okAdapterResult("redis-shadow", {
        days,
        summariesByDay: { ...allCleanSummaries, "2026-12-07": day2Lost },
        failureSentinelsByDay: noSentinels,
      }),
      { period: "2026-12-15", now: Date.parse("2026-12-15T14:35:00Z"), window: FIXTURE_WINDOW },
    );
    expect(finalKill.verdict).toBe("KILL");
    expect(finalKill.phase).toBe("final");

    // A failed Google lookup keeps the red alert but must not retire the window.
    const pendingLookup = evaluateAlertPreclassifierLoss(
      okAdapterResult("redis-shadow", {
        days,
        summariesByDay: { ...allCleanSummaries, "2026-12-07": { ...day2Lost, pendingRetrospectives: 1 } },
        failureSentinelsByDay: noSentinels,
      }),
      { period: "2026-12-15", now: Date.parse("2026-12-15T14:35:00Z"), window: FIXTURE_WINDOW },
    );
    expect(pendingLookup.verdict).toBe("KILL");
    expect(pendingLookup.phase).toBe("running");
    expect(pendingLookup.immediateAlerts[0]?.subjectDetail).toContain("provisional");
    expect(pendingLookup.immediateAlerts[0]?.eventKey).not.toBe(finalKill.immediateAlerts[0]?.eventKey);
    expect(pendingLookup.immediateAlerts[0]?.summary).toContain("workflow_dispatch");
    expect(pendingLookup.immediateAlerts[0]?.summary).toContain("1 critical");
    expect(pendingLookup.immediateAlerts[0]?.summary).toContain("feed_cap=1");
    expect(JSON.stringify(pendingLookup.immediateAlerts[0]?.detailSlots)).toContain("first reference 2026-12-08 01:50 UTC");
    expect(JSON.stringify(pendingLookup.detailSlots)).toContain("Google News verification pending");
    expect(pendingLookup.nextAction).toContain("2026-12-07");
    expect(pendingLookup.nextAction).not.toContain("Change per-feed cap");
    expect(JSON.stringify(pendingLookup.detailSlots)).not.toContain("Per-feed cap sizing");

    // Lost critical with Day 7 overdue-missing (no pending left, but redo needed) stays running
    const killWithMissingDay7 = evaluateAlertPreclassifierLoss(
      okAdapterResult("redis-shadow", {
        days,
        summariesByDay: { ...allCleanSummaries, "2026-12-07": day2Lost, "2026-12-12": null },
        failureSentinelsByDay: noSentinels,
      }),
      { period: "2026-12-16", now: Date.parse("2026-12-16T14:35:00Z"), window: FIXTURE_WINDOW },
    );
    expect(killWithMissingDay7.verdict).toBe("KILL");
    expect(killWithMissingDay7.phase).toBe("running");
    expect(killWithMissingDay7.nextAction).toContain("redo 2026-12-12");

    // 6 clean days + 1 critical-loss day that is itself incomplete (settled=false) -> KILL stays running & requires redo
    const killWithIncompleteCriticalDay = evaluateAlertPreclassifierLoss(
      okAdapterResult("redis-shadow", {
        days,
        summariesByDay: {
          ...allCleanSummaries,
          "2026-12-07": { ...day2Lost, settled: false },
        },
        failureSentinelsByDay: noSentinels,
      }),
      { period: "2026-12-16", now: Date.parse("2026-12-16T14:35:00Z"), window: FIXTURE_WINDOW },
    );
    expect(killWithIncompleteCriticalDay.verdict).toBe("KILL");
    expect(killWithIncompleteCriticalDay.phase).toBe("running");
    expect(killWithIncompleteCriticalDay.nextAction).toContain("redo 2026-12-07");

    // 3. Failure sentinel -> immediate BROKEN + red alert
    const brokenSentinel = evaluateAlertPreclassifierLoss(
      okAdapterResult("redis-shadow", {
        days,
        summariesByDay: Object.fromEntries(days.map((d) => [d, null])),
        failureSentinelsByDay: {
          ...noSentinels,
          "2026-12-06": {
            v: 1,
            day: "2026-12-06",
            status: "failed",
            reason: "audit workflow crashed",
            runUrl: "https://github.com/koala73/worldmonitor/actions/runs/99",
            failedAt: Date.parse("2026-12-08T12:20:00Z"),
          },
        },
      }),
      { period: "2026-12-08", now: Date.parse("2026-12-08T14:35:00Z"), window: FIXTURE_WINDOW },
    );
    expect(brokenSentinel.verdict).toBe("BROKEN");
    expect(brokenSentinel.immediateAlerts[0]?.eventKey).toBe("audit_failed_2026-12-06");
    expect(brokenSentinel.immediateAlerts[0]?.dedupeScope).toBe("event");

    // 4. Overdue missing day (>63h) -> INCONCLUSIVE redo
    const overdueNow = Date.parse("2026-12-06T00:00:00Z") + RUN_OVERDUE_MS + 1000;
    const redoEval = evaluateAlertPreclassifierLoss(
      okAdapterResult("redis-shadow", {
        days,
        summariesByDay: Object.fromEntries(days.map((d) => [d, null])),
        failureSentinelsByDay: noSentinels,
      }),
      { period: "2026-12-08", now: overdueNow, window: FIXTURE_WINDOW },
    );
    expect(redoEval.verdict).toBe("INCONCLUSIVE");
    expect(redoEval.needsAction).toBe(true);
    expect(redoEval.nextAction).toContain("Redo 1 day(s)");

    // 5. 0/7 days audited yet (all pending, none overdue) -> INCONCLUSIVE (not PASS)
    const zeroAudited = evaluateAlertPreclassifierLoss(
      okAdapterResult("redis-shadow", {
        days,
        summariesByDay: Object.fromEntries(days.map((d) => [d, null])),
        failureSentinelsByDay: noSentinels,
      }),
      { period: "2026-12-08", now: Date.parse("2026-12-08T09:48:00Z"), window: FIXTURE_WINDOW },
    );
    expect(zeroAudited.verdict).toBe("INCONCLUSIVE");
    expect(zeroAudited.phase).toBe("running");
    expect(zeroAudited.needsAction).toBe(false);
    expect(zeroAudited.cause).toContain("0/7d audited");

    // 6. Historical capture-gap day (e.g. 279m Google gap on day 1) while remaining days are
    // still settling -> INCONCLUSIVE, needsAction=false (no bogus workflow_dispatch redo prompt),
    // and pending rows show their exact 36h settle timestamp.
    const day1GoogleGap = makeCleanPreclassifierDay("2026-12-06", {
      coverage: {
        runs: 70,
        largestGapMs: 44 * 60_000,
        partial: false,
        googleRuns: 40,
        googleLargestGapMs: 279 * 60_000,
        feedFailures: 0,
      },
    });
    const midWindowGap = evaluateAlertPreclassifierLoss(
      okAdapterResult("redis-shadow", {
        days,
        summariesByDay: {
          ...Object.fromEntries(days.map((d) => [d, null])),
          "2026-12-06": day1GoogleGap,
        },
        failureSentinelsByDay: noSentinels,
      }),
      { period: "2026-12-09", now: Date.parse("2026-12-09T02:00:00Z"), window: FIXTURE_WINDOW },
    );
    expect(midWindowGap.verdict).toBe("INCONCLUSIVE");
    expect(midWindowGap.phase).toBe("running");
    expect(midWindowGap.needsAction).toBe(false);
    expect(midWindowGap.nextAction).toBeUndefined();
    expect(midWindowGap.cause).toContain("capture gaps");
    const windowTable = midWindowGap.detailSlots.find((s) => s.kind === "table");
    expect(windowTable?.kind).toBe("table");
    if (windowTable?.kind === "table") {
      expect(windowTable.headers).toEqual(["Day", "Reference", "Lost", "Critical", "Capture gap", "Google gap", "Status"]);
      // The capture gap alone looks fine; the Google gap is what makes the day incomplete.
      expect(windowTable.rows[0]?.slice(4)).toEqual(["44 min", "279 min", "incomplete"]);
      expect(windowTable.rows[1]?.[5]).toBe("—");
      expect(windowTable.rows[1]?.[6]).toBe("settles 12-09 12:00 UTC");
      expect(windowTable.note).toContain("36h");
      expect(windowTable.note).toContain("Google gap at most 90 min");
    }

    // 7. Same historical capture-gap day once all 7 days have settled -> needsAction=true
    // with accurate non-redoable guidance (never telling the operator to re-run workflow_dispatch).
    const settledGap = evaluateAlertPreclassifierLoss(
      okAdapterResult("redis-shadow", {
        days,
        summariesByDay: {
          ...allCleanSummaries,
          "2026-12-06": day1GoogleGap,
        },
        failureSentinelsByDay: noSentinels,
      }),
      { period: "2026-12-15", now: Date.parse("2026-12-15T02:00:00Z"), window: FIXTURE_WINDOW },
    );
    expect(settledGap.verdict).toBe("INCONCLUSIVE");
    expect(settledGap.needsAction).toBe(true);
    expect(settledGap.nextAction).toContain("cannot be re-audited");
    expect(settledGap.nextAction).not.toContain("workflow_dispatch");

    // 8. Re-auditable incomplete day (LLM fallbacks > 0) while remaining days are pending
    // still flags needsAction=true with workflow_dispatch redo instruction.
    const day1LlmFallback = makeCleanPreclassifierDay("2026-12-06", {
      classifier: { llm: true, ready: true, verdicts: 2, wanted: 3, fallbacks: 1 },
    });
    const midWindowReauditable = evaluateAlertPreclassifierLoss(
      okAdapterResult("redis-shadow", {
        days,
        summariesByDay: {
          ...Object.fromEntries(days.map((d) => [d, null])),
          "2026-12-06": day1LlmFallback,
        },
        failureSentinelsByDay: noSentinels,
      }),
      { period: "2026-12-09", now: Date.parse("2026-12-09T02:00:00Z"), window: FIXTURE_WINDOW },
    );
    expect(midWindowReauditable.verdict).toBe("INCONCLUSIVE");
    expect(midWindowReauditable.needsAction).toBe(true);
    expect(midWindowReauditable.nextAction).toContain("Redo 1 day(s) via workflow_dispatch");
  });

  test("#11626 seo-answer-pages parity: t19..t24 prompts, inputsDigest WoW gate, healthy ongoing monitor, missing GSC/freeze & declined red alerts", () => {
    expect(ANSWER_PAGE_QUESTION_IDS).toEqual(["t19", "t20", "t21", "t22", "t23", "t24"]);
    const g = golden.seoAnswerPages;

    const healthyBundle = {
      snapshotDate: g.snapshotDate,
      previousDate: g.previousDate,
      freezeDate: g.freezeDate,
      gsc: { state: "ok" as const, data: g.gsc },
      answerrank: { state: "ok" as const, data: g.answerrank },
      answerrankPrevious: {
        state: "ok" as const,
        data: { ...g.answerrank, inputsDigest: "sha256:old-18-queries" },
      },
      umami: { state: "ok" as const, data: g.umami },
      freeze: { state: "ok" as const, data: { generatedAt: g.freezeDate } },
    };

    const healthy = evaluateSeoAnswerPages(okAdapterResult("gsc-snapshot", healthyBundle), {
      period: "2026-W50",
      now: Date.parse("2026-12-08T14:35:00Z"),
    });
    expect(healthy.verdict).toBe("PASS");
    expect(healthy.phase).toBe("running");
    expect(healthy.needsAction).toBe(false);
    expect(healthy.vsPassKill).toContain("2/5 orig Qs >=2/5");
    // inputsDigest mismatch suppresses per-question WoW ("—")
    const qTable = healthy.detailSlots.find((s) => s.kind === "table" && s.title.includes("t19"));
    expect(qTable?.kind).toBe("table");
    if (qTable?.kind === "table") {
      expect(qTable.rows).toHaveLength(6);
      expect(qTable.rows[0]![4]).toBe("—");
    }

    // Missing GSC + missing freeze -> BROKEN + 2 red immediate alerts
    const missing = evaluateSeoAnswerPages(
      okAdapterResult("gsc-snapshot", {
        ...healthyBundle,
        gsc: { state: "missing", reason: "not on main" },
        freeze: { state: "missing", reason: "not on main" },
      }),
      { period: "2026-W50", now: Date.parse("2026-12-08T14:35:00Z") },
    );
    expect(missing.verdict).toBe("BROKEN");
    expect(missing.immediateAlerts.map((a) => a.eventKey)).toEqual([
      "gsc_missing_2026-12-08",
      "freeze_missing_2026-12-07",
    ]);
    expect(missing.immediateAlerts.every((a) => a.dedupeScope === "event")).toBe(true);

    // Declined overall verdict -> KILL + red immediate alert
    const declined = evaluateSeoAnswerPages(
      okAdapterResult("gsc-snapshot", {
        ...healthyBundle,
        answerrank: {
          state: "ok",
          data: { ...g.answerrank, comparison: { verdict: "declined", previousDate: "2026-12-01" } },
        },
      }),
      { period: "2026-W50", now: Date.parse("2026-12-08T14:35:00Z") },
    );
    expect(declined.verdict).toBe("KILL");
    expect(declined.immediateAlerts[0]?.eventKey).toBe("answers_declined_2026-12-08");

    // Absent byQuestion reports unavailable (never misleading 0/5 progress) and does not claim PASS
    const noByQuestion = evaluateSeoAnswerPages(
      okAdapterResult("gsc-snapshot", {
        ...healthyBundle,
        answerrank: {
          state: "ok",
          data: { ...g.answerrank, byQuestion: undefined },
        },
      }),
      { period: "2026-W50", now: Date.parse("2026-12-08T14:35:00Z") },
    );
    expect(noByQuestion.verdict).toBe("INCONCLUSIVE");
    expect(noByQuestion.needsAction).toBe(false);
    expect(noByQuestion.vsPassKill).toContain("unavailable");
    expect(noByQuestion.vsPassKill).not.toContain("0/5");

    // 0/5 qualifying prompts with healthy snapshots -> INCONCLUSIVE (does not claim PASS)
    const zeroQualifying = evaluateSeoAnswerPages(
      okAdapterResult("gsc-snapshot", {
        ...healthyBundle,
        answerrank: {
          state: "ok",
          data: {
            ...g.answerrank,
            byQuestion: g.answerrank.byQuestion.map((q) => ({ ...q, mentions: 0, topPicks: 0 })),
          },
        },
      }),
      { period: "2026-W50", now: Date.parse("2026-12-08T14:35:00Z") },
    );
    expect(zeroQualifying.verdict).toBe("INCONCLUSIVE");
    expect(zeroQualifying.needsAction).toBe(false);
    expect(zeroQualifying.vsPassKill).toContain("0/5 orig Qs >=2/5");
  });

  test("registry validation rejects duplicate or __-prefixed IDs, and adding an extra synthetic spec renders with zero cron/schema edits", async () => {
    expect(READOUT_SPECS).toHaveLength(12);

    const syntheticSpec: ReadoutSpecDefinition = {
      id: "pricing-banner-test",
      title: "Pricing annual banner A/B",
      linkedIssue: 11999,
      hypothesis: "Annual toggle banner raises annual plan mix >= +10 pp.",
      primaryMetric: { id: "annual_mix_pp", label: "Annual mix", unit: "pp" },
      guardrails: [],
      passLine: ">= +10 pp",
      killLine: "<= 0 pp",
      window: { kind: "rolling", days: 14 },
      retireOnFinal: true,
      frozenBaseline: "32% annual mix",
      minimumSample: "100 checkouts",
      dataSources: ["convex-table"],
      cadence: { kind: "daily" },
      schedule: { upstream: "Live Convex checkout table" },
      async evaluate(ctx) {
        return {
          experimentId: "pricing-banner-test",
          period: ctx.period,
          evaluatedAt: ctx.now,
          verdict: "PASS",
          phase: "final",
          needsAction: true,
          nextAction: "Close #11999 and ship annual banner",
          cause: "Annual mix +14.2 pp over 140 checkouts",
          primaryLabel: "Annual mix",
          primaryValue: "+14.2 pp",
          primaryNumeric: 14.2,
          vsPassKill: ">= +10 pp",
          windowProgress: "final (14/14d)",
          guardrails: [],
          detailSlots: [
            {
              kind: "facts",
              title: "Checkout mix",
              rows: [{ label: "Annual share", value: "46.2% (n=140)" }],
            },
          ],
          immediateAlerts: [],
        };
      },
    };

    const extended = validateSpecRegistry([...READOUT_SPECS, syntheticSpec]);
    expect(extended).toHaveLength(READOUT_SPECS.length + 1);

    // Reject duplicate ID
    expect(() => validateSpecRegistry([...READOUT_SPECS, READOUT_SPECS[0]!])).toThrow(/Duplicate/);

    // Reject missing/blank upstream schedule
    expect(() =>
      validateSpecRegistry([{ ...syntheticSpec, id: "missing-schedule", schedule: { upstream: "   " } }]),
    ).toThrow(/schedule\.upstream/);

    // Every registered spec exposes derived readout + non-empty upstream schedule via toSpecMetadata
    for (const spec of READOUT_SPECS) {
      const meta = toSpecMetadata(spec);
      expect(meta.schedule.readout).toMatch(/^(Daily|Weekly (Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)) 02:00 UTC$/);
      expect(meta.schedule.upstream.trim().length).toBeGreaterThan(0);
    }
    // Reject reserved __ prefix
    expect(() =>
      validateSpecRegistry([{ ...syntheticSpec, id: "__digest__" }]),
    ).toThrow(/Invalid readout spec id/);

    // Evaluate and render the 6th spec through the generic renderer with zero renderer changes
    const ev = await syntheticSpec.evaluate({
      now: Date.parse("2026-12-08T14:35:00Z"),
      date: "2026-12-08",
      period: "2026-12-08",
      budgetMs: 30_000,
    });
    const digest: DigestRenderedData = {
      date: "2026-12-08",
      generatedAt: ev.evaluatedAt,
      subject: "[WM] Daily readout 2026-12-08: 1 ready to close",
      counts: {
        readyToClose: 1,
        kill: 0,
        broken: 0,
        guardrailAlerts: 0,
        inconclusiveAction: 0,
        running: 0,
      },
      needsYou: [
        {
          experimentId: ev.experimentId,
          title: syntheticSpec.title,
          linkedIssue: syntheticSpec.linkedIssue,
          severity: "amber",
          verdict: ev.verdict,
          phase: ev.phase,
          label: "Final verdict",
          cause: ev.cause!,
          nextAction: ev.nextAction,
        },
      ],
      activeRows: [],
      finalReadouts: [
        {
          experimentId: ev.experimentId,
          title: syntheticSpec.title,
          linkedIssue: syntheticSpec.linkedIssue,
          verdict: ev.verdict,
          primaryValue: ev.primaryValue,
          vsPassKill: ev.vsPassKill,
          nextAction: ev.nextAction!,
        },
      ],
      detailSections: [
        {
          experimentId: ev.experimentId,
          title: syntheticSpec.title,
          linkedIssue: syntheticSpec.linkedIssue,
          period: ev.period,
          verdict: ev.verdict,
          phase: ev.phase,
          slots: ev.detailSlots,
        },
      ],
    };
    const email = renderDailyDigestEmail(digest);
    expect(email.html).toContain("Pricing annual banner A/B");
    expect(email.html).toContain("Close #11999 and ship annual banner");
    expect(email.text).toContain("Annual share: 46.2% (n=140)");
  });
});

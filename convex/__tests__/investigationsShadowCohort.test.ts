import { convexTest } from "convex-test";
import { afterEach, describe, expect, test, vi } from "vitest";
import schema from "../schema";
import { internal } from "../_generated/api";

const modules = import.meta.glob("../**/*.ts");
const NOW = Date.UTC(2026, 11, 20, 12, 0, 0);
const DAY_MS = 86_400_000;
const OLD_CONDITION = "corr_escalation_fr_12345678 stays above 30 through next 48 hours";
const NEW_CONDITION = "corr_escalation_gb_12345678 stays above 30 for 24 hours";

function shadowInvestigation(investigationId: string, createdAt: number, tripwireCondition: string, status: "shadow_only" | "resolved_false" | "resolved_true") {
  return {
    investigationId,
    domain: "escalation",
    title: `Shadow investigation ${investigationId}`,
    countryIso2: "GB",
    thesisSummary: "Correlation index elevation corroborated by independent reporting.",
    nullHypothesisSummary: "Reporting may cool below threshold before the window ends.",
    status,
    shadowOnly: true,
    shadowEnteredAt: createdAt,
    isPublic: false,
    gateVerdicts: {
      gate1Status: "verified" as const,
      gate2Status: "passed" as const,
      gate3NoveltyDistance: 0.5,
      gate4TripwireReady: true,
    },
    evidenceItems: [
      {
        evidenceId: "ev_1",
        kind: "correlation",
        publisherFamily: "label:reuters",
        value: "39",
        unit: "score",
        factText: "Correlation index corroborated.",
        observedAt: createdAt,
        verdict: "verified" as const,
      },
    ],
    forecastProbability: 0.6,
    baseRateBaseline: 0.07,
    tripwireDeadline: createdAt + 2 * DAY_MS,
    tripwireCondition,
    createdAt,
    updatedAt: createdAt,
  };
}

function brierRow(investigationId: string, forecastProbability: number, baseRateBaseline: number, outcome: 0 | 1, resolvedAt: number) {
  return {
    investigationId,
    domain: "escalation",
    forecastProbability,
    baseRateBaseline,
    outcome,
    brierScore: (forecastProbability - outcome) ** 2,
    baselineBrierScore: (baseRateBaseline - outcome) ** 2,
    resolvedAt,
    isShadow: true,
  };
}

describe("living investigations SC2 cohort reset (#11556)", () => {
  test("SC2 and the day count start at the first recalibrated investigation and skip forecasts made before it", async () => {
    const t = convexTest(schema, modules);
    const cohortStart = NOW - 2 * DAY_MS;
    await t.run(async (ctx) => {
      for (let i = 0; i < 20; i += 1) {
        const id = `inv-old-${i}`;
        await ctx.db.insert("investigations", shadowInvestigation(id, NOW - 8 * DAY_MS, OLD_CONDITION, "resolved_false"));
        await ctx.db.insert("brierCalibrations", brierRow(id, 0.6, 0.07, 0, NOW - 6 * DAY_MS));
      }
      // Old-regime forecast that only resolves after the cohort started.
      await ctx.db.insert("investigations", shadowInvestigation("inv-old-late", NOW - 3 * DAY_MS, OLD_CONDITION, "resolved_false"));
      await ctx.db.insert("brierCalibrations", brierRow("inv-old-late", 0.7, 0.07, 0, NOW - DAY_MS));

      await ctx.db.insert("investigations", shadowInvestigation("inv-new-1", cohortStart, NEW_CONDITION, "resolved_true"));
      await ctx.db.insert("brierCalibrations", brierRow("inv-new-1", 0.4, 0.2, 1, NOW - 60_000));
      await ctx.db.insert("investigations", shadowInvestigation("inv-new-2", NOW - DAY_MS, NEW_CONDITION, "shadow_only"));
    });

    const snapshot = await t.query(internal.readouts.ledger.collectInvestigationsShadowSnapshot, { now: NOW });

    expect(snapshot.brier.total).toBe(22);
    expect(snapshot.brier.cohortStartedAt).toBe(cohortStart);
    expect(snapshot.brier.shadowCount).toBe(1);
    expect(snapshot.brier.avgBrierScore).toBeCloseTo(0.36, 6);
    expect(snapshot.brier.avgBaselineBrierScore).toBeCloseTo(0.64, 6);
    expect(snapshot.shadowDaysElapsed).toBe(2);
    // SC1 gate integrity still covers every promoted shadow row.
    expect(snapshot.investigations.promotedShadowTotal).toBe(23);
  });

  test("before any recalibrated investigation exists the cohort is empty", async () => {
    const t = convexTest(schema, modules);
    await t.run(async (ctx) => {
      for (let i = 0; i < 20; i += 1) {
        const id = `inv-old-${i}`;
        await ctx.db.insert("investigations", shadowInvestigation(id, NOW - 8 * DAY_MS, OLD_CONDITION, "resolved_false"));
        await ctx.db.insert("brierCalibrations", brierRow(id, 0.6, 0.07, 0, NOW - 6 * DAY_MS));
      }
    });

    const snapshot = await t.query(internal.readouts.ledger.collectInvestigationsShadowSnapshot, { now: NOW });

    expect(snapshot.brier.cohortStartedAt).toBeNull();
    expect(snapshot.brier.shadowCount).toBe(0);
    expect(snapshot.brier.avgBrierScore).toBeNull();
    expect(snapshot.shadowDaysElapsed).toBe(0);
  });

  test("worker-state returns cohort anchors for Brier records whose investigations left the recent window", async () => {
    vi.stubEnv("RELAY_SHARED_SECRET", "ingest-secret-123456");
    const t = convexTest(schema, modules);
    const cohortStart = NOW - 10 * DAY_MS;
    await t.run(async (ctx) => {
      const old = shadowInvestigation("inv-cohort-first", cohortStart, NEW_CONDITION, "resolved_false");
      await ctx.db.insert("investigations", { ...old, updatedAt: cohortStart, resolvedAt: cohortStart + DAY_MS });
      await ctx.db.insert("brierCalibrations", brierRow("inv-cohort-first", 0.1, 0.2, 0, cohortStart + DAY_MS));
      // 120 newer resolved rows push the first cohort row out of every recent window.
      for (let i = 0; i < 120; i += 1) {
        const createdAt = NOW - 5 * DAY_MS + i * 60_000;
        await ctx.db.insert("investigations", shadowInvestigation(`inv-newer-${i}`, createdAt, NEW_CONDITION, "resolved_false"));
      }
    });

    const resp = await t.fetch("/relay/investigations/worker-state", {
      method: "POST",
      headers: { Authorization: "Bearer ingest-secret-123456", "Content-Type": "application/json" },
      body: JSON.stringify({ limit: 100, brierSinceMs: NOW - 180 * DAY_MS }),
    });
    expect(resp.status).toBe(200);
    const payload = (await resp.json()) as {
      investigations: Array<{ investigationId: string }>;
      recentBrierRecords: Array<{ investigationId: string }>;
      brierInvestigations?: Array<Record<string, unknown>>;
    };
    expect(payload.recentBrierRecords.map((r) => r.investigationId)).toContain("inv-cohort-first");
    expect(payload.investigations.map((r) => r.investigationId)).not.toContain("inv-cohort-first");
    expect(payload.brierInvestigations).toEqual([
      {
        investigationId: "inv-cohort-first",
        status: "resolved_false",
        shadowOnly: true,
        shadowEnteredAt: cohortStart,
        createdAt: cohortStart,
        tripwireCondition: NEW_CONDITION,
      },
    ]);
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

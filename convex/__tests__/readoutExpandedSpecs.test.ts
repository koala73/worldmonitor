import { convexTest } from "convex-test";
import { afterEach, describe, expect, test, vi } from "vitest";
import { internal } from "../_generated/api";
import { getEntitlementFeatures } from "../config/productCatalog";
import { errorAdapterResult, okAdapterResult } from "../readouts/adapters/index";
import type { InvestigationsShadowSnapshot } from "../readouts/adapters/investigationsShadow";
import { type UmamiEventsSnapshot, type UmamiSurfaceCounts, fetchUmamiDailyEvents } from "../readouts/adapters/umami";
import type { ActivePayingSubscribersSummary, CheckoutSubscriptionsWindowSummary } from "../readouts/ledger";
import {
  BLOOMBERG_HLS_FATAL_JOINT_FILTER_ID,
  evaluateLiveNewsBloombergHls,
  liveNewsBloombergHlsSpec,
} from "../readouts/specs/liveNewsBloombergHls";
import {
  SHADOW_REDIS_MAX_STALE_MS,
  evaluateLivingInvestigationsShadow,
  livingInvestigationsShadowSpec,
} from "../readouts/specs/livingInvestigationsShadow";
import {
  CHECKOUT_READOUT_END_MS,
  CHECKOUT_READOUT_START_MS,
  evaluateProCheckoutChooser,
} from "../readouts/specs/proCheckoutChooser";
import {
  type CheckoutSessionsWindowSummary,
  checkoutAvailabilitySpec,
  evaluateCheckoutAvailability,
} from "../readouts/specs/checkoutAvailability";
import {
  ANALYST_ADOPTION_FINAL_MS,
  ANALYST_USAGE_PROPERTY_SPLITS,
  evaluateWmAnalystAdoption,
} from "../readouts/specs/wmAnalystAdoption";
import schema from "../schema";

const modules = import.meta.glob("../**/*.ts");
const DAY_MS = 24 * 60 * 60 * 1000;

function makeUmamiResult(
  totals: Record<string, number>,
  totalsByProperty: Record<string, Record<string, Record<string, number>>> = {},
  totalsByPath: Record<string, { visits: number; visitors: number; pageviews: number }> = {},
  totalsBySurface: Record<string, UmamiSurfaceCounts> = {},
  totalsByJointFilter?: Record<string, number>,
) {
  const value: UmamiEventsSnapshot = {
    windowStartMs: Date.parse("2026-12-01T00:00:00Z"),
    windowEndMs: Date.parse("2026-12-08T00:00:00Z"),
    days: [],
    totals,
    totalsBySurface,
    totalsByProperty,
    ...(totalsByJointFilter ? { totalsByJointFilter } : {}),
    totalsByPath,
  };
  return okAdapterResult(
    "umami",
    value,
    { complete: true, partial: false, truncated: false },
    { asOfMs: Date.parse("2026-12-08T14:35:00Z"), ageMs: 0, stale: false },
  );
}

describe("expanded readout specs (#11556, #11507, #11508, #10455) and extended Umami/Convex adapters", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  test("#11556 living-investigations-shadow: accumulating, SC1 violation alert, SLA stall alert, SC2 graduation PASS, and calibration KILL", () => {
    const now = Date.parse("2026-12-16T14:35:00Z");
    const makeShadow = (overrides?: Partial<InvestigationsShadowSnapshot["convex"]>, redisOverrides?: Partial<InvestigationsShadowSnapshot["redis"]>) => {
      const base: InvestigationsShadowSnapshot = {
        convex: {
          generatedAt: now,
          investigations: {
            total: 24,
            byStatus: { shadow_only: 4, resolved_true: 12, resolved_false: 8 },
            promotedShadowTotal: 24,
            sc1CompliantCount: 24,
            sc1ViolationCount: 0,
            retractedCount: 0,
            deferredCount: 0,
            earliestCreatedAt: now - 15 * DAY_MS,
            truncated: false,
          },
          sensors: {
            total: 8,
            byStatus: { shadow_running: 7, quarantined: 1 },
            quarantinedCount: 1,
            shadowRunningCount: 7,
            activeCount: 0,
            truncated: false,
          },
          tripwires: {
            total: 24,
            byStatus: { armed: 4, resolved_true: 12, resolved_false: 8 },
            resolvedCount: 20,
            deferredCount: 0,
            retractedCount: 0,
            truncated: false,
          },
          brier: {
            total: 20,
            shadowCount: 20,
            avgBrierScore: 0.145,
            avgBaselineBrierScore: 0.225,
            brierDelta: -0.08,
            cohortStartedAt: now - 15 * DAY_MS,
            earliestResolvedAt: now - 14 * DAY_MS,
            latestResolvedAt: now - 1 * DAY_MS,
            truncated: false,
          },
          shadowDaysElapsed: 15,
          truncated: false,
          ...overrides,
        },
        redis: {
          available: true,
          shadowMode: true,
          blindSpotCount: 3,
          noScoredWithinSla: false,
          indexNoScoredWithinSla: false,
          fetchedAt: now - 60_000,
          seedMeta: { fetchedAt: now - 60_000, recordCount: 0, status: "ok", noScoredWithinSla: false },
          sensorCount: 8,
          error: null,
          ...redisOverrides,
        },
      };
      return okAdapterResult(
        "convex-table",
        base,
        { complete: true, partial: false, truncated: false },
        { asOfMs: now, ageMs: 0, stale: false },
      );
    };

    // 1. SC1 + SC2 met -> PASS final ready to graduate
    const passEv = evaluateLivingInvestigationsShadow(makeShadow(), { period: "2026-12-16", now });
    expect(passEv.verdict).toBe("PASS");
    expect(passEv.phase).toBe("final");
    expect(passEv.needsAction).toBe(true);
    expect(passEv.nextAction).toContain("SHADOW_ENABLED=false");
    expect(passEv.immediateAlerts).toHaveLength(0);

    // 2. Accumulating (<20 resolutions) -> INCONCLUSIVE running
    const accEv = evaluateLivingInvestigationsShadow(
      makeShadow({
        brier: {
          total: 5,
          shadowCount: 5,
          avgBrierScore: 0.15,
          avgBaselineBrierScore: 0.22,
          brierDelta: -0.07,
          cohortStartedAt: now - 4 * DAY_MS,
          earliestResolvedAt: now - 3 * DAY_MS,
          latestResolvedAt: now - DAY_MS,
          truncated: false,
        },
        shadowDaysElapsed: 5,
      }),
      { period: "2026-12-06", now },
    );
    expect(accEv.verdict).toBe("INCONCLUSIVE");
    expect(accEv.phase).toBe("running");
    expect(accEv.needsAction).toBe(false);

    // 3. SC1 violation -> KILL + immediate red alert
    const sc1Ev = evaluateLivingInvestigationsShadow(
      makeShadow({
        investigations: {
          total: 5,
          byStatus: { shadow_only: 5 },
          promotedShadowTotal: 5,
          sc1CompliantCount: 4,
          sc1ViolationCount: 1,
          retractedCount: 0,
          deferredCount: 0,
          earliestCreatedAt: now - 2 * DAY_MS,
          truncated: false,
        },
      }),
      { period: "2026-12-16", now },
    );
    expect(sc1Ev.verdict).toBe("KILL");
    expect(sc1Ev.immediateAlerts.map((a) => a.eventKey)).toContain("sc1_gate_integrity");

    // 4. 72h outcome SLA stalled -> KILL + immediate red alert
    const slaEv = evaluateLivingInvestigationsShadow(
      makeShadow(undefined, { noScoredWithinSla: true }),
      { period: "2026-12-16", now },
    );
    expect(slaEv.verdict).toBe("KILL");
    expect(slaEv.immediateAlerts.map((a) => a.eventKey)).toContain("outcome_sla_stall");

    // 5. Cohort ready but Brier >= baseline -> KILL final
    const badBrierEv = evaluateLivingInvestigationsShadow(
      makeShadow({
        brier: {
          total: 22,
          shadowCount: 22,
          avgBrierScore: 0.24,
          avgBaselineBrierScore: 0.22,
          brierDelta: 0.02,
          cohortStartedAt: now - 15 * DAY_MS,
          earliestResolvedAt: now - 14 * DAY_MS,
          latestResolvedAt: now - DAY_MS,
          truncated: false,
        },
      }),
      { period: "2026-12-16", now },
    );
    expect(badBrierEv.verdict).toBe("KILL");
    expect(badBrierEv.phase).toBe("final");

    // 6. Truncated Convex tables block graduation PASS/final (even when sampled cohort looks below threshold)
    const truncEv = evaluateLivingInvestigationsShadow(
      makeShadow({ truncated: true, shadowDaysElapsed: 2 }),
      { period: "2026-12-16", now },
    );
    expect(truncEv.verdict).toBe("INCONCLUSIVE");
    expect(truncEv.phase).toBe("running");
    expect(truncEv.needsAction).toBe(true);
    expect(truncEv.cause).toContain("truncated");

    // 7. Missing/unavailable Redis SLA observation blocks graduation PASS/final
    const missingRedisEv = evaluateLivingInvestigationsShadow(
      makeShadow(undefined, {
        available: false,
        noScoredWithinSla: null,
        indexNoScoredWithinSla: null,
        fetchedAt: null,
        seedMeta: null,
      }),
      { period: "2026-12-16", now },
    );
    expect(missingRedisEv.verdict).toBe("INCONCLUSIVE");
    expect(missingRedisEv.phase).toBe("running");
    expect(missingRedisEv.needsAction).toBe(true);

    // 7b. Missing index SLA flag cannot pass graduation using a recent clean seed-meta alone
    const missingIdxFlagEv = evaluateLivingInvestigationsShadow(
      makeShadow(undefined, {
        indexNoScoredWithinSla: null,
        noScoredWithinSla: false,
        fetchedAt: null,
      }),
      { period: "2026-12-16", now },
    );
    expect(missingIdxFlagEv.verdict).toBe("INCONCLUSIVE");
    expect(missingIdxFlagEv.phase).toBe("running");
    expect(missingIdxFlagEv.needsAction).toBe(true);

    // 8. Stale Redis SLA observation (>90m) blocks graduation PASS/final
    const staleRedisEv = evaluateLivingInvestigationsShadow(
      makeShadow(undefined, {
        fetchedAt: now - SHADOW_REDIS_MAX_STALE_MS - 60_000,
        seedMeta: {
          fetchedAt: now - SHADOW_REDIS_MAX_STALE_MS - 60_000,
          recordCount: 0,
          status: "ok",
          noScoredWithinSla: false,
        },
      }),
      { period: "2026-12-16", now },
    );
    expect(staleRedisEv.verdict).toBe("INCONCLUSIVE");
    expect(staleRedisEv.phase).toBe("running");
    expect(staleRedisEv.needsAction).toBe(true);

    // 9. Small sensor cohort (1/1 quarantined = 100%) blocks graduation PASS/final
    const smallQuarantineEv = evaluateLivingInvestigationsShadow(
      makeShadow({
        sensors: {
          total: 1,
          byStatus: { quarantined: 1 },
          quarantinedCount: 1,
          shadowRunningCount: 0,
          activeCount: 0,
          truncated: false,
        },
      }),
      { period: "2026-12-16", now },
    );
    expect(smallQuarantineEv.verdict).toBe("INCONCLUSIVE");
    expect(smallQuarantineEv.phase).toBe("running");
    expect(smallQuarantineEv.needsAction).toBe(true);
  });

  test("#11556 living-investigations-shadow end-to-end Convex tables + Redis query via convexTest", async () => {
    const t = convexTest(schema, modules);
    const now = Date.parse("2026-12-16T14:35:00Z");

    await t.run(async (ctx) => {
      // Non-shadow rejected candidate from 30 days ago MUST NOT inflate shadowDaysElapsed
      await ctx.db.insert("investigations", {
        investigationId: "inv_rejected_old",
        domain: "maritime",
        title: "Old rejected candidate",
        thesisSummary: "Weak claim",
        nullHypothesisSummary: "Noise",
        status: "gauntlet_rejected",
        shadowOnly: false,
        isPublic: false,
        gateVerdicts: {
          gate1Status: "unverified",
          gate2Status: "rejected",
          gate3NoveltyDistance: 0.1,
          gate4TripwireReady: false,
        },
        evidenceItems: [],
        forecastProbability: 0.5,
        baseRateBaseline: 0.5,
        tripwireDeadline: now - 10 * DAY_MS,
        tripwireCondition: "n/a",
        createdAt: now - 30 * DAY_MS,
        updatedAt: now - 30 * DAY_MS,
      });
      await ctx.db.insert("investigations", {
        investigationId: "inv_shadow_1",
        domain: "maritime",
        title: "Hormuz dark tanker surge",
        thesisSummary: "AIS gaps increased 40%",
        nullHypothesisSummary: "Could reflect receiver maintenance outage",
        status: "shadow_only",
        shadowOnly: true,
        shadowEnteredAt: now - 2 * DAY_MS,
        isPublic: false,
        gateVerdicts: {
          gate1Status: "verified",
          gate2Status: "passed",
          gate3NoveltyDistance: 0.72,
          gate4TripwireReady: true,
        },
        evidenceItems: [
          {
            evidenceId: "ev_1",
            kind: "sensor",
            publisherFamily: "ais",
            value: "40",
            unit: "pct",
            factText: "Dark gaps up 40% vs 30d median",
            observedAt: now - DAY_MS,
            verdict: "verified",
          },
        ],
        forecastProbability: 0.65,
        baseRateBaseline: 0.3,
        tripwireDeadline: now + 5 * DAY_MS,
        tripwireCondition: "ukmto_advisory_count stays above 2 for 24 hours",
        createdAt: now - 18 * DAY_MS,
        updatedAt: now - DAY_MS,
      });
      await ctx.db.insert("brierCalibrations", {
        investigationId: "inv_shadow_1",
        domain: "maritime",
        forecastProbability: 0.65,
        baseRateBaseline: 0.3,
        outcome: 1,
        brierScore: 0.1225,
        baselineBrierScore: 0.49,
        resolvedAt: now - DAY_MS,
        isShadow: true,
      });
    });

    const ev = await livingInvestigationsShadowSpec.evaluate({
      now,
      date: "2026-12-16",
      period: "2026-12-16",
      budgetMs: 15_000,
      env: { UPSTASH_REDIS_REST_URL: "https://redis.test", UPSTASH_REDIS_REST_TOKEN: "rtok" },
      runQuery: (ref, args) => t.query(ref as never, args as never),
      fetchImpl: async () =>
        new Response(
          JSON.stringify([
            {
              result: [
                // Wrapped in production runSeed { _seed, data } envelope
                JSON.stringify({
                  _seed: { fetchedAt: now - 60_000, recordCount: 0, schemaVersion: 1, state: "OK_ZERO" },
                  data: { shadowMode: true, blindSpotCount: 3, noScoredWithinSla: false, fetchedAt: now - 60_000, sensors: [] },
                }),
                JSON.stringify({ fetchedAt: now - 60_000, recordCount: 0, status: "ok", noScoredWithinSla: false }),
              ],
            },
          ]),
          { status: 200 },
        ),
    });

    expect(ev.verdict).toBe("INCONCLUSIVE");
    expect(ev.phase).toBe("running");
    expect(ev.guardrails.find((g) => g.id === "sc1_gate_integrity")?.triggered).toBe(false);
    expect(ev.primaryValue).toContain("0.122 vs 0.490");
    // shadowDaysElapsed uses shadowEnteredAt (2d ago), NOT createdAt (18d) or gauntlet_rejected (30d)
    expect(ev.snapshot?.shadowDaysElapsed).toBe(2);

    // Enveloped stalled index (noScoredWithinSla: true) MUST trigger KILL even if previous-run seed-meta says false
    const stalledEnvelopedEv = await livingInvestigationsShadowSpec.evaluate({
      now,
      date: "2026-12-16",
      period: "2026-12-16",
      budgetMs: 15_000,
      env: { UPSTASH_REDIS_REST_URL: "https://redis.test", UPSTASH_REDIS_REST_TOKEN: "rtok" },
      runQuery: (ref, args) => t.query(ref as never, args as never),
      fetchImpl: async () =>
        new Response(
          JSON.stringify([
            {
              result: [
                JSON.stringify({
                  _seed: { fetchedAt: now - 30_000, recordCount: 1, schemaVersion: 1, state: "OK" },
                  data: { shadowMode: true, blindSpotCount: 3, noScoredWithinSla: true, fetchedAt: now - 30_000, sensors: [] },
                }),
                JSON.stringify({ fetchedAt: now - 120_000, recordCount: 1, status: "ok", noScoredWithinSla: false }),
              ],
            },
          ]),
          { status: 200 },
        ),
    });
    expect(stalledEnvelopedEv.verdict).toBe("KILL");
    expect(stalledEnvelopedEv.immediateAlerts.map((a) => a.eventKey)).toContain("outcome_sla_stall");
  });

  test("#11507 pro-checkout-chooser: pre-window, surface-scoped chooser base, digest guardrail without immediate email, partial-source guardrail, final Dec 19 read, and Convex subscriptions query", async () => {
    const subsSummary: CheckoutSubscriptionsWindowSummary = {
      windowStartMs: CHECKOUT_READOUT_START_MS,
      windowEndMs: CHECKOUT_READOUT_END_MS,
      newSubscriptionsTotal: 18,
      distinctUsers: 17,
      byPlanKey: { pro_monthly: 12, pro_annual: 6 },
      byStatus: { active: 18 },
      truncated: false,
    };
    const subsResult = okAdapterResult(
      "convex-table",
      subsSummary,
      { complete: true, partial: false, truncated: false },
      { asOfMs: CHECKOUT_READOUT_END_MS, ageMs: 0, stale: false },
    );

    // Pre-window (Dec 6, while extended Black Friday runs) -> INCONCLUSIVE running
    const preEv = evaluateProCheckoutChooser(
      makeUmamiResult(
        { "checkout-chooser-shown": 10, "checkout-auth-choice": 8 },
        {},
        {},
        {
          "checkout-chooser-shown": { dashboard: 0, proPage: 10 },
          "checkout-auth-choice": { dashboard: 0, proPage: 8 },
        },
      ),
      subsResult,
      { period: "2026-12-06", now: Date.parse("2026-12-06T14:35:00Z") },
    );
    expect(preEv.verdict).toBe("INCONCLUSIVE");
    expect(preEv.phase).toBe("running");
    expect(preEv.windowProgress).toContain("pre-window (starts 2026-12-07)");

    // Clerk open failures >= 5% -> digest guardrail triggered with needsAction=true,
    // NO immediate out-of-band email, and NO KILL override from client-forgeable Umami events.
    const failUmami = makeUmamiResult(
      {
        "checkout-start": 60,
        "checkout-chooser-shown": 50,
        "checkout-auth-choice": 45,
        "checkout-auth-shown": 30,
        "checkout-auth-open-failed": 4,
      },
      {
        "checkout-auth-choice": { choice: { "sign-up": 25, "sign-in": 15, cancel: 5 } },
      },
      {},
      {
        "checkout-start": { dashboard: 10, proPage: 50 },
        "checkout-chooser-shown": { dashboard: 0, proPage: 50 },
        "checkout-auth-choice": { dashboard: 0, proPage: 45 },
        "checkout-auth-shown": { dashboard: 0, proPage: 30 },
        "checkout-auth-open-failed": { dashboard: 0, proPage: 4 },
      },
    );
    const failEv = evaluateProCheckoutChooser(
      failUmami,
      subsResult,
      { period: "2026-12-10", now: Date.parse("2026-12-10T14:35:00Z") },
    );
    expect(failEv.verdict).toBe("INCONCLUSIVE");
    expect(failEv.needsAction).toBe(true);
    expect(failEv.immediateAlerts).toHaveLength(0);
    expect(failEv.guardrails.find((g) => g.id === "clerk_open_failures")?.triggered).toBe(true);

    // Partial failure (Convex subs failed, Umami succeeded): BROKEN still evaluates clerk_open_failures guardrail
    const partialBrokenEv = evaluateProCheckoutChooser(
      failUmami,
      errorAdapterResult("convex-table", { code: "query_failed", message: "db error", retryable: true }),
      { period: "2026-12-10", now: Date.parse("2026-12-10T14:35:00Z") },
    );
    expect(partialBrokenEv.verdict).toBe("BROKEN");
    expect(partialBrokenEv.guardrails.find((g) => g.id === "clerk_open_failures")?.triggered).toBe(true);

    // Final read on Dec 21 with elevated Clerk open failures preserves phase="final"
    const finalElevatedEv = evaluateProCheckoutChooser(
      failUmami,
      subsResult,
      { period: "2026-12-21", now: CHECKOUT_READOUT_END_MS + 1000 },
    );
    expect(finalElevatedEv.phase).toBe("final");
    expect(finalElevatedEv.verdict).toBe("INCONCLUSIVE");

    // Final read on Dec 21 with <10 proceeded choices and 11.1% open-failure rate MUST NOT pass
    const smallSampleFailFinal = evaluateProCheckoutChooser(
      makeUmamiResult(
        { "checkout-chooser-shown": 9, "checkout-auth-choice": 9, "checkout-auth-open-failed": 1 },
        { "checkout-auth-choice": { choice: { "sign-up": 9 } } },
        {},
        {
          "checkout-chooser-shown": { dashboard: 0, proPage: 9 },
          "checkout-auth-choice": { dashboard: 0, proPage: 9 },
          "checkout-auth-open-failed": { dashboard: 0, proPage: 1 },
        },
      ),
      subsResult,
      { period: "2026-12-21", now: CHECKOUT_READOUT_END_MS + 1000 },
    );
    expect(smallSampleFailFinal.verdict).toBe("INCONCLUSIVE");
    expect(smallSampleFailFinal.phase).toBe("final");

    // Final read on Dec 21 with heavy dashboard checkout-start traffic MUST NOT dilute /pro proceed rate,
    // and return-URL checkout-success / checkout-failed (which emit without surface="pro-page") MUST NOT read as 0.
    const finalEv = evaluateProCheckoutChooser(
      makeUmamiResult(
        {
          "checkout-start": 500,
          "checkout-chooser-shown": 100,
          "checkout-auth-choice": 95,
          "checkout-auth-shown": 70,
          "checkout-auth-dismissed": 12,
          "checkout-auth-open-failed": 1,
          "checkout-success": 20,
          "checkout-failed": 3,
        },
        {
          "checkout-start": { surface: { "pro-page": 110, "pro-resume": 30, dashboard: 360, "dashboard-resume": 4 } },
          "checkout-auth-choice": { choice: { "sign-up": 45, "sign-in": 30, cancel: 15, dismiss: 5 } },
        },
      ),
      subsResult,
      { period: "2026-12-21", now: CHECKOUT_READOUT_END_MS + 1000 },
    );
    expect(finalEv.verdict).toBe("PASS");
    expect(finalEv.phase).toBe("final");
    expect(finalEv.needsAction).toBe(true);
    expect(finalEv.primaryNumeric).toBeCloseTo(75.0, 1);
    expect(finalEv.snapshot?.startsProPage).toBe(110);
    const factsSlot = finalEv.detailSlots.find((s) => s.kind === "facts");
    expect(factsSlot?.kind === "facts" ? factsSlot.rows.find((r) => r.label === "checkout-start")?.value : "").toContain(
      "pro-page=110 · pro-resume=30 · dashboard=360 · dashboard-resume=4",
    );
    expect(factsSlot?.kind === "facts" ? factsSlot.rows.find((r) => r.label === "Paid conversions")?.value : "").toContain(
      "Umami return-URL success=20 / failed=3",
    );

    // Convex bounded by_creation_time query
    const t = convexTest(schema, modules);
    await t.run(async (ctx) => {
      await ctx.db.insert("subscriptions", {
        userId: "user_sub_1",
        dodoSubscriptionId: "sub_1",
        dodoProductId: "prod_1",
        planKey: "pro_monthly",
        status: "active",
        currentPeriodStart: Date.now(),
        currentPeriodEnd: Date.now() + 30 * DAY_MS,
        rawPayload: { secret: "DO_NOT_LEAK" },
        updatedAt: Date.now(),
      });
    });
    const queried = await t.query(internal.readouts.ledger.collectCheckoutSubscriptionsWindow, {
      startMs: Date.now() - 60_000,
      endMs: Date.now() + 60_000,
    });
    expect(queried.newSubscriptionsTotal).toBe(1);
    expect(queried.byPlanKey.pro_monthly).toBe(1);
    expect(JSON.stringify(queried)).not.toContain("DO_NOT_LEAK");
    expect(JSON.stringify(queried)).not.toContain("user_sub_1");
  });

  test("#11508 Analyst historical counts and #10455 HLS thresholds", async () => {
    const subs: ActivePayingSubscribersSummary = {
      asOfMs: ANALYST_ADOPTION_FINAL_MS,
      activePayingCount: 50,
      byPlanKey: { pro_monthly: 35, api_business: 15 },
      truncated: false,
    };
    const subsRes = okAdapterResult(
      "convex-table",
      subs,
      { complete: true, partial: false, truncated: false },
      { asOfMs: ANALYST_ADOPTION_FINAL_MS, ageMs: 0, stale: false },
    );

    // A large gate event count cannot establish exposure among unique non-paying sessions.
    const analystHighGateCount = evaluateWmAnalystAdoption(
      makeUmamiResult(
        { "analyst-question-sent": 85, "analyst-entry-click": 400, "gate-hit": 300 },
        {
          "analyst-question-sent": { tier: { pro: 60, business: 25 } },
          "analyst-entry-click": {
            tier: { free: 260, pro: 140 },
            surface: { "floating-hud": 290, "mobile-strip": 70, "command-palette": 40 },
            angle: { open: 310, situation: 60, risks: 30 },
          },
          "gate-hit": { feature: { "panel:chat-analyst": 260, "pro-banner": 40 } },
        },
        { "/dashboard": { visits: 2500, visitors: 1900, pageviews: 4000 } },
      ),
      subsRes,
      { period: "2026-W51", now: ANALYST_ADOPTION_FINAL_MS + 1000 },
    );
    expect(analystHighGateCount.verdict).toBe("INCONCLUSIVE");
    expect(analystHighGateCount.phase).toBe("final");
    expect(analystHighGateCount.primaryNumeric).toBeNull();
    expect(analystHighGateCount.cause).toContain("Historical comparison unavailable");
    expect(analystHighGateCount.snapshot).toMatchObject({
      dashboardVisits: 2500,
      questionsTotal: 85,
      entryClicksTotal: 400,
      chatAnalystGateHits: 260,
      uniqueNonPayingSessions: null,
      successfulOpens: null,
      distinctPayingAskers: null,
    });
    expect(ANALYST_USAGE_PROPERTY_SPLITS).toContainEqual({ event: "analyst-entry-click", propertyName: "surface" });
    expect(ANALYST_USAGE_PROPERTY_SPLITS).toContainEqual({ event: "analyst-entry-click", propertyName: "angle" });
    const analystFacts = analystHighGateCount.detailSlots.find((s) => s.kind === "facts");
    expect(analystFacts?.kind === "facts" ? analystFacts.rows.find((r) => r.label === "Entry surfaces")?.value : "").toBe(
      "command-palette=40 · floating-hud=290 · mobile-strip=70",
    );
    expect(analystFacts?.kind === "facts" ? analystFacts.rows.find((r) => r.label === "Entry angles")?.value : "").toBe(
      "open=310 · risks=30 · situation=60",
    );

    // A complete source with zero recorded sends still cannot score adoption.
    const analystZeroQ = evaluateWmAnalystAdoption(
      makeUmamiResult(
        { "analyst-question-sent": 0, "analyst-entry-click": 100, "gate-hit": 500 },
        { "gate-hit": { feature: { "panel:chat-analyst": 500 } } },
        { "/dashboard": { visits: 2500, visitors: 1900, pageviews: 4000 } },
      ),
      subsRes,
      { period: "2026-W51", now: ANALYST_ADOPTION_FINAL_MS + 1000 },
    );
    expect(analystZeroQ.verdict).toBe("INCONCLUSIVE");
    expect(analystZeroQ.snapshot).toMatchObject({ questionsTotal: 0, distinctPayingAskers: null });

    // Incomplete path coverage MUST block PASS/KILL and return INCONCLUSIVE running
    const incompleteAnalystUmami = makeUmamiResult(
      { "analyst-question-sent": 50, "analyst-entry-click": 200, "gate-hit": 150 },
      { "gate-hit": { feature: { "panel:chat-analyst": 150 } } },
      { "/dashboard": { visits: 1200, visitors: 900, pageviews: 2000 } },
    );
    incompleteAnalystUmami.coverage = {
      complete: false,
      partial: true,
      truncated: true,
      notes: ["umami path (2026-12-10) hit 5000-row cap without finding: /dashboard"],
    };
    const analystIncomplete = evaluateWmAnalystAdoption(
      incompleteAnalystUmami,
      subsRes,
      { period: "2026-W51", now: ANALYST_ADOPTION_FINAL_MS + 1000 },
    );
    expect(analystIncomplete.verdict).toBe("INCONCLUSIVE");
    expect(analystIncomplete.phase).toBe("running");
    expect(analystIncomplete.needsAction).toBe(true);
    expect(analystIncomplete.snapshot).toMatchObject({ dashboardVisits: null, entryClicksTotal: null });

    const emptyUmami = makeUmamiResult({}, {}, {
      "/dashboard": { visits: 0, visitors: 0, pageviews: 0 },
    });
    const finalOpts = { period: "2026-12-14", now: ANALYST_ADOPTION_FINAL_MS };
    const analystEmpty = evaluateWmAnalystAdoption(emptyUmami, subsRes, finalOpts);
    expect(analystEmpty.verdict).toBe("INCONCLUSIVE");
    expect(analystEmpty.primaryNumeric).toBeNull();
    expect(analystEmpty.snapshot).toMatchObject({ dashboardVisits: 0, successfulOpens: null });

    const analystIncompleteSubs = evaluateWmAnalystAdoption(
      emptyUmami,
      { ...subsRes, value: { ...subs, truncated: true } },
      finalOpts,
    );
    expect(analystIncompleteSubs.phase).toBe("running");
    expect(analystIncompleteSubs.snapshot).toMatchObject({ dashboardVisits: 0, activePayingCount: null });

    // Repeat attempts, failed attempts and reloads have no joinable IDs in these totals.
    const analystNoInflation = evaluateWmAnalystAdoption(
      makeUmamiResult(
        { "analyst-question-sent": 20, "analyst-entry-click": 200, "gate-hit": 50 },
        {
          "analyst-entry-click": { tier: { free: 200 } },
          "gate-hit": { feature: { "panel:chat-analyst": 50 } },
        },
        { "/dashboard": { visits: 2000, visitors: 1500, pageviews: 3000 } },
      ),
      subsRes,
      { period: "2026-W51", now: ANALYST_ADOPTION_FINAL_MS + 1000 },
    );
    expect(analystNoInflation.verdict).toBe("INCONCLUSIVE");
    expect(analystNoInflation.phase).toBe("final");
    expect(analystNoInflation.primaryNumeric).toBeNull();
    expect(analystNoInflation.snapshot).toMatchObject({ entryClicksTotal: 200, successfulOpens: null });

    // The historical readout waits for the full window before requesting a decision.
    const analystMidWindow = evaluateWmAnalystAdoption(
      makeUmamiResult(
        { "analyst-question-sent": 32, "analyst-entry-click": 821, "gate-hit": 1487 },
        {
          "analyst-question-sent": { tier: { pro: 15, business: 17 } },
          "analyst-entry-click": { tier: { anonymous: 646, free: 143, pro: 15, business: 17 } },
          "gate-hit": { feature: { "panel:chat-analyst": 1487 } },
        },
        { "/dashboard": { visits: 26650, visitors: 19000, pageviews: 400000 } },
      ),
      subsRes,
      { period: "2026-W49", now: Date.parse("2026-12-02T09:48:00Z") },
    );
    expect(analystMidWindow.verdict).toBe("INCONCLUSIVE");
    expect(analystMidWindow.phase).toBe("running");
    expect(analystMidWindow.needsAction).toBe(false);
    expect(analystMidWindow.cause).toContain("Day 3/14");

    // Convex active paying subscribers query counts paid subscriptions only (excludes complimentary entitlements & expired subs)
    const t = convexTest(schema, modules);
    const now = Date.parse("2026-12-14T14:35:00Z");
    await t.run(async (ctx) => {
      // Complimentary entitlement with NO paid subscription row -> MUST NOT be counted
      await ctx.db.insert("entitlements", {
        userId: "u_comp_only",
        planKey: "pro_monthly",
        features: getEntitlementFeatures("pro_monthly"),
        validUntil: now + 90 * DAY_MS,
        compUntil: now + 90 * DAY_MS,
        compPlanKey: "pro_monthly",
        updatedAt: now,
      });
      // Active paid subscription -> counted
      await ctx.db.insert("subscriptions", {
        userId: "u_paid_active",
        dodoSubscriptionId: "sub_active",
        dodoProductId: "prod_pro",
        planKey: "pro_monthly",
        status: "active",
        currentPeriodStart: now - 5 * DAY_MS,
        currentPeriodEnd: now + 25 * DAY_MS,
        rawPayload: {},
        updatedAt: now,
      });
      // Second active subscription for same user -> deduplicated to 1 user
      await ctx.db.insert("subscriptions", {
        userId: "u_paid_active",
        dodoSubscriptionId: "sub_active_2",
        dodoProductId: "prod_pro_annual",
        planKey: "pro_annual",
        status: "active",
        currentPeriodStart: now - 2 * DAY_MS,
        currentPeriodEnd: now + 360 * DAY_MS,
        rawPayload: {},
        updatedAt: now,
      });
      // Cancelled but still paid-through -> counted
      await ctx.db.insert("subscriptions", {
        userId: "u_paid_cancelled_live",
        dodoSubscriptionId: "sub_cancel_live",
        dodoProductId: "prod_pro",
        planKey: "pro_monthly",
        status: "cancelled",
        currentPeriodStart: now - 20 * DAY_MS,
        currentPeriodEnd: now + 10 * DAY_MS,
        rawPayload: {},
        updatedAt: now,
      });
      // Cancelled and expired -> NOT counted
      await ctx.db.insert("subscriptions", {
        userId: "u_expired",
        dodoSubscriptionId: "sub_expired",
        dodoProductId: "prod_pro",
        planKey: "pro_monthly",
        status: "cancelled",
        currentPeriodStart: now - 40 * DAY_MS,
        currentPeriodEnd: now - 10 * DAY_MS,
        rawPayload: {},
        updatedAt: now,
      });
    });
    const activeSubs = await t.query(internal.readouts.ledger.collectActivePayingSubscribersCount, { now });
    expect(activeSubs.activePayingCount).toBe(2);

    // #10455 / #12382 Bloomberg HLS: exact joint count (slot=live-news/bloomberg AND outcome=hls-fatal)
    // Reproduces #12382 real window where marginals (3,921 bloomberg, 813 hls-fatal) previously forced
    // Fréchet upper bound 1.20% -> INCONCLUSIVE even though real joint count 312/67,963 = 0.46% < 1.0% PASS.
    const bbgPass = evaluateLiveNewsBloombergHls(
      makeUmamiResult(
        { "live-video-attempt-failed": 24795 },
        {
          "live-video-attempt-failed": {
            slot: { "live-news/bloomberg": 3921, "live-news/sky": 2100 },
            outcome: { "hls-fatal": 813, timeout: 5000 },
          },
        },
        { "/dashboard": { visits: 67963, visitors: 48000, pageviews: 110000 } },
        {},
        { [BLOOMBERG_HLS_FATAL_JOINT_FILTER_ID]: 312 },
      ),
      { period: "2026-W50", now },
    );
    expect(bbgPass.verdict).toBe("PASS");
    expect(bbgPass.phase).toBe("final");
    expect(bbgPass.primaryNumeric).toBeCloseTo((312 / 67963) * 100, 3);
    expect(bbgPass.primaryValue).toBe("0.46% (312/67,963)");
    expect(bbgPass.nextAction).toContain("#10455");
    expect(bbgPass.guardrails.find((g) => g.id === "bloomberg_all_failures")?.triggered).toBe(true);
    const bbgFacts = bbgPass.detailSlots.find((s) => s.kind === "facts");
    expect(bbgFacts?.kind === "facts" ? bbgFacts.rows[0] : null).toEqual({
      label: "Bloomberg hls-fatal",
      value: "0.46% (312 / 67,963 /dashboard visits)",
    });

    // Insufficient /dashboard visits (< 1,000) -> INCONCLUSIVE running, needsAction=false
    const bbgLowSample = evaluateLiveNewsBloombergHls(
      makeUmamiResult(
        { "live-video-attempt-failed": 20 },
        {
          "live-video-attempt-failed": {
            slot: { "live-news/bloomberg": 10 },
            outcome: { "hls-fatal": 5 },
          },
        },
        { "/dashboard": { visits: 500, visitors: 400, pageviews: 900 } },
        {},
        { [BLOOMBERG_HLS_FATAL_JOINT_FILTER_ID]: 2 },
      ),
      { period: "2026-W50", now },
    );
    expect(bbgLowSample.verdict).toBe("INCONCLUSIVE");
    expect(bbgLowSample.phase).toBe("running");
    expect(bbgLowSample.needsAction).toBe(false);

    // Missing joint count MUST fail closed as BROKEN rather than silently treating undefined as 0% PASS
    const bbgMissingJoint = evaluateLiveNewsBloombergHls(
      makeUmamiResult(
        { "live-video-attempt-failed": 60 },
        {
          "live-video-attempt-failed": {
            slot: { "live-news/bloomberg": 30, "live-news/sky": 30 },
            outcome: { "hls-fatal": 30, "video:timeout": 30 },
          },
        },
        { "/dashboard": { visits: 2000, visitors: 1600, pageviews: 3100 } },
      ),
      { period: "2026-W50", now },
    );
    expect(bbgMissingJoint.verdict).toBe("BROKEN");
    expect(bbgMissingJoint.needsAction).toBe(true);

    // Incomplete coverage (path or event-data pagination cap) MUST block PASS/KILL on Bloomberg HLS
    const incompleteBbgUmami = makeUmamiResult(
      { "live-video-attempt-failed": 50000 },
      {
        "live-video-attempt-failed": {
          slot: { "live-news/bloomberg": 100 },
          outcome: { "hls-fatal": 50 },
        },
      },
      { "/dashboard": { visits: 10000, visitors: 8000, pageviews: 20000 } },
      {},
      { [BLOOMBERG_HLS_FATAL_JOINT_FILTER_ID]: 5 },
    );
    incompleteBbgUmami.coverage = {
      complete: false,
      partial: true,
      truncated: true,
      notes: ["umami event-data (2026-12-10 live-video-attempt-failed) hit 30000-event cap (total=50000)"],
    };
    const bbgIncomplete = evaluateLiveNewsBloombergHls(incompleteBbgUmami, { period: "2026-W50", now });
    expect(bbgIncomplete.verdict).toBe("INCONCLUSIVE");
    expect(bbgIncomplete.phase).toBe("running");
    expect(bbgIncomplete.needsAction).toBe(true);

    // Joint rate >= 1.0% (25/2000 = 1.25%) -> KILL running
    const bbgKill = evaluateLiveNewsBloombergHls(
      makeUmamiResult(
        { "live-video-attempt-failed": 180 },
        {
          "live-video-attempt-failed": {
            slot: { "live-news/bloomberg": 150, "live-news/sky": 30 },
            outcome: { "hls-fatal": 120, "video:timeout": 60 },
          },
        },
        { "/dashboard": { visits: 2000, visitors: 1600, pageviews: 3100 } },
        {},
        { [BLOOMBERG_HLS_FATAL_JOINT_FILTER_ID]: 25 },
      ),
      { period: "2026-W50", now },
    );
    expect(bbgKill.verdict).toBe("KILL");
    expect(bbgKill.phase).toBe("running");
    expect(bbgKill.primaryValue).toBe("1.25% (25/2,000)");
    expect(bbgKill.primaryNumeric).toBeCloseTo(1.25, 3);

    // End-to-end liveNewsBloombergHlsSpec.evaluate wired through fetchUmamiDailyEvents (/event-data joint scan)
    expect(liveNewsBloombergHlsSpec.specVersion).toBe(2);
    const bbgEndToEnd = await liveNewsBloombergHlsSpec.evaluate({
      now: Date.parse("2026-12-10T02:00:00Z"),
      date: "2026-12-10",
      period: "2026-W50",
      budgetMs: 30_000,
      env: { UMAMI_API_USERNAME: "u", UMAMI_API_PASSWORD: "p" },
      fetchImpl: async (url) => {
        if (url.endsWith("/api/auth/login")) {
          return new Response(JSON.stringify({ token: "tok" }), { status: 200 });
        }
        if (url.includes("/metrics/expanded?type=path")) {
          return new Response(
            JSON.stringify([{ name: "/dashboard", visits: 1000, visitors: 800, pageviews: "1500" }]),
            { status: 200 },
          );
        }
        if (url.includes("/metrics?")) {
          // 1 slice per day across 8 UTC slices -> 8,000 /dashboard visits total; emit events only on first slice
          const isFirstSlice = url.includes(`startAt=${Date.parse("2026-12-03T02:00:00Z")}`);
          return new Response(
            JSON.stringify(isFirstSlice ? [{ x: "live-video-attempt-failed", y: 3 }] : []),
            { status: 200 },
          );
        }
        if (url.includes("/event-data/values") && url.includes("propertyName=slot")) {
          return new Response(
            JSON.stringify([
              { value: "live-news/bloomberg", total: 2 },
              { value: "live-news/sky", total: 1 },
            ]),
            { status: 200 },
          );
        }
        if (url.includes("/event-data/values") && url.includes("propertyName=outcome")) {
          return new Response(
            JSON.stringify([
              { value: "hls-fatal", total: 2 },
              { value: "timeout", total: 1 },
            ]),
            { status: 200 },
          );
        }
        if (url.includes("/event-data?")) {
          return new Response(
            JSON.stringify({
              count: 3,
              page: 1,
              pageSize: 2000,
              data: [
                {
                  eventId: "e1",
                  eventName: "live-video-attempt-failed",
                  eventProperties: [
                    { dataKey: "slot", stringValue: "live-news/bloomberg", numberValue: null, dateValue: null, dataType: 1 },
                    { dataKey: "outcome", stringValue: "hls-fatal", numberValue: null, dateValue: null, dataType: 1 },
                  ],
                },
                {
                  eventId: "e2",
                  eventName: "live-video-attempt-failed",
                  eventProperties: [
                    { dataKey: "slot", stringValue: "live-news/bloomberg", numberValue: null, dateValue: null, dataType: 1 },
                    { dataKey: "outcome", stringValue: "timeout", numberValue: null, dateValue: null, dataType: 1 },
                  ],
                },
                {
                  eventId: "e3",
                  eventName: "live-video-attempt-failed",
                  eventProperties: [
                    { dataKey: "slot", stringValue: "live-news/sky", numberValue: null, dateValue: null, dataType: 1 },
                    { dataKey: "outcome", stringValue: "hls-fatal", numberValue: null, dateValue: null, dataType: 1 },
                  ],
                },
              ],
            }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify([]), { status: 200 });
      },
    });
    expect(bbgEndToEnd.verdict).toBe("PASS");
    expect(bbgEndToEnd.phase).toBe("final");
    expect(bbgEndToEnd.primaryValue).toBe("0.01% (1/8,000)");
  });

  test("fetchUmamiDailyEvents supports propertySplits and exactPaths including string pageviews from metrics/expanded", async () => {
    const startMs = Date.parse("2026-12-01T00:00:00Z");
    const endMs = Date.parse("2026-12-02T00:00:00Z");

    const res = await fetchUmamiDailyEvents({
      windowStartMs: startMs,
      windowEndMs: endMs,
      eventNames: ["checkout-auth-choice"],
      propertySplits: [{ event: "checkout-auth-choice", propertyName: "choice" }],
      exactPaths: ["/dashboard"],
      username: "u",
      password: "p",
      now: endMs,
      fetchImpl: async (url) => {
        if (url.endsWith("/api/auth/login")) {
          return new Response(JSON.stringify({ token: "tok" }), { status: 200 });
        }
        if (url.includes("/metrics/expanded?type=path")) {
          return new Response(
            JSON.stringify([
              // Real Umami metrics/expanded returns pageviews as a numeric string ("5002")
              { name: "/dashboard", visits: 1200, visitors: 900, pageviews: "5002" },
              { name: "/pro", visits: 300, visitors: 250, pageviews: "400" },
            ]),
            { status: 200 },
          );
        }
        if (url.includes("/event-data/values")) {
          return new Response(
            JSON.stringify([
              { value: "sign-up", total: 14 },
              { value: "cancel", total: 6 },
            ]),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify([{ x: "checkout-auth-choice", y: 20 }]), { status: 200 });
      },
    });

    expect(res.error).toBeNull();
    expect(res.value?.totals["checkout-auth-choice"]).toBe(20);
    expect(res.value?.totalsByProperty?.["checkout-auth-choice"]?.choice).toEqual({
      "sign-up": 14,
      cancel: 6,
    });
    expect(res.value?.totalsByPath?.["/dashboard"]).toEqual({
      visits: 1200,
      visitors: 900,
      pageviews: 5002,
    });
  });

  test("fetchUmamiDailyEvents counts jointPropertyFilters across paginated /event-data with eventId dedup and truncation coverage", async () => {
    const startMs = Date.parse("2026-12-01T00:00:00Z");
    const day2Ms = startMs + DAY_MS;
    const endMs = startMs + 2 * DAY_MS;
    const requestedUrls: string[] = [];

    const res = await fetchUmamiDailyEvents({
      windowStartMs: startMs,
      windowEndMs: endMs,
      eventNames: ["live-video-attempt-failed"],
      jointPropertyFilters: [
        {
          id: "bloomberg_hls_fatal",
          event: "live-video-attempt-failed",
          match: { slot: "live-news/bloomberg", outcome: "hls-fatal" },
        },
        {
          id: "bloomberg_code_150",
          event: "live-video-attempt-failed",
          match: { slot: "live-news/bloomberg", code: "150" },
        },
      ],
      username: "u",
      password: "p",
      now: endMs,
      fetchImpl: async (url) => {
        requestedUrls.push(url);
        if (url.endsWith("/api/auth/login")) {
          return new Response(JSON.stringify({ token: "tok" }), { status: 200 });
        }
        if (url.includes("/metrics?")) {
          // Day 1 has 4 events; Day 2 has 0 events (must skip /event-data on Day 2)
          const count = url.includes(`startAt=${startMs}`) ? 4 : 0;
          return new Response(
            JSON.stringify(count > 0 ? [{ x: "live-video-attempt-failed", y: count }] : []),
            { status: 200 },
          );
        }
        if (url.includes("/event-data?")) {
          if (url.includes("page=1")) {
            // Simulate server enforcing pageSize=2 across 4 events
            return new Response(
              JSON.stringify({
                count: 4,
                page: 1,
                pageSize: 2,
                data: [
                  {
                    eventId: "ev-1",
                    eventName: "live-video-attempt-failed",
                    eventProperties: [
                      { dataKey: "slot", stringValue: "live-news/bloomberg", numberValue: null, dateValue: null, dataType: 1 },
                      { dataKey: "outcome", stringValue: "hls-fatal", numberValue: null, dateValue: null, dataType: 1 },
                    ],
                  },
                  {
                    // Same slot, different outcome -> must NOT match bloomberg_hls_fatal; numeric code=150 matches bloomberg_code_150
                    eventId: "ev-2",
                    eventName: "live-video-attempt-failed",
                    eventProperties: [
                      { dataKey: "slot", stringValue: "live-news/bloomberg", numberValue: null, dateValue: null, dataType: 1 },
                      { dataKey: "outcome", stringValue: "timeout", numberValue: null, dateValue: null, dataType: 1 },
                      { dataKey: "code", stringValue: "150.0000", numberValue: null, dateValue: null, dataType: 2 },
                    ],
                  },
                ],
              }),
              { status: 200 },
            );
          }
          // Page 2 repeats ev-1 (live DESC offset drift), includes an unrelated eventName item (must skip), plus ev-3 & ev-4
          return new Response(
            JSON.stringify({
              count: 4,
              page: 2,
              pageSize: 2,
              data: [
                {
                  eventId: "ev-1",
                  eventName: "live-video-attempt-failed",
                  eventProperties: [
                    { dataKey: "slot", stringValue: "live-news/bloomberg", numberValue: null, dateValue: null, dataType: 1 },
                    { dataKey: "outcome", stringValue: "hls-fatal", numberValue: null, dateValue: null, dataType: 1 },
                  ],
                },
                {
                  eventId: "ev-other",
                  eventName: "other-event",
                  eventProperties: [
                    { dataKey: "slot", stringValue: "live-news/bloomberg", numberValue: null, dateValue: null, dataType: 1 },
                    { dataKey: "outcome", stringValue: "hls-fatal", numberValue: null, dateValue: null, dataType: 1 },
                  ],
                },
                {
                  eventId: "ev-3",
                  eventName: "live-video-attempt-failed",
                  eventProperties: [
                    { dataKey: "slot", stringValue: "live-news/sky", numberValue: null, dateValue: null, dataType: 1 },
                    { dataKey: "outcome", stringValue: "hls-fatal", numberValue: null, dateValue: null, dataType: 1 },
                  ],
                },
                {
                  eventId: "ev-4",
                  eventName: "live-video-attempt-failed",
                  eventProperties: [
                    { dataKey: "slot", stringValue: "live-news/bloomberg", numberValue: null, dateValue: null, dataType: 1 },
                    { dataKey: "outcome", stringValue: "hls-fatal", numberValue: null, dateValue: null, dataType: 1 },
                  ],
                },
              ],
            }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify([]), { status: 200 });
      },
    });

    expect(res.error).toBeNull();
    expect(res.coverage.complete).toBe(true);
    expect(res.coverage.truncated).toBe(false);
    // ev-1 (deduped) + ev-4 = 2 joint matches (NOT 3 from duplicate ev-1, NOT 3 from ev-3 sky hls-fatal)
    expect(res.value?.totalsByJointFilter).toEqual({
      bloomberg_hls_fatal: 2,
      bloomberg_code_150: 1,
    });
    expect(res.value?.days[0]?.byJointFilter).toEqual({
      bloomberg_hls_fatal: 2,
      bloomberg_code_150: 1,
    });
    expect(res.value?.days[1]?.byJointFilter).toEqual({
      bloomberg_hls_fatal: 0,
      bloomberg_code_150: 0,
    });
    // Two joint filters on the same event share a single paginated scan on day 1 (2 pages) and skip day 2 (0 count)
    const eventDataUrls = requestedUrls.filter((u) => u.includes("/event-data?"));
    expect(eventDataUrls).toHaveLength(2);
    expect(eventDataUrls.some((u) => u.includes(`startAt=${day2Ms}`))).toBe(false);

    // Truncation: when total count exceeds MAX_EVENT_DATA_PAGES * effectivePageSize, coverage becomes incomplete/truncated
    const truncRes = await fetchUmamiDailyEvents({
      windowStartMs: startMs,
      windowEndMs: day2Ms,
      eventNames: ["live-video-attempt-failed"],
      jointPropertyFilters: [
        {
          id: "bloomberg_hls_fatal",
          event: "live-video-attempt-failed",
          match: { slot: "live-news/bloomberg", outcome: "hls-fatal" },
        },
      ],
      username: "u",
      password: "p",
      now: day2Ms,
      fetchImpl: async (url) => {
        if (url.endsWith("/api/auth/login")) {
          return new Response(JSON.stringify({ token: "tok" }), { status: 200 });
        }
        if (url.includes("/metrics?")) {
          return new Response(JSON.stringify([{ x: "live-video-attempt-failed", y: 50000 }]), { status: 200 });
        }
        if (url.includes("/event-data?")) {
          const pageMatch = url.match(/page=(\d+)/);
          const page = pageMatch ? Number(pageMatch[1]) : 1;
          return new Response(
            JSON.stringify({
              count: 50000,
              page,
              pageSize: 2,
              data: [
                {
                  eventId: `ev-${page}-a`,
                  eventName: "live-video-attempt-failed",
                  eventProperties: [
                    { dataKey: "slot", stringValue: "live-news/bloomberg", numberValue: null, dateValue: null, dataType: 1 },
                    { dataKey: "outcome", stringValue: "hls-fatal", numberValue: null, dateValue: null, dataType: 1 },
                  ],
                },
              ],
            }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify([]), { status: 200 });
      },
    });
    expect(truncRes.error).toBeNull();
    expect(truncRes.coverage.complete).toBe(false);
    expect(truncRes.coverage.partial).toBe(true);
    expect(truncRes.coverage.truncated).toBe(true);
    expect(truncRes.coverage.notes.some((n) => n.includes("event-data"))).toBe(true);

    // Malformed /event-data shape fails closed with unexpected_shape
    const badShapeRes = await fetchUmamiDailyEvents({
      windowStartMs: startMs,
      windowEndMs: day2Ms,
      eventNames: ["live-video-attempt-failed"],
      jointPropertyFilters: [
        {
          id: "bloomberg_hls_fatal",
          event: "live-video-attempt-failed",
          match: { slot: "live-news/bloomberg", outcome: "hls-fatal" },
        },
      ],
      username: "u",
      password: "p",
      now: day2Ms,
      fetchImpl: async (url) => {
        if (url.endsWith("/api/auth/login")) {
          return new Response(JSON.stringify({ token: "tok" }), { status: 200 });
        }
        if (url.includes("/metrics?")) {
          return new Response(JSON.stringify([{ x: "live-video-attempt-failed", y: 3 }]), { status: 200 });
        }
        if (url.includes("/event-data?")) {
          return new Response(JSON.stringify({ count: 3, data: "not-an-array" }), { status: 200 });
        }
        return new Response(JSON.stringify([]), { status: 200 });
      },
    });
    expect(badShapeRes.value).toBeNull();
    expect(badShapeRes.error?.code).toBe("unexpected_shape");

    // Empty page 1 when count > 0 MUST mark coverage incomplete/truncated (never break on page*pageSize >= count)
    const emptyPage1Res = await fetchUmamiDailyEvents({
      windowStartMs: startMs,
      windowEndMs: day2Ms,
      eventNames: ["live-video-attempt-failed"],
      jointPropertyFilters: [
        {
          id: "bloomberg_hls_fatal",
          event: "live-video-attempt-failed",
          match: { slot: "live-news/bloomberg", outcome: "hls-fatal" },
        },
      ],
      username: "u",
      password: "p",
      now: day2Ms,
      fetchImpl: async (url) => {
        if (url.endsWith("/api/auth/login")) return new Response(JSON.stringify({ token: "tok" }), { status: 200 });
        if (url.includes("/metrics?")) {
          return new Response(JSON.stringify([{ x: "live-video-attempt-failed", y: 10 }]), { status: 200 });
        }
        return new Response(JSON.stringify({ count: 10, page: 1, pageSize: 2000, data: [] }), { status: 200 });
      },
    });
    expect(emptyPage1Res.error).toBeNull();
    expect(emptyPage1Res.coverage.complete).toBe(false);
    expect(emptyPage1Res.coverage.truncated).toBe(true);
    expect(emptyPage1Res.coverage.notes.some((n) => n.includes("returned empty page 1"))).toBe(true);

    // Non-empty rows returned with count=0 (count/data race on live slice) MUST mark coverage incomplete/truncated
    const zeroCountWithRowsRes = await fetchUmamiDailyEvents({
      windowStartMs: startMs,
      windowEndMs: day2Ms,
      eventNames: ["live-video-attempt-failed"],
      jointPropertyFilters: [
        {
          id: "bloomberg_hls_fatal",
          event: "live-video-attempt-failed",
          match: { slot: "live-news/bloomberg", outcome: "hls-fatal" },
        },
      ],
      username: "u",
      password: "p",
      now: day2Ms,
      fetchImpl: async (url) => {
        if (url.endsWith("/api/auth/login")) return new Response(JSON.stringify({ token: "tok" }), { status: 200 });
        if (url.includes("/metrics?")) {
          return new Response(JSON.stringify([{ x: "live-video-attempt-failed", y: 1 }]), { status: 200 });
        }
        return new Response(
          JSON.stringify({
            count: 0,
            page: 1,
            pageSize: 2000,
            data: [
              {
                eventId: "race-1",
                eventName: "live-video-attempt-failed",
                eventProperties: [
                  { dataKey: "slot", stringValue: "live-news/bloomberg", numberValue: null, dateValue: null, dataType: 1 },
                  { dataKey: "outcome", stringValue: "hls-fatal", numberValue: null, dateValue: null, dataType: 1 },
                ],
              },
            ],
          }),
          { status: 200 },
        );
      },
    });
    expect(zeroCountWithRowsRes.error).toBeNull();
    expect(zeroCountWithRowsRes.coverage.complete).toBe(false);
    expect(zeroCountWithRowsRes.coverage.truncated).toBe(true);
    expect(zeroCountWithRowsRes.coverage.notes.some((n) => n.includes("returned 1 rows with count=0"))).toBe(true);

    // Short page without pageSize (or echoing pageSize=2000) advances by actual rows read, and repeated page fails closed
    let shortPageCalls = 0;
    const shortPageRes = await fetchUmamiDailyEvents({
      windowStartMs: startMs,
      windowEndMs: day2Ms,
      eventNames: ["live-video-attempt-failed"],
      jointPropertyFilters: [
        {
          id: "bloomberg_hls_fatal",
          event: "live-video-attempt-failed",
          match: { slot: "live-news/bloomberg", outcome: "hls-fatal" },
        },
      ],
      username: "u",
      password: "p",
      now: day2Ms,
      fetchImpl: async (url) => {
        if (url.endsWith("/api/auth/login")) return new Response(JSON.stringify({ token: "tok" }), { status: 200 });
        if (url.includes("/metrics?")) {
          return new Response(JSON.stringify([{ x: "live-video-attempt-failed", y: 2 }]), { status: 200 });
        }
        shortPageCalls++;
        // Server omits pageSize and returns only 1 row per page for count=2
        return new Response(
          JSON.stringify({
            count: 2,
            page: shortPageCalls,
            data: [
              {
                eventId: `short-${shortPageCalls}`,
                eventName: "live-video-attempt-failed",
                eventProperties: [
                  { dataKey: "slot", stringValue: "live-news/bloomberg", numberValue: null, dateValue: null, dataType: 1 },
                  { dataKey: "outcome", stringValue: "hls-fatal", numberValue: null, dateValue: null, dataType: 1 },
                ],
              },
            ],
          }),
          { status: 200 },
        );
      },
    });
    expect(shortPageRes.error).toBeNull();
    expect(shortPageRes.coverage.complete).toBe(true);
    expect(shortPageRes.value?.totalsByJointFilter?.bloomberg_hls_fatal).toBe(2);
    expect(shortPageCalls).toBe(2);

    // Non-advancing page (server repeats page 1 eventIds on page 2) marks truncated instead of exiting complete
    const repeatedPageRes = await fetchUmamiDailyEvents({
      windowStartMs: startMs,
      windowEndMs: day2Ms,
      eventNames: ["live-video-attempt-failed"],
      jointPropertyFilters: [
        {
          id: "bloomberg_hls_fatal",
          event: "live-video-attempt-failed",
          match: { slot: "live-news/bloomberg", outcome: "hls-fatal" },
        },
      ],
      username: "u",
      password: "p",
      now: day2Ms,
      fetchImpl: async (url) => {
        if (url.endsWith("/api/auth/login")) return new Response(JSON.stringify({ token: "tok" }), { status: 200 });
        if (url.includes("/metrics?")) {
          return new Response(JSON.stringify([{ x: "live-video-attempt-failed", y: 4 }]), { status: 200 });
        }
        const page = Number(url.match(/page=(\d+)/)?.[1] ?? "1");
        return new Response(
          JSON.stringify({
            count: 4,
            page,
            data: [
              {
                eventId: "stuck-1",
                eventName: "live-video-attempt-failed",
                eventProperties: [
                  { dataKey: "slot", stringValue: "live-news/bloomberg", numberValue: null, dateValue: null, dataType: 1 },
                  { dataKey: "outcome", stringValue: "hls-fatal", numberValue: null, dateValue: null, dataType: 1 },
                ],
              },
            ],
          }),
          { status: 200 },
        );
      },
    });
    expect(repeatedPageRes.error).toBeNull();
    expect(repeatedPageRes.coverage.complete).toBe(false);
    expect(repeatedPageRes.coverage.truncated).toBe(true);
    expect(repeatedPageRes.coverage.notes.some((n) => n.includes("yielded 0 new events"))).toBe(true);

    // Partly overlapping final page (live insert shifts page offsets so rowsRead >= count while unique seen < count)
    // MUST mark coverage incomplete/truncated so an unread event cannot produce a false final PASS
    const overlapDriftRes = await fetchUmamiDailyEvents({
      windowStartMs: startMs,
      windowEndMs: day2Ms,
      eventNames: ["live-video-attempt-failed"],
      jointPropertyFilters: [
        {
          id: "bloomberg_hls_fatal",
          event: "live-video-attempt-failed",
          match: { slot: "live-news/bloomberg", outcome: "hls-fatal" },
        },
      ],
      username: "u",
      password: "p",
      now: day2Ms,
      fetchImpl: async (url) => {
        if (url.endsWith("/api/auth/login")) return new Response(JSON.stringify({ token: "tok" }), { status: 200 });
        if (url.includes("/metrics?")) {
          return new Response(JSON.stringify([{ x: "live-video-attempt-failed", y: 3 }]), { status: 200 });
        }
        if (url.includes("page=1")) {
          return new Response(
            JSON.stringify({
              count: 3,
              page: 1,
              pageSize: 2,
              data: [
                {
                  eventId: "ev-A",
                  eventName: "live-video-attempt-failed",
                  eventProperties: [
                    { dataKey: "slot", stringValue: "live-news/sky", numberValue: null, dateValue: null, dataType: 1 },
                    { dataKey: "outcome", stringValue: "timeout", numberValue: null, dateValue: null, dataType: 1 },
                  ],
                },
                {
                  eventId: "ev-B",
                  eventName: "live-video-attempt-failed",
                  eventProperties: [
                    { dataKey: "slot", stringValue: "live-news/sky", numberValue: null, dateValue: null, dataType: 1 },
                    { dataKey: "outcome", stringValue: "timeout", numberValue: null, dateValue: null, dataType: 1 },
                  ],
                },
              ],
            }),
            { status: 200 },
          );
        }
        // New event ev-X arrives at front; page 2 returns [ev-B (dup), ev-C] with count=4 (4 rows read, only 3 unique)
        return new Response(
          JSON.stringify({
            count: 4,
            page: 2,
            pageSize: 2,
            data: [
              {
                eventId: "ev-B",
                eventName: "live-video-attempt-failed",
                eventProperties: [
                  { dataKey: "slot", stringValue: "live-news/sky", numberValue: null, dateValue: null, dataType: 1 },
                  { dataKey: "outcome", stringValue: "timeout", numberValue: null, dateValue: null, dataType: 1 },
                ],
              },
              {
                eventId: "ev-C",
                eventName: "live-video-attempt-failed",
                eventProperties: [
                  { dataKey: "slot", stringValue: "live-news/sky", numberValue: null, dateValue: null, dataType: 1 },
                  { dataKey: "outcome", stringValue: "timeout", numberValue: null, dateValue: null, dataType: 1 },
                ],
              },
            ],
          }),
          { status: 200 },
        );
      },
    });
    expect(overlapDriftRes.error).toBeNull();
    expect(overlapDriftRes.coverage.complete).toBe(false);
    expect(overlapDriftRes.coverage.truncated).toBe(true);
    expect(overlapDriftRes.coverage.notes.some((n) => n.includes("saw 3 unique events across 4 rows"))).toBe(true);

    // Invalid jointPropertyFilters (duplicate id or empty match) fails closed with invalid_filter
    const dupFilterRes = await fetchUmamiDailyEvents({
      windowStartMs: startMs,
      windowEndMs: day2Ms,
      eventNames: ["live-video-attempt-failed"],
      jointPropertyFilters: [
        { id: "dup", event: "live-video-attempt-failed", match: { slot: "a" } },
        { id: "dup", event: "live-video-attempt-failed", match: { slot: "b" } },
      ],
      username: "u",
      password: "p",
      now: day2Ms,
      fetchImpl: async () => new Response(JSON.stringify({ token: "tok" }), { status: 200 }),
    });
    expect(dupFilterRes.value).toBeNull();
    expect(dupFilterRes.error?.code).toBe("invalid_filter");

    const emptyMatchRes = await fetchUmamiDailyEvents({
      windowStartMs: startMs,
      windowEndMs: day2Ms,
      eventNames: ["live-video-attempt-failed"],
      jointPropertyFilters: [{ id: "empty", event: "live-video-attempt-failed", match: {} }],
      username: "u",
      password: "p",
      now: day2Ms,
      fetchImpl: async () => new Response(JSON.stringify({ token: "tok" }), { status: 200 }),
    });
    expect(emptyMatchRes.value).toBeNull();
    expect(emptyMatchRes.error?.code).toBe("invalid_filter");
  });

  test("fetchUmamiDailyEvents preserves chronological day order and bounded concurrency across multi-day slices", async () => {
    const startMs = Date.parse("2026-11-30T00:00:00Z");
    const endMs = Date.parse("2026-12-03T00:00:00Z"); // 3 UTC days
    let inFlight = 0;
    let maxInFlight = 0;
    const requestedUrls: string[] = [];

    const res = await fetchUmamiDailyEvents({
      windowStartMs: startMs,
      windowEndMs: endMs,
      eventNames: ["checkout-start", "checkout-auth-choice"],
      propertySplits: [
        { event: "checkout-start", propertyName: "surface" },
        { event: "checkout-auth-choice", propertyName: "choice" },
      ],
      username: "u",
      password: "p",
      now: endMs,
      fetchImpl: async (url) => {
        requestedUrls.push(url);
        if (url.endsWith("/api/auth/login")) {
          return new Response(JSON.stringify({ token: "tok" }), { status: 200 });
        }
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        // Deliberately invert response latency so day 1 finishes after day 2 to verify deterministic ordering
        const isDay1 = url.includes(`startAt=${startMs}`);
        await new Promise((r) => setTimeout(r, isDay1 ? 25 : 5));
        inFlight--;

        if (url.includes("/event-data/values") && url.includes("propertyName=surface")) {
          return new Response(
            JSON.stringify([
              { value: "pro-page", total: isDay1 ? 10 : 5 },
              { value: "dashboard", total: 2 },
            ]),
            { status: 200 },
          );
        }
        if (url.includes("/event-data/values") && url.includes("propertyName=choice")) {
          return new Response(JSON.stringify([{ value: "sign-up", total: 3 }]), { status: 200 });
        }
        return new Response(
          JSON.stringify([
            { x: "checkout-start", y: isDay1 ? 12 : 7 },
            { x: "checkout-auth-choice", y: 3 },
          ]),
          { status: 200 },
        );
      },
    });

    expect(res.error).toBeNull();
    expect(res.value?.days.map((d) => d.day)).toEqual(["2026-11-30", "2026-12-01", "2026-12-02"]);
    expect(res.value?.totals["checkout-start"]).toBe(12 + 7 + 7);
    expect(res.value?.totalsByProperty?.["checkout-start"]?.surface).toEqual({
      "pro-page": 20,
      dashboard: 6,
    });
    expect(res.value?.totalsByProperty?.["checkout-auth-choice"]?.choice).toEqual({ "sign-up": 9 });
    // Bounded concurrency: runs >1 request concurrently, never exceeds SLICE_CONCURRENCY * SUBQUERY_CONCURRENCY (4)
    expect(maxInFlight).toBeGreaterThan(1);
    expect(maxInFlight).toBeLessThanOrEqual(4);
    // Targeted propertySplit only queries surface for checkout-start (not checkout-auth-choice)
    expect(requestedUrls.some((u) => u.includes("event=checkout-auth-choice") && u.includes("propertyName=surface"))).toBe(false);
  });

  test("fetchUmamiDailyEvents fails fast on subquery error, aborts slow siblings, and stops later days", async () => {
    const startMs = Date.parse("2026-11-30T00:00:00Z");
    const day2Ms = startMs + DAY_MS;
    const day3Ms = startMs + 2 * DAY_MS;
    const day4Ms = startMs + 3 * DAY_MS;
    const endMs = startMs + 4 * DAY_MS; // 4 UTC days
    const requestedUrls: string[] = [];
    let slowSiblingAborted = false;

    const t0 = Date.now();
    const res = await fetchUmamiDailyEvents({
      windowStartMs: startMs,
      windowEndMs: endMs,
      eventNames: ["checkout-start", "checkout-auth-choice"],
      propertySplits: [
        { event: "checkout-start", propertyName: "surface" },
        { event: "checkout-auth-choice", propertyName: "choice" },
      ],
      username: "u",
      password: "p",
      budgetMs: 5_000,
      perRequestTimeoutMs: 5_000,
      now: endMs,
      fetchImpl: async (url, init) => {
        requestedUrls.push(url);
        if (url.endsWith("/api/auth/login")) {
          return new Response(JSON.stringify({ token: "tok" }), { status: 200 });
        }
        // Day 1: surface split fails immediately with 403; sibling choice split is slow (2s)
        if (url.includes(`startAt=${startMs}`) && url.includes("propertyName=surface")) {
          return new Response("forbidden", { status: 403 });
        }
        if (url.includes(`startAt=${startMs}`) && url.includes("propertyName=choice")) {
          return await new Promise<Response>((resolve, reject) => {
            const timer = setTimeout(
              () => resolve(new Response(JSON.stringify([{ value: "sign-up", total: 1 }]), { status: 200 })),
              2_000,
            );
            const onAbort = () => {
              slowSiblingAborted = true;
              clearTimeout(timer);
              reject(new DOMException("Aborted", "AbortError"));
            };
            if (init?.signal?.aborted) {
              onAbort();
            } else {
              init?.signal?.addEventListener("abort", onAbort, { once: true });
            }
          });
        }
        // Day 2 metrics rejects with AbortError on signal abort, reproducing the cross-slice race
        // where a sibling abort must not overwrite day 1's original http_403 error
        if (url.includes(`startAt=${day2Ms}`) && url.includes("/metrics")) {
          await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(resolve, 40);
            const onAbort = () => {
              clearTimeout(timer);
              reject(new DOMException("Aborted", "AbortError"));
            };
            if (init?.signal?.aborted) {
              onAbort();
            } else {
              init?.signal?.addEventListener("abort", onAbort, { once: true });
            }
          });
        }
        return new Response(
          JSON.stringify([
            { x: "checkout-start", y: 5 },
            { x: "checkout-auth-choice", y: 3 },
          ]),
          { status: 200 },
        );
      },
    });
    const elapsedMs = Date.now() - t0;

    expect(res.value).toBeNull();
    expect(res.error).toMatchObject({ code: "http_403", status: 403, retryable: false });
    expect(elapsedMs).toBeLessThan(500);
    expect(slowSiblingAborted).toBe(true);
    // Day 2 property splits and days 3 & 4 must never have started
    expect(requestedUrls.some((u) => u.includes(`startAt=${day2Ms}`) && u.includes("/event-data/values"))).toBe(false);
    expect(requestedUrls.some((u) => u.includes(`startAt=${day3Ms}`))).toBe(false);
    expect(requestedUrls.some((u) => u.includes(`startAt=${day4Ms}`))).toBe(false);
  });

  test("checkout-availability: PASS on 0 errors, amber INCONCLUSIVE on 1-4 errors, red KILL on elevated errors or 0 Dodo sessions, BROKEN on source error, and live Convex checkoutSessionEvents query", async () => {
    const now = Date.parse("2026-12-08T02:00:00Z");
    const makeSessions = (overrides?: Partial<CheckoutSessionsWindowSummary>) =>
      okAdapterResult(
        "convex-table",
        {
          sessions: 24,
          accounts: 20,
          proMonthly: { accounts: 11, attempted: 6, paid: 5 },
          proAnnual: { accounts: 2, attempted: 2, paid: 2 },
          apiStarterMonthly: { accounts: 7, attempted: 1, paid: 0 },
          attemptedSessions: 10, attemptedAccounts: 9, succeededSessions: 7, succeededAccounts: 7,
          signedInSessions: 22,
          signedInAccounts: 18,
          truncated: false,
          ...overrides,
        },
        { complete: true, partial: false, truncated: false },
        { asOfMs: now, ageMs: 0, stale: false },
      );

    // 1. Healthy 24h window: 0 unavailable errors, active sessions -> PASS
    const healthy = evaluateCheckoutAvailability(
      makeUmamiResult(
        { "checkout-start": 40, "checkout-unavailable": 0, "checkout-handoff": 20,
          "checkout-hosted-return": 8, "checkout-cancel-return": 3 },
        {
          "checkout-start": { surface: { "pro-page": 25, dashboard: 15 } },
        },
      ),
      makeSessions(),
      { period: "2026-12-08", now },
    );
    expect(healthy.verdict).toBe("PASS");
    expect(healthy.needsAction).toBe(false);
    expect(healthy.primaryNumeric).toBe(0);
    expect(healthy.snapshot).toMatchObject({
      proAnnual: { accounts: 2, attempted: 2, paid: 2 },
      handoffs: 20, hostedReturns: 8, cancelReturns: 3, attemptedAccounts: 9, succeededAccounts: 7,
    });
    expect(healthy.immediateAlerts).toHaveLength(0);
    expect(healthy.guardrails.every((g) => !g.triggered)).toBe(true);

    // Interrupted checks can leave delays without a recorded outcome.
    const delayed = evaluateCheckoutAvailability(
      makeUmamiResult({ "auth-form-delayed": 9, "auth-form-recovered": 3 }),
      makeSessions(),
      { period: "2026-12-08", now },
    );
    expect(delayed.verdict).toBe("PASS");
    expect(delayed.needsAction).toBe(false);
    expect(delayed.detailSlots.find((s) => s.kind === "facts")?.rows).toContainEqual({
      label: "Dashboard sign-in and signup forms",
      value: "Delayed=9 · recovered=3 · still unavailable=0 (independent event counts)",
    });

    // 2. Single buyer hits 2 unavailable errors (below red threshold) -> INCONCLUSIVE + needsAction amber
    const amber = evaluateCheckoutAvailability(
      makeUmamiResult(
        { "checkout-start": 40, "checkout-unavailable": 2, "checkout-active-subscription": 6, "checkout-payment-pending": 3 },
        {
          "checkout-start": { surface: { "pro-page": 25, dashboard: 15 } },
          "checkout-unavailable": {
            surface: { "pro-page": 2 },
            reason: { network_error: 1, edge_403: 1 },
          },
        },
      ),
      makeSessions(),
      { period: "2026-12-08", now },
    );
    expect(amber.verdict).toBe("INCONCLUSIVE");
    expect(amber.needsAction).toBe(true);
    expect(amber.primaryNumeric).toBe(2);
    expect(amber.guardrails.find((g) => g.id === "checkout_unavailable_any")?.triggered).toBe(true);
    expect(amber.guardrails.find((g) => g.id === "checkout_unavailable_elevated")?.triggered).toBe(false);
    expect(amber.cause).toContain("network_error=1");
    expect(amber.cause).toContain("edge_403=1");

    // 3. Elevated errors (>=5) -> KILL + needsAction red
    const redCount = evaluateCheckoutAvailability(
      makeUmamiResult(
        { "checkout-start": 100, "checkout-unavailable": 6 },
        {
          "checkout-unavailable": {
            surface: { "pro-page": 5, dashboard: 1 },
            reason: { network_error: 6 },
          },
        },
      ),
      makeSessions(),
      { period: "2026-12-08", now },
    );
    expect(redCount.verdict).toBe("KILL");
    expect(redCount.needsAction).toBe(true);
    expect(redCount.guardrails.find((g) => g.id === "checkout_unavailable_elevated")?.triggered).toBe(true);

    // 4. >=10 checkout starts with 0 server Dodo sessions -> KILL red guardrail even if 0 client errors logged
    const zeroSessions = evaluateCheckoutAvailability(
      makeUmamiResult({ "checkout-start": 12, "checkout-unavailable": 0 }),
      makeSessions({ sessions: 0, accounts: 0, signedInSessions: 0, signedInAccounts: 0 }),
      { period: "2026-12-08", now },
    );
    expect(zeroSessions.verdict).toBe("KILL");
    expect(zeroSessions.needsAction).toBe(true);
    expect(zeroSessions.guardrails.find((g) => g.id === "zero_sessions_with_starts")?.triggered).toBe(true);

    for (const [starts, verdict] of [[10, "INCONCLUSIVE"], [20, "KILL"]] as const) {
      const blocked = evaluateCheckoutAvailability(
        makeUmamiResult({ "checkout-start": starts, "checkout-active-subscription": 7, "checkout-payment-pending": 3 }),
        makeSessions({ sessions: 0, accounts: 0, signedInSessions: 0, signedInAccounts: 0 }),
        { period: "2026-12-08", now },
      );
      expect(blocked.verdict).toBe(verdict);
      expect(blocked.needsAction).toBe(true);
      expect(blocked.guardrails.find((g) => g.id === "zero_sessions_with_starts")?.triggered).toBe(verdict === "KILL");
      expect(blocked.guardrails.find((g) => g.id === "zero_sessions_with_expected_blocks")?.triggered).toBe(verdict === "INCONCLUSIVE");
    }

    // 5. Auth-unavailable amber (2) & red (>=5), entitlement-timeout amber (1) & red (>=3), and Dodo checkout-failed spike
    const authAmber = evaluateCheckoutAvailability(
      makeUmamiResult(
        { "checkout-start": 30, "checkout-unavailable": 0, "auth-unavailable": 2, "auth-form-persistent": 1 },
        { "auth-unavailable": { surface: { "pro-page": 1, dashboard: 1 }, reason: { clerk_load_timeout: 2 } } },
      ),
      makeSessions(),
      { period: "2026-12-08", now },
    );
    expect(authAmber.verdict).toBe("INCONCLUSIVE");
    expect(authAmber.snapshot).toMatchObject({ authFormPersistent: 1, actionableAuthUnavailable: 2 });
    expect(authAmber.needsAction).toBe(true);
    expect(authAmber.guardrails.find((g) => g.id === "auth_unavailable_any")?.triggered).toBe(true);

    const authRed = evaluateCheckoutAvailability(
      makeUmamiResult(
        { "checkout-start": 30, "checkout-unavailable": 0, "auth-unavailable": 8 },
        {
          "auth-unavailable": {
            surface: { "pro-nav": 6, dashboard: 2 },
            reason: { clerk_load_failed: 6, site_data_blocked: 2 },
          },
        },
      ),
      makeSessions(),
      { period: "2026-12-08", now },
    );
    expect(authRed.verdict).toBe("KILL");
    expect(authRed.needsAction).toBe(true);
    expect(authRed.guardrails.find((g) => g.id === "auth_unavailable_elevated")?.triggered).toBe(true);
    expect(authRed.snapshot?.actionableAuthUnavailable).toBe(6);
    expect(authRed.snapshot?.authSiteDataBlocked).toBe(2);

    // User-browser cookie/storage blocks (`site_data_blocked`) alone must NOT trigger
    // amber or red auth-outage guardrails, while remaining visible in the snapshot.
    const authSiteDataOnly = evaluateCheckoutAvailability(
      makeUmamiResult(
        { "checkout-start": 30, "checkout-unavailable": 0, "auth-unavailable": 6 },
        { "auth-unavailable": { surface: { "pro-page": 4, "pro-nav": 2 }, reason: { site_data_blocked: 6 } } },
      ),
      makeSessions(),
      { period: "2026-12-08", now },
    );
    expect(authSiteDataOnly.verdict).toBe("PASS");
    expect(authSiteDataOnly.needsAction).toBe(false);
    expect(authSiteDataOnly.cause).toContain("0 actionable auth-unavailable");
    expect(authSiteDataOnly.cause).toContain("6 site_data_blocked");
    expect(authSiteDataOnly.guardrails.find((g) => g.id === "auth_unavailable_any")?.triggered).toBe(false);
    expect(authSiteDataOnly.guardrails.find((g) => g.id === "auth_unavailable_elevated")?.triggered).toBe(false);
    expect(authSiteDataOnly.snapshot?.actionableAuthUnavailable).toBe(0);
    expect(authSiteDataOnly.snapshot?.authSiteDataBlocked).toBe(6);

    const entitlementRed = evaluateCheckoutAvailability(
      makeUmamiResult({
        "checkout-start": 30,
        "checkout-unavailable": 0,
        "checkout-entitlement-timeout": 3,
      }),
      makeSessions(),
      { period: "2026-12-08", now },
    );
    expect(entitlementRed.verdict).toBe("KILL");
    expect(entitlementRed.needsAction).toBe(true);
    expect(entitlementRed.guardrails.find((g) => g.id === "entitlement_timeout_elevated")?.triggered).toBe(true);

    const declineSpike = evaluateCheckoutAvailability(
      makeUmamiResult(
        { "checkout-start": 40, "checkout-unavailable": 0, "checkout-failed": 12 },
        { "checkout-failed": { status: { declined: 9, failed: 3 } } },
      ),
      makeSessions({ sessions: 20 }),
      { period: "2026-12-08", now },
    );
    expect(declineSpike.verdict).toBe("INCONCLUSIVE");
    expect(declineSpike.needsAction).toBe(true);
    expect(declineSpike.guardrails.find((g) => g.id === "checkout_failed_elevated")?.triggered).toBe(true);

    // Voluntary cancellations alone must NOT trigger the payment-decline spike guardrail
    const cancellationsOnly = evaluateCheckoutAvailability(
      makeUmamiResult(
        { "checkout-start": 40, "checkout-unavailable": 0, "checkout-failed": 12 },
        { "checkout-failed": { status: { cancelled: 10, canceled: 2 } } },
      ),
      makeSessions({ sessions: 20 }),
      { period: "2026-12-08", now },
    );
    expect(cancellationsOnly.verdict).toBe("PASS");
    expect(cancellationsOnly.needsAction).toBe(false);
    expect(cancellationsOnly.guardrails.find((g) => g.id === "checkout_failed_elevated")?.triggered).toBe(false);

    // Truncated session scans must NOT treat the capped denominator as complete
    const truncatedSessions = evaluateCheckoutAvailability(
      makeUmamiResult(
        { "checkout-start": 40, "checkout-unavailable": 0, "checkout-failed": 12 },
        { "checkout-failed": { status: { declined: 9, failed: 3 } } },
      ),
      makeSessions({ sessions: 20, truncated: true }),
      { period: "2026-12-08", now },
    );
    expect(truncatedSessions.verdict).toBe("PASS");
    expect(truncatedSessions.needsAction).toBe(false);
    expect(truncatedSessions.guardrails.find((g) => g.id === "checkout_failed_elevated")?.triggered).toBe(false);
    expect(truncatedSessions.guardrails.find((g) => g.id === "checkout_failed_elevated")?.summary).toContain(
      "rate incomplete: session scan truncated",
    );

    // 6. Adapter failure -> BROKEN
    const broken = evaluateCheckoutAvailability(
      errorAdapterResult("umami", { code: "http_500", status: 500, message: "umami down", retryable: true }),
      makeSessions(),
      { period: "2026-12-08", now },
    );
    expect(broken.verdict).toBe("BROKEN");
    expect(broken.needsAction).toBe(true);

    // 6. End-to-end spec evaluate wired to real Convex checkoutSessionEvents table
    const t = convexTest(schema, modules);
    await t.run(async (ctx) => {
      await ctx.db.insert("checkoutSessionEvents", {
        userId: "user_a",
        productId: "pdt_test",
        sessionId: "sess_1",
        anonymous: false,
        occurredAt: now - 2 * 60 * 60 * 1000,
      });
      await ctx.db.insert("checkoutSessionEvents", {
        userId: "user_old",
        productId: "pdt_test",
        sessionId: "sess_old",
        anonymous: false,
        occurredAt: now - 30 * 60 * 60 * 1000, // outside 24h window
      });
    });

    const liveEval = await checkoutAvailabilitySpec.evaluate({
      now,
      date: "2026-12-08",
      period: "2026-12-08",
      budgetMs: 30_000,
      env: { UMAMI_API_USERNAME: "u", UMAMI_API_PASSWORD: "p" },
      runQuery: (ref, args) => t.query(ref as never, args as never),
      fetchImpl: async (url) => {
        if (url.includes("/api/auth/login")) {
          return new Response(JSON.stringify({ token: "tok" }), { status: 200 });
        }
        if (url.includes("/event-data/values")) {
          return new Response(JSON.stringify([]), { status: 200 });
        }
        // Some forms were already delayed when the rolling window opened.
        const metrics = [{ x: "checkout-start", y: 3 }];
        if (url.includes(`startAt=${now - 86_400_000}`)) {
          metrics.push(
            { x: "auth-form-delayed", y: 2 }, { x: "auth-form-recovered", y: 3 },
            { x: "checkout-active-subscription", y: 2 }, { x: "checkout-payment-pending", y: 1 },
          );
        }
        return new Response(JSON.stringify(metrics), { status: 200 });
      },
    });
    expect(liveEval.snapshot).toMatchObject({ authFormDelayed: 2, authFormRecovered: 3, authFormPersistent: 0 });
    expect(liveEval.verdict).toBe("PASS");
    expect(liveEval.primaryValue).toBe("0 errors (1 sessions)");
    expect(liveEval.snapshot).toMatchObject({ activeSubscriptionBlocks: 2, pendingPaymentBlocks: 1 });
    expect(liveEval.detailSlots.find((s) => s.kind === "facts")?.rows).toContainEqual({
      label: "Expected checkout blocks",
      value: "Active subscription=2 · payment pending=1",
    });
  });
});

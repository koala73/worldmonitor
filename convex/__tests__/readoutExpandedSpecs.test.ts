import { convexTest } from "convex-test";
import { afterEach, describe, expect, test, vi } from "vitest";
import { internal } from "../_generated/api";
import { getEntitlementFeatures } from "../config/productCatalog";
import { okAdapterResult } from "../readouts/adapters/index";
import type { InvestigationsShadowSnapshot } from "../readouts/adapters/investigationsShadow";
import { type UmamiEventsSnapshot, fetchUmamiDailyEvents } from "../readouts/adapters/umami";
import type { ActivePayingSubscribersSummary, CheckoutSubscriptionsWindowSummary } from "../readouts/ledger";
import { evaluateLiveNewsBloombergHls } from "../readouts/specs/liveNewsBloombergHls";
import {
  evaluateLivingInvestigationsShadow,
  livingInvestigationsShadowSpec,
} from "../readouts/specs/livingInvestigationsShadow";
import {
  CHECKOUT_READOUT_END_MS,
  CHECKOUT_READOUT_START_MS,
  evaluateProCheckoutChooser,
} from "../readouts/specs/proCheckoutChooser";
import {
  ANALYST_ADOPTION_FINAL_MS,
  evaluateWmAnalystAdoption,
} from "../readouts/specs/wmAnalystAdoption";
import schema from "../schema";

const modules = import.meta.glob("../**/*.ts");
const DAY_MS = 24 * 60 * 60 * 1000;

function makeUmamiResult(
  totals: Record<string, number>,
  totalsByProperty: Record<string, Record<string, Record<string, number>>> = {},
  totalsByPath: Record<string, { visits: number; visitors: number; pageviews: number }> = {},
) {
  const value: UmamiEventsSnapshot = {
    windowStartMs: Date.parse("2026-12-01T00:00:00Z"),
    windowEndMs: Date.parse("2026-12-08T00:00:00Z"),
    days: [],
    totals,
    totalsBySurface: {},
    totalsByProperty,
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
          earliestResolvedAt: now - 14 * DAY_MS,
          latestResolvedAt: now - DAY_MS,
          truncated: false,
        },
      }),
      { period: "2026-12-16", now },
    );
    expect(badBrierEv.verdict).toBe("KILL");
    expect(badBrierEv.phase).toBe("final");
  });

  test("#11556 living-investigations-shadow end-to-end Convex tables + Redis query via convexTest", async () => {
    const t = convexTest(schema, modules);
    const now = Date.parse("2026-12-16T14:35:00Z");

    await t.run(async (ctx) => {
      await ctx.db.insert("investigations", {
        investigationId: "inv_shadow_1",
        domain: "maritime",
        title: "Hormuz dark tanker surge",
        thesisSummary: "AIS gaps increased 40%",
        nullHypothesisSummary: "Could reflect receiver maintenance outage",
        status: "shadow_only",
        shadowOnly: true,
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
        tripwireCondition: "UKMTO advisory within 5d",
        createdAt: now - 3 * DAY_MS,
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
                JSON.stringify({ shadowMode: true, blindSpotCount: 3, noScoredWithinSla: false, fetchedAt: now - 60_000, sensors: [] }),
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
  });

  test("#11507 pro-checkout-chooser: pre-window, Clerk open failure red alert, final Dec 19 read, and Convex subscriptions query", async () => {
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

    // Pre-window (Dec 2) -> INCONCLUSIVE running
    const preEv = evaluateProCheckoutChooser(
      makeUmamiResult({ "checkout-chooser-shown": 10, "checkout-auth-choice": 8 }),
      subsResult,
      { period: "2026-12-02", now: Date.parse("2026-12-02T14:35:00Z") },
    );
    expect(preEv.verdict).toBe("INCONCLUSIVE");
    expect(preEv.phase).toBe("running");
    expect(preEv.windowProgress).toContain("pre-window");

    // Clerk open failures >= 5% -> KILL + immediate red alert
    const failEv = evaluateProCheckoutChooser(
      makeUmamiResult(
        {
          "checkout-start": 60,
          "checkout-chooser-shown": 50,
          "checkout-auth-choice": 45,
          "checkout-auth-shown": 30,
          "checkout-auth-open-failed": 4,
        },
        {
          "checkout-start": { authed: { false: 50, true: 10 } },
          "checkout-auth-choice": { choice: { "sign-up": 25, "sign-in": 15, cancel: 5 } },
        },
      ),
      subsResult,
      { period: "2026-12-10", now: Date.parse("2026-12-10T14:35:00Z") },
    );
    expect(failEv.verdict).toBe("KILL");
    expect(failEv.immediateAlerts.map((a) => a.eventKey)).toContain("clerk_open_failures");

    // Final read on Dec 19 -> PASS final
    const finalEv = evaluateProCheckoutChooser(
      makeUmamiResult(
        {
          "checkout-start": 140,
          "checkout-chooser-shown": 100,
          "checkout-auth-choice": 95,
          "checkout-auth-shown": 70,
          "checkout-auth-dismissed": 12,
          "checkout-auth-open-failed": 1,
          "checkout-success": 20,
        },
        {
          "checkout-start": { authed: { false: 100, true: 40 } },
          "checkout-auth-choice": { choice: { "sign-up": 45, "sign-in": 30, cancel: 15, dismiss: 5 } },
        },
      ),
      subsResult,
      { period: "2026-12-19", now: CHECKOUT_READOUT_END_MS + 1000 },
    );
    expect(finalEv.verdict).toBe("PASS");
    expect(finalEv.phase).toBe("final");
    expect(finalEv.needsAction).toBe(true);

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

  test("#11508 wm-analyst-adoption & #10455 live-news-bloomberg-hls evaluate thresholds and Convex active subscribers accurately", async () => {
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

    // Analyst PASS (>=10% share vs 5.6% baseline + paid questions > 0)
    const analystPass = evaluateWmAnalystAdoption(
      makeUmamiResult(
        { "analyst-question-sent": 85, "analyst-entry-click": 220, "gate-hit": 120 },
        {
          "analyst-question-sent": { tier: { pro: 60, business: 25 } },
          "analyst-entry-click": { tier: { free: 150, pro: 70 } },
          "gate-hit": { feature: { "panel:chat-analyst": 80, "pro-banner": 40 } },
        },
        { "/dashboard": { visits: 2500, visitors: 1900, pageviews: 4000 } },
      ),
      subsRes,
      { period: "2026-W51", now: ANALYST_ADOPTION_FINAL_MS + 1000 },
    );
    expect(analystPass.verdict).toBe("PASS");
    expect(analystPass.phase).toBe("final");

    // Analyst KILL (<= 5.6% baseline)
    const analystKill = evaluateWmAnalystAdoption(
      makeUmamiResult(
        { "analyst-question-sent": 5, "analyst-entry-click": 30, "gate-hit": 50 },
        {
          "gate-hit": { feature: { "panel:chat-analyst": 50 } },
        },
        { "/dashboard": { visits: 2000, visitors: 1500, pageviews: 3000 } },
      ),
      subsRes,
      { period: "2026-W51", now: ANALYST_ADOPTION_FINAL_MS + 1000 },
    );
    expect(analystKill.verdict).toBe("KILL");
    expect(analystKill.phase).toBe("final");

    // Convex active paying subscribers query excludes free rows and expired rows
    const t = convexTest(schema, modules);
    const now = Date.parse("2026-12-14T14:35:00Z");
    await t.run(async (ctx) => {
      await ctx.db.insert("entitlements", {
        userId: "u_paid",
        planKey: "pro_monthly",
        features: getEntitlementFeatures("pro_monthly"),
        validUntil: now + 10 * DAY_MS,
        updatedAt: now,
      });
      await ctx.db.insert("entitlements", {
        userId: "u_free",
        planKey: "free",
        features: getEntitlementFeatures("free"),
        validUntil: now + 10 * DAY_MS,
        updatedAt: now,
      });
      await ctx.db.insert("entitlements", {
        userId: "u_expired",
        planKey: "pro_monthly",
        features: getEntitlementFeatures("pro_monthly"),
        validUntil: now - DAY_MS,
        updatedAt: now - 2 * DAY_MS,
      });
    });
    const activeSubs = await t.query(internal.readouts.ledger.collectActivePayingSubscribersCount, { now });
    expect(activeSubs.activePayingCount).toBe(1);
    expect(activeSubs.byPlanKey.pro_monthly).toBe(1);

    // #10455 Bloomberg HLS PASS (< 1.0%) vs KILL (>= 1.0%)
    const bbgPass = evaluateLiveNewsBloombergHls(
      makeUmamiResult(
        { "live-video-attempt-failed": 12 },
        {
          "live-video-attempt-failed": {
            slot: { "live-news/bloomberg": 8, "live-news/sky": 4 },
            outcome: { "hls-fatal": 7, "video:timeout": 5 },
          },
        },
        { "/dashboard": { visits: 2000, visitors: 1600, pageviews: 3100 } },
      ),
      { period: "2026-W49", now },
    );
    expect(bbgPass.verdict).toBe("PASS");
    expect(bbgPass.phase).toBe("final");
    expect(bbgPass.nextAction).toContain("#10455");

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
      ),
      { period: "2026-W49", now },
    );
    expect(bbgKill.verdict).toBe("KILL");
    expect(bbgKill.phase).toBe("running");
  });

  test("fetchUmamiDailyEvents supports propertySplits and exactPaths with strict numeric validation", async () => {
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
              { name: "/dashboard", visits: 1200, visitors: 900, pageviews: 2100 },
              { name: "/pro", visits: 300, visitors: 250, pageviews: 400 },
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
      pageviews: 2100,
    });
  });
});

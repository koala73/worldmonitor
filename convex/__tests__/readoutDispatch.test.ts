import { convexTest } from "convex-test";
import { afterEach, describe, expect, test, vi } from "vitest";
import { internal } from "../_generated/api";
import { ResendSendError } from "../lib/resendEmail";
import {
  DIGEST_HEALTH_META_KEY,
  runDailyReadoutDispatch,
  runReadoutDeliveryRetry,
  runSpecRecompute,
} from "../readouts/dispatch";
import { READOUT_RETRY_MAX_AGE_MS } from "../readouts/ledger";
import { UMAMI_SHARED_MAX_CONCURRENCY } from "../readouts/adapters/umami";
import { checkoutAvailabilitySpec } from "../readouts/specs/checkoutAvailability";
import { lifecycleExperimentSpec } from "../readouts/specs/lifecycleExperiment";
import { liveNewsBloombergHlsSpec } from "../readouts/specs/liveNewsBloombergHls";
import { proCheckoutChooserSpec } from "../readouts/specs/proCheckoutChooser";
import { signUpEscapeSpec } from "../readouts/specs/signUpEscape";
import { wmAnalystAdoptionSpec } from "../readouts/specs/wmAnalystAdoption";
import {
  DIGEST_EXPERIMENT_ID,
  type ReadoutSpecDefinition,
  type SpecEvaluation,
} from "../readouts/types";
import schema from "../schema";

const modules = import.meta.glob("../**/*.ts");

function makeTestCtx(t: ReturnType<typeof convexTest>) {
  return {
    runQuery: (ref: unknown, args: Record<string, unknown>) => t.query(ref as never, args as never),
    runMutation: (ref: unknown, args: Record<string, unknown>) =>
      t.mutation(ref as never, args as never),
  };
}

function makeStubSpec(
  id: string,
  overrides: Partial<ReadoutSpecDefinition>,
  evalFn: (ctx: Parameters<ReadoutSpecDefinition["evaluate"]>[0]) => Promise<SpecEvaluation>,
): ReadoutSpecDefinition {
  return {
    id,
    title: overrides.title ?? `Spec ${id}`,
    linkedIssue: overrides.linkedIssue ?? null,
    hypothesis: "Test hypothesis",
    primaryMetric: { id: "m", label: "Metric", unit: "count" },
    guardrails: [],
    passLine: ">= 1",
    killLine: "< 0",
    window: { kind: "ongoing" },
    retireOnFinal: overrides.retireOnFinal ?? true,
    frozenBaseline: null,
    minimumSample: "n>=1",
    dataSources: ["convex-table"],
    cadence: overrides.cadence ?? { kind: "daily" },
    schedule: overrides.schedule ?? { upstream: "Live Convex test fixture" },
    ...overrides,
    evaluate: evalFn,
  };
}

describe("daily readout dispatcher, failure isolation, alerts, retries & retirement", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  test("development skips digest delivery, retries and watchdog alerts but allows dry runs", async () => {
    vi.stubEnv("CONVEX_IS_DEV", "true");
    const t = convexTest(schema, modules);
    const date = "2026-12-22";
    const skipped = { sent: false, reason: "development" };
    await expect(t.action(internal.readouts.dispatch.dispatchDailyReadout, {})).resolves.toEqual(skipped);
    await expect(t.action(internal.readouts.dispatch.retryReadoutDelivery, {
      experimentId: DIGEST_EXPERIMENT_ID, period: date, retryAttempt: 1,
    })).resolves.toEqual(skipped);
    await expect(t.action(internal.readouts.watchdog.checkDailyDigestDelivery, {})).resolves.toEqual({
      fallbackAlertSent: false, reason: "development",
    });
    expect(await t.run(ctx => ctx.db.query("readoutRuns").first())).toBeNull();
    await expect(t.action(internal.readouts.dispatch.dispatchDailyReadout, {
      date, dryRun: true, forceMode: "replay",
    })).rejects.toThrow("No stored digest");
  });

  test("without the dev flag, a delivery retry still checks the ledger", async () => {
    vi.stubEnv("CONVEX_IS_DEV", undefined);
    const t = convexTest(schema, modules);
    await expect(t.action(internal.readouts.dispatch.retryReadoutDelivery, {
      experimentId: DIGEST_EXPERIMENT_ID, period: "2026-12-22", retryAttempt: 1,
    })).resolves.toEqual({ sent: false, reason: "not_found" });
  });

  test("Proof #5: forced Umami HTTP 524 marks sign-up-escape BROKEN naming umami while other specs succeed and digest still sends", async () => {
    const t = convexTest(schema, modules);
    const sentEmails: Array<{ subject: string; html: string; text: string; idempotencyKey?: string }> = [];
    const redisWrites: string[][][] = [];

    const healthySpec = makeStubSpec("healthy-daily", { title: "Healthy daily check" }, async (ctx) => ({
      experimentId: "healthy-daily",
      period: ctx.period,
      evaluatedAt: ctx.now,
      verdict: "PASS",
      phase: "running",
      needsAction: false,
      primaryLabel: "Metric",
      primaryValue: "100%",
      vsPassKill: ">= 95%",
      windowProgress: "day 3 of 7",
      guardrails: [],
      detailSlots: [],
      immediateAlerts: [],
    }));

    const res = await runDailyReadoutDispatch(
      makeTestCtx(t),
      { date: "2026-12-07" }, // Monday so weekly sign-up-escape runs
      {
        now: Date.parse("2026-12-07T14:35:00Z"),
        specs: [signUpEscapeSpec, healthySpec],
        env: {
          RESEND_API_KEY: "re_test",
          UMAMI_API_USERNAME: "viewer",
          UMAMI_API_PASSWORD: "pw",
          CLERK_SECRET_KEY: "sk_test",
          UPSTASH_REDIS_REST_URL: "https://redis.test",
          UPSTASH_REDIS_REST_TOKEN: "rtok",
        },
        fetchImpl: async (url, init) => {
          if (url.startsWith("https://redis.test/pipeline")) {
            redisWrites.push(JSON.parse(String(init?.body)));
            return new Response(JSON.stringify([{ result: "OK" }, { result: "OK" }, { result: "OK" }]), {
              status: 200,
            });
          }
          if (url.includes("/api/auth/login")) {
            return new Response(JSON.stringify({ token: "umami-tok" }), { status: 200 });
          }
          if (url.includes("abacus.worldmonitor.app")) {
            return new Response("Cloudflare 524", { status: 524 });
          }
          if (url.includes("api.clerk.com")) {
            return new Response(JSON.stringify({ total_count: 130 }), { status: 200 });
          }
          return new Response("unexpected", { status: 500 });
        },
        sendEmail: async (_ctx, input) => {
          sentEmails.push({
            subject: input.subject,
            html: input.html,
            text: input.text ?? "",
            idempotencyKey: input.idempotencyKey,
          });
          return { sent: true, id: "re_digest_524" };
        },
      },
    );

    expect(res.sent).toBe(true);
    expect(sentEmails).toHaveLength(1);
    expect(sentEmails[0]?.idempotencyKey).toBe("digest/2026-12-07");
    expect(res.renderedData.counts.broken).toBe(1);
    expect(res.renderedData.counts.running).toBe(1);

    const escapeNeed = res.renderedData.needsYou.find((n) => n.experimentId === "sign-up-escape");
    expect(escapeNeed).toBeDefined();
    expect(escapeNeed?.verdict).toBe("BROKEN");
    expect(escapeNeed?.verdict).not.toBe("PASS");
    expect(escapeNeed?.cause.toLowerCase()).toContain("umami");
    expect(escapeNeed?.cause).toContain("524");
    expect(res.html).toContain("umami");
    expect(res.html).toContain("524");
    expect(res.text).toContain("Healthy daily check [PASS]");

    // Health key written to Redis
    expect(redisWrites.length).toBe(1);
    expect(redisWrites[0]!.some((cmd) => cmd[1] === DIGEST_HEALTH_META_KEY)).toBe(true);
  });

  test("Proof #3: red guardrail sends 1 immediate ALERT + appears in digest; reruns send zero duplicates", async () => {
    const t = convexTest(schema, modules);
    const sent: Array<{ key?: string; subject: string }> = [];

    const alertSpec = makeStubSpec("guardrail-spec", { title: "Guardrail spec", linkedIssue: 11492 }, async (ctx) => ({
      experimentId: "guardrail-spec",
      period: ctx.period,
      evaluatedAt: ctx.now,
      verdict: "KILL",
      phase: "running",
      needsAction: true,
      nextAction: "Raise cap immediately",
      cause: "1 critical story lost",
      primaryLabel: "Lost critical",
      primaryValue: "1 lost",
      vsPassKill: "0 lost",
      windowProgress: "day 2 of 7",
      guardrails: [
        {
          id: "lost_critical",
          label: "Lost critical",
          severity: "red",
          triggered: true,
          immediateAlert: true,
          summary: "1 critical story lost",
        },
      ],
      detailSlots: [],
      immediateAlerts: [
        {
          eventKey: "lost_critical_2026-12-01",
          label: "Lost critical alerts",
          subjectDetail: "Alert loss 2026-12-01: 1 critical lost",
          summary: "1 critical story lost before classifier.",
        },
      ],
    }));

    const deps = {
      now: Date.parse("2026-12-08T14:35:00Z"),
      specs: [alertSpec],
      env: { RESEND_API_KEY: "re_test" },
      sendEmail: async (_ctx: unknown, input: { idempotencyKey?: string; subject: string }) => {
        sent.push({ key: input.idempotencyKey, subject: input.subject });
        return { sent: true as const, id: `re_${sent.length}` };
      },
    };

    const first = await runDailyReadoutDispatch(makeTestCtx(t), { date: "2026-12-08" }, deps);
    expect(first.sent).toBe(true);
    expect(first.immediateAlertsSent).toBe(1);
    expect(sent).toHaveLength(2);
    expect(sent[0]?.key).toBe("alert/guardrail-spec/2026-12-08/lost_critical_2026-12-01");
    expect(sent[0]?.subject).toContain("[WM] [ALERT]");
    expect(sent[1]?.key).toBe("digest/2026-12-08");
    expect(first.renderedData.needsYou[0]?.experimentId).toBe("guardrail-spec");

    // Second run same day -> already_sent, ZERO additional sends (neither alert nor digest)
    const second = await runDailyReadoutDispatch(makeTestCtx(t), { date: "2026-12-08" }, deps);
    expect(second.sent).toBe(false);
    expect(second.reason).toBe("already_sent");
    expect(sent).toHaveLength(2);
  });

  test("Proof #3: Resend 503 schedules retryReadoutDelivery replaying byte-identical payload and self-heals seed-meta on recovery", async () => {
    const t = convexTest(schema, modules);
    const bodies: Array<{ html: string; key?: string }> = [];
    const redisWrites: string[][][] = [];
    let attempt = 0;

    const spec = makeStubSpec("retry-spec", { title: "Retry spec" }, async (ctx) => ({
      experimentId: "retry-spec",
      period: ctx.period,
      evaluatedAt: ctx.now,
      verdict: "PASS",
      phase: "running",
      needsAction: false,
      primaryLabel: "Score",
      primaryValue: `run-${attempt}`,
      vsPassKill: "ok",
      windowProgress: "day 1 of 7",
      guardrails: [],
      detailSlots: [],
      immediateAlerts: [],
    }));

    const first = await runDailyReadoutDispatch(
      makeTestCtx(t),
      { date: "2026-12-08" },
      {
        now: Date.parse("2026-12-08T14:35:00Z"),
        specs: [spec],
        env: { RESEND_API_KEY: "re_test" },
        sendEmail: async (_ctx, input) => {
          attempt++;
          bodies.push({ html: input.html, key: input.idempotencyKey });
          throw new ResendSendError(503, "Resend overloaded");
        },
      },
    );
    expect(first.sent).toBe(false);
    expect(first.reason).toBe("retry_scheduled");

    // Dedicated retry replays exact byte-identical HTML under digest/2026-12-08 and writes seed-meta ok
    const retryRes = await runReadoutDeliveryRetry(
      makeTestCtx(t),
      { experimentId: DIGEST_EXPERIMENT_ID, period: "2026-12-08", retryAttempt: 1 },
      {
        now: Date.parse("2026-12-08T16:15:00Z"),
        env: {
          RESEND_API_KEY: "re_test",
          UPSTASH_REDIS_REST_URL: "https://redis.test",
          UPSTASH_REDIS_REST_TOKEN: "rtok",
        },
        fetchImpl: async (_url, init) => {
          redisWrites.push(JSON.parse(String(init?.body)));
          return new Response(JSON.stringify([{ result: "OK" }, { result: "OK" }, { result: "OK" }]), {
            status: 200,
          });
        },
        sendEmail: async (_ctx, input) => {
          bodies.push({ html: input.html, key: input.idempotencyKey });
          return { sent: true, id: "re_retry_ok" };
        },
      },
    );

    expect(retryRes.sent).toBe(true);
    expect(bodies).toHaveLength(2);
    expect(bodies[1]!.html).toBe(bodies[0]!.html);
    expect(bodies[1]!.key).toBe("digest/2026-12-08");
    expect(redisWrites.length).toBe(1);
    const metaSet = redisWrites[0]!.find((cmd) => cmd[1] === DIGEST_HEALTH_META_KEY)!;
    expect(JSON.parse(metaSet[2]!).status).toBe("ok");
  });

  test("final readout appears once then leaves tomorrow's digest, while ongoing retireOnFinal:false stays active", async () => {
    const t = convexTest(schema, modules);
    const retiringSpec = makeStubSpec("retiring-exp", { retireOnFinal: true }, async (ctx) => ({
      experimentId: "retiring-exp",
      period: ctx.period,
      evaluatedAt: ctx.now,
      verdict: "PASS",
      phase: "final",
      needsAction: true,
      nextAction: "Close #11492",
      cause: "7/7 clean",
      primaryLabel: "Lost",
      primaryValue: "0",
      vsPassKill: "0",
      windowProgress: "final (7/7d)",
      guardrails: [],
      detailSlots: [],
      immediateAlerts: [],
    }));
    const ongoingSpec = makeStubSpec("ongoing-mon", { retireOnFinal: false }, async (ctx) => ({
      experimentId: "ongoing-mon",
      period: ctx.period,
      evaluatedAt: ctx.now,
      verdict: "PASS",
      phase: "running",
      needsAction: false,
      primaryLabel: "Freshness",
      primaryValue: "p90 20m",
      vsPassKill: "0 stale",
      windowProgress: "rolling 7d",
      guardrails: [],
      detailSlots: [],
      immediateAlerts: [],
    }));

    const sendOk = async () => ({ sent: true as const, id: "re_ok" });

    // Day 1: retiring spec appears in finalReadouts
    const d1 = await runDailyReadoutDispatch(
      makeTestCtx(t),
      { date: "2026-12-08" },
      {
        now: Date.parse("2026-12-08T14:35:00Z"),
        specs: [retiringSpec, ongoingSpec],
        env: { RESEND_API_KEY: "re_test" },
        sendEmail: sendOk,
      },
    );
    expect(d1.renderedData.finalReadouts.map((f) => f.experimentId)).toEqual(["retiring-exp"]);
    expect(d1.renderedData.activeRows.map((r) => r.experimentId)).toEqual([
      "retiring-exp",
      "ongoing-mon",
    ]);

    // Day 2: retiring spec is GONE; ongoing spec stays active
    const d2 = await runDailyReadoutDispatch(
      makeTestCtx(t),
      { date: "2026-12-09" },
      {
        now: Date.parse("2026-12-09T14:35:00Z"),
        specs: [retiringSpec, ongoingSpec],
        env: { RESEND_API_KEY: "re_test" },
        sendEmail: sendOk,
      },
    );
    expect(d2.renderedData.finalReadouts).toHaveLength(0);
    expect(d2.renderedData.activeRows.map((r) => r.experimentId)).toEqual(["ongoing-mon"]);
  });

  test("weekly spec: cold-start awaiting first run, stays visible Tue-Sun with nextDueDate, and Monday BROKEN catches up Tuesday (max 2 retries)", async () => {
    const t = convexTest(schema, modules);
    let evalCalls = 0;
    let shouldFail = true;

    const weeklyTue = makeStubSpec(
      "weekly-tue",
      { cadence: { kind: "weekly", dayOfWeek: "tuesday" }, retireOnFinal: false },
      async (ctx) => {
        evalCalls++;
        if (shouldFail) throw new Error("upstream down");
        return {
          experimentId: "weekly-tue",
          period: ctx.period,
          evaluatedAt: ctx.now,
          verdict: "PASS",
          phase: "running",
          needsAction: false,
          primaryLabel: "Mentions",
          primaryValue: "10/30",
          vsPassKill: ">=2 Qs",
          windowProgress: "weekly",
          guardrails: [],
          detailSlots: [],
          immediateAlerts: [],
        };
      },
    );

    const sendOk = async () => ({ sent: true as const, id: "re_ok" });

    // Monday (before Tuesday first run): cold-start renders AWAITING without calling evaluate
    const mon = await runDailyReadoutDispatch(
      makeTestCtx(t),
      { date: "2026-12-07" },
      {
        now: Date.parse("2026-12-07T14:35:00Z"),
        specs: [weeklyTue],
        env: { RESEND_API_KEY: "re_test" },
        sendEmail: sendOk,
      },
    );
    expect(evalCalls).toBe(0);
    expect(mon.renderedData.activeRows[0]?.verdict).toBe("AWAITING");
    expect(mon.renderedData.activeRows[0]?.nextDueDate).toBe("2026-12-08");

    // Tuesday: runs and fails -> BROKEN
    const tue = await runDailyReadoutDispatch(
      makeTestCtx(t),
      { date: "2026-12-08" },
      {
        now: Date.parse("2026-12-08T14:35:00Z"),
        specs: [weeklyTue],
        env: { RESEND_API_KEY: "re_test" },
        sendEmail: sendOk,
      },
    );
    expect(evalCalls).toBe(1);
    expect(tue.renderedData.activeRows[0]?.verdict).toBe("BROKEN");

    // Wednesday: catch-up retry runs and recovers -> PASS!
    shouldFail = false;
    const wed = await runDailyReadoutDispatch(
      makeTestCtx(t),
      { date: "2026-12-09" },
      {
        now: Date.parse("2026-12-09T14:35:00Z"),
        specs: [weeklyTue],
        env: { RESEND_API_KEY: "re_test" },
        sendEmail: sendOk,
      },
    );
    expect(evalCalls).toBe(2);
    expect(wed.renderedData.activeRows[0]?.verdict).toBe("PASS");

    // Thursday: already PASS this week -> does NOT re-evaluate, still stays visible with nextDueDate 2026-12-15
    const thu = await runDailyReadoutDispatch(
      makeTestCtx(t),
      { date: "2026-12-10" },
      {
        now: Date.parse("2026-12-10T14:35:00Z"),
        specs: [weeklyTue],
        env: { RESEND_API_KEY: "re_test" },
        sendEmail: sendOk,
      },
    );
    expect(evalCalls).toBe(2);
    expect(thu.renderedData.activeRows[0]?.verdict).toBe("PASS");
    expect(thu.renderedData.activeRows[0]?.nextDueDate).toBe("2026-12-15");
  });

  test("dryRun makes zero ledger/Resend writes, forceMode replay re-sends verbatim, and recompute updates ledger only after 2xx", async () => {
    const t = convexTest(schema, modules);
    let count = 0;
    const spec = makeStubSpec("force-spec", {}, async (ctx) => {
      count++;
      return {
        experimentId: "force-spec",
        period: ctx.period,
        evaluatedAt: ctx.now,
        verdict: "PASS",
        phase: "running",
        needsAction: false,
        primaryLabel: "Val",
        primaryValue: `v${count}`,
        vsPassKill: "ok",
        windowProgress: "d1",
        guardrails: [],
        detailSlots: [],
        immediateAlerts: [],
      };
    });

    const sent: Array<{ subject: string; html: string; key?: string }> = [];
    const sendOk = async (_ctx: unknown, input: { subject: string; html: string; idempotencyKey?: string }) => {
      sent.push({ subject: input.subject, html: input.html, key: input.idempotencyKey });
      return { sent: true as const, id: `re_${sent.length}` };
    };

    // dryRun -> zero DB writes, zero Resend calls
    const dry = await runDailyReadoutDispatch(
      makeTestCtx(t),
      { date: "2026-12-08", dryRun: true },
      { now: Date.parse("2026-12-08T14:35:00Z"), specs: [spec], sendEmail: sendOk },
    );
    expect(dry.sent).toBe(false);
    expect(sent).toHaveLength(0);
    expect(await t.query(internal.readouts.ledger.getDigestByDate, { date: "2026-12-08" })).toBeNull();

    // Normal send stores v2
    await runDailyReadoutDispatch(
      makeTestCtx(t),
      { date: "2026-12-08" },
      {
        now: Date.parse("2026-12-08T14:35:00Z"),
        specs: [spec],
        env: { RESEND_API_KEY: "re_test" },
        sendEmail: sendOk,
      },
    );
    expect(sent).toHaveLength(1);
    const v2Html = sent[0]!.html;

    // forceMode: "replay" does NOT invoke evaluator and replays byte-identical HTML with no idempotency key
    const countBeforeReplay = count;
    const replayed = await runDailyReadoutDispatch(
      makeTestCtx(t),
      { date: "2026-12-08", forceMode: "replay" },
      {
        now: Date.parse("2026-12-08T15:00:00Z"),
        specs: [spec],
        env: { RESEND_API_KEY: "re_test" },
        sendEmail: sendOk,
      },
    );
    expect(replayed.sent).toBe(true);
    expect(count).toBe(countBeforeReplay);
    expect(sent[1]!.html).toBe(v2Html);
    expect(sent[1]!.key).toBeUndefined();

    // forceMode: "recompute" failure leaves canonical stored digest UNTOUCHED
    await expect(
      runDailyReadoutDispatch(
        makeTestCtx(t),
        { date: "2026-12-08", forceMode: "recompute" },
        {
          now: Date.parse("2026-12-08T15:10:00Z"),
          specs: [spec],
          env: { RESEND_API_KEY: "re_test" },
          sendEmail: async () => {
            throw new ResendSendError(503, "boom");
          },
        },
      ),
    ).rejects.toThrow();
    const afterFailedRecompute = await t.query(internal.readouts.ledger.getDigestByDate, {
      date: "2026-12-08",
    });
    expect(afterFailedRecompute?.payload?.html).toBe(v2Html);
    expect(afterFailedRecompute?.resendId).toBe("re_1");
  });

  test("regression: real lifecycleExperimentSpec queries getLifecycleEnrollmentBounds with now, expired retry (>20h) abandons without sending, and pending digest rerun does not retire newly-final spec", async () => {
    const t = convexTest(schema, modules);
    const monNow = Date.parse("2026-12-07T14:35:00Z");

    // 1. Real lifecycleExperimentSpec works cleanly against getLifecycleEnrollmentBounds (requires now)
    await t.run(async (ctx) => {
      await ctx.db.insert("lifecycleEnrollments", {
        userId: "u_real_1",
        cohort: "treatment",
        enrolledAt: monNow - 2 * 86_400_000,
      });
    });
    const lcRun = await runDailyReadoutDispatch(
      makeTestCtx(t),
      { date: "2026-12-07", dryRun: true },
      { now: monNow, specs: [lifecycleExperimentSpec] },
    );
    expect(lcRun.renderedData.activeRows[0]?.experimentId).toBe("lifecycle-experiment");
    expect(lcRun.renderedData.activeRows[0]?.verdict).not.toBe("BROKEN");

    // 2. Expired scheduled retry (>20h old) abandons without calling Resend
    await t.mutation(internal.readouts.ledger.claimSendPayload, {
      experimentId: DIGEST_EXPERIMENT_ID,
      period: "2026-12-05",
      kind: "digest",
      now: monNow - READOUT_RETRY_MAX_AGE_MS - 60_000,
      payload: { to: "elie@worldmonitor.app", subject: "old", html: "<p>old</p>", text: "old" },
    });
    let expiredCalls = 0;
    const expiredRetry = await runReadoutDeliveryRetry(
      makeTestCtx(t),
      { experimentId: DIGEST_EXPERIMENT_ID, period: "2026-12-05", retryAttempt: 1 },
      {
        now: monNow,
        env: { RESEND_API_KEY: "re_test" },
        sendEmail: async () => {
          expiredCalls++;
          return { sent: true, id: "re_bad" };
        },
      },
    );
    expect(expiredRetry).toEqual({ sent: false, reason: "retry_window_expired" });
    expect(expiredCalls).toBe(0);

    // 3. Pending digest rerun reuses original non-final digest and MUST NOT retire a newly-final spec
    let phase: "running" | "final" = "running";
    const flipSpec = makeStubSpec("flip-spec", { retireOnFinal: true }, async (ctx) => ({
      experimentId: "flip-spec",
      period: ctx.period,
      evaluatedAt: ctx.now,
      verdict: "PASS",
      phase,
      needsAction: phase === "final",
      nextAction: phase === "final" ? "Close #1" : undefined,
      primaryLabel: "Val",
      primaryValue: phase,
      vsPassKill: "ok",
      windowProgress: phase,
      guardrails: [],
      detailSlots: [],
      immediateAlerts: [],
    }));
    // First attempt fails transiently while flip-spec is still running -> leaves pending digest with finalReadouts=[]
    await runDailyReadoutDispatch(
      makeTestCtx(t),
      { date: "2026-12-08" },
      {
        now: Date.parse("2026-12-08T14:35:00Z"),
        specs: [flipSpec],
        env: { RESEND_API_KEY: "re_test" },
        sendEmail: async () => {
          throw new ResendSendError(503, "down");
        },
      },
    );
    // Second attempt runs after flip-spec became final, reuses earlier pending digest, succeeds -> MUST NOT stamp finalDeliveredDate
    phase = "final";
    const second = await runDailyReadoutDispatch(
      makeTestCtx(t),
      { date: "2026-12-08" },
      {
        now: Date.parse("2026-12-08T14:40:00Z"),
        specs: [flipSpec],
        env: { RESEND_API_KEY: "re_test" },
        sendEmail: async () => ({ sent: true, id: "re_reused_ok" }),
      },
    );
    expect(second.sent).toBe(true);
    const stamped = await t.query(internal.readouts.ledger.getFinalDeliveredRow, {
      experimentId: "flip-spec",
    });
    expect(stamped).toBeNull();
  });

  test("uses injected deps.now for retry scheduling even when wall clock is in 2027 (#1)", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(Date.parse("2027-01-01T00:00:00Z"));
      const t = convexTest(schema, modules);
      const spec = makeStubSpec("clock-spec", { cadence: { kind: "daily" } }, async (ctx) => ({
        experimentId: "clock-spec",
        period: ctx.period,
        evaluatedAt: ctx.now,
        verdict: "PASS",
        phase: "running",
        needsAction: false,
        primaryLabel: "Val",
        primaryValue: "ok",
        vsPassKill: "ok",
        windowProgress: "running",
        guardrails: [],
        detailSlots: [],
        immediateAlerts: [],
      }));

      const res = await runDailyReadoutDispatch(
        makeTestCtx(t),
        { date: "2026-12-08" },
        {
          now: Date.parse("2026-12-08T14:35:00Z"),
          specs: [spec],
          env: { RESEND_API_KEY: "re_test" },
          sendEmail: async () => {
            throw new ResendSendError(503, "transient");
          },
        },
      );
      expect(res.sent).toBe(false);
      expect(res.reason).toBe("retry_scheduled");
    } finally {
      vi.useRealTimers();
    }
  });

  test("transient isActive throw on non-due day preserves stored weekly PASS evaluation (#7)", async () => {
    const t = convexTest(schema, modules);
    let failGate = false;
    let evalCalls = 0;
    const weeklySpec = makeStubSpec(
      "weekly-gate-spec",
      {
        cadence: { kind: "weekly", dayOfWeek: "monday" },
        isActive: async () => {
          if (failGate) throw new Error("transient Convex read timeout");
          return { active: true };
        },
      },
      async (ctx) => {
        evalCalls++;
        return {
          experimentId: "weekly-gate-spec",
          period: ctx.period,
          evaluatedAt: ctx.now,
          verdict: "PASS",
          phase: "running",
          needsAction: false,
          primaryLabel: "Lift",
          primaryValue: "+4.2 pp",
          vsPassKill: ">= +3.0 pp",
          windowProgress: "active",
          guardrails: [],
          detailSlots: [],
          immediateAlerts: [],
        };
      },
    );

    // Monday 2026-12-07: due -> evaluates and stores PASS for 2026-W50
    await runDailyReadoutDispatch(
      makeTestCtx(t),
      { date: "2026-12-07" },
      {
        now: Date.parse("2026-12-07T14:35:00Z"),
        specs: [weeklySpec],
        env: { RESEND_API_KEY: "re_test" },
        sendEmail: async () => ({ sent: true, id: "re_mon" }),
      },
    );
    expect(evalCalls).toBe(1);

    // Tuesday 2026-12-08: not due, and isActive throws -> must preserve stored PASS (not overwrite with BROKEN)
    failGate = true;
    const tue = await runDailyReadoutDispatch(
      makeTestCtx(t),
      { date: "2026-12-08" },
      {
        now: Date.parse("2026-12-08T14:35:00Z"),
        specs: [weeklySpec],
        env: { RESEND_API_KEY: "re_test" },
        sendEmail: async () => ({ sent: true, id: "re_tue" }),
      },
    );
    expect(evalCalls).toBe(1);
    expect(tue.renderedData.activeRows[0]?.verdict).toBe("PASS");

    const stored = await t.query(internal.readouts.ledger.getEvaluationByPeriod, {
      experimentId: "weekly-gate-spec",
      period: "2026-W50",
    });
    expect(stored?.verdict).toBe("PASS");
  });

  test("weekly BROKEN catch-up retries on Tue/Wed send zero duplicate immediate alerts (#6)", async () => {
    const t = convexTest(schema, modules);
    const alertIdempotencyKeys: string[] = [];
    const leakyWeeklySpec = makeStubSpec(
      "weekly-alert-spec",
      { cadence: { kind: "weekly", dayOfWeek: "monday" } },
      async (ctx) => ({
        experimentId: "weekly-alert-spec",
        period: ctx.period,
        evaluatedAt: ctx.now,
        verdict: "BROKEN",
        phase: "running",
        needsAction: true,
        cause: "1 holdout leak",
        nextAction: "Fix gating",
        primaryLabel: "Holdout leak",
        primaryValue: "1",
        vsPassKill: "0",
        windowProgress: "active",
        guardrails: [
          {
            id: "holdout_leak",
            label: "Holdout leak",
            severity: "red",
            triggered: true,
            immediateAlert: true,
            summary: "1 leak",
          },
        ],
        detailSlots: [],
        immediateAlerts: [
          {
            eventKey: "holdout_leak",
            label: "Holdout leak",
            subjectDetail: "Holdout leak: 1",
            summary: "1 email sent to holdout",
            detailSlots: [],
          },
        ],
      }),
    );

    const sendEmail = async (_ctx: unknown, req: { idempotencyKey?: string }) => {
      if (req.idempotencyKey?.startsWith("alert/")) {
        alertIdempotencyKeys.push(req.idempotencyKey);
      }
      return { sent: true, id: `re_${req.idempotencyKey}` };
    };

    // Monday: initial evaluation fires 1 alert keyed by ISO week 2026-W50
    const mon = await runDailyReadoutDispatch(
      makeTestCtx(t),
      { date: "2026-12-07" },
      { now: Date.parse("2026-12-07T14:35:00Z"), specs: [leakyWeeklySpec], env: { RESEND_API_KEY: "re_test" }, sendEmail },
    );
    expect(mon.immediateAlertsSent).toBe(1);
    expect(alertIdempotencyKeys).toEqual(["alert/weekly-alert-spec/2026-W50/holdout_leak"]);

    // Tuesday & Wednesday catch-up retries: ZERO additional alerts sent
    const tue = await runDailyReadoutDispatch(
      makeTestCtx(t),
      { date: "2026-12-08" },
      { now: Date.parse("2026-12-08T14:35:00Z"), specs: [leakyWeeklySpec], env: { RESEND_API_KEY: "re_test" }, sendEmail },
    );
    const wed = await runDailyReadoutDispatch(
      makeTestCtx(t),
      { date: "2026-12-09" },
      { now: Date.parse("2026-12-09T14:35:00Z"), specs: [leakyWeeklySpec], env: { RESEND_API_KEY: "re_test" }, sendEmail },
    );
    expect(tue.immediateAlertsSent).toBe(0);
    expect(wed.immediateAlertsSent).toBe(0);
    expect(alertIdempotencyKeys).toHaveLength(1);
  });

  test("weekly isActive gate failures on catch-up days advance catchupRetries and stop at the 2-attempt cap", async () => {
    const t = convexTest(schema, modules);
    let evalCalls = 0;
    let shouldGateThrow = true;
    const throwingGateSpec = makeStubSpec(
      "weekly-gate-cap",
      {
        cadence: { kind: "weekly", dayOfWeek: "monday" },
        isActive: async () => {
          if (shouldGateThrow) throw new Error("Convex transient error");
          return { active: true };
        },
      },
      async (ctx) => {
        evalCalls++;
        return {
          experimentId: "weekly-gate-cap",
          period: ctx.period,
          evaluatedAt: ctx.now,
          verdict: "PASS",
          phase: "running",
          needsAction: false,
          primaryLabel: "Metric",
          primaryValue: "1",
          vsPassKill: "pass",
          windowProgress: "wk 1",
          guardrails: [],
          detailSlots: [],
          immediateAlerts: [],
        };
      },
    );
    const sendEmail = async () => ({ sent: true, id: "re_ok" });

    // Mon (due), Tue (catch-up #1), Wed (catch-up #2) all throw in isActive -> catchupRetries reaches 2
    for (const date of ["2026-12-07", "2026-12-08", "2026-12-09"]) {
      await runDailyReadoutDispatch(
        makeTestCtx(t),
        { date },
        { now: Date.parse(`${date}T14:35:00Z`), specs: [throwingGateSpec], env: { RESEND_API_KEY: "re_test" }, sendEmail },
      );
    }

    // Thu: even if isActive recovers, catchupRetries === 2 stops further catch-up retries until next Monday
    shouldGateThrow = false;
    await runDailyReadoutDispatch(
      makeTestCtx(t),
      { date: "2026-12-10" },
      { now: Date.parse("2026-12-10T14:35:00Z"), specs: [throwingGateSpec], env: { RESEND_API_KEY: "re_test" }, sendEmail },
    );

    expect(evalCalls).toBe(0);
    const row = (await t.query(internal.readouts.ledger.getEvaluationByPeriod, {
      experimentId: "weekly-gate-cap",
      period: "2026-W50",
    })) as { catchupRetries?: number; verdict?: string } | null;
    expect(row?.verdict).toBe("BROKEN");
    expect(row?.catchupRetries).toBe(2);
  });

  test("historical date dispatch does not overwrite live seed-meta:readout:digest", async () => {
    const t = convexTest(schema, modules);
    let redisWrites = 0;
    const spec = makeStubSpec("hist-spec", {}, async (ctx) => ({
      experimentId: "hist-spec",
      period: ctx.period,
      evaluatedAt: ctx.now,
      verdict: "PASS",
      phase: "running",
      needsAction: false,
      primaryLabel: "Metric",
      primaryValue: "1",
      vsPassKill: "pass",
      windowProgress: "day 1",
      guardrails: [],
      detailSlots: [],
      immediateAlerts: [],
    }));

    const res = await runDailyReadoutDispatch(
      makeTestCtx(t),
      { date: "2026-12-07" },
      {
        now: Date.parse("2026-12-08T16:10:00Z"),
        specs: [spec],
        env: {
          RESEND_API_KEY: "re_test",
          UPSTASH_REDIS_REST_URL: "https://redis.test",
          UPSTASH_REDIS_REST_TOKEN: "rtok",
        },
        fetchImpl: async () => {
          redisWrites++;
          return new Response(JSON.stringify([{ result: "OK" }]), { status: 200 });
        },
        sendEmail: async () => ({ sent: true, id: "re_hist" }),
      },
    );

    expect(res.sent).toBe(true);
    expect(redisWrites).toBe(0);
  });

  test("red alert newly discovered on a weekly catch-up day is delivered once (not dropped)", async () => {
    const t = convexTest(schema, modules);
    const alertKeys: string[] = [];
    let attempt = 0;

    const spec = makeStubSpec(
      "weekly-catchup-new-alert",
      { cadence: { kind: "weekly", dayOfWeek: "monday" } },
      async (ctx) => {
        attempt++;
        if (attempt === 1) {
          // Monday evaluator throws -> stored as BROKEN with 0 alerts
          throw new Error("Monday upstream outage");
        }
        // Tuesday catch-up succeeds and detects a red holdout leak
        return {
          experimentId: "weekly-catchup-new-alert",
          period: ctx.period,
          evaluatedAt: ctx.now,
          verdict: "KILL",
          phase: "running",
          needsAction: true,
          cause: "Holdout leak detected on catch-up",
          primaryLabel: "Leak",
          primaryValue: "1",
          vsPassKill: "0",
          windowProgress: "wk 1",
          guardrails: [
            {
              id: "holdout_leak",
              label: "Holdout leak",
              severity: "red",
              triggered: true,
              immediateAlert: true,
              summary: "1 leak",
            },
          ],
          detailSlots: [],
          immediateAlerts: [
            {
              eventKey: "holdout_leak",
              label: "Holdout leak",
              subjectDetail: "Holdout leak: 1",
              summary: "1 email sent to holdout",
              detailSlots: [],
            },
          ],
        };
      },
    );

    const sendEmail = async (_ctx: unknown, req: { idempotencyKey?: string }) => {
      if (req.idempotencyKey?.startsWith("alert/")) {
        alertKeys.push(req.idempotencyKey);
      }
      return { sent: true, id: `re_${req.idempotencyKey}` };
    };

    const mon = await runDailyReadoutDispatch(
      makeTestCtx(t),
      { date: "2026-12-07" },
      { now: Date.parse("2026-12-07T14:35:00Z"), specs: [spec], env: { RESEND_API_KEY: "re_test" }, sendEmail },
    );
    expect(mon.immediateAlertsSent).toBe(0);

    const tue = await runDailyReadoutDispatch(
      makeTestCtx(t),
      { date: "2026-12-08" },
      { now: Date.parse("2026-12-08T14:35:00Z"), specs: [spec], env: { RESEND_API_KEY: "re_test" }, sendEmail },
    );
    expect(tue.immediateAlertsSent).toBe(1);
    expect(alertKeys).toEqual(["alert/weekly-catchup-new-alert/2026-W50/holdout_leak"]);
  });

  test("post-midnight digest retry uses conditional Lua EVAL to clear yesterday's watchdog error without clobbering newer dates", async () => {
    const t = convexTest(schema, modules);
    const redisCmds: string[][][] = [];
    const spec = makeStubSpec("midnight-retry", {}, async (ctx) => ({
      experimentId: "midnight-retry",
      period: ctx.period,
      evaluatedAt: ctx.now,
      verdict: "PASS",
      phase: "running",
      needsAction: false,
      primaryLabel: "Metric",
      primaryValue: "1",
      vsPassKill: "pass",
      windowProgress: "day 1",
      guardrails: [],
      detailSlots: [],
      immediateAlerts: [],
    }));

    const first = await runDailyReadoutDispatch(
      makeTestCtx(t),
      { date: "2026-12-08" },
      {
        now: Date.parse("2026-12-08T14:35:00Z"),
        specs: [spec],
        env: { RESEND_API_KEY: "re_test" },
        sendEmail: async () => {
          throw new ResendSendError(503, "Resend outage");
        },
      },
    );
    expect(first.sent).toBe(false);

    // Retry succeeds at 00:50 UTC the next day (within 20h window)
    const retryRes = await runReadoutDeliveryRetry(
      makeTestCtx(t),
      { experimentId: DIGEST_EXPERIMENT_ID, period: "2026-12-08", retryAttempt: 5 },
      {
        now: Date.parse("2026-12-09T00:50:00Z"),
        env: {
          RESEND_API_KEY: "re_test",
          UPSTASH_REDIS_REST_URL: "https://redis.test",
          UPSTASH_REDIS_REST_TOKEN: "rtok",
        },
        fetchImpl: async (_url, init) => {
          redisCmds.push(JSON.parse(String(init?.body)) as string[][]);
          return new Response(JSON.stringify([{ result: 1 }]), { status: 200 });
        },
        sendEmail: async () => ({ sent: true, id: "re_midnight_ok" }),
      },
    );

    expect(retryRes.sent).toBe(true);
    expect(redisCmds).toHaveLength(1);
    const evalCmd = redisCmds[0]!.find((c) => c[0] === "EVAL")!;
    expect(evalCmd).toBeTruthy();
    expect(evalCmd[4]).toBe(DIGEST_HEALTH_META_KEY);
    expect(evalCmd[9]).toBe("2026-12-08");
    expect(JSON.parse(evalCmd[7]!).status).toBe("ok");
  });

  test("dispatch + real Umami adapter succeed when wall clock is in 2027 while logical deps.now is 2026-12-07", async () => {
    const t = convexTest(schema, modules);
    vi.spyOn(Date, "now").mockReturnValue(Date.parse("2027-06-01T00:00:00Z"));

    const res = await runDailyReadoutDispatch(
      makeTestCtx(t),
      { date: "2026-12-07" },
      {
        now: Date.parse("2026-12-07T14:35:00Z"),
        specs: [signUpEscapeSpec],
        env: {
          RESEND_API_KEY: "re_test",
          UMAMI_API_USERNAME: "viewer",
          UMAMI_API_PASSWORD: "secret",
          CLERK_SECRET_KEY: "sk_test",
        },
        fetchImpl: async (url) => {
          if (url.endsWith("/api/auth/login")) {
            return new Response(JSON.stringify({ token: "jwt" }), { status: 200 });
          }
          if (url.includes("/v1/users/count")) {
            return new Response(JSON.stringify({ total_count: 100 }), { status: 200 });
          }
          return new Response(JSON.stringify([]), { status: 200 });
        },
        sendEmail: async () => ({ sent: true, id: "re_2027_clock" }),
      },
    );

    expect(res.sent).toBe(true);
    const row = res.renderedData.activeRows.find((r) => r.experimentId === "sign-up-escape");
    expect(row).toBeTruthy();
    expect(row?.verdict).not.toBe("BROKEN");
  });

  test("runSpecRecompute replaces stale cached weekly evaluations in ledger without sending email and validates experimentIds", async () => {
    const t = convexTest(schema, modules);
    let currentVerdict: "KILL" | "INCONCLUSIVE" = "KILL";
    const weeklySpec = makeStubSpec(
      "weekly-analyst",
      { title: "Weekly analyst", cadence: { kind: "weekly", dayOfWeek: "wednesday" } },
      async (ctx) => ({
        experimentId: "weekly-analyst",
        period: ctx.period,
        evaluatedAt: ctx.now,
        verdict: currentVerdict,
        phase: "running",
        needsAction: currentVerdict === "KILL",
        cause: currentVerdict === "KILL" ? "stale premature kill" : "day 4/14 tracking",
        primaryLabel: "Exposure",
        primaryValue: "5.6%",
        vsPassKill: "pass >= 10%",
        windowProgress: "day 4 of 14",
        guardrails: [],
        detailSlots: [],
        immediateAlerts: [],
      }),
    );

    const sentEmails: string[] = [];
    // Wednesday dispatch persists stale KILL under 2026-W49
    await runDailyReadoutDispatch(
      makeTestCtx(t),
      { date: "2026-12-02" },
      {
        now: Date.parse("2026-12-02T09:48:00Z"),
        specs: [weeklySpec],
        env: { RESEND_API_KEY: "re_test" },
        sendEmail: async ( _ctx, opts) => {
          sentEmails.push(opts.subject);
          return { sent: true, id: "re_wed" };
        },
      },
    );
    expect(sentEmails).toHaveLength(1);
    expect(sentEmails[0]).toContain("1 KILL");

    // Spec evaluator fix deploys on Thursday; runSpecRecompute refreshes 2026-W49 with zero emails
    currentVerdict = "INCONCLUSIVE";
    const recomputeRes = await runSpecRecompute(
      makeTestCtx(t),
      { date: "2026-12-03", experimentIds: ["weekly-analyst"] },
      {
        now: Date.parse("2026-12-03T06:15:00Z"),
        specs: [weeklySpec],
        env: { RESEND_API_KEY: "re_test" },
        sendEmail: async () => {
          throw new Error("recomputeSpecs must never send email");
        },
      },
    );
    expect(recomputeRes.refreshed).toEqual([
      {
        experimentId: "weekly-analyst",
        period: "2026-W49",
        verdict: "INCONCLUSIVE",
        phase: "running",
        needsAction: false,
        cause: "day 4/14 tracking",
      },
    ]);
    expect(recomputeRes.skipped).toEqual([]);

    // Next day's digest reads the refreshed INCONCLUSIVE row for 2026-W49 (no stale KILL)
    const fri = await runDailyReadoutDispatch(
      makeTestCtx(t),
      { date: "2026-12-04" },
      {
        now: Date.parse("2026-12-04T02:00:00Z"),
        specs: [weeklySpec],
        env: { RESEND_API_KEY: "re_test" },
        sendEmail: async (_ctx, opts) => {
          sentEmails.push(opts.subject);
          return { sent: true, id: "re_fri" };
        },
      },
    );
    expect(fri.renderedData.counts.kill).toBe(0);
    expect(fri.renderedData.needsYou).toHaveLength(0);
    expect(fri.renderedData.activeRows[0]?.verdict).toBe("INCONCLUSIVE");

    // Rejects unknown experimentIds and non-today dates
    await expect(
      runSpecRecompute(
        makeTestCtx(t),
        { date: "2026-12-03", experimentIds: ["nonexistent-spec"] },
        { now: Date.parse("2026-12-03T06:15:00Z"), specs: [weeklySpec] },
      ),
    ).rejects.toThrow("Unknown experimentId(s): nonexistent-spec");

    await expect(
      runSpecRecompute(
        makeTestCtx(t),
        { date: "2026-12-01", experimentIds: ["weekly-analyst"] },
        { now: Date.parse("2026-12-03T06:15:00Z"), specs: [weeklySpec] },
      ),
    ).rejects.toThrow("only permitted for today UTC");

    // Skips weekly spec before its scheduled weekday when no row exists for the week
    const monBeforeWed = await runSpecRecompute(
      makeTestCtx(t),
      { date: "2026-12-07" }, // Monday of 2026-W50; weekly-analyst runs Wednesday
      { now: Date.parse("2026-12-07T06:00:00Z"), specs: [weeklySpec] },
    );
    expect(monBeforeWed.refreshed).toEqual([]);
    expect(monBeforeWed.skipped).toEqual([
      { experimentId: "weekly-analyst", reason: "scheduled_weekday_not_reached" },
    ]);

    // When recompute hits a transient BROKEN error while a non-broken row exists,
    // it preserves the ledger row and reports it in `skipped` rather than `refreshed`.
    const brokenSpec = makeStubSpec(
      "weekly-analyst",
      { title: "Weekly analyst", cadence: { kind: "weekly", dayOfWeek: "wednesday" } },
      async (ctx) => ({
        experimentId: "weekly-analyst",
        period: ctx.period,
        evaluatedAt: ctx.now,
        verdict: "BROKEN",
        phase: "running",
        needsAction: true,
        cause: "upstream 503",
        primaryLabel: "Exposure",
        primaryValue: "n/a",
        vsPassKill: "pass >= 10%",
        windowProgress: "day 4 of 14",
        guardrails: [],
        detailSlots: [],
        immediateAlerts: [],
      }),
    );
    const preserved = await runSpecRecompute(
      makeTestCtx(t),
      { date: "2026-12-03", experimentIds: ["weekly-analyst"] },
      { now: Date.parse("2026-12-03T06:20:00Z"), specs: [brokenSpec] },
    );
    expect(preserved.refreshed).toEqual([]);
    expect(preserved.skipped).toHaveLength(1);
    expect(preserved.skipped[0]?.reason).toContain("preserved_existing_non_broken");
    const storedRow = await t.query(internal.readouts.ledger.getEvaluationByPeriod, {
      experimentId: "weekly-analyst",
      period: "2026-W49",
    });
    expect(storedRow?.verdict).toBe("INCONCLUSIVE");

    // Uses prior period's snapshot (beforePeriod), never the current week's own snapshot
    const seenPrevSnapshots: unknown[] = [];
    const wowSpec = makeStubSpec(
      "wow-weekly",
      { title: "WoW weekly", cadence: { kind: "weekly", dayOfWeek: "monday" } },
      async (ctx) => {
        seenPrevSnapshots.push(ctx.previousSnapshot);
        return {
          experimentId: "wow-weekly",
          period: ctx.period,
          evaluatedAt: ctx.now,
          verdict: "PASS",
          phase: "running",
          needsAction: false,
          primaryLabel: "Count",
          primaryValue: "10",
          vsPassKill: ">= 1",
          windowProgress: "rolling 7d",
          guardrails: [],
          snapshot: { week: ctx.period },
          detailSlots: [],
          immediateAlerts: [],
        };
      },
    );
    await runDailyReadoutDispatch(
      makeTestCtx(t),
      { date: "2026-11-30" }, // 2026-W49
      {
        now: Date.parse("2026-11-30T02:00:00Z"),
        specs: [wowSpec],
        env: { RESEND_API_KEY: "re_test" },
        sendEmail: async () => ({ sent: true, id: "re_w49" }),
      },
    );
    await runDailyReadoutDispatch(
      makeTestCtx(t),
      { date: "2026-12-07" }, // 2026-W50
      {
        now: Date.parse("2026-12-07T02:00:00Z"),
        specs: [wowSpec],
        env: { RESEND_API_KEY: "re_test" },
        sendEmail: async () => ({ sent: true, id: "re_w50" }),
      },
    );
    await runSpecRecompute(
      makeTestCtx(t),
      { date: "2026-12-07", experimentIds: ["wow-weekly"] },
      { now: Date.parse("2026-12-07T06:00:00Z"), specs: [wowSpec] },
    );
    expect(seenPrevSnapshots[2]).toEqual({ week: "2026-W49" });
  });

  test("core engine: specVersion bump auto-recomputes cached weekly rows, fixed-window guard demotes premature verdicts, and weekly amber carry-overs do not repeat alerts", async () => {
    const t = convexTest(schema, modules);

    // 1. specVersion bump auto-invalidates stale cached weekly KILL on a non-due weekday
    const v1Spec = makeStubSpec(
      "versioned-weekly",
      { title: "Versioned weekly", cadence: { kind: "weekly", dayOfWeek: "wednesday" }, specVersion: 1 },
      async (ctx) => ({
        experimentId: "versioned-weekly",
        period: ctx.period,
        evaluatedAt: ctx.now,
        verdict: "KILL",
        phase: "running",
        needsAction: true,
        cause: "old v1 logic",
        primaryLabel: "Exposure",
        primaryValue: "5.6%",
        vsPassKill: ">= 10%",
        windowProgress: "day 3 of 14",
        guardrails: [],
        detailSlots: [],
        immediateAlerts: [],
      }),
    );
    await runDailyReadoutDispatch(
      makeTestCtx(t),
      { date: "2026-12-02" },
      {
        now: Date.parse("2026-12-02T02:00:00Z"),
        specs: [v1Spec],
        env: { RESEND_API_KEY: "re_test" },
        sendEmail: async () => ({ sent: true, id: "re_v1" }),
      },
    );

    const v2Spec = makeStubSpec(
      "versioned-weekly",
      { title: "Versioned weekly", cadence: { kind: "weekly", dayOfWeek: "wednesday" }, specVersion: 2 },
      async (ctx) => ({
        experimentId: "versioned-weekly",
        period: ctx.period,
        evaluatedAt: ctx.now,
        verdict: "INCONCLUSIVE",
        phase: "running",
        needsAction: false,
        cause: "new v2 mid-window tracking",
        primaryLabel: "Exposure",
        primaryValue: "5.6%",
        vsPassKill: ">= 10%",
        windowProgress: "day 4 of 14",
        guardrails: [],
        detailSlots: [],
        immediateAlerts: [],
      }),
    );
    const thuAutoRefresh = await runDailyReadoutDispatch(
      makeTestCtx(t),
      { date: "2026-12-03" }, // Thursday (non-due day) auto-recomputes because specVersion 1 -> 2
      {
        now: Date.parse("2026-12-03T02:00:00Z"),
        specs: [v2Spec],
        env: { RESEND_API_KEY: "re_test" },
        sendEmail: async () => ({ sent: true, id: "re_v2" }),
      },
    );
    expect(thuAutoRefresh.renderedData.counts.kill).toBe(0);
    expect(thuAutoRefresh.renderedData.needsYou).toHaveLength(0);
    expect(thuAutoRefresh.renderedData.activeRows[0]?.verdict).toBe("INCONCLUSIVE");

    // 2. Engine-level fixed-window guard demotes premature KILL (no red guardrail) mid-window,
    //    while preserving a genuine red-guardrail KILL.
    const fixedWindow = {
      kind: "fixed" as const,
      startMs: Date.parse("2026-12-01T00:00:00Z"),
      endMs: Date.parse("2026-12-15T00:00:00Z"),
      days: 14,
    };
    const prematureFixedKill = makeStubSpec(
      "fixed-premature",
      { title: "Fixed premature", window: fixedWindow, retireOnFinal: true },
      async (ctx) => ({
        experimentId: "fixed-premature",
        period: ctx.period,
        evaluatedAt: ctx.now,
        verdict: "KILL",
        phase: "running",
        needsAction: true,
        cause: "day 3 below threshold",
        primaryLabel: "Lift",
        primaryValue: "+1%",
        vsPassKill: ">= +10%",
        windowProgress: "day 3 of 14",
        guardrails: [],
        detailSlots: [],
        immediateAlerts: [],
      }),
    );
    const safetyBreachFixedKill = makeStubSpec(
      "fixed-safety-breach",
      { title: "Fixed safety breach", window: fixedWindow, retireOnFinal: true },
      async (ctx) => ({
        experimentId: "fixed-safety-breach",
        period: ctx.period,
        evaluatedAt: ctx.now,
        verdict: "KILL",
        phase: "running",
        needsAction: true,
        cause: "lost critical story",
        primaryLabel: "Lost",
        primaryValue: "1",
        vsPassKill: "0 lost",
        windowProgress: "day 3 of 14",
        guardrails: [
          {
            id: "lost_critical",
            label: "Lost critical",
            severity: "red",
            triggered: true,
            summary: "1 lost critical",
          },
        ],
        detailSlots: [],
        immediateAlerts: [],
      }),
    );
    const midWindowCheck = await runDailyReadoutDispatch(
      makeTestCtx(t),
      { date: "2026-12-04" },
      {
        now: Date.parse("2026-12-04T02:00:00Z"),
        specs: [prematureFixedKill, safetyBreachFixedKill],
        env: { RESEND_API_KEY: "re_test" },
        sendEmail: async () => ({ sent: true, id: "re_fixed" }),
      },
    );
    const demotedRow = midWindowCheck.renderedData.activeRows.find(
      (r) => r.experimentId === "fixed-premature",
    );
    const breachRow = midWindowCheck.renderedData.activeRows.find(
      (r) => r.experimentId === "fixed-safety-breach",
    );
    expect(demotedRow?.verdict).toBe("INCONCLUSIVE");
    expect(breachRow?.verdict).toBe("KILL");
    expect(midWindowCheck.renderedData.needsYou.map((n) => n.experimentId)).toEqual([
      "fixed-safety-breach",
    ]);

    // 3. Weekly non-final amber INCONCLUSIVE appears in Needs You on its scheduled weekday
    //    and does NOT repeat [ALERT] / Needs You on carry-over days.
    const amberWeekly = makeStubSpec(
      "amber-weekly",
      { title: "Amber weekly", cadence: { kind: "weekly", dayOfWeek: "thursday" } },
      async (ctx) => ({
        experimentId: "amber-weekly",
        period: ctx.period,
        evaluatedAt: ctx.now,
        verdict: "INCONCLUSIVE",
        phase: "running",
        needsAction: true,
        cause: "marginals span target",
        nextAction: "Check joint query",
        primaryLabel: "Rate",
        primaryValue: "<=2.6%",
        vsPassKill: "< 1%",
        windowProgress: "rolling 7d",
        guardrails: [],
        detailSlots: [],
        immediateAlerts: [],
      }),
    );
    const thuAmber = await runDailyReadoutDispatch(
      makeTestCtx(t),
      { date: "2026-12-10" }, // Thursday of 2026-W50
      {
        now: Date.parse("2026-12-10T02:00:00Z"),
        specs: [amberWeekly],
        env: { RESEND_API_KEY: "re_test" },
        sendEmail: async () => ({ sent: true, id: "re_thu_amber" }),
      },
    );
    expect(thuAmber.renderedData.needsYou).toHaveLength(1);
    expect(thuAmber.renderedData.counts.inconclusiveAction).toBe(1);
    expect(thuAmber.subject).toContain("1 inconclusive");

    const friCarryover = await runDailyReadoutDispatch(
      makeTestCtx(t),
      { date: "2026-12-11" }, // Friday carry-over
      {
        now: Date.parse("2026-12-11T02:00:00Z"),
        specs: [amberWeekly],
        env: { RESEND_API_KEY: "re_test" },
        sendEmail: async () => ({ sent: true, id: "re_fri_amber" }),
      },
    );
    expect(friCarryover.renderedData.needsYou).toHaveLength(0);
    expect(friCarryover.renderedData.counts.inconclusiveAction).toBe(0);
    expect(friCarryover.subject).toContain("1 running");
    expect(friCarryover.renderedData.activeRows[0]?.verdict).toBe("INCONCLUSIVE");

    // Same-day silent recompute producing an actionable amber INCONCLUSIVE still surfaces in that day's digest
    await runSpecRecompute(
      makeTestCtx(t),
      { date: "2026-12-12", experimentIds: ["amber-weekly"] },
      { now: Date.parse("2026-12-12T01:00:00Z"), specs: [amberWeekly] },
    );
    const satAfterSameDayRecompute = await runDailyReadoutDispatch(
      makeTestCtx(t),
      { date: "2026-12-12" },
      {
        now: Date.parse("2026-12-12T02:00:00Z"),
        specs: [amberWeekly],
        env: { RESEND_API_KEY: "re_test" },
        sendEmail: async () => ({ sent: true, id: "re_sat_recomputed" }),
      },
    );
    expect(satAfterSameDayRecompute.renderedData.needsYou).toHaveLength(1);
    expect(satAfterSameDayRecompute.renderedData.counts.inconclusiveAction).toBe(1);

    // 4. Throwing specVersion=2 weekly evaluator stamps specVersion=2 on the BROKEN row
    //    so subsequent catch-up retries are bounded (never stuck in an infinite version-refresh loop).
    let throwCalls = 0;
    const throwingV2 = makeStubSpec(
      "throwing-v2",
      { title: "Throwing v2", cadence: { kind: "weekly", dayOfWeek: "monday" }, specVersion: 2 },
      async () => {
        throwCalls++;
        throw new Error("boom");
      },
    );
    for (const day of ["2026-12-14", "2026-12-15", "2026-12-16", "2026-12-17"]) {
      await runDailyReadoutDispatch(
        makeTestCtx(t),
        { date: day },
        {
          now: Date.parse(`${day}T02:00:00Z`),
          specs: [throwingV2],
          env: { RESEND_API_KEY: "re_test" },
          sendEmail: async () => ({ sent: true, id: `re_${day}` }),
        },
      );
    }
    // 1 initial attempt (Mon) + 2 bounded catch-up retries (Tue, Wed); Thu skips.
    expect(throwCalls).toBe(3);
  });

  test("stamps digest, active-row, detail-section, and immediate-alert schedules into dispatched emails", async () => {
    const t = convexTest(schema, modules);
    const sent: Array<{ subject: string; html: string; text: string }> = [];

    const dailySpec = makeStubSpec(
      "sched-daily",
      {
        title: "Daily scheduled check",
        cadence: { kind: "daily" },
        schedule: {
          upstream: "Capture every 20m; audit 12:15 UTC",
          settlement: "36h post-UTC-day",
        },
      },
      async (ctx) => ({
        experimentId: "sched-daily",
        period: ctx.period,
        evaluatedAt: ctx.now,
        verdict: "KILL",
        phase: "running",
        needsAction: true,
        nextAction: "Inspect loss",
        cause: "1 critical lost",
        primaryLabel: "Lost",
        primaryValue: "1",
        primaryNumeric: 1,
        vsPassKill: "pass 0",
        windowProgress: "day 1 of 7",
        guardrails: [
          { id: "lost", label: "Lost critical", severity: "red", triggered: true, immediateAlert: true, summary: "1 lost" },
        ],
        detailSlots: [],
        immediateAlerts: [
          {
            eventKey: "lost_1",
            label: "Lost critical",
            subjectDetail: "Daily scheduled check: 1 lost",
            summary: "1 critical story lost.",
          },
        ],
      }),
    );

    const awaitingWeekly = makeStubSpec(
      "sched-weekly-awaiting",
      {
        title: "Weekly scheduled check",
        cadence: { kind: "weekly", dayOfWeek: "wednesday" },
        schedule: { upstream: "Tuesday 05:17 UTC snapshot" },
      },
      async () => {
        throw new Error("should not run on Monday before first Wednesday");
      },
    );

    // 2026-12-07 is a Monday, so awaitingWeekly stays AWAITING while dailySpec evaluates and fires an alert.
    const res = await runDailyReadoutDispatch(
      makeTestCtx(t),
      { date: "2026-12-07" },
      {
        now: Date.parse("2026-12-07T02:00:00Z"),
        specs: [dailySpec, awaitingWeekly],
        env: { RESEND_API_KEY: "re_test" },
        sendEmail: async (_ctx, msg) => {
          sent.push({ subject: msg.subject, html: msg.html, text: msg.text });
          return { sent: true, id: `re_sched_${sent.length}` };
        },
      },
    );

    expect(res.sent).toBe(true);
    expect(res.renderedData.digestSchedule).toBe("Daily 02:00 UTC (watchdog 03:30 UTC)");
    expect(res.renderedData.activeRows.find((r) => r.experimentId === "sched-daily")?.schedule).toEqual({
      readout: "Daily 02:00 UTC",
      upstream: "Capture every 20m; audit 12:15 UTC",
      settlement: "36h post-UTC-day",
    });
    expect(res.renderedData.activeRows.find((r) => r.experimentId === "sched-weekly-awaiting")?.schedule).toEqual({
      readout: "Weekly Wednesday 02:00 UTC",
      upstream: "Tuesday 05:17 UTC snapshot",
    });
    expect(res.renderedData.detailSections[0]?.schedule).toEqual({
      readout: "Daily 02:00 UTC",
      upstream: "Capture every 20m; audit 12:15 UTC",
      settlement: "36h post-UTC-day",
    });

    // Immediate alert email carries the spec schedule
    const alertEmail = sent.find((m) => m.subject.includes("Daily scheduled check: 1 lost"));
    expect(alertEmail?.text).toContain(
      "Schedule: Readout: Daily 02:00 UTC · Upstream: Capture every 20m; audit 12:15 UTC · Settle: 36h post-UTC-day",
    );
    // Digest email carries digest schedule, active-row readout + awaiting upstream, and detail schedule
    const digestEmail = sent.find((m) => m.subject.includes("Daily readout 2026-12-07"));
    expect(digestEmail?.text).toContain("Schedule: Daily 02:00 UTC (watchdog 03:30 UTC)");
    expect(digestEmail?.text).toContain("Weekly Wednesday 02:00 UTC");
    expect(digestEmail?.text).toContain("upstream: Tuesday 05:17 UTC snapshot");
    expect(digestEmail?.html).toContain("Capture every 20m; audit 12:15 UTC");
  });

  test("event-scoped immediate alerts fire once across multi-day windows, honor legacy date-prefixed rows, and still fire for new event keys", async () => {
    const t = convexTest(schema, modules);
    const sentKeys: string[] = [];
    let activeEventKey = "lost_critical_2026-12-02";

    const dailyWindowSpec = makeStubSpec(
      "event-scoped-daily",
      { title: "Multi-day window check", cadence: { kind: "daily" } },
      async (ctx) => ({
        experimentId: "event-scoped-daily",
        period: ctx.period,
        evaluatedAt: ctx.now,
        verdict: "KILL",
        phase: "running",
        needsAction: true,
        nextAction: "Inspect loss",
        cause: "Historical day lost critical stories",
        primaryLabel: "Lost",
        primaryValue: "2",
        primaryNumeric: 2,
        vsPassKill: "pass 0",
        windowProgress: "day 4 of 7",
        guardrails: [
          { id: "lost", label: "Lost critical", severity: "red", triggered: true, immediateAlert: true, summary: "2 lost" },
        ],
        detailSlots: [],
        immediateAlerts: [
          {
            eventKey: activeEventKey,
            dedupeScope: "event",
            label: "Lost critical",
            subjectDetail: `Alert loss ${activeEventKey}`,
            summary: `Event ${activeEventKey}`,
          },
        ],
      }),
    );

    const sendEmail = async (_ctx: unknown, msg: { idempotencyKey?: string }) => {
      if (msg.idempotencyKey) sentKeys.push(msg.idempotencyKey);
      return { sent: true, id: `re_ev_${sentKeys.length}` };
    };

    // Day 1: fires once with event-scoped idempotency key (no date prefix)
    const day1 = await runDailyReadoutDispatch(
      makeTestCtx(t),
      { date: "2026-12-05" },
      { now: Date.parse("2026-12-05T02:00:00Z"), specs: [dailyWindowSpec], env: { RESEND_API_KEY: "re_test" }, sendEmail },
    );
    expect(day1.immediateAlertsSent).toBe(1);
    expect(sentKeys).toContain("alert/event-scoped-daily/lost_critical_2026-12-02");

    // Day 2: same historical event stays in the 7d window -> must NOT re-page
    const day2 = await runDailyReadoutDispatch(
      makeTestCtx(t),
      { date: "2026-12-06" },
      { now: Date.parse("2026-12-06T02:00:00Z"), specs: [dailyWindowSpec], env: { RESEND_API_KEY: "re_test" }, sendEmail },
    );
    expect(day2.immediateAlertsSent).toBe(0);

    // Day 3: a NEW day loses a critical story -> fires immediately
    activeEventKey = "lost_critical_2026-12-04";
    const day3 = await runDailyReadoutDispatch(
      makeTestCtx(t),
      { date: "2026-12-07" },
      { now: Date.parse("2026-12-07T02:00:00Z"), specs: [dailyWindowSpec], env: { RESEND_API_KEY: "re_test" }, sendEmail },
    );
    expect(day3.immediateAlertsSent).toBe(1);
    expect(sentKeys).toContain("alert/event-scoped-daily/lost_critical_2026-12-04");

    // Legacy transition: pre-existing date-prefixed sent row suppresses re-send on first event-scoped run
    await t.run(async (ctx) => {
      await ctx.db.insert("readoutRuns", {
        experimentId: "__alert__/event-scoped-daily",
        period: "2026-12-06/lost_critical_2026-12-01",
        kind: "alert",
        evaluatedAt: Date.parse("2026-12-06T02:00:00Z"),
        status: "sent",
        sentAt: Date.parse("2026-12-06T02:00:05Z"),
      });
    });
    activeEventKey = "lost_critical_2026-12-01";
    const day4 = await runDailyReadoutDispatch(
      makeTestCtx(t),
      { date: "2026-12-08" },
      { now: Date.parse("2026-12-08T02:00:00Z"), specs: [dailyWindowSpec], env: { RESEND_API_KEY: "re_test" }, sendEmail },
    );
    expect(day4.immediateAlertsSent).toBe(0);

    // Abandoned recovery: if credentials were missing until retries abandoned the row,
    // a dispatch within READOUT_RETRY_MAX_AGE_MS still returns retry_window_expired,
    // while a later day's dispatch (> READOUT_RETRY_MAX_AGE_MS later) reclaims and delivers once.
    activeEventKey = "lost_critical_2026-12-05";
    await t.run(async (ctx) => {
      await ctx.db.insert("readoutRuns", {
        experimentId: "__alert__/event-scoped-daily",
        period: "lost_critical_2026-12-05",
        kind: "alert",
        evaluatedAt: Date.parse("2026-12-09T02:00:00Z"),
        claimedAt: Date.parse("2026-12-09T02:00:00Z"),
        status: "abandoned",
        retryCount: 4,
      });
    });
    // Use fresh digest date 2026-12-09 so dispatch evaluates specs and reaches claimSendPayload
    const sameDay = await runDailyReadoutDispatch(
      makeTestCtx(t),
      { date: "2026-12-09" },
      {
        now: Date.parse("2026-12-09T14:00:00Z"),
        specs: [dailyWindowSpec],
        env: { RESEND_API_KEY: "re_test" },
        sendEmail,
      },
    );
    expect(sameDay.sent).toBe(true);
    expect(sameDay.immediateAlertsSent).toBe(0);

    const nextDay = await runDailyReadoutDispatch(
      makeTestCtx(t),
      { date: "2026-12-10" },
      {
        now: Date.parse("2026-12-10T02:00:00Z"),
        specs: [dailyWindowSpec],
        env: { RESEND_API_KEY: "re_test" },
        sendEmail,
      },
    );
    expect(nextDay.sent).toBe(true);
    expect(nextDay.immediateAlertsSent).toBe(1);
    expect(sentKeys).toContain("alert/event-scoped-daily/lost_critical_2026-12-05");

    const afterRecovery = await runDailyReadoutDispatch(
      makeTestCtx(t),
      { date: "2026-12-11" },
      {
        now: Date.parse("2026-12-11T02:00:00Z"),
        specs: [dailyWindowSpec],
        env: { RESEND_API_KEY: "re_test" },
        sendEmail,
      },
    );
    expect(afterRecovery.sent).toBe(true);
    expect(afterRecovery.immediateAlertsSent).toBe(0);
  });

  describe("sign-up escape (#11510) reads fresh data every day of its fixed window", () => {
    const escapeEnv = {
      RESEND_API_KEY: "re_test",
      UMAMI_API_USERNAME: "viewer",
      UMAMI_API_PASSWORD: "pw",
      CLERK_SECRET_KEY: "sk_test",
    };
    const escapeFetch = async (url: string) => {
      if (url.endsWith("/api/auth/login")) {
        return new Response(JSON.stringify({ token: "jwt" }), { status: 200 });
      }
      if (url.includes("/v1/users/count")) {
        return new Response(JSON.stringify({ total_count: 120 }), { status: 200 });
      }
      return new Response(JSON.stringify([]), { status: 200 });
    };
    async function runEscapeOn(t: ReturnType<typeof convexTest>, date: string) {
      return runDailyReadoutDispatch(
        makeTestCtx(t),
        { date },
        {
          now: Date.parse(`${date}T02:00:00Z`),
          specs: [signUpEscapeSpec],
          env: escapeEnv,
          fetchImpl: escapeFetch,
          sendEmail: async () => ({ sent: true, id: `re_escape_${date}` }),
        },
      );
    }

    test("a Saturday digest shows a Saturday evaluation, not the Monday snapshot", async () => {
      const t = convexTest(schema, modules);
      await runEscapeOn(t, "2026-12-07");
      const saturday = await runEscapeOn(t, "2026-12-12");

      const row = saturday.renderedData.activeRows.find((r) => r.experimentId === "sign-up-escape");
      expect(row?.lastEvaluatedAt).toBe(Date.parse("2026-12-12T02:00:00Z"));
      const section = saturday.renderedData.detailSections.find((d) => d.experimentId === "sign-up-escape");
      expect(section?.evaluatedAt).toBe(Date.parse("2026-12-12T02:00:00Z"));
      const perDay = section?.slots.find((s) => s.kind === "table" && s.title === "Per-day breakdown (UTC)");
      expect(perDay?.kind === "table" ? perDay.rows.at(-1)?.[0] : null).toBe("2026-12-12");
    });

    test("the final verdict lands on the first digest after the window closes (2026-12-15), not a week later", async () => {
      const t = convexTest(schema, modules);
      const dec14 = await runEscapeOn(t, "2026-12-14");
      // 2026-12-14 02:00 UTC is before the window ends at 04:21 UTC.
      expect(dec14.renderedData.finalReadouts).toHaveLength(0);

      const dec15 = await runEscapeOn(t, "2026-12-15");
      const final = dec15.renderedData.finalReadouts.find((f) => f.experimentId === "sign-up-escape");
      expect(final).toBeDefined();
      expect(final?.verdict).not.toBe("BROKEN");
    });
  });

  describe("lifecycle A/B (#11549) and WM Analyst (#11508) switch from a weekly snapshot to daily runs", () => {
    const liveEnv = {
      RESEND_API_KEY: "re_test",
      UMAMI_API_USERNAME: "viewer",
      UMAMI_API_PASSWORD: "pw",
    };
    const emptyUmamiFetch = async (url: string) => {
      if (url.endsWith("/api/auth/login")) {
        return new Response(JSON.stringify({ token: "jwt" }), { status: 200 });
      }
      return new Response(JSON.stringify([]), { status: 200 });
    };
    async function runOn(
      t: ReturnType<typeof convexTest>,
      date: string,
      spec: ReadoutSpecDefinition,
      sendEmail: (ctx: unknown, req: { idempotencyKey?: string }) => Promise<{ sent: boolean; id: string }> =
        async () => ({ sent: true, id: `re_${date}` }),
    ) {
      return runDailyReadoutDispatch(
        makeTestCtx(t),
        { date },
        {
          now: Date.parse(`${date}T02:00:00Z`),
          specs: [spec],
          env: liveEnv,
          fetchImpl: emptyUmamiFetch,
          sendEmail,
        },
      );
    }
    async function enroll(t: ReturnType<typeof convexTest>, userId: string, cohort: "treatment" | "holdout") {
      await t.run(async (ctx) => {
        await ctx.db.insert("lifecycleEnrollments", {
          userId,
          cohort,
          enrolledAt: Date.parse("2026-12-05T12:00:00Z"),
        });
      });
    }
    async function leakEmail(
      t: ReturnType<typeof convexTest>,
      userId: string,
      stage: "s0" | "s1",
      sentAt: number,
    ) {
      await t.run(async (ctx) => {
        await ctx.db.insert("lifecycleEmails", {
          userId,
          stage,
          status: "sent",
          claimedAt: sentAt - 5_000,
          sentAt,
        });
      });
    }

    for (const { spec, weeklyDay, weeklyDate } of [
      { spec: lifecycleExperimentSpec, weeklyDay: "monday" as const, weeklyDate: "2026-12-07" },
      { spec: wmAnalystAdoptionSpec, weeklyDay: "wednesday" as const, weeklyDate: "2026-12-09" },
    ]) {
      test(`${spec.id}: the first daily digest after the weekly ${weeklyDay} snapshot shows a fresh evaluation, once`, async () => {
        const t = convexTest(schema, modules);
        await enroll(t, "u_treat_1", "treatment");
        await runOn(t, weeklyDate, { ...spec, cadence: { kind: "weekly", dayOfWeek: weeklyDay } });

        const sat = await runOn(t, "2026-12-12", spec);
        const sun = await runOn(t, "2026-12-13", spec);

        for (const [run, date] of [
          [sat, "2026-12-12"],
          [sun, "2026-12-13"],
        ] as const) {
          const rows = run.renderedData.activeRows.filter((r) => r.experimentId === spec.id);
          expect(rows).toHaveLength(1);
          expect(rows[0]?.lastEvaluatedAt).toBe(Date.parse(`${date}T02:00:00Z`));
          expect(rows[0]?.period).toBe(date);
          const sections = run.renderedData.detailSections.filter((d) => d.experimentId === spec.id);
          expect(sections).toHaveLength(1);
          expect(sections[0]?.evaluatedAt).toBe(Date.parse(`${date}T02:00:00Z`));
        }
      });
    }

    test("wm-analyst-adoption: the final verdict lands on 2026-12-14, the first digest after the window closes", async () => {
      const t = convexTest(schema, modules);
      await runOn(t, "2026-12-09", { ...wmAnalystAdoptionSpec, cadence: { kind: "weekly", dayOfWeek: "wednesday" } });

      const dec13 = await runOn(t, "2026-12-13", wmAnalystAdoptionSpec);
      expect(dec13.renderedData.finalReadouts).toHaveLength(0);

      const dec14 = await runOn(t, "2026-12-14", wmAnalystAdoptionSpec);
      const final = dec14.renderedData.finalReadouts.find((f) => f.experimentId === "wm-analyst-adoption");
      expect(final).toBeDefined();
      expect(final?.verdict).not.toBe("BROKEN");
    });

    test("lifecycle-experiment: a holdout leak emails once per new leaked email, not every daily run, even after a deleted account lowers the count", async () => {
      const t = convexTest(schema, modules);
      await enroll(t, "u_treat_1", "treatment");
      await enroll(t, "u_hold_1", "holdout");
      await leakEmail(t, "u_hold_1", "s0", Date.parse("2026-12-12T00:00:05Z"));

      const alertKeys: string[] = [];
      const sendEmail = async (_ctx: unknown, req: { idempotencyKey?: string }) => {
        if (req.idempotencyKey?.startsWith("alert/")) alertKeys.push(req.idempotencyKey);
        return { sent: true, id: `re_${req.idempotencyKey}` };
      };

      const breach = await runOn(t, "2026-12-12", lifecycleExperimentSpec, sendEmail);
      expect(alertKeys).toHaveLength(1);
      expect(JSON.stringify(breach.renderedData.detailSections)).toContain("First-day data unavailable");
      const repeat = await runOn(t, "2026-12-13", lifecycleExperimentSpec, sendEmail);
      expect(JSON.stringify(repeat.renderedData.detailSections)).toContain("24h hosted checkout");
      expect(alertKeys).toHaveLength(1);

      await leakEmail(t, "u_hold_1", "s1", Date.parse("2026-12-14T00:00:05Z"));
      await runOn(t, "2026-12-14", lifecycleExperimentSpec, sendEmail);
      await runOn(t, "2026-12-15", lifecycleExperimentSpec, sendEmail);
      expect(alertKeys).toHaveLength(2);

      // Account deletion removes u_hold_1's rows; a new holdout account then
      // gets one leaked email, so the leak count is back to 1.
      await t.run(async (ctx) => {
        const emails = await ctx.db
          .query("lifecycleEmails")
          .withIndex("by_userId_stage", (q) => q.eq("userId", "u_hold_1"))
          .collect();
        const enrollments = await ctx.db
          .query("lifecycleEnrollments")
          .withIndex("by_userId", (q) => q.eq("userId", "u_hold_1"))
          .collect();
        for (const row of [...emails, ...enrollments]) await ctx.db.delete(row._id);
      });
      await enroll(t, "u_hold_2", "holdout");
      await leakEmail(t, "u_hold_2", "s0", Date.parse("2026-12-16T00:00:05Z"));
      await runOn(t, "2026-12-16", lifecycleExperimentSpec, sendEmail);
      await runOn(t, "2026-12-17", lifecycleExperimentSpec, sendEmail);
      expect(alertKeys).toHaveLength(3);
      expect(new Set(alertKeys).size).toBe(3);
    });

    test("lifecycle-experiment: deleting the newest leaked account does not re-alert the older leak", async () => {
      const t = convexTest(schema, modules);
      await enroll(t, "u_treat_1", "treatment");
      await enroll(t, "u_hold_1", "holdout");
      await enroll(t, "u_hold_2", "holdout");
      await leakEmail(t, "u_hold_1", "s0", Date.parse("2026-12-12T00:00:05Z"));
      await leakEmail(t, "u_hold_2", "s0", Date.parse("2026-12-12T01:00:05Z"));

      const alertKeys: string[] = [];
      const sendEmail = async (_ctx: unknown, req: { idempotencyKey?: string }) => {
        if (req.idempotencyKey?.startsWith("alert/")) alertKeys.push(req.idempotencyKey);
        return { sent: true, id: `re_${req.idempotencyKey}` };
      };

      await runOn(t, "2026-12-12", lifecycleExperimentSpec, sendEmail);
      expect(alertKeys).toHaveLength(1);

      await t.run(async (ctx) => {
        const emails = await ctx.db
          .query("lifecycleEmails")
          .withIndex("by_userId_stage", (q) => q.eq("userId", "u_hold_2"))
          .collect();
        const enrollments = await ctx.db
          .query("lifecycleEnrollments")
          .withIndex("by_userId", (q) => q.eq("userId", "u_hold_2"))
          .collect();
        for (const row of [...emails, ...enrollments]) await ctx.db.delete(row._id);
      });
      const dec13 = await runOn(t, "2026-12-13", lifecycleExperimentSpec, sendEmail);
      expect(alertKeys).toHaveLength(1);
      // The leak is still on record: the digest row stays red.
      const row = dec13.renderedData.activeRows.find((r) => r.experimentId === "lifecycle-experiment");
      expect(row?.verdict).toBe("BROKEN");
    });

    test("lifecycle-experiment: an abandoned alert for a deleted leak does not block the older leak's alert", async () => {
      const t = convexTest(schema, modules);
      await enroll(t, "u_treat_1", "treatment");
      await enroll(t, "u_hold_1", "holdout");
      await enroll(t, "u_hold_2", "holdout");
      await leakEmail(t, "u_hold_1", "s0", Date.parse("2026-12-12T00:00:05Z"));
      await leakEmail(t, "u_hold_2", "s0", Date.parse("2026-12-12T01:00:05Z"));

      const alertKeys: string[] = [];
      const sendEmail = async (_ctx: unknown, req: { idempotencyKey?: string }) => {
        if (req.idempotencyKey?.startsWith("alert/")) alertKeys.push(req.idempotencyKey);
        return { sent: true, id: `re_${req.idempotencyKey}` };
      };

      await runOn(t, "2026-12-12", lifecycleExperimentSpec, sendEmail);
      expect(alertKeys).toHaveLength(1);

      // The newest leak's alert never got delivered, then its account was deleted.
      await t.run(async (ctx) => {
        const alerts = await ctx.db
          .query("readoutRuns")
          .withIndex("by_experiment_period", (q) => q.eq("experimentId", "__alert__/lifecycle-experiment"))
          .collect();
        for (const row of alerts) await ctx.db.patch(row._id, { status: "abandoned" });
        const emails = await ctx.db
          .query("lifecycleEmails")
          .withIndex("by_userId_stage", (q) => q.eq("userId", "u_hold_2"))
          .collect();
        const enrollments = await ctx.db
          .query("lifecycleEnrollments")
          .withIndex("by_userId", (q) => q.eq("userId", "u_hold_2"))
          .collect();
        for (const row of [...emails, ...enrollments]) await ctx.db.delete(row._id);
      });
      await runOn(t, "2026-12-13", lifecycleExperimentSpec, sendEmail);
      expect(alertKeys).toHaveLength(2);
      expect(new Set(alertKeys).size).toBe(2);
    });

    test("lifecycle-experiment: an earlier-created held holdout row that sends after a newer leak still triggers a new alert", async () => {
      const t = convexTest(schema, modules);
      await enroll(t, "u_treat_1", "treatment");
      await enroll(t, "u_hold_1", "holdout");
      await enroll(t, "u_hold_2", "holdout");

      // u_hold_1's row is created first as "held", then u_hold_2 is created and sent.
      const heldId = await t.run(async (ctx) =>
        ctx.db.insert("lifecycleEmails", {
          userId: "u_hold_1",
          stage: "s1",
          status: "held",
          claimedAt: Date.parse("2026-12-11T12:00:00Z"),
        }),
      );
      await leakEmail(t, "u_hold_2", "s0", Date.parse("2026-12-12T01:00:00Z"));

      const alertKeys: string[] = [];
      const sendEmail = async (_ctx: unknown, req: { idempotencyKey?: string }) => {
        if (req.idempotencyKey?.startsWith("alert/")) alertKeys.push(req.idempotencyKey);
        return { sent: true, id: `re_${req.idempotencyKey}` };
      };

      await runOn(t, "2026-12-12", lifecycleExperimentSpec, sendEmail);
      expect(alertKeys).toHaveLength(1);

      // The earlier-created held row now transitions to "sent" after the first alert.
      await t.run(async (ctx) => {
        await ctx.db.patch(heldId, {
          status: "sent",
          sentAt: Date.parse("2026-12-12T18:00:00Z"),
        });
      });
      await runOn(t, "2026-12-13", lifecycleExperimentSpec, sendEmail);
      expect(alertKeys).toHaveLength(2);
      expect(new Set(alertKeys).size).toBe(2);
    });

    test("lifecycle-experiment: a stale pending alert (>20h) for a deleted leak does not block the older leak's alert", async () => {
      const t = convexTest(schema, modules);
      await enroll(t, "u_treat_1", "treatment");
      await enroll(t, "u_hold_1", "holdout");
      await enroll(t, "u_hold_2", "holdout");
      await leakEmail(t, "u_hold_1", "s0", Date.parse("2026-12-12T00:00:05Z"));
      await leakEmail(t, "u_hold_2", "s0", Date.parse("2026-12-12T01:00:05Z"));

      const alertKeys: string[] = [];
      const sendEmail = async (_ctx: unknown, req: { idempotencyKey?: string }) => {
        if (req.idempotencyKey?.startsWith("alert/")) alertKeys.push(req.idempotencyKey);
        return { sent: true, id: `re_${req.idempotencyKey}` };
      };

      await runOn(t, "2026-12-12", lifecycleExperimentSpec, sendEmail);
      expect(alertKeys).toHaveLength(1);

      // Simulate an action crash that left the alert stuck in "pending" past the 20h retry window,
      // then delete the newer leaked account before the next daily run (24h later).
      await t.run(async (ctx) => {
        const alerts = await ctx.db
          .query("readoutRuns")
          .withIndex("by_experiment_period", (q) => q.eq("experimentId", "__alert__/lifecycle-experiment"))
          .collect();
        for (const row of alerts) {
          await ctx.db.patch(row._id, {
            status: "pending",
            sentAt: undefined,
            claimedAt: Date.parse("2026-12-12T02:00:00Z"),
          });
        }
        const emails = await ctx.db
          .query("lifecycleEmails")
          .withIndex("by_userId_stage", (q) => q.eq("userId", "u_hold_2"))
          .collect();
        const enrollments = await ctx.db
          .query("lifecycleEnrollments")
          .withIndex("by_userId", (q) => q.eq("userId", "u_hold_2"))
          .collect();
        for (const row of [...emails, ...enrollments]) await ctx.db.delete(row._id);
      });
      await runOn(t, "2026-12-13", lifecycleExperimentSpec, sendEmail);
      expect(alertKeys).toHaveLength(2);
      expect(new Set(alertKeys).size).toBe(2);
    });
  });

  test("daily dispatch shares one Umami coordinator across all 5 Umami specs (bounded concurrency, single login, deduped overlapping days)", async () => {
    const t = convexTest(schema, modules);
    const now = Date.parse("2026-12-13T02:00:48Z");
    let umamiActive = 0;
    let umamiPeak = 0;
    let umamiLogins = 0;
    const seenMetricsUrls = new Map<string, number>();
    const seenPathUrls = new Map<string, number>();

    const fetchImpl = async (url: string) => {
      if (url.includes("/v1/users/count")) {
        return new Response(JSON.stringify({ total_count: 120 }), { status: 200 });
      }
      if (!url.includes("abacus.worldmonitor.app")) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      umamiActive++;
      if (umamiActive > umamiPeak) umamiPeak = umamiActive;
      try {
        await new Promise((r) => setTimeout(r, 4));
        if (url.endsWith("/api/auth/login")) {
          umamiLogins++;
          return new Response(JSON.stringify({ token: "shared-jwt" }), { status: 200 });
        }
        if (url.includes("/metrics/expanded")) {
          seenPathUrls.set(url, (seenPathUrls.get(url) ?? 0) + 1);
          return new Response(
            JSON.stringify([{ name: "/dashboard", visits: 1000, visitors: 900, pageviews: "1200" }]),
            { status: 200 },
          );
        }
        if (url.includes("/metrics?")) {
          seenMetricsUrls.set(url, (seenMetricsUrls.get(url) ?? 0) + 1);
          return new Response(
            JSON.stringify([
              { x: "sign-up-escape-shown", y: 10 },
              { x: "checkout-start", y: 5 },
              { x: "analyst-question-sent", y: 2 },
              { x: "live-video-attempt-failed", y: 2 },
            ]),
            { status: 200 },
          );
        }
        if (url.includes("/event-data/values")) {
          return new Response(JSON.stringify([{ value: "dashboard", total: 2 }]), { status: 200 });
        }
        if (url.includes("/event-data?")) {
          return new Response(
            JSON.stringify({
              count: 1,
              page: 1,
              pageSize: 2000,
              data: [
                {
                  eventId: "e_bloomberg_1",
                  eventName: "live-video-attempt-failed",
                  eventProperties: [
                    { dataKey: "slot", stringValue: "live-news/bloomberg", dataType: 1 },
                    { dataKey: "outcome", stringValue: "hls-fatal", dataType: 1 },
                  ],
                },
              ],
            }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify([]), { status: 200 });
      } finally {
        umamiActive--;
      }
    };

    const res = await runDailyReadoutDispatch(
      makeTestCtx(t),
      { date: "2026-12-13" },
      {
        now,
        specs: [
          signUpEscapeSpec,
          proCheckoutChooserSpec,
          checkoutAvailabilitySpec,
          wmAnalystAdoptionSpec,
          liveNewsBloombergHlsSpec,
        ],
        env: {
          RESEND_API_KEY: "re_test",
          UMAMI_API_USERNAME: "viewer",
          UMAMI_API_PASSWORD: "pw",
          CLERK_SECRET_KEY: "sk_test",
        },
        fetchImpl,
        sendEmail: async () => ({ sent: true, id: "re_coord_test" }),
      },
    );

    expect(res.sent).toBe(true);
    expect(res.renderedData.counts.broken).toBe(0);
    expect(umamiPeak).toBeLessThanOrEqual(UMAMI_SHARED_MAX_CONCURRENCY);
    expect(umamiLogins).toBe(1);
    // Every identical metrics & expanded-path slice URL is fetched at most once across all 5 specs
    for (const [, count] of seenMetricsUrls) {
      expect(count).toBe(1);
    }
    for (const [, count] of seenPathUrls) {
      expect(count).toBe(1);
    }
  });
});

import { convexTest } from "convex-test";
import { describe, expect, test, vi } from "vitest";
import { __testing__ as healthTesting } from "../../api/health.js";
import { internal } from "../_generated/api";
import { ResendSendError } from "../lib/resendEmail";
import { DIGEST_HEALTH_ACTIVATED_KEY, DIGEST_HEALTH_DATA_KEY, DIGEST_HEALTH_META_KEY } from "../readouts/dispatch";
import { DIGEST_EXPERIMENT_ID } from "../readouts/types";
import { runDigestWatchdogCheck } from "../readouts/watchdog";
import schema from "../schema";

const modules = import.meta.glob("../**/*.ts");

function makeTestCtx(t: ReturnType<typeof convexTest>) {
  return {
    runQuery: (ref: unknown, args: Record<string, unknown>) => t.query(ref as never, args as never),
  };
}

describe("independent 16:00 UTC digest watchdog & api/health integration", () => {
  test("healthy sent digest writes status:ok to seed-meta:readout:digest with zero emails sent", async () => {
    const t = convexTest(schema, modules);
    const now = Date.parse("2026-12-08T16:00:00Z");

    await t.mutation(internal.readouts.ledger.claimSendPayload, {
      experimentId: DIGEST_EXPERIMENT_ID,
      period: "2026-12-08",
      kind: "digest",
      now: now - 3600_000,
      payload: { to: "elie@worldmonitor.app", subject: "s", html: "<p>h</p>", text: "t" },
    });
    await t.mutation(internal.readouts.ledger.markSendDelivered, {
      experimentId: DIGEST_EXPERIMENT_ID,
      period: "2026-12-08",
      now: now - 3500_000,
      resendId: "re_ok",
      keepPayload: true,
    });

    const redisCmds: string[][] = [];
    let emailsSent = 0;
    const res = await runDigestWatchdogCheck(
      makeTestCtx(t),
      { date: "2026-12-08" },
      {
        now,
        env: {
          RESEND_API_KEY: "re_test",
          UPSTASH_REDIS_REST_URL: "https://redis.test",
          UPSTASH_REDIS_REST_TOKEN: "rtok",
        },
        fetchImpl: async (_url, init) => {
          redisCmds.push(...(JSON.parse(String(init?.body)) as string[][]));
          return new Response(JSON.stringify([{ result: "OK" }, { result: "OK" }, { result: "OK" }]), {
            status: 200,
          });
        },
        sendEmail: async () => {
          emailsSent++;
          return { sent: true, id: "re_should_not" };
        },
      },
    );

    expect(res).toEqual({
      date: "2026-12-08",
      healthy: true,
      healthMetaWritten: true,
      fallbackAlertSent: false,
    });
    expect(emailsSent).toBe(0);
    const metaCmd = redisCmds.find((c) => c[1] === DIGEST_HEALTH_META_KEY)!;
    expect(JSON.parse(metaCmd[2]!)).toMatchObject({
      status: "ok",
      recordCount: 1,
      date: "2026-12-08",
    });
    expect(redisCmds.some((c) => c[1] === DIGEST_HEALTH_ACTIVATED_KEY)).toBe(true);
  });

  test("missing, pending_overdue, and abandoned digests write status:error with closed-enum reason, log error, and attempt fallback alert even if Resend 503s", async () => {
    const t = convexTest(schema, modules);
    const now = Date.parse("2026-12-08T16:00:00Z");
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    try {
      // 1. Missing digest + Resend 503 -> still writes Redis status:error without throwing
      const cmds1: string[][] = [];
      const missingRes = await runDigestWatchdogCheck(
        makeTestCtx(t),
        { date: "2026-12-08" },
        {
          now,
          env: {
            RESEND_API_KEY: "re_test",
            UPSTASH_REDIS_REST_URL: "https://redis.test",
            UPSTASH_REDIS_REST_TOKEN: "rtok",
          },
          fetchImpl: async (_url, init) => {
            cmds1.push(...(JSON.parse(String(init?.body)) as string[][]));
            return new Response(JSON.stringify([{ result: 1 }]), {
              status: 200,
            });
          },
          sendEmail: async () => {
            throw new ResendSendError(503, "Resend down");
          },
        },
      );
      expect(missingRes).toEqual({
        date: "2026-12-08",
        healthy: false,
        reason: "missing",
        healthMetaWritten: true,
        fallbackAlertSent: false,
      });
      const evalCmd1 = cmds1.find((c) => c[0] === "EVAL")!;
      expect(evalCmd1[4]).toBe(DIGEST_HEALTH_META_KEY);
      expect(evalCmd1[9]).toBe("2026-12-08");
      const meta1 = JSON.parse(evalCmd1[7]!);
      expect(meta1).toMatchObject({
        status: "error",
        reason: "missing",
        errorCode: "DIGEST_MISSING",
        recordCount: 1,
      });

      // 2. Pending overdue digest -> writes pending_overdue and sends fallback alert with digest-watchdog/<date>
      await t.mutation(internal.readouts.ledger.claimSendPayload, {
        experimentId: DIGEST_EXPERIMENT_ID,
        period: "2026-12-09",
        kind: "digest",
        now: now + 86_400_000 - 3600_000,
        payload: { to: "elie@worldmonitor.app", subject: "s", html: "<p>h</p>", text: "t" },
      });
      let fallbackKey: string | undefined;
      const pendingRes = await runDigestWatchdogCheck(
        makeTestCtx(t),
        { date: "2026-12-09" },
        {
          now: now + 86_400_000,
          env: {
            RESEND_API_KEY: "re_test",
            UPSTASH_REDIS_REST_URL: "https://redis.test",
            UPSTASH_REDIS_REST_TOKEN: "rtok",
          },
          fetchImpl: async () =>
            new Response(JSON.stringify([{ result: "OK" }, { result: "OK" }, { result: "OK" }]), {
              status: 200,
            }),
          sendEmail: async (_ctx, input) => {
            fallbackKey = input.idempotencyKey;
            return { sent: true, id: "re_watchdog" };
          },
        },
      );
      expect(pendingRes.reason).toBe("pending_overdue");
      expect(pendingRes.fallbackAlertSent).toBe(true);
      expect(fallbackKey).toBe("digest-watchdog/2026-12-09");

      // 3. Abandoned digest -> writes abandoned
      await t.mutation(internal.readouts.ledger.abandonSendPayload, {
        experimentId: DIGEST_EXPERIMENT_ID,
        period: "2026-12-09",
        now: now + 86_400_000,
        force: true,
      });
      const abandonedRes = await runDigestWatchdogCheck(
        makeTestCtx(t),
        { date: "2026-12-09" },
        {
          now: now + 86_400_000 + 60_000,
          env: { RESEND_API_KEY: "re_test" },
          sendEmail: async () => ({ sent: true, id: "re_w2" }),
        },
      );
      expect(abandonedRes.reason).toBe("abandoned");
    } finally {
      errSpy.mockRestore();
    }
  });

  test("api/health.js tolerates pre-first-run absence via activation marker and flags SEED_ERROR on fresh status:error", () => {
    expect(healthTesting.STANDALONE_KEYS.readoutDigest).toBe(DIGEST_HEALTH_DATA_KEY);
    expect(healthTesting.SEED_META.readoutDigest.key).toBe(DIGEST_HEALTH_META_KEY);
    expect(healthTesting.SEED_META.readoutDigest.activationKey).toBe(DIGEST_HEALTH_ACTIVATED_KEY);

    const now = Date.parse("2026-12-08T16:01:00Z");

    // Pre-first-run (no data, no meta, activation marker absent -> EMPTY_ON_DEMAND, not CRIT)
    const preRun = healthTesting.classifyKey(
      "readoutDigest",
      DIGEST_HEALTH_DATA_KEY,
      { allowOnDemand: true },
      {
        keyStrens: new Map([[DIGEST_HEALTH_DATA_KEY, 0]]),
        keyErrors: new Map(),
        keyMetaValues: new Map(),
        keyMetaErrors: new Map(),
        activationStates: new Map([["readoutDigest", false]]),
        now,
      },
    );
    expect(preRun.status).toBe("EMPTY_ON_DEMAND");

    // Activated + fresh 1-minute-old status:"error" -> SEED_ERROR (never healthy!)
    const errored = healthTesting.classifyKey(
      "readoutDigest",
      DIGEST_HEALTH_DATA_KEY,
      { allowOnDemand: true },
      {
        keyStrens: new Map([[DIGEST_HEALTH_DATA_KEY, 64]]),
        keyErrors: new Map(),
        keyMetaValues: new Map([
          [
            DIGEST_HEALTH_META_KEY,
            JSON.stringify({
              fetchedAt: now - 60_000,
              recordCount: 1,
              status: "error",
              date: "2026-12-08",
              reason: "missing",
              errorCode: "DIGEST_MISSING",
            }),
          ],
        ]),
        keyMetaErrors: new Map(),
        activationStates: new Map([["readoutDigest", true]]),
        now,
      },
    );
    expect(errored.status).toBe("SEED_ERROR");

    // Activated + fresh status:"ok" -> OK
    const ok = healthTesting.classifyKey(
      "readoutDigest",
      DIGEST_HEALTH_DATA_KEY,
      { allowOnDemand: true },
      {
        keyStrens: new Map([[DIGEST_HEALTH_DATA_KEY, 64]]),
        keyErrors: new Map(),
        keyMetaValues: new Map([
          [
            DIGEST_HEALTH_META_KEY,
            JSON.stringify({
              fetchedAt: now - 60_000,
              recordCount: 1,
              status: "ok",
              date: "2026-12-08",
              sentAt: now - 60_000,
            }),
          ],
        ]),
        keyMetaErrors: new Map(),
        activationStates: new Map([["readoutDigest", true]]),
        now,
      },
    );
    expect(ok.status).toBe("OK");
  });

  test("historical date override does not overwrite live seed-meta:readout:digest (#10)", async () => {
    const t = convexTest(schema, modules);
    let redisWrites = 0;

    // Seed historical 2026-12-07 as sent, while today (2026-12-08) is missing
    await t.mutation(internal.readouts.ledger.claimSendPayload, {
      experimentId: DIGEST_EXPERIMENT_ID,
      period: "2026-12-07",
      kind: "digest",
      now: Date.parse("2026-12-07T14:35:00Z"),
      payload: { to: "elie@worldmonitor.app", subject: "s", html: "<p>h</p>", text: "t" },
    });
    await t.mutation(internal.readouts.ledger.markSendDelivered, {
      experimentId: DIGEST_EXPERIMENT_ID,
      period: "2026-12-07",
      now: Date.parse("2026-12-07T14:36:00Z"),
      resendId: "re_hist",
      keepPayload: true,
    });

    const res = await runDigestWatchdogCheck(
      { runQuery: (ref, args) => t.query(ref as never, args as never) },
      { date: "2026-12-07" },
      {
        now: Date.parse("2026-12-08T16:00:00Z"),
        env: { UPSTASH_REDIS_REST_URL: "https://redis.test", UPSTASH_REDIS_REST_TOKEN: "tok" },
        fetchImpl: async () => {
          redisWrites++;
          return new Response(JSON.stringify([{ result: "OK" }]), { status: 200 });
        },
      },
    );

    expect(res.healthy).toBe(true);
    expect(res.healthMetaWritten).toBe(false);
    expect(redisWrites).toBe(0);
  });

  test("watchdog never overwrites status:ok or fires fallback alarm when a concurrent retry succeeds", async () => {
    const t = convexTest(schema, modules);
    const now = Date.parse("2026-12-08T16:00:00Z");

    // Case A: Redis conditional EVAL returns 0 because retry already wrote status:ok for 2026-12-08
    let emailsSent = 0;
    const skippedRes = await runDigestWatchdogCheck(
      makeTestCtx(t),
      { date: "2026-12-08" },
      {
        now,
        env: {
          RESEND_API_KEY: "re_test",
          UPSTASH_REDIS_REST_URL: "https://redis.test",
          UPSTASH_REDIS_REST_TOKEN: "rtok",
        },
        fetchImpl: async () => new Response(JSON.stringify([{ result: 0 }]), { status: 200 }),
        sendEmail: async () => {
          emailsSent++;
          return { sent: true, id: "re_should_not" };
        },
      },
    );
    expect(skippedRes).toEqual({
      date: "2026-12-08",
      healthy: true,
      healthMetaWritten: false,
      fallbackAlertSent: false,
    });
    expect(emailsSent).toBe(0);

    // Case B: Retry marks the digest sent between initial ledger read and watchdog re-check -> heals Redis ok & skips alarm
    const redisCalls: string[][][] = [];
    let queryCount = 0;
    const raceCtx = {
      runQuery: async (_ref: unknown, _args: Record<string, unknown>) => {
        queryCount++;
        return queryCount === 1
          ? { status: "pending", retryCount: 1 }
          : { status: "sent", sentAt: now - 500 };
      },
    };
    const healedRes = await runDigestWatchdogCheck(
      raceCtx,
      { date: "2026-12-08" },
      {
        now,
        env: {
          RESEND_API_KEY: "re_test",
          UPSTASH_REDIS_REST_URL: "https://redis.test",
          UPSTASH_REDIS_REST_TOKEN: "rtok",
        },
        fetchImpl: async (_url, init) => {
          redisCalls.push(JSON.parse(String(init?.body)) as string[][]);
          return new Response(JSON.stringify([{ result: 1 }]), { status: 200 });
        },
        sendEmail: async () => {
          emailsSent++;
          return { sent: true, id: "re_should_not" };
        },
      },
    );
    expect(healedRes).toEqual({
      date: "2026-12-08",
      healthy: true,
      healthMetaWritten: true,
      fallbackAlertSent: false,
    });
    expect(emailsSent).toBe(0);
    // Final Redis write must be status:"ok"
    const lastWrite = redisCalls[redisCalls.length - 1]!;
    const metaSet = lastWrite.find((c) => c[1] === DIGEST_HEALTH_META_KEY)!;
    expect(JSON.parse(metaSet[2]!).status).toBe("ok");
  });
});

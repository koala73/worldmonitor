// @vitest-environment node

/**
 * U4 (#3199) — gateway wiring for the per-account API rate-limit layer.
 *
 * The per-account burst/meter math is unit-tested in
 * tests/api-key-rate-limit.test.mts; here we STUB that module (per the plan)
 * and assert only the GATEWAY wiring at server/gateway.ts:1034 — the parts the
 * reviewers flagged as defect-prone:
 *   - eligibility via isUserApiKey (user keys carry NO keyCheck.kind)
 *   - the global fallback bypass is ENFORCE-only (shadow keeps it active)
 *   - ordering + 429 shape
 *   - downgraded / ineligible keys are rejected before limiting
 */

import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";

// --- Stub the per-account module: control the burst/meter decisions ---------
const checkBurst = vi.fn();
const reserveDailyMeter = vi.fn();
vi.mock("../_shared/api-key-rate-limit", () => ({
  checkBurst: (...a: unknown[]) => checkBurst(...a),
  reserveDailyMeter: (...a: unknown[]) => reserveDailyMeter(...a),
  rateLimitHeaders: () => ({ "X-RateLimit-Limit": "60", "Retry-After": "30" }),
  ENTERPRISE_API_RATE_LIMIT: 1000,
}));

// --- Stub the global fallback layer: spy whether checkRateLimit runs --------
let endpointPolicy = false;
const checkRateLimit = vi.fn().mockResolvedValue(null);
let globalDenialKnown = false;
const checkFailClosedScopedIpRateLimit = vi.fn().mockResolvedValue(null);
vi.mock("../_shared/rate-limit", async (importActual) => {
  const actual = await importActual<typeof import("../_shared/rate-limit")>();
  return {
    ...actual,
    checkRateLimit: (...a: unknown[]) => checkRateLimit(...a),
    isGlobalRateLimitDenialKnown: () => globalDenialKnown,
    checkFailClosedScopedIpRateLimit: (...a: unknown[]) => checkFailClosedScopedIpRateLimit(...a),
    checkEndpointRateLimit: vi.fn().mockResolvedValue(null),
    hasEndpointRatePolicy: () => endpointPolicy,
  };
});

// --- Stub entitlement resolution: a Starter user, non-tier-gated route -------
const STARTER = {
  planKey: "api_starter",
  features: {
    tier: 2,
    apiAccess: true,
    apiRateLimit: 60,
    apiDailyAllowance: 1000,
    maxDashboards: 25,
    prioritySupport: false,
    exportFormats: ["csv"],
    mcpAccess: true,
  },
  validUntil: Date.now() + 86_400_000,
};
let entitlement: typeof STARTER | { planKey: string; features: Record<string, unknown>; validUntil: number } | null = STARTER;
vi.mock("../_shared/entitlement-check", async (importActual) => {
  const actual = await importActual<typeof import("../_shared/entitlement-check")>();
  return {
    ...actual,
    getRequiredTier: () => null, // not tier-gated
    checkEntitlement: vi.fn().mockResolvedValue(null), // passes
    checkEntitlementDetailed: vi.fn().mockResolvedValue({ response: null, entitlements: null }), // passes
    getEntitlements: Object.assign(vi.fn(async () => entitlement), {
      acceptCachedRow: () => null,
      redisKeyForUser: (id: string) => id,
    }),
  };
});

// --- Stub user-key validation: a valid wm_ key resolves to a userId ----------
// The gateway resolves wm_ keys through the desktop-aware principal (plan
// 2026-10-25-001 U4); an `api` principal with rank 0 is today's API customer.
const prefetch = vi.fn();
vi.mock("../_shared/user-api-key", () => ({
  validateUserApiKeyPrincipal: Object.assign(
    vi.fn(async () => ({ userId: "acct_starter", keyId: "k1", keyKind: "api", keyHash: "h".repeat(64), activeKeyRank: 0 })),
    { prefetchLiveWithEntitlement: () => prefetch() },
  ),
}));

import { createDomainGateway } from "../gateway";
import { validateUserApiKeyPrincipal } from "../_shared/user-api-key";
import { hashKeySync } from "../_shared/usage-identity";
import { OPERATOR_KEY_DAILY_CEILINGS } from "../_shared/high-usage-alarm";

function makeGateway() {
  return createDomainGateway([
    {
      method: "GET",
      path: "/api/news/v1/list-feed-digest",
      handler: async () =>
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    },
  ]);
}

function userKeyRequest() {
  return new Request("https://www.worldmonitor.app/api/news/v1/list-feed-digest", {
    method: "GET",
    headers: { "X-Api-Key": "wm_test_starter_key" },
  });
}

function mixedEnterpriseRequest(sessionToken: string) {
  return new Request("https://www.worldmonitor.app/api/news/v1/list-feed-digest", {
    method: "GET",
    headers: {
      "X-WorldMonitor-Key": sessionToken,
      Cookie: "__Host-wm-pro-key=enterprise-browser-key",
    },
  });
}

const ctx = { waitUntil: () => {} };
const ORIGINAL_ENV = { ...process.env };

beforeEach(() => {
  prefetch.mockReset().mockResolvedValue(null);
  endpointPolicy = false;
  globalDenialKnown = false;
  delete process.env.API_RATE_LIMIT_ENFORCE;
  entitlement = STARTER;
  checkBurst.mockReset().mockResolvedValue({ ok: true });
  reserveDailyMeter.mockReset().mockResolvedValue({
    count: 1,
    overLimit: false,
    metered: true,
    retryAfterSec: 100,
    rollback: async () => {},
  });
  checkRateLimit.mockClear().mockResolvedValue(null);
  checkFailClosedScopedIpRateLimit.mockReset().mockResolvedValue(null);
  delete process.env.UPSTASH_REDIS_REST_URL;
  delete process.env.UPSTASH_REDIS_REST_TOKEN;
});

afterEach(() => {
  for (const k of Object.keys(process.env)) if (!(k in ORIGINAL_ENV)) delete process.env[k];
  Object.assign(process.env, ORIGINAL_ENV);
});

describe("#3199 U4 — gateway per-account rate-limit wiring", () => {
  test("returns a completed pre-auth denial without waiting for the optional read", async () => {
    const slow = Promise.withResolvers<null>();
    prefetch.mockReturnValueOnce(slow.promise);
    checkFailClosedScopedIpRateLimit.mockResolvedValueOnce(new Response(null, { status: 429 }));
    const pending = makeGateway()(userKeyRequest(), ctx);
    try {
      const result = await Promise.race([pending, new Promise<null>(resolve => setImmediate(resolve, null))]);
      expect(prefetch).toHaveBeenCalledOnce();
      expect(result?.status).toBe(429);
    } finally {
      slow.resolve(null);
      await pending;
    }
  });

  test.each([
    ["/api/military/v1/list-military-bases", "", 429],
    ["/api/intelligence/v1/get-pizzint-status", "?include_gdelt=true", 200],
  ] as const)("waits for both admission paths before dispatching %s", async (path, query, status) => {
    for (const enforce of [true, false]) {
      process.env.API_RATE_LIMIT_ENFORCE = String(enforce);
      const handler = vi.fn(async () => Response.json({ ok: true }));
      const gateway = createDomainGateway([{ method: "GET", path, handler }]);
      const limiter = enforce ? checkBurst : checkRateLimit;
      const decision = Promise.withResolvers<void>();
      limiter.mockReturnValueOnce(decision.promise.then(() => {
        if (enforce) return { ok: status === 200, reset: Date.now(), limit: 60 };
        return status === 429 ? new Response(null, { status }) : null;
      }));
      const pending = gateway(new Request("https://www.worldmonitor.app" + path + query, userKeyRequest()), ctx);
      await new Promise<void>(resolve => setImmediate(resolve));
      const early = handler.mock.calls.length;
      const reachedLimiter = limiter.mock.calls.length;
      decision.resolve();
      expect((await pending).status).toBe(status);
      expect(reachedLimiter).toBe(1);
      expect(early).toBe(0);
      expect(handler).toHaveBeenCalledTimes(status === 200 ? 1 : 0);
      if (enforce) expect(reserveDailyMeter).toHaveBeenCalledTimes(status === 200 ? 1 : 0);
    }
  });

  test("a speculative news read rolls back on fallback denial and skips repeated burst denials", async () => {
    process.env.API_RATE_LIMIT_ENFORCE = "true";
    const path = "/api/news/v1/list-source-items";
    const handler = vi.fn(async () => Response.json({ ok: true }));
    const gateway = createDomainGateway([{ method: "GET", path, handler }]);
    const read = () => gateway(new Request("https://www.worldmonitor.app" + path, userKeyRequest()), ctx);
    const rollback = vi.fn(async () => {});
    reserveDailyMeter.mockResolvedValueOnce({ overLimit: false, metered: true, rollback });
    checkBurst.mockResolvedValueOnce({ ok: null, reason: "timeout" });
    checkRateLimit.mockResolvedValueOnce(new Response(null, { status: 429 }));
    expect((await read()).status).toBe(429);
    expect(rollback).toHaveBeenCalledOnce();

    const burst = Promise.withResolvers<{ ok: boolean; reset: number; limit: number }>();
    checkBurst.mockReturnValueOnce(burst.promise);
    const pending = read();
    await new Promise<void>(resolve => setImmediate(resolve));
    const early = handler.mock.calls.length;
    const denied = { ok: false, reset: Date.now() + 60_000, limit: 60 };
    burst.resolve(denied);
    expect((await pending).status).toBe(429);
    expect(early).toBe(2);
    checkBurst.mockResolvedValueOnce(denied);
    expect((await read()).status).toBe(429);
    expect(handler).toHaveBeenCalledTimes(2);
    expect(reserveDailyMeter).toHaveBeenCalledOnce();
    expect(rollback).toHaveBeenCalledOnce();
  });

  test("mixed browser auth keeps the enterprise burst identity stable across wms_ rotation", async () => {
    process.env.WORLDMONITOR_VALID_KEYS = "enterprise-browser-key";
    process.env.API_RATE_LIMIT_ENFORCE = "true";
    const gateway = makeGateway();

    const first = await gateway(mixedEnterpriseRequest("wms_first-anonymous-session"), ctx);
    const second = await gateway(mixedEnterpriseRequest("wms_second-anonymous-session"), ctx);

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(checkBurst).toHaveBeenCalledTimes(2);
    expect(checkBurst.mock.calls.map(([, identity]) => identity)).toEqual([
      hashKeySync("enterprise-browser-key"),
      hashKeySync("enterprise-browser-key"),
    ]);
    expect(checkRateLimit).not.toHaveBeenCalled();
  });

  test("eligible Starter wm_ key engages the per-account layer (isUserApiKey discriminator)", async () => {
    const res = await makeGateway()(userKeyRequest(), ctx);
    expect(res.status).toBe(200);
    // The block ran the burst check for the user key — proves eligibility keys
    // on isUserApiKey, not keyCheck.kind (which is undefined for wm_ keys).
    expect(checkBurst).toHaveBeenCalledWith(60, "acct_starter");
  });

  test("ENFORCE + burst trip → 429 and per-IP checkRateLimit is BYPASSED", async () => {
    process.env.API_RATE_LIMIT_ENFORCE = "true";
    checkBurst.mockResolvedValue({ ok: false, limit: 60, reset: Date.now() + 30_000 });

    const res = await makeGateway()(userKeyRequest(), ctx);
    expect(res.status).toBe(429);
    expect(checkRateLimit).not.toHaveBeenCalled();
  });

  test("SHADOW + burst trip → served (200) and principal global fallback still runs", async () => {
    delete process.env.API_RATE_LIMIT_ENFORCE; // shadow (default)
    checkBurst.mockResolvedValue({ ok: false, limit: 60, reset: Date.now() + 30_000 });

    const res = await makeGateway()(userKeyRequest(), ctx);
    expect(res.status).toBe(200);
    expect(checkRateLimit).toHaveBeenCalledWith(
      expect.any(Request),
      expect.any(Object),
      { principalUserId: "acct_starter", principalScope: "api_key" },
    ); // protection retained in shadow, isolated by the validated key owner
  });

  test.each([
    { name: "shadow", enforce: false, policy: false, early: 1, total: 1 },
    { name: "enforce", enforce: true, policy: false, early: 0, total: 0 },
    { name: "shadow with an endpoint policy", enforce: false, policy: true, early: 0, total: 0 },
  ])("$name: global fallback calls started while the burst check is pending: $early", async ({ enforce, policy, early, total }) => {
    if (enforce) process.env.API_RATE_LIMIT_ENFORCE = "true";
    endpointPolicy = policy;
    const burst = Promise.withResolvers<{ ok: true }>();
    checkBurst.mockReturnValueOnce(burst.promise);
    const handler = vi.fn(async () => Response.json({ ok: true }));
    const path = "/api/news/v1/list-feed-digest";
    const pending = createDomainGateway([{ method: "GET", path, handler }])(userKeyRequest(), ctx);
    await vi.waitFor(() => expect(checkBurst).toHaveBeenCalledOnce());
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(checkRateLimit).toHaveBeenCalledTimes(early);
    expect(reserveDailyMeter).not.toHaveBeenCalled();
    expect(handler).not.toHaveBeenCalled();
    burst.resolve({ ok: true });
    expect((await pending).status).toBe(200);
    expect(checkRateLimit).toHaveBeenCalledTimes(total);
    expect(reserveDailyMeter).toHaveBeenCalledOnce();
  });

  test("shadow: a global denial that lands first still waits for the meter and releases it", async () => {
    const meter = Promise.withResolvers<unknown>();
    const rollback = vi.fn(async () => {});
    reserveDailyMeter.mockReturnValueOnce(meter.promise);
    checkRateLimit.mockResolvedValue(new Response("fallback", { status: 429 }));
    let settled = false;
    const pending = makeGateway()(userKeyRequest(), ctx).finally(() => { settled = true; });
    await vi.waitFor(() => expect(reserveDailyMeter).toHaveBeenCalledOnce());
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(checkRateLimit).toHaveBeenCalledOnce();
    expect(settled).toBe(false);
    meter.resolve({ count: 1, overLimit: false, metered: true, retryAfterSec: 1, rollback });
    const res = await pending;
    expect(res.status).toBe(429);
    expect(await res.text()).toBe("fallback");
    expect(rollback).toHaveBeenCalledOnce();
    expect(checkRateLimit).toHaveBeenCalledOnce();
  });

  test("shadow: a global denial recorded during the account check keeps an overlap route's handler from running", async () => {
    const path = "/api/conflict/v1/list-acled-events";
    const handler = vi.fn(async () => Response.json({ ok: true }));
    checkRateLimit.mockResolvedValue(new Response("fallback", { status: 429 }));
    checkBurst.mockImplementationOnce(async () => {
      globalDenialKnown = true;
      return { ok: true };
    });
    const gateway = createDomainGateway([{ method: "GET", path, handler }]);
    const res = await gateway(new Request("https://www.worldmonitor.app" + path, userKeyRequest()), ctx);
    expect(res.status).toBe(429);
    expect(handler).not.toHaveBeenCalled();
  });

  describe.each([
    "/api/military/v1/get-usni-fleet-report",
    "/api/military/v1/get-theater-posture",
    "/api/natural/v1/list-natural-events",
  ])("overlap route %s", (path) => {
    const start = (handler: () => Promise<Response>) =>
      createDomainGateway([{ method: "GET", path, handler }])(
        new Request("https://www.worldmonitor.app" + path, userKeyRequest()),
        ctx,
      );

    test("shadow: the handler waits for the account check, then runs beside the global check and is discarded on its 429", async () => {
      const burst = Promise.withResolvers<{ ok: true }>();
      const global = Promise.withResolvers<Response | null>();
      const rollback = vi.fn(async () => {});
      checkBurst.mockReturnValueOnce(burst.promise);
      checkRateLimit.mockReturnValueOnce(global.promise);
      reserveDailyMeter.mockResolvedValueOnce({ count: 1, overLimit: false, metered: true, retryAfterSec: 1, rollback });
      const handler = vi.fn(async () => Response.json({ secret: "seeded" }));
      const pending = start(handler);
      await vi.waitFor(() => expect(checkRateLimit).toHaveBeenCalledOnce());
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(handler).not.toHaveBeenCalled();
      burst.resolve({ ok: true });
      await vi.waitFor(() => expect(handler).toHaveBeenCalledOnce());
      global.resolve(new Response("fallback", { status: 429 }));
      const res = await pending;
      expect(res.status).toBe(429);
      expect(await res.text()).toBe("fallback");
      expect(checkRateLimit).toHaveBeenCalledOnce();
      expect(rollback).toHaveBeenCalledOnce();
    });

    test("enforce: the handler runs beside the account check and is discarded on its 429", async () => {
      process.env.API_RATE_LIMIT_ENFORCE = "true";
      // Earlier tests leave acct_starter remembered as denied, which starts no handler.
      vi.mocked(validateUserApiKeyPrincipal).mockResolvedValueOnce({
        userId: "acct_overlap", keyId: "k2", keyKind: "api", keyHash: "h".repeat(64), activeKeyRank: 0,
      });
      const burst = Promise.withResolvers<{ ok: false; limit: number; reset: number }>();
      checkBurst.mockReturnValueOnce(burst.promise);
      const handler = vi.fn(async () => Response.json({ secret: "seeded" }));
      const pending = start(handler);
      await vi.waitFor(() => expect(handler).toHaveBeenCalledOnce());
      expect(checkRateLimit).not.toHaveBeenCalled();
      // Already past, so no denial is remembered for the next case.
      burst.resolve({ ok: false, limit: 60, reset: Date.now() - 1 });
      const res = await pending;
      expect(res.status).toBe(429);
      expect(await res.text()).not.toContain("seeded");
      expect(reserveDailyMeter).not.toHaveBeenCalled();
      expect(checkRateLimit).not.toHaveBeenCalled();
    });
  });

  test("ENFORCE + over daily limit → 429, meter rolled back, per-IP bypassed", async () => {
    process.env.API_RATE_LIMIT_ENFORCE = "true";
    const rollback = vi.fn(async () => {});
    reserveDailyMeter.mockResolvedValue({
      count: 10_001,
      overLimit: true,
      metered: true,
      retryAfterSec: 100,
      rollback,
    });

    const res = await makeGateway()(userKeyRequest(), ctx);
    expect(res.status).toBe(429);
    expect(rollback).toHaveBeenCalledTimes(1);
    expect(checkRateLimit).not.toHaveBeenCalled();
  });

  test("#4635 U4 — ENFORCE burst 429 → informative body (plan, limit, limit_type, upgrade_url)", async () => {
    process.env.API_RATE_LIMIT_ENFORCE = "true";
    checkBurst.mockResolvedValue({ ok: false, limit: 60, reset: Date.now() + 30_000 });

    const res = await makeGateway()(userKeyRequest(), ctx);
    expect(res.status).toBe(429);
    const body = await res.json();
    expect(body).toMatchObject({
      plan: "api_starter",
      limit: 60,
      limit_type: "per_minute",
      upgrade_url: expect.any(String),
    });
    expect(typeof body.reset).toBe("string");
  });

  test("#4635 U4 — ENFORCE daily 429 → informative body names the sold limit + daily type", async () => {
    process.env.API_RATE_LIMIT_ENFORCE = "true";
    reserveDailyMeter.mockResolvedValue({
      count: 1_001, overLimit: true, metered: true, retryAfterSec: 100, rollback: async () => {},
    });

    const res = await makeGateway()(userKeyRequest(), ctx);
    expect(res.status).toBe(429);
    const body = await res.json();
    expect(body).toMatchObject({
      plan: "api_starter",
      limit: 1000,
      limit_type: "daily",
      upgrade_url: expect.any(String),
    });
  });

  test("ENFORCE + within limits → served, per-IP bypassed", async () => {
    process.env.API_RATE_LIMIT_ENFORCE = "true";
    const res = await makeGateway()(userKeyRequest(), ctx);
    expect(res.status).toBe(200);
    expect(checkRateLimit).not.toHaveBeenCalled();
  });

  test.each(['timeout', 'not_configured', 'error'])("unavailable burst (%s) retains daily metering and principal fallback", async (reason) => {
    process.env.API_RATE_LIMIT_ENFORCE = "true";
    checkBurst.mockResolvedValue({ ok: null, reason });
    const res = await makeGateway()(userKeyRequest(), ctx);
    expect(res.status).toBe(200);
    expect(reserveDailyMeter).toHaveBeenCalledTimes(1);
    expect(checkRateLimit).toHaveBeenCalledWith(expect.any(Request), expect.any(Object),
      { principalUserId: "acct_starter", principalScope: "api_key" });
  });

  test("unavailable burst still rejects and rolls back an exceeded daily allowance", async () => {
    process.env.API_RATE_LIMIT_ENFORCE = "true";
    checkBurst.mockResolvedValue({ ok: null, reason: 'timeout' });
    const rollback = vi.fn();
    reserveDailyMeter.mockResolvedValue({ overLimit: true, retryAfterSec: 100, rollback });
    const res = await makeGateway()(userKeyRequest(), ctx);
    expect(res.status).toBe(429);
    expect(await res.json()).toMatchObject({ limit_type: 'daily' });
    expect(rollback).toHaveBeenCalledTimes(1);
  });

  test.each(['true', 'false'])("fallback rejection releases a metered daily unit (enforce=%s)", async (enforce) => {
    process.env.API_RATE_LIMIT_ENFORCE = enforce;
    checkBurst.mockResolvedValue({ ok: null, reason: 'timeout' });
    const rollback = vi.fn(async () => {});
    reserveDailyMeter.mockResolvedValue({ overLimit: false, metered: true, rollback });
    const rejection = new Response('fallback', { status: 429 });
    checkRateLimit.mockResolvedValue(rejection);

    const res = await makeGateway()(userKeyRequest(), ctx);
    expect(res).toBe(rejection);
    expect(reserveDailyMeter).toHaveBeenCalledTimes(1);
    expect(rollback).toHaveBeenCalledTimes(1);
  });

  test("fallback admission keeps the daily reservation", async () => {
    process.env.API_RATE_LIMIT_ENFORCE = "true";
    checkBurst.mockResolvedValue({ ok: null, reason: 'timeout' });
    const rollback = vi.fn(async () => {});
    reserveDailyMeter.mockResolvedValue({ overLimit: false, metered: true, rollback });
    expect((await makeGateway()(userKeyRequest(), ctx)).status).toBe(200);
    expect(reserveDailyMeter).toHaveBeenCalledTimes(1);
    expect(rollback).not.toHaveBeenCalled();
  });

  test("unavailable burst and meter still use the fallback response", async () => {
    process.env.API_RATE_LIMIT_ENFORCE = "true";
    checkBurst.mockResolvedValue({ ok: null, reason: 'timeout' });
    const rollback = vi.fn(async () => {});
    reserveDailyMeter.mockResolvedValue({ overLimit: false, metered: false, rollback });
    checkRateLimit.mockResolvedValue(new Response('fallback', { status: 429 }));
    const res = await makeGateway()(userKeyRequest(), ctx);
    expect(res.status).toBe(429);
    expect(await res.text()).toBe('fallback');
    expect(rollback).not.toHaveBeenCalled();
  });

  test("shadow unavailable burst meters without enforcing daily denial", async () => {
    checkBurst.mockResolvedValue({ ok: null, reason: 'timeout' });
    const rollback = vi.fn();
    reserveDailyMeter.mockResolvedValue({ overLimit: true, rollback });
    expect((await makeGateway()(userKeyRequest(), ctx)).status).toBe(200);
    expect(rollback).not.toHaveBeenCalled();
    expect(checkRateLimit).toHaveBeenCalledTimes(1);
  });

  test("enterprise unavailable burst retains IP fallback and reserves the operator daily ceiling", async () => {
    process.env.WORLDMONITOR_VALID_KEYS = "enterprise-browser-key";
    process.env.API_RATE_LIMIT_ENFORCE = "true";
    checkBurst.mockResolvedValue({ ok: null, reason: 'timeout' });
    expect((await makeGateway()(mixedEnterpriseRequest('wms_session'), ctx)).status).toBe(200);
    expect(checkBurst).toHaveBeenCalledWith(1000, hashKeySync('enterprise-browser-key'));
    expect(reserveDailyMeter).toHaveBeenCalledWith(expect.objectContaining({
      userId: hashKeySync('enterprise-browser-key'),
      allowance: OPERATOR_KEY_DAILY_CEILINGS.restRequests,
    }));
    // No principal: the IP-scoped bucket, as for an anonymous caller.
    expect(checkRateLimit).toHaveBeenCalledWith(expect.any(Request), expect.any(Object), {});
  });

  test("an existing endpoint policy still owns fallback protection during burst outage", async () => {
    process.env.API_RATE_LIMIT_ENFORCE = "true";
    endpointPolicy = true;
    checkBurst.mockResolvedValue({ ok: null, reason: 'timeout' });
    expect((await makeGateway()(userKeyRequest(), ctx)).status).toBe(200);
    expect(reserveDailyMeter).toHaveBeenCalledTimes(1);
    expect(checkRateLimit).not.toHaveBeenCalled();
  });

  test("downgraded entitlement (apiAccess:false) → 403 (#4611), rejected before the rate-limit block", async () => {
    process.env.API_RATE_LIMIT_ENFORCE = "true";
    entitlement = { planKey: "pro", features: { tier: 1, apiAccess: false, apiRateLimit: 0 }, validUntil: Date.now() + 86_400_000 };

    const res = await makeGateway()(userKeyRequest(), ctx);
    // #4611: a wm_ key whose owner lost apiAccess is rejected outright, not
    // silently downgraded to the per-IP path. The apiAccess gate runs BEFORE
    // the #3199 per-account rate-limit block, so neither limiter is consulted.
    expect(res.status).toBe(403);
    expect(checkBurst).not.toHaveBeenCalled();
    expect(checkRateLimit).not.toHaveBeenCalled();
  });
});

test('cyber network responses stay no-store so provider disablement takes effect immediately', async () => {
  endpointPolicy = true;
  const gateway = createDomainGateway([{
    method: 'GET', path: '/api/cyber/v1/get-network-info',
    handler: async () => Response.json({ status: 'disabled', ip: '1.1.1.1', asns: [] }),
  }]);
  const response = await gateway(new Request('https://www.worldmonitor.app/api/cyber/v1/get-network-info?ip=1.1.1.1', {
    headers: { 'X-Api-Key': 'wm_test_starter_key' },
  }), ctx);
  expect(response.status).toBe(200);
  expect(response.headers.get('Cache-Control')).toBe('no-store');
  expect(await response.json()).toMatchObject({ status: 'disabled', ip: '1.1.1.1' });
  const { ENDPOINT_RATE_POLICIES } = await vi.importActual<typeof import('../_shared/rate-limit')>('../_shared/rate-limit');
  expect(ENDPOINT_RATE_POLICIES['/api/cyber/v1/get-network-info']).toEqual({ limit: 20, window: '60 s' });
});

// @vitest-environment node

import { beforeEach, describe, expect, test, vi } from "vitest";

const checkEndpointRateLimit = vi.fn().mockResolvedValue(null);
const checkRateLimit = vi.fn().mockResolvedValue(null);
vi.mock("../_shared/rate-limit", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../_shared/rate-limit")>();
  return {
    ...actual,
    checkEndpointRateLimit: (...a: unknown[]) => checkEndpointRateLimit(...a),
    checkRateLimit: (...a: unknown[]) => checkRateLimit(...a),
  };
});

const checkEntitlementDetailed = vi.fn().mockResolvedValue({ response: null, entitlements: null });
const getEntitlements = vi.fn().mockResolvedValue(null);
vi.mock("../_shared/entitlement-check", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../_shared/entitlement-check")>();
  return {
    ...actual,
    checkEntitlementDetailed: (...a: unknown[]) => checkEntitlementDetailed(...a),
    getEntitlements: (...a: unknown[]) => getEntitlements(...a),
  };
});

const resolveClerkSession = vi.fn();
vi.mock("../_shared/auth-session", () => ({
  resolveClerkSession: (...a: unknown[]) => resolveClerkSession(...a),
}));

const validateApiKey = vi.fn();
vi.mock("../../api/_api-key.js", async (importOriginal) => ({
  ...await importOriginal<Record<string, unknown>>(),
  USER_API_KEY_GATEWAY_VALIDATION_ERROR: "User API key requires gateway validation",
  validateApiKey: (...a: unknown[]) => validateApiKey(...a),
}));

const reserveDirectLlmQuota = vi.fn();
vi.mock("../_shared/direct-llm-quota", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../_shared/direct-llm-quota")>();
  return {
    ...actual,
    reserveDirectLlmQuota: (...a: unknown[]) => reserveDirectLlmQuota(...a),
  };
});

const deliverUsageEvents = vi.fn().mockResolvedValue(undefined);
vi.mock("../_shared/usage", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../_shared/usage")>();
  return {
    ...actual,
    deliverUsageEvents: (...a: unknown[]) => deliverUsageEvents(...a),
  };
});

import { createDomainGateway } from "../gateway";
import { OPERATOR_KEY_DAILY_CEILINGS, operatorKeyQuotaPrincipal } from "../_shared/high-usage-alarm";
import { getRequiredTier } from "../_shared/entitlement-check";
import { createIntelligenceServiceRoutes } from "../../src/generated/server/worldmonitor/intelligence/v1/service_server";
import { intelligenceHandler } from "../worldmonitor/intelligence/v1/handler";
import {
  drainLlmProviderAccepted,
  drainUnservedLlmResponse,
  markLlmProviderAccepted,
  markRetryableResponse,
  markUnservedLlmResponse,
} from "../_shared/response-headers";
import { getCountryIntelBrief } from "../worldmonitor/intelligence/v1/get-country-intel-brief";
import { summarizeArticle } from "../worldmonitor/news/v1/summarize-article";

const callLlm = vi.fn();
const callLlmReasoning = vi.fn();
vi.mock("../_shared/llm", async (importOriginal) => ({
  ...await importOriginal<typeof import("../_shared/llm")>(),
  callLlm: (...args: unknown[]) => callLlm(...args),
  callLlmReasoning: (...args: unknown[]) => callLlmReasoning(...args),
}));

const cachedFetchJson = vi.fn();
vi.mock("../_shared/redis", async (importOriginal) => ({
  ...await importOriginal<typeof import("../_shared/redis")>(),
  cachedFetchJson: (...args: unknown[]) => cachedFetchJson(...args),
}));

const CLASSIFY_PATH = "/api/intelligence/v1/classify-event";
const DEDUCT_PATH = "/api/intelligence/v1/deduct-situation";
const COUNTRY_BRIEF_PATH = "/api/intelligence/v1/get-country-intel-brief";
const ANALYZE_PATH = "/api/market/v1/analyze-stock";
const BACKTEST_PATH = "/api/market/v1/backtest-stock";
// A Pro-fresh market route with NO endpoint rate policy, so it reaches the
// GLOBAL limiter these tests exercise. The gateway skips the global limiter for
// any route carrying an endpoint policy (gateway.ts, `!hasEndpointRatePolicy`),
// so a policied route here would silently stop testing what it claims to.
// Crypto quotes now has an endpoint policy for its paid-provider gap fetch.
const GLOBAL_LIMITED_PATH = "/api/market/v1/list-gulf-quotes";
const CACHE_PATH = "/api/news/v1/summarize-article-cache";

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function makeGateway(handlerCalls: Record<string, number>) {
  return createDomainGateway([
    {
      method: "GET",
      path: CLASSIFY_PATH,
      handler: async () => {
        handlerCalls.classify += 1;
        return json({ ok: true, route: "classify" });
      },
    },
    {
      method: "POST",
      path: DEDUCT_PATH,
      handler: async () => {
        handlerCalls.deduct += 1;
        return json({ ok: true, route: "deduct" });
      },
    },
    {
      method: "GET",
      path: COUNTRY_BRIEF_PATH,
      handler: async () => {
        handlerCalls.country += 1;
        return json({ ok: true, route: "country" });
      },
    },
    {
      method: "GET",
      path: CACHE_PATH,
      handler: async () => {
        handlerCalls.cache += 1;
        return json({ ok: true, route: "cache" });
      },
    },
  ]);
}

function makeAnalyzeGateway(handlerCalls: { analyze: number }) {
  return createDomainGateway([
    {
      method: "GET",
      path: ANALYZE_PATH,
      handler: async () => {
        handlerCalls.analyze += 1;
        return json({ ok: true, route: "analyze" });
      },
    },
  ]);
}

function makeBacktestGateway(handlerCalls: { backtest: number }) {
  return createDomainGateway([
    {
      method: "GET",
      path: BACKTEST_PATH,
      handler: async () => {
        handlerCalls.backtest += 1;
        return json({ ok: true, route: "backtest" });
      },
    },
  ]);
}

function makeMarketQuotesGateway(handlerCalls: { quotes: number }) {
  return createDomainGateway([
    {
      method: "GET",
      path: GLOBAL_LIMITED_PATH,
      handler: async () => {
        handlerCalls.quotes += 1;
        return json({ ok: true, route: "quotes" });
      },
    },
  ]);
}

function req(path: string, init: RequestInit = {}) {
  return new Request(`https://www.worldmonitor.app${path}`, init);
}

function makeRecordingCtx() {
  const pending: Promise<unknown>[] = [];
  return {
    ctx: { waitUntil: (promise: Promise<unknown>) => pending.push(promise) },
    settle: async () => {
      await Promise.allSettled(pending);
    },
  };
}

function lastTelemetryReason(): string | undefined {
  const events = deliverUsageEvents.mock.calls.at(-1)?.[0] as
    | Array<{ reason?: string }>
    | undefined;
  return events?.[0]?.reason;
}

beforeEach(() => {
  checkEndpointRateLimit.mockReset().mockResolvedValue(null);
  checkRateLimit.mockReset().mockResolvedValue(null);
  checkEntitlementDetailed.mockReset().mockResolvedValue({ response: null, entitlements: null });
  getEntitlements.mockReset().mockResolvedValue(null);
  resolveClerkSession.mockReset().mockResolvedValue(null);
  validateApiKey.mockReset().mockResolvedValue({
    valid: false,
    required: true,
    error: "API key required",
  });
  reserveDirectLlmQuota.mockReset().mockResolvedValue({
    ok: true,
    newCount: 1,
    rollback: async () => {},
  });
  deliverUsageEvents.mockReset().mockResolvedValue(undefined);
  cachedFetchJson.mockReset().mockImplementation(async (_key, _ttl, fetcher) => fetcher());
  callLlm.mockReset().mockImplementation(async (options) => {
    options.validate(JSON.stringify({ level: "high", category: "conflict" }));
    return { content: JSON.stringify({ level: "high", category: "conflict" }) };
  });
  callLlmReasoning.mockReset().mockResolvedValue(null);
});

describe("gateway direct LLM quota", () => {
  test.each([
    [{ "Sec-Fetch-Site": "cross-site", "Sec-Fetch-Mode": "navigate" }, 403],
    [{}, 403],
    [{ "Sec-Fetch-Site": "same-origin" }, 200],
    [{ Origin: "https://www.worldmonitor.app" }, 200],
  ])("cookie-backed model requests require request intent: %j", async (intent, status) => {
    validateApiKey.mockResolvedValue({ valid: true, required: true, kind: "enterprise", credential: "cookie-operator" });
    const calls = { classify: 0, deduct: 0, cache: 0 };
    const response = await makeGateway(calls)(req(`${CLASSIFY_PATH}?title=Novel`, {
      headers: { Cookie: "__Host-wm-pro-key=cookie-operator", ...intent },
    }), { waitUntil: () => {} });
    expect(response.status).toBe(status);
    expect(calls.classify).toBe(status === 200 ? 1 : 0);
    expect(reserveDirectLlmQuota).toHaveBeenCalledTimes(status === 200 ? 1 : 0);
  });
  describe.each([CLASSIFY_PATH, COUNTRY_BRIEF_PATH, ANALYZE_PATH])("GET compatibility quota: %s", (path) => {
    beforeEach(() => {
      const entitlements = {
        planKey: "pro",
        features: { tier: 1, planLimits: { dashboardAiCallsPerDay: 50 } },
        validUntil: Date.now() + 60_000,
      };
      resolveClerkSession.mockResolvedValue({ userId: "user_pro", orgId: null, role: "pro" });
      checkEntitlementDetailed.mockResolvedValue({ response: null, entitlements });
      getEntitlements.mockResolvedValue(entitlements);
    });

    function request(method: string, body = JSON.stringify({ title: "Novel headline" })) {
      return req(method === "POST" ? path : `${path}?title=Novel%20headline`, {
        method,
        headers: {
          Authorization: "Bearer pro", "Content-Type": "application/json",
          ...(method === "POST" ? { "Content-Length": String(new TextEncoder().encode(body).length) } : {}),
        },
        ...(method === "POST" ? { body } : {}),
      });
    }

    test.each(["GET", "POST", "HEAD"])("exhausted %s allowance blocks dispatch", async (method) => {
      const handler = vi.fn().mockResolvedValue(json({ ok: true }));
      reserveDirectLlmQuota.mockResolvedValue({ ok: false, reason: "cap-exceeded", floor: 50, retryAfterSec: 123 });
      const res = await createDomainGateway([{ method: "GET", path, handler }])(request(method), { waitUntil: () => {} });
      expect(res.status).toBe(429);
      expect(reserveDirectLlmQuota).toHaveBeenCalledTimes(1);
      expect(reserveDirectLlmQuota).toHaveBeenCalledWith(expect.objectContaining({ userId: "user_pro", limit: 50 }));
      expect(handler).not.toHaveBeenCalled();
    });

    test.each(["GET", "POST", "HEAD"])("allowed %s reserves once before dispatch", async (method) => {
      const handler = vi.fn(async (routed: Request) => {
        expect(reserveDirectLlmQuota).toHaveBeenCalledTimes(1);
        expect(routed.method).toBe(method === "POST" ? "GET" : method);
        expect(new URL(routed.url).searchParams.get("title")).toBe("Novel headline");
        return json({ ok: true });
      });
      const res = await createDomainGateway([{ method: "GET", path, handler }])(request(method), { waitUntil: () => {} });
      expect(res.status).toBe(200);
      expect(handler).toHaveBeenCalledTimes(1);
      expect(reserveDirectLlmQuota).toHaveBeenCalledTimes(1);
      expect(reserveDirectLlmQuota).toHaveBeenCalledWith(expect.objectContaining({ userId: "user_pro", limit: 50 }));
    });

    if (path === CLASSIFY_PATH) {
      test.each(["GET", "POST"])("real classification %s respects exhaustion before LLM transport", async (method) => {
        const gateway = createDomainGateway(createIntelligenceServiceRoutes(intelligenceHandler));
        reserveDirectLlmQuota.mockResolvedValue({ ok: false, reason: "cap-exceeded", floor: 50, retryAfterSec: 123 });
        const blocked = await gateway(request(method), { waitUntil: () => {} });
        expect(blocked.status).toBe(429);
        expect(callLlm).not.toHaveBeenCalled();
        expect(cachedFetchJson).not.toHaveBeenCalled();

        reserveDirectLlmQuota.mockReset().mockResolvedValue({ ok: true, newCount: 1, rollback: async () => {} });
        const allowed = await gateway(request(method), { waitUntil: () => {} });
        expect(allowed.status).toBe(200);
        expect(await allowed.json()).toMatchObject({ classification: { category: "conflict", subcategory: "high" } });
        expect(callLlm).toHaveBeenCalledTimes(1);
        expect(callLlm).toHaveBeenCalledWith(expect.objectContaining({
          messages: expect.arrayContaining([{ role: "user", content: "Novel headline" }]),
        }));
        expect(reserveDirectLlmQuota).toHaveBeenCalledTimes(1);
      });

      test.each(["GET", "POST"])("real classification %s cache hit reserves once without LLM work", async (method) => {
        cachedFetchJson.mockResolvedValue({ level: "high", category: "conflict", timestamp: Date.now() });
        const gateway = createDomainGateway(createIntelligenceServiceRoutes(intelligenceHandler));
        const res = await gateway(request(method), { waitUntil: () => {} });
        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({ classification: { category: "conflict" } });
        expect(reserveDirectLlmQuota).toHaveBeenCalledTimes(1);
        expect(callLlm).not.toHaveBeenCalled();
      });
    }

    test.each(["GET", "POST"])("unlimited enterprise %s skips daily reservation", async (method) => {
      const entitlements = {
        planKey: "enterprise", features: { tier: 2, planLimits: { dashboardAiCallsPerDay: null } },
        validUntil: Date.now() + 60_000,
      };
      checkEntitlementDetailed.mockResolvedValue({ response: null, entitlements });
      getEntitlements.mockResolvedValue(entitlements);
      const handler = vi.fn().mockResolvedValue(json({ ok: true }));
      const res = await createDomainGateway([{ method: "GET", path, handler }])(request(method), { waitUntil: () => {} });
      expect(res.status).toBe(200);
      expect(handler).toHaveBeenCalledTimes(1);
      expect(reserveDirectLlmQuota).not.toHaveBeenCalled();
    });

    test.each([null, "1048576"])("ineligible POST content length %s never dispatches or charges", async (length) => {
      const post = request("POST");
      if (length === null) post.headers.delete("Content-Length");
      else post.headers.set("Content-Length", length);
      const handler = vi.fn();
      const res = await createDomainGateway([{ method: "GET", path, handler }])(post, { waitUntil: () => {} });
      expect(res.status).toBe(405);
      expect(handler).not.toHaveBeenCalled();
      expect(reserveDirectLlmQuota).not.toHaveBeenCalled();
    });

    test.each(["{bad json", JSON.stringify({ title: { nested: true } })])("invalid POST body %s never dispatches or charges", async (body) => {
      const handler = vi.fn();
      const res = await createDomainGateway([{ method: "GET", path, handler }])(request("POST", body), { waitUntil: () => {} });
      expect(res.status).toBe(400);
      expect(checkEndpointRateLimit).toHaveBeenCalledTimes(1);
      expect(handler).not.toHaveBeenCalled();
      expect(reserveDirectLlmQuota).not.toHaveBeenCalled();
    });

    test("unsupported method never dispatches or charges", async () => {
      const handler = vi.fn();
      const res = await createDomainGateway([{ method: "GET", path, handler }])(request("PUT"), { waitUntil: () => {} });
      expect(res.status).toBe(405);
      expect(handler).not.toHaveBeenCalled();
      expect(reserveDirectLlmQuota).not.toHaveBeenCalled();
    });
  });

  test("country brief is declared as a tier-1 Pro endpoint", () => {
    expect(getRequiredTier(COUNTRY_BRIEF_PATH)).toBe(1);
  });

  test("free bearer country brief is rejected before quota or handler spend", async () => {
    const calls = { classify: 0, deduct: 0, country: 0, cache: 0 };
    resolveClerkSession.mockResolvedValue({ userId: "user_free", orgId: null, role: "free" });
    checkEntitlementDetailed.mockResolvedValue({
      response: json({ error: "Upgrade required", requiredTier: 1, currentTier: 0 }, 403),
      entitlements: null,
    });

    const res = await makeGateway(calls)(
      req(`${COUNTRY_BRIEF_PATH}?country_code=US`, {
        headers: { Authorization: "Bearer free" },
      }),
      { waitUntil: () => {} },
    );

    expect(res.status).toBe(403);
    expect(checkEntitlementDetailed).toHaveBeenCalledWith(
      "user_free",
      COUNTRY_BRIEF_PATH,
      expect.any(Object),
      { clerkRole: "free" },
    );
    expect(calls.country).toBe(0);
    expect(reserveDirectLlmQuota).not.toHaveBeenCalled();
  });

  test("Pro bearer HEAD country brief reserves the same GET quota and suppresses the body", async () => {
    const calls = { classify: 0, deduct: 0, country: 0, cache: 0 };
    resolveClerkSession.mockResolvedValue({ userId: "user_pro", orgId: null, role: "pro" });

    const res = await makeGateway(calls)(
      req(`${COUNTRY_BRIEF_PATH}?country_code=US`, {
        method: "HEAD",
        headers: { Authorization: "Bearer pro" },
      }),
      { waitUntil: () => {} },
    );

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("");
    expect(calls.country).toBe(1);
    expect(reserveDirectLlmQuota).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "user_pro" }),
    );
  });

  test("Pro bearer country brief reserves quota and reaches the handler", async () => {
    const calls = { classify: 0, deduct: 0, country: 0, cache: 0 };
    resolveClerkSession.mockResolvedValue({ userId: "user_pro", orgId: null, role: "pro" });

    const res = await makeGateway(calls)(
      req(`${COUNTRY_BRIEF_PATH}?country_code=US`, {
        headers: { Authorization: "Bearer pro" },
      }),
      { waitUntil: () => {} },
    );

    expect(res.status).toBe(200);
    expect(calls.country).toBe(1);
    expect(reserveDirectLlmQuota).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "user_pro" }),
    );
  });

  test("Pro Business entitlement uses its dashboard-AI allowance", async () => {
    const calls = { classify: 0, deduct: 0, country: 0, cache: 0 };
    resolveClerkSession.mockResolvedValue({ userId: "user_business", orgId: null, role: "free" });
    checkEntitlementDetailed.mockResolvedValue({
      response: null,
      entitlements: {
        planKey: "pro_business_monthly",
        features: {
          tier: 1,
          planLimits: {
            mcpCallsPerDay: 250,
            dashboardAiCallsPerDay: 2_500,
          },
        },
        validUntil: Date.now() + 60_000,
      },
    });

    const res = await makeGateway(calls)(
      req(`${COUNTRY_BRIEF_PATH}?country_code=US`, {
        headers: { Authorization: "Bearer business" },
      }),
      { waitUntil: () => {} },
    );

    expect(res.status).toBe(200);
    expect(reserveDirectLlmQuota).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "user_business", limit: 2_500 }),
    );
  });

  test("anonymous wms-only classify-event is blocked before handler spend", async () => {
    const calls = { classify: 0, deduct: 0, cache: 0 };
    validateApiKey.mockResolvedValue({ valid: true, required: false, kind: "session" });
    checkEntitlementDetailed.mockResolvedValue({
      response: json({ error: "Authentication required" }, 403),
      entitlements: null,
    });

    const res = await makeGateway(calls)(
      req(`${CLASSIFY_PATH}?title=Novel%20headline`, {
        headers: { "X-WorldMonitor-Key": "wms_anonymous" },
      }),
      { waitUntil: () => {} },
    );

    expect(res.status).toBe(403);
    expect(calls.classify).toBe(0);
    expect(reserveDirectLlmQuota).not.toHaveBeenCalled();
  });

  test("signed-out classify-event is rejected before quota or handler spend", async () => {
    const calls = { classify: 0, deduct: 0, cache: 0 };

    const res = await makeGateway(calls)(
      req(`${CLASSIFY_PATH}?title=Novel%20headline`),
      { waitUntil: () => {} },
    );

    expect(res.status).toBe(401);
    expect(calls.classify).toBe(0);
    expect(reserveDirectLlmQuota).not.toHaveBeenCalled();
  });

  test("Pro bearer HEAD classify-event reserves the same GET quota before the handler", async () => {
    const calls = { classify: 0, deduct: 0, cache: 0 };
    resolveClerkSession.mockResolvedValue({ userId: "user_pro", orgId: null, role: "pro" });
    validateApiKey.mockResolvedValue({ valid: false, required: true, error: "API key required" });

    const res = await makeGateway(calls)(
      req(`${CLASSIFY_PATH}?title=Novel%20headline`, {
        method: "HEAD",
        headers: { Authorization: "Bearer pro" },
      }),
      { waitUntil: () => {} },
    );

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("");
    expect(calls.classify).toBe(1);
    expect(reserveDirectLlmQuota).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "user_pro" }),
    );
  });

  test("Pro bearer classify-event reserves direct LLM quota before the handler", async () => {
    const calls = { classify: 0, deduct: 0, cache: 0 };
    resolveClerkSession.mockResolvedValue({ userId: "user_pro", orgId: null, role: "pro" });
    validateApiKey.mockResolvedValue({ valid: false, required: true, error: "API key required" });

    const res = await makeGateway(calls)(
      req(`${CLASSIFY_PATH}?title=Novel%20headline`, {
        headers: { Authorization: "Bearer pro" },
      }),
      { waitUntil: () => {} },
    );

    expect(res.status).toBe(200);
    expect(calls.classify).toBe(1);
    expect(checkEndpointRateLimit).toHaveBeenCalledWith(
      expect.any(Request),
      CLASSIFY_PATH,
      expect.any(Object),
      { principalUserId: "user_pro", principalScope: "session" },
    );
    expect(reserveDirectLlmQuota).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "user_pro" }),
    );
  });

  test("operator key classify-event reserves on its per-key bucket at the operator ceiling", async () => {
    // Operator keys used to bypass this reservation entirely (unbounded spend
    // on a leaked key). They now share widget-agent's wm:<sha256> bucket.
    const calls = { classify: 0, deduct: 0, cache: 0 };
    resolveClerkSession.mockResolvedValue(null);
    validateApiKey.mockResolvedValue({
      valid: true, required: true, kind: "enterprise", credential: "operator-test-key",
    });

    const res = await makeGateway(calls)(
      req(`${CLASSIFY_PATH}?title=Novel%20headline`, {
        headers: { "X-WorldMonitor-Key": "operator-test-key" },
      }),
      { waitUntil: () => {} },
    );

    expect(res.status).toBe(200);
    expect(calls.classify).toBe(1);
    expect(reserveDirectLlmQuota).toHaveBeenCalledWith(expect.objectContaining({
      userId: await operatorKeyQuotaPrincipal("operator-test-key"),
      limit: OPERATOR_KEY_DAILY_CEILINGS.directLlmCalls,
    }));
  });

  test("operator key is refused once its direct-LLM ceiling is spent", async () => {
    const calls = { classify: 0, deduct: 0, cache: 0 };
    resolveClerkSession.mockResolvedValue(null);
    validateApiKey.mockResolvedValue({
      valid: true, required: true, kind: "enterprise", credential: "operator-test-key",
    });
    reserveDirectLlmQuota.mockResolvedValue({
      ok: false, reason: "cap-exceeded", floor: OPERATOR_KEY_DAILY_CEILINGS.directLlmCalls, retryAfterSec: 60,
    });

    const res = await makeGateway(calls)(
      req(`${CLASSIFY_PATH}?title=Novel%20headline`, {
        headers: { "X-WorldMonitor-Key": "operator-test-key" },
      }),
      { waitUntil: () => {} },
    );

    expect(res.status).toBe(429);
    expect(calls.classify).toBe(0);
  });

  test("Pro bearer analyze-stock uses a principal-scoped endpoint bucket", async () => {
    const calls = { analyze: 0 };
    resolveClerkSession.mockResolvedValue({ userId: "user_pro", orgId: null, role: "pro" });
    validateApiKey.mockResolvedValue({ valid: false, required: true, error: "API key required" });

    const res = await makeAnalyzeGateway(calls)(
      req(`${ANALYZE_PATH}?symbol=AAPL`, {
        headers: { Authorization: "Bearer pro" },
      }),
      { waitUntil: () => {} },
    );

    expect(res.status).toBe(200);
    expect(calls.analyze).toBe(1);
    expect(checkEndpointRateLimit).toHaveBeenCalledWith(
      expect.any(Request),
      ANALYZE_PATH,
      expect.any(Object),
      { principalUserId: "user_pro", principalScope: "session" },
    );
    expect(checkRateLimit).not.toHaveBeenCalled();
  });

  test("Pro bearer backtest-stock does not reserve the direct-LLM daily counter", async () => {
    const calls = { backtest: 0 };
    resolveClerkSession.mockResolvedValue({ userId: "user_pro", orgId: null, role: "pro" });
    validateApiKey.mockResolvedValue({ valid: false, required: true, error: "API key required" });

    const res = await makeBacktestGateway(calls)(
      req(`${BACKTEST_PATH}?symbol=AAPL`, {
        headers: { Authorization: "Bearer pro" },
      }),
      { waitUntil: () => {} },
    );

    expect(res.status).toBe(200);
    expect(calls.backtest).toBe(1);
    expect(checkEndpointRateLimit).toHaveBeenCalledWith(
      expect.any(Request),
      BACKTEST_PATH,
      expect.any(Object),
      { principalUserId: "user_pro", principalScope: "session" },
    );
    expect(reserveDirectLlmQuota).not.toHaveBeenCalled();
  });

  test("active Pro freshness bearer uses a principal-scoped global fallback bucket", async () => {
    const calls = { quotes: 0 };
    resolveClerkSession.mockResolvedValue({ userId: "user_pro", orgId: null, role: "pro" });
    validateApiKey.mockResolvedValue({ valid: false, required: true, error: "API key required" });
    getEntitlements.mockResolvedValue({
      planKey: "pro_monthly",
      features: { tier: 1 },
      validUntil: Date.now() + 60_000,
    });

    const res = await makeMarketQuotesGateway(calls)(
      req(`${GLOBAL_LIMITED_PATH}?ids=bitcoin`, {
        headers: { Authorization: "Bearer pro" },
      }),
      { waitUntil: () => {} },
    );

    expect(res.status).toBe(200);
    expect(calls.quotes).toBe(1);
    expect(checkRateLimit).toHaveBeenCalledWith(
      expect.any(Request),
      expect.any(Object),
      { principalUserId: "user_pro", principalScope: "session" },
    );
  });

  test("endpoint limiter 429s emit a distinct telemetry reason", async () => {
    const calls = { classify: 0, deduct: 0, cache: 0 };
    resolveClerkSession.mockResolvedValue({ userId: "user_pro", orgId: null, role: "pro" });
    validateApiKey.mockResolvedValue({ valid: false, required: true, error: "API key required" });
    checkEndpointRateLimit.mockResolvedValue(json({ error: "Too many requests" }, 429));
    const recorder = makeRecordingCtx();

    const res = await makeGateway(calls)(
      req(`${CLASSIFY_PATH}?title=Novel%20headline`, {
        headers: { Authorization: "Bearer pro" },
      }),
      recorder.ctx,
    );
    await recorder.settle();

    expect(res.status).toBe(429);
    expect(lastTelemetryReason()).toBe("rate_limit_429_endpoint");
    expect(calls.classify).toBe(0);
  });

  test("endpoint limiter degradation keeps the degraded telemetry reason", async () => {
    const calls = { classify: 0, deduct: 0, cache: 0 };
    resolveClerkSession.mockResolvedValue({ userId: "user_pro", orgId: null, role: "pro" });
    validateApiKey.mockResolvedValue({ valid: false, required: true, error: "API key required" });
    checkEndpointRateLimit.mockResolvedValue(new Response(
      JSON.stringify({ error: "Rate limiting temporarily unavailable" }),
      { status: 503, headers: { "X-RateLimit-Mode": "degraded" } },
    ));
    const recorder = makeRecordingCtx();

    const res = await makeGateway(calls)(
      req(`${CLASSIFY_PATH}?title=Novel%20headline`, {
        headers: { Authorization: "Bearer pro" },
      }),
      recorder.ctx,
    );
    await recorder.settle();

    expect(res.status).toBe(503);
    expect(lastTelemetryReason()).toBe("rate_limit_degraded");
    expect(calls.classify).toBe(0);
  });

  test("global limiter 429s emit a distinct telemetry reason", async () => {
    const calls = { quotes: 0 };
    resolveClerkSession.mockResolvedValue({ userId: "user_pro", orgId: null, role: "pro" });
    validateApiKey.mockResolvedValue({ valid: false, required: true, error: "API key required" });
    checkRateLimit.mockResolvedValue(json({ error: "Too many requests" }, 429));
    const recorder = makeRecordingCtx();

    const res = await makeMarketQuotesGateway(calls)(
      req(`${GLOBAL_LIMITED_PATH}?ids=bitcoin`, {
        headers: { Authorization: "Bearer pro" },
      }),
      recorder.ctx,
    );
    await recorder.settle();

    expect(res.status).toBe(429);
    expect(lastTelemetryReason()).toBe("rate_limit_429_global");
    expect(calls.quotes).toBe(0);
  });

  test("global limiter degradation keeps the degraded telemetry reason", async () => {
    const calls = { quotes: 0 };
    resolveClerkSession.mockResolvedValue({ userId: "user_pro", orgId: null, role: "pro" });
    validateApiKey.mockResolvedValue({ valid: false, required: true, error: "API key required" });
    checkRateLimit.mockResolvedValue(new Response(
      JSON.stringify({ error: "Rate limiting temporarily unavailable" }),
      { status: 503, headers: { "X-RateLimit-Mode": "degraded" } },
    ));
    const recorder = makeRecordingCtx();

    const res = await makeMarketQuotesGateway(calls)(
      req(`${GLOBAL_LIMITED_PATH}?ids=bitcoin`, {
        headers: { Authorization: "Bearer pro" },
      }),
      recorder.ctx,
    );
    await recorder.settle();

    expect(res.status).toBe(503);
    expect(lastTelemetryReason()).toBe("rate_limit_degraded");
    expect(calls.quotes).toBe(0);
  });

  test("direct LLM quota 429s emit a distinct telemetry reason", async () => {
    const calls = { classify: 0, deduct: 0, cache: 0 };
    resolveClerkSession.mockResolvedValue({ userId: "user_pro", orgId: null, role: "pro" });
    validateApiKey.mockResolvedValue({ valid: false, required: true, error: "API key required" });
    reserveDirectLlmQuota.mockResolvedValue({
      ok: false,
      reason: "cap-exceeded",
      floor: 50,
      retryAfterSec: 123,
    });
    const recorder = makeRecordingCtx();

    const res = await makeGateway(calls)(
      req(`${CLASSIFY_PATH}?title=Novel%20headline`, {
        headers: { Authorization: "Bearer pro" },
      }),
      recorder.ctx,
    );
    await recorder.settle();

    expect(res.status).toBe(429);
    expect(lastTelemetryReason()).toBe("rate_limit_429_direct_llm");
    expect(calls.classify).toBe(0);
  });

  test("direct LLM quota degradation keeps the degraded telemetry reason", async () => {
    const calls = { classify: 0, deduct: 0, cache: 0 };
    resolveClerkSession.mockResolvedValue({ userId: "user_pro", orgId: null, role: "pro" });
    validateApiKey.mockResolvedValue({ valid: false, required: true, error: "API key required" });
    reserveDirectLlmQuota.mockResolvedValue({
      ok: false,
      reason: "redis-unavailable",
      retryAfterSec: 30,
    });
    const recorder = makeRecordingCtx();

    const res = await makeGateway(calls)(
      req(`${CLASSIFY_PATH}?title=Novel%20headline`, {
        headers: { Authorization: "Bearer pro" },
      }),
      recorder.ctx,
    );
    await recorder.settle();

    expect(res.status).toBe(503);
    expect(lastTelemetryReason()).toBe("rate_limit_degraded");
    expect(calls.classify).toBe(0);
  });

  test("direct LLM quota exhaustion returns 429 with Retry-After and skips handler", async () => {
    const calls = { classify: 0, deduct: 0, cache: 0 };
    resolveClerkSession.mockResolvedValue({ userId: "user_pro", orgId: null, role: "pro" });
    validateApiKey.mockResolvedValue({ valid: false, required: true, error: "API key required" });
    reserveDirectLlmQuota.mockResolvedValue({
      ok: false,
      reason: "cap-exceeded",
      floor: 50,
      retryAfterSec: 123,
    });

    const res = await makeGateway(calls)(
      req(DEDUCT_PATH, {
        method: "POST",
        headers: { Authorization: "Bearer pro", "Content-Type": "application/json" },
        body: JSON.stringify({ query: "Will tensions escalate?" }),
      }),
      { waitUntil: () => {} },
    );

    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBe("123");
    await expect(res.json()).resolves.toMatchObject({ error: "Direct LLM daily quota exceeded" });
    expect(calls.deduct).toBe(0);
  });

  test("summarize-article-cache remains quota-exempt read-only behavior", async () => {
    const calls = { classify: 0, deduct: 0, cache: 0 };
    validateApiKey.mockResolvedValue({ valid: true, required: false, kind: "session" });

    const res = await makeGateway(calls)(
      req(`${CACHE_PATH}?cache_key=summary:v1:test`, {
        headers: { "X-WorldMonitor-Key": "wms_anonymous" },
      }),
      { waitUntil: () => {} },
    );

    expect(res.status).toBe(200);
    expect(calls.cache).toBe(1);
    expect(reserveDirectLlmQuota).not.toHaveBeenCalled();
  });
});

// #6105 review: `deduct-situation` and `summarize-article` carry NO
// ENDPOINT_ENTITLEMENTS tier gate, and deduct-situation's handler spends
// provider budget for anyone who reaches it. These pin the limit that each
// caller class is actually reserved against, so raising the PAID default can
// never again raise what an unconfirmed caller can spend.
describe("direct LLM limit resolution by caller class", () => {
  const ACTIVE = () => Date.now() + 60_000;
  const LAPSED = () => Date.now() - 60_000;

  function entitlement(
    tier: number,
    dashboardAiCallsPerDay: number | null | undefined,
    validUntil: number,
    extra: Record<string, unknown> = {},
  ) {
    return {
      planKey: "test",
      features: {
        tier,
        ...(dashboardAiCallsPerDay === undefined
          ? {}
          : { planLimits: { dashboardAiCallsPerDay } }),
      },
      validUntil,
      ...extra,
    };
  }

  async function reserveDeductAs(entitlements: unknown) {
    const calls = { classify: 0, deduct: 0, cache: 0 };
    resolveClerkSession.mockResolvedValue({ userId: "user_x", orgId: null, role: "free" });
    getEntitlements.mockResolvedValue(entitlements);
    const res = await makeGateway(calls)(
      req(DEDUCT_PATH, {
        method: "POST",
        headers: { Authorization: "Bearer x", "Content-Type": "application/json" },
        body: JSON.stringify({ query: "Will tensions escalate?" }),
      }),
      { waitUntil: () => {} },
    );
    return { res, calls };
  }

  test("signed-in FREE tier is capped at the unverified floor, not the paid default", async () => {
    const { res } = await reserveDeductAs(entitlement(0, 0, ACTIVE()));

    expect(res.status).toBe(200);
    expect(reserveDirectLlmQuota).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "user_x", limit: 50 }),
    );
  });

  test("LAPSED Pro Business does not keep its paid allowance", async () => {
    const { res } = await reserveDeductAs(entitlement(1, 2_500, LAPSED()));

    expect(res.status).toBe(200);
    expect(reserveDirectLlmQuota).toHaveBeenCalledWith(
      expect.objectContaining({ limit: 50 }),
    );
  });

  test("an entitlement-verification outage does not grant the paid default", async () => {
    // getEntitlements never throws; it answers with a truthy tier-0 marker.
    const { res } = await reserveDeductAs(
      entitlement(0, undefined, 0, { verificationUnavailable: true }),
    );

    expect(res.status).toBe(200);
    expect(reserveDirectLlmQuota).toHaveBeenCalledWith(
      expect.objectContaining({ limit: 50 }),
    );
  });

  test("a missing entitlement row falls back to the unverified floor", async () => {
    const { res } = await reserveDeductAs(null);

    expect(res.status).toBe(200);
    expect(reserveDirectLlmQuota).toHaveBeenCalledWith(
      expect.objectContaining({ limit: 50 }),
    );
  });

  test("ACTIVE Pro Business receives its catalog allowance on an ungated path", async () => {
    const { res } = await reserveDeductAs(entitlement(1, 2_500, ACTIVE()));

    expect(res.status).toBe(200);
    expect(reserveDirectLlmQuota).toHaveBeenCalledWith(
      expect.objectContaining({ limit: 2_500 }),
    );
  });

  test("an active PAID row missing the dimension inherits the Pro default", async () => {
    const { res } = await reserveDeductAs(entitlement(1, undefined, ACTIVE()));

    expect(res.status).toBe(200);
    expect(reserveDirectLlmQuota).toHaveBeenCalledWith(
      expect.objectContaining({ limit: 500 }),
    );
  });

  test("an active Enterprise row is unlimited and skips the reservation", async () => {
    const { res, calls } = await reserveDeductAs(entitlement(3, null, ACTIVE()));

    expect(res.status).toBe(200);
    expect(calls.deduct).toBe(1);
    expect(reserveDirectLlmQuota).not.toHaveBeenCalled();
  });
});

// The reservation is charged BEFORE the handler runs, so every outcome that
// serves no answer has to give the slot back through the reservation's own
// rollback (#5147's open checklist item; the same defect api/chat-analyst.ts
// fixed for its self-metered reservation in #7217). The stub routes pin the
// gateway's decision; the real intelligence routes pin that the handlers'
// degraded envelopes actually raise the marker the gateway acts on.
describe("direct LLM quota release on unserved requests", () => {
  const rollback = vi.fn();

  function proSession() {
    const entitlements = {
      planKey: "pro",
      features: { tier: 1, planLimits: { dashboardAiCallsPerDay: 50 } },
      validUntil: Date.now() + 60_000,
    };
    resolveClerkSession.mockResolvedValue({ userId: "user_pro", orgId: null, role: "pro" });
    checkEntitlementDetailed.mockResolvedValue({ response: null, entitlements });
    getEntitlements.mockResolvedValue(entitlements);
  }

  function deductRequest(query: string) {
    const body = JSON.stringify({ query });
    return req(DEDUCT_PATH, {
      method: "POST",
      headers: {
        Authorization: "Bearer pro",
        "Content-Type": "application/json",
        "Content-Length": String(new TextEncoder().encode(body).length),
      },
      body,
    });
  }

  function classifyRequest() {
    return req(`${CLASSIFY_PATH}?title=Novel%20headline`, {
      headers: { Authorization: "Bearer pro" },
    });
  }

  function stubGateway(handler: (request: Request) => Promise<Response>) {
    return createDomainGateway([{ method: "GET", path: CLASSIFY_PATH, handler }]);
  }

  beforeEach(() => {
    rollback.mockReset().mockResolvedValue(undefined);
    reserveDirectLlmQuota.mockResolvedValue({ ok: true, newCount: 1, rollback });
    proSession();
  });

  test("a served 200 keeps the reservation", async () => {
    const res = await stubGateway(async () => json({ ok: true }))(classifyRequest(), { waitUntil: () => {} });

    expect(res.status).toBe(200);
    expect(reserveDirectLlmQuota).toHaveBeenCalledTimes(1);
    expect(rollback).not.toHaveBeenCalled();
  });

  test("a handler that throws releases the reservation with the 500", async () => {
    const res = await stubGateway(async () => {
      throw new Error("upstream exploded");
    })(classifyRequest(), { waitUntil: () => {} });

    expect(res.status).toBe(500);
    expect(reserveDirectLlmQuota).toHaveBeenCalledTimes(1);
    expect(rollback).toHaveBeenCalledTimes(1);
  });

  test.each([400, 429, 503])("a handler %s response releases the reservation", async (status) => {
    const res = await stubGateway(async () => json({ message: "no" }, status))(classifyRequest(), { waitUntil: () => {} });

    expect(res.status).toBe(status);
    expect(rollback).toHaveBeenCalledTimes(1);
  });

  test("a 200 envelope marked unserved releases the reservation", async () => {
    const res = await stubGateway(async (request) => {
      markUnservedLlmResponse(request);
      return json({ classification: undefined });
    })(classifyRequest(), { waitUntil: () => {} });

    expect(res.status).toBe(200);
    expect(rollback).toHaveBeenCalledTimes(1);
  });

  test("a retryable 200 envelope releases the reservation", async () => {
    const res = await stubGateway(async (request) => {
      markRetryableResponse(request);
      return json({ summary: "", fallback: true });
    })(classifyRequest(), { waitUntil: () => {} });

    expect(res.status).toBe(200);
    expect(rollback).toHaveBeenCalledTimes(1);
  });

  test("a response body that fails to stream releases the reservation with the rejection", async () => {
    const gateway = stubGateway(async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.error(new Error("body stream broke"));
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );

    await expect(gateway(classifyRequest(), { waitUntil: () => {} })).rejects.toThrow("body stream broke");
    expect(reserveDirectLlmQuota).toHaveBeenCalledTimes(1);
    expect(rollback).toHaveBeenCalledTimes(1);
  });

  test("a provider-accepted call stays charged when its body fails to stream", async () => {
    const gateway = stubGateway(async (request) => {
      markLlmProviderAccepted(request);
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.error(new Error("body stream broke"));
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });

    await expect(gateway(classifyRequest(), { waitUntil: () => {} })).rejects.toThrow("body stream broke");
    expect(reserveDirectLlmQuota).toHaveBeenCalledTimes(1);
    expect(rollback).not.toHaveBeenCalled();
  });

  test.each([
    ["invalid syntax", "[[[", "invalid_expression"],
    ["invalid input type", "length(classification.confidence)", "invalid_expression"],
    ["unsafe expansion", `classification${" | [@,@,@,@,@,@,@,@]".repeat(5)}`, "invalid_expression"],
  ])("a failed projection (%s) keeps completed model work charged", async (_name, expression, error) => {
    const gateway = createDomainGateway(createIntelligenceServiceRoutes(intelligenceHandler));
    const res = await gateway(
      req(`${CLASSIFY_PATH}?title=Novel%20headline&jmespath=${encodeURIComponent(expression)}`, { headers: { Authorization: "Bearer pro" } }),
      { waitUntil: () => {} },
    );

    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ _jmespath_error: expect.stringContaining(error) });
    expect(callLlm).toHaveBeenCalledTimes(1);
    expect(reserveDirectLlmQuota).toHaveBeenCalledTimes(1);
    expect(rollback).not.toHaveBeenCalled();
  });

  test("an oversized projection keeps completed handler work charged", async () => {
    const completedWork = vi.fn(async () => json({ answer: "x".repeat(256 * 1024) }));
    const res = await stubGateway(completedWork)(
      req(`${CLASSIFY_PATH}?title=Novel%20headline&jmespath=answer`, { headers: { Authorization: "Bearer pro" } }),
      { waitUntil: () => {} },
    );

    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ _jmespath_error: expect.stringContaining("projection_too_large") });
    expect(completedWork).toHaveBeenCalledTimes(1);
    expect(reserveDirectLlmQuota).toHaveBeenCalledTimes(1);
    expect(rollback).not.toHaveBeenCalled();
  });

  test("a successful jmespath projection keeps the reservation", async () => {
    const res = await stubGateway(async () => json({ classification: { category: "conflict" } }))(
      req(`${CLASSIFY_PATH}?title=Novel%20headline&jmespath=classification.category`, { headers: { Authorization: "Bearer pro" } }),
      { waitUntil: () => {} },
    );

    expect(res.status).toBe(200);
    expect(rollback).not.toHaveBeenCalled();
  });

  // A provider that accepted the prompt has billed it, whatever the handler
  // then does with the reply. Refunding that slot let a caller replay
  // replies the handler rejects (token limit, failed validation) forever
  // under only the per-minute limit, spending provider budget past the cap.
  test.each([
    ["an unserved envelope", async (request: Request) => {
      markUnservedLlmResponse(request);
      return json({ classification: undefined });
    }],
    ["a retryable envelope", async (request: Request) => {
      markRetryableResponse(request);
      return json({ summary: "", fallback: true });
    }],
    ["a 503", async () => json({ message: "no" }, 503)],
    ["a thrown error", async () => {
      throw new Error("post-processing exploded");
    }],
  ])("a provider-accepted call stays charged through %s", async (_name, respond) => {
    const res = await stubGateway(async (request) => {
      markLlmProviderAccepted(request);
      return respond(request);
    })(classifyRequest(), { waitUntil: () => {} });

    expect(res.status).toBeGreaterThanOrEqual(200);
    expect(reserveDirectLlmQuota).toHaveBeenCalledTimes(1);
    expect(rollback).not.toHaveBeenCalled();
  });

  test("the provider-accepted marker is drained even when nothing was reserved", async () => {
    const entitlements = {
      planKey: "enterprise",
      features: { tier: 2, planLimits: { dashboardAiCallsPerDay: null } },
      validUntil: Date.now() + 60_000,
    };
    checkEntitlementDetailed.mockResolvedValue({ response: null, entitlements });
    getEntitlements.mockResolvedValue(entitlements);
    let handledRequest: Request | undefined;

    await stubGateway(async (handled) => {
      handledRequest = handled;
      markLlmProviderAccepted(handled);
      return json({ ok: true });
    })(classifyRequest(), { waitUntil: () => {} });

    expect(reserveDirectLlmQuota).not.toHaveBeenCalled();
    expect(drainLlmProviderAccepted(handledRequest!)).toBe(false);
  });

  test("the unserved marker is drained even when nothing was reserved", async () => {
    const entitlements = {
      planKey: "enterprise",
      features: { tier: 2, planLimits: { dashboardAiCallsPerDay: null } },
      validUntil: Date.now() + 60_000,
    };
    checkEntitlementDetailed.mockResolvedValue({ response: null, entitlements });
    getEntitlements.mockResolvedValue(entitlements);
    // The handler receives a principal-stamped clone, so the marker lives on
    // that object; asserting against the caller's request would pass vacuously.
    let handledRequest: Request | undefined;

    const res = await stubGateway(async (handled) => {
      handledRequest = handled;
      markUnservedLlmResponse(handled);
      return json({ classification: undefined });
    })(classifyRequest(), { waitUntil: () => {} });

    expect(res.status).toBe(200);
    expect(reserveDirectLlmQuota).not.toHaveBeenCalled();
    expect(rollback).not.toHaveBeenCalled();
    expect(handledRequest).toBeDefined();
    expect(drainUnservedLlmResponse(handledRequest!)).toBe(false);
  });

  test("real classification keeps the charge on a served answer", async () => {
    const gateway = createDomainGateway(createIntelligenceServiceRoutes(intelligenceHandler));
    const res = await gateway(classifyRequest(), { waitUntil: () => {} });

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ classification: { category: "conflict" } });
    expect(rollback).not.toHaveBeenCalled();
  });

  test("real classification keeps the charge on a cache hit", async () => {
    cachedFetchJson.mockResolvedValue({ level: "high", category: "conflict", timestamp: Date.now() });
    const gateway = createDomainGateway(createIntelligenceServiceRoutes(intelligenceHandler));
    const res = await gateway(classifyRequest(), { waitUntil: () => {} });

    expect(res.status).toBe(200);
    expect(callLlm).not.toHaveBeenCalled();
    expect(rollback).not.toHaveBeenCalled();
  });

  test("real classification releases the reservation for a cache hit that fails validation", async () => {
    cachedFetchJson.mockResolvedValue({ level: "high", category: "<img src=x>", timestamp: Date.now() });
    const gateway = createDomainGateway(createIntelligenceServiceRoutes(intelligenceHandler));
    const res = await gateway(classifyRequest(), { waitUntil: () => {} });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({});
    expect(callLlm).not.toHaveBeenCalled();
    expect(reserveDirectLlmQuota).toHaveBeenCalledTimes(1);
    expect(rollback).toHaveBeenCalledTimes(1);
  });

  test("real classification releases the reservation when the LLM returns nothing", async () => {
    callLlm.mockResolvedValue(null);
    const gateway = createDomainGateway(createIntelligenceServiceRoutes(intelligenceHandler));
    const res = await gateway(classifyRequest(), { waitUntil: () => {} });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({});
    expect(callLlm).toHaveBeenCalledTimes(1);
    expect(reserveDirectLlmQuota).toHaveBeenCalledTimes(1);
    expect(rollback).toHaveBeenCalledTimes(1);
  });

  test("real classification keeps the charge when the provider billed a reply the validator rejected", async () => {
    callLlm.mockImplementation(async (options) => {
      options.onProviderAccepted?.();
      expect(options.validate("not json")).toBe(false);
      return null;
    });
    const gateway = createDomainGateway(createIntelligenceServiceRoutes(intelligenceHandler));
    const res = await gateway(classifyRequest(), { waitUntil: () => {} });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({});
    expect(callLlm).toHaveBeenCalledTimes(1);
    expect(reserveDirectLlmQuota).toHaveBeenCalledTimes(1);
    expect(rollback).not.toHaveBeenCalled();
  });

  test("real deduct-situation keeps the charge when the provider billed a reply that yielded nothing", async () => {
    callLlmReasoning.mockImplementation(async (options) => {
      options.onProviderAccepted?.();
      return null;
    });
    const gateway = createDomainGateway(createIntelligenceServiceRoutes(intelligenceHandler));
    const res = await gateway(deductRequest("What happens next in the Red Sea?"), { waitUntil: () => {} });

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ provider: "error" });
    expect(callLlmReasoning).toHaveBeenCalledTimes(1);
    expect(rollback).not.toHaveBeenCalled();
  });

  test("real classification releases the reservation for a blank title", async () => {
    const gateway = createDomainGateway(createIntelligenceServiceRoutes(intelligenceHandler));
    const res = await gateway(req(`${CLASSIFY_PATH}?title=`, { headers: { Authorization: "Bearer pro" } }), { waitUntil: () => {} });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({});
    expect(callLlm).not.toHaveBeenCalled();
    expect(reserveDirectLlmQuota).toHaveBeenCalledTimes(1);
    expect(rollback).toHaveBeenCalledTimes(1);
  });

  test("real classification releases the reservation when the LLM transport throws", async () => {
    cachedFetchJson.mockRejectedValue(new Error("redis down"));
    const gateway = createDomainGateway(createIntelligenceServiceRoutes(intelligenceHandler));
    const res = await gateway(classifyRequest(), { waitUntil: () => {} });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({});
    expect(rollback).toHaveBeenCalledTimes(1);
  });

  test("real deduct-situation releases the reservation when the reasoning budget yields nothing", async () => {
    cachedFetchJson.mockResolvedValue(null);
    const gateway = createDomainGateway(createIntelligenceServiceRoutes(intelligenceHandler));
    const res = await gateway(deductRequest("What happens next in the Red Sea?"), { waitUntil: () => {} });

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ provider: "error" });
    expect(reserveDirectLlmQuota).toHaveBeenCalledTimes(1);
    expect(rollback).toHaveBeenCalledTimes(1);
  });

  test("real deduct-situation releases the reservation for a blank query", async () => {
    const gateway = createDomainGateway(createIntelligenceServiceRoutes(intelligenceHandler));
    const res = await gateway(deductRequest("   "), { waitUntil: () => {} });

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ provider: "skipped" });
    expect(cachedFetchJson).not.toHaveBeenCalled();
    expect(reserveDirectLlmQuota).toHaveBeenCalledTimes(1);
    expect(rollback).toHaveBeenCalledTimes(1);
  });

  test("real deduct-situation keeps the charge on a served analysis", async () => {
    cachedFetchJson.mockResolvedValue({ analysis: "Escalation is likely.", model: "m", provider: "groq" });
    const gateway = createDomainGateway(createIntelligenceServiceRoutes(intelligenceHandler));
    const res = await gateway(deductRequest("What happens next in the Red Sea?"), { waitUntil: () => {} });

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ analysis: "Escalation is likely.", provider: "groq" });
    expect(rollback).not.toHaveBeenCalled();
  });
});

// The two remaining gateway-metered handlers are driven directly: what
// matters is that each empty envelope raises the marker on the very Request
// the gateway will drain, and that a served summary does not.
describe("unserved-LLM marker on the remaining metered handlers", () => {
  function handlerCtx(url: string, init: RequestInit = {}) {
    const request = new Request(url, init);
    return { ctx: { request } as never, request };
  }

  // A 400 releases the reservation on status alone ("a handler 400 response
  // releases the reservation"), so a rejected code needs no unserved marker.
  test.each(["ZZZ", "ZZ"])("country brief rejects country code %s with a 400 before any read", async (code) => {
    const { ctx } = handlerCtx(`https://www.worldmonitor.app/api/intelligence/v1/get-country-intel-brief?country_code=${code}`);
    await expect(getCountryIntelBrief(ctx, { countryCode: code } as never)).rejects.toMatchObject({
      name: "ValidationError",
      violations: [{ field: "country_code" }],
    });
    expect(cachedFetchJson).not.toHaveBeenCalled();
  });

  test("country brief marks a failed LLM path as unserved", async () => {
    cachedFetchJson.mockRejectedValue(new Error("redis down"));
    const { ctx, request } = handlerCtx("https://www.worldmonitor.app/api/intelligence/v1/get-country-intel-brief?country_code=US");
    const res = await getCountryIntelBrief(ctx, { countryCode: "US" } as never);

    expect(res.brief).toBe("");
    expect(drainUnservedLlmResponse(request)).toBe(true);
  });

  test("country brief keeps a served brief charged", async () => {
    cachedFetchJson.mockResolvedValue({
      countryCode: "US", countryName: "United States", brief: "Stable.", model: "m", generatedAt: 1, sources: [],
    });
    const { ctx, request } = handlerCtx("https://www.worldmonitor.app/api/intelligence/v1/get-country-intel-brief?country_code=US");
    const res = await getCountryIntelBrief(ctx, { countryCode: "US" } as never);

    expect(res.brief).toBe("Stable.");
    expect(drainUnservedLlmResponse(request)).toBe(false);
  });

  test("summarize-article marks a denied non-premium call as unserved", async () => {
    const { ctx, request } = handlerCtx("https://www.worldmonitor.app/api/news/v1/summarize-article", { method: "POST" });
    const res = await summarizeArticle(ctx, { provider: "groq", mode: "brief", headlines: ["A headline"] } as never);

    expect(res.summary).toBe("");
    expect(res.status).toBe("SUMMARIZE_STATUS_ERROR");
    expect(drainUnservedLlmResponse(request)).toBe(true);
  });

  test("summarize-article marks a rejected headline set as unserved", async () => {
    // A configured provider and a supported target language, so the call gets
    // past the credential and language checks to the headline validation.
    vi.stubEnv("OPENROUTER_API_KEY", "test-openrouter-key");
    try {
      const { ctx, request } = handlerCtx("https://www.worldmonitor.app/api/news/v1/summarize-article", { method: "POST" });
      const res = await summarizeArticle(ctx, { provider: "openrouter", mode: "translate", variant: "fr", headlines: [] } as never);

      expect(res.summary).toBe("");
      expect(res.statusDetail).toBe("Headlines array required");
      expect(drainUnservedLlmResponse(request)).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  // The operator key resolves as premium; the stubbed provider answers the
  // completion POST and the reachability probe.
  function stubSummaryProvider(completion: Response | (() => Response)) {
    vi.stubEnv("OPENROUTER_API_KEY", "test-openrouter-key");
    vi.stubEnv("WORLDMONITOR_VALID_KEYS", "test-operator-key");
    vi.stubEnv("UPSTASH_REDIS_REST_URL", "");
    vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", "");
    const posts: unknown[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST") {
        posts.push(init.body);
        return typeof completion === "function" ? completion() : completion.clone();
      }
      return new Response("ok", { status: 200 });
    }));
    return posts;
  }

  function premiumSummaryCtx() {
    return handlerCtx("https://www.worldmonitor.app/api/news/v1/summarize-article", {
      method: "POST",
      headers: { "X-WorldMonitor-Key": "test-operator-key" },
    });
  }

  let summarySeq = 0;
  function summaryRequest() {
    summarySeq += 1;
    return { provider: "openrouter", mode: "brief", headlines: [`Parliament passes the budget ${summarySeq}`] } as never;
  }

  test("summarize-article reports provider acceptance on a billed reply it rejects at the token limit", async () => {
    const posts = stubSummaryProvider(json({
      choices: [{ message: { content: "Parliament passed the budget after a long" }, finish_reason: "length" }],
      usage: { total_tokens: 140, prompt_tokens: 40, completion_tokens: 100 },
    }));
    try {
      const { ctx, request } = premiumSummaryCtx();
      const res = await summarizeArticle(ctx, summaryRequest());

      expect(posts).toHaveLength(1);
      expect(res.summary).toBe("");
      expect(drainUnservedLlmResponse(request)).toBe(true);
      expect(drainLlmProviderAccepted(request)).toBe(true);
    } finally {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
    }
  });

  test("summarize-article does not report acceptance when the provider refused the prompt", async () => {
    const posts = stubSummaryProvider(() => new Response("overloaded", { status: 503 }));
    try {
      const { ctx, request } = premiumSummaryCtx();
      const res = await summarizeArticle(ctx, summaryRequest());

      expect(posts).toHaveLength(1);
      expect(res.summary).toBe("");
      expect(drainUnservedLlmResponse(request)).toBe(true);
      expect(drainLlmProviderAccepted(request)).toBe(false);
    } finally {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
    }
  });

  test("summarize-article does not report acceptance for a request rejected before dispatch", async () => {
    const posts = stubSummaryProvider(json({ choices: [{ message: { content: "unused" } }] }));
    try {
      const { ctx, request } = premiumSummaryCtx();
      const res = await summarizeArticle(ctx, { provider: "openrouter", mode: "brief", headlines: [] } as never);

      expect(posts).toHaveLength(0);
      expect(res.statusDetail).toBe("Headlines array required");
      expect(drainUnservedLlmResponse(request)).toBe(true);
      expect(drainLlmProviderAccepted(request)).toBe(false);
    } finally {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
    }
  });

  test("country brief reports provider acceptance when the billed brief is rejected", async () => {
    // A premium caller's own context in a non-English brief goes straight to
    // the model, without the shared digest read or evidence grounding.
    vi.stubEnv("WORLDMONITOR_VALID_KEYS", "test-operator-key");
    vi.stubEnv("UPSTASH_REDIS_REST_URL", "");
    vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", "");
    callLlm.mockImplementation(async (options) => {
      options.onProviderAccepted?.();
      return null;
    });
    try {
      const { ctx, request } = handlerCtx(
        "https://www.worldmonitor.app/api/intelligence/v1/get-country-intel-brief?country_code=US&lang=fr&context=Budget%20vote%20delayed",
        { headers: { "X-WorldMonitor-Key": "test-operator-key" } },
      );
      const res = await getCountryIntelBrief(ctx, { countryCode: "US" } as never);

      expect(callLlm).toHaveBeenCalledTimes(1);
      expect(res.brief).toBe("");
      expect(drainUnservedLlmResponse(request)).toBe(true);
      expect(drainLlmProviderAccepted(request)).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  test("summarize-article marks an unsupported translation language as unserved", async () => {
    const { ctx, request } = handlerCtx("https://www.worldmonitor.app/api/news/v1/summarize-article", { method: "POST" });
    const res = await summarizeArticle(ctx, { provider: "openrouter", mode: "translate", variant: "xx", headlines: ["A headline"] } as never);

    expect(res.summary).toBe("");
    expect(res.statusDetail).toBe("Unsupported translation language");
    expect(drainUnservedLlmResponse(request)).toBe(true);
  });
});

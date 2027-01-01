import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { afterEach, describe, it, before, after, mock } from 'node:test';
import { generateKeyPair, exportJWK, SignJWT } from 'jose';

import { createDomainGateway } from '../server/gateway.ts';
import { PREMIUM_RPC_PATHS } from '../src/shared/premium-paths.ts';
import { DIRECT_LLM_GATEWAY_QUOTA_PATHS } from '../server/_shared/direct-llm-quota.ts';
import { issueSessionToken } from '../api/_session.js';
import { createRedisFetch } from './helpers/fake-upstash-redis.mts';
import { isLimiterCommand } from './helpers/upstash-limiter-wire.mjs';

// User API keys must be canonical `wm_` + 40 lowercase hex — that is the only
// shape generateKey() (src/services/api-keys.ts) ever mints, and since #5379
// validateUserApiKey rejects anything else BEFORE hashing so a malformed key
// cannot burn a SHA-256 + Redis + Convex round-trip. These fixtures previously
// used readable placeholders ('wm_free_test_key') that production could never
// produce, so they exercised the gateway with an impossible input. The Convex
// mocks below match on URL, not on the key or its hash, so the values here are
// arbitrary as long as they are well-shaped.
const FREE_USER_KEY = `wm_${'a'.repeat(40)}`;
const PRO_USER_KEY = `wm_${'b'.repeat(40)}`;
const OWNER_PRO_USER_KEY = `wm_${'c'.repeat(40)}`;

const originalKeys = process.env.WORLDMONITOR_VALID_KEYS;
const originalSessionSecret = process.env.WM_SESSION_SECRET;
const originalRedisUrl = process.env.UPSTASH_REDIS_REST_URL;
const originalRedisToken = process.env.UPSTASH_REDIS_REST_TOKEN;
const originalFetch = globalThis.fetch;

function installRateLimitRedisFake(): void {
  process.env.UPSTASH_REDIS_REST_URL = 'https://redis.example';
  process.env.UPSTASH_REDIS_REST_TOKEN = 'token';
  const { fetchImpl } = createRedisFetch({});
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.toString()
        : input.url;
    if (url.startsWith(process.env.UPSTASH_REDIS_REST_URL || '')) {
      return fetchImpl(input, init);
    }
    return originalFetch(input, init);
  }) as typeof fetch;
}

const ISSUE_4609_GATED_ROUTES = [
  { method: 'GET', path: '/api/market/v1/get-insider-transactions' },
  { method: 'POST', path: '/api/forecast/v1/trigger-simulation' },
  { method: 'POST', path: '/api/scenario/v1/run-scenario' },
  { method: 'GET', path: '/api/scenario/v1/get-scenario-status' },
  { method: 'GET', path: '/api/supply-chain/v1/get-country-chokepoint-index' },
  { method: 'GET', path: '/api/supply-chain/v1/get-bypass-options' },
  { method: 'GET', path: '/api/supply-chain/v1/get-country-cost-shock' },
  { method: 'GET', path: '/api/supply-chain/v1/get-route-explorer-lane' },
  { method: 'GET', path: '/api/supply-chain/v1/get-route-impact' },
  { method: 'GET', path: '/api/supply-chain/v1/get-country-products' },
  { method: 'GET', path: '/api/supply-chain/v1/get-multi-sector-cost-shock' },
  { method: 'GET', path: '/api/supply-chain/v1/get-sector-dependency' },
  // Pro get-country-cost-shock is built from this scenario, so it is Pro too.
  { method: 'GET', path: '/api/intelligence/v1/compute-energy-shock' },
  { method: 'GET', path: '/api/trade/v1/list-comtrade-flows' },
  { method: 'GET', path: '/api/trade/v1/get-tariff-trends' },
  { method: 'GET', path: '/api/market/v1/analyze-stock' },
  { method: 'GET', path: '/api/market/v1/get-stock-analysis-history' },
  { method: 'GET', path: '/api/market/v1/backtest-stock' },
  { method: 'GET', path: '/api/market/v1/list-stored-stock-backtests' },
] as const;

// Public routes now require a wms_ session token (issue #3541) — header-only
// origin trust is gone. Mint one for tests that previously relied on
// "trusted browser origin = anonymous public read."
process.env.WM_SESSION_SECRET = originalSessionSecret
  ?? 'test-secret-must-be-at-least-32-chars-long-xxx';
let SESSION_TOKEN: string;
before(async () => {
  installRateLimitRedisFake();
  SESSION_TOKEN = (await issueSessionToken()).token;
});

after(() => {
  globalThis.fetch = originalFetch;
  if (originalRedisUrl == null) delete process.env.UPSTASH_REDIS_REST_URL;
  else process.env.UPSTASH_REDIS_REST_URL = originalRedisUrl;
  if (originalRedisToken == null) delete process.env.UPSTASH_REDIS_REST_TOKEN;
  else process.env.UPSTASH_REDIS_REST_TOKEN = originalRedisToken;
});

afterEach(() => {
  if (originalKeys == null) delete process.env.WORLDMONITOR_VALID_KEYS;
  else process.env.WORLDMONITOR_VALID_KEYS = originalKeys;
  installRateLimitRedisFake();
  // Keep the session secret stable across tests so SESSION_TOKEN stays valid.
  process.env.WM_SESSION_SECRET = originalSessionSecret
    ?? 'test-secret-must-be-at-least-32-chars-long-xxx';
});

describe('premium gateway API key enforcement', () => {
  it('enforces premium credentials while allowing public market session auth', async () => {
    const handler = createDomainGateway([
      {
        method: 'GET',
        path: '/api/market/v1/analyze-stock',
        handler: async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
      },
      {
        method: 'GET',
        path: '/api/resilience/v1/get-resilience-score',
        handler: async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
      },
      {
        method: 'GET',
        path: '/api/resilience/v1/get-resilience-ranking',
        handler: async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
      },
      {
        method: 'GET',
        path: '/api/market/v1/list-market-quotes',
        handler: async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
      },
      {
        method: 'GET',
        path: '/api/market/v1/get-insider-transactions',
        handler: async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
      },
    ]);

    process.env.WORLDMONITOR_VALID_KEYS = 'real-key-123';

    // Trusted browser origin without credentials — 401 (no API key, no bearer token)
    const browserNoKey = await handler(new Request('https://worldmonitor.app/api/market/v1/analyze-stock?symbol=AAPL', {
      headers: { Origin: 'https://worldmonitor.app' },
    }));
    assert.equal(browserNoKey.status, 401);
    assert.deepEqual(await browserNoKey.json(), { error: 'API key required' });

    const resilienceScoreNoKey = await handler(new Request('https://worldmonitor.app/api/resilience/v1/get-resilience-score?countryCode=US', {
      headers: { Origin: 'https://worldmonitor.app' },
    }));
    assert.equal(resilienceScoreNoKey.status, 401);

    const resilienceRankingNoKey = await handler(new Request('https://worldmonitor.app/api/resilience/v1/get-resilience-ranking', {
      headers: { Origin: 'https://worldmonitor.app' },
    }));
    assert.equal(resilienceRankingNoKey.status, 401);

    // Trusted browser origin with valid API key — 200 (API-key holders bypass entitlement check)
    const browserWithKey = await handler(new Request('https://worldmonitor.app/api/market/v1/analyze-stock?symbol=AAPL', {
      headers: {
        Origin: 'https://worldmonitor.app',
        'X-WorldMonitor-Key': 'real-key-123',
      },
    }));
    assert.equal(browserWithKey.status, 200);

    const resilienceScoreWithKey = await handler(new Request('https://worldmonitor.app/api/resilience/v1/get-resilience-score?countryCode=US', {
      headers: {
        Origin: 'https://worldmonitor.app',
        'X-WorldMonitor-Key': 'real-key-123',
      },
    }));
    assert.equal(resilienceScoreWithKey.status, 200);

    const resilienceRankingWithKey = await handler(new Request('https://worldmonitor.app/api/resilience/v1/get-resilience-ranking', {
      headers: {
        Origin: 'https://worldmonitor.app',
        'X-WorldMonitor-Key': 'real-key-123',
      },
    }));
    assert.equal(resilienceRankingWithKey.status, 200);

    // Unknown origin — blocked (403 from isDisallowedOrigin before key check)
    const unknownNoKey = await handler(new Request('https://external.example.com/api/market/v1/analyze-stock?symbol=AAPL', {
      headers: { Origin: 'https://external.example.com' },
    }));
    assert.equal(unknownNoKey.status, 403);

    // Public endpoints — anonymous browsers authenticate via the wms_ session token
    // (issue #3541; previously this was a trusted-origin bypass).
    const publicAllowed = await handler(new Request('https://worldmonitor.app/api/market/v1/list-market-quotes?symbols=AAPL', {
      headers: { Origin: 'https://worldmonitor.app', 'X-WorldMonitor-Key': SESSION_TOKEN },
    }));
    assert.equal(publicAllowed.status, 200);

    const insiderTransactionsDenied = await handler(new Request('https://worldmonitor.app/api/market/v1/get-insider-transactions?symbol=AAPL', {
      headers: { Origin: 'https://worldmonitor.app', 'X-WorldMonitor-Key': SESSION_TOKEN },
    }));
    assert.equal(insiderTransactionsDenied.status, 401);
  });

  it('refuses issue #4609 Pro RPCs to an anonymous wms_ session and to a credential-less trusted origin', async () => {
    const handler = createDomainGateway(ISSUE_4609_GATED_ROUTES.map(({ method, path }) => ({
      method,
      path,
      handler: async () => new Response(JSON.stringify({ leaked: true }), { status: 200 }),
    })));
    for (const { method, path } of ISSUE_4609_GATED_ROUTES) {
      for (const [label, headers] of [
        ['anonymous wms_ session', { Origin: 'https://worldmonitor.app', 'X-WorldMonitor-Key': SESSION_TOKEN }],
        ['no credentials', { Origin: 'https://worldmonitor.app' }],
      ] as const) {
        const res = await handler(new Request(`https://worldmonitor.app${path}`, { method, headers }));
        assert.equal(res.status, 401, `${method} ${path} with ${label} should be refused`);
      }
    }
  });

  it('standardizes issue #4609 Pro RPCs behind the entitlement 403 gate', async () => {
    const handler = createDomainGateway(ISSUE_4609_GATED_ROUTES.map(({ method, path }) => ({
      method,
      path,
      handler: async () => new Response(JSON.stringify({ leaked: true }), { status: 200 }),
    })));

    const originalSiteUrl = process.env.CONVEX_SITE_URL;
    const originalSecret = process.env.CONVEX_SERVER_SHARED_SECRET;
    const originalFetchForIssue4609GateTest = globalThis.fetch;
    process.env.CONVEX_SITE_URL = 'https://test.convex.site';
    process.env.CONVEX_SERVER_SHARED_SECRET = 'test-secret';

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
      if (url.endsWith('/api/internal-validate-api-key')) {
        return new Response(
          JSON.stringify({ id: 'free-key', userId: 'free_api_user', name: 'Free API key', keyKind: 'api' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.endsWith('/api/internal-entitlements')) {
        return new Response(
          JSON.stringify({
            planKey: 'api_free_test',
            validUntil: Date.now() + 86_400_000,
            features: {
              tier: 0,
              apiAccess: true,
              apiRateLimit: 60,
              maxDashboards: 3,
              prioritySupport: false,
              exportFormats: [],
              mcpAccess: false,
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return originalFetchForIssue4609GateTest(input, init);
    }) as typeof fetch;

    try {
      for (const { method, path } of ISSUE_4609_GATED_ROUTES) {
        const res = await handler(new Request(`https://worldmonitor.app${path}`, {
          method,
          headers: {
            Origin: 'https://worldmonitor.app',
            'X-Api-Key': FREE_USER_KEY,
          },
        }));
        assert.equal(res.status, 403, `${method} ${path} should fail at the entitlement gate`);
        const body = await res.json() as { error?: string; requiredTier?: number; currentTier?: number };
        assert.equal(body.error, 'Upgrade required', `${method} ${path} should use the standardized entitlement body`);
        assert.equal(body.requiredTier, 1, `${method} ${path} should declare the required tier`);
        assert.equal(body.currentTier, 0, `${method} ${path} should include the caller tier when known`);
      }
    } finally {
      globalThis.fetch = originalFetchForIssue4609GateTest;
      if (originalSiteUrl === undefined) delete process.env.CONVEX_SITE_URL;
      else process.env.CONVEX_SITE_URL = originalSiteUrl;
      if (originalSecret === undefined) delete process.env.CONVEX_SERVER_SHARED_SECRET;
      else process.env.CONVEX_SERVER_SHARED_SECRET = originalSecret;
    }
  });

  it('allows issue #4609 Pro RPCs for tier-1 entitlements', async () => {
    const handler = createDomainGateway(ISSUE_4609_GATED_ROUTES.map(({ method, path }) => ({
      method,
      path,
      handler: async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
    })));

    const originalSiteUrl = process.env.CONVEX_SITE_URL;
    const originalSecret = process.env.CONVEX_SERVER_SHARED_SECRET;
    const originalFetchForIssue4609ProTest = globalThis.fetch;
    process.env.CONVEX_SITE_URL = 'https://test.convex.site';
    process.env.CONVEX_SERVER_SHARED_SECRET = 'test-secret';

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
      if (url.endsWith('/api/internal-validate-api-key')) {
        return new Response(
          JSON.stringify({ id: 'pro-key', userId: 'pro_api_user', name: 'Pro API key', keyKind: 'api' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.endsWith('/api/internal-entitlements')) {
        return new Response(
          JSON.stringify({
            planKey: 'pro_monthly',
            validUntil: Date.now() + 86_400_000,
            features: {
              tier: 1,
              apiAccess: true,
              apiRateLimit: 60,
              maxDashboards: 10,
              prioritySupport: false,
              exportFormats: ['csv'],
              mcpAccess: true,
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return originalFetchForIssue4609ProTest(input, init);
    }) as typeof fetch;

    try {
      for (const { method, path } of ISSUE_4609_GATED_ROUTES) {
        const res = await handler(new Request(`https://worldmonitor.app${path}`, {
          method,
          headers: {
            Origin: 'https://worldmonitor.app',
            'X-Api-Key': PRO_USER_KEY,
          },
        }));
        assert.equal(res.status, 200, `${method} ${path} should allow tier-1 Pro entitlements`);
        assert.deepEqual(await res.json(), { ok: true });
      }
    } finally {
      globalThis.fetch = originalFetchForIssue4609ProTest;
      if (originalSiteUrl === undefined) delete process.env.CONVEX_SITE_URL;
      else process.env.CONVEX_SITE_URL = originalSiteUrl;
      if (originalSecret === undefined) delete process.env.CONVEX_SERVER_SHARED_SECRET;
      else process.env.CONVEX_SERVER_SHARED_SECRET = originalSecret;
    }
  });

  it('PR #3557 review: anonymous wms_ session token does NOT unlock premium endpoints', async () => {
    // Regression: an earlier revision returned valid:true for wms_ tokens and
    // the gateway treated any non-wm_ valid key as enterprise → entitlement
    // check skipped → premium content served to any anonymous caller. Lock the
    // contract: wms_ on a premium route must 401 (no Pro auth) — never 200.
    const handler = createDomainGateway([
      {
        method: 'GET',
        path: '/api/market/v1/analyze-stock',
        handler: async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
      },
      {
        method: 'GET',
        path: '/api/resilience/v1/get-resilience-score',
        handler: async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
      },
    ]);

    for (const path of ['/api/market/v1/analyze-stock?symbol=AAPL', '/api/resilience/v1/get-resilience-score?countryCode=US']) {
      const res = await handler(new Request(`https://worldmonitor.app${path}`, {
        headers: { Origin: 'https://worldmonitor.app', 'X-WorldMonitor-Key': SESSION_TOKEN },
      }));
      assert.notEqual(res.status, 200, `wms_ MUST NOT unlock ${path} (got ${res.status})`);
    }
  });

  it('serves the freed national-debt and sanctions-pressure routes to an anonymous wms_ session', async () => {
    // Both seeds are already public through /api/bootstrap?tier=slow&public=1,
    // so the gateway must not re-gate the RPCs behind Pro auth or a tier.
    const freedPaths = [
      '/api/economic/v1/get-national-debt',
      '/api/sanctions/v1/list-sanctions-pressure',
    ];
    const handler = createDomainGateway(freedPaths.map((path) => ({
      method: 'GET',
      path,
      handler: async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
    })));

    for (const path of freedPaths) {
      const res = await handler(new Request(`https://worldmonitor.app${path}`, {
        headers: { Origin: 'https://worldmonitor.app', 'X-WorldMonitor-Key': SESSION_TOKEN },
      }));
      assert.equal(res.status, 200, `wms_ session must reach ${path} (got ${res.status})`);
    }
  });

  it('strips client-supplied x-user-id before an anonymous session reaches handlers', async () => {
    const handler = createDomainGateway([
      {
        method: 'GET',
        path: '/api/market/v1/list-market-quotes',
        handler: async (request) => new Response(JSON.stringify({
          userId: request.headers.get('x-user-id'),
        }), { status: 200 }),
      },
    ]);

    const res = await handler(new Request('https://worldmonitor.app/api/market/v1/list-market-quotes?symbols=AAPL', {
      headers: {
        Origin: 'https://worldmonitor.app',
        'X-WorldMonitor-Key': SESSION_TOKEN,
        'x-user-id': 'attacker-controlled-user',
      },
    }));

    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { userId: null });
  });

  it('rewrites client-supplied x-user-id on wm_ user-API-key auth (#3548)', async () => {
    // Third injection site (sibling of the Clerk session + legacy-bearer
    // paths). Mocks the two Convex endpoints the wm_ branch ultimately
    // hits: /api/internal-validate-api-key (key → owner userId) and
    // /api/internal-entitlements (tier check). Any other URL 404s so an
    // unmocked endpoint surfaces as a clean failure, not a silent allow.
    const handler = createDomainGateway([
      {
        method: 'GET',
        path: '/api/market/v1/analyze-stock',
        handler: async (req) =>
          new Response(JSON.stringify({ userId: req.headers.get('x-user-id') }), { status: 200 }),
      },
    ]);

    const originalSiteUrl = process.env.CONVEX_SITE_URL;
    const originalSecret = process.env.CONVEX_SERVER_SHARED_SECRET;
    const originalFetch = globalThis.fetch;
    process.env.CONVEX_SITE_URL = 'https://test.convex.site';
    process.env.CONVEX_SERVER_SHARED_SECRET = 'test-secret';
    process.env.WORLDMONITOR_VALID_KEYS = 'real-key-123';

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      if (url.endsWith('/api/internal-validate-api-key')) {
        return new Response(
          JSON.stringify({ id: 'k1', userId: 'owner_pro', name: 'test', keyKind: 'api' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.endsWith('/api/internal-entitlements')) {
        return new Response(
          JSON.stringify({
            planKey: 'pro_monthly',
            validUntil: Date.now() + 86_400_000,
            features: {
              tier: 1,
              apiAccess: true,
              apiRateLimit: 60,
              maxDashboards: 5,
              prioritySupport: false,
              exportFormats: [],
              mcpAccess: true,
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.startsWith(process.env.CONVEX_SITE_URL || '')) {
        return new Response('not-mocked', { status: 404 });
      }
      return originalFetch(input, init);
    }) as typeof fetch;

    try {
      const res = await handler(
        new Request('https://worldmonitor.app/api/market/v1/analyze-stock?symbol=AAPL', {
          headers: {
            Origin: 'https://worldmonitor.app',
            'X-WorldMonitor-Key': OWNER_PRO_USER_KEY,
            'x-user-id': 'victim-user',
          },
        }),
      );

      assert.equal(res.status, 200);
      const body = (await res.json()) as { userId: string | null };
      assert.equal(body.userId, 'owner_pro');
    } finally {
      globalThis.fetch = originalFetch;
      if (originalSiteUrl === undefined) delete process.env.CONVEX_SITE_URL;
      else process.env.CONVEX_SITE_URL = originalSiteUrl;
      if (originalSecret === undefined) delete process.env.CONVEX_SERVER_SHARED_SECRET;
      else process.env.CONVEX_SERVER_SHARED_SECRET = originalSecret;
    }
  });
});

describe('POST-to-GET compatibility hardening', () => {
  async function captureRedisCalls(run: () => Promise<Response>) {
    const delegateFetch = globalThis.fetch;
    const redisCalls: Array<{ url: string; body: string }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
      if (url.startsWith(process.env.UPSTASH_REDIS_REST_URL || '')) {
        redisCalls.push({
          url,
          body: typeof init?.body === 'string' ? init.body : '',
        });
      }
      return delegateFetch(input, init);
    }) as typeof fetch;
    try {
      return { response: await run(), redisCalls };
    } finally {
      globalThis.fetch = delegateFetch;
    }
  }

  function makePublicMarketHandler() {
    let seenUrl: URL | null = null;
    const handler = createDomainGateway([
      {
        method: 'GET',
        path: '/api/market/v1/list-market-quotes',
        handler: async (req) => {
          seenUrl = new URL(req.url);
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        },
      },
    ]);
    return {
      handler,
      seenUrl: () => seenUrl,
    };
  }

  function compatPost(body: string, headers: Record<string, string> = {}) {
    return new Request('https://worldmonitor.app/api/market/v1/list-market-quotes', {
      method: 'POST',
      headers: {
        Origin: 'https://worldmonitor.app',
        'X-WorldMonitor-Key': SESSION_TOKEN,
        'Content-Type': 'application/json',
        ...headers,
      },
      body,
    });
  }

  it('converts bounded scalar and array JSON bodies to GET query params', async () => {
    const { handler, seenUrl } = makePublicMarketHandler();
    const body = JSON.stringify({ symbols: ['AAPL', 'MSFT'], includeExtended: true });

    const res = await handler(compatPost(body, { 'Content-Length': String(Buffer.byteLength(body)) }));

    assert.equal(res.status, 200);
    assert.deepEqual(seenUrl()?.searchParams.getAll('symbols'), ['AAPL', 'MSFT']);
    assert.equal(seenUrl()?.searchParams.get('includeExtended'), 'true');
  });

  it('rejects POST-to-GET array expansion over 200 values', async () => {
    const { handler } = makePublicMarketHandler();
    const body = JSON.stringify({
      symbols: Array.from({ length: 201 }, (_, i) => `SYM${i}`),
    });

    const res = await handler(compatPost(body, { 'Content-Length': String(Buffer.byteLength(body)) }));

    assert.equal(res.status, 400);
    assert.deepEqual(await res.json(), {
      error: 'Too many values for POST compatibility parameter',
      parameter: 'symbols',
      maxValues: 200,
    });
  });

  it('skips POST-to-GET compatibility before reading bodies with missing, invalid, or oversized Content-Length', async () => {
    const { handler } = makePublicMarketHandler();
    const body = JSON.stringify({ symbols: ['AAPL'] });

    const missingReq = compatPost(body);
    missingReq.clone = () => { throw new Error('POST compatibility must not parse missing-length bodies'); };
    const missing = await handler(missingReq);
    assert.equal(missing.status, 405);

    const invalidReq = compatPost(body, { 'Content-Length': 'abc' });
    invalidReq.clone = () => { throw new Error('POST compatibility must not parse invalid-length bodies'); };
    const invalid = await handler(invalidReq);
    assert.equal(invalid.status, 405);

    const oversizedReq = compatPost(body, { 'Content-Length': '1048576' });
    oversizedReq.clone = () => { throw new Error('POST compatibility must not parse oversized bodies'); };
    const oversized = await handler(oversizedReq);
    assert.equal(oversized.status, 405);
  });

  it('rejects malformed JSON instead of falling back to an unfiltered GET', async () => {
    const { handler, seenUrl } = makePublicMarketHandler();
    const body = '{not json';

    const { response: res, redisCalls } = await captureRedisCalls(
      () => handler(compatPost(body, { 'Content-Length': String(Buffer.byteLength(body)) })),
    );

    assert.equal(res.status, 400);
    assert.deepEqual(await res.json(), { error: 'Invalid JSON body for POST compatibility' });
    assert.equal(seenUrl(), null);
    assert.ok(
      redisCalls.some(({ body }) => body.includes('rl:ep') && body.includes('/api/market/v1/list-market-quotes')),
      'malformed compatibility requests must traverse endpoint abuse limiting',
    );
  });

  it('rejects a JSON array body instead of encoding index keys as query params', async () => {
    const { handler, seenUrl } = makePublicMarketHandler();
    const body = JSON.stringify(['AAPL', 'MSFT']);

    const res = await handler(compatPost(body, { 'Content-Length': String(Buffer.byteLength(body)) }));

    assert.equal(res.status, 400);
    assert.deepEqual(await res.json(), { error: 'Unsupported POST compatibility body' });
    assert.equal(seenUrl(), null);
  });

  it('rejects object values without applying sibling scalars', async () => {
    const { handler, seenUrl } = makePublicMarketHandler();
    const body = JSON.stringify({
      symbols: ['AAPL'],
      filter: { sector: 'tech' },
    });

    const res = await handler(compatPost(body, { 'Content-Length': String(Buffer.byteLength(body)) }));

    assert.equal(res.status, 400);
    assert.deepEqual(await res.json(), {
      error: 'Unsupported value for POST compatibility parameter',
      parameter: 'filter',
    });
    assert.equal(seenUrl(), null);
  });

  it('rejects non-scalar array members without applying sibling scalars', async () => {
    const { handler, seenUrl } = makePublicMarketHandler();
    const body = JSON.stringify({
      includeExtended: true,
      symbols: ['AAPL', { nested: true }],
    });

    const res = await handler(compatPost(body, { 'Content-Length': String(Buffer.byteLength(body)) }));

    assert.equal(res.status, 400);
    assert.deepEqual(await res.json(), {
      error: 'Unsupported value for POST compatibility parameter',
      parameter: 'symbols',
    });
    assert.equal(seenUrl(), null);
  });

  it('rejects null values without applying sibling scalars', async () => {
    const { handler, seenUrl } = makePublicMarketHandler();
    const body = JSON.stringify({
      includeExtended: true,
      symbols: null,
    });

    const res = await handler(compatPost(body, { 'Content-Length': String(Buffer.byteLength(body)) }));

    assert.equal(res.status, 400);
    assert.deepEqual(await res.json(), {
      error: 'Unsupported value for POST compatibility parameter',
      parameter: 'symbols',
    });
    assert.equal(seenUrl(), null);
  });

  it('converts empty POST bodies to GET without query params', async () => {
    const { handler, seenUrl } = makePublicMarketHandler();

    const res = await handler(compatPost('', { 'Content-Length': '0' }));

    assert.equal(res.status, 200);
    assert.equal(seenUrl()?.search, '');
  });

  it('converts whitespace-only POST bodies to GET without query params', async () => {
    const { handler, seenUrl } = makePublicMarketHandler();
    const body = ' \n\t ';

    const res = await handler(compatPost(body, { 'Content-Length': String(Buffer.byteLength(body)) }));

    assert.equal(res.status, 200);
    assert.equal(seenUrl()?.search, '');
  });

  it('rejects a JSON null body', async () => {
    const { handler, seenUrl } = makePublicMarketHandler();
    const body = 'null';

    const res = await handler(compatPost(body, { 'Content-Length': String(Buffer.byteLength(body)) }));

    assert.equal(res.status, 400);
    assert.deepEqual(await res.json(), { error: 'Unsupported POST compatibility body' });
    assert.equal(seenUrl(), null);
  });

  it('does not reject an unsupported body when no GET fallback route exists', async () => {
    const { handler, seenUrl } = makePublicMarketHandler();
    const body = JSON.stringify({ filter: { nested: true } });

    const res = await handler(new Request('https://worldmonitor.app/api/market/v1/does-not-exist', {
      method: 'POST',
      headers: {
        Origin: 'https://worldmonitor.app',
        'X-WorldMonitor-Key': SESSION_TOKEN,
        'Content-Type': 'application/json',
        'Content-Length': String(Buffer.byteLength(body)),
      },
      body,
    }));

    assert.equal(res.status, 404);
    assert.equal(seenUrl(), null);
  });

  it('returns 400 when the POST compatibility body cannot be read', async () => {
    const { handler, seenUrl } = makePublicMarketHandler();
    const body = JSON.stringify({ symbols: ['AAPL'] });
    const req = compatPost(body, { 'Content-Length': String(Buffer.byteLength(body)) });
    req.clone = () => ({
      text: async () => {
        throw new Error('stream reset');
      },
    }) as Request;

    const { response: res, redisCalls } = await captureRedisCalls(() => handler(req));

    assert.equal(res.status, 400);
    assert.deepEqual(await res.json(), { error: 'malformed_request' });
    assert.equal(seenUrl(), null);
    assert.ok(
      redisCalls.some(({ body }) => body.includes('rl:ep') && body.includes('/api/market/v1/list-market-quotes')),
      'unreadable compatibility requests must traverse endpoint abuse limiting',
    );
  });

  it('enforces the actual-byte backstop when Content-Length understates a multibyte body', async () => {
    const { handler, seenUrl } = makePublicMarketHandler();
    const body = JSON.stringify({ symbols: ['é'.repeat(524_288)] });
    assert.ok(Buffer.byteLength(body) >= 1_048_576);

    const res = await handler(compatPost(body, { 'Content-Length': '128' }));

    assert.equal(res.status, 400);
    assert.deepEqual(await res.json(), { error: 'malformed_request' });
    assert.equal(seenUrl(), null);
  });

  it('rejects POST-to-GET fallback on GET-only PUBLIC_NO_AUTH_RPC_PATHS with 405 before body read or Redis', async () => {
    let getCalls = 0;
    let postCalls = 0;
    const handler = createDomainGateway([
      {
        method: 'GET',
        path: '/api/news/v1/list-label-changes',
        handler: async () => {
          getCalls += 1;
          return new Response(JSON.stringify({ changes: [] }), { status: 200 });
        },
      },
      {
        method: 'POST',
        path: '/api/feedback/v1/submit-report',
        handler: async () => {
          postCalls += 1;
          return new Response(JSON.stringify({ reportId: 'r1', status: 'received' }), { status: 200 });
        },
      },
    ]);

    const body = '{}';
    for (const headers of [
      { 'Content-Type': 'application/json', 'Content-Length': String(body.length) },
      {
        Origin: 'https://worldmonitor.app',
        'X-WorldMonitor-Key': SESSION_TOKEN,
        'Content-Type': 'application/json',
        'Content-Length': String(body.length),
      },
    ]) {
      const req = new Request('https://api.worldmonitor.app/api/news/v1/list-label-changes', {
        method: 'POST',
        headers,
        body,
      });
      req.clone = () => { throw new Error('GET-only public RPC must not enter POST compatibility body parsing'); };

      const { response: res, redisCalls } = await captureRedisCalls(() => handler(req));
      assert.equal(res.status, 405);
      assert.equal(res.headers.get('Allow'), 'GET, HEAD');
      assert.deepEqual(await res.json(), { error: 'Method not allowed' });
      assert.equal(redisCalls.length, 0);
    }
    assert.equal(getCalls, 0);

    // GET on the same public read-only route still succeeds.
    const getRes = await handler(new Request('https://api.worldmonitor.app/api/news/v1/list-label-changes', {
      method: 'GET',
    }));
    assert.equal(getRes.status, 200);
    assert.equal(getCalls, 1);

    // Native POST routes in PUBLIC_NO_AUTH_RPC_PATHS are unaffected.
    const postRes = await handler(new Request('https://api.worldmonitor.app/api/feedback/v1/submit-report', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': String(body.length) },
      body,
    }));
    assert.equal(postRes.status, 200);
    assert.equal(postCalls, 1);
  });
});

// ---------------------------------------------------------------------------
// Bearer token auth path for premium endpoints
// ---------------------------------------------------------------------------

describe('premium gateway bearer token auth', () => {
  let privateKey: CryptoKey;
  let wrongPrivateKey: CryptoKey;
  let jwksServer: Server;
  let jwksPort: number;
  let handler: (req: Request) => Promise<Response>;

  before(async () => {
    const { publicKey, privateKey: pk } = await generateKeyPair('RS256');
    privateKey = pk;

    const { privateKey: wpk } = await generateKeyPair('RS256');
    wrongPrivateKey = wpk;

    const publicJwk = await exportJWK(publicKey);
    publicJwk.kid = 'test-key-1';
    publicJwk.alg = 'RS256';
    publicJwk.use = 'sig';
    const jwks = { keys: [publicJwk] };

    jwksServer = createServer((req, res) => {
      if (req.url === '/.well-known/jwks.json') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(jwks));
      } else {
        res.writeHead(404);
        res.end();
      }
    });

    await new Promise<void>((resolve) => {
      jwksServer.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = jwksServer.address();
    jwksPort = typeof addr === 'object' && addr ? addr.port : 0;

    process.env.CLERK_JWT_ISSUER_DOMAIN = `http://127.0.0.1:${jwksPort}`;
    process.env.WORLDMONITOR_VALID_KEYS = 'real-key-123';

    handler = createDomainGateway([
      {
        method: 'GET',
        path: '/api/market/v1/analyze-stock',
        handler: async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
      },
      {
        method: 'GET',
        path: '/api/resilience/v1/get-resilience-score',
        handler: async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
      },
      {
        method: 'GET',
        path: '/api/resilience/v1/get-resilience-ranking',
        handler: async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
      },
      {
        method: 'GET',
        path: '/api/market/v1/list-market-quotes',
        handler: async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
      },
    ]);
  });

  after(async () => {
    jwksServer?.close();
    delete process.env.CLERK_JWT_ISSUER_DOMAIN;
  });

  function signToken(claims: Record<string, unknown>, opts?: { key?: CryptoKey; audience?: string }) {
    return new SignJWT(claims)
      .setProtectedHeader({ alg: 'RS256', kid: 'test-key-1' })
      .setIssuer(`http://127.0.0.1:${jwksPort}`)
      .setAudience(opts?.audience ?? 'convex')
      .setSubject(claims.sub as string ?? 'user_test')
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(opts?.key ?? privateKey);
  }

  it('keeps a paid bearer endpoint limit when its batch paid only an IP bucket', async () => {
    const { createExecuteBatch } = await import('../server/worldmonitor/batch/v1/execute-batch.ts');
    const { __resetRateLimitForTest } = await import('../server/_shared/rate-limit.ts');
    const token = await signToken({ sub: 'user_batch_bearer_review', plan: 'pro' });
    const savedFetch = globalThis.fetch;
    const site = process.env.CONVEX_SITE_URL;
    const secret = process.env.CONVEX_SERVER_SHARED_SECRET;
    process.env.CONVEX_SITE_URL = 'https://bearer-batch.convex.site';
    process.env.CONVEX_SERVER_SHARED_SECRET = 'test-secret';
    const path = '/api/market/v1/list-market-quotes';
    const origin = 'https://worldmonitor.app';
    const redis = createRedisFetch({});
    let chargedPrincipal = false;
    __resetRateLimitForTest();
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith(`${origin}${path}`)) return handler(new Request(url, init));
      if (url.includes('/api/internal-entitlements')) return Response.json({
        planKey: 'pro', validUntil: Date.now() + 86_400_000, features: { tier: 1 },
      });
      if (url.startsWith(process.env.UPSTASH_REDIS_REST_URL!)) {
        const response = await redis.fetchImpl(input, init);
        const commands = JSON.parse(String(init?.body ?? '[]'));
        if (!Array.isArray(commands[0])) return response;
        const results = await response.json();
        for (let i = 0; i < commands.length; i++) {
          if (isLimiterCommand(commands[i])
            && JSON.stringify(commands[i]).includes(`rl:ep:${path}:user:user_batch_bearer_review:`)) {
            chargedPrincipal = true;
            results[i] = { result: [-1, Date.now() + 60_000] };
          }
        }
        return Response.json(results);
      }
      return savedFetch(input, init);
    }) as typeof fetch;
    try {
      const { serverOptions } = await import('../server/gateway.ts');
      const generated = await import('../src/generated/server/worldmonitor/batch/v1/service_server.ts');
      const outer = createDomainGateway(generated.createBatchServiceRoutes({ executeBatch: createExecuteBatch() }, serverOptions));
      const response = await outer(new Request(`${origin}/api/batch/v1/execute`, {
        method: 'POST', headers: {
          'Content-Type': 'application/json', 'X-WorldMonitor-Key': SESSION_TOKEN,
          Authorization: `Bearer ${token}`, 'x-real-ip': '203.0.113.19',
        },
        body: JSON.stringify({ operations: [{ id: 'a', path }] }),
      }));
      assert.equal(response.status, 200, await response.clone().text());
      const result = await response.json();
      assert.equal(result.results[0].status, 429);
      assert.equal(chargedPrincipal, true, 'the resolved bearer budget must still be checked');
    } finally {
      globalThis.fetch = savedFetch;
      if (site === undefined) delete process.env.CONVEX_SITE_URL; else process.env.CONVEX_SITE_URL = site;
      if (secret === undefined) delete process.env.CONVEX_SERVER_SHARED_SECRET; else process.env.CONVEX_SERVER_SHARED_SECRET = secret;
      __resetRateLimitForTest();
    }
  });

  it('valid Pro bearer token unlocks tier-1 entitlement-gated endpoints without a Convex row', async () => {
    // Clerk role='pro' remains a supported Pro signal for complimentary,
    // tester, and legacy grants that do not have a Convex entitlement row.
    const token = await signToken({ sub: 'user_pro', plan: 'pro' });
    const res = await handler(new Request('https://worldmonitor.app/api/market/v1/analyze-stock?symbol=AAPL', {
      headers: {
        Origin: 'https://worldmonitor.app',
        Authorization: `Bearer ${token}`,
      },
    }));
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true });
  });

  it('does not apply a Pro bearer role to a different wm_ key owner', async () => {
    const token = await signToken({ sub: 'user_pro', plan: 'pro' });
    const originalSiteUrl = process.env.CONVEX_SITE_URL;
    const originalSecret = process.env.CONVEX_SERVER_SHARED_SECRET;
    const originalFetchForMixedAuthTest = globalThis.fetch;
    process.env.CONVEX_SITE_URL = 'https://test.convex.site';
    process.env.CONVEX_SERVER_SHARED_SECRET = 'test-secret';

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
      if (url.endsWith('/api/internal-validate-api-key')) {
        return new Response(
          JSON.stringify({ id: 'free-key', userId: 'free_api_user', name: 'Free API key', keyKind: 'api' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.endsWith('/api/internal-entitlements')) {
        return new Response(
          JSON.stringify({
            planKey: 'api_free_test',
            validUntil: Date.now() + 86_400_000,
            features: {
              tier: 0,
              apiAccess: true,
              apiRateLimit: 60,
              maxDashboards: 3,
              prioritySupport: false,
              exportFormats: [],
              mcpAccess: false,
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return originalFetchForMixedAuthTest(input, init);
    }) as typeof fetch;

    try {
      const res = await handler(new Request('https://worldmonitor.app/api/market/v1/analyze-stock?symbol=AAPL', {
        headers: {
          Origin: 'https://worldmonitor.app',
          Authorization: `Bearer ${token}`,
          'X-Api-Key': FREE_USER_KEY,
        },
      }));
      assert.equal(res.status, 403);
      const body = await res.json() as { error?: string; currentTier?: number };
      assert.equal(body.error, 'Upgrade required');
      assert.equal(body.currentTier, 0);
    } finally {
      globalThis.fetch = originalFetchForMixedAuthTest;
      if (originalSiteUrl === undefined) delete process.env.CONVEX_SITE_URL;
      else process.env.CONVEX_SITE_URL = originalSiteUrl;
      if (originalSecret === undefined) delete process.env.CONVEX_SERVER_SHARED_SECRET;
      else process.env.CONVEX_SERVER_SHARED_SECRET = originalSecret;
    }
  });

  it('free bearer token on premium endpoint → 403', async () => {
    // This used to pass on an UNCONFIGURED backend: getEntitlements returned
    // null without a lookup and the gate rendered its terminal "unable to
    // verify" 403, so the assertion held for a reason that had nothing to do
    // with the user's plan. A null now distinguishes "no lookup attempted" from
    // "Convex confirmed no row", and only the second is an upsell — so pin the
    // backend as configured and serve a real tier-0 row to test what the name
    // claims: a confirmed free user is denied with the upgrade verdict.
    const token = await signToken({ sub: 'user_free', plan: 'free' });
    const originalSiteUrl = process.env.CONVEX_SITE_URL;
    const originalSecret = process.env.CONVEX_SERVER_SHARED_SECRET;
    const originalFetch = globalThis.fetch;
    process.env.CONVEX_SITE_URL = 'https://test.convex.site';
    process.env.CONVEX_SERVER_SHARED_SECRET = 'test-secret';
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith('/api/internal-entitlements')) {
        return new Response(
          JSON.stringify({
            planKey: 'free',
            validUntil: Date.now() + 86_400_000,
            features: {
              tier: 0,
              apiAccess: false,
              apiRateLimit: 0,
              maxDashboards: 3,
              prioritySupport: false,
              exportFormats: [],
              mcpAccess: false,
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return originalFetch(input, init);
    }) as typeof fetch;

    try {
      const res = await handler(new Request('https://worldmonitor.app/api/market/v1/analyze-stock?symbol=AAPL', {
        headers: {
          Origin: 'https://worldmonitor.app',
          Authorization: `Bearer ${token}`,
        },
      }));
      assert.equal(res.status, 403);
    } finally {
      globalThis.fetch = originalFetch;
      if (originalSiteUrl === undefined) delete process.env.CONVEX_SITE_URL;
      else process.env.CONVEX_SITE_URL = originalSiteUrl;
      if (originalSecret === undefined) delete process.env.CONVEX_SERVER_SHARED_SECRET;
      else process.env.CONVEX_SERVER_SHARED_SECRET = originalSecret;
    }
  });

  // Every premium direct-LLM route must deny a confirmed free account. The
  // gateway treats a resolved Clerk session as authenticated on quota routes,
  // and deduct-situation (premium, quota-metered, but not tier-gated) used to
  // ride that through to the handler with a 200 for any free sign-in.
  it('free bearer token on premium direct-LLM routes → 403 before the handler', async () => {
    const token = await signToken({ sub: 'user_free', plan: 'free' });
    const originalSiteUrl = process.env.CONVEX_SITE_URL;
    const originalSecret = process.env.CONVEX_SERVER_SHARED_SECRET;
    const originalFetch = globalThis.fetch;
    process.env.CONVEX_SITE_URL = 'https://test.convex.site';
    process.env.CONVEX_SERVER_SHARED_SECRET = 'test-secret';
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith('/api/internal-entitlements')) {
        return new Response(
          JSON.stringify({
            planKey: 'free',
            validUntil: Date.now() + 86_400_000,
            features: { tier: 0, apiAccess: false, apiRateLimit: 0, maxDashboards: 3, prioritySupport: false, exportFormats: [], mcpAccess: false },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return originalFetch(input, init);
    }) as typeof fetch;

    const reached: string[] = [];
    const premiumLlmPaths = [...PREMIUM_RPC_PATHS].filter((p) => DIRECT_LLM_GATEWAY_QUOTA_PATHS.has(p));
    assert.ok(premiumLlmPaths.includes('/api/intelligence/v1/deduct-situation'));
    const gateway = createDomainGateway(premiumLlmPaths.map((path) => ({
      method: 'POST' as const,
      path,
      handler: async () => {
        reached.push(path);
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    })));

    try {
      for (const path of premiumLlmPaths) {
        const res = await gateway(new Request(`https://worldmonitor.app${path}`, {
          method: 'POST',
          headers: {
            Origin: 'https://worldmonitor.app',
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ query: 'Will tensions escalate?' }),
        }));
        assert.equal(res.status, 403, `${path} must deny a free account`);
      }
      assert.deepEqual(reached, []);
    } finally {
      globalThis.fetch = originalFetch;
      if (originalSiteUrl === undefined) delete process.env.CONVEX_SITE_URL;
      else process.env.CONVEX_SITE_URL = originalSiteUrl;
      if (originalSecret === undefined) delete process.env.CONVEX_SERVER_SHARED_SECRET;
      else process.env.CONVEX_SERVER_SHARED_SECRET = originalSecret;
    }
  });

  it('a free bearer with an UNCONFIGURED backend is retryable, not an upsell', async () => {
    // The other half. A missing env var is our deploy defect, and on this gate
    // it previously told every caller — subscribers included — that their
    // entitlement could not be verified, with a terminal 403.
    const token = await signToken({ sub: 'user_free_unconfigured', plan: 'free' });
    const originalSiteUrl = process.env.CONVEX_SITE_URL;
    const originalSecret = process.env.CONVEX_SERVER_SHARED_SECRET;
    delete process.env.CONVEX_SITE_URL;
    delete process.env.CONVEX_SERVER_SHARED_SECRET;
    try {
      const res = await handler(new Request('https://worldmonitor.app/api/market/v1/analyze-stock?symbol=AAPL', {
        headers: {
          Origin: 'https://worldmonitor.app',
          Authorization: `Bearer ${token}`,
        },
      }));
      assert.equal(res.status, 503);
      assert.equal(
        res.headers.get('X-Billing-Verification'),
        'entitlement_verification_unavailable',
      );
    } finally {
      if (originalSiteUrl === undefined) delete process.env.CONVEX_SITE_URL;
      else process.env.CONVEX_SITE_URL = originalSiteUrl;
      if (originalSecret === undefined) delete process.env.CONVEX_SERVER_SHARED_SECRET;
      else process.env.CONVEX_SERVER_SHARED_SECRET = originalSecret;
    }
  });

  it('rejects invalid/expired bearer token on premium endpoint → 401', async () => {
    const token = await signToken({ sub: 'user_bad', plan: 'pro' }, { key: wrongPrivateKey });
    const res = await handler(new Request('https://worldmonitor.app/api/market/v1/analyze-stock?symbol=AAPL', {
      headers: {
        Origin: 'https://worldmonitor.app',
        Authorization: `Bearer ${token}`,
      },
    }));
    // Invalid bearer → no session → forceKey true → 401 (missing API key)
    assert.equal(res.status, 401);
  });

  it('public routes accept the anonymous browser session token', async () => {
    const res = await handler(new Request('https://worldmonitor.app/api/market/v1/list-market-quotes?symbols=AAPL', {
      headers: { Origin: 'https://worldmonitor.app', 'X-WorldMonitor-Key': SESSION_TOKEN },
    }));
    assert.equal(res.status, 200);
  });

  it('public routes WITHOUT a session token are rejected (#3541 — header-only trust is gone)', async () => {
    const res = await handler(new Request('https://worldmonitor.app/api/market/v1/list-market-quotes?symbols=AAPL', {
      headers: { Origin: 'https://worldmonitor.app' },
    }));
    assert.equal(res.status, 401);
  });

  it('rejects free bearer token on resilience premium endpoints → 403', async () => {
    const token = await signToken({ sub: 'user_free', plan: 'free' });

    const scoreRes = await handler(new Request('https://worldmonitor.app/api/resilience/v1/get-resilience-score?countryCode=US', {
      headers: {
        Origin: 'https://worldmonitor.app',
        Authorization: `Bearer ${token}`,
      },
    }));
    assert.equal(scoreRes.status, 403);

    const rankingRes = await handler(new Request('https://worldmonitor.app/api/resilience/v1/get-resilience-ranking', {
      headers: {
        Origin: 'https://worldmonitor.app',
        Authorization: `Bearer ${token}`,
      },
    }));
    assert.equal(rankingRes.status, 403);
  });

  it('rejects invalid bearer token on resilience premium endpoints → 401', async () => {
    const token = await signToken({ sub: 'user_bad', plan: 'pro' }, { key: wrongPrivateKey });

    const scoreRes = await handler(new Request('https://worldmonitor.app/api/resilience/v1/get-resilience-score?countryCode=US', {
      headers: {
        Origin: 'https://worldmonitor.app',
        Authorization: `Bearer ${token}`,
      },
    }));
    assert.equal(scoreRes.status, 401);

    const rankingRes = await handler(new Request('https://worldmonitor.app/api/resilience/v1/get-resilience-ranking', {
      headers: {
        Origin: 'https://worldmonitor.app',
        Authorization: `Bearer ${token}`,
      },
    }));
    assert.equal(rankingRes.status, 401);
  });

  it('accepts valid Pro bearer token on resilience premium endpoints → 200', async () => {
    const token = await signToken({ sub: 'user_pro', plan: 'pro' });

    const scoreRes = await handler(new Request('https://worldmonitor.app/api/resilience/v1/get-resilience-score?countryCode=US', {
      headers: {
        Origin: 'https://worldmonitor.app',
        Authorization: `Bearer ${token}`,
      },
    }));
    assert.equal(scoreRes.status, 200);

    const rankingRes = await handler(new Request('https://worldmonitor.app/api/resilience/v1/get-resilience-ranking', {
      headers: {
        Origin: 'https://worldmonitor.app',
        Authorization: `Bearer ${token}`,
      },
    }));
    assert.equal(rankingRes.status, 200);
  });

  it('rewrites spoofed x-user-id from a verified legacy bearer before reaching handlers', async () => {
    const token = await signToken({ sub: 'user_pro', plan: 'pro' });
    const headerEchoHandler = createDomainGateway([
      {
        method: 'GET',
        path: '/api/resilience/v1/get-resilience-score',
        handler: async (request) => new Response(JSON.stringify({
          userId: request.headers.get('x-user-id'),
        }), { status: 200 }),
      },
    ]);

    const res = await headerEchoHandler(new Request('https://worldmonitor.app/api/resilience/v1/get-resilience-score?countryCode=US', {
      headers: {
        Origin: 'https://worldmonitor.app',
        Authorization: `Bearer ${token}`,
        'x-user-id': 'attacker-controlled-user',
      },
    }));

    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { userId: 'user_pro' });
  });

  it('forwards POST body alongside trusted x-user-id on the legacy bearer path', async () => {
    // The gateway rebuilds the Request to inject the trusted x-user-id
    // header on the bearer path (`withAuthenticatedUserId`). The rebuild
    // must use `new Request(originalRequest, { headers })` (WHATWG input-
    // clone semantics) rather than `new Request(url, { body: req.body })`
    // — the latter would either require `duplex: 'half'` under undici or
    // hand the handler a stream already locked by the auth path.
    // This test pins both the body integrity AND the trusted userId
    // override on the same request, so a regression to the broken pattern
    // surfaces immediately on POST bearer auth.
    const token = await signToken({ sub: 'user_pro', plan: 'pro' });
    const echoHandler = createDomainGateway([
      {
        method: 'POST',
        path: '/api/intelligence/v1/list-market-implications',
        handler: async (request) => {
          const body = await request.json();
          return new Response(JSON.stringify({
            userId: request.headers.get('x-user-id'),
            body,
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        },
      },
    ]);

    const payload = { situation: 'test', evidence: ['a', 'b', 'c'], count: 42 };
    const res = await echoHandler(new Request('https://worldmonitor.app/api/intelligence/v1/list-market-implications', {
      method: 'POST',
      headers: {
        Origin: 'https://worldmonitor.app',
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'x-user-id': 'attacker-controlled-user',
      },
      body: JSON.stringify(payload),
    }));

    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { userId: 'user_pro', body: payload });
  });
});

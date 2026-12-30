/**
 * Asserts the Axiom telemetry payload emitted by createDomainGateway() —
 * specifically the four fields the round-1 Codex review flagged:
 *
 *   - domain (must be 'shipping' for /api/v2/shipping/* routes, not 'v2')
 *   - customer_id (must be populated on legacy premium bearer-token success)
 *   - auth_kind (must reflect the resolved identity, not stay 'anon')
 *   - tier (recorded when entitlement-gated routes succeed; covered indirectly
 *     by the legacy bearer success case via the Dodo `tier` branch)
 *
 * Strategy: enable telemetry (USAGE_TELEMETRY=1 + AXIOM_API_TOKEN=fake), stub
 * globalThis.fetch to intercept the Axiom ingest POST, and pass a real ctx
 * whose waitUntil collects the in-flight Promises so we can await them after
 * the gateway returns.
 */

import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { afterEach, before, after, describe, it } from 'node:test';
import { generateKeyPair, exportJWK, SignJWT } from 'jose';

import { createDomainGateway, type GatewayCtx } from '../server/gateway.ts';
import { deriveCountry } from '../server/_shared/usage.ts';
import { issueSessionToken } from '../api/_session.js';
import { createRedisFetch } from './helpers/fake-upstash-redis.mts';

// Canonical `wm_` + 40 lowercase hex — the only shape generateKey()
// (src/services/api-keys.ts) mints, and since #5379 validateUserApiKey rejects
// anything else before hashing. The Convex mocks match on URL, not on the key
// or its hash, so the exact values are arbitrary as long as they are shaped
// like a real key.
const TELEMETRY_FREE_USER_KEY = `wm_${'d'.repeat(40)}`;
const TELEMETRY_ACTIVE_USER_KEY = `wm_${'e'.repeat(40)}`;

// Anonymous browser access requires a wms_ session token (issue #3541).
process.env.WM_SESSION_SECRET = process.env.WM_SESSION_SECRET
  ?? 'test-secret-must-be-at-least-32-chars-long-xxx';
let SESSION_TOKEN: string;
before(async () => { SESSION_TOKEN = (await issueSessionToken()).token; });

interface CapturedEvent {
  event_type: string;
  domain: string;
  route: string;
  status: number;
  customer_id: string | null;
  auth_kind: string;
  tier: number;
  plan_key: string | null;
  country: string | null;
  ip: string | null;
  reason: string;
}

function makeRecordingCtx(): { ctx: GatewayCtx; settled: Promise<void> } {
  const pending: Promise<unknown>[] = [];
  const ctx: GatewayCtx = {
    waitUntil: (p) => { pending.push(p); },
  };
  // Quiescence loop: emitUsageEvents calls ctx.waitUntil from inside an
  // already-pending waitUntil promise, so the array grows during drain.
  // Keep awaiting until no new entries appear between iterations.
  async function settled(): Promise<void> {
    let prev = -1;
    while (pending.length !== prev) {
      prev = pending.length;
      await Promise.allSettled(pending.slice(0, prev));
    }
  }
  return {
    ctx,
    get settled() { return settled(); },
  } as { ctx: GatewayCtx; settled: Promise<void> };
}

function installAxiomFetchSpy(
  originalFetch: typeof fetch,
  opts: { entitlementsResponse?: unknown; apiKeyValidationResponse?: unknown } = {},
): {
  events: CapturedEvent[];
  restore: () => void;
} {
  const events: CapturedEvent[] = [];
  process.env.UPSTASH_REDIS_REST_URL = 'https://redis.example';
  process.env.UPSTASH_REDIS_REST_TOKEN = 'token';
  const { fetchImpl: redisFetch } = createRedisFetch({});
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.startsWith(process.env.UPSTASH_REDIS_REST_URL || '')) {
      return redisFetch(input, init);
    }
    if (url.includes('api.axiom.co')) {
      const body = init?.body ? JSON.parse(init.body as string) as CapturedEvent[] : [];
      for (const ev of body) events.push(ev);
      return new Response('{}', { status: 200 });
    }
    if (url.includes('/api/internal-validate-api-key')) {
      return new Response(JSON.stringify(opts.apiKeyValidationResponse ?? null), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.includes('/api/internal-entitlements')) {
      return new Response(JSON.stringify(opts.entitlementsResponse ?? null), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return originalFetch(input as Request | string | URL, init);
  }) as typeof fetch;
  return { events, restore: () => { globalThis.fetch = originalFetch; } };
}

const ORIGINAL_FETCH = globalThis.fetch;
const ORIGINAL_USAGE_FLAG = process.env.USAGE_TELEMETRY;
const ORIGINAL_AXIOM_TOKEN = process.env.AXIOM_API_TOKEN;
const ORIGINAL_VALID_KEYS = process.env.WORLDMONITOR_VALID_KEYS;
const ORIGINAL_CONVEX_SITE_URL = process.env.CONVEX_SITE_URL;
const ORIGINAL_CONVEX_SHARED_SECRET = process.env.CONVEX_SERVER_SHARED_SECRET;
const ORIGINAL_REDIS_URL = process.env.UPSTASH_REDIS_REST_URL;
const ORIGINAL_REDIS_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN;
const ORIGINAL_CF_EDGE_PROOF_SECRET = process.env.CF_EDGE_PROOF_SECRET;
const ORIGINAL_WIDGET_AGENT_KEY = process.env.WIDGET_AGENT_KEY;

afterEach(() => {
  if (ORIGINAL_WIDGET_AGENT_KEY == null) delete process.env.WIDGET_AGENT_KEY;
  else process.env.WIDGET_AGENT_KEY = ORIGINAL_WIDGET_AGENT_KEY;
  globalThis.fetch = ORIGINAL_FETCH;
  if (ORIGINAL_USAGE_FLAG == null) delete process.env.USAGE_TELEMETRY;
  else process.env.USAGE_TELEMETRY = ORIGINAL_USAGE_FLAG;
  if (ORIGINAL_AXIOM_TOKEN == null) delete process.env.AXIOM_API_TOKEN;
  else process.env.AXIOM_API_TOKEN = ORIGINAL_AXIOM_TOKEN;
  if (ORIGINAL_VALID_KEYS == null) delete process.env.WORLDMONITOR_VALID_KEYS;
  else process.env.WORLDMONITOR_VALID_KEYS = ORIGINAL_VALID_KEYS;
  if (ORIGINAL_CONVEX_SITE_URL == null) delete process.env.CONVEX_SITE_URL;
  else process.env.CONVEX_SITE_URL = ORIGINAL_CONVEX_SITE_URL;
  if (ORIGINAL_CONVEX_SHARED_SECRET == null) delete process.env.CONVEX_SERVER_SHARED_SECRET;
  else process.env.CONVEX_SERVER_SHARED_SECRET = ORIGINAL_CONVEX_SHARED_SECRET;
  if (ORIGINAL_REDIS_URL == null) delete process.env.UPSTASH_REDIS_REST_URL;
  else process.env.UPSTASH_REDIS_REST_URL = ORIGINAL_REDIS_URL;
  if (ORIGINAL_REDIS_TOKEN == null) delete process.env.UPSTASH_REDIS_REST_TOKEN;
  else process.env.UPSTASH_REDIS_REST_TOKEN = ORIGINAL_REDIS_TOKEN;
  if (ORIGINAL_CF_EDGE_PROOF_SECRET == null) delete process.env.CF_EDGE_PROOF_SECRET;
  else process.env.CF_EDGE_PROOF_SECRET = ORIGINAL_CF_EDGE_PROOF_SECRET;
});

it('limits Axiom recovery to one real batch per cooldown and resumes on success', async t => {
  // Isolate the sliding window from events sent in other tests.
  const usage = await import(`../server/_shared/usage.ts?breaker=${Date.now()}`) as typeof import('../server/_shared/usage.ts');
  process.env.USAGE_TELEMETRY = '1';
  process.env.AXIOM_API_TOKEN = 'test-token';
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const windowMs = 5 * 60_000;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const event = usage.buildUpstreamEvent({
    requestId: 'test', customerId: null, route: '/mcp', tier: 0, provider: 'test',
    operation: 'read', host: 'example.org', status: 200, durationMs: 1,
    requestBytes: 0, responseBytes: 0, cacheStatus: 'miss',
  });
  const send = () => usage.sendToAxiom([event]);
  const probe = Promise.withResolvers<Response>();
  const stalled = Promise.withResolvers<Response>();
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    if (calls === 21) return probe.promise;
    if (calls === 22) return stalled.promise;
    return new Response(null, { status: calls <= 2 ? 503 : 200 });
  };
  for (let i = 0; i < 20; i++) await send();
  assert.equal(usage.getTelemetryHealth(), 'degraded');
  now += windowMs - 1;
  await send();
  assert.equal(calls, 20);
  now++;
  const pending = [send(), send(), send()];
  assert.equal(calls, 21, 'only the first arrival tests delivery');
  probe.resolve(new Response(null, { status: 503 }));
  await Promise.all(pending);
  now += windowMs - 1;
  await send();
  assert.equal(calls, 21, 'failed probe restarts the cooldown');
  assert.equal(usage.getTelemetryHealth(), 'degraded');
  now++;
  const timed = send();
  t.mock.timers.tick(1_500);
  await new Promise<void>(resolve => setImmediate(resolve));
  stalled.resolve(new Response(null, { status: 200 }));
  await timed;
  assert.equal(usage.getTelemetryHealth(), 'degraded', 'a late success must not close the breaker');
  now += windowMs;
  await send();
  assert.equal(usage.getTelemetryHealth(), 'ok');
  await send();
  assert.equal(calls, 24);
});

it('preserves five-minute failure ratio across high volume and bucket compaction', async t => {
  const usage = await import(`../server/_shared/usage.ts?breaker-buckets=${Date.now()}`) as typeof import('../server/_shared/usage.ts');
  process.env.USAGE_TELEMETRY = '1';
  process.env.AXIOM_API_TOKEN = 'test-token';
  let now = 1_800_000_000_000;
  t.mock.method(Date, 'now', () => now);
  const windowMs = 5 * 60_000;
  const event = usage.buildUpstreamEvent({
    requestId: 'test', customerId: null, route: '/mcp', tier: 0, provider: 'test',
    operation: 'read', host: 'example.org', status: 200, durationMs: 1,
    requestBytes: 0, responseBytes: 0, cacheStatus: 'miss',
  });
  let status = 200;
  globalThis.fetch = async () => new Response(null, { status });

  // 2,500 successes + 100 failures (~3.85% < 5%) within the same 5-minute window must stay closed.
  for (let i = 0; i < 2500; i++) {
    await usage.sendToAxiom([event]);
  }
  status = 503;
  for (let i = 0; i < 100; i++) {
    await usage.sendToAxiom([event]);
  }
  assert.equal(usage.getTelemetryHealth(), 'ok');

  // Spread deliveries across 70 distinct seconds, then advance past the 5-minute window
  // so old buckets expire and trigger array compaction without skewing future ratios.
  status = 200;
  for (let s = 0; s < 70; s++) {
    now += 1000;
    await usage.sendToAxiom([event]);
  }
  now += windowMs + 2000;

  // Fresh window: 18 successes + 2 failures = 10% (> 5% with 20 samples) must trip.
  status = 200;
  for (let i = 0; i < 18; i++) await usage.sendToAxiom([event]);
  status = 503;
  await usage.sendToAxiom([event]);
  assert.equal(usage.getTelemetryHealth(), 'ok');
  await usage.sendToAxiom([event]);
  assert.equal(usage.getTelemetryHealth(), 'degraded');
});

describe('gateway telemetry payload — widget credential', () => {
  it('omits the validated relay credential from the Axiom payload', async () => {
    const secret = 'synthetic-widget-relay-secret';
    process.env.WIDGET_AGENT_KEY = secret;
    process.env.USAGE_TELEMETRY = '1';
    process.env.AXIOM_API_TOKEN = 'test-token';
    const spy = installAxiomFetchSpy(ORIGINAL_FETCH);
    const handler = createDomainGateway([]);
    const recorder = makeRecordingCtx();
    await handler(new Request('https://worldmonitor.app/api/market/v1/list-market-quotes', {
      headers: { Origin: 'https://worldmonitor.app', 'x-widget-key': secret },
    }), recorder.ctx);
    await recorder.settled;
    assert.equal(spy.events.length, 1);
    assert.equal(spy.events[0]!.auth_kind, 'widget_key');
    assert.equal(spy.events[0]!.customer_id, 'widget');
    assert.ok(!JSON.stringify(spy.events).includes(secret));
  });
});

describe('gateway telemetry payload — domain extraction', () => {
  it("emits domain='shipping' for /api/v2/shipping/* routes (not 'v2')", async () => {
    process.env.USAGE_TELEMETRY = '1';
    process.env.AXIOM_API_TOKEN = 'test-token';
    const spy = installAxiomFetchSpy(ORIGINAL_FETCH);

    const handler = createDomainGateway([
      {
        method: 'GET',
        path: '/api/v2/shipping/route-intelligence',
        handler: async () => new Response('{"ok":true}', { status: 200 }),
      },
    ]);

    const recorder = makeRecordingCtx();
    const res = await handler(
      new Request('https://worldmonitor.app/api/v2/shipping/route-intelligence', {
        headers: { Origin: 'https://worldmonitor.app' },
      }),
      recorder.ctx,
    );
    // Anonymous → 401 (premium path, missing API key + no bearer)
    assert.equal(res.status, 401);

    await recorder.settled;
    spy.restore();

    assert.equal(spy.events.length, 1, 'expected exactly one telemetry event');
    const ev = spy.events[0]!;
    assert.equal(ev.domain, 'shipping', `domain should strip leading vN segment, got '${ev.domain}'`);
    assert.equal(ev.route, '/api/v2/shipping/route-intelligence');
    assert.equal(ev.auth_kind, 'anon');
    assert.equal(ev.customer_id, null);
    assert.equal(ev.tier, 0);
  });

  it("emits domain='market' for the standard /api/<domain>/v1/<rpc> layout", async () => {
    process.env.USAGE_TELEMETRY = '1';
    process.env.AXIOM_API_TOKEN = 'test-token';
    const spy = installAxiomFetchSpy(ORIGINAL_FETCH);

    const handler = createDomainGateway([
      {
        method: 'GET',
        path: '/api/market/v1/list-market-quotes',
        handler: async () => new Response('{"ok":true}', { status: 200 }),
      },
    ]);

    const recorder = makeRecordingCtx();
    const res = await handler(
      new Request('https://worldmonitor.app/api/market/v1/list-market-quotes?symbols=AAPL', {
        headers: { Origin: 'https://worldmonitor.app', 'X-WorldMonitor-Key': SESSION_TOKEN },
      }),
      recorder.ctx,
    );
    assert.equal(res.status, 200);

    await recorder.settled;
    spy.restore();

    assert.equal(spy.events.length, 1);
    assert.equal(spy.events[0]!.domain, 'market');
  });

  it("PR #3557 round-3: anonymous wms_ token telemetry is anon, NOT enterprise_api_key", async () => {
    // Regression: an earlier revision set usage.enterpriseApiKey for any valid
    // wmKey not starting with 'wm_'. Since 'wms_' doesn't startsWith 'wm_',
    // anonymous session tokens were misattributed as enterprise traffic with
    // customer_id='enterprise-unmapped'. Lock the contract: kind:'session'
    // tokens emit auth_kind:'anon'.
    process.env.USAGE_TELEMETRY = '1';
    process.env.AXIOM_API_TOKEN = 'test-token';
    const spy = installAxiomFetchSpy(ORIGINAL_FETCH);

    const handler = createDomainGateway([
      {
        method: 'GET',
        path: '/api/market/v1/list-market-quotes',
        handler: async () => new Response('{"ok":true}', { status: 200 }),
      },
    ]);

    const recorder = makeRecordingCtx();
    const res = await handler(
      new Request('https://worldmonitor.app/api/market/v1/list-market-quotes?symbols=AAPL', {
        headers: { Origin: 'https://worldmonitor.app', 'X-WorldMonitor-Key': SESSION_TOKEN },
      }),
      recorder.ctx,
    );
    assert.equal(res.status, 200);

    await recorder.settled;
    spy.restore();

    assert.equal(spy.events.length, 1);
    const ev = spy.events[0]!;
    assert.equal(ev.auth_kind, 'anon', `wms_ tokens must telemeter as anon, got '${ev.auth_kind}'`);
    assert.notEqual(ev.customer_id, 'enterprise-unmapped');
  });

  it("invalid REST jmespath projection emits reason='malformed_request'", async () => {
    process.env.USAGE_TELEMETRY = '1';
    process.env.AXIOM_API_TOKEN = 'test-token';
    const spy = installAxiomFetchSpy(ORIGINAL_FETCH);

    const handler = createDomainGateway([
      {
        method: 'GET',
        path: '/api/market/v1/list-market-quotes',
        handler: async () => new Response('{"ok":true}', {
          status: 200,
          headers: { 'Content-Type': 'application/json; charset=utf-8' },
        }),
      },
    ]);

    const recorder = makeRecordingCtx();
    const res = await handler(
      new Request('https://worldmonitor.app/api/market/v1/list-market-quotes?symbols=AAPL&jmespath=a[[[', {
        headers: { Origin: 'https://worldmonitor.app', 'X-WorldMonitor-Key': SESSION_TOKEN },
      }),
      recorder.ctx,
    );
    assert.equal(res.status, 400);
    assert.match(await res.text(), /"invalid_expression:/);

    await recorder.settled;
    spy.restore();

    assert.equal(spy.events.length, 1);
    const ev = spy.events[0]!;
    assert.equal(ev.status, 400);
    assert.equal(ev.reason, 'malformed_request');
    assert.equal(ev.domain, 'market');
  });
});

describe('gateway telemetry payload — trusted client attribution (#5228)', () => {
  it('records Cloudflare client IP and country only when the edge proof is valid', async () => {
    process.env.USAGE_TELEMETRY = '1';
    process.env.AXIOM_API_TOKEN = 'test-token';
    process.env.CF_EDGE_PROOF_SECRET = 'edge-secret-xyz';
    const spy = installAxiomFetchSpy(ORIGINAL_FETCH);

    const handler = createDomainGateway([
      {
        method: 'GET',
        path: '/api/market/v1/list-market-quotes',
        handler: async () => new Response('{"ok":true}', { status: 200 }),
      },
    ]);
    const recorder = makeRecordingCtx();
    const response = await handler(
      new Request('https://worldmonitor.app/api/market/v1/list-market-quotes?symbols=AAPL', {
        headers: {
          Origin: 'https://worldmonitor.app',
          'X-WorldMonitor-Key': SESSION_TOKEN,
          'cf-connecting-ip': '203.0.113.7',
          'cf-ipcountry': 'FR',
          'x-real-ip': '192.0.2.5',
          'x-vercel-ip-country': 'ZA',
          'x-wm-edge-proof': 'edge-secret-xyz',
        },
      }),
      recorder.ctx,
    );
    assert.equal(response.status, 200);
    await recorder.settled;
    spy.restore();

    assert.equal(spy.events.length, 1);
    assert.equal(spy.events[0]!.ip, '203.0.113.7');
    assert.equal(spy.events[0]!.country, 'FR');
  });

  it('rejects forged Cloudflare client attribution without the edge proof', async () => {
    process.env.USAGE_TELEMETRY = '1';
    process.env.AXIOM_API_TOKEN = 'test-token';
    process.env.CF_EDGE_PROOF_SECRET = 'edge-secret-xyz';
    const spy = installAxiomFetchSpy(ORIGINAL_FETCH);

    const handler = createDomainGateway([
      {
        method: 'GET',
        path: '/api/market/v1/list-market-quotes',
        handler: async () => new Response('{"ok":true}', { status: 200 }),
      },
    ]);
    const recorder = makeRecordingCtx();
    const response = await handler(
      new Request('https://worldmonitor.app/api/market/v1/list-market-quotes?symbols=AAPL', {
        headers: {
          Origin: 'https://worldmonitor.app',
          'X-WorldMonitor-Key': SESSION_TOKEN,
          'cf-connecting-ip': '203.0.113.7',
          'cf-ipcountry': 'FR',
          'x-real-ip': '192.0.2.5',
          'x-vercel-ip-country': 'ZA',
        },
      }),
      recorder.ctx,
    );
    // IP-scoped endpoint budgets fail closed on unproven cf-connecting-ip
    // rather than admitting the request into a shared PoP bucket (#8402).
    assert.equal(response.status, 403);
    assert.equal(response.headers.get('X-RateLimit-Mode'), 'edge-proof');
    await recorder.settled;
    spy.restore();

    // Gateway telemetry may still observe the 403; never credit the forged CF IP.
    for (const event of spy.events) {
      assert.notEqual(event.ip, '203.0.113.7');
      assert.equal(event.ip, '192.0.2.5');
      assert.equal(event.country, 'ZA');
    }
  });

  it('never falls back to an unproven Cloudflare country header', () => {
    process.env.CF_EDGE_PROOF_SECRET = 'edge-secret-xyz';
    const request = new Request('https://worldmonitor.app/api/market/v1/list-market-quotes', {
      headers: { 'cf-ipcountry': 'FR' },
    });

    assert.equal(deriveCountry(request), null);
  });

  it('falls back from Cloudflare’s T1 pseudo-country to Vercel geography', () => {
    process.env.CF_EDGE_PROOF_SECRET = 'edge-secret-xyz';
    const request = new Request('https://worldmonitor.app/api/market/v1/list-market-quotes', {
      headers: {
        'cf-ipcountry': 'T1',
        'x-vercel-ip-country': 'ZA',
        'x-wm-edge-proof': 'edge-secret-xyz',
      },
    });

    assert.equal(deriveCountry(request), 'ZA');
  });
});

describe('gateway telemetry payload — bearer identity propagation', () => {
  let privateKey: CryptoKey;
  let jwksServer: Server;
  let jwksPort: number;

  before(async () => {
    const { publicKey, privateKey: pk } = await generateKeyPair('RS256');
    privateKey = pk;

    const publicJwk = await exportJWK(publicKey);
    publicJwk.kid = 'telemetry-key-1';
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
    await new Promise<void>((resolve) => jwksServer.listen(0, '127.0.0.1', () => resolve()));
    const addr = jwksServer.address();
    jwksPort = typeof addr === 'object' && addr ? addr.port : 0;
    process.env.CLERK_JWT_ISSUER_DOMAIN = `http://127.0.0.1:${jwksPort}`;
  });

  after(async () => {
    jwksServer?.close();
    delete process.env.CLERK_JWT_ISSUER_DOMAIN;
  });

  function signToken(claims: Record<string, unknown>) {
    return new SignJWT(claims)
      .setProtectedHeader({ alg: 'RS256', kid: 'telemetry-key-1' })
      .setIssuer(`http://127.0.0.1:${jwksPort}`)
      .setAudience('convex')
      .setSubject(claims.sub as string ?? 'user_test')
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(privateKey);
  }

  it('records customer_id from a successful legacy premium bearer call', async () => {
    process.env.USAGE_TELEMETRY = '1';
    process.env.AXIOM_API_TOKEN = 'test-token';
    const spy = installAxiomFetchSpy(ORIGINAL_FETCH);

    const handler = createDomainGateway([
      {
        method: 'GET',
        path: '/api/resilience/v1/get-resilience-score',
        handler: async () => new Response('{"ok":true}', { status: 200 }),
      },
    ]);

    const token = await signToken({ sub: 'user_pro', plan: 'pro' });
    const recorder = makeRecordingCtx();
    const res = await handler(
      new Request('https://worldmonitor.app/api/resilience/v1/get-resilience-score?countryCode=US', {
        headers: {
          Origin: 'https://worldmonitor.app',
          Authorization: `Bearer ${token}`,
        },
      }),
      recorder.ctx,
    );
    assert.equal(res.status, 200);

    await recorder.settled;
    spy.restore();

    assert.equal(spy.events.length, 1, 'expected exactly one telemetry event');
    const ev = spy.events[0]!;
    // The whole point of fix #2: pre-fix this would have been null/anon.
    assert.equal(ev.customer_id, 'user_pro', 'customer_id should be the bearer subject');
    assert.equal(ev.auth_kind, 'clerk_jwt');
    assert.equal(ev.domain, 'resilience');
    assert.equal(ev.status, 200);
  });

  it("records tier=2 for an entitlement-gated success (the path the round-1 P2 fix targets)", async () => {
    // /api/market/v1/analyze-stock requires tier 2 in ENDPOINT_ENTITLEMENTS.
    // Pre-fix: usage.tier stayed null → emitted as 0. Post-fix: gateway re-reads
    // entitlements after checkEntitlement allows the request, so tier=2 lands on
    // the wire. We exercise this by stubbing the Convex entitlements fallback —
    // Redis returns null without UPSTASH env, then getEntitlements falls through
    // to the Convex HTTP path which we intercept via the same fetch spy.
    process.env.USAGE_TELEMETRY = '1';
    process.env.AXIOM_API_TOKEN = 'test-token';
    process.env.CONVEX_SITE_URL = 'https://convex.test';
    process.env.CONVEX_SERVER_SHARED_SECRET = 'test-shared-secret';

    const fakeEntitlements = {
      planKey: 'api_starter',
      features: {
        tier: 2,
        apiAccess: true,
        apiRateLimit: 1000,
        maxDashboards: 10,
        prioritySupport: false,
        exportFormats: ['json'],
      },
      validUntil: Date.now() + 60_000,
    };
    const spy = installAxiomFetchSpy(ORIGINAL_FETCH, { entitlementsResponse: fakeEntitlements });

    const handler = createDomainGateway([
      {
        method: 'GET',
        path: '/api/market/v1/analyze-stock',
        handler: async () => new Response('{"ok":true}', { status: 200 }),
      },
    ]);

    // plan: 'api' so the legacy bearer-role short-circuit (`session.role === 'pro'`)
    // does NOT fire — we want the entitlement-check path that populates usage.tier.
    const token = await signToken({ sub: 'user_api', plan: 'api' });
    const recorder = makeRecordingCtx();
    const res = await handler(
      new Request('https://worldmonitor.app/api/market/v1/analyze-stock?symbol=AAPL', {
        headers: {
          Origin: 'https://worldmonitor.app',
          Authorization: `Bearer ${token}`,
        },
      }),
      recorder.ctx,
    );
    assert.equal(res.status, 200, 'entitlement-gated request with sufficient tier should succeed');

    await recorder.settled;
    spy.restore();
    delete process.env.CONVEX_SITE_URL;
    delete process.env.CONVEX_SERVER_SHARED_SECRET;

    assert.equal(spy.events.length, 1);
    const ev = spy.events[0]!;
    assert.equal(ev.tier, 2, `tier should reflect resolved entitlement, got ${ev.tier}`);
    assert.equal(ev.customer_id, 'user_api');
    assert.equal(ev.auth_kind, 'clerk_jwt');
    assert.equal(ev.domain, 'market');
    assert.equal(ev.route, '/api/market/v1/analyze-stock');
  });

  it('records plan_key for user API-key requests rejected by entitlement gate', async () => {
    process.env.USAGE_TELEMETRY = '1';
    process.env.AXIOM_API_TOKEN = 'test-token';
    process.env.CONVEX_SITE_URL = 'https://convex.test';
    process.env.CONVEX_SERVER_SHARED_SECRET = 'test-shared-secret';

    const freeEntitlements = {
      planKey: 'free',
      features: {
        tier: 0,
        apiAccess: false,
        apiRateLimit: 0,
        maxDashboards: 3,
        prioritySupport: false,
        exportFormats: ['csv'],
        mcpAccess: false,
      },
      validUntil: Date.now() + 60_000,
    };
    const spy = installAxiomFetchSpy(ORIGINAL_FETCH, {
      apiKeyValidationResponse: { id: 'key_free', userId: 'user_free_api_key', name: 'Free key', keyKind: 'api' },
      entitlementsResponse: freeEntitlements,
    });

    const handler = createDomainGateway([
      {
        method: 'GET',
        path: '/api/market/v1/analyze-stock',
        handler: async () => new Response('{"ok":true}', { status: 200 }),
      },
    ]);

    const recorder = makeRecordingCtx();
    const res = await handler(
      new Request('https://worldmonitor.app/api/market/v1/analyze-stock?symbol=AAPL', {
        headers: {
          Origin: 'https://worldmonitor.app',
          'X-Api-Key': TELEMETRY_FREE_USER_KEY,
        },
      }),
      recorder.ctx,
    );
    assert.equal(res.status, 403, 'free user API key should fail the tier-gated endpoint');

    await recorder.settled;
    spy.restore();

    assert.equal(spy.events.length, 1);
    const ev = spy.events[0]!;
    assert.equal(ev.auth_kind, 'user_api_key');
    assert.equal(ev.customer_id, 'user_free_api_key');
    assert.equal(ev.tier, 0);
    assert.equal(ev.plan_key, 'free');
    assert.equal(ev.reason, 'tier_403');
  });

  it('records plan_key on a SERVED (200) user API-key request on a non-tier-gated route (#4613)', async () => {
    // #4613: the served keyed path attributes plan_key via the #3199 per-account
    // rate-limit block's recordUsageEntitlement — a DIFFERENT call site than the
    // tier-gate rejection path (asserted above) or the clerk_jwt success path.
    // Without this guard, a regression there emits plan_key=null on the paid API
    // surface, silently breaking the per-plan usage / limit-abuse audit (#4572).
    process.env.USAGE_TELEMETRY = '1';
    process.env.AXIOM_API_TOKEN = 'test-token';
    process.env.CONVEX_SITE_URL = 'https://convex.test';
    process.env.CONVEX_SERVER_SHARED_SECRET = 'test-shared-secret';

    const starterEntitlements = {
      planKey: 'api_starter',
      features: {
        tier: 2,
        apiAccess: true,
        apiRateLimit: 1000,
        maxDashboards: 25,
        prioritySupport: false,
        exportFormats: ['csv'],
        mcpAccess: true,
      },
      validUntil: Date.now() + 60_000,
    };
    const spy = installAxiomFetchSpy(ORIGINAL_FETCH, {
      apiKeyValidationResponse: { id: 'key_active', userId: 'user_active_api_key', name: 'Active key', keyKind: 'api' },
      entitlementsResponse: starterEntitlements,
    });

    // list-cyber-threats: a plain keyed RPC — not tier-gated, not premium, not
    // public-no-auth — so the served path runs through the per-account block
    // where user-key plan_key attribution happens.
    const handler = createDomainGateway([
      {
        method: 'GET',
        path: '/api/cyber/v1/list-cyber-threats',
        handler: async () => new Response('{"ok":true}', { status: 200 }),
      },
    ]);

    const recorder = makeRecordingCtx();
    const res = await handler(
      new Request('https://worldmonitor.app/api/cyber/v1/list-cyber-threats', {
        headers: {
          Origin: 'https://worldmonitor.app',
          'X-Api-Key': TELEMETRY_ACTIVE_USER_KEY,
        },
      }),
      recorder.ctx,
    );
    assert.equal(res.status, 200, 'active user API key should be served on a non-tier-gated route');

    await recorder.settled;
    spy.restore();

    assert.equal(spy.events.length, 1);
    const ev = spy.events[0]!;
    assert.equal(ev.auth_kind, 'user_api_key');
    assert.equal(ev.customer_id, 'user_active_api_key');
    assert.equal(ev.tier, 2);
    assert.equal(ev.plan_key, 'api_starter', 'served user-key request must attribute plan_key (#4613)');
    assert.equal(ev.reason, 'ok');
  });

  it('still emits with auth_kind=anon when the bearer is invalid', async () => {
    process.env.USAGE_TELEMETRY = '1';
    process.env.AXIOM_API_TOKEN = 'test-token';
    const spy = installAxiomFetchSpy(ORIGINAL_FETCH);

    const handler = createDomainGateway([
      {
        method: 'GET',
        path: '/api/resilience/v1/get-resilience-score',
        handler: async () => new Response('{"ok":true}', { status: 200 }),
      },
    ]);

    const recorder = makeRecordingCtx();
    const res = await handler(
      new Request('https://worldmonitor.app/api/resilience/v1/get-resilience-score?countryCode=US', {
        headers: {
          Origin: 'https://worldmonitor.app',
          Authorization: 'Bearer not-a-real-token',
        },
      }),
      recorder.ctx,
    );
    assert.equal(res.status, 401);

    await recorder.settled;
    spy.restore();

    assert.equal(spy.events.length, 1);
    const ev = spy.events[0]!;
    assert.equal(ev.auth_kind, 'anon');
    assert.equal(ev.customer_id, null);
  });
});

describe('gateway telemetry payload — ctx-optional safety', () => {
  it('handler(req) without ctx still resolves cleanly even with telemetry on', async () => {
    process.env.USAGE_TELEMETRY = '1';
    process.env.AXIOM_API_TOKEN = 'test-token';
    const spy = installAxiomFetchSpy(ORIGINAL_FETCH);

    const handler = createDomainGateway([
      {
        method: 'GET',
        path: '/api/market/v1/list-market-quotes',
        handler: async () => new Response('{"ok":true}', { status: 200 }),
      },
    ]);

    const res = await handler(
      new Request('https://worldmonitor.app/api/market/v1/list-market-quotes?symbols=AAPL', {
        headers: { Origin: 'https://worldmonitor.app', 'X-WorldMonitor-Key': SESSION_TOKEN },
      }),
    );
    assert.equal(res.status, 200);
    spy.restore();
    // No ctx → emit short-circuits → no events delivered. The point is that
    // the handler does not throw "Cannot read properties of undefined".
    assert.equal(spy.events.length, 0);
  });
});

describe('gateway telemetry payload — unmatched route reason labels', () => {
  // Phantom-route operability: a route like /api/trade/v1/list-tariffs that
  // doesn't exist must emit reason='unknown_route' so an Axiom filter
  // (where reason == 'unknown_route') instantly separates scraper / stale-
  // client noise from real handler errors. Same idea for 405s — a known path
  // hit with the wrong method must emit reason='method_not_allowed' so it
  // doesn't get conflated with auth_401 or rate_limit_429.
  //
  // Without these assertions, regressing both back to reason='ok' is a
  // silent telemetry-only change that CI would not catch.

  it("unknown path → status=404 + reason='unknown_route'", async () => {
    process.env.USAGE_TELEMETRY = '1';
    process.env.AXIOM_API_TOKEN = 'test-token';
    const spy = installAxiomFetchSpy(ORIGINAL_FETCH);

    // Domain gateway is mounted with at least one route so the router has
    // a valid table — the request below targets a path that isn't in it.
    const handler = createDomainGateway([
      {
        method: 'GET',
        path: '/api/trade/v1/get-tariff-trends',
        handler: async () => new Response('{"ok":true}', { status: 200 }),
      },
    ]);

    const recorder = makeRecordingCtx();
    const res = await handler(
      new Request('https://worldmonitor.app/api/trade/v1/list-tariffs', {
        headers: { Origin: 'https://worldmonitor.app', 'X-WorldMonitor-Key': SESSION_TOKEN },
      }),
      recorder.ctx,
    );
    assert.equal(res.status, 404);

    await recorder.settled;
    spy.restore();

    assert.equal(spy.events.length, 1, 'expected exactly one telemetry event');
    const ev = spy.events[0]!;
    assert.equal(ev.status, 404);
    assert.equal(
      ev.reason,
      'unknown_route',
      `404 emit must label reason='unknown_route' (got '${ev.reason}'); regression to 'ok' would re-conflate phantom-route noise with handled traffic`,
    );
    assert.equal(ev.route, '/api/trade/v1/list-tariffs');
    assert.equal(ev.domain, 'trade');
  });

  it("known path with wrong method → status=405 + reason='method_not_allowed'", async () => {
    process.env.USAGE_TELEMETRY = '1';
    process.env.AXIOM_API_TOKEN = 'test-token';
    const spy = installAxiomFetchSpy(ORIGINAL_FETCH);

    // Register a GET-only route, then DELETE it: router responds 405 with
    // Allow: GET. POST→GET fallback only kicks in for POST, so DELETE is
    // the cleanest way to force the 405 branch.
    const handler = createDomainGateway([
      {
        method: 'GET',
        path: '/api/market/v1/list-market-quotes',
        handler: async () => new Response('{"ok":true}', { status: 200 }),
      },
    ]);

    const recorder = makeRecordingCtx();
    const res = await handler(
      new Request('https://worldmonitor.app/api/market/v1/list-market-quotes', {
        method: 'DELETE',
        headers: { Origin: 'https://worldmonitor.app', 'X-WorldMonitor-Key': SESSION_TOKEN },
      }),
      recorder.ctx,
    );
    assert.equal(res.status, 405);
    assert.match(res.headers.get('Allow') ?? '', /GET/);

    await recorder.settled;
    spy.restore();

    assert.equal(spy.events.length, 1, 'expected exactly one telemetry event');
    const ev = spy.events[0]!;
    assert.equal(ev.status, 405);
    assert.equal(
      ev.reason,
      'method_not_allowed',
      `405 emit must label reason='method_not_allowed' (got '${ev.reason}'); regression to 'ok' would hide method-mismatch traffic in healthy-emit counts`,
    );
  });
});

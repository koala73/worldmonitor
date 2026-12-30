// #12657: the REST API names the country query parameter `countryCode` on
// some routes and `country_code` on others. A caller using the other route's
// spelling must reach the handler with the country set, not get a silent
// empty 200 (snake_case routes) or a 400 (camelCase routes).
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { installRedis } from './helpers/fake-upstash-redis.mts';
import { issueSessionToken } from '../api/_session.js';
import { issueSubRequestAdmission, SUB_REQUEST_MARKER_HEADER } from '../server/_shared/sub-request-admission.ts';
import { __resetRateLimitForTest } from '../server/_shared/rate-limit.ts';

const originalFetch = globalThis.fetch;
const originalEnv = { ...process.env };

// Every method on the stub echoes the decoded countryCode back.
const echoHandler = new Proxy({}, {
  get: () => async (_ctx: unknown, req: { countryCode?: string }) => ({ echoed: req.countryCode ?? null }),
});

let session: string;

beforeEach(async () => {
  delete process.env.WORLDMONITOR_VALID_KEYS;
  process.env.WM_SESSION_SECRET = 'synthetic-country-alias-session-secret';
  session = (await issueSessionToken()).token;
  installRedis({});
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  for (const key of Object.keys(process.env)) {
    if (!(key in originalEnv)) delete process.env[key];
  }
  Object.assign(process.env, originalEnv);
});

async function gatewayFor(domain: 'scorecard' | 'intelligence') {
  const { createDomainGateway, serverOptions } = await import('../server/gateway.ts');
  if (domain === 'scorecard') {
    const { createScorecardServiceRoutes } = await import('../src/generated/server/worldmonitor/scorecard/v1/service_server.ts');
    return createDomainGateway(createScorecardServiceRoutes(echoHandler as never, serverOptions));
  }
  const { createIntelligenceServiceRoutes } = await import('../src/generated/server/worldmonitor/intelligence/v1/service_server.ts');
  return createDomainGateway(createIntelligenceServiceRoutes(echoHandler as never, serverOptions));
}

async function call(domain: 'scorecard' | 'intelligence', path: string, query: string) {
  const gateway = await gatewayFor(domain);
  const response = await gateway(new Request(`https://api.worldmonitor.app${path}?${query}`, {
    headers: { 'X-WorldMonitor-Key': session, 'x-real-ip': '192.0.2.10' },
  }));
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null, text };
}

const CAMEL_ROUTE = '/api/scorecard/v1/get-five-factor-scorecard';
const SNAKE_ROUTE = '/api/intelligence/v1/get-country-port-activity';

describe('country code query alias (#12657)', { concurrency: 1 }, () => {
  it('camelCase route still reads its documented countryCode', async () => {
    const res = await call('scorecard', CAMEL_ROUTE, 'countryCode=DE');
    assert.equal(res.status, 200, res.text);
    assert.equal(res.body.echoed, 'DE');
  });

  it('camelCase route accepts country_code', async () => {
    const res = await call('scorecard', CAMEL_ROUTE, 'country_code=DE');
    assert.equal(res.status, 200, res.text);
    assert.equal(res.body.echoed, 'DE');
  });

  it('snake_case route still reads its documented country_code', async () => {
    const res = await call('intelligence', SNAKE_ROUTE, 'country_code=DE');
    assert.equal(res.status, 200, res.text);
    assert.equal(res.body.echoed, 'DE');
  });

  it('snake_case route accepts countryCode instead of silently reading an empty code', async () => {
    const res = await call('intelligence', SNAKE_ROUTE, 'countryCode=DE');
    assert.equal(res.status, 200, res.text);
    assert.equal(res.body.echoed, 'DE');
  });

  it('HEAD accepts the other spelling, like GET', async () => {
    const gateway = await gatewayFor('scorecard');
    const response = await gateway(new Request(`https://api.worldmonitor.app${CAMEL_ROUTE}?country_code=DE`, {
      method: 'HEAD',
      headers: { 'X-WorldMonitor-Key': session, 'x-real-ip': '192.0.2.10' },
    }));
    assert.equal(response.status, 200);
  });

  it('a batch admission bound to the caller query is honoured, not charged twice', async () => {
    const redis = installRedis({});
    __resetRateLimitForTest();
    const limiterKeys: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const body = typeof init?.body === 'string' ? init.body : '';
      for (const match of body.matchAll(/"(rl:[^"]+)"/g)) limiterKeys.push(match[1]!);
      return redis.fetchImpl(input, init);
    }) as typeof fetch;
    const { createDomainGateway } = await import('../server/gateway.ts');
    let seen = '';
    const gateway = createDomainGateway([{
      method: 'GET',
      path: SNAKE_ROUTE,
      handler: async (request: Request) => {
        seen = new URL(request.url).searchParams.get('country_code') ?? '';
        return Response.json({ ok: true });
      },
    }]);
    const url = `https://api.worldmonitor.app${SNAKE_ROUTE}?countryCode=DE`;
    const headers: Record<string, string> = { 'X-WorldMonitor-Key': session, 'x-real-ip': '192.0.2.10' };
    const admission = await issueSubRequestAdmission(new Request(url, { headers }));
    assert.ok(admission);
    const response = await gateway(new Request(url, { headers: { ...headers, [SUB_REQUEST_MARKER_HEADER]: admission } }));
    await response.text();
    assert.equal(response.status, 200);
    assert.equal(seen, 'DE', 'the handler still receives the mirrored country_code');
    assert.deepEqual(limiterKeys, [], 'an admitted sub-request must not be charged by the gateway limiter again');
  });

  it('the documented spelling wins when a caller sends both', async () => {
    const camel = await call('scorecard', CAMEL_ROUTE, 'countryCode=DE&country_code=FR');
    assert.equal(camel.body.echoed, 'DE');
    const snake = await call('intelligence', SNAKE_ROUTE, 'countryCode=FR&country_code=DE');
    assert.equal(snake.body.echoed, 'DE');
  });

  it('fast-path skips cloning unrelated queries while still aliasing percent-encoded names', async () => {
    const { withCountryCodeQueryAlias } = await import('../server/gateway.ts');
    const unrelated = new Request(`https://api.worldmonitor.app${CAMEL_ROUTE}?variant=full&lang=en`);
    assert.strictEqual(withCountryCodeQueryAlias(unrelated), unrelated);

    const encoded = new Request(`https://api.worldmonitor.app${SNAKE_ROUTE}?%63ountryCode=DE`);
    const aliased = withCountryCodeQueryAlias(encoded);
    assert.notStrictEqual(aliased, encoded);
    assert.equal(new URL(aliased.url).searchParams.get('country_code'), 'DE');
  });
});

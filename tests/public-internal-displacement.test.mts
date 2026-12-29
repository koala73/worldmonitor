import assert from 'node:assert/strict';
import { after, beforeEach, describe, it } from 'node:test';
import { issueSessionToken } from '../api/_session.js';
import { createDomainGateway, serverOptions } from '../server/gateway';
import { DTM_CANONICAL_KEY, getInternalDisplacement } from '../server/worldmonitor/displacement/v1/get-internal-displacement';
import { createDisplacementServiceRoutes } from '../src/generated/server/worldmonitor/displacement/v1/service_server';
import { isPublicSharedRpcRequest } from '../src/shared/public-rpc-cache.ts';
import { createRedisFetch } from './helpers/fake-upstash-redis.mts';

const originalEnv = { ...process.env };
const originalFetch = globalThis.fetch;
const BROWSER = { Origin: 'https://www.worldmonitor.app' };
const PATH = '/api/displacement/v1/get-internal-displacement';
const URL_BASE = `https://api.worldmonitor.app${PATH}`;

const operation = (countryCode: string) => ({
  countryCode, countryName: countryCode, operation: 'Survey', reportingDate: '2026-07-31', roundNumber: 1, totalIdps: 5,
  reasons: [], regions: [{ pcode: 'SD11', name: 'Kassala', idps: 5, location: { latitude: 15.66, longitude: 35.87 } }], flows: [],
});
const FIXTURES = {
  [DTM_CANONICAL_KEY]: { _seed: { fetchedAt: 5, recordCount: 2, state: 'OK' }, data: { operations: [operation('SDN'), operation('BDI')] } },
};

const gateway = createDomainGateway(createDisplacementServiceRoutes({ getInternalDisplacement } as never, serverOptions));
const send = (query: string, headers: Record<string, string> = BROWSER) =>
  gateway(new Request(`${URL_BASE}${query}`, { headers }));

let seedReads = 0;
let redisDown = false;
function seed(fixtures: Record<string, unknown>) {
  const { fetchImpl } = createRedisFetch(fixtures);
  globalThis.fetch = async (input, init) => {
    if ((decodeURIComponent(String(input)) + String(init?.body ?? '')).includes(DTM_CANONICAL_KEY)) {
      seedReads += 1;
      if (redisDown) return new Response('', { status: 503 });
    }
    return fetchImpl(input, init);
  };
}

beforeEach(() => {
  seedReads = 0;
  redisDown = false;
  process.env.VERCEL_ENV = 'production';
  process.env.WM_SESSION_SECRET = 'synthetic-session-secret-at-least-32-characters';
  process.env.UPSTASH_REDIS_REST_URL = 'https://redis.invalid';
  process.env.UPSTASH_REDIS_REST_TOKEN = 'synthetic';
});
after(() => {
  globalThis.fetch = originalFetch;
  process.env = originalEnv;
});

const assertNoStore = (response: Response) => {
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  assert.equal(response.headers.get('CDN-Cache-Control'), null);
};
/** How long a shared cache may answer with one copy while the origin is healthy, in seconds. */
const sharedAge = (header: string | null) => ['s-maxage', 'stale-while-revalidate']
  .reduce((sum, name) => sum + Number(new RegExp(`${name}=(\\d+)`).exec(header ?? '')?.[1] ?? NaN), 0);

describe('internal displacement public read', () => {
  it('gives an anonymous caller the body a session gets, in a shared copy of at most 75 minutes', async () => {
    seed(FIXTURES);
    const { token } = await issueSessionToken();
    const session = await send('', { ...BROWSER, 'X-WorldMonitor-Key': token });
    const shared = await send('?public=1');
    assert.equal(session.status, 200);
    assert.equal(shared.status, 200);
    const body = await shared.text();
    assert.equal(body, await session.text());
    assert.equal(JSON.parse(body).operations.length, 2);
    assert.match(session.headers.get('Cache-Control') ?? '', /^private, /);
    assert.equal(session.headers.get('CDN-Cache-Control'), null);
    for (const header of ['Cache-Control', 'CDN-Cache-Control']) {
      const value = shared.headers.get(header);
      assert.ok(sharedAge(value) <= 75 * 60, `${header}: ${value}`);
    }
  });

  it('opens one exact query; every other one still needs a session and never reaches the seed', async () => {
    seed(FIXTURES);
    for (const query of [
      '', '?public=0', '?public=1&public=1', '?public=%31', '?public=1&x=1', '?x=1&public=1', '?PUBLIC=1',
      '?country_code=SDN', '?public=1&country_code=SDN', '?country_code=SDN&public=1', '?public=1&country_code=',
      '?public=1&country_code=zzz', '?public=1&countryCode=SDN', '?public=1&rpc=other', '?public=1&',
      '?public=1&rpc=get-internal-displacement&rpc=get-internal-displacement',
    ]) {
      assert.equal(isPublicSharedRpcRequest(`${URL_BASE}${query}`), false, query);
      assert.equal((await send(query)).status, 401, query);
    }
    assert.equal(isPublicSharedRpcRequest(`${URL_BASE}?public=1`, 'POST'), false);
    assert.equal(seedReads, 0);
    // The router adds this echo itself.
    assert.equal(isPublicSharedRpcRequest(`${URL_BASE}?public=1&rpc=get-internal-displacement`), true);
  });

  it('keeps the country filter on the session URL, out of shared caches', async () => {
    seed(FIXTURES);
    const { token } = await issueSessionToken();
    const filtered = await send('?country_code=SDN', { ...BROWSER, 'X-WorldMonitor-Key': token });
    const { operations } = (await filtered.json()) as { operations: { countryCode: string }[] };
    assert.deepEqual(operations.map((op) => op.countryCode), ['SDN']);
    assert.equal(filtered.headers.get('CDN-Cache-Control'), null);
  });

  it('is never stored when the data is missing or Redis fails, and recovers', async () => {
    seed({});
    assertNoStore(await send('?public=1'));
    seed(FIXTURES);
    redisDown = true;
    assertNoStore(await send('?public=1'));
    redisDown = false;
    assert.ok((await send('?public=1')).headers.get('CDN-Cache-Control'));
  });

  it('denies a direct caller over the request limit before it reads the seed', async () => {
    seed(FIXTURES);
    const allowed = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      // A sliding-window script answer of [remaining, limit]; negative remaining is a denial.
      if (/eval/i.test(String(input) + String(init?.body ?? ''))) {
        const pipeline = String(input).includes('pipeline');
        return Response.json(pipeline ? [{ result: [-1, 600] }] : { result: [-1, 600] });
      }
      return allowed(input, init);
    };
    const denied = await send('?public=1', { 'cf-connecting-ip': '203.0.113.77', 'x-real-ip': '203.0.113.77' });
    assert.equal(denied.status, 429);
    assert.equal(seedReads, 0);
  });
});

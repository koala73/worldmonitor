import assert from 'node:assert/strict';
import { after, beforeEach, describe, it } from 'node:test';
import { issueSessionToken } from '../api/_session.js';
import { createDomainGateway, serverOptions } from '../server/gateway';
import { listInternetConnectivity } from '../server/worldmonitor/infrastructure/v1/list-internet-connectivity';
import { getUSNIFleetReport } from '../server/worldmonitor/military/v1/get-usni-fleet-report';
import { createInfrastructureServiceRoutes } from '../src/generated/server/worldmonitor/infrastructure/v1/service_server';
import { createMilitaryServiceRoutes } from '../src/generated/server/worldmonitor/military/v1/service_server';
import { isPublicSharedRpcRequest } from '../src/shared/public-rpc-cache.ts';
import { createRedisFetch } from './helpers/fake-upstash-redis.mts';

const originalEnv = { ...process.env };
const originalFetch = globalThis.fetch;
const BROWSER = { Origin: 'https://www.worldmonitor.app' };
const FLEET = '/api/military/v1/get-usni-fleet-report';
const CONNECTIVITY = '/api/infrastructure/v1/list-internet-connectivity';

const signal = { band: 'normal', ratio: 1, latestAt: 1, reason: '' };
const country = (countryCode: string) => ({ countryCode, countryName: countryCode, band: 'normal', activeProbing: signal, bgp: signal });
const FLEET_SEED = { 'usni-fleet:sebuf:v1': { articleTitle: 'Fleet', vessels: [], strikeGroups: [], regions: [] } };
const CONNECTIVITY_SEED = {
  'infra:ioda-connectivity:v1': { countries: [country('IR'), country('SD')] },
  'seed-meta:infra:ioda-connectivity': { fetchedAt: 5 },
};

const gateway = createDomainGateway([
  ...createMilitaryServiceRoutes({ getUSNIFleetReport } as never, serverOptions),
  ...createInfrastructureServiceRoutes({ listInternetConnectivity } as never, serverOptions),
]);
const send = (path: string, headers: Record<string, string> = BROWSER) =>
  gateway(new Request(`https://api.worldmonitor.app${path}`, { headers }));

let seedReads: string[] = [];
let redisDown = false;
function seed(fixtures: Record<string, unknown>) {
  const { fetchImpl } = createRedisFetch(fixtures);
  globalThis.fetch = async (input, init) => {
    const url = decodeURIComponent(String(input));
    if (/usni-fleet|ioda-connectivity/.test(url + String(init?.body ?? ''))) {
      seedReads.push(url);
      if (redisDown) return new Response('', { status: 503 });
    }
    return fetchImpl(input, init);
  };
}

beforeEach(() => {
  seedReads = [];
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

for (const { name, path, fixtures, maxAge } of [
  { name: 'fleet report', path: FLEET, fixtures: FLEET_SEED, maxAge: 75 * 60 },
  { name: 'internet connectivity', path: CONNECTIVITY, fixtures: CONNECTIVITY_SEED, maxAge: 15 * 60 },
]) {
  describe(`${name} public read`, () => {
    it('gives an anonymous caller the body a session gets, in a short-lived shared copy', async () => {
      seed(fixtures);
      const { token } = await issueSessionToken();
      const session = await send(path, { ...BROWSER, 'X-WorldMonitor-Key': token });
      const shared = await send(`${path}?public=1`);
      assert.equal(session.status, 200);
      assert.equal(shared.status, 200);
      assert.equal(await shared.text(), await session.text());
      assert.match(session.headers.get('Cache-Control') ?? '', /^private, /);
      assert.equal(session.headers.get('CDN-Cache-Control'), null);
      for (const header of ['Cache-Control', 'CDN-Cache-Control']) {
        const value = shared.headers.get(header);
        assert.ok(sharedAge(value) <= maxAge, `${header}: ${value}`);
      }
    });

    it('opens one exact query; every other one still needs a session and never reaches the seed', async () => {
      seed(fixtures);
      for (const query of [
        '', '?public=0', '?public=1&public=1', '?public=%31', '?public=1&x=1', '?x=1&public=1', '?PUBLIC=1',
        '?public=1&country=IR', '?country=IR&public=1', '?public=1&country=', '?public=1&force_refresh=true',
        '?public=1&force_refresh=false', '?public=1&rpc=other', '?public=1&',
      ]) {
        assert.equal(isPublicSharedRpcRequest(`https://api.worldmonitor.app${path}${query}`), false, query);
        assert.equal((await send(`${path}${query}`)).status, 401, query);
      }
      assert.equal(isPublicSharedRpcRequest(`https://api.worldmonitor.app${path}?public=1`, 'POST'), false);
      assert.deepEqual(seedReads, []);
      // The router adds this echo itself.
      assert.equal(isPublicSharedRpcRequest(`https://api.worldmonitor.app${path}?public=1&rpc=${path.split('/').pop()}`), true);
    });

    it('is never stored when the data is missing or Redis fails, and recovers', async () => {
      seed({});
      assertNoStore(await send(`${path}?public=1`));
      seed(fixtures);
      redisDown = true;
      const failed = await send(`${path}?public=1`);
      if (failed.status === 200) assertNoStore(failed);
      else assert.equal(failed.headers.get('CDN-Cache-Control'), null);
      redisDown = false;
      assert.ok((await send(`${path}?public=1`)).headers.get('CDN-Cache-Control'));
    });

    it('denies a direct caller over the request limit before it reads the seed', async () => {
      seed(fixtures);
      const limited = globalThis.fetch;
      globalThis.fetch = async (input, init) => {
        // A sliding-window script answer of [remaining, limit]; negative remaining is a denial.
        if (/eval/i.test(String(input) + String(init?.body ?? ''))) {
          const pipeline = String(input).includes('pipeline');
          return Response.json(pipeline ? [{ result: [-1, 600] }] : { result: [-1, 600] });
        }
        return limited(input, init);
      };
      const denied = await send(`${path}?public=1`, { 'cf-connecting-ip': '203.0.113.77', 'x-real-ip': '203.0.113.77' });
      assert.equal(denied.status, 429);
      assert.deepEqual(seedReads, []);
    });
  });
}

it('a stale fleet report is answered but not stored', async () => {
  seed({ 'usni-fleet:sebuf:stale:v1': FLEET_SEED['usni-fleet:sebuf:v1'] });
  const response = await send(`${FLEET}?public=1`);
  assert.equal(((await response.json()) as { stale: boolean }).stale, true);
  assertNoStore(response);
});

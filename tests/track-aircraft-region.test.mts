import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { issueSessionToken } from '../api/_session.js';
import aviation, { config as aviationConfig } from '../api/aviation/v1/[rpc].ts';
import trackAircraft, { config } from '../api/aviation/v1/track-aircraft.ts';
import { createRedisFetch } from './helpers/fake-upstash-redis.mts';

const PATH = 'https://api.worldmonitor.app/api/aviation/v1/track-aircraft';
const VIEWPORT = 'sw_lat=40&sw_lon=0&ne_lat=50&ne_lon=10';

test('only track-aircraft is pinned to Virginia and Ohio, on the shared aviation gateway', () => {
  assert.equal(trackAircraft, aviation);
  assert.deepEqual(config, { runtime: 'edge', regions: ['iad1', 'cle1'] });
  assert.deepEqual(aviationConfig, { runtime: 'edge' });
  // Vercel reads `config` statically, so it has to stay a literal in this file.
  assert.match(readFileSync('api/aviation/v1/track-aircraft.ts', 'utf8'), /^export const config = \{ runtime: 'edge', regions: \['iad1', 'cle1'\] \};$/m);
});

// Vercel adds `?rpc=track-aircraft` when it matches `[rpc].ts` and nothing when
// it matches the exact file. The answer must not depend on it.
test('the exact route answers like the dynamic route did', async (t) => {
  const env = {
    WM_SESSION_SECRET: 'track-aircraft-region-synthetic-secret-32',
    UPSTASH_REDIS_REST_URL: 'https://redis.test', UPSTASH_REDIS_REST_TOKEN: 'fixture',
    WS_RELAY_URL: 'wss://relay.test', RELAY_SHARED_SECRET: 'fixture', WORLDMONITOR_VALID_KEYS: 'synthetic-enterprise',
  };
  for (const [name, value] of Object.entries(env)) {
    const previous = process.env[name];
    process.env[name] = value;
    t.after(() => { if (previous === undefined) delete process.env[name]; else process.env[name] = previous; });
  }
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 27) });
  const key = (await issueSessionToken()).token;

  const call = async (search: string, init: RequestInit) => {
    const redis = createRedisFetch({});
    const commands: string[] = [];
    const stub = t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, options?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.hostname === 'relay.test') {
        commands.push(`relay ${url.pathname}${url.search}`);
        return Response.json({ source: 'wingbits', positions: [{ icao24: 'abc123', callsign: 'TEST1', lat: 45, lon: 5, source: 'POSITION_SOURCE_WINGBITS' }] });
      }
      assert.equal(url.hostname, 'redis.test');
      commands.push(`redis ${url.pathname} ${String(options?.body ?? '')}`.replace(/\b\d{13}\b/g, '<ms>'));
      return redis.fetchImpl(input, options);
    });
    try {
      const response = await trackAircraft(new Request(PATH + search, init));
      return { status: response.status, headers: [...response.headers], body: await response.text(), commands };
    } finally {
      stub.mock.restore();
    }
  };

  const browser = { Origin: 'https://www.worldmonitor.app', 'cf-connecting-ip': '203.0.113.7', 'x-real-ip': '203.0.113.7', 'x-vercel-ip-country': 'DE' };
  const cases: [string, string, RequestInit, number][] = [
    ['viewport', VIEWPORT, { headers: { ...browser, 'X-WorldMonitor-Key': key } }, 200],
    ['identifier', 'icao24=abc123', { headers: { ...browser, 'X-WorldMonitor-Key': key } }, 200],
    ['bad identifier', 'icao24=zz', { headers: { ...browser, 'X-WorldMonitor-Key': key } }, 400],
    ['no credential', VIEWPORT, { headers: browser }, 401],
    ['foreign origin', VIEWPORT, { headers: { Origin: 'https://evil.example', 'X-WorldMonitor-Key': key } }, 403],
    ['preflight', '', { method: 'OPTIONS', headers: { ...browser, 'Access-Control-Request-Method': 'GET' } }, 204],
  ];
  for (const [name, query, init, status] of cases) {
    const exact = await call(query && `?${query}`, init);
    const dynamic = await call(`?${query}${query && '&'}rpc=track-aircraft`, init);
    assert.equal(exact.status, status, `${name}: ${exact.body}`);
    assert.equal(exact.commands.some((command) => command.startsWith('relay ')), status === 200, name);
    assert.deepEqual(exact, dynamic, name);
  }
});

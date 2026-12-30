import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { createConflictServiceRoutes } from '../src/generated/server/worldmonitor/conflict/v1/service_server.ts';
import { conflictHandler } from '../server/worldmonitor/conflict/v1/handler.ts';
import { ACLED_DEFAULT_WINDOW_MS, __resetAcledL1ForTests } from '../server/worldmonitor/conflict/v1/list-acled-events.ts';
import { sidecarCacheSet } from '../server/_shared/sidecar-cache.ts';
import { buildEnvelope } from '../scripts/_seed-envelope-source.mjs';
import { handleEmbedMapFrame } from '../api/embed/map-frame.ts';
import { drainResponseHeaders } from '../server/_shared/response-headers.ts';
import { __resetKeyPrefixCacheForTests, REDIS_OP_TIMEOUT_MS } from '../server/_shared/redis.ts';
import { installRedis } from './helpers/fake-upstash-redis.mts';
import { mapGdeltExportToConflictEvents } from '../scripts/_conflict-gdelt-bulk.mjs';

const seedKey = 'conflict:acled:v1:all:0:0';
const route = createConflictServiceRoutes(conflictHandler).find(route => route.path.endsWith('/list-acled-events'))!;
const originalFetch = globalThis.fetch;
const originalNow = Date.now;
const originalEnv = { ...process.env };
const snapshot = { events: [{ id: 'acled-synthetic-1', eventType: 'Battles', country: 'Ukraine', location: { latitude: 48, longitude: 31 }, occurredAt: 1789000000000, fatalities: 0, actors: ['Synthetic actor'], source: 'Synthetic source', admin1: '' }] };
let now: number;
let keys: string[];
let upstreamCalls: string[];
let responseHeaders: Record<string, string> | undefined;
beforeEach(() => {
  __resetAcledL1ForTests();
  now = Date.UTC(2026, 8, 11, 12);
  Date.now = () => now;
  for (const key of ['LOCAL_API_MODE', 'VERCEL_ENV', 'VERCEL_GIT_COMMIT_SHA', 'ACLED_EMAIL', 'ACLED_PASSWORD', 'ACLED_ACCESS_TOKEN']) delete process.env[key];
  __resetKeyPrefixCacheForTests();
  keys = [];
  upstreamCalls = [];
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  Date.now = originalNow;
  for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
  Object.assign(process.env, originalEnv);
  __resetKeyPrefixCacheForTests();
});
function install(fixtures: Record<string, unknown>, failSeed = false) {
  const redis = installRedis(fixtures);
  globalThis.fetch = (async (input, init) => {
    const url = new URL(String(input));
    if (url.hostname !== 'redis.example') {
      upstreamCalls.push(url.hostname);
      return Response.json({ data: [] });
    }
    if (url.pathname.startsWith('/get/')) {
      const key = decodeURIComponent(url.pathname.slice(5));
      keys.push(key);
      if (failSeed && key === seedKey) return Response.json({ error: 'synthetic read failure' }, { status: 503 });
    }
    return redis.fetchImpl(input, init);
  }) as typeof fetch;
  return redis;
}
async function request(query = '') {
  const req = new Request(`https://api.worldmonitor.app/api/conflict/v1/list-acled-events${query}`);
  const response = await route.handler(req);
  responseHeaders = drainResponseHeaders(req);
  assert.equal(response.status, 200);
  return response.json();
}

test('raw default and supported explicit-zero requests read the producer seed across time and preview prefixes', async () => {
  const producer = await readFile(new URL('../scripts/seed-conflict-intel.mjs', import.meta.url), 'utf8');
  assert.match(producer, /const ACLED_CACHE_KEY = 'conflict:acled:v1:all:0:0'/);
  assert.match(producer, /runSeed\('conflict', 'acled-intel', ACLED_CACHE_KEY, fetchAll/);
  assert.ok(producer.includes('sourceVersion: `acled-hapi-pizzint:${randomUUID()}`'));
  const redis = install({ [seedKey]: { _seed: { fetchedAt: now, recordCount: 1, sourceVersion: 'acled-hapi-pizzint', schemaVersion: 1, state: 'OK' }, data: snapshot } });
  assert.deepEqual(await request(), snapshot);
  now += 123456;
  process.env.VERCEL_ENV = 'preview';
  process.env.VERCEL_GIT_COMMIT_SHA = '12345678abcdef';
  __resetKeyPrefixCacheForTests();
  assert.deepEqual(await request('?country=&start=0&end=0&page_size=0&cursor='), snapshot);
  assert.deepEqual(keys, [seedKey, seedKey]);
  assert.deepEqual([...redis.redis.keys()], [seedKey], 'reader must not create or replace seed/cache entries on a hit');
  assert.deepEqual(JSON.parse(redis.redis.get(seedKey)!).data, snapshot);
});

test('an empty seed is authoritative and does not trigger live fallback', async () => {
  install({ [seedKey]: { events: [] } });
  assert.deepEqual(await request(), { events: [] });
  assert.deepEqual(keys, [seedKey]);
});

test('real GDELT fallback rows without coordinates do not become geographic RPC events', async () => {
  const fields = Array<string>(61).fill('');
  Object.assign(fields, { 0: 'synthetic-44', 25: '1', 26: '180', 28: '18', 29: '4', 53: 'UP', 59: '20260911120000', 60: 'https://example.com/report' });
  const fallback = mapGdeltExportToConflictEvents(fields.join('\t'));
  assert.equal(fallback.length, 1);
  assert.equal(fallback[0].location, undefined);
  const redis = install({ [seedKey]: { events: [...snapshot.events, ...fallback] } });
  assert.deepEqual(await request(), snapshot);
  redis.redis.set(seedKey, JSON.stringify({ events: fallback }));
  assert.deepEqual(await request(), { events: [] });
  assert.deepEqual(keys, [seedKey, seedKey]);
});

test('country and inclusive date filters read the same seed without writes or provider calls', async () => {
  const event = snapshot.events[0]!;
  const other = { ...event, id: 'acled-other', country: 'Sudan' };
  const redis = install({ [seedKey]: { events: [event, other] } });
  const cases = [
    ['?country=UA', [event]],
    ['?country=Ukraine', [event]],
    ['?country=ua', [event]],
    ['?country=SD', [other]],
    ['?country=unknown', []],
    [`?start=${event.occurredAt}&end=${event.occurredAt}`, [event, other]],
    [`?start=${event.occurredAt + 1}`, []],
    [`?end=${event.occurredAt - 1}`, []],
    ['?start=1000&end=2000', []],
    [`?start=${now}&end=${now - 1}`, []],
    ['?page_size=1&cursor=ignored', [event, other]],
  ] as const;
  for (const [query, events] of cases) assert.deepEqual(await request(query), { events }, query);
  for (let i = 0; i < 20; i++) {
    assert.deepEqual(await request(`?country=unknown-${i}&start=${now + i}`), { events: [] });
  }
  assert.deepEqual(keys, Array(cases.length + 20).fill(seedKey));
  assert.deepEqual([...redis.redis.keys()], [seedKey]);
  assert.deepEqual(upstreamCalls, []);
});

test('seed misses and failures never read per-query caches or call ACLED and can recover', async () => {
  process.env.ACLED_ACCESS_TOKEN = 'synthetic-token';
  const key = `conflict:acled:v1:all:${now - ACLED_DEFAULT_WINDOW_MS}:${now}`;
  for (const failSeed of [false, true]) {
    keys = [];
    install({ [key]: snapshot }, failSeed);
    assert.deepEqual(await request(), { events: [] });
    assert.deepEqual(await request('?country=UA'), { events: [] });
    assert.deepEqual(keys, [seedKey, seedKey]);
    assert.equal(responseHeaders?.['X-No-Cache'], '1');
    assert.deepEqual(upstreamCalls, []);
  }
  install({ [seedKey]: snapshot });
  assert.deepEqual(await request(), snapshot);
  assert.equal(responseHeaders?.['X-No-Cache'], undefined);
});

test('varying cold queries cannot reach ACLED even when provider credentials are configured', async () => {
  process.env.ACLED_ACCESS_TOKEN = 'synthetic-token';
  const redis = install({});
  for (const query of ['', '?country=Ukraine', '?start=1000&end=2000']) {
    assert.deepEqual(await request(query), { events: [] });
  }
  assert.deepEqual(upstreamCalls, [], 'request handling must never contact ACLED');
  assert.deepEqual(keys, [seedKey, seedKey, seedKey]);
  assert.equal(redis.redis.size, 0);
});

test('ISO filtering includes the ACLED spelling of DR Congo without matching Congo Republic', async () => {
  const drc = { ...snapshot.events[0]!, country: 'Democratic Republic of Congo' };
  install({ [seedKey]: { events: [drc, { ...drc, id: 'other-congo', country: 'Republic of the Congo' }] } });
  assert.deepEqual(await request('?country=CD'), { events: [drc] });
  assert.deepEqual(await request('?country=Democratic%20Republic%20of%20the%20Congo'), { events: [drc] });
});

test('public composed conflict embeds do not cache failed seeds and recover on the next read', async () => {
  const redis = install({});
  const url = 'https://worldmonitor.app/api/embed/map-frame?layers=conflicts&public=1';
  const response = await handleEmbedMapFrame(new Request(url));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Cache-Control'), 'private, no-store');
  assert.equal((await response.json()).layers.conflicts, 'unavailable');
  redis.redis.set(seedKey, JSON.stringify(snapshot));
  const recovered = await handleEmbedMapFrame(new Request(url));
  assert.equal(recovered.status, 200);
  assert.match(recovered.headers.get('Cache-Control')!, /s-maxage=3600/);
  const frame = await recovered.json();
  assert.equal(frame.layers.conflicts, 'ok');
  assert.deepEqual(frame.data.conflicts, snapshot.events);
  assert.deepEqual(upstreamCalls, []);
});

test('country-only filters retain the first seed calendar day and preserve explicit timestamps', async () => {
  const midnight = Math.floor((now - ACLED_DEFAULT_WINDOW_MS) / 86_400_000) * 86_400_000;
  const first = { ...snapshot.events[0]!, occurredAt: midnight };
  const prior = { ...first, id: 'prior-day', occurredAt: midnight - 86_400_000 };
  install({ [seedKey]: { events: [first, prior] } });
  assert.deepEqual(await request('?country=UA'), { events: [first] });
  assert.deepEqual(await request(`?country=UA&start=${midnight + 1}`), { events: [] });
  assert.deepEqual(upstreamCalls, []);
});

function publication(events = snapshot.events, exportTimestamp = '20260911120000') {
  // Keep the changing rows and pagination beyond the probe boundary.
  const fallback = { country: 'Ukraine', url: 'https://example.com/' + 'x'.repeat(1024) };
  return buildEnvelope({
    fetchedAt: now, recordCount: events.length + 1, sourceVersion: `acled-hapi-pizzint:${crypto.randomUUID()}`,
    schemaVersion: 1, state: 'OK', data: { events: [fallback, ...events], pagination: { exportTimestamp } },
  });
}

function installPublication(value: unknown) {
  process.env.WM_TEST_ENABLE_L1_CACHE = '1';
  const { redis } = install({ [seedKey]: value });
  process.env.VERCEL_ENV = 'preview';
  process.env.VERCEL_GIT_COMMIT_SHA = 'abc12345';
  const read = globalThis.fetch;
  const commands: unknown[] = [];
  const mock = {
    redis, commands, failFull: false,
    probe: (end: number) => {
      const bytes = Buffer.from(redis.get(seedKey) ?? '').subarray(0, end + 1);
      // Plain REST JSON replaces each incomplete trailing byte separately.
      const complete = new TextDecoder().decode(bytes, { stream: true });
      return Response.json([{ result: complete + '\uFFFD'.repeat(bytes.length - Buffer.byteLength(complete)) }]);
    },
  };
  globalThis.fetch = async (input, init) => {
    if (new URL(String(input)).pathname === '/pipeline') {
      const batch = JSON.parse(String(init?.body));
      commands.push(...batch);
      if (batch[0][0] === 'GETRANGE') return mock.probe(batch[0][3]);
      if (mock.failFull) return Response.json({}, { status: 503 });
    } else {
      commands.push(['GET', decodeURIComponent(new URL(String(input)).pathname.slice(5))]);
    }
    return read(input, init);
  };
  return mock;
}

const full = ['GET', seedKey];
const range = ['GETRANGE', seedKey, 0, 1023];

test('the probe ends before a split UTF-8 character and still detects a new publication', async () => {
  const initial = publication();
  const row = initial.data.events[0];
  row.url = 'https://example.com/é/';
  const urlEnd = Buffer.byteLength(JSON.stringify(initial).split(row.url)[0] + row.url);
  row.url += 'x'.repeat(1022 - urlEnd) + '€';
  assert.equal(Buffer.from(JSON.stringify(initial)).indexOf('€'), 1022);
  const { redis, commands } = installPublication(initial);
  await request();
  now += 30_000;
  assert.deepEqual((await request()).events, snapshot.events);
  const aligned = ['GETRANGE', seedKey, 0, 1021];
  assert.deepEqual(commands, [full, aligned]);

  const changed = structuredClone(initial);
  changed._seed.sourceVersion = `acled-hapi-pizzint:${crypto.randomUUID()}`;
  changed.data.events[1].id = 'new-event';
  redis.set(seedKey, JSON.stringify(changed));
  now += 30_000;
  assert.equal((await request()).events[0].id, 'new-event');
  assert.deepEqual(commands, [full, aligned, aligned, full]);
});

test('one raw probe renews concurrent map filters and a new UUID at the same millisecond reloads once', async () => {
  const edge = { ...snapshot.events[0]!, country: 'Unmapped', location: { latitude: -90, longitude: 180 } };
  const invalid = { ...edge, location: { latitude: 91, longitude: 180 } };
  const initial = publication([...snapshot.events, edge, invalid]);
  const changed = publication([edge, edge, invalid], '20260911121500');
  const { redis, commands } = installPublication(initial);
  const pagination = initial.data.pagination;
  assert.deepEqual(await request(), { events: [...snapshot.events, edge], pagination });
  now += 29_999;
  assert.deepEqual(await request('?country=UA'), { ...snapshot, pagination });
  assert.deepEqual(commands, [full]);
  now++;
  const at = edge.occurredAt;
  assert.deepEqual(await Promise.all([request(`?country=Unmapped&start=${at}&end=${at}`), request('?country=ua')]),
    [{ events: [edge], pagination }, { ...snapshot, pagination }]);
  assert.deepEqual(commands, [full, range]);
  now += 30_000;
  redis.set(seedKey, JSON.stringify(changed));
  const results = await Promise.all([request('?country=UA'), request()]);
  assert.deepEqual(results, [{ events: [], pagination: changed.data.pagination }, { events: [edge, edge], pagination: changed.data.pagination }]);
  assert.deepEqual(commands, [full, range, range, full]);
});

test('coordinate-less publications preserve pagination, and fetchedAt participates in validation', async () => {
  const initial = publication([]);
  const { redis, commands } = installPublication(initial);
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(await request(), { events: [], pagination: initial.data.pagination });
    assert.equal(responseHeaders?.['X-No-Cache'], undefined);
    now += 30_000;
  }
  initial._seed.fetchedAt++;
  initial.data.pagination.exportTimestamp = '20260911123000';
  redis.set(seedKey, JSON.stringify(initial));
  assert.deepEqual(await request(), { events: [], pagination: initial.data.pagination });
  assert.deepEqual(commands, [full, range, range, full]);
});

test('legacy and ambiguous publications get ordinary reads at expiry', async () => {
  for (const fields of [{ sourceVersion: 'acled-hapi-pizzint' }, { fetchedAt: 0 }, { recordCount: 1 },
    { schemaVersion: 2 }, { state: 'ERROR' }, { groupId: 'unrecognized' }, null]) {
    __resetAcledL1ForTests();
    const value = publication();
    Object.assign(value._seed, fields);
    const { redis, commands } = installPublication(fields ? value : value.data);
    assert.deepEqual((await request()).events, snapshot.events);
    now += 30_000;
    redis.set(seedKey, JSON.stringify({ events: [] }));
    assert.deepEqual(await request(), { events: [] });
    assert.equal(responseHeaders?.['X-No-Cache'], undefined);
    assert.deepEqual(commands, [full, full]);
  }
});

test('missing, malformed and failed probes fall back to GET without serving expired data', async () => {
  for (const probe of [() => Response.json([{ result: '' }]), () => Response.json([{ result: '{"_seed":{' }]),
    () => Response.json([{ error: 'unavailable' }]), () => Response.json({}, { status: 503 })]) {
    __resetAcledL1ForTests();
    const mock = installPublication(publication());
    await request();
    now += 30_000;
    mock.probe = probe;
    mock.redis.set(seedKey, JSON.stringify(publication([])));
    assert.deepEqual((await request()).events, []);
    assert.equal(responseHeaders?.['X-No-Cache'], undefined);
    assert.deepEqual(mock.commands, [full, range, full]);
  }
});

test('a valid prefix alongside an error cannot renew the index, and an outage is not cached', async () => {
  const initial = publication();
  const mock = installPublication(initial);
  await request();
  now += 30_000;
  mock.probe = () => Response.json([{ result: JSON.stringify(initial).slice(0, 1024), error: 'failed' }]);
  mock.failFull = true;
  assert.deepEqual(await request(), { events: [] });
  assert.equal(responseHeaders?.['X-No-Cache'], '1');
  mock.failFull = false;
  assert.deepEqual((await request()).events, snapshot.events);
  assert.equal(responseHeaders?.['X-No-Cache'], undefined);
  assert.deepEqual(mock.commands, [full, range, full, full]);
});

test('an exhausted deadline never starts a second Redis timeout or serves the expired index', async (t) => {
  const mock = installPublication(publication());
  await request();
  now += 30_000;
  let elapsed = 0;
  t.mock.method(performance, 'now', () => elapsed);
  mock.probe = () => {
    elapsed = REDIS_OP_TIMEOUT_MS;
    return Response.json([{ result: '' }]);
  };
  assert.deepEqual(await request(), { events: [] });
  assert.equal(responseHeaders?.['X-No-Cache'], '1');
  assert.deepEqual(mock.commands, [full, range]);
});

test('missing or corrupt full reads are no-store and can recover immediately', async () => {
  const mock = installPublication(publication());
  await request();
  now += 30_000;
  mock.redis.delete(seedKey);
  assert.deepEqual(await request(), { events: [] });
  assert.equal(responseHeaders?.['X-No-Cache'], '1');
  mock.redis.set(seedKey, '{');
  assert.deepEqual(await request(), { events: [] });
  assert.equal(responseHeaders?.['X-No-Cache'], '1');
  mock.redis.set(seedKey, JSON.stringify(snapshot));
  assert.deepEqual(await request(), snapshot);
  assert.equal(responseHeaders?.['X-No-Cache'], undefined);
  assert.deepEqual(mock.commands, [full, range, full, full, full]);
});

test('the sidecar continues reading its local object after expiry without contacting Upstash', async () => {
  const { commands } = installPublication(publication());
  process.env.LOCAL_API_MODE = 'tauri-sidecar';
  sidecarCacheSet(seedKey, snapshot, 60);
  assert.deepEqual(await request(), snapshot);
  now += 30_000;
  sidecarCacheSet(seedKey, { events: [] }, 60);
  assert.deepEqual(await request(), { events: [] });
  assert.deepEqual(commands, []);
});

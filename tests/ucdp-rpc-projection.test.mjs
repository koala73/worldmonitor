import assert from 'node:assert/strict';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { EdgeVM } from '@edge-runtime/vm';
import { build } from 'esbuild';
import { buildEnvelope } from '../scripts/_seed-envelope-source.mjs';
import { publishUcdpRpc } from '../scripts/shared/ucdp-rpc.cjs';
import { drainResponseHeaders } from '../server/_shared/response-headers.ts';
import { sidecarCacheSet } from '../server/_shared/sidecar-cache.ts';
import { __resetUcdpL1ForTests, listUcdpEvents } from '../server/worldmonitor/conflict/v1/list-ucdp-events.ts';

const key = 'conflict:ucdp-events:v1';
const rpcKey = 'conflict:ucdp-events-rpc:v1';
const pipeline = [['GETRANGE', key, 0, 191], ['GET', rpcKey]];
const events = ['Ukraine', 'DR Congo (Zaire)', 'Unknown', 'Ukraine'].map((country, index) => ({
  id: String(index), country, dateStart: 100 - index, location: { latitude: index, longitude: 3 },
  sourceOriginal: 'Київ — 東京 "news"', hasPreciseLocation: true, deathsBest: index,
}));
const seed = { events, candidateVersion: '26.0.9+partial', countryDays: { Ukraine: [[1, 2, 3]] } };
const groupId = crypto.randomUUID();
const envelope = buildEnvelope({
  groupId, fetchedAt: Date.now(), sourceVersion: 'ucdp', schemaVersion: 1, state: 'OK',
  recordCount: events.length, data: seed,
});
const prefix = (value) => JSON.stringify(value).slice(0, 192);
const encode = (value) => JSON.stringify(gzipSync(JSON.stringify(value)).toString('base64'));

function mockRedis(t, reply, canonical = envelope) {
  const original = process.env;
  process.env = { ...original, UPSTASH_REDIS_REST_URL: 'https://redis.invalid', UPSTASH_REDIS_REST_TOKEN: 'mock',
    LOCAL_API_MODE: '', VERCEL_ENV: 'preview', WM_TEST_ENABLE_L1_CACHE: '1' };
  __resetUcdpL1ForTests();
  t.after(() => { process.env = original; __resetUcdpL1ForTests(); });
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    calls.push(JSON.parse(init.body));
    if (url.endsWith('/pipeline')) return Response.json(reply());
    return Response.json({ result: canonical && JSON.stringify(canonical) });
  });
  return calls;
}

async function read(country = '') {
  const request = new Request('https://app.invalid/');
  const result = await listUcdpEvents({ request }, { country });
  return { result, headers: drainResponseHeaders(request) };
}

test('one pipeline per 30s L1 fill serves the exact full and filtered canonical responses', async (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  let encoded;
  await publishUcdpRpc(seed, groupId, async (name, value) => {
    if (name === rpcKey) encoded = JSON.stringify(value);
    return true;
  });
  let header = prefix(envelope);
  const calls = mockRedis(t, () => [{ result: header }, { result: encoded }]);
  const countries = ['', 'UA', 'Ukraine', 'cd', 'Unknown', 'constructor'];
  const actual = await Promise.all(countries.map(read));
  assert.deepEqual(actual[0].result, { events, candidateVersion: seed.candidateVersion, pagination: undefined });
  assert.deepEqual(actual[1].result.events, [events[0], events[3]]);
  assert.deepEqual(actual[3].result.events, [events[1]]);
  assert.deepEqual(actual[4].result.events, []);
  now += 29_999;
  assert.deepEqual(await read(), actual[0]);
  assert.deepEqual(calls, [pipeline]);
  now++;
  header = prefix(seed);
  assert.deepEqual(await Promise.all(countries.map(read)), actual);
  assert.deepEqual(calls, [pipeline, pipeline, ['GET', key]]);
});

test('old, missing, interleaved, failed and corrupt publications use the canonical GET', async (t) => {
  const stale = { groupId, events: [...events].reverse(), candidateVersion: seed.candidateVersion };
  const encoded = encode(stale);
  const damaged = Buffer.from(JSON.parse(encoded), 'base64');
  damaged[damaged.length - 8] ^= 1; // CRC, after the complete JSON
  const changed = (fields) => prefix({ ...envelope, _seed: { ...envelope._seed, ...fields } });
  const valid = prefix(envelope);
  let reply;
  const calls = mockRedis(t, () => reply);
  for (const [reason, header, body = encoded] of [
    ['expired canonical', ''], ['legacy backup', prefix(seed)], ['old relay', changed({ groupId: undefined })],
    ['new canonical, late companion for same candidate', changed({ groupId: crypto.randomUUID() })],
    ['extended canonical after outage', changed({ fetchedAt: Date.now() - 86_400_000 })],
    ['future header', changed({ fetchedAt: Date.now() + 60_000 })],
    ['truncated header', valid.slice(0, 100)], ['nested envelope', '{"x":' + valid],
    ['wrong state', changed({ state: 'ERROR' })], ['different source', changed({ sourceVersion: 'other' })],
    ['wrong schema', changed({ schemaVersion: 2 })], ['wrong count', changed({ recordCount: events.length + 1 })],
    ['expired companion', valid, null],
    ['broken base64', valid, '"!!!!"'], ['bad checksum', valid, JSON.stringify(damaged.toString('base64'))],
    ['missing version', valid, encode({ groupId, events })], ['bad row', valid, encode({ ...stale, events: [null, ...events.slice(1)] })],
    ['oversize input', valid, '"' + 'a'.repeat(1024 * 1024 + 4) + '"'],
    ['oversize output', valid, encode({ ...stale, text: 'x'.repeat(4 * 1024 * 1024) })],
  ]) {
    __resetUcdpL1ForTests();
    calls.length = 0;
    reply = [{ result: header }, { result: body }];
    assert.deepEqual((await read()).result.events, events, reason);
    assert.deepEqual(calls, [pipeline, ['GET', key]], reason);
  }
});

test('the bundled Edge handler checks length and CRC even without DecompressionStream', async () => {
  const bundle = await build({
    entryPoints: ['server/worldmonitor/conflict/v1/list-ucdp-events.ts'],
    bundle: true, platform: 'browser', format: 'iife', globalName: 'conflict', write: false,
    define: { 'process.env': JSON.stringify({
      UPSTASH_REDIS_REST_URL: 'https://edge.invalid', UPSTASH_REDIS_REST_TOKEN: 'mock', NODE_TEST_CONTEXT: 'test',
    }) },
  });
  const vm = new EdgeVM({ codeGeneration: { strings: false, wasm: false } });
  vm.context.DecompressionStream = undefined;
  vm.evaluate(bundle.outputFiles[0].text);
  const raw = gzipSync(JSON.stringify({ groupId, events, candidateVersion: seed.candidateVersion }));
  const calls = [];
  vm.context.fetch = async (url, init) => {
    calls.push(JSON.parse(init.body));
    return vm.context.Response.json(url.endsWith('/pipeline')
      ? [{ result: prefix(envelope) }, { result: JSON.stringify(raw.toString('base64')) }]
      : { result: JSON.stringify(seed) });
  };
  for (const offset of [0, 8, 4]) {
    if (offset) raw[raw.length - offset] ^= 1;
    const reply = await vm.evaluate('conflict.listUcdpEvents({request: new Request("https://app.invalid")}, {})');
    assert.deepEqual(JSON.parse(JSON.stringify(reply)), { events, candidateVersion: seed.candidateVersion });
    assert.deepEqual(calls.splice(0), offset ? [pipeline, ['GET', key]] : [pipeline]);
    if (offset) raw[raw.length - offset] ^= 1;
  }
});

test('pipeline timeout leaves a bounded fallback, failures are no-store and retryable', async (t) => {
  const timeouts = [];
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, 'timeout', ms => { timeouts.push(ms); return timeout(ms); });
  let clock = 1000;
  t.mock.method(performance, 'now', () => clock);
  let reply;
  const calls = mockRedis(t, () => {
    if (!reply) { clock += 500; throw new Error('timeout'); }
    return reply;
  }, null);
  assert.deepEqual((await read()).headers, { 'X-No-Cache': '1' });
  assert.deepEqual(timeouts, [500, 1000]);
  reply = [{ error: 'read failed' }, { result: encode({ ...seed, groupId }) }];
  assert.deepEqual((await read()).headers, { 'X-No-Cache': '1' });
  reply = [{ result: prefix(envelope) }, { result: encode({ ...seed, groupId }) }];
  assert.deepEqual((await read()).result.events, events);
  assert.deepEqual(calls, [pipeline, ['GET', key], pipeline, ['GET', key], pipeline]);
});

test('the sidecar keeps using its local canonical value without a pipeline', async (t) => {
  const calls = mockRedis(t, () => []);
  process.env.LOCAL_API_MODE = 'tauri-sidecar';
  sidecarCacheSet(key, seed, 60);
  assert.deepEqual((await read('CD')).result.events, [events[1]]);
  assert.deepEqual(calls, []);
});

test('a failed companion SET cannot advance metadata or reject the publication', async () => {
  for (const fail of [() => false, () => { throw new Error('offline'); }]) {
    const keys = [];
    await publishUcdpRpc(seed, groupId, async (name) => { keys.push(name); return fail(); });
    assert.deepEqual(keys, [rpcKey]);
  }
});

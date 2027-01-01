import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { __testing__ as health } from '../api/health.js';
import { parseStoredSeedJson } from '../scripts/_seed-payload-codec.mjs';
import {
  fetchMergedEarthquakes, earthquakesAfterPublish, earthquakesContentMeta, fetchNrcanAtom, NRCAN_ATOM_URL,
} from '../scripts/seismology/nrcan-atom.mjs';

const NOW = Date.parse('2026-09-06T10:00:00Z');
const MIN = 60_000;
process.env.WM_SEED_RETRY_DELAY_MS = '1';
const event = (source, now = NOW) => ({
  id: `${source}:event`, source, magnitude: 5, depthKm: 10,
  location: { latitude: source === 'usgs' ? 0 : 50, longitude: 0 },
  occurredAt: now - MIN, place: source, sourceUrl: 'https://example.test/event',
});
const feed = (source, now = NOW) => ({ earthquakes: [event(source, now)], newestAt: now, oldestAt: now - MIN });
const fail = async () => { throw new TypeError('fetch failed', { cause: new Error('ECONNRESET') }); };
const firstRun = () => fetchMergedEarthquakes({ fetchUsgs: async () => feed('usgs'), fetchNrcan: async () => feed('nrcan'), nowMs: NOW });

function verdict(data, now, overrides = {}, bytes = 1024) {
  const meta = {
    fetchedAt: now, recordCount: data.earthquakes.length,
    ...earthquakesContentMeta(data, now), maxContentAgeMin: 2880,
    ...earthquakesAfterPublish(data)?.freshnessMetaPatch, ...overrides,
  };
  const key = health.BOOTSTRAP_KEYS.earthquakes;
  return health.classifyKey('earthquakes', key, { allowOnDemand: false }, {
    keyStrens: new Map([[key, bytes]]), keyErrors: new Map(), keyMetaErrors: new Map(),
    keyMetaValues: new Map([['seed-meta:seismology:earthquakes', JSON.stringify(meta)]]), now,
  });
}

test('retries a transient USGS miss once; NRCan, whose transport rotates proxy exits, gets one attempt', async () => {
  const calls = { usgs: 0, nrcan: 0 };
  const data = await fetchMergedEarthquakes({
    fetchUsgs: async () => { if (++calls.usgs === 1) return fail(); return feed('usgs'); },
    fetchNrcan: async () => { calls.nrcan++; return fail(); },
    nowMs: NOW,
  });
  assert.deepEqual(calls, { usgs: 2, nrcan: 1 });
  assert.deepEqual(data._failedSources, ['nrcan']);
});

test('first transient miss retains provider events and clock; second run warns; recovery clears', async () => {
  const good = await firstRun();
  let calls = 0;
  const run = (previousSources, nowMs) => fetchMergedEarthquakes({
    fetchUsgs: async () => feed('usgs', nowMs),
    fetchNrcan: async () => { calls++; return fail(); }, previousSources, nowMs,
  });
  const first = await run(good._providerSnapshots, NOW + 15 * MIN);
  assert.equal(calls, 1);
  assert.deepEqual(first.earthquakes.map(e => e.source), ['usgs', 'nrcan']);
  assert.equal(first._nrcanNewestAt, NOW);
  assert.equal(first._providerSnapshots.nrcan.fetchedAt, NOW);
  assert.equal(earthquakesContentMeta(first).newestItemAt, NOW);
  const pending = verdict(first, NOW + 15 * MIN);
  assert.equal(pending.status, 'SEED_ERROR', 'diagnosis remains visible');
  assert.equal(health.healthStatusBucket(pending, NOW + 15 * MIN), 'ok');
  assert.equal(pending.sourceFailurePendingUntil, new Date(NOW + 25 * MIN).toISOString());
  assert.equal(health.healthStatusBucket(pending, NOW + 20 * MIN + 30_000), 'ok', 'a late next run still lands inside the window');
  const compact = health.healthResponseBody({ status: 'HEALTHY', summary: { pending: 1 }, checkedAt: new Date(NOW + 15 * MIN).toISOString(), checks: { earthquakes: pending } }, true);
  assert.deepEqual(compact.pending, { earthquakes: pending });
  assert.equal(health.snapshotTtlSeconds(compact, NOW + 25 * MIN - 20_000), 20);
  assert.equal(health.hasExpiredActivationGrace(compact, NOW + 25 * MIN), true);
  assert.equal(health.healthStatusBucket(pending, NOW + 25 * MIN), 'warn', 'expires without another run');
  assert.equal(health.healthStatusBucket(verdict(first, NOW + 15 * MIN, {}, 0), NOW + 15 * MIN), 'crit');

  const second = await run(first._providerSnapshots, NOW + 20 * MIN);
  assert.equal(calls, 2, 'a failing provider is retried on the next run, not gated');
  assert.equal(second._providerSnapshots.nrcan.fetchedAt, NOW);
  assert.equal(health.healthStatusBucket(verdict(second, NOW + 20 * MIN), NOW + 20 * MIN), 'warn');
  const recovered = await fetchMergedEarthquakes({
    fetchUsgs: async () => feed('usgs', NOW + 25 * MIN), fetchNrcan: async () => feed('nrcan', NOW + 25 * MIN),
    previousSources: second._providerSnapshots, nowMs: NOW + 25 * MIN,
  });
  assert.deepEqual(recovered._failedSources, []);
  assert.equal(recovered._providerSnapshots.nrcan.consecutiveFailures, 0);
  assert.equal(verdict(recovered, NOW + 25 * MIN).status, 'OK');
});

test('an NRCan miss at the latest refresh age stays pending through the next run', async () => {
  const good = await firstRun();
  const first = await fetchMergedEarthquakes({
    fetchUsgs: async () => feed('usgs', NOW + 20 * MIN), fetchNrcan: fail,
    previousSources: good._providerSnapshots, nowMs: NOW + 20 * MIN,
  });
  const pending = verdict(first, NOW + 20 * MIN);
  assert.equal(pending.sourceFailurePendingUntil, new Date(NOW + 30 * MIN).toISOString());
  assert.equal(health.healthStatusBucket(pending, NOW + 25 * MIN + 30_000), 'ok');
});

test('a gated run republishes the stored NRCan snapshot without counting a failure or a success', async () => {
  const good = await firstRun();
  let nrcanCalls = 0;
  const gated = await fetchMergedEarthquakes({
    fetchUsgs: async () => feed('usgs', NOW + 10 * MIN),
    fetchNrcan: async () => { nrcanCalls++; return feed('nrcan', NOW + 10 * MIN); },
    previousSources: good._providerSnapshots, nowMs: NOW + 10 * MIN,
  });
  assert.equal(nrcanCalls, 0);
  assert.deepEqual(gated._failedSources, []);
  assert.deepEqual(gated._providerSnapshots.nrcan, good._providerSnapshots.nrcan);
  assert.equal(gated._lastSourceSuccessAt, NOW, 'the reused snapshot keeps its own fetch clock');
  assert.equal(gated._nrcanNewestAt, NOW);
  assert.equal(earthquakesAfterPublish(gated), undefined);
  assert.equal(verdict(gated, NOW + 10 * MIN).status, 'OK');

  const usgsDown = await fetchMergedEarthquakes({
    fetchUsgs: fail, fetchNrcan: async () => { nrcanCalls++; return feed('nrcan'); },
    previousSources: good._providerSnapshots, nowMs: NOW + 10 * MIN,
  });
  assert.equal(nrcanCalls, 0);
  assert.deepEqual(usgsDown._failedSources, ['usgs']);
  const pending = verdict(usgsDown, NOW + 10 * MIN);
  assert.equal(health.healthStatusBucket(pending, NOW + 10 * MIN), 'ok');
  assert.equal(pending.sourceFailurePendingUntil, new Date(NOW + 20 * MIN).toISOString());
});

test('failure onset survives expired coverage and repeated failures until recovery', async () => {
  let previous = (await firstRun())._providerSnapshots;
  const onset = NOW + 15 * MIN;
  for (const [index, minutes] of [15, 30, 35, 40].entries()) {
    const nowMs = NOW + minutes * MIN;
    const data = await fetchMergedEarthquakes({
      fetchUsgs: async () => feed('usgs', nowMs), fetchNrcan: fail,
      previousSources: previous, nowMs,
    });
    const snapshot = data._providerSnapshots.nrcan;
    assert.equal(snapshot.firstFailureAt, onset);
    assert.equal(snapshot.consecutiveFailures, index + 1);
    assert.equal(earthquakesAfterPublish(data).freshnessMetaPatch.firstSourceFailureAt, onset);
    if (minutes >= 30) {
      assert.equal(snapshot.earthquakes, undefined);
      assert.equal(snapshot.fetchedAt, undefined);
      assert.deepEqual(data.earthquakes.map(e => e.source), ['usgs']);
      const failed = verdict(data, nowMs);
      assert.equal(health.healthStatusBucket(failed, nowMs), 'warn');
      assert.equal(failed.sourceFailurePendingUntil, undefined);
    }
    previous = data._providerSnapshots;
  }
  const nowMs = NOW + 45 * MIN;
  const recovered = await fetchMergedEarthquakes({
    fetchUsgs: fail, fetchNrcan: async () => feed('nrcan', nowMs),
    previousSources: previous, nowMs,
  });
  assert.equal(recovered._providerSnapshots.nrcan.firstFailureAt, null);
  assert.equal(recovered._providerSnapshots.nrcan.consecutiveFailures, 0);
  assert.equal(recovered._providerSnapshots.nrcan.fetchedAt, nowMs);
  assert.equal(recovered._providerSnapshots.usgs.firstFailureAt, nowMs);
  assert.equal(recovered._providerSnapshots.usgs.consecutiveFailures, 1);
});

test('invalid failure onsets are replaced without granting expired coverage grace', async () => {
  const nowMs = NOW + 40 * MIN;
  for (const firstFailureAt of [undefined, null, 0, -1, 'invalid', nowMs + MIN]) {
    const data = await fetchMergedEarthquakes({
      fetchUsgs: async () => feed('usgs', nowMs), fetchNrcan: fail,
      previousSources: { nrcan: { consecutiveFailures: 3, firstFailureAt } }, nowMs,
    });
    assert.equal(data._providerSnapshots.nrcan.firstFailureAt, nowMs);
    assert.equal(data._providerSnapshots.nrcan.consecutiveFailures, 4);
    assert.deepEqual(data.earthquakes.map(e => e.source), ['usgs']);
    const failed = verdict(data, nowMs);
    assert.equal(health.healthStatusBucket(failed, nowMs), 'warn');
    assert.equal(failed.sourceFailurePendingUntil, undefined);
  }
});

test('missing, malformed, future, or expired provider coverage never gets pending', async () => {
  const good = await firstRun();
  for (const previousSources of [
    undefined,
    { ...good._providerSnapshots, nrcan: null },
    { ...good._providerSnapshots, nrcan: { ...good._providerSnapshots?.nrcan, fetchedAt: NOW + 6 * MIN } },
    { ...good._providerSnapshots, nrcan: { ...good._providerSnapshots?.nrcan, fetchedAt: NOW - 25 * MIN } },
    { ...good._providerSnapshots, nrcan: { ...good._providerSnapshots?.nrcan, newestAt: NOW - 3 * 1440 * MIN } },
    { ...good._providerSnapshots, nrcan: { ...good._providerSnapshots?.nrcan, earthquakes: [{}] } },
  ]) {
    const data = await fetchMergedEarthquakes({ fetchUsgs: async () => feed('usgs'), fetchNrcan: fail, previousSources, nowMs: NOW + 5 * MIN });
    assert.equal(data.earthquakes.length, 1);
    const failed = verdict(data, NOW + 5 * MIN);
    assert.equal(health.healthStatusBucket(failed, NOW + 5 * MIN), 'warn');
    assert.equal(failed.sourceFailurePendingUntil, undefined);
  }
});

test('verified quiet NRCan coverage is retained and different provider failures do not combine streaks', async () => {
  const good = await fetchMergedEarthquakes({ fetchUsgs: async () => feed('usgs'), fetchNrcan: async () => ({ ...feed('nrcan'), earthquakes: [] }), nowMs: NOW });
  const first = await fetchMergedEarthquakes({ fetchUsgs: async () => feed('usgs'), fetchNrcan: fail, previousSources: good._providerSnapshots, nowMs: NOW + 15 * MIN });
  assert.equal(first.earthquakes.length, 1);
  assert.deepEqual(first._failedSources, ['nrcan']);
  assert.equal(health.healthStatusBucket(verdict(first, NOW + 15 * MIN), NOW + 15 * MIN), 'ok');
  const different = await fetchMergedEarthquakes({ fetchUsgs: fail, fetchNrcan: async () => feed('nrcan', NOW + 20 * MIN), previousSources: first._providerSnapshots, nowMs: NOW + 20 * MIN });
  assert.equal(different._providerSnapshots.usgs.consecutiveFailures, 1);
  assert.equal(different._providerSnapshots.nrcan.consecutiveFailures, 0);
  assert.equal(health.healthStatusBucket(verdict(different, NOW + 20 * MIN), NOW + 20 * MIN), 'ok');
});

test('both exhausted providers do not trigger outer runSeed retries when there is no retained data', async () => {
  let calls = 0;
  const failing = async () => { calls++; return fail(); };
  await assert.rejects(fetchMergedEarthquakes({ fetchUsgs: failing, fetchNrcan: failing, nowMs: NOW }), err => err.nonRetryable === true);
  assert.equal(calls, 3, 'USGS twice, NRCan once');
});

test('both provider failures retain bounded coverage, not an unlimited fallback', async () => {
  const good = await firstRun();
  const first = await fetchMergedEarthquakes({ fetchUsgs: fail, fetchNrcan: fail, previousSources: good._providerSnapshots, nowMs: NOW + 15 * MIN });
  assert.equal(first.earthquakes.length, 2);
  assert.deepEqual(first._failedSources, ['usgs', 'nrcan']);
  assert.equal(health.healthStatusBucket(verdict(first, NOW + 15 * MIN), NOW + 15 * MIN), 'ok');
  const second = await fetchMergedEarthquakes({ fetchUsgs: fail, fetchNrcan: fail, previousSources: first._providerSnapshots, nowMs: NOW + 20 * MIN });
  assert.equal(health.healthStatusBucket(verdict(second, NOW + 20 * MIN), NOW + 20 * MIN), 'warn');
  await assert.rejects(fetchMergedEarthquakes({ fetchUsgs: fail, fetchNrcan: fail, previousSources: second._providerSnapshots, nowMs: NOW + 30 * MIN }), /All earthquake upstreams failed/);
});

test('real NRCan transport tries once: a 503 stays pending, permanent HTTP, unsafe hosts, oversized or malformed pages warn', async () => {
  const good = await firstRun();
  for (const scenario of ['503', '403', '429-long', 'oversized', 'malformed', 'host']) {
    let calls = 0;
    const data = await fetchMergedEarthquakes({
      fetchUsgs: async () => feed('usgs'),
      fetchNrcan: () => fetchNrcanAtom({
        url: scenario === 'host' ? 'https://untrusted.test/feed' : NRCAN_ATOM_URL,
        fetchFn: async (_url, init) => {
          calls++;
          assert.equal(init.redirect, 'error');
          assert.ok(init.signal instanceof AbortSignal);
          assert.ok(init.headers['User-Agent']);
          if (scenario === '503') return new Response('', { status: 503 });
          if (scenario === '403') return new Response('', { status: 403 });
          if (scenario === '429-long') return new Response('', { status: 429, headers: { 'Retry-After': '60' } });
          if (scenario === 'oversized') return new Response('x', { headers: { 'content-length': '2000000' } });
          if (scenario === 'malformed') return new Response('<html>bad gateway</html>');
          return new Response(`<feed><updated>${new Date(NOW).toISOString()}</updated></feed>`);
        },
      }),
      previousSources: good._providerSnapshots, nowMs: NOW + 15 * MIN,
    });
    assert.equal(calls, scenario === 'host' ? 0 : 1, scenario);
    assert.equal(health.healthStatusBucket(verdict(data, NOW + 15 * MIN), NOW + 15 * MIN), scenario === '503' ? 'ok' : 'warn', scenario);
  }
});

test('pending ends at the provider deadline and cannot hide absent clocks, stale content, or missing data', async () => {
  const good = await firstRun();
  const first = await fetchMergedEarthquakes({ fetchUsgs: async () => feed('usgs', NOW + 29 * MIN), fetchNrcan: fail, previousSources: good._providerSnapshots, nowMs: NOW + 29 * MIN });
  const entry = verdict(first, NOW + 29 * MIN);
  assert.equal(entry.sourceFailurePendingUntil, new Date(NOW + 30 * MIN).toISOString());
  for (const overrides of [
    { lastSourceSuccessAt: null }, { lastSourceSuccessAt: NOW + 30 * MIN },
    { firstSourceFailureAt: null }, { lastSourceAttemptAt: null },
    { newestItemAt: NOW - 3 * 1440 * MIN }, { consecutiveSourceFailures: 2 },
  ]) {
    assert.notEqual(health.healthStatusBucket(verdict(first, NOW + 29 * MIN, overrides), NOW + 29 * MIN), 'ok');
  }
});

// Exercise the actual entrypoint and runSeed writes in separate cron processes.
// Every fetch is intercepted; unknown requests fail rather than reaching a network.
async function seedProcess(initial, now, nrcanMode, failStateWrite = false, { emscMode = 'ok', loseLockAt = '', onlyEmsc = false } = {}) {
  Date.now = () => now;
  const store = new Map(initial);
  const calls = { usgs: 0, nrcan: 0, emsc: 0 };
  const redis = command => {
    const [name, key, value] = command;
    if (name === 'SET') { store.set(key, value); return 'OK'; }
    if (name === 'GET') return store.get(key) ?? null;
    if (name === 'STRLEN') return Buffer.byteLength(store.get(key) ?? '');
    if (name === 'DEL') return Number(store.delete(key));
    if (name === 'EXPIRE' || name === 'EVAL') return 1;
    throw new Error(`unexpected Redis command ${name}`);
  };
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.startsWith('https://redis.earthquake.test/get/')) return Response.json({ result: store.get(decodeURIComponent(url.split('/get/')[1])) ?? null });
    if (url === 'https://redis.earthquake.test' || url === 'https://redis.earthquake.test/pipeline') {
      // runSeed's lock fence (SM-122): renewal and fenced writes find the lock
      // held; a fenced write (two keys: lock, target) is the SET it performs,
      // so the write-failure modes below still see it as a SET.
      const raw = JSON.parse(init.body);
      const isFence = raw[0] === 'EVAL' && String(raw[1]).includes('PEXPIRE');
      const body = isFence && raw[2] === 2
        ? (raw[8] === '' ? ['SET', raw[4], raw[7]] : ['SET', raw[4], raw[7], 'EX', raw[8]])
        : raw;
      if (failStateWrite && body[0] === 'SET' && body[1] === 'seismology:earthquakes:providers:v1') return new Response('', { status: 403 });
      if (isFence) {
        // A newer run took the lease: the fenced write is refused, not applied.
        if (loseLockAt && body[0] === 'SET' && body[1] === loseLockAt) return Response.json({ result: [0, 'newer-run'] });
        if (body[0] === 'SET') redis(body);
        return Response.json({ result: [1, ''] });
      }
      return Response.json(Array.isArray(body[0]) ? body.map(command => ({ result: redis(command) })) : { result: redis(body) });
    }
    if (url === 'https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/4.5_week.geojson') {
      calls.usgs++;
      // Verify that the real USGS path also gets the bounded transient retry.
      if (calls.usgs === 1) return new Response('', { status: 503 });
      return Response.json({ metadata: { generated: now }, features: onlyEmsc ? [] : [{ id: 'usgs-event', properties: { mag: 5, time: now - 60000, place: 'USGS' }, geometry: { coordinates: [0, 0, 10] } }] });
    }
    if (url === 'https://www.earthquakescanada.nrcan.gc.ca/cache/earthquakes/canada-en.atom') {
      calls.nrcan++;
      if (nrcanMode === 'fail') return new Response('', { status: 503 });
      const date = new Date(now - 60000).toISOString().replace('T', ' ').replace('.000Z', '');
      if (onlyEmsc) return new Response(`<feed><updated>${new Date(now).toISOString()}</updated></feed>`);
      return new Response(`<feed><updated>${new Date(now).toISOString()}</updated><entry><title>${date} UTC: M5.0 Canada</title><id>https://www.earthquakescanada.nrcan.gc.ca/?eventid=fixture</id><georss:point>50 -120</georss:point></entry></feed>`);
    }
    if (url.startsWith('https://www.seismicportal.eu/fdsnws/event/1/query?')) {
      calls.emsc++;
      if (emscMode === 'fail') return new Response(null, { status: 204 });
      const date = new Date(now - 60000).toISOString();
      // Near Punggye-ri, so the merged set must still get its test-site score.
      return Response.json({ type: 'FeatureCollection', metadata: { count: 1 }, features: [{
        type: 'Feature', id: '20261211_0000020', geometry: { type: 'Point', coordinates: [129.1, 41.3, -2] },
        properties: { unid: '20261211_0000020', source_catalog: 'EMSC-RTS', evtype: emscMode === 'withdrawn' ? 'km' : 'ke', time: date, lastupdate: new Date(now).toISOString(), mag: 5.1, depth: 2, flynn_region: 'NORTH KOREA' },
      }] });
    }
    throw new Error(`unexpected network request ${url}`);
  };
  process.on('exit', () => console.log('FIXTURE_RESULT=' + JSON.stringify({ store: [...store], calls })));
  await import(new URL('../scripts/seed-earthquakes.mjs', process.env.TEST_MODULE_URL));
}

function runSeeder(previous, now, nrcanMode, failStateWrite, options) {
  const args = [previous, now, nrcanMode, Boolean(failStateWrite), options ?? {}].map(value => JSON.stringify(value)).join(', ');
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', `(${seedProcess.toString()})(${args})`], {
    encoding: 'utf8', timeout: 10_000,
    env: {
      PATH: process.env.PATH, NODE_TEST_CONTEXT: 'child', WM_SEED_RETRY_DELAY_MS: '1',
      WM_SEED_ENV_FILE: '/dev/null', TEST_MODULE_URL: import.meta.url,
      UPSTASH_REDIS_REST_URL: 'https://redis.earthquake.test', UPSTASH_REDIS_REST_TOKEN: 'fixture-only',
    },
  });
  return { ...result, captured: JSON.parse(result.stdout.split('FIXTURE_RESULT=')[1].trim()) };
}

const PROVIDERS_KEY = 'seismology:earthquakes:providers:v1';
const CANONICAL_KEY = 'seismology:earthquakes:v1';

function storedProviders(store) {
  const raw = store.get(PROVIDERS_KEY);
  assert.match(raw, /^gz64:/);
  return parseStoredSeedJson(raw);
}

test('real seeder reuses a legacy JSON snapshot and rewrites it compressed', async () => {
  const legacy = (await firstRun())._providerSnapshots;
  const result = runSeeder([[PROVIDERS_KEY, JSON.stringify(legacy)]], NOW + 5 * MIN, 'ok');
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(result.captured.calls.nrcan, 0);
  assert.deepEqual(storedProviders(new Map(result.captured.store)).nrcan, legacy.nrcan);
});

test('real seeder persists provider history across cron processes and publishes matching health metadata', () => {
  let previous = [];
  let nrcanSuccessAt = null;
  const runs = [
    { minutes: 0, mode: 'ok', nrcanCalls: 1, bucket: 'ok' },
    { minutes: 5, mode: 'ok', nrcanCalls: 0, bucket: 'ok' },
    { minutes: 15, mode: 'fail', nrcanCalls: 1, bucket: 'ok' },
    { minutes: 20, mode: 'fail', nrcanCalls: 1, bucket: 'warn' },
    { minutes: 25, mode: 'ok', nrcanCalls: 1, bucket: 'ok' },
    { minutes: 30, mode: 'state-write-fail' },
  ];
  for (const { minutes, mode, nrcanCalls, bucket } of runs) {
    const now = NOW + minutes * MIN;
    const result = runSeeder(previous, now, mode === 'state-write-fail' ? 'fail' : mode, mode === 'state-write-fail');
    assert.equal(result.status, mode === 'state-write-fail' ? 1 : 0, result.stdout + result.stderr);
    const { captured } = result;
    if (mode === 'state-write-fail') {
      for (const key of [CANONICAL_KEY, 'seed-meta:seismology:earthquakes', PROVIDERS_KEY]) {
        assert.equal(new Map(captured.store).get(key), new Map(previous).get(key), `${key} must remain unchanged when recovery-state persistence fails`);
      }
      continue;
    }
    previous = captured.store;
    const store = new Map(previous);
    const canonical = JSON.parse(store.get(CANONICAL_KEY));
    const meta = JSON.parse(store.get('seed-meta:seismology:earthquakes'));
    const providers = storedProviders(store);
    assert.equal(canonical.data.earthquakes.length, 3);
    assert.deepEqual(Object.keys(canonical.data), ['earthquakes'], 'internal provider records stay out of the API');
    assert.equal(captured.calls.usgs, 2);
    assert.equal(captured.calls.emsc, 1);
    assert.equal(captured.calls.nrcan, nrcanCalls, `NRCan fetches at ${minutes} minutes`);
    if (mode === 'ok' && nrcanCalls) nrcanSuccessAt = now;
    assert.match(result.stdout, mode === 'ok' ? /"state":"OK"/ : /"state":"DEGRADED"/);
    assert.equal(providers.nrcan.fetchedAt, nrcanSuccessAt);
    assert.equal(meta.newestItemAt, nrcanSuccessAt);
    const key = health.BOOTSTRAP_KEYS.earthquakes;
    const entry = health.classifyKey('earthquakes', key, { allowOnDemand: false }, {
      keyStrens: new Map([[key, store.get(key).length]]), keyErrors: new Map(), keyMetaErrors: new Map(),
      keyMetaValues: new Map([['seed-meta:seismology:earthquakes', JSON.stringify(meta)]]), now,
    });
    assert.equal(health.healthStatusBucket(entry, now), bucket);
  }
});

// Each NRCan fetch goes through the paid residential proxy (Cloudflare refuses
// Railway), so a fresh snapshot is reused instead of refetched every 5 minutes.
test('NRCan is refetched only once its snapshot is 15 minutes old; USGS every run', async () => {
  let previous;
  const nrcanFetchAges = [];
  const usgsFetches = [];
  // Cron starts drift by seconds, so runs land on either side of each 5-minute mark.
  const jitterSec = [0, 4, -3, 2, -1, 3, 0, -4, 1, 2, -2, 0, 3];
  for (const [run, jitter] of jitterSec.entries()) {
    const nowMs = NOW + run * 5 * MIN + jitter * 1000;
    const data = await fetchMergedEarthquakes({
      fetchUsgs: async () => { usgsFetches.push(run); return feed('usgs', nowMs); },
      fetchNrcan: async () => {
        nrcanFetchAges.push(previous?.nrcan?.fetchedAt ? (nowMs - previous.nrcan.fetchedAt) / MIN : null);
        return feed('nrcan', nowMs);
      },
      previousSources: previous, nowMs,
    });
    assert.deepEqual(data._failedSources, [], `run ${run}`);
    assert.deepEqual(data.earthquakes.map(e => e.source), ['usgs', 'nrcan'], `run ${run}`);
    assert.equal(health.healthStatusBucket(verdict(data, nowMs), nowMs), 'ok', `run ${run}`);
    previous = data._providerSnapshots;
  }
  assert.equal(usgsFetches.length, jitterSec.length);
  assert.equal(nrcanFetchAges[0], null);
  for (const age of nrcanFetchAges.slice(1)) assert.ok(age >= 15 && age <= 20, `refetched at ${age} minutes`);
  assert.ok(nrcanFetchAges.length <= 5, `${nrcanFetchAges.length} NRCan fetches in an hour`);
});

test('real seeder publishes EMSC events with test-site scoring and survives an EMSC outage', () => {
  const first = runSeeder([], NOW, 'ok');
  assert.equal(first.status, 0, first.stdout + first.stderr);
  const quakes = store => JSON.parse(new Map(store).get(CANONICAL_KEY)).data.earthquakes;
  const korea = quakes(first.captured.store).find(eq => eq.source === 'emsc');
  assert.equal(korea.id, 'emsc:20261211_0000020');
  assert.equal(korea.place, 'North Korea');
  assert.equal(korea.nearTestSite, true);
  assert.equal(korea.testSiteName, 'Punggye-ri Nuclear Test Site');

  const outage = runSeeder(first.captured.store, NOW + 5 * MIN, 'ok', false, { emscMode: 'fail' });
  assert.equal(outage.status, 0, outage.stdout + outage.stderr);
  assert.deepEqual(quakes(outage.captured.store).map(eq => eq.source).sort(), ['emsc', 'nrcan', 'usgs']);
  const providers = storedProviders(new Map(outage.captured.store));
  assert.equal(providers.emsc.fetchedAt, NOW);
  assert.deepEqual(JSON.parse(new Map(outage.captured.store).get('seed-meta:seismology:earthquakes')).failedSources, ['emsc']);
  assert.equal(providers.usgs.fetchedAt, NOW + 5 * MIN);
});

test('a run that lost its lock cannot overwrite a newer run\'s provider snapshots', () => {
  const previous = runSeeder([], NOW, 'ok').captured.store;
  const late = runSeeder(previous, NOW + 5 * MIN, 'ok', false, { loseLockAt: PROVIDERS_KEY });
  assert.equal(late.status, 0, late.stdout + late.stderr);
  assert.match(late.stdout, /LOCK LOST/);
  for (const key of [PROVIDERS_KEY, CANONICAL_KEY, 'seed-meta:seismology:earthquakes']) {
    assert.equal(new Map(late.captured.store).get(key), new Map(previous).get(key), `${key} belongs to the newer run`);
  }
});

test('withdrawing the only event is remembered, so a later outage cannot bring it back', () => {
  const options = { onlyEmsc: true };
  const first = runSeeder([], NOW, 'ok', false, options).captured.store;
  const withdrawn = runSeeder(first, NOW + 5 * MIN, 'ok', false, { ...options, emscMode: 'withdrawn' });
  assert.equal(withdrawn.status, 0, withdrawn.stdout + withdrawn.stderr);
  const corrected = storedProviders(new Map(withdrawn.captured.store)).emsc;
  assert.deepEqual(corrected.earthquakes, []);
  assert.equal(corrected.fetchedAt, NOW + 5 * MIN);
  const outage = runSeeder(withdrawn.captured.store, NOW + 10 * MIN, 'ok', false, { ...options, emscMode: 'fail' });
  assert.equal(outage.status, 0, outage.stdout + outage.stderr);
  const retained = storedProviders(new Map(outage.captured.store)).emsc;
  assert.deepEqual(retained.earthquakes, []);
  assert.equal(retained.fetchedAt, corrected.fetchedAt);
  assert.equal(retained.firstFailureAt, NOW + 10 * MIN);
});

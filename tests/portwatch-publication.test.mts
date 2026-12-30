import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test, { describe } from 'node:test';
import { createCountryResolvers } from '../scripts/_country-resolver.mjs';
import {
  PORTWATCH_CONTENT_FRESHNESS_CADENCE_MINUTES,
  PORTWATCH_MAX_CACHE_AGE_MS,
} from '../scripts/_portwatch-content-freshness.mjs';
import { __testing__ } from '../api/health.js';
import { getCountryPortActivity } from '../server/worldmonitor/intelligence/v1/get-country-port-activity';
import { installRedis } from './helpers/fake-upstash-redis.mts';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const PREFIX = 'supply_chain:portwatch-ports:v1:';
const CANONICAL = `${PREFIX}_countries`;
const META = 'seed-meta:supply_chain:portwatch-ports';
const DAY = 86_400_000;
const NOW = Date.parse('2026-09-10T00:00:00Z');
const countries = [...createCountryResolvers().iso3ToIso2.entries()]
  .sort(([a], [b]) => a.localeCompare(b)).slice(0, 174);

function fixtures() {
  const result: Record<string, any> = {
    [CANONICAL]: countries.slice(0, 168).map(([, iso2]) => iso2),
    [META]: { fetchedAt: NOW - DAY / 2, recordCount: 168, contentFreshness: { preserved: true } },
  };
  for (const [index, [, iso2]] of countries.entries()) {
    result[`${PREFIX}${iso2}`] = {
      iso2, ports: [{ portId: iso2, tankerCalls30d: 12 }],
      fetchedAt: new Date(NOW - DAY).toISOString(),
      cacheWrittenAt: index < 144 ? NOW - 7 * DAY : NOW - DAY,
      contentAsOfChangedAt: NOW - DAY,
      asof: index >= 170 ? '2026-09-09' : '2026-09-08',
    };
  }
  return result;
}

// Execute the real entry point with only HTTP/Redis and the clock substituted.
// A minimal child environment excludes local credentials and proxy transports.
function runProducer(input: Record<string, any>, mode = 'complete', now = NOW, corruptRaw?: string) {
  const code = `
    import { installRedis } from './tests/helpers/fake-upstash-redis.mts';
    let now = ${now};
    const RealDate = Date;
    globalThis.Date = class extends RealDate {
      constructor(...args) { super(...(args.length ? args : [now])); }
      static now() { return now; }
    };
    const realTimeout = setTimeout;
    // Collapse the seeder's cooldowns so a run under test costs no wall time.
    //
    // Keyed on the RANGE rather than a list of literals: every cooldown the
    // seeder can sleep for -- the baseline inter-batch gap, the per-country
    // rate-limit retry, and the #8501 escalations -- lies between
    // BATCH_BACKOFF_MS (5s) and MAX_RATE_LIMITED_BATCH_BACKOFF_MS (40s). The
    // run budget clamps a gap to arbitrary values inside that band (e.g. 30s
    // once 35s of the 60s budget is spent), so a literal list silently misses
    // one and the suite really sleeps. PER_COUNTRY_TIMEOUT_MS (90s) is above
    // the band and stays a real timer, which is what makes the wrap meaningful.
    globalThis.setTimeout = (fn, ms, ...args) => {
      if (ms >= 5000 && ms <= 40000) { queueMicrotask(() => fn(...args)); return 0; }
      return realTimeout(fn, ms, ...args);
    };
    const state = installRedis(${JSON.stringify(input)});
    const countries = ${JSON.stringify(countries)};
    const mode = ${JSON.stringify(mode)};
    const corruptRaw = ${JSON.stringify(corruptRaw) ?? 'undefined'};
    if (corruptRaw !== undefined) state.redis.set('${PREFIX}' + countries[0][1], corruptRaw);
    const currentDate = mode === 'moving'
      ? new RealDate(now - 86400000).toISOString().slice(0, 10) : '2026-09-09';
    const EXPORT_EDIT = now - 3600000;
    const exportDate = mode === 'export-trailing-older' ? '2026-09-01' : '2026-09-09';
    const requests = [];
    const activityCountries = new Set();
    globalThis.fetch = async (url, init) => {
      const u = new URL(url);
      if (u.origin === 'https://redis.example') {
        if (mode.startsWith('cache-read-') && u.pathname === '/pipeline'
          && JSON.parse(init.body).some(([verb]) => verb === 'GET')) {
          if (mode === 'cache-read-transport') throw new TypeError('fetch failed');
          const replies = JSON.parse(init.body).map(() => ({ result: null }));
          if (mode === 'cache-read-short') return Response.json(replies.slice(1));
          if (mode === 'cache-read-envelope') return Response.json({ result: replies });
          replies[0] = mode === 'cache-read-missing' ? {}
            : mode === 'cache-read-type' ? { result: 42 } : { error: 'ERR read failed' };
          return Response.json(replies);
        }
        if (mode === 'canonical-expired' && u.pathname === '/pipeline'
          && JSON.parse(init.body).some(([verb]) => verb === 'EXPIRE')) {
          state.redis.delete('${CANONICAL}');
        }
        if (mode === 'reference-page-country-unconfirmed' && u.pathname === '/pipeline'
          && JSON.parse(init.body).some(([verb]) => verb === 'EXPIRE')) {
          const response = await state.fetchImpl(url, init);
          const results = await response.json();
          results[results.length - 1] = {};
          return Response.json(results);
        }
        if (mode === 'canonical-unconfirmed' && u.pathname === '/pipeline'
          && JSON.parse(init.body).some(([verb]) => verb === 'EXPIRE')) {
          const response = await state.fetchImpl(url, init);
          const results = await response.json();
          results[0] = {};
          return Response.json(results);
        }
        if (u.pathname === '/multi-exec') {
          if (mode === 'transaction-rejected') return Response.json({ error: 'write rejected' }, { status: 503 });
          const response = await state.fetchImpl(url, init);
          if (mode === 'transaction-ambiguous') return Response.json({});
          console.log('TEST transaction confirmed');
          return response;
        }
        return state.fetchImpl(url, init);
      }
      if (!u.hostname.endsWith('arcgis.com')) throw new Error('Unexpected URL: ' + url);
      // The Hub's CSV exports of the reference and activity layers. Absent
      // unless the mode serves them, which leaves every other mode on queries.
      if (u.hostname === 'hub.arcgis.com') {
        if (!mode.startsWith('export-')) return new Response('not found', { status: 404 });
        const isRefs = u.pathname.includes('acc668d199d1472abaaf2467133d4ca4');
        if (mode === 'export-refs-trailing' && !isRefs) return new Response('not found', { status: 404 });
        const day = (back) => new RealDate(RealDate.parse(exportDate) - back * 86400000).toISOString().slice(0, 10).replaceAll('-', '/');
        const served = countries.filter((_, i) => !(mode === 'export-absent' && i === 5));
        const lines = isRefs
          ? ['portid,fullname,ISO3,lat,lon', ...countries.map(([iso3, iso2]) => iso2 + ',"Port, ' + iso2 + '",' + iso3 + ',1,2'),
            ...(mode === 'export-port-missing' ? ['XX-2,"Second",' + countries[5][0] + ',1,2'] : [])]
          : ['date,portid,portname,ISO3,portcalls_tanker,import_tanker,export_tanker', ...served.flatMap(([iso3, iso2]) =>
            Array.from({ length: 61 }, (_, back) => 60 - back).map((back) => [day(back), iso2, '"Port, ' + iso2 + '"', iso3, 1, 10, 20].join(',')))];
        const csv = '\\uFEFF' + lines.join('\\r\\n') + '\\r\\n';
        return new Response(csv, { headers: { ...(mode === 'export-no-length' ? {} : { 'content-length': String(new TextEncoder().encode(csv).length) }), 'x-amz-meta-contentlastmodified': new RealDate(EXPORT_EDIT).toISOString() } });
      }
      if (mode.startsWith('export-') && !u.pathname.endsWith('/query')) {
        return Response.json({
          fields: [{ name: 'date', type: 'esriFieldTypeDateOnly' }],
          editingInfo: { dataLastEditDate: EXPORT_EDIT + (mode.startsWith('export-trailing') || mode === 'export-refs-trailing' ? 60000 : 0) },
        });
      }
      requests.push(u.search);
      if (mode === 'export-absent' && u.searchParams.has('returnCountOnly')) return Response.json({ count: 0 });
      const exportQueryable = mode === 'export-port-missing' || (mode === 'export-refs-trailing' && !u.pathname.includes('PortWatch_ports_database')) || (mode.startsWith('export-trailing') && u.pathname.includes('PortWatch_ports_database'));
      if (mode.startsWith('export-') && !exportQueryable) {
        return Response.json({ error: { code: 429, message: 'Unable to perform query. Too many requests.' } });
      }
      if (!u.pathname.endsWith('/query')) return Response.json({ fields: [{ name: 'date', type: 'esriFieldTypeDateOnly' }] });
      const offset = Number(u.searchParams.get('resultOffset'));
      if (u.pathname.includes('PortWatch_ports_database')) {
        if (offset > 0 && mode.startsWith('reference-page')) return Response.json({ exceededTransferLimit: true });
        const page = countries.slice(offset, offset + 100);
        return Response.json({ features: page.map(([iso3, iso2]) => ({ attributes: { portid: iso2, ISO3: iso3, lat: 1, lon: 2 } })), exceededTransferLimit: offset + page.length < countries.length });
      }
      const where = u.searchParams.get('where');
      const iso3 = where.match(/ISO3='([^']+)'/)[1];
      const iso2 = countries.find(([code]) => code === iso3)[1];
      if (u.searchParams.has('outStatistics')) return Response.json({ features: [{ attributes: { max_date: mode === 'zero' ? null : currentDate } }] });
      if (mode.startsWith('expiry-during-')) {
        activityCountries.add(iso2);
        if (activityCountries.size > (mode === 'expiry-during-first-batch' ? 0 : 6)) now = ${now} + 1000;
        if (iso3 !== countries[1][0]) return Response.json({ error: { code: 400, message: 'Cannot perform query. Invalid query parameters.' } });
      }
      // #8501: ArcGIS answers a throttled activity query with HTTP 200 and an
      // error body. Throttle 7 of every 8 countries so batch 1 clears the
      // circuit-breaker's trip rate while a minority still lands -- the shape
      // of the 2026-09-22 incident, where 6 of 30 cold fetches got through.
      if (mode === 'rate-limited'
        && countries.findIndex(([code]) => code === iso3) % 8 !== 0) {
        return Response.json({ error: { code: 429, message: 'Unable to perform query. Too many requests.' } });
      }
      // 2026-10-27..31: intermittent ArcGIS 400 on the same 7 of every 8 countries.
      if (mode === 'invalid-query'
        && countries.findIndex(([code]) => code === iso3) % 8 !== 0) {
        return Response.json({ error: { code: 400, message: 'Cannot perform query. Invalid query parameters.' } });
      }
      if (mode === 'corrupt-failure' && iso3 === countries[0][0]) return Response.json({ features: [null] });
      if (mode === 'zero') return Response.json({ features: [], exceededTransferLimit: false });
      if (mode === 'activity-page' && iso3 === countries[0][0] && !where.includes('<=')) {
        if (offset > 0) return Response.json({ features: [], exceededTransferLimit: true });
        return Response.json({ features: [{ attributes: { portid: iso2, date: '2026-09-09', portcalls_tanker: 99 } }], exceededTransferLimit: true });
      }
      const newPort = mode === 'export-refs-trailing' && iso3 === countries[0][0]
        ? [{ attributes: { portid: 'new-port', ISO3: iso3, date: currentDate, portcalls_tanker: 9 } }] : [];
      return Response.json({ features: [...newPort, { attributes: { portid: iso2, ISO3: iso3, date: where.includes('<=') ? new RealDate(now - 40 * 86400000).toISOString().slice(0, 10) : currentDate, portcalls_tanker: 1, import_tanker: 0, export_tanker: 0 } }], exceededTransferLimit: false });
    };
    const producer = await import('./scripts/seed-portwatch-port-activity.mjs');
    let error = null;
    let publishBlocked = false;
    try { publishBlocked = (await producer.main())?.publishBlocked === true; }
    catch (e) { error = e.message; }
    console.log('RESULT ' + JSON.stringify({ error, publishBlocked, requests,
      rawRedis: Object.fromEntries(state.redis),
      redis: Object.fromEntries([...state.redis].map(([key, value]) => {
        try { return [key, JSON.parse(value)]; } catch { return [key, value]; }
      })),
    }));
  `;
  return new Promise<any>((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '--eval', code], {
      cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'],
      env: { PATH: process.env.PATH, NODE_TEST_CONTEXT: 'child-v8' },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    const killTimer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 20_000);
    killTimer.unref();
    child.on('error', (err) => {
      clearTimeout(killTimer);
      reject(err);
    });
    child.on('close', (status) => {
      clearTimeout(killTimer);
      try {
        assert.equal(status, 0, stderr);
        const line = stdout.split('\n').find((entry) => entry.startsWith('RESULT '));
        assert.ok(line, stdout + stderr);
        resolve({ ...JSON.parse(line.slice(7)), logs: stdout + stderr });
      } catch (err) {
        reject(err);
      }
    });
  });
}

function health(redis: Record<string, any>, now = NOW) {
  return __testing__.classifyKey('portwatchPortActivity', CANONICAL, {}, {
    keyStrens: new Map([[CANONICAL, JSON.stringify(redis[CANONICAL]).length]]),
    keyErrors: new Map(), keyMetaErrors: new Map(),
    keyMetaValues: new Map([[META, JSON.stringify(redis[META])]]), now,
  });
}

// Save the real globals once per test. A second read in the same test would
// otherwise save the first read's fakes, and its cleanup (run after the first)
// would reinstall them for every later test.
const readerGlobalsSaved = new WeakSet<object>();

async function readCountry(t: any, redis: Record<string, any>, code: string, now = NOW) {
  if (!readerGlobalsSaved.has(t)) {
    readerGlobalsSaved.add(t);
    const realFetch = globalThis.fetch;
    const realNow = Date.now;
    const env = { ...process.env };
    t.after(() => { globalThis.fetch = realFetch; Date.now = realNow; process.env = env; });
  }
  installRedis(redis);
  Date.now = () => now;
  return getCountryPortActivity({} as never, { countryCode: code });
}

// Serialize isolated reader checks that run inside the concurrent suite so
// temporary process-wide fetch/Date/env swaps never overlap.
let readerMutex: Promise<unknown> = Promise.resolve();
async function readCountryIsolated(redis: Record<string, any>, code: string, now = NOW) {
  const run = readerMutex.then(async () => {
    const realFetch = globalThis.fetch;
    const realNow = Date.now;
    const env = { ...process.env };
    try {
      installRedis(redis);
      Date.now = () => now;
      return await getCountryPortActivity({} as never, { countryCode: code });
    } finally {
      globalThis.fetch = realFetch;
      Date.now = realNow;
      process.env = env;
    }
  });
  readerMutex = run.catch(() => {});
  return run;
}

test('natural 168-to-60 expiry cliff preserves publication and reports incomplete recovery', async (t) => {
  const input = fixtures();
  const result = await runProducer(input);
  // Countries fell out of coverage, but last-good is retained: publish-blocked
  // (bundle exit 0) with /api/health owning the alarm, not a Railway crash.
  assert.equal(result.error, null);
  assert.equal(result.publishBlocked, true);
  assert.match(result.logs, /COVERAGE SHORTFALL: usable coverage 90\/174/);
  assert.match(result.logs, /90\/174 usable countries/);
  assert.doesNotMatch(result.logs, /Seeded 90 countries/);
  assert.match(result.logs, /60 usable country payloads assembled.*persistence pending/);
  assert.match(result.logs, /Recovery state saved; canonical list retained at 168 countries; usable coverage 90\/174; full publication blocked; 0 unresolved refresh failures/);
  assert.match(result.logs, /TEST transaction confirmed/);
  assert.ok(result.logs.indexOf('TEST transaction confirmed') < result.logs.indexOf('Recovery state saved'));
  assert.doesNotMatch(result.logs, /countries published|unpublished countries|asof behind/);
  assert.deepEqual(result.redis[CANONICAL], input[CANONICAL]);
  assert.equal(result.redis[META].fetchedAt, input[META].fetchedAt);
  assert.equal(result.redis[META].recordCount, 168);
  assert.deepEqual(result.redis[META].contentFreshness, input[META].contentFreshness);
  assert.equal(result.redis[META].coverage.published, 90);
  assert.equal(result.redis[META].coverage.refreshFailures.length, 0);
  assert.equal(result.redis[META].sourceState, 'error');
  assert.equal(result.redis[META].lastAttemptAt, NOW);
  assert.equal(health(result.redis).status, 'SEED_ERROR');
  assert.equal(health(result.redis).errorCode, 'PORTWATCH_COVERAGE_PARTIAL');
  assert.equal(health(result.redis).coverage.status, 'partial');
  const retained = countries[150][1];
  const response = await readCountry(t, result.redis, retained);
  assert.equal(response.available, true);
  assert.equal(response.stale, false);
  assert.equal(response.fetchedAt, input[`${PREFIX}${retained}`].fetchedAt);
  assert.equal(response.dataAsOf, input[`${PREFIX}${retained}`].asof);
  assert.equal(response.ports[0]?.importTankerTonnes, response.ports[0]?.importTankerDwt);
  assert.equal(response.ports[0]?.exportTankerTonnes, response.ports[0]?.exportTankerDwt);
  // A country that crossed seven days is a coverage gap for health (above),
  // but its last data is still under its key and the canonical list still
  // names it, so the API serves it marked stale instead of a blank panel.
  const expired = result.redis[CANONICAL].find((iso2: string) =>
    result.redis[`${PREFIX}${iso2}`]?.cacheWrittenAt <= NOW - 7 * DAY);
  assert.ok(expired, 'the run leaves expired countries in the held canonical list');
  const expiredResponse = await readCountry(t, result.redis, expired);
  assert.equal(expiredResponse.available, true);
  assert.equal(expiredResponse.stale, true);
  assert.equal(expiredResponse.ports.length, 1);
  process.env.WORLDMONITOR_VALID_KEYS = 'test-key';
  const { handleSeedHealth } = await import('../api/seed-health.js');
  const seedHealthResponse = await handleSeedHealth(new Request('https://api.worldmonitor.app/api/seed-health', {
    headers: { 'X-WorldMonitor-Key': 'test-key' },
  }), { now: NOW });
  const entry = (await seedHealthResponse.json()).seeds['supply_chain:portwatch-ports'];
  assert.equal(entry.status, 'error');
  assert.equal(entry.recordCount, 168);
  Date.now = () => NOW + 7 * DAY;
  const aged = await getCountryPortActivity({} as never, { countryCode: retained });
  assert.equal(aged.available, true);
  assert.equal(aged.stale, true);
  Date.now = () => NOW + 30 * DAY;
  assert.equal((await getCountryPortActivity({} as never, { countryCode: retained })).available, false);
});

describe('portwatch publication', { concurrency: 6 }, () => {
test('reference-page failure records diagnostics without replacing last-good keys', async () => {
  const input = fixtures();
  const result = await runProducer(input, 'reference-page');
  assert.equal(result.error, null);
  assert.equal(result.publishBlocked, true);
  assert.match(result.logs, /UPSTREAM FAILURE: ArcGIS incomplete page/);
  assert.deepEqual(result.redis[CANONICAL], input[CANONICAL]);
  assert.equal(result.redis[META].fetchedAt, input[META].fetchedAt);
  assert.equal(result.redis[META].errorCode, 'PORTWATCH_INCOMPLETE_PAGE');
  // No crash means health must carry the alarm.
  assert.equal(health(result.redis).status, 'SEED_ERROR');
  assert.equal(health(result.redis).errorCode, 'PORTWATCH_INCOMPLETE_PAGE');
  assert.equal(result.redis[META].coverage.completionRatio, null);
  for (const [, code] of countries) assert.deepEqual(result.redis[`${PREFIX}${code}`], input[`${PREFIX}${code}`]);
});

// The upstream path writes only seed-meta, so every prior country key survives
// solely on its TTL extension. Redis failing to confirm one is our fault and
// stays a crash (PR #9959 review). A key EXPIRE reports missing (0) is not a
// write failure, and a crash would not bring it back.
test('an upstream failure with an unconfirmed country TTL extension stays a crash', async () => {
  const input = fixtures();
  const result = await runProducer(input, 'reference-page-country-unconfirmed');
  assert.match(result.error, /incomplete page/);
  assert.equal(result.publishBlocked, false);
  assert.match(result.logs, /TTL extension unconfirmed for 1 key/);
});

test('a failed first run does not invent a successful observation timestamp', async () => {
  const result = await runProducer({}, 'reference-page');
  assert.equal(result.error, null);
  assert.equal(result.publishBlocked, true);
  assert.equal(result.redis[CANONICAL], undefined);
  assert.equal(result.redis[META].fetchedAt, undefined);
  assert.equal(result.redis[META].recordCount, undefined);
  assert.equal(result.redis[META].sourceState, 'error');
});

test('a bad second activity page retains the entire country payload and success clocks', async (t) => {
  const input = fixtures();
  // Expired countries now outrank every published one for cold-fetch slots, so
  // keep the whole fixture published; otherwise the 144 expired fixtures take
  // all 30 slots and the country under test is never fetched.
  for (const [, iso2] of countries) input[`${PREFIX}${iso2}`].cacheWrittenAt = NOW - DAY;
  const code = countries[0][1];
  input[`${PREFIX}${code}`].refreshAttemptedAt = 1;
  const result = await runProducer(input, 'activity-page');
  const retained = result.redis[`${PREFIX}${code}`];
  assert.deepEqual(retained.ports, input[`${PREFIX}${code}`].ports);
  assert.equal(retained.cacheWrittenAt, input[`${PREFIX}${code}`].cacheWrittenAt);
  assert.equal(retained.refreshFailure.code, 'incomplete_page');
  assert.equal(retained.refreshAttemptedAt, NOW);
  assert.equal(result.redis[META].fetchedAt, input[META].fetchedAt);
  assert.ok(result.redis[META].coverage.refreshFailures.some((entry: any) => entry.iso2 === code && entry.code === 'incomplete_page'));
  assert.equal((await readCountryIsolated(result.redis, code)).ports[0].tankerCalls30d, 12);
});

for (const mode of ['expiry-during-first-batch', 'expiry-during-later-batches']) {
  test(`${mode} excludes expired coverage without rewriting last-good clocks`, async () => {
    const input = fixtures();
    for (const [, code] of countries) {
      input[`${PREFIX}${code}`].cacheWrittenAt = NOW - DAY;
      input[`${PREFIX}${code}`].asof = '2026-09-08';
      input[`${PREFIX}${code}`].refreshFailure = { code: 'invalid_query', consecutiveFailures: 4, lastAttemptAt: NOW - DAY / 2 };
    }
    const failed = countries[0][1];
    const deferred = countries.at(-1)![1];
    const expiring = [...countries.slice(0, 31).map(([, code]) => code), deferred];
    for (const code of expiring) input[`${PREFIX}${code}`].cacheWrittenAt = NOW - 7 * DAY + 1000;
    input[`${PREFIX}${failed}`].cacheWrittenAt--;
    input[`${PREFIX}${failed}`].refreshAttemptedAt = 1;
    input[`${PREFIX}${deferred}`].refreshAttemptedAt = NOW;

    const result = await runProducer(input, mode);
    assert.equal(result.error, null);
    assert.equal(result.publishBlocked, true);
    const coverage = result.redis[META].coverage;
    const expired = expiring.filter((code) => code !== countries[1][1]).sort();
    assert.equal(coverage.published, 143, '31 countries reach the seven-day limit without a successful refresh');
    assert.equal(coverage.complete, false);
    assert.deepEqual(coverage.missingCountries, expired);
    assert.equal(coverage.retainedCountryCount, 142);
    assert.equal(coverage.currentCountryCount, 1);
    assert.equal(coverage.oldestCountryCacheWrittenAt, NOW - DAY);
    assert.match(result.logs, /142 stale-served, 31 expired, 0 missing/);
    for (const code of [failed, deferred]) {
      const retained = result.redis[`${PREFIX}${code}`];
      for (const key of ['ports', 'cacheWrittenAt', 'fetchedAt', 'asof', 'contentAsOfChangedAt']) {
        assert.deepEqual(retained[key], input[`${PREFIX}${code}`][key], `${code} preserves ${key}`);
      }
    }
    assert.equal(result.redis[`${PREFIX}${failed}`].refreshAttemptedAt, NOW, 'the failed attempt started before expiry');
    assert.equal(result.redis[`${PREFIX}${deferred}`].refreshAttemptedAt, NOW, 'deferral does not advance the attempt cursor');
    assert.deepEqual(result.redis[`${PREFIX}${deferred}`].refreshFailure, input[`${PREFIX}${deferred}`].refreshFailure);
    assert.deepEqual(result.redis[CANONICAL], input[CANONICAL]);
    assert.equal(result.redis[META].fetchedAt, input[META].fetchedAt);
  });
}

// cache-read-transport: the cache GET's fetch itself rejects with the same
// `TypeError('fetch failed')` an ArcGIS transport failure throws. It is still
// our Redis fault, so it must stay a crash rather than ride the upstream
// publish-blocked path (PR #9959 review).
for (const mode of ['cache-read-failure', 'cache-read-short', 'cache-read-envelope', 'cache-read-missing', 'cache-read-type', 'cache-read-transport']) {
  test(`${mode} cannot erase an unreadable last-good country`, async () => {
    const input = fixtures();
    const result = await runProducer(input, mode);
    assert.match(result.error, /cache read|Redis pipeline/);
    assert.equal(result.publishBlocked, false);
    for (const [, code] of countries) assert.deepEqual(result.redis[`${PREFIX}${code}`], input[`${PREFIX}${code}`]);
    assert.equal(result.redis[META].fetchedAt, input[META].fetchedAt);
    assert.equal(result.redis[META].sourceState, 'error');
  });
}

for (const raw of ['{broken', 'null', '[]']) {
  test(`confirmed corrupt country ${raw} is replaced only after validated recovery`, async () => {
    const input = fixtures();
    const key = `${PREFIX}${countries[0][1]}`;
    const failed = await runProducer(input, 'corrupt-failure', NOW, raw);
    assert.equal(failed.error, null);
    assert.equal(failed.publishBlocked, true);
    assert.equal(failed.rawRedis[key], raw, 'failed repair must preserve original bytes');
    assert.equal(failed.redis[META].fetchedAt, input[META].fetchedAt);
    assert.ok(countries.some(([, code]) => code !== countries[0][1]
      && failed.redis[`${PREFIX}${code}`].cacheWrittenAt === NOW), 'other countries must refresh');
    const repaired = await runProducer(failed.redis, 'complete', NOW + DAY / 8, raw);
    assert.equal(repaired.redis[key].cacheWrittenAt, NOW + DAY / 8);
    assert.ok(repaired.redis[key].ports.length > 0);
  });
}

test('deferred corrupt countries retain their exact stored value', async () => {
  const input = fixtures();
  for (const [, code] of countries) input[`${PREFIX}${code}`] = [];
  const result = await runProducer(input);
  const deferred = countries.filter(([, code]) => Array.isArray(result.redis[`${PREFIX}${code}`]));
  assert.equal(deferred.length, 114);
  for (const [, code] of deferred) assert.equal(result.rawRedis[`${PREFIX}${code}`], '[]');
});

test('one persistently corrupt country cannot stop healthy country recovery', async () => {
  const input = fixtures();
  for (const [, code] of countries) input[`${PREFIX}${code}`].asof = '2026-09-08';
  const key = `${PREFIX}${countries[0][1]}`;
  input[key] = [];
  let state = input;
  for (let run = 0; run < 7; run++) {
    const now = NOW + run * PORTWATCH_CONTENT_FRESHNESS_CADENCE_MINUTES * 60_000;
    const result = await runProducer(state, 'corrupt-failure', now);
    state = result.redis;
    assert.equal(result.rawRedis[key], '[]');
    assert.deepEqual(state[CANONICAL], input[CANONICAL]);
    assert.equal(state[META].fetchedAt, input[META].fetchedAt);
  }
  for (const [, code] of countries.slice(1)) {
    assert.ok(state[`${PREFIX}${code}`].cacheWrittenAt >= NOW, `${code} must recover`);
  }
});

test('a queue below the cold-fetch cap still dispatches the expired country first', async () => {
  // The dispatch deadline can cut any queue short, so ordering cannot depend on
  // the queue being long enough to truncate.
  const input = fixtures();
  const queued = countries.slice(0, 40);
  for (const [index, [, iso2]] of countries.entries()) {
    input[`${PREFIX}${iso2}`].cacheWrittenAt = NOW - DAY;
    input[`${PREFIX}${iso2}`].asof = index < queued.length ? '2026-09-08' : '2026-09-09';
  }
  const [expiredIso3, expiredIso2] = queued[queued.length - 1];
  input[`${PREFIX}${expiredIso2}`].cacheWrittenAt = NOW - 8 * DAY;
  const result = await runProducer(input);
  const dispatched = [...new Set(result.requests.map((query: string) => new URLSearchParams(query))
    .filter((query: URLSearchParams) => query.get('where')?.startsWith('ISO3=') && !query.has('outStatistics'))
    .map((query: URLSearchParams) => query.get('where')!.match(/ISO3='([^']+)'/)![1]))];
  assert.equal(dispatched.length, queued.length, 'every queued country is fetched');
  assert.ok(dispatched.slice(0, 6).includes(expiredIso3),
    `${expiredIso3} is out of coverage and must be in the first batch, got ${dispatched.slice(0, 6).join(',')}`);
});

test('a corrupt cached country outranks countries that are still published', async () => {
  // ports: [] without zeroActivity is unusable, so the country is out of
  // coverage even though its cache timestamp is recent.
  const input = fixtures();
  const queued = countries.slice(0, 40);
  for (const [index, [, iso2]] of countries.entries()) {
    input[`${PREFIX}${iso2}`].cacheWrittenAt = NOW - 6.5 * DAY;
    input[`${PREFIX}${iso2}`].asof = index < queued.length ? '2026-09-08' : '2026-09-09';
  }
  const [corruptIso3, corruptIso2] = queued[queued.length - 1];
  input[`${PREFIX}${corruptIso2}`].cacheWrittenAt = NOW - DAY;
  input[`${PREFIX}${corruptIso2}`].ports = [];
  const result = await runProducer(input);
  const dispatched = [...new Set(result.requests.map((query: string) => new URLSearchParams(query))
    .filter((query: URLSearchParams) => query.get('where')?.startsWith('ISO3=') && !query.has('outStatistics'))
    .map((query: URLSearchParams) => query.get('where')!.match(/ISO3='([^']+)'/)![1]))];
  assert.ok(dispatched.slice(0, 6).includes(corruptIso3),
    `${corruptIso3} is out of coverage and must be in the first batch, got ${dispatched.slice(0, 6).join(',')}`);
});

test('12-hour rolling recovery stays complete across daily advances within the original traffic cap', async () => {
  let state = fixtures();
  const cadenceMs = PORTWATCH_CONTENT_FRESHNESS_CADENCE_MINUTES * 60_000;
  assert.equal(cadenceMs, DAY / 2);
  let recovered = false;
  let successfulRuns = 0;
  for (let run = 0; run < 20; run++) {
    // Miss scheduled runs during both initial recovery and steady state.
    if (run === 6 || run === 14) continue;
    const now = NOW + run * cadenceMs;
    const result = await runProducer(state, 'moving', now);
    const activityRequests = result.requests.map((query: string) => new URLSearchParams(query))
      .filter((query: URLSearchParams) => query.get('where')?.startsWith('ISO3=') && !query.has('outStatistics'));
    const refreshed = new Set(activityRequests.map((query: URLSearchParams) => query.get('where')!.match(/ISO3='([^']+)'/)![1]));
    // Steady state keeps the original 30-country cap. Only a run that starts
    // with countries out of coverage may queue the 60-country recovery depth.
    const cap = recovered ? 30 : 60;
    assert.ok(refreshed.size <= cap, `attempt at most ${cap} countries in this run`);
    assert.ok(activityRequests.length <= cap * 2, 'two one-page windows per country, no duplicate activity requests');
    assert.equal(result.error, null, 'an upstream shortfall is publish-blocked, never a crash');
    if (result.publishBlocked) {
      assert.equal(recovered, false, 'daily updates must not invalidate recovered coverage');
      assert.deepEqual(result.redis[CANONICAL], state[CANONICAL]);
      assert.equal(result.redis[META].fetchedAt, state[META].fetchedAt);
    } else {
      recovered = true;
      successfulRuns++;
      assert.equal(result.redis[META].recordCount, 174);
      assert.equal(result.redis[META].coverage.complete, true);
      assert.deepEqual(result.redis[META].coverage.refreshFailures, []);
      const coverage = result.redis[META].coverage;
      assert.equal(coverage.currentCountryCount + coverage.retainedCountryCount, 174);
      assert.ok(coverage.retainedCountryCount > 0, 'allow useful retained data as the source moves');
      assert.ok(now - coverage.oldestCountryCacheWrittenAt < 7 * DAY);
      assert.equal(health(result.redis, now).status, 'OK');
      assert.equal(health(result.redis, now).coverage.retainedCountryCount, coverage.retainedCountryCount);
      for (const [iso3, code] of countries) {
        const payload = result.redis[`${PREFIX}${code}`];
        assert.ok(now - payload.cacheWrittenAt < 7 * DAY);
        if (!refreshed.has(iso3)) {
          for (const field of ['fetchedAt', 'cacheWrittenAt', 'contentAsOfChangedAt', 'asof']) {
            assert.equal(payload[field], state[`${PREFIX}${code}`][field], `retention must preserve ${field}`);
          }
        }
      }
    }
    state = result.redis;
  }
  assert.ok(successfulRuns >= 10, 'recover within a rotation and remain complete over multiple rotations');
});

test('the 120-of-174 crash backlog recovers through persisted bounded batches', async () => {
  let state = fixtures();
  for (const [index, [, code]] of countries.entries()) {
    state[`${PREFIX}${code}`].cacheWrittenAt = NOW - (index < 84 ? 8 : 1) * DAY;
    state[`${PREFIX}${code}`].asof = index >= 84 && index < 148 ? '2026-09-09' : '2026-09-08';
  }
  for (const [run, covered] of [150, 174].entries()) {
    const now = NOW + run * PORTWATCH_CONTENT_FRESHNESS_CADENCE_MINUTES * 60_000;
    const result = await runProducer(state, 'complete', now);
    assert.equal(result.redis[META].coverage.published, covered);
    if (covered < 174) {
      assert.equal(result.error, null);
      assert.equal(result.publishBlocked, true);
      assert.deepEqual(result.redis[CANONICAL], state[CANONICAL]);
      assert.equal(result.redis[META].fetchedAt, state[META].fetchedAt);
    } else {
      assert.equal(result.error, null);
      assert.equal(result.redis[META].sourceState, 'ok');
      assert.equal(result.redis[META].fetchedAt, now);
    }
    state = result.redis;
  }
});

test('unchanged upstream stays covered across cache expiry without exceeding the refresh cap', async () => {
  let state = fixtures();
  state[CANONICAL] = countries.map(([, code]) => code);
  for (const [, code] of countries) {
    const payload = state[`${PREFIX}${code}`];
    payload.cacheWrittenAt = NOW;
    payload.fetchedAt = new Date(NOW).toISOString();
    payload.asof = '2026-09-09';
    payload.contentAsOfChangedAt = NOW - 10 * DAY;
  }
  const cadenceMs = PORTWATCH_CONTENT_FRESHNESS_CADENCE_MINUTES * 60_000;
  for (let run = 0; run < 30; run++) {
    if (run === 9 || run === 22) continue;
    const now = NOW + run * cadenceMs;
    const result = await runProducer(state, 'complete', now);
    assert.equal(result.error, null, `run ${run}: ${result.redis[META].coverage.published}/174 covered`);
    assert.equal(result.redis[META].coverage.published, 174);
    const activityRequests = result.requests.map((query: string) => new URLSearchParams(query))
      .filter((query: URLSearchParams) => query.get('where')?.startsWith('ISO3=') && !query.has('outStatistics'));
    assert.ok(activityRequests.length <= 60, 'retain the 30-country, two-window cap');
    for (const [, code] of countries) {
      const payload = result.redis[`${PREFIX}${code}`];
      assert.ok(now - payload.cacheWrittenAt < 7 * DAY, `${code} expired at run ${run}`);
      assert.equal(payload.contentAsOfChangedAt, NOW - 10 * DAY, 'refetch must not renew frozen content');
    }
    state = result.redis;
  }
});

test('a deferred refresh failure cannot be hidden by otherwise complete retained coverage', async () => {
  const input = fixtures();
  for (const [, code] of countries) {
    input[`${PREFIX}${code}`].cacheWrittenAt = NOW - DAY;
    input[`${PREFIX}${code}`].asof = '2026-09-08';
  }
  const code = countries[0][1];
  input[`${PREFIX}${code}`].refreshAttemptedAt = 1;
  const failed = await runProducer(input, 'activity-page');
  // #8501: a refresh failure with every country still usable blocks publication
  // without crashing. The canonical list is retained, the failure is recorded,
  // and the run exits publish-blocked — not exit 1 twice a day.
  assert.equal(failed.error, null);
  assert.equal(failed.publishBlocked, true);
  assert.match(failed.logs, /ROTATION INCOMPLETE: 1 of 174 countries failed to refresh/);
  assert.equal(failed.redis[META].coverage.published, 174);
  assert.equal(failed.redis[META].sourceState, 'error');
  assert.match(failed.logs, /usable coverage 174\/174; full publication blocked; 1 unresolved refresh failures/);
  // Countries at the cache cliff outrank a failed country, so this cohort
  // fills every cold-fetch slot and the failure stays deferred.
  const deferredAt = NOW + DAY / 2;
  const nearCliff = { ...failed.redis };
  for (const [, other] of countries.slice(1, 31)) {
    nearCliff[`${PREFIX}${other}`] = {
      ...nearCliff[`${PREFIX}${other}`],
      cacheWrittenAt: deferredAt - (PORTWATCH_MAX_CACHE_AGE_MS - 3_600_000),
    };
  }
  const deferred = await runProducer(nearCliff, 'moving', deferredAt);
  assert.equal(deferred.error, null);
  assert.equal(deferred.publishBlocked, true);
  assert.equal(deferred.redis[META].fetchedAt, input[META].fetchedAt);
  assert.ok(deferred.redis[META].coverage.refreshFailures.some((entry: any) => entry.iso2 === code));
  assert.equal(health(deferred.redis, NOW + DAY / 2).status, 'SEED_ERROR');
});

// 2026-11-10: one ArcGIS `Token Required` window failed a run's countries, and
// the next run spent its slots elsewhere because those countries had the
// newest attempt time. The failure must be retried on the next run.
test('the next run retries a failed country first and publishes once it recovers', async () => {
  const input = fixtures();
  for (const [, code] of countries) {
    input[`${PREFIX}${code}`].cacheWrittenAt = NOW - DAY;
    input[`${PREFIX}${code}`].asof = '2026-09-08';
  }
  const code = countries[0][1];
  input[`${PREFIX}${code}`].refreshAttemptedAt = 1;
  const failed = await runProducer(input, 'activity-page');
  assert.equal(failed.publishBlocked, true);
  assert.ok(failed.redis[META].coverage.refreshFailures.some((entry: any) => entry.iso2 === code));
  const recovered = await runProducer(failed.redis, 'moving', NOW + DAY / 2);
  assert.equal(recovered.error, null);
  assert.equal(recovered.publishBlocked, false);
  assert.equal(recovered.redis[`${PREFIX}${code}`].refreshFailure, undefined);
  assert.deepEqual(recovered.redis[META].coverage.refreshFailures, []);
  assert.notEqual(recovered.redis[META].fetchedAt, input[META].fetchedAt);
});

test('unchanged upstream data uses the cache without any activity downloads', async () => {
  const input = fixtures();
  for (const [, code] of countries) {
    input[`${PREFIX}${code}`].cacheWrittenAt = NOW - DAY;
    input[`${PREFIX}${code}`].asof = '2026-09-09';
  }
  const result = await runProducer(input);
  assert.equal(result.error, null);
  const activityRequests = result.requests.map((query: string) => new URLSearchParams(query))
    .filter((query: URLSearchParams) => query.get('where')?.startsWith('ISO3=') && !query.has('outStatistics'));
  assert.equal(activityRequests.length, 0);
  assert.equal(result.redis[META].coverage.currentCountryCount, 174);
  assert.equal(result.redis[META].coverage.retainedCountryCount, 0);
  assert.match(result.logs, /State saved; canonical list advanced to 174 countries; usable coverage 174\/174; 0 unresolved refresh failures/);
  assert.match(result.logs, /TEST transaction confirmed/);
  assert.ok(result.logs.indexOf('TEST transaction confirmed') < result.logs.indexOf('State saved'));
  for (const [, code] of countries) {
    assert.deepEqual(result.redis[`${PREFIX}${code}`], input[`${PREFIX}${code}`]);
  }
});

test('durable rotation replaces the snapshot only after complete validated recovery', async () => {
  const input = fixtures();
  let state = input;
  let recovered = false;
  for (let run = 0; run < 6; run++) {
    const now = NOW + run * PORTWATCH_CONTENT_FRESHNESS_CADENCE_MINUTES * 60_000;
    const result = await runProducer(state, 'complete', now);
    state = result.redis;
    assert.equal(result.error, null);
    if (result.publishBlocked) {
      assert.deepEqual(state[CANONICAL], input[CANONICAL]);
      assert.equal(state[META].fetchedAt, input[META].fetchedAt);
      continue;
    }
    recovered = true;
    assert.equal(state[CANONICAL].length, 174);
    assert.equal(state[META].fetchedAt, now);
    assert.equal(state[META].recordCount, 174);
    assert.equal(state[META].sourceState, 'ok');
    assert.equal(state[META].errorCode, undefined);
    assert.equal(state[META].coverage.complete, true);
    assert.equal(health(state, now).status, 'OK');
    break;
  }
  assert.equal(recovered, true, 'rotation must converge within six natural-run equivalents');
});

test('complete verified zero activity is a successful observation, not a source failure', async (t) => {
  const input = fixtures();
  for (const [, code] of countries) {
    Object.assign(input[`${PREFIX}${code}`], { asof: null, zeroActivity: true, ports: [], cacheWrittenAt: NOW - DAY });
  }
  // Exercise the actual empty upstream path for one country as well as cache hits.
  input[`${PREFIX}${countries[0][1]}`].cacheWrittenAt = NOW - 7 * DAY;
  const result = await runProducer(input, 'zero');
  assert.equal(result.error, null);
  assert.equal(result.redis[META].recordCount, 174);
  assert.equal(result.redis[META].sourceState, 'ok');
  const response = await readCountryIsolated(result.redis, countries[0][1]);
  assert.equal(response.available, true);
  assert.deepEqual(response.ports, []);
});

for (const canonical of [null, []]) {
  test(`partial cold start reports ${canonical === null ? 'absent' : 'empty'} canonical list`, async () => {
    const result = await runProducer(canonical === null ? {} : { [CANONICAL]: canonical, [META]: { recordCount: 60 } });
    assert.equal(result.error, null);
    assert.equal(result.publishBlocked, true);
    assert.match(result.logs, canonical === null
      ? /Recovery state saved; no prior canonical list; usable coverage 60\/174; full publication blocked/
      : /Recovery state saved; canonical list retained at 0 countries; usable coverage 60\/174; full publication blocked/);
  });
}

for (const mode of ['transaction-rejected', 'transaction-ambiguous']) {
  test(`${mode} never reports confirmed persistence or publication`, async () => {
    const input = fixtures();
    for (const [, code] of countries) {
      input[`${PREFIX}${code}`].cacheWrittenAt = NOW - DAY;
      input[`${PREFIX}${code}`].asof = '2026-09-09';
    }
    const result = await runProducer(input, mode);
    assert.match(result.error, /Redis transaction/);
    assert.doesNotMatch(result.logs, /State saved|Recovery state saved|canonical list advanced|canonical list retained/);
    assert.match(result.logs, /Persistence pending/);
    if (mode === 'transaction-rejected') assert.deepEqual(result.redis[CANONICAL], input[CANONICAL]);
    else assert.equal(result.redis[CANONICAL].length, 174, 'write can commit despite an unconfirmed response');
  });
}

for (const mode of ['canonical-expired', 'canonical-unconfirmed']) {
  test(`${mode} during a partial run is not reported as retained publication`, async () => {
    const input = fixtures();
    const result = await runProducer(input, mode);
    assert.match(result.error, /Incomplete PortWatch coverage/);
    if (mode === 'canonical-expired') assert.equal(result.redis[CANONICAL], undefined);
    else assert.deepEqual(result.redis[CANONICAL], input[CANONICAL]);
    assert.match(result.logs, /Recovery state saved; canonical retention unconfirmed \(168 countries at run start\); usable coverage 90\/174; full publication blocked/);
    assert.doesNotMatch(result.logs, /canonical list retained at/);
  });
}

// #8501: a throttled upstream must not end the run after batch 1, and must not
// end it as a crash. This is the only end-to-end path that drives a rate-limited
// ArcGIS through fetchAll, so it is what covers the in-loop machinery the pure
// unit tests cannot reach: per-batch error slicing, the consecutive-batch
// counter, the backoff budget, and the breaker's slow-down arm.
test('a throttled upstream keeps its remaining cold-fetch slots and blocks publication without crashing', async () => {
  const input = fixtures();
  for (const [, code] of countries) {
    input[`${PREFIX}${code}`].cacheWrittenAt = NOW - DAY;
    input[`${PREFIX}${code}`].asof = '2026-09-08';
  }
  const result = await runProducer(input, 'rate-limited');

  assert.equal(result.error, null, 'a throttle that loses no coverage is not a crash');
  assert.equal(result.publishBlocked, true);
  assert.match(result.logs, /CIRCUIT-BREAKER: \d+% of batch 1 rejected as rate_limited/);
  assert.match(result.logs, /widening to the maximum inter-batch gap and continuing/);
  assert.doesNotMatch(result.logs, /Skipping remaining \d+ batches/,
    'the rate-limited arm must never abandon the remaining cold-fetch slots');
  // Batch 5 of 5 proves the run kept working after the breaker tripped on
  // batch 1 -- the whole point of splitting abort from slow-down.
  assert.match(result.logs, /batch 5\/5/);
  // The minority that upstream let through must actually have been refreshed.
  const refreshed = countries.filter(([, code]) => result.redis[`${PREFIX}${code}`].cacheWrittenAt === NOW);
  assert.ok(refreshed.length >= 2, `expected the un-throttled minority to land, got ${refreshed.length}`);
  assert.equal(result.redis[META].coverage.published, 174, 'every country stays usable');
  assert.ok(result.redis[META].coverage.refreshFailures.some((e: any) => e.code === 'rate_limited'));
  assert.equal(health(result.redis, NOW).status, 'SEED_ERROR', 'the freshness monitor owns the alarm');
});

// 2026-10-27..31: the oldest-cached countries kept failing with an intermittent
// `Invalid query parameters` and kept heading the queue (a failed fetch never
// advances cacheWrittenAt), so batch 1 aborted every run before the countries
// behind it were tried. A batch whose invalid_query failures all repeat a known
// failure must not abort; the run keeps every cold-fetch slot.
test('repeat invalid_query failures from already-failing countries do not abandon the run', async () => {
  const input = fixtures();
  for (const [, code] of countries) {
    input[`${PREFIX}${code}`].cacheWrittenAt = NOW - DAY;
    input[`${PREFIX}${code}`].asof = '2026-09-08';
    input[`${PREFIX}${code}`].refreshFailure = { code: 'invalid_query', consecutiveFailures: 4, lastAttemptAt: NOW - DAY / 2 };
  }
  const result = await runProducer(input, 'invalid-query');

  assert.doesNotMatch(result.logs, /CIRCUIT-BREAKER/);
  assert.doesNotMatch(result.logs, /Skipping remaining \d+ batches/);
  assert.match(result.logs, /batch 5\/5/);
  const refreshed = countries.filter(([, code]) => result.redis[`${PREFIX}${code}`].cacheWrittenAt === NOW);
  assert.ok(refreshed.length >= 2, `expected the countries upstream answered to land, got ${refreshed.length}`);

  // The same upstream with no failure history is still a regression: abort.
  const fresh = fixtures();
  for (const [, code] of countries) {
    fresh[`${PREFIX}${code}`].cacheWrittenAt = NOW - DAY;
    fresh[`${PREFIX}${code}`].asof = '2026-09-08';
  }
  const regression = await runProducer(fresh, 'invalid-query');
  assert.match(regression.logs, /CIRCUIT-BREAKER: \d+% of batch 1 rejected as invalid_query/);
  assert.match(regression.logs, /Skipping remaining \d+ batches/);
});

// One known member must not make the whole batch known: CN is decision-critical
// and therefore always in batch 1. Giving only CN the history leaves the rest of
// batch 1 fresh, and their 7-of-8 failures are still a regression signal.
test('failure history exempts only the member that carries it, not its batch', async () => {
  const input = fixtures();
  for (const [, code] of countries) {
    input[`${PREFIX}${code}`].cacheWrittenAt = NOW - DAY;
    input[`${PREFIX}${code}`].asof = '2026-09-08';
  }
  input[`${PREFIX}CN`].refreshFailure = { code: 'invalid_query', consecutiveFailures: 4, lastAttemptAt: NOW - DAY / 2 };
  const result = await runProducer(input, 'invalid-query');
  assert.match(result.logs, /CIRCUIT-BREAKER: \d+% of batch 1 rejected as invalid_query/);
  assert.match(result.logs, /Skipping remaining \d+ batches/);
});

// 2026-12-14: IMF's shared ArcGIS query quota stayed spent, so every query
// (reference pages, max-date preflights, activity pages) answered 429 and the
// 2026-12-15 00:00Z run died on its first reference page. The Hub's CSV exports
// of the same layers are files, not queries, and kept answering.
test('a spent query quota still publishes every country from the Hub exports', async () => {
  const input = fixtures();
  input[`${PREFIX}${countries[3][1]}`].refreshFailure = { code: 'rate_limited', consecutiveFailures: 2, lastAttemptAt: NOW - DAY / 2 };
  const result = await runProducer(input, 'export-current');

  assert.equal(result.error, null);
  assert.equal(result.publishBlocked, false);
  assert.deepEqual(result.requests, [], 'a current export costs no query');
  assert.equal(result.redis[CANONICAL].length, 174);
  const payload = result.redis[`${PREFIX}${countries[3][1]}`];
  assert.equal(payload.refreshFailure, undefined);
  assert.equal(payload.asof, '2026-09-09');
  assert.equal(payload.cacheWrittenAt, NOW);
  // Days 0-29 are the current window, 30-59 the previous one, and 60 is outside
  // both: the same bounds the two windowed queries use.
  assert.deepEqual(payload.ports.map((p: any) => [p.portId, p.portName, p.lat, p.lon, p.tankerCalls30d, p.prevTankerCalls30d, p.importTankerTonnes30d, p.exportTankerTonnes30d]),
    [[countries[3][1], `Port, ${countries[3][1]}`, 1, 2, 30, 30, 300, 600]]);
  assert.equal(health(result.redis).status, 'OK');
});

// fetch() rejects a short body only against a declared length, so without one a
// cut reference file would publish its missing ports at 0,0.
test('an export that does not declare its length is not used', async () => {
  const result = await runProducer(fixtures(), 'export-no-length');

  assert.equal(result.publishBlocked, true);
  assert.match(result.logs, /Hub reference export unusable \(no Content-Length\)/);
  assert.ok(result.requests.length > 0);
});

test('a reference export that trails the layer never publishes a port at 0,0', async () => {
  const input = fixtures();
  const [, unlisted] = countries[0];
  for (const [, code] of countries) input[`${PREFIX}${code}`].cacheWrittenAt = NOW - DAY;
  input[`${PREFIX}${unlisted}`].refreshAttemptedAt = 1;
  const result = await runProducer(input, 'export-refs-trailing');

  assert.match(result.logs, /using the Hub reference export/);
  assert.deepEqual(result.redis[`${PREFIX}${unlisted}`].ports, input[`${PREFIX}${unlisted}`].ports, 'last-good is kept');
  assert.deepEqual(result.redis[META].coverage.refreshFailures, [{ iso2: unlisted, code: 'incomplete_page' }]);
  const refreshed = countries.filter(([, code]) => result.redis[`${PREFIX}${code}`].cacheWrittenAt === NOW);
  assert.equal(refreshed.length, 29, 'the other queried countries still refresh');
});

test('an export that trails the layer recovers only the countries whose queries failed', async () => {
  const input = fixtures();
  for (const [, code] of countries) input[`${PREFIX}${code}`].cacheWrittenAt = NOW - DAY;
  const result = await runProducer(input, 'export-trailing');

  assert.ok(result.requests.length > 0, 'a newer layer is queried first');
  assert.equal(result.error, null);
  assert.equal(result.publishBlocked, false, result.logs);
  const refreshed = countries.filter(([, code]) => result.redis[`${PREFIX}${code}`].cacheWrittenAt === NOW);
  assert.equal(refreshed.length, 30, 'deferred countries keep their place in the rotation');
  assert.equal(result.redis[META].coverage.refreshFailures.length, 0);
});

test('an export older than the stored observation never replaces it', async () => {
  const input = fixtures();
  for (const [, code] of countries) input[`${PREFIX}${code}`].cacheWrittenAt = NOW - DAY;
  const result = await runProducer(input, 'export-trailing-older');

  assert.equal(result.publishBlocked, true);
  for (const [, code] of countries) {
    assert.equal(result.redis[`${PREFIX}${code}`].asof, input[`${PREFIX}${code}`].asof);
    assert.deepEqual(result.redis[`${PREFIX}${code}`].ports, input[`${PREFIX}${code}`].ports);
  }
});

test('a country missing a reference port in the export is queried instead', async () => {
  const result = await runProducer(fixtures(), 'export-port-missing');

  assert.equal(result.error, null);
  assert.ok(result.requests.length > 0);
  const asked = new Set(result.requests.map((search: string) => new URLSearchParams(search).get('where')?.match(/ISO3='(\w+)'/)?.[1]));
  assert.deepEqual([...asked], [countries[5][0]]);
  assert.equal(result.redis[CANONICAL].length, 174);
});

test('a country with no rows in the export is still excluded as source-absent', async () => {
  const result = await runProducer(fixtures(), 'export-absent');

  assert.equal(result.error, null);
  assert.equal(result.publishBlocked, false, result.logs);
  assert.deepEqual(result.redis[CANONICAL].includes(countries[5][1]), false);
  assert.equal(result.redis[CANONICAL].length, 173);
});

});

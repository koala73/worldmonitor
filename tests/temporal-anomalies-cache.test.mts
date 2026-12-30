import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { readFileSync } from 'node:fs';
import { fetchAllFirmsRegions } from '../scripts/wildfire/firms-area.mjs';
import { hasCompleteWorldwideWildfireCoverage, mergeWildfireSourcesWithBc } from '../scripts/wildfire/bc-fire-points.mjs';
import { compactWildfireDashboardPayload, WILDFIRE_CANONICAL_DETECTION_LIMIT } from '../scripts/_wildfire-dashboard.mjs';

import { __testing__ } from '../api/health.js';
import { evaluateFreshness } from '../api/mcp/freshness.ts';
import { CACHE_TOOLS } from '../api/mcp/registry/cache-tools.ts';
import {
  COUNT_SOURCE_KEYS,
  TEMPORAL_ANOMALIES_TTL,
  TEMPORAL_ANOMALIES_REBUILD_AFTER_MS,
  TEMPORAL_ANOMALIES_MAX_CONTENT_AGE_MIN,
  BASELINE_SAMPLE_INTERVAL_MS,
  makeBaselineKeyV2,
  temporalAnomaliesContentMeta,
  temporalAnomaliesReadableContentMeta,
} from '../server/worldmonitor/infrastructure/v1/_shared.ts';
import { __resetKeyPrefixCacheForTests } from '../server/_shared/redis.ts';
import { sidecarCacheSet } from '../server/_shared/sidecar-cache.ts';
import { __resetTemporalAnomaliesL1ForTests, listTemporalAnomalies } from '../server/worldmonitor/infrastructure/v1/list-temporal-anomalies.ts';
import { summarizeWildfireDetections, WILDFIRE_FIRES_SUMMARY_KEY } from '../scripts/shared/wildfire-fires-summary.mjs';

/**
 * Drive the handler against a counting Redis stub.
 *
 * `getCachedJson` reads via GET /get/<key>; every write (lock, baselines, snapshot,
 * seed-meta) is a POST. Counting by method is therefore a direct measure of Redis
 * round trips, which is the quantity this route's latency is made of: measured p50
 * was ~3x the caller's RTT to the single us-east store.
 */
async function runWithRedisStub(
  keyValues: Record<string, unknown>,
  {
    lockGranted = true,
    failedPostKeys = [],
    failedGetKeys = [],
    cacheControl,
    vercelEnv,
    vercelSha,
  }: {
    lockGranted?: boolean;
    failedPostKeys?: string[];
    failedGetKeys?: string[];
    cacheControl?: string;
    vercelEnv?: string;
    vercelSha?: string;
  } = {},
) {
  const originalFetch = globalThis.fetch;
  const originalUrl = process.env.UPSTASH_REDIS_REST_URL;
  const originalToken = process.env.UPSTASH_REDIS_REST_TOKEN;
  const originalVercelEnv = process.env.VERCEL_ENV;
  const originalVercelSha = process.env.VERCEL_GIT_COMMIT_SHA;
  const calls: { method: string; key: string; recordCount?: number; value?: unknown }[] = [];

  process.env.UPSTASH_REDIS_REST_URL = 'https://redis.test';
  process.env.UPSTASH_REDIS_REST_TOKEN = 'test-token';
  if (vercelEnv !== undefined) process.env.VERCEL_ENV = vercelEnv;
  if (vercelSha !== undefined) process.env.VERCEL_GIT_COMMIT_SHA = vercelSha;
  __resetKeyPrefixCacheForTests();
  globalThis.fetch = (async (input: unknown, init: { method?: string; body?: string } = {}) => {
    if (init.method === 'POST') {
      // Writes POST to `${url}/` with the command in the BODY (`['SET', key, ...]`),
      // not in the URL path — matching on the URL would silently match nothing.
      let key = '';
      let recordCount: number | undefined;
      let value: unknown;
      try {
        const cmd = JSON.parse(String(init.body ?? '[]'));
        if (Array.isArray(cmd)) {
          key = String(cmd[1] ?? '');
          // cmd[2] is the JSON-encoded value; capture the written seed-meta so
          // content-age assertions can check WHAT was stamped, not just that
          // a write happened.
          const written = JSON.parse(String(cmd[2] ?? 'null'));
          value = written;
          if (written && typeof written.recordCount === 'number') {
            recordCount = written.recordCount;
          }
        }
      } catch { /* leave undefined; assertions below surface it */ }
      calls.push({ method: 'POST', key, recordCount, value });
      if (failedPostKeys.includes(key)) {
        return Response.json({ error: `forced POST failure for ${key}` }, { status: 500 });
      }
      return Response.json({ result: lockGranted ? 'OK' : null });
    }
    const key = decodeURIComponent(new URL(String(input)).pathname.replace('/get/', ''));
    calls.push({ method: 'GET', key });
    // A read ERROR is not a miss: readCachedJson reports status 'error', which
    // the route must treat as "unknown this cycle" rather than "absent".
    if (failedGetKeys.includes(key)) {
      return Response.json({ error: `forced GET failure for ${key}` }, { status: 500 });
    }
    const value = key in keyValues ? keyValues[key] : null;
    return Response.json({ result: value == null ? null : JSON.stringify(value) });
  }) as typeof globalThis.fetch;

  try {
    const request = new Request('https://example.test/', { headers: cacheControl ? { 'Cache-Control': cacheControl } : {} });
    const response = await listTemporalAnomalies({ request, pathParams: {}, headers: {} }, {});
    return { response, calls };
  } finally {
    globalThis.fetch = originalFetch;
    process.env.UPSTASH_REDIS_REST_URL = originalUrl;
    process.env.UPSTASH_REDIS_REST_TOKEN = originalToken;
    if (originalVercelEnv === undefined) delete process.env.VERCEL_ENV;
    else process.env.VERCEL_ENV = originalVercelEnv;
    if (originalVercelSha === undefined) delete process.env.VERCEL_GIT_COMMIT_SHA;
    else process.env.VERCEL_GIT_COMMIT_SHA = originalVercelSha;
    __resetKeyPrefixCacheForTests();
  }
}

const freshSnapshot = (ageMs = 0) => ({
  anomalies: [],
  trackedTypes: ['news', 'satellite_fires'],
  computedAt: new Date(Date.now() - ageMs).toISOString(),
});

const HOUR_MS = 60 * 60 * 1000;

function liveNews(now = Date.now(), ageMs = 10 * 60_000) {
  const newest = now - ageMs;
  return {
    topStories: [{ id: 'a', pubDate: new Date(newest).toISOString() }],
    sourceAgeRange: { newestMs: newest, oldestMs: newest },
  };
}

/**
 * The route reads `wildfire:fires-summary:v1`, the projection seed-fire-detections
 * derives from the canonical payload (#9509). Fixtures stay in canonical shape and
 * go through the real summarizer, so a shape drift in either fails here.
 */
function firesSummary(canonical: unknown, nowMs = Date.now()) {
  const summary = summarizeWildfireDetections(canonical, { nowMs });
  assert.ok(summary, 'fixture must summarize');
  return summary;
}

function canonicalLiveFires(now = Date.now(), ageMs = 15 * 60_000, totalCount = 5) {
  return {
    fireDetections: [{ id: 'fire-1', source: 'firms', detectedAt: now - ageMs }],
    pagination: { nextCursor: '', totalCount },
  };
}

function liveFires(now = Date.now(), ageMs = 15 * 60_000, totalCount = 5) {
  return firesSummary(canonicalLiveFires(now, ageMs, totalCount), now);
}

function frozenNews(now = Date.now(), ageMs = 72 * HOUR_MS) {
  return liveNews(now, ageMs);
}

function frozenFires(now = Date.now(), ageMs = 72 * HOUR_MS, totalCount = 5) {
  return liveFires(now, ageMs, totalCount);
}

/** Canonical wildfire merge when FIRMS is down and CWFIS/BC still publish. */
function canadaOnlyDegradedFires(now = Date.now()) {
  return firesSummary({
    fireDetections: [
      { id: 'cwfis-1', source: 'cwfis', detectedAt: now - 30 * 60_000 },
      { id: 'bc-1', source: 'bc', detectedAt: now - 20 * 60_000 },
    ],
    _firmsState: 'failed',
    _firmsErrorCode: 'FIRMS_SOURCE_FAILED',
    _cwfisState: 'ok',
    _bcState: 'ok',
  }, now);
}

/** FIRMS rows present, but none carry a usable `detectedAt`. */
function undatableFires(totalCount = 5) {
  return firesSummary({
    fireDetections: [{ id: 'fire-1', source: 'firms' }],
    pagination: { nextCursor: '', totalCount },
  });
}

function seedMetaStamp(calls: { method: string; key: string; value?: unknown }[]) {
  return calls.find((call) => call.method === 'POST' && call.key === 'seed-meta:temporal:anomalies');
}

/**
 * `military:flights:v1` is a RAW payload (no seed envelope): the seeder and the
 * military-flights RPC both write plain JSON via redisSet/setCachedJson.
 */
function liveFlights(now = Date.now(), ageMs = 10 * 60_000) {
  return {
    flights: [{ id: 'a' }, { id: 'b' }, { id: 'c' }],
    fetchedAt: now - ageMs,
    coverage: 'global',
    stats: { total: 3, byType: {} },
    classificationAudit: {},
  };
}

/**
 * `theater-posture:sebuf:v1` is stored as a seed envelope ({_seed, data});
 * readers see the unwrapped `data` payload.
 */
function livePosture(
  now = Date.now(),
  newestAgeMs = 10 * 60_000,
  oldestAgeMs = 15 * 60_000,
) {
  return {
    theaters: [
      { theater: 'a', postureLevel: 'normal', activeFlights: 1, trackedVessels: 4, assessedAt: now - oldestAgeMs },
      { theater: 'b', postureLevel: 'elevated', activeFlights: 0, trackedVessels: 2, assessedAt: now - newestAgeMs },
    ],
    provider: 'adsb.lol',
  };
}

/** `maritime:ais-gaps:v1` envelope data payload. */
function liveGaps(now = Date.now(), ageMs = 10 * 60_000, darkShips = 2) {
  return { darkShips, sampledAt: now - ageMs };
}

/** Redis values (envelopes stay wrapped) for the three client-reported metric sources. */
function redisValueFor(type: string, payload: unknown): unknown {
  if (type === 'vessels' || type === 'ais_gaps') {
    return {
      _seed: {
        fetchedAt: Date.now(),
        recordCount: type === 'ais_gaps' ? (payload as { darkShips?: number }).darkShips ?? 0 : 2,
        sourceVersion: type === 'ais_gaps' ? 'ais-relay' : 'theater-posture',
        schemaVersion: 1,
        state: 'OK',
      },
      data: payload,
    };
  }
  return payload;
}

function dueBaseline(mean = 1000, m2 = 290_000) {
  // stdDev ~= 100 around a mean of 1000: any small count clears the anomaly
  // threshold, so assertions turn on the count semantics, not the z-score.
  return {
    mean, m2, sampleCount: 30,
    lastUpdated: new Date(Date.now() - BASELINE_SAMPLE_INTERVAL_MS - 60_000).toISOString(),
  };
}

function baselineKeyFor(type: string, at = new Date()) {
  return makeBaselineKeyV2(type, 'global', at.getUTCDay(), at.getUTCMonth() + 1);
}

/**
 * The three client-reported metric sources at FRESH ages (2-3min), so they
 * never win a min-reduction against the news/FIRMS ages the #7141 tests pin.
 * Spread into the two-source fixtures that predate the five-source contract.
 */
function altSourcesLive(now = Date.now()) {
  return {
    military_flights: liveFlights(now, 2 * 60_000),
    vessels: livePosture(now, 2 * 60_000, 3 * 60_000),
    ais_gaps: liveGaps(now, 2 * 60_000),
  };
}

/** Same three sources as REDIS values (real keys, envelopes wrapped), built
 *  from the type-keyed fixture so the payload ages have one source of truth. */
function altSourcesLiveRedis(now = Date.now()) {
  const live = altSourcesLive(now);
  return {
    'military:flights:v1': live.military_flights,
    'theater-posture:sebuf:v1': redisValueFor('vessels', live.vessels),
    'maritime:ais-gaps:v1': redisValueFor('ais_gaps', live.ais_gaps),
  };
}

function temporalAnomaliesCheck() {
  const tool = CACHE_TOOLS.find((candidate) => candidate.name === 'get_temporal_anomalies');
  assert.ok(tool, 'get_temporal_anomalies must exist');
  const check = tool._freshnessChecks?.find((candidate) => candidate.key === 'seed-meta:temporal:anomalies');
  assert.ok(check, 'get_temporal_anomalies must declare the temporal-anomalies freshness check');
  return check;
}

function classifyTemporalMeta(meta: Record<string, unknown>, now: number) {
  return __testing__.classifyKey(
    'temporalAnomalies',
    'temporal:anomalies:v1',
    { allowOnDemand: true },
    {
      keyStrens: new Map([['temporal:anomalies:v1', 96]]),
      keyErrors: new Map(),
      keyMetaValues: new Map([['seed-meta:temporal:anomalies', JSON.stringify(meta)]]),
      keyMetaErrors: new Map(),
      now,
    },
  );
}

describe('temporal anomalies in-process reads', () => {
  const key = 'temporal:anomalies:v1';
  const get = { method: 'GET', key };

  beforeEach((t) => {
    const original = process.env;
    process.env = { ...original, WM_TEST_ENABLE_L1_CACHE: '1', VERCEL_ENV: 'production' };
    t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 9, 10) });
    t.after(() => {
      process.env = original;
      __resetTemporalAnomaliesL1ForTests();
    });
  });

  it('isolates cold and repeated responses and expires exactly 60s after loading', async (t) => {
    const snapshot = {
      ...freshSnapshot(60_000),
      anomalies: [{
        type: 'news', region: 'global', currentCount: 20, expectedCount: 10,
        zScore: 3, severity: 'high', multiplier: 2, message: 'fixture',
      }],
    };
    for (const elapsed of [0, 30_000, 29_999]) {
      t.mock.timers.tick(elapsed);
      const { calls, response } = await runWithRedisStub({ [key]: snapshot });
      assert.deepEqual(calls, elapsed === 0 ? [get] : []);
      assert.deepEqual(response, snapshot);
      response.anomalies[0]!.message = 'changed';
      response.trackedTypes.length = 0;
      response.computedAt = '';
    }
    t.mock.timers.tick(1);
    const replacement = freshSnapshot();
    assert.deepEqual(await runWithRedisStub({ [key]: replacement }), { response: replacement, calls: [get] });
  });

  it('the infrastructure warmer rechecks Redis and invalidates an evicted snapshot', async () => {
    await runWithRedisStub({ [key]: freshSnapshot(60_000) });
    const replacement = freshSnapshot(30_000);
    assert.deepEqual(await runWithRedisStub({ [key]: replacement }, { cacheControl: 'no-cache' }),
      { response: replacement, calls: [get] });
    assert.deepEqual(await runWithRedisStub({}), { response: replacement, calls: [] });
    const miss = await runWithRedisStub({}, { cacheControl: 'max-age=0, No-Cache', lockGranted: false });
    assert.deepEqual(miss.calls.map(c => c.key), [key, 'baseline:lock']);
    assert.deepEqual((await runWithRedisStub({ [key]: freshSnapshot() })).calls, [get]);
  });

  it('attempts the rebuild lock at exactly 20 minutes and retries after losing it', async (t) => {
    const snapshot = freshSnapshot(TEMPORAL_ANOMALIES_REBUILD_AFTER_MS - 5_000);
    const values = { [key]: snapshot };
    assert.deepEqual((await runWithRedisStub(values)).calls, [get]);
    t.mock.timers.tick(4_999);
    assert.deepEqual((await runWithRedisStub(values)).calls, []);
    t.mock.timers.tick(1);
    const lost = await runWithRedisStub(values, { lockGranted: false });
    assert.deepEqual(lost.response, snapshot);
    assert.deepEqual(lost.calls.map(c => c.key), [key, 'baseline:lock']);
    const next = freshSnapshot();
    assert.deepEqual(await runWithRedisStub({ [key]: next }), { response: next, calls: [get] });
  });

  it('separates deployment prefixes and bypasses the cache in the sidecar', async () => {
    await runWithRedisStub({ [key]: freshSnapshot() });
    for (const sha of ['deadbeef', 'cafebabe']) {
      const previewKey = `preview:${sha}:${key}`;
      const preview = { ...freshSnapshot(), trackedTypes: [sha] };
      const opts = { vercelEnv: 'preview', vercelSha: sha };
      const cold = await runWithRedisStub({ [previewKey]: preview }, opts);
      assert.deepEqual(cold, { response: preview, calls: [{ method: 'GET', key: previewKey }] });
      assert.deepEqual(await runWithRedisStub({}, opts), { response: preview, calls: [] });
    }
    process.env.LOCAL_API_MODE = 'tauri-sidecar';
    for (const age of [100, 200]) {
      const local = freshSnapshot(age);
      sidecarCacheSet(key, local, 60);
      const result = await runWithRedisStub({}, { vercelEnv: 'preview', vercelSha: 'cafebabe' });
      assert.deepEqual(result.response, local);
    }
  });

  it('never retains malformed, future, missing or failed reads', async () => {
    for (const snapshot of [
      freshSnapshot(-1), { ...freshSnapshot(), computedAt: 'invalid' },
      { ...freshSnapshot(), trackedTypes: [1] }, { ...freshSnapshot(), anomalies: [{}] },
      { ...freshSnapshot(), anomalies: null }, null,
    ]) {
      const result = await runWithRedisStub({ [key]: snapshot }, { lockGranted: false });
      assert.deepEqual(result.calls[0], get);
    }
    const failed = await runWithRedisStub({}, { failedGetKeys: [key], lockGranted: false });
    assert.deepEqual(failed.calls.map(c => c.key), [key, 'baseline:lock']);
    const next = freshSnapshot();
    assert.deepEqual(await runWithRedisStub({ [key]: next }), { response: next, calls: [get] });
  });

  it('requires a GET after both failed and successful snapshot writes', async () => {
    for (const failedPostKeys of [[key], []]) {
      const built = await runWithRedisStub({ [COUNT_SOURCE_KEYS.news]: liveNews() }, { failedPostKeys });
      assert.ok(built.response.computedAt);
      assert.ok(built.calls.some(c => c.method === 'POST' && c.key === key));
      assert.equal(Boolean(seedMetaStamp(built.calls)), failedPostKeys.length === 0);
    }
    const next = freshSnapshot(100);
    assert.deepEqual(await runWithRedisStub({ [key]: next }), { response: next, calls: [get] });
  });
});

describe('temporal anomalies cache freshness', () => {
  it('rebuilds often enough that the health stale budget has real margin', () => {
    const maxStaleMin = __testing__.SEED_META.temporalAnomalies.maxStaleMin;
    const rebuildMin = TEMPORAL_ANOMALIES_REBUILD_AFTER_MS / 60_000;

    // seed-meta is stamped ONLY on a successful rebuild, so the rebuild cadence IS
    // the stamp cadence. The alarm window must not sit on the refresh period — one
    // late cycle would false-alarm. Require at least 2x headroom.
    assert.ok(
      rebuildMin * 2 <= maxStaleMin,
      `rebuild every ${rebuildMin}min vs maxStaleMin ${maxStaleMin}min leaves under 2x margin`,
    );

    // The Redis key must outlive the rebuild threshold so a lock loser can still be
    // served a stale body instead of an empty one.
    assert.ok(TEMPORAL_ANOMALIES_TTL * 1000 > TEMPORAL_ANOMALIES_REBUILD_AFTER_MS);

    // The data key must also outlive the STALE alarm, so health reaches STALE_SEED
    // before the key goes EMPTY (the ordering api/health.js:789 depends on). The
    // bound above is weaker and would pass at any TTL over 20 minutes; dropping TTL
    // to 30min for a cost tune would silently invert this ordering.
    assert.ok(
      TEMPORAL_ANOMALIES_TTL / 60 > maxStaleMin,
      `data TTL ${TEMPORAL_ANOMALIES_TTL / 60}min must exceed maxStaleMin ${maxStaleMin}min `
      + 'so health reads STALE_SEED before the key disappears',
    );
  });

  it('serves a fresh cache hit in exactly ONE Redis round trip, with no writes', async () => {
    const snapshot = freshSnapshot(60_000);
    const { response, calls } = await runWithRedisStub({
      'temporal:anomalies:v1': snapshot,
    });

    assert.deepEqual(response, snapshot, 'hot path must return the cached body unchanged');
    assert.equal(
      calls.length, 1,
      `expected 1 Redis round trip, got ${calls.length}: ${JSON.stringify(calls)}`,
    );
    assert.equal(calls[0]!.method, 'GET');
    assert.equal(calls[0]!.key, 'temporal:anomalies:v1');
  });

  it('a successful rebuild stamps seed-meta -- the only remaining freshness producer', async () => {
    // Doubles as the positive control for the round-trip guard above (proving the
    // stub observes writes at all) AND as the guard for the single behaviour this
    // whole change hinges on: seed-meta:temporal:anomalies is now written ONLY here.
    // Three consumers alarm on it at maxStaleMin 45 (api/health.js,
    // mcp/registry/analysis-tools.ts, mcp/registry/cache-tools.ts), so a regression
    // that drops or mis-gates this one write takes all three to STALE_SEED 45
    // minutes after deploy. Asserting `writes.length > 0` did NOT catch that -- the
    // lock SET alone satisfies it.
    const { calls } = await runWithRedisStub({
      'temporal:anomalies:v1': freshSnapshot(TEMPORAL_ANOMALIES_REBUILD_AFTER_MS + 60_000),
      'news:insights:v1': liveNews(),
    });

    const writes = calls.filter((c) => c.method === 'POST');
    assert.ok(writes.length > 0, 'rebuild path must write; otherwise the guard above is vacuous');

    const metaWrites = writes.filter((c) => c.key === 'seed-meta:temporal:anomalies');
    assert.equal(
      metaWrites.length, 1,
      'a successful rebuild must stamp seed-meta exactly once -- three health consumers '
      + `watch it at maxStaleMin 45. Writes seen: ${JSON.stringify(writes.map((w) => w.key))}`,
    );
  });

  it('preserves the last-good snapshot and writes nothing when count-source coverage is zero', async () => {
    const stale = freshSnapshot(TEMPORAL_ANOMALIES_REBUILD_AFTER_MS + 60_000);
    const { response, calls } = await runWithRedisStub({
      'temporal:anomalies:v1': stale,
      // news:insights:v1 and wildfire:fires:v1 deliberately absent
    });

    assert.deepEqual(response, stale, 'zero coverage must preserve the usable last-good snapshot');
    assert.deepEqual(
      calls.filter((c) => c.method === 'POST' && c.key !== 'baseline:lock'),
      [],
      'zero coverage must not write baselines, publish an empty snapshot, or stamp seed-meta',
    );
  });

  it('returns the canonical empty response without publishing when zero coverage has no fallback', async () => {
    const { response, calls } = await runWithRedisStub({});

    assert.deepEqual(response, { anomalies: [], trackedTypes: [], computedAt: '' });
    assert.deepEqual(
      calls.filter((c) => c.method === 'POST' && c.key !== 'baseline:lock'),
      [],
      'a cold zero-coverage rebuild must not write baselines, a snapshot, or seed-meta',
    );
  });

  it('stamps the partial coverage it ACHIEVED, not the coverage it configured', async () => {
    const { calls } = await runWithRedisStub({
      'temporal:anomalies:v1': freshSnapshot(TEMPORAL_ANOMALIES_REBUILD_AFTER_MS + 60_000),
      'news:insights:v1': liveNews(),
      // wildfire:fires:v1 deliberately absent
    });

    const stamp = calls.find((c) => c.method === 'POST' && c.key === 'seed-meta:temporal:anomalies');
    assert.equal(stamp?.recordCount, 1, 'one source read must stamp recordCount 1');
  });

  it('reads the fires summary on a rebuild and leaves the 2 MB canonical key untouched (#9509)', async () => {
    const now = Date.now();
    const { calls } = await runWithRedisStub({
      'temporal:anomalies:v1': freshSnapshot(TEMPORAL_ANOMALIES_REBUILD_AFTER_MS + 60_000),
      'news:insights:v1': liveNews(now),
      [WILDFIRE_FIRES_SUMMARY_KEY]: liveFires(now, 15 * 60_000, 42),
      'wildfire:fires:v1': canonicalLiveFires(now, 15 * 60_000, 42),
      ...altSourcesLiveRedis(now),
    });
    const getKeys = calls.filter((c) => c.method === 'GET').map((c) => c.key);
    assert.ok(getKeys.includes(WILDFIRE_FIRES_SUMMARY_KEY));
    assert.ok(!getKeys.includes('wildfire:fires:v1'), 'the canonical key stays off the hot path while the summary exists');
    assert.equal(seedMetaStamp(calls)?.recordCount, Object.keys(COUNT_SOURCE_KEYS).length);
  });

  it('recomputes the fires summary from the canonical key only while the summary is absent', async () => {
    const now = Date.now();
    const { calls } = await runWithRedisStub({
      'temporal:anomalies:v1': freshSnapshot(TEMPORAL_ANOMALIES_REBUILD_AFTER_MS + 60_000),
      'news:insights:v1': liveNews(now, 10 * 60_000),
      'wildfire:fires:v1': canonicalLiveFires(now, 25 * 60_000, 42),
      [baselineKeyFor('satellite_fires', new Date(now))]: dueBaseline(),
      ...altSourcesLiveRedis(now),
    });
    const getKeys = calls.filter((c) => c.method === 'GET').map((c) => c.key);
    assert.ok(getKeys.includes(WILDFIRE_FIRES_SUMMARY_KEY));
    assert.ok(getKeys.includes('wildfire:fires:v1'), 'the fallback read happens on a summary miss');
    const stamp = seedMetaStamp(calls);
    assert.equal(stamp?.recordCount, Object.keys(COUNT_SOURCE_KEYS).length, 'the fallback feeds the rebuild as a read source');
    assert.equal((stamp?.value as { newestItemAt?: number }).newestItemAt, now - 25 * 60_000, 'the fallback clocks off FIRMS like the summary would');
    const published = calls.find((c) => c.method === 'POST' && c.key === 'temporal:anomalies:v1');
    const fires = (published?.value as { anomalies: Array<{ type: string; currentCount: number }> }).anomalies.find((a) => a.type === 'satellite_fires');
    assert.equal(fires?.currentCount, 42, 'the fallback counts the pre-cap total');
  });

  it('treats a canonical payload that cannot be summarized as undatable, not absent', async () => {
    const now = Date.now();
    const { calls } = await runWithRedisStub({
      'temporal:anomalies:v1': freshSnapshot(TEMPORAL_ANOMALIES_REBUILD_AFTER_MS + 60_000),
      'news:insights:v1': liveNews(now),
      'wildfire:fires:v1': { fires: [] },
      ...altSourcesLiveRedis(now),
    });
    const stamp = seedMetaStamp(calls);
    assert.equal(stamp?.recordCount, Object.keys(COUNT_SOURCE_KEYS).length, 'the unusable source is still a read source, not a miss');
    assert.equal((stamp?.value as { newestItemAt?: number | null }).newestItemAt, null, 'an unusable canonical payload fails the content clock closed');
  });

  it('treats a malformed summary as undatable instead of masking it with the canonical fallback', async () => {
    const now = Date.now();
    const { calls } = await runWithRedisStub({
      'temporal:anomalies:v1': freshSnapshot(TEMPORAL_ANOMALIES_REBUILD_AFTER_MS + 60_000),
      'news:insights:v1': liveNews(now),
      [WILDFIRE_FIRES_SUMMARY_KEY]: { fireDetections: [] },
      'wildfire:fires:v1': canonicalLiveFires(now),
      ...altSourcesLiveRedis(now),
    });
    const getKeys = calls.filter((c) => c.method === 'GET').map((c) => c.key);
    assert.ok(!getKeys.includes('wildfire:fires:v1'), 'a present summary is never second-guessed by the canonical key');
    assert.equal((seedMetaStamp(calls)?.value as { newestItemAt?: number | null }).newestItemAt, null, 'an unparsable summary fails the content clock closed');
  });

  it('stamps full coverage when all five count sources are present', async () => {
    // Positive control: the assertion above must not pass merely because the
    // stamp is always 0.
    const { calls } = await runWithRedisStub({
      'temporal:anomalies:v1': freshSnapshot(TEMPORAL_ANOMALIES_REBUILD_AFTER_MS + 60_000),
      'news:insights:v1': liveNews(),
      [WILDFIRE_FIRES_SUMMARY_KEY]: liveFires(),
      'military:flights:v1': liveFlights(),
      'theater-posture:sebuf:v1': redisValueFor('vessels', livePosture()),
      'maritime:ais-gaps:v1': redisValueFor('ais_gaps', liveGaps()),
    });

    const stamp = calls.find((c) => c.method === 'POST' && c.key === 'seed-meta:temporal:anomalies');
    assert.equal(stamp?.recordCount, 5, 'all five sources read must stamp recordCount 5');
    const meta = stamp?.value as { maxContentAgeMin?: number; newestItemAt?: number } | undefined;
    assert.equal(
      meta?.maxContentAgeMin,
      TEMPORAL_ANOMALIES_MAX_CONTENT_AGE_MIN,
      'a successful rebuild must opt into the content-age contract',
    );
    assert.equal(typeof meta?.newestItemAt, 'number', 'datable live sources must stamp a newestItemAt');
  });

  it('does not stamp seed-meta when snapshot publication fails', async () => {
    const stale = freshSnapshot(TEMPORAL_ANOMALIES_REBUILD_AFTER_MS + 60_000);
    const baseline = {
      mean: 1,
      m2: 0,
      sampleCount: 1,
      lastUpdated: new Date().toISOString(),
    };
    const baselineKey = makeBaselineKeyV2(
      'news',
      'global',
      new Date().getUTCDay(),
      new Date().getUTCMonth() + 1,
    );
    const { calls } = await runWithRedisStub(
      {
        'temporal:anomalies:v1': stale,
        'news:insights:v1': liveNews(),
        [baselineKey]: baseline,
      },
      { failedPostKeys: ['temporal:anomalies:v1'] },
    );

    assert.ok(
      calls.some((c) => c.method === 'POST' && c.key === 'temporal:anomalies:v1'),
      'the test must exercise a failed snapshot publication',
    );
    assert.equal(
      calls.some((c) => c.method === 'POST' && c.key === 'seed-meta:temporal:anomalies'),
      false,
      'seed-meta must describe a published snapshot, never a failed publication',
    );
  });

  it('warns with the exact due-baseline failure count while the snapshot still publishes', async () => {
    const baselineKey = makeBaselineKeyV2(
      'news',
      'global',
      new Date().getUTCDay(),
      new Date().getUTCMonth() + 1,
    );
    const dueBaseline = {
      mean: 1,
      m2: 0,
      sampleCount: 1,
      lastUpdated: new Date(Date.now() - BASELINE_SAMPLE_INTERVAL_MS - 60_000).toISOString(),
    };
    const originalWarn = console.warn;
    const warnings: unknown[][] = [];
    console.warn = (...args: unknown[]) => { warnings.push(args); };

    try {
      const { calls } = await runWithRedisStub(
        {
          'news:insights:v1': liveNews(),
          [baselineKey]: dueBaseline,
        },
        { failedPostKeys: [baselineKey] },
      );

      assert.ok(
        calls.some((c) => c.method === 'POST' && c.key === 'temporal:anomalies:v1'),
        'a failed baseline write must not prevent snapshot publication',
      );
      assert.ok(
        calls.some((c) => c.method === 'POST' && c.key === 'seed-meta:temporal:anomalies'),
        'a successfully published snapshot must still stamp seed-meta',
      );
      assert.ok(
        warnings.some(([message]) => message === '[TemporalBaseline] 1/1 baseline writes failed'),
        `missing exact baseline warning; saw ${JSON.stringify(warnings)}`,
      );
    } finally {
      console.warn = originalWarn;
    }
  });

  it('does not fold a new baseline sample when one was taken recently', async () => {
    // The rebuild cadence must not drive the statistical sampling rate. Shortening
    // the cache interval previously meant 3x more samples of a slow-moving signal,
    // which shrinks the variance estimate and shifts every z-score.
    const recentlySampled = {
      mean: 1000, m2: 290_000, sampleCount: 30,
      lastUpdated: new Date(Date.now() - 60_000).toISOString(),
    };
    const { calls } = await runWithRedisStub({
      'temporal:anomalies:v1': freshSnapshot(TEMPORAL_ANOMALIES_REBUILD_AFTER_MS + 60_000),
      'news:insights:v1': liveNews(),
      [WILDFIRE_FIRES_SUMMARY_KEY]: liveFires(),
      ...Object.fromEntries(
        ['news', 'satellite_fires'].map((t) => [
          makeBaselineKeyV2(t, 'global', new Date().getUTCDay(), new Date().getUTCMonth() + 1),
          recentlySampled,
        ]),
      ),
    });

    const baselineWrites = calls.filter((c) => c.method === 'POST' && c.key.includes('baseline:v2:'));
    assert.equal(
      baselineWrites.length, 0,
      `baseline was resampled ${BASELINE_SAMPLE_INTERVAL_MS / 60000}min-clock too early: ${JSON.stringify(baselineWrites)}`,
    );
  });

  it('does not resample between the rebuild threshold and the sampling interval', async () => {
    // THE test that distinguishes the two clocks. The fixtures at 60s and 61min both
    // sit on the same side of BOTH constants, so neither can tell them apart: with
    // BASELINE_SAMPLE_INTERVAL_MS swapped for TEMPORAL_ANOMALIES_REBUILD_AFTER_MS --
    // i.e. the exact re-coupling this decoupling exists to prevent -- both still pass.
    // A fixture strictly between the two constants is the only thing that catches it.
    const between = (TEMPORAL_ANOMALIES_REBUILD_AFTER_MS + BASELINE_SAMPLE_INTERVAL_MS) / 2;
    assert.ok(
      between > TEMPORAL_ANOMALIES_REBUILD_AFTER_MS && between < BASELINE_SAMPLE_INTERVAL_MS,
      'precondition: the fixture must straddle the two constants to be discriminating',
    );

    const sampledBetween = {
      mean: 1000, m2: 290_000, sampleCount: 30,
      lastUpdated: new Date(Date.now() - between).toISOString(),
    };
    const { calls } = await runWithRedisStub({
      'temporal:anomalies:v1': freshSnapshot(TEMPORAL_ANOMALIES_REBUILD_AFTER_MS + 60_000),
      'news:insights:v1': liveNews(),
      [WILDFIRE_FIRES_SUMMARY_KEY]: liveFires(),
      ...Object.fromEntries(
        ['news', 'satellite_fires'].map((t) => [
          makeBaselineKeyV2(t, 'global', new Date().getUTCDay(), new Date().getUTCMonth() + 1),
          sampledBetween,
        ]),
      ),
    });

    const baselineWrites = calls.filter((c) => c.method === 'POST' && c.key.includes('baseline:v2:'));
    assert.equal(
      baselineWrites.length, 0,
      'a baseline sampled more recently than BASELINE_SAMPLE_INTERVAL_MS must NOT resample, '
      + 'even though the snapshot is past its rebuild threshold',
    );
  });

  it('folds a baseline sample once the sampling interval has elapsed', async () => {
    // Positive control for the guard above.
    const dueForSample = {
      mean: 1000, m2: 290_000, sampleCount: 30,
      lastUpdated: new Date(Date.now() - BASELINE_SAMPLE_INTERVAL_MS - 60_000).toISOString(),
    };
    const { calls } = await runWithRedisStub({
      'temporal:anomalies:v1': freshSnapshot(TEMPORAL_ANOMALIES_REBUILD_AFTER_MS + 60_000),
      'news:insights:v1': liveNews(),
      [WILDFIRE_FIRES_SUMMARY_KEY]: liveFires(),
      ...Object.fromEntries(
        ['news', 'satellite_fires'].map((t) => [
          makeBaselineKeyV2(t, 'global', new Date().getUTCDay(), new Date().getUTCMonth() + 1),
          dueForSample,
        ]),
      ),
    });

    const baselineWrites = calls.filter((c) => c.method === 'POST' && c.key.includes('baseline:v2:'));
    assert.ok(baselineWrites.length > 0, 'an overdue baseline must be resampled');
  });

  it('serves the stale body rather than an empty result when the rebuild lock is lost', async () => {
    // Removing the sliding-TTL refresh must not regress this: a lock loser during a
    // rebuild window still has a usable cached body and must return it.
    const stale = freshSnapshot(TEMPORAL_ANOMALIES_REBUILD_AFTER_MS + 60_000);
    const { response, calls } = await runWithRedisStub(
      { 'temporal:anomalies:v1': stale },
      { lockGranted: false },
    );

    assert.deepEqual(response, stale, 'lock loser must fall back to the stale snapshot');

    // Asserting the body alone does not prove the lock was contended: a regression
    // that returns the stale snapshot WITHOUT attempting the lock passes that check.
    // Pin the mechanism -- lock attempted, and nothing published on the losing path.
    assert.ok(
      calls.some((c) => c.method === 'POST' && c.key === 'baseline:lock'),
      'the lock must actually be attempted; otherwise this is not the lock-loser path',
    );
    assert.equal(
      calls.filter((c) => c.method === 'POST' && c.key !== 'baseline:lock').length, 0,
      'a lock loser must not publish a snapshot, a baseline, or a freshness stamp',
    );
  });

  it('uses the preview namespace for the rebuild lock', async () => {
    const prefix = 'preview:deadbeef:';
    const stale = freshSnapshot(TEMPORAL_ANOMALIES_REBUILD_AFTER_MS + 60_000);
    const { response, calls } = await runWithRedisStub(
      { [`${prefix}temporal:anomalies:v1`]: stale },
      {
        lockGranted: false,
        vercelEnv: 'preview',
        vercelSha: 'deadbeefcafebabe',
      },
    );

    assert.deepEqual(response, stale);
    assert.ok(
      calls.some((c) => c.method === 'POST' && c.key === `${prefix}baseline:lock`),
      'preview rebuilds must not contend on the production lock key',
    );
  });

  it('reads the seeder-owned count sources through the raw key on preview (#7575)', async () => {
    const prefix = 'preview:deadbeef:';
    const seedKeys = Object.values(COUNT_SOURCE_KEYS);
    const { calls } = await runWithRedisStub(
      {
        // Railway seeders write these keys unprefixed — they do not know the
        // Vercel env-prefix scheme — so the rows exist ONLY under the bare
        // names. A prefixed read can never hit them.
        'news:insights:v1': liveNews(),
        [WILDFIRE_FIRES_SUMMARY_KEY]: liveFires(),
        ...altSourcesLiveRedis(),
      },
      { vercelEnv: 'preview', vercelSha: 'deadbeefcafebabe' },
    );

    const getKeys = calls.filter((c) => c.method === 'GET').map((c) => c.key);
    for (const seedKey of seedKeys) {
      assert.ok(
        getKeys.includes(seedKey),
        `count source ${seedKey} must be requested under its bare (seeder-written) name on preview`,
      );
      assert.equal(
        getKeys.some((k) => k.startsWith(`${prefix}${seedKey}`)),
        false,
        `no prefixed read may stand in for seeder-owned ${seedKey}: nothing ever writes those rows`,
      );
    }

    // The raw reads must actually feed the rebuild, while app-owned state
    // stays inside the preview namespace — including the published snapshot:
    // a bare snapshot write from a preview deploy would clobber the live
    // production row.
    assert.ok(
      calls.some((c) => c.method === 'GET' && c.key === `${prefix}temporal:anomalies:v1`),
      'the hot-path snapshot read must stay in the preview namespace (app-owned key)',
    );
    assert.ok(
      calls.some((c) => c.method === 'POST' && c.key === `${prefix}temporal:anomalies:v1`),
      'the published snapshot must stay in the preview namespace (app-owned key)',
    );
    assert.ok(
      calls.some((c) => c.method === 'POST' && c.key.startsWith(`${prefix}baseline:v2:`)),
      'baseline sampling must stay in the preview namespace (app-owned key)',
    );
    assert.equal(
      calls.some((c) => c.method === 'POST'
        && (c.key === 'temporal:anomalies:v1' || c.key === 'seed-meta:temporal:anomalies')),
      false,
      'no app-owned write may escape the preview namespace to the bare production key',
    );
    const stamp = calls.find((c) => c.method === 'POST' && c.key === `${prefix}seed-meta:temporal:anomalies`);
    assert.equal(
      stamp?.recordCount,
      Object.keys(COUNT_SOURCE_KEYS).length,
      'every configured count source must be raw-read and reach the rebuild',
    );
  });

  it('counts the pre-cap FIRMS total, not the capped canonical array (#5866)', async () => {
    const originalFetch = globalThis.fetch;
    const originalUrl = process.env.UPSTASH_REDIS_REST_URL;
    const originalToken = process.env.UPSTASH_REDIS_REST_TOKEN;

    // Stands in for the capped wildfire:fires:v1: seed-fire-detections publishes at most
    // WILDFIRE_CANONICAL_DETECTION_LIMIT detections and records the real FIRMS count in
    // `pagination`. Counting the array would report the cap as the fire volume.
    const FIRMS_TOTAL = 21_600;
    const firesPayload = {
      fireDetections: Array.from({ length: 10 }, (_, index) => ({
        id: `fire-${index}`,
        source: 'firms',
        detectedAt: Date.now() - 10 * 60_000,
      })),
      pagination: { nextCursor: '', totalCount: FIRMS_TOTAL },
    };
    // stdDev 100 around a mean of 1000: both the correct count (21,600) and the buggy one (10)
    // clear the anomaly threshold, so the assertion below turns on currentCount alone.
    const baseline = { mean: 1000, m2: 290_000, sampleCount: 30, lastUpdated: '' };

    process.env.UPSTASH_REDIS_REST_URL = 'https://redis.test';
    process.env.UPSTASH_REDIS_REST_TOKEN = 'test-token';
    globalThis.fetch = (async (input: unknown, init: { method?: string } = {}) => {
      if (init.method === 'POST') return Response.json({ result: 'OK' }); // lock + every write
      const key = decodeURIComponent(new URL(String(input)).pathname.replace('/get/', ''));
      const value = key === WILDFIRE_FIRES_SUMMARY_KEY
        ? firesSummary(firesPayload)
        : key.startsWith('baseline:v2:satellite_fires:global:')
          ? baseline
          : null; // no cached snapshot, no news payload
      return Response.json({ result: value == null ? null : JSON.stringify(value) });
    }) as typeof globalThis.fetch;

    try {
      const response = await listTemporalAnomalies({} as never, {});
      const fires = response.anomalies.find((anomaly) => anomaly.type === 'satellite_fires');

      assert.ok(fires, 'satellite_fires anomaly should be emitted');
      assert.equal(fires.currentCount, FIRMS_TOTAL);
    } finally {
      globalThis.fetch = originalFetch;
      if (originalUrl === undefined) delete process.env.UPSTASH_REDIS_REST_URL;
      else process.env.UPSTASH_REDIS_REST_URL = originalUrl;
      if (originalToken === undefined) delete process.env.UPSTASH_REDIS_REST_TOKEN;
      else process.env.UPSTASH_REDIS_REST_TOKEN = originalToken;
    }
  });
});

describe('server-side producers for client-reported metrics (#7574)', () => {
  // The three former client-reported types get trusted Redis producers. Each
  // test drives a rebuild where ONLY that source is readable, with a due
  // baseline (mean 1000, stdDev ~100), so the emitted anomaly proves the
  // source key, the count extraction, and the baseline fold end to end.
  const cases: Array<{ type: string; sourceKey: string; payload: unknown; expectedCount: number }> = [
    { type: 'military_flights', sourceKey: 'military:flights:v1', payload: liveFlights(), expectedCount: 3 },
    // theater-posture stores an envelope; the count is the sum of per-theater
    // tracked military vessels (4 + 2), not the envelope recordCount (2).
    { type: 'vessels', sourceKey: 'theater-posture:sebuf:v1', payload: livePosture(), expectedCount: 6 },
    { type: 'ais_gaps', sourceKey: 'maritime:ais-gaps:v1', payload: liveGaps(), expectedCount: 2 },
  ];

  for (const { type, sourceKey, payload, expectedCount } of cases) {
    it(`counts ${type} from its trusted Redis producer`, async () => {
      const { response, calls } = await runWithRedisStub({
        [sourceKey]: redisValueFor(type, payload),
        [baselineKeyFor(type)]: dueBaseline(),
      });

      const anomaly = response.anomalies.find((a) => a.type === type);
      assert.ok(anomaly, `a ${type} anomaly should be emitted`);
      assert.equal(anomaly.currentCount, expectedCount);
      assert.equal(anomaly.region, 'global');

      // The rebuild must fold a sample into the v2 baseline for this type --
      // the producer is not just read, it advances the running statistics.
      const baselineWrites = calls.filter(
        (c) => c.method === 'POST' && c.key.includes(`baseline:v2:${type}:`),
      );
      assert.equal(baselineWrites.length, 1, `exactly one ${type} baseline sample must fold`);
    });
  }

  it('does not count theater-posture envelope metadata as vessels', async () => {
    // Counting the raw envelope (iterating _seed/data as theaters) or the
    // theaters ARRAY LENGTH (2) instead of trackedVessels would silently
    // re-base the vessel baseline.
    const { response } = await runWithRedisStub({
      'theater-posture:sebuf:v1': redisValueFor('vessels', livePosture()),
      [baselineKeyFor('vessels')]: dueBaseline(),
    });

    const anomaly = response.anomalies.find((a) => a.type === 'vessels');
    assert.ok(anomaly);
    assert.equal(anomaly.currentCount, 6);
  });

  it('does not fold a vessel count into the baseline when the posture was built without AIS (#11665)', async () => {
    const { response, calls } = await runWithRedisStub({
      'theater-posture:sebuf:v1': redisValueFor('vessels', { ...livePosture(), aisAvailable: false }),
      [baselineKeyFor('vessels')]: dueBaseline(),
      'maritime:ais-gaps:v1': redisValueFor('ais_gaps', liveGaps()),
    });
    assert.equal(response.anomalies.some((a) => a.type === 'vessels'), false);
    assert.equal(calls.some((c) => c.method === 'POST' && c.key === baselineKeyFor('vessels')), false);
  });
});

describe('temporal anomalies content-age extractor (#7141)', () => {
  const NOW = Date.parse('2026-08-27T12:00:00.000Z');

  it('reduces independently-failing sources with min, not max', () => {
    const newsAge = 72 * HOUR_MS;
    const firesAge = 10 * 60_000;
    const meta = temporalAnomaliesContentMeta({
      news: frozenNews(NOW, newsAge),
      satellite_fires: liveFires(NOW, firesAge),
      ...altSourcesLive(NOW),
    }, NOW);

    assert.ok(meta, 'both sources datable');
    assert.equal(
      meta.newestItemAt,
      NOW - newsAge,
      'frozen news must win over live fires — max() would hide the freeze',
    );
    // oldestItemAt reduces with min() too: it is the oldest observation across
    // every contributing source, so the frozen news window bounds it. Without
    // this assertion a swapped reduction on either field ships green.
    assert.equal(
      meta.oldestItemAt,
      NOW - newsAge,
      'oldestItemAt is the min across sources, not the max',
    );
  });

  it('reduces oldestItemAt to the oldest observation across sources', () => {
    // Distinct newest/oldest per source so a newest/oldest swap cannot pass:
    // news spans [-90m, -30m], fires spans [-50m, -20m].
    const meta = temporalAnomaliesContentMeta({
      news: {
        topStories: [
          { id: 'old', pubDate: new Date(NOW - 90 * 60_000).toISOString() },
          { id: 'new', pubDate: new Date(NOW - 30 * 60_000).toISOString() },
        ],
      },
      satellite_fires: firesSummary({
        fireDetections: [
          { id: 'f-old', source: 'firms', detectedAt: NOW - 50 * 60_000 },
          { id: 'f-new', source: 'firms', detectedAt: NOW - 20 * 60_000 },
        ],
        pagination: { nextCursor: '', totalCount: 2 },
      }, NOW),
      ...altSourcesLive(NOW),
    }, NOW);

    assert.ok(meta);
    // news newest -30m vs fires newest -20m -> min is news at -30m.
    assert.equal(meta.newestItemAt, NOW - 30 * 60_000, 'newest is min of per-source newest');
    // news oldest -90m vs fires oldest -50m -> min is news at -90m.
    assert.equal(meta.oldestItemAt, NOW - 90 * 60_000, 'oldest is min of per-source oldest');
  });

  it('a live news clock must not hide frozen FIRMS detections', () => {
    const newsAge = 8 * 60_000;
    const firesAge = 72 * HOUR_MS;
    const meta = temporalAnomaliesContentMeta({
      news: liveNews(NOW, newsAge),
      satellite_fires: frozenFires(NOW, firesAge),
      ...altSourcesLive(NOW),
    }, NOW);

    assert.ok(meta);
    assert.equal(meta.newestItemAt, NOW - firesAge);
  });

  it('skips an empty FIRMS window rather than failing the news clock', () => {
    const newsAge = 12 * 60_000;
    const meta = temporalAnomaliesContentMeta({
      news: liveNews(NOW, newsAge),
      satellite_fires: firesSummary({ fireDetections: [], pagination: { totalCount: 0 } }, NOW),
      ...altSourcesLive(NOW),
    }, NOW);

    assert.ok(meta);
    assert.equal(meta.newestItemAt, NOW - newsAge);
  });

  it('fails closed when a contributing news payload has items but no dates', () => {
    const meta = temporalAnomaliesContentMeta({
      news: { topStories: [{ id: 'a' }] },
      satellite_fires: liveFires(NOW),
      ...altSourcesLive(NOW),
    }, NOW);

    assert.equal(meta, null, 'undatable news items are STALE_CONTENT, not skipped');
  });

  it('fails closed when FIRMS rows exist but none have a usable detectedAt', () => {
    const meta = temporalAnomaliesContentMeta({
      news: liveNews(NOW),
      satellite_fires: undatableFires(),
      ...altSourcesLive(NOW),
    }, NOW);

    assert.equal(meta, null, 'undatable FIRMS rows are STALE_CONTENT, not skipped');
  });

  it('ignores agency ignition dates when FIRMS rows are present', () => {
    const firmsAt = NOW - 20 * 60_000;
    const agencyAt = NOW - 10 * 24 * HOUR_MS;
    const meta = temporalAnomaliesContentMeta({
      news: liveNews(NOW, 8 * 60_000),
      satellite_fires: firesSummary({
        fireDetections: [
          { id: 'cwfis-1', source: 'cwfis', detectedAt: agencyAt },
          { id: 'firms-1', source: 'firms', detectedAt: firmsAt },
        ],
      }, NOW),
      ...altSourcesLive(NOW),
    }, NOW);

    assert.ok(meta);
    assert.equal(meta.newestItemAt, firmsAt);
  });

  it('fails closed on an explicit FIRMS failure even when CWFIS/BC still publish', () => {
    const newsAge = 12 * 60_000;
    const meta = temporalAnomaliesContentMeta({
      news: liveNews(NOW, newsAge),
      satellite_fires: canadaOnlyDegradedFires(NOW),
      ...altSourcesLive(NOW),
    }, NOW);

    assert.equal(
      meta,
      null,
      'Canada-only degraded payload must fail closed, not skip so live news looks fresh',
    );
  });

  it('fails closed on declared partial FIRMS coverage even when surviving rows are live', () => {
    const meta = temporalAnomaliesContentMeta({
      news: liveNews(NOW, 12 * 60_000),
      satellite_fires: firesSummary({
        ...canonicalLiveFires(NOW, 15 * 60_000),
        _firmsState: 'ok',
        _firmsPartial: true,
      }, NOW),
      ...altSourcesLive(NOW),
    }, NOW);

    assert.equal(
      meta,
      null,
      'known missing FIRMS regions must not let surviving rows stamp complete coverage as fresh',
    );
  });

  it('fails closed on a silent FIRMS outage (_firmsState ok, _firmsCount 0)', () => {
    // The shape the canonical merge published BEFORE the #7141 follow-up:
    // fetchAllRegions catches every per-region error and always resolves, so a
    // worldwide FIRMS outage settled 'fulfilled' with zero rows and graded
    // _firmsState 'ok'. CWFIS/BC rows keep fireDetections non-empty, so the
    // old code took the firmsRows === 0 SKIP arm and let live news stamp a
    // fresh clock while worldwide satellite coverage was gone.
    const meta = temporalAnomaliesContentMeta({
      news: liveNews(NOW, 12 * 60_000),
      satellite_fires: firesSummary({
        fireDetections: [
          { id: 'cwfis-1', source: 'cwfis', detectedAt: NOW - 30 * 60_000 },
          { id: 'bc-1', source: 'bc-wildfire', detectedAt: NOW - 20 * 60_000 },
        ],
        _firmsState: 'ok',
        _firmsCount: 0,
      }, NOW),
      ...altSourcesLive(NOW),
    }, NOW);

    assert.equal(
      meta,
      null,
      'zero declared FIRMS coverage must fail closed, not skip so live news reads fresh',
    );
  });

  it('still skips an agency-only payload that does not declare a FIRMS failure', () => {
    const newsAge = 12 * 60_000;
    const meta = temporalAnomaliesContentMeta({
      news: liveNews(NOW, newsAge),
      satellite_fires: firesSummary({
        fireDetections: [
          { id: 'cwfis-1', source: 'cwfis', detectedAt: NOW - 30 * 60_000 },
        ],
      }, NOW),
      ...altSourcesLive(NOW),
    }, NOW);

    assert.ok(meta);
    assert.equal(meta.newestItemAt, NOW - newsAge);
  });

  it('drops future-dated observations beyond the 1h clock-skew tolerance', () => {
    const real = NOW - 30 * 60_000;
    const future = NOW + 2 * HOUR_MS;
    const meta = temporalAnomaliesContentMeta({
      news: {
        topStories: [
          { id: 'future', pubDate: new Date(future).toISOString() },
          { id: 'real', pubDate: new Date(real).toISOString() },
        ],
      },
      // Present empty FIRMS window still skips; this isolates the news skew rule.
      satellite_fires: firesSummary({ fireDetections: [], pagination: { totalCount: 0 } }, NOW),
      ...altSourcesLive(NOW),
    }, NOW);

    assert.ok(meta);
    assert.equal(meta.newestItemAt, real);
  });

  it('readable-only clock skips an unreadable source instead of failing closed', () => {
    // The transient-read-error path: news could not be read this cycle, fires
    // is live. temporalAnomaliesContentMeta fails closed here (absent = gone),
    // which is what made one Redis blip page on live data.
    const firesAge = 15 * 60_000;
    const readable = temporalAnomaliesReadableContentMeta({
      satellite_fires: liveFires(NOW, firesAge),
    }, NOW);

    assert.equal(readable.status, 'ok');
    assert.equal(readable.status === 'ok' && readable.clock.newestItemAt, NOW - firesAge);
    assert.equal(
      temporalAnomaliesContentMeta({ satellite_fires: liveFires(NOW, firesAge) }, NOW),
      null,
      'the strict variant still fails closed on an absent configured source',
    );
  });

  it('readable-only clock still fails closed on a readable source that is unhealthy', () => {
    // The masking case: news is unreadable, and the source we CAN read reports
    // an explicit FIRMS outage. Carrying a prior clock over this would hide a
    // known outage behind a healthy number.
    const readable = temporalAnomaliesReadableContentMeta({
      satellite_fires: canadaOnlyDegradedFires(NOW),
    }, NOW);

    assert.equal(readable.status, 'fail-closed');
  });

  it('readable-only clock reports no-signal when every readable source skips', () => {
    const readable = temporalAnomaliesReadableContentMeta({
      satellite_fires: firesSummary({ fireDetections: [], pagination: { totalCount: 0 } }, NOW),
    }, NOW);

    assert.equal(readable.status, 'no-signal', 'an empty FIRMS window teaches us nothing');
  });

  it('fails closed when a configured COUNT_SOURCE_KEYS read is missing', () => {
    assert.equal(
      temporalAnomaliesContentMeta({ news: liveNews(NOW, 8 * 60_000) }, NOW),
      null,
      'live news plus absent wildfire must not stamp a news-only content clock',
    );
    assert.equal(
      temporalAnomaliesContentMeta({ satellite_fires: liveFires(NOW, 10 * 60_000) }, NOW),
      null,
      'live fires plus absent news must not stamp a fires-only content clock',
    );
  });

  it('clocks all five count sources and reduces with min across sources', () => {
    // Frozen military flights must win over the four live sources — per-source
    // newest = max within the payload, across sources = min, the house rule.
    const flightsAge = 72 * HOUR_MS;
    const newsAge = 12 * 60_000;
    const postureNewest = 10 * 60_000;
    const postureOldest = 15 * 60_000;
    const gapsAge = 20 * 60_000;
    const meta = temporalAnomaliesContentMeta({
      news: liveNews(NOW, newsAge),
      satellite_fires: liveFires(NOW, 25 * 60_000),
      military_flights: liveFlights(NOW, flightsAge),
      vessels: livePosture(NOW, postureNewest, postureOldest),
      ais_gaps: liveGaps(NOW, gapsAge),
    }, NOW);

    assert.ok(meta);
    assert.equal(
      meta.newestItemAt,
      NOW - flightsAge,
      'a frozen flights payload must surface even with four live sources',
    );
    assert.equal(
      meta.oldestItemAt,
      NOW - flightsAge,
      'oldestItemAt is the min across per-source oldest observations',
    );
  });

  it('clocks theater-posture off the theaters, not the envelope stamp', () => {
    // Posture is the STALEST source, so its clock must surface on both fields.
    // Others are fresh enough (5-8min) to never win the min-reduction.
    const meta = temporalAnomaliesContentMeta({
      news: liveNews(NOW, 5 * 60_000),
      satellite_fires: liveFires(NOW, 6 * 60_000),
      military_flights: liveFlights(NOW, 7 * 60_000),
      vessels: livePosture(NOW, 90 * 60_000, 90 * 60_000),
      ais_gaps: liveGaps(NOW, 8 * 60_000),
    }, NOW);

    assert.ok(meta);
    assert.equal(meta.newestItemAt, NOW - 90 * 60_000, 'a stalled theater assessment must age the clock');
    assert.equal(meta.oldestItemAt, NOW - 90 * 60_000);
  });

  it('reduces theater assessments with max-newest/min-oldest inside the payload', () => {
    // Theaters [90min, 50min] with everything else fresh: the per-source clock
    // is {newest: 50min, oldest: 90min}. A swapped within-payload reduction
    // would stamp {newest: 90min, oldest: 50min} and fail both assertions.
    const meta = temporalAnomaliesContentMeta({
      news: liveNews(NOW, 5 * 60_000),
      satellite_fires: liveFires(NOW, 6 * 60_000),
      military_flights: liveFlights(NOW, 7 * 60_000),
      vessels: livePosture(NOW, 50 * 60_000, 90 * 60_000),
      ais_gaps: liveGaps(NOW, 8 * 60_000),
    }, NOW);

    assert.ok(meta);
    assert.equal(meta.newestItemAt, NOW - 50 * 60_000);
    assert.equal(meta.oldestItemAt, NOW - 90 * 60_000);
  });

  it('every configured COUNT_SOURCE_KEYS source participates in the content clock', () => {
    // Parity guard: a source added to COUNT_SOURCE_KEYS without a content-clock
    // extractor would silently exempt itself from the stale-content contract.
    const live = {
      news: liveNews(NOW, 5 * 60_000),
      satellite_fires: liveFires(NOW, 6 * 60_000),
      military_flights: liveFlights(NOW, 7 * 60_000),
      vessels: livePosture(NOW),
      ais_gaps: liveGaps(NOW, 8 * 60_000),
    };
    const undatable: Record<string, unknown> = {
      news: { topStories: [{ id: 'a' }] },
      satellite_fires: undatableFires(),
      military_flights: { flights: [] },
      vessels: { theaters: [] },
      ais_gaps: { darkShips: 3 },
    };

    for (const type of Object.keys(COUNT_SOURCE_KEYS)) {
      assert.ok(
        undatable[type] !== undefined,
        `no undatable fixture for COUNT_SOURCE_KEYS type ${type}`,
      );
      assert.equal(
        temporalAnomaliesContentMeta({ ...live, [type]: undatable[type] } as never, NOW),
        null,
        `${type} must fail closed when its payload is undatable`,
      );
    }
  });

  it('readable-only clock skips absent new sources but fails closed on an unhealthy one', () => {
    const readable = temporalAnomaliesReadableContentMeta({
      satellite_fires: liveFires(NOW, 15 * 60_000),
      military_flights: { flights: [] },
    }, NOW);

    assert.equal(readable.status, 'fail-closed', 'an undatable readable flights payload fails closed');

    const ok = temporalAnomaliesReadableContentMeta({
      satellite_fires: liveFires(NOW, 15 * 60_000),
      military_flights: liveFlights(NOW),
    }, NOW);
    assert.equal(ok.status, 'ok');
  });
});

describe('temporal anomalies frozen-but-200 feed (#7141)', () => {
  it('dates global satellite coverage across midnight through the real producer and reader', async (t) => {
    const now = Date.parse('2026-09-07T02:41:00Z');
    t.mock.method(Date, 'now', () => now);
    const csv = readFileSync(new URL('./fixtures/wildfire/firms-ukraine-2026-09-06.csv', import.meta.url), 'utf8');
    const header = `${csv.split('\n')[0]}\n`;
    const firms = await fetchAllFirmsRegions('test-key', {
      fetchFn: async (url: string) => new Response(url.includes('/VIIRS_SNPP_NRT/22,44,40,53/2') ? csv : header),
      sleepFn: async () => {},
      logger: { log() {}, warn() {}, error() {} },
    });
    const merged = await mergeWildfireSourcesWithBc({
      fetchFirms: async () => firms,
      fetchCwfis: async () => ({ fireDetections: [{ id: 'agency', source: 'cwfis', detectedAt: now }] }),
      fetchBcWildfire: async () => ({ fireDetections: [] }),
    });
    assert.equal(hasCompleteWorldwideWildfireCoverage(merged), true);
    const payload = compactWildfireDashboardPayload(merged, WILDFIRE_CANONICAL_DETECTION_LIMIT);
    const { calls } = await runWithRedisStub({
      'news:insights:v1': liveNews(now),
      [WILDFIRE_FIRES_SUMMARY_KEY]: firesSummary(payload, now),
      ...altSourcesLiveRedis(now),
    });
    const meta = seedMetaStamp(calls)?.value as Record<string, unknown> | undefined;
    assert.ok(meta);
    assert.equal(meta.newestItemAt, Date.parse('2026-09-06T23:44:00Z'));
    assert.equal(classifyTemporalMeta(meta, now).status, 'OK');
    assert.equal(evaluateFreshness([temporalAnomaliesCheck()], [meta], now).stale, false);
    assert.equal(merged._firmsCount, 2);
  });

  it('stamps content age from the payloads, not the rebuild clock', async () => {
    const now = Date.now();
    const frozenAge = 72 * HOUR_MS;
    const { calls } = await runWithRedisStub({
      'temporal:anomalies:v1': freshSnapshot(TEMPORAL_ANOMALIES_REBUILD_AFTER_MS + 60_000),
      'news:insights:v1': frozenNews(now, frozenAge),
      [WILDFIRE_FIRES_SUMMARY_KEY]: liveFires(now, 12 * 60_000),
      ...altSourcesLiveRedis(now),
    });

    const stamp = seedMetaStamp(calls);
    const meta = stamp?.value as {
      fetchedAt?: number;
      newestItemAt?: number;
      maxContentAgeMin?: number;
    } | undefined;
    assert.ok(meta, 'rebuild must stamp seed-meta');
    assert.equal(typeof meta.fetchedAt, 'number');
    assert.ok(
      Math.abs((meta.fetchedAt ?? 0) - now) < 5_000,
      'fetchedAt is the rebuild clock and stays fresh on a frozen feed',
    );
    assert.equal(meta.maxContentAgeMin, TEMPORAL_ANOMALIES_MAX_CONTENT_AGE_MIN);
    assert.ok(
      Math.abs((meta.newestItemAt ?? 0) - (now - frozenAge)) < 5_000,
      `newestItemAt must be the frozen news observation, not rebuild time; got ${meta.newestItemAt}`,
    );
  });

  it('a frozen-but-200 feed does not read green on health or MCP', async () => {
    const now = Date.now();
    const frozenAge = 72 * HOUR_MS;
    const { calls } = await runWithRedisStub({
      'temporal:anomalies:v1': freshSnapshot(TEMPORAL_ANOMALIES_REBUILD_AFTER_MS + 60_000),
      'news:insights:v1': frozenNews(now, frozenAge),
      [WILDFIRE_FIRES_SUMMARY_KEY]: liveFires(now, 12 * 60_000),
      ...altSourcesLiveRedis(now),
    });

    const meta = seedMetaStamp(calls)?.value as Record<string, unknown> | undefined;
    assert.ok(meta, 'precondition: rebuild stamped seed-meta');

    const health = classifyTemporalMeta(meta, now);
    assert.equal(
      health.status,
      'STALE_CONTENT',
      'health must not stay OK when upstream observations are past the content budget',
    );

    const mcp = evaluateFreshness([temporalAnomaliesCheck()], [meta], now);
    assert.equal(
      mcp.stale,
      true,
      'MCP must not answer stale:false for the key health calls STALE_CONTENT',
    );
  });

  it('a partial FIRMS payload does not read green on health or MCP', async () => {
    const now = Date.now();
    const { calls } = await runWithRedisStub({
      'temporal:anomalies:v1': freshSnapshot(TEMPORAL_ANOMALIES_REBUILD_AFTER_MS + 60_000),
      'news:insights:v1': liveNews(now, 20 * 60_000),
      [WILDFIRE_FIRES_SUMMARY_KEY]: firesSummary({
        ...canonicalLiveFires(now, 25 * 60_000),
        _firmsState: 'ok',
        _firmsPartial: true,
      }, now),
      ...altSourcesLiveRedis(now),
    });

    const meta = seedMetaStamp(calls)?.value as Record<string, unknown> | undefined;
    assert.ok(meta, 'partial FIRMS coverage must still stamp seed-meta');
    assert.equal(meta.newestItemAt, null);
    assert.equal(
      classifyTemporalMeta(meta, now).status,
      'STALE_CONTENT',
      'health must surface known partial FIRMS coverage',
    );
    assert.equal(
      evaluateFreshness([temporalAnomaliesCheck()], [meta], now).stale,
      true,
      'MCP must surface known partial FIRMS coverage',
    );
  });

  it('stays green on both surfaces when observations are inside the content budget', async () => {
    const now = Date.now();
    const { calls } = await runWithRedisStub({
      'temporal:anomalies:v1': freshSnapshot(TEMPORAL_ANOMALIES_REBUILD_AFTER_MS + 60_000),
      'news:insights:v1': liveNews(now, 20 * 60_000),
      [WILDFIRE_FIRES_SUMMARY_KEY]: liveFires(now, 25 * 60_000),
      ...altSourcesLiveRedis(now),
    });

    const meta = seedMetaStamp(calls)?.value as Record<string, unknown> | undefined;
    assert.ok(meta, 'precondition: rebuild stamped seed-meta');

    const health = classifyTemporalMeta(meta, now);
    assert.equal(health.status, 'OK', 'live payloads must not false-alarm as STALE_CONTENT');
    assert.equal(
      evaluateFreshness([temporalAnomaliesCheck()], [meta], now).stale,
      false,
      'MCP must stay fresh when content is inside budget',
    );
  });

  it('a Canada-only degraded FIRMS payload does not read green on seed-meta, health, or MCP', async () => {
    const now = Date.now();
    const { calls } = await runWithRedisStub({
      'temporal:anomalies:v1': freshSnapshot(TEMPORAL_ANOMALIES_REBUILD_AFTER_MS + 60_000),
      'news:insights:v1': liveNews(now, 12 * 60_000),
      [WILDFIRE_FIRES_SUMMARY_KEY]: canadaOnlyDegradedFires(now),
      ...altSourcesLiveRedis(now),
    });

    const meta = seedMetaStamp(calls)?.value as Record<string, unknown> | undefined;
    assert.ok(meta, 'rebuild must stamp seed-meta for the degraded Canada-only payload');
    assert.equal(
      meta.newestItemAt,
      null,
      'explicit FIRMS failure must stamp newestItemAt null, not the live news clock',
    );
    assert.equal(meta.maxContentAgeMin, TEMPORAL_ANOMALIES_MAX_CONTENT_AGE_MIN);

    assert.equal(
      classifyTemporalMeta(meta, now).status,
      'STALE_CONTENT',
      'health must fail closed when worldwide FIRMS coverage is missing',
    );
    assert.equal(
      evaluateFreshness([temporalAnomaliesCheck()], [meta], now).stale,
      true,
      'MCP must not answer stale:false for the Canada-only degraded payload',
    );
  });

  it('stamps newestItemAt null when a contributing payload is undatable', async () => {
    const now = Date.now();
    const { calls } = await runWithRedisStub({
      'temporal:anomalies:v1': freshSnapshot(TEMPORAL_ANOMALIES_REBUILD_AFTER_MS + 60_000),
      'news:insights:v1': { topStories: [{ id: 'a' }] },
      [WILDFIRE_FIRES_SUMMARY_KEY]: liveFires(),
      ...altSourcesLiveRedis(now),
    });

    const meta = seedMetaStamp(calls)?.value as Record<string, unknown> | undefined;
    assert.ok(meta);
    assert.equal(meta.newestItemAt, null);
    assert.equal(meta.maxContentAgeMin, TEMPORAL_ANOMALIES_MAX_CONTENT_AGE_MIN);
    assert.equal(
      classifyTemporalMeta(meta, now).status,
      'STALE_CONTENT',
      'undatable contributing payloads fail closed, matching runSeed contentMeta null',
    );
    assert.equal(
      evaluateFreshness([temporalAnomaliesCheck()], [meta], now).stale,
      true,
      'MCP must not answer stale:false for the key health calls STALE_CONTENT',
    );
  });

  it('a future-dated newestItemAt does not read green on health or MCP', () => {
    const now = Date.now();
    const meta = {
      fetchedAt: now - 5 * 60_000,
      recordCount: 2,
      newestItemAt: now + 60 * 60_000,
      maxContentAgeMin: TEMPORAL_ANOMALIES_MAX_CONTENT_AGE_MIN,
    };

    assert.equal(
      classifyTemporalMeta(meta, now).status,
      'STALE_CONTENT',
      'future-dated observations are suspicious data, not fresh data',
    );
    assert.equal(
      evaluateFreshness([temporalAnomaliesCheck()], [meta], now).stale,
      true,
      'MCP must not answer stale:false for the key health calls STALE_CONTENT',
    );
  });

  it('fails closed on health and MCP when one configured source is absent', async () => {
    const now = Date.now();
    const { calls } = await runWithRedisStub({
      'temporal:anomalies:v1': freshSnapshot(TEMPORAL_ANOMALIES_REBUILD_AFTER_MS + 60_000),
      'news:insights:v1': liveNews(now, 20 * 60_000),
      // wildfire:fires:v1 deliberately absent
    });

    const meta = seedMetaStamp(calls)?.value as Record<string, unknown> | undefined;
    assert.ok(meta, 'precondition: rebuild stamped seed-meta');
    assert.equal(meta.recordCount, 1, 'achieved coverage stays 1');
    assert.equal(
      meta.newestItemAt,
      null,
      'the remaining live source must not stamp a fresh content clock',
    );

    assert.equal(
      classifyTemporalMeta(meta, now).status,
      'STALE_CONTENT',
      'health must fail closed on incomplete configured-source coverage',
    );
    assert.equal(
      evaluateFreshness([temporalAnomaliesCheck()], [meta], now).stale,
      true,
      'MCP must fail closed on the same incomplete coverage',
    );
  });

  it('stamps newestItemAt null when FIRMS rows have no usable detectedAt', async () => {
    const now = Date.now();
    const { calls } = await runWithRedisStub({
      'temporal:anomalies:v1': freshSnapshot(TEMPORAL_ANOMALIES_REBUILD_AFTER_MS + 60_000),
      'news:insights:v1': liveNews(now),
      [WILDFIRE_FIRES_SUMMARY_KEY]: undatableFires(),
      ...altSourcesLiveRedis(now),
    });

    const meta = seedMetaStamp(calls)?.value as Record<string, unknown> | undefined;
    assert.ok(meta, 'rebuild must stamp seed-meta');
    assert.equal(meta.newestItemAt, null);
    assert.equal(meta.maxContentAgeMin, TEMPORAL_ANOMALIES_MAX_CONTENT_AGE_MIN);

    assert.equal(
      classifyTemporalMeta(meta, now).status,
      'STALE_CONTENT',
      'undatable FIRMS rows fail closed on health even when news is live',
    );
    assert.equal(
      evaluateFreshness([temporalAnomaliesCheck()], [meta], now).stale,
      true,
      'MCP must not answer stale:false for undatable FIRMS',
    );
  });

  it('a transient read error on one source does not stamp a false STALE_CONTENT', async () => {
    const now = Date.now();
    const priorNewest = now - 30 * 60_000;
    const { calls } = await runWithRedisStub({
      'temporal:anomalies:v1': freshSnapshot(TEMPORAL_ANOMALIES_REBUILD_AFTER_MS + 60_000),
      'news:insights:v1': liveNews(now, 20 * 60_000),
      [WILDFIRE_FIRES_SUMMARY_KEY]: liveFires(now, 25 * 60_000),
      'seed-meta:temporal:anomalies': {
        fetchedAt: now - 20 * 60_000,
        recordCount: 2,
        newestItemAt: priorNewest,
        oldestItemAt: priorNewest,
        maxContentAgeMin: TEMPORAL_ANOMALIES_MAX_CONTENT_AGE_MIN,
      },
    }, { failedGetKeys: ['news:insights:v1'] });

    const meta = seedMetaStamp(calls)?.value as Record<string, unknown> | undefined;
    assert.ok(meta, 'rebuild must still stamp seed-meta');
    assert.notEqual(
      meta.newestItemAt,
      null,
      'a Redis blip on one live source must not assert STALE_CONTENT on live data',
    );
    assert.equal(
      classifyTemporalMeta(meta, now).status,
      'OK',
      'health must stay green through a transient read error',
    );
  });

  it('preserves an older prior clock when a readable source is fresh after a read error', async () => {
    const now = Date.now();
    const priorNewest = now - 72 * HOUR_MS;
    const priorOldest = now - 73 * HOUR_MS;
    const { calls } = await runWithRedisStub({
      'temporal:anomalies:v1': freshSnapshot(TEMPORAL_ANOMALIES_REBUILD_AFTER_MS + 60_000),
      [WILDFIRE_FIRES_SUMMARY_KEY]: liveFires(now, 25 * 60_000),
      'seed-meta:temporal:anomalies': {
        fetchedAt: now - 20 * 60_000,
        recordCount: 2,
        newestItemAt: priorNewest,
        oldestItemAt: priorOldest,
        maxContentAgeMin: TEMPORAL_ANOMALIES_MAX_CONTENT_AGE_MIN,
      },
    }, { failedGetKeys: ['news:insights:v1'] });

    const meta = seedMetaStamp(calls)?.value as Record<string, unknown> | undefined;
    assert.ok(meta, 'the partial rebuild must stamp seed-meta');
    assert.equal(
      meta.newestItemAt,
      priorNewest,
      'the carried prior newest clock must win over a fresher readable source',
    );
    assert.equal(
      meta.oldestItemAt,
      priorOldest,
      'the carried prior oldest clock must win over a fresher readable source',
    );
    assert.equal(
      classifyTemporalMeta(meta, now).status,
      'STALE_CONTENT',
      'health must preserve the older prior content age rather than turn green',
    );
    assert.equal(
      evaluateFreshness([temporalAnomaliesCheck()], [meta], now).stale,
      true,
      'MCP must preserve the older prior content age rather than turn fresh',
    );
  });

  it('fails closed on health and MCP for a cold partial rebuild after a count-source read error', async () => {
    const now = Date.now();
    const { calls } = await runWithRedisStub({
      'temporal:anomalies:v1': freshSnapshot(TEMPORAL_ANOMALIES_REBUILD_AFTER_MS + 60_000),
      [WILDFIRE_FIRES_SUMMARY_KEY]: liveFires(now, 25 * 60_000),
      // No seed-meta:temporal:anomalies entry. This is a cold start, so no
      // last-known-good content clock may be carried over the read error.
    }, { failedGetKeys: ['news:insights:v1'] });

    const meta = seedMetaStamp(calls)?.value as Record<string, unknown> | undefined;
    assert.ok(meta, 'the partial rebuild must still stamp its fail-closed seed-meta');
    assert.equal(
      meta.newestItemAt,
      null,
      'a cold partial rebuild must not use the live source as a complete content clock',
    );
    assert.equal(
      classifyTemporalMeta(meta, now).status,
      'STALE_CONTENT',
      'health must not report a cold partial rebuild as healthy',
    );
    assert.equal(
      evaluateFreshness([temporalAnomaliesCheck()], [meta], now).stale,
      true,
      'MCP must not report a cold partial rebuild as fresh',
    );
  });

  it('a read error must not mask a readable source that failed closed', async () => {
    // The masking case: news is unreadable this cycle, and the source we CAN
    // read reports an explicit FIRMS outage. Carrying the previous healthy
    // clock forward would hide a known outage behind a fresh-looking number —
    // the exact freeze this contract exists to catch.
    const now = Date.now();
    const { calls } = await runWithRedisStub({
      'temporal:anomalies:v1': freshSnapshot(TEMPORAL_ANOMALIES_REBUILD_AFTER_MS + 60_000),
      'news:insights:v1': liveNews(now, 20 * 60_000),
      [WILDFIRE_FIRES_SUMMARY_KEY]: canadaOnlyDegradedFires(now),
      'seed-meta:temporal:anomalies': {
        fetchedAt: now - 20 * 60_000,
        recordCount: 2,
        newestItemAt: now - 30 * 60_000,
        oldestItemAt: now - 30 * 60_000,
        maxContentAgeMin: TEMPORAL_ANOMALIES_MAX_CONTENT_AGE_MIN,
      },
    }, { failedGetKeys: ['news:insights:v1'] });

    const meta = seedMetaStamp(calls)?.value as Record<string, unknown> | undefined;
    assert.ok(meta, 'rebuild must still stamp seed-meta');
    assert.equal(
      meta.newestItemAt,
      null,
      'a known FIRMS outage must not be papered over with the previous clock',
    );
    assert.equal(
      classifyTemporalMeta(meta, now).status,
      'STALE_CONTENT',
      'health must see the outage the readable source reported',
    );
  });

  it('diverges again if the content-age trio is dropped from the stamp', async () => {
    const now = Date.now();
    const { calls } = await runWithRedisStub({
      'temporal:anomalies:v1': freshSnapshot(TEMPORAL_ANOMALIES_REBUILD_AFTER_MS + 60_000),
      'news:insights:v1': frozenNews(now, 72 * HOUR_MS),
      [WILDFIRE_FIRES_SUMMARY_KEY]: liveFires(now, 12 * 60_000),
      ...altSourcesLiveRedis(now),
    });

    const stamped = seedMetaStamp(calls)?.value as Record<string, unknown> | undefined;
    assert.ok(stamped);
    const livenessOnly = {
      fetchedAt: stamped.fetchedAt,
      recordCount: stamped.recordCount,
    };

    assert.equal(
      classifyTemporalMeta(livenessOnly, now).status,
      'OK',
      'without the content-age trio the rebuild clock reads green — the #7141 gap',
    );
    assert.equal(
      evaluateFreshness([temporalAnomaliesCheck()], [livenessOnly], now).stale,
      false,
      'MCP liveness-only is also green, proving the trio is what closes the gap',
    );
    assert.equal(
      classifyTemporalMeta(stamped, now).status,
      'STALE_CONTENT',
      'while the stamped trio still alarms',
    );
  });
});

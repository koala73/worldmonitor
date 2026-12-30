/**
 * 2026-09-29 15:16Z: one risk-scores build read every signal-family input as
 * null while all of them were fresh in Redis. getCachedJson turns a Redis
 * error into the same null as a missing key, so the build published as fresh:
 * live cache, stale fallback, CII trend snapshot, and seed-meta recordCount 0
 * (health CRIT EMPTY_DATA). A failed read must never publish; a genuine miss
 * still does.
 */
import { strict as assert } from 'node:assert';
import { after, beforeEach, describe, it } from 'node:test';

const originalEnv = { ...process.env };
const originalFetch = globalThis.fetch;
const originalConsoleError = console.error;
const UPSTASH = 'https://upstash.test';

process.env.UPSTASH_REDIS_REST_URL = UPSTASH;
process.env.UPSTASH_REDIS_REST_TOKEN = 'upstash-token';
delete process.env.VERCEL_ENV;
delete process.env.LOCAL_API_MODE;
delete process.env.ACLED_ACCESS_TOKEN;
delete process.env.ACLED_EMAIL;
delete process.env.ACLED_PASSWORD;

const {
  getRiskScores, getCiiTrendPriorCandidateBuckets, getCiiTrendHistoryBucket,
  CII_TREND_PRIOR_MIN_AGE_MS, CII_TREND_PRIOR_MAX_AGE_MS,
} = await import('../server/worldmonitor/intelligence/v1/get-risk-scores');
const { CII_FORMULA_VERSION } = await import('../server/worldmonitor/intelligence/v1/_risk-config');
const { __clearLocalUnavailableBackoffForTests } = await import('../server/_shared/redis');

const SIGNAL_FAMILY_KEYS = [
  'conflict:ucdp-events:v1',
  'news:insights:v1',
  'news:threat:summary:v1',
];
const LIVE_KEY = `risk:scores:sebuf:${CII_FORMULA_VERSION}`;
const STALE_KEY = `risk:scores:sebuf:stale:${CII_FORMULA_VERSION}`;
const TREND_PREFIX = `risk:scores:sebuf:trend-history:${CII_FORMULA_VERSION}:`;
const trendKey = (at: number) => TREND_PREFIX + getCiiTrendHistoryBucket(at);
const REJECTED_KEY = `risk:scores:sebuf:rejected:${CII_FORMULA_VERSION}`;
const SEED_META_KEY = 'seed-meta:intelligence:risk-scores';
const NEG_SENTINEL = '__WM_NEG__';
const currentYear = new Date().getUTCFullYear();
const DISPLACEMENT_CURRENT_KEY = `displacement:summary:v1:${currentYear}`;
const DISPLACEMENT_PREVIOUS_KEY = `displacement:summary:v1:${currentYear - 1}`;

let writes: Array<{ key: string; value: string; options?: unknown[] }> = [];
let gets: string[] = [];
let errorLogs: string[] = [];

interface RedisStub {
  /** Keys whose GET or SET rejects with a fetch timeout. */
  failing?: Iterable<string>;
  /** Raw Upstash `result` strings by key; anything absent is a miss. */
  stored?: Record<string, string>;
}

function stubRedis({ failing = [], stored = {} }: RedisStub = {}): void {
  const failingKeys = new Set(failing);
  writes = [];
  gets = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    if (url.origin !== UPSTASH) throw new Error(`unexpected fetch: ${url}`);
    if (url.pathname.startsWith('/get/')) {
      const key = decodeURIComponent(url.pathname.slice('/get/'.length));
      gets.push(key);
      if (failingKeys.has(key)) throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
      return Response.json({ result: stored[key] ?? null });
    }
    const body = JSON.parse(String(init.body ?? '[]'));
    const commands: unknown[][] = Array.isArray(body[0]) ? body : [body];
    for (const command of commands) {
      if (command[0] === 'SET') {
        const key = String(command[1]);
        writes.push({ key, value: String(command[2]), options: command.slice(3) });
        if (failingKeys.has(key)) throw new DOMException('SET timeout', 'TimeoutError');
      }
      if (command[0] === 'EVAL' && String(command[1]).includes('cii_history_wrong_type')) {
        // The last arguments are daily members in the same order as the country keys.
        const countryCount = Number(command[2]) - 3;
        command.slice(-countryCount).forEach((member, i) => {
          writes.push({ key: String(command[3 + i]), value: String(member) });
        });
      }
    }
    return Response.json(Array.isArray(body[0]) ? commands.map(() => ({ result: 'OK' })) : { result: 'OK' });
  }) as typeof fetch;
}

const stalePayload = {
  ciiScores: [{ region: 'ZZ', score: 77, level: 'high', trend: 'stable', components: {}, computedAt: 1 }],
  strategicRisks: [],
  degraded: false,
  stale: false,
};

const writtenKeys = () => writes.map((write) => write.key);
const published = () => writtenKeys().filter((key) => (
  (key.startsWith('risk:scores:') && key !== REJECTED_KEY) || key === SEED_META_KEY
));
const rejectionRecord = () => writes.filter((write) => write.key === REJECTED_KEY);

beforeEach(() => {
  writes = [];
  gets = [];
  errorLogs = [];
  __clearLocalUnavailableBackoffForTests();
  console.error = (...args: unknown[]) => {
    errorLogs.push(args.map((arg) => (typeof arg === 'string' ? arg : JSON.stringify(arg))).join(' '));
  };
});
after(() => {
  globalThis.fetch = originalFetch;
  console.error = originalConsoleError;
  process.env = originalEnv;
});

describe('risk-scores trend history', () => {
  const readScores = () => getRiskScores({} as never, {} as never);

  it('only projects the fresh leader trend write and skips history on a live hit', async () => {
    stubRedis();
    const [fresh, follower] = await Promise.all([readScores(), readScores()]);
    assert.deepEqual(follower, fresh);
    const { ciiScores } = fresh;
    const capturedAt = Math.max(...ciiScores.map(score => score.computedAt));
    assert.ok(ciiScores[0]?.components && ciiScores[0].methodologyVersion);
    for (const key of [LIVE_KEY, STALE_KEY]) {
      assert.deepEqual(JSON.parse(writes.find(write => write.key === key)!.value), fresh);
    }
    const daily = writes.filter(write => write.key.startsWith('risk:scores:history:'));
    assert.equal(daily.length, ciiScores.length);
    for (const score of ciiScores) {
      const member = daily.find(write => write.key === 'risk:scores:history:' + score.region)!;
      assert.deepEqual(JSON.parse(member.value), {
        d: new Date(score.computedAt).toISOString().slice(0, 10), v: score.methodologyVersion, s: score.combinedScore,
        u: score.components!.ciiContribution, c: score.components!.geoConvergence,
        m: score.components!.militaryActivity, n: score.components!.newsActivity, t: score.computedAt,
      });
    }
    const trend = writes.filter(write => write.key.startsWith(TREND_PREFIX));
    assert.equal(trend.length, 1);
    assert.equal(trend[0]!.key, trendKey(capturedAt));
    assert.deepEqual(trend[0]!.options, ['EX', '259200']);
    assert.deepEqual(JSON.parse(trend[0]!.value), {
      capturedAt,
      ciiScores: ciiScores.map(({ region, combinedScore, computedAt }) => ({ region, combinedScore, computedAt })),
    });
    assert.deepEqual(
      gets.filter(key => key.startsWith(TREND_PREFIX)),
      getCiiTrendPriorCandidateBuckets(capturedAt).map(bucket => TREND_PREFIX + bucket),
    );

    stubRedis({ stored: { [LIVE_KEY]: JSON.stringify(fresh) } });
    assert.deepEqual(await readScores(), fresh);
    assert.deepEqual(gets, [LIVE_KEY]);
    assert.deepEqual(published(), []);
  });

  it('keeps movements identical across full, compact and mixed priors at both age limits', async t => {
    const now = Date.now();
    t.mock.method(Date, 'now', () => now);
    stubRedis();
    const base = await readScores();
    const newer = now - CII_TREND_PRIOR_MIN_AGE_MS;
    const older = now - CII_TREND_PRIOR_MAX_AGE_MS;
    const full = base.ciiScores.slice(0, 4).map((score, i) => ({
      ...score, combinedScore: score.combinedScore - [5, -5, 1, 2][i]!,
      computedAt: [newer, older, newer, older - 1][i]!,
    }));
    const compact = full.map(({ region, combinedScore, computedAt }) => ({ region, combinedScore, computedAt }));
    const expected = structuredClone(base);
    for (const [i, delta, trend] of [[0, 5, 'RISING'], [1, -5, 'FALLING'], [2, 1, 'STABLE']] as const) {
      Object.assign(expected.ciiScores[i]!, { dynamicScore: delta, trend: 'TREND_DIRECTION_' + trend });
    }
    for (const ciiScores of [full, compact, [full[0], ...compact.slice(1)]]) {
      stubRedis({ stored: {
        [trendKey(older)]: JSON.stringify({ capturedAt: older, ciiScores: [{ ...full[0], computedAt: older, combinedScore: 0 }] }),
        [trendKey(newer)]: JSON.stringify({ capturedAt: newer, ciiScores }),
      } });
      assert.deepEqual(await readScores(), expected);
    }
  });

  it('still serves and publishes fresh scores if the trend SET fails', async t => {
    const now = Date.now();
    t.mock.method(Date, 'now', () => now);
    stubRedis({ failing: [trendKey(now)] });
    const fresh = await readScores();
    assert.equal(fresh.degraded, false);
    for (const key of [trendKey(now), LIVE_KEY, STALE_KEY, SEED_META_KEY, 'risk:scores:history:IR']) {
      assert.ok(published().includes(key), key);
    }
  });
});

describe('risk-scores build with failed Redis reads', () => {
  for (const key of ['displacement:cross-border:v1', 'displacement:border-uk:v1', 'displacement:border-cbp:v1', 'displacement:border-frontex:v1', 'displacement:border-panama:v1']) {
    it(`retains the last good scores when ${key} cannot be read`, async () => {
      stubRedis({ failing: [key], stored: { [STALE_KEY]: JSON.stringify(stalePayload) } });
      const response = await getRiskScores({} as never, {} as never);
      assert.equal(response.stale, true);
      assert.equal(response.degraded, true);
      assert.equal(response.ciiScores[0]?.score, 77);
      assert.deepEqual(published(), []);
      assert.ok(rejectionRecord().some(record => record.value.includes(key)));
    });
  }

  it('uses the original envelope clock when applying an arrival surge', async () => {
    stubRedis();
    const base = await getRiskScores({} as never, {} as never);
    const baseScore = base.ciiScores.find(score => score.region === 'GB')!.combinedScore;
    const now = Date.now() - 60_000;
    for (const [age, boost] of [[0, 5], [3 * 86400000, 0]]) {
      stubRedis({ stored: { 'displacement:border-uk:v1': JSON.stringify({
        _seed: { fetchedAt: now - age },
        data: { routes: [{ id: 'english-channel', name: 'English Channel', countryCode: 'GB', kind: 'arrival', measure: 'daily',
          asOf: new Date(now - 86400000).toISOString().slice(0, 10), period: 'day', latestCount: 2000, last7Days: 14000, surge: true }] },
      }) } });
      const result = await getRiskScores({} as never, {} as never);
      assert.equal(result.ciiScores.find(score => score.region === 'GB')!.combinedScore, baseScore + boost);
    }
  });

  it('publishes nothing when the signal-family reads error', async () => {
    stubRedis({ failing: SIGNAL_FAMILY_KEYS });
    await getRiskScores({} as never, {} as never);
    assert.deepEqual(published(), [], 'a build computed from failed reads must not reach any cache or seed-meta');
  });

  it('still publishes a build whose inputs are genuinely absent', async () => {
    stubRedis();
    await getRiskScores({} as never, {} as never);
    assert.ok(published().includes(SEED_META_KEY), 'a real empty build still stamps seed-meta');
    assert.ok(published().includes('risk:scores:history:IR'), 'the real fresh leader build also publishes daily history');
  });

  it('publishes nothing when a single non-count source read errors', async () => {
    stubRedis({ failing: ['intelligence:gpsjam:v2'] });
    await getRiskScores({} as never, {} as never);
    assert.deepEqual(published(), [], 'every Redis input is load-bearing, not only the count families');
  });

  it('serves the existing stale payload flagged degraded and stale when the build is rejected', async () => {
    stubRedis({ failing: ['news:insights:v1'], stored: { [STALE_KEY]: JSON.stringify(stalePayload) } });
    const response = await getRiskScores({} as never, {} as never);
    assert.equal(response.degraded, true, 'a rejected build must not be served as a fresh one');
    assert.equal(response.stale, true, 'the fallback must be labelled stale');
    assert.equal(response.ciiScores[0]?.region, 'ZZ', 'the served scores must come from the stale key');
    assert.equal(response.ciiScores[0]?.score, 77);
    assert.deepEqual(published(), []);
  });

  it('writes neither the build nor a negative sentinel to the live key on rejection', async () => {
    stubRedis({ failing: ['news:insights:v1'] });
    await getRiskScores({} as never, {} as never);
    assert.ok(!writtenKeys().includes(LIVE_KEY), 'the live key must be left untouched by a rejected build');
    assert.ok(!writes.some((write) => write.value === JSON.stringify(NEG_SENTINEL)), 'no negative sentinel may be cached');
  });

  it('records the rejection with key names and failure classes but no payload values', async () => {
    const marker = 'PAYLOAD_MARKER_9f3c';
    stubRedis({
      failing: ['news:insights:v1'],
      stored: {
        'wildfire:fires-summary:v1': `{"byCountry":[${marker}`,
        'conflict:ucdp-events:v1': JSON.stringify({ events: [{ country: 'Ukraine', note: marker }] }),
      },
    });
    await getRiskScores({} as never, {} as never);
    assert.equal(rejectionRecord().length, 1, 'exactly one rejection record is written');
    const record = JSON.parse(rejectionRecord()[0]!.value) as { at: number; failedReads: Array<{ key: string; failure: string }> };
    assert.equal(typeof record.at, 'number');
    assert.deepEqual(
      [...record.failedReads].sort((a, b) => a.key.localeCompare(b.key)),
      [
        { key: 'news:insights:v1', failure: 'timeout' },
        { key: 'wildfire:fires-summary:v1', failure: 'parse' },
      ],
    );
    assert.ok(!rejectionRecord()[0]!.value.includes(marker), 'the record must not carry stored payload bytes');
    assert.equal(errorLogs.length, 1, 'one rejection log line');
    assert.ok(errorLogs[0]!.includes('news:insights:v1') && errorLogs[0]!.includes('wildfire:fires-summary:v1'), 'the log names the failed keys');
    assert.ok(!errorLogs[0]!.includes(marker), 'the log must not carry stored payload bytes');
  });

  it('publishes fresh scores when a trend-prior bucket read errors', async () => {
    const [targetBucket] = getCiiTrendPriorCandidateBuckets(Date.now());
    stubRedis({ failing: [TREND_PREFIX + targetBucket] });
    const response = await getRiskScores({} as never, {} as never);
    assert.equal(response.degraded, false, 'a trend-prior read error must not reject current scores');
    assert.ok(response.ciiScores.every(score => score.trend === 'TREND_DIRECTION_UNSPECIFIED' && score.dynamicScore === 0));
    assert.ok(published().includes(SEED_META_KEY), 'the build still publishes');
    assert.equal(rejectionRecord().length, 0, 'no rejection is recorded');
  });

  it('does not fall back to the previous displacement year when the current year read errors', async () => {
    stubRedis({
      failing: [DISPLACEMENT_CURRENT_KEY],
      stored: { [DISPLACEMENT_PREVIOUS_KEY]: JSON.stringify({ countries: [{ code: 'SDN', totalDisplaced: 1000 }] }) },
    });
    await getRiskScores({} as never, {} as never);
    assert.deepEqual(published(), [], 'an errored current-year read is not a missing year');
    assert.ok(!gets.includes(DISPLACEMENT_PREVIOUS_KEY), 'the previous year must not be consulted after an error');
  });

  it('still falls back to the previous displacement year when the current year is a miss', async () => {
    stubRedis({
      stored: { [DISPLACEMENT_PREVIOUS_KEY]: JSON.stringify({ countries: [{ code: 'SDN', totalDisplaced: 1000 }] }) },
    });
    await getRiskScores({} as never, {} as never);
    assert.ok(gets.includes(DISPLACEMENT_PREVIOUS_KEY), 'a genuine miss still consults the previous year');
    assert.ok(published().includes(SEED_META_KEY), 'a build from a miss-then-hit still publishes');
  });
});

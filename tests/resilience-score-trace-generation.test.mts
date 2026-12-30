import assert from 'node:assert/strict';
import { afterEach, describe, test } from 'node:test';

import {
  RESILIENCE_SCORE_CACHE_PREFIX,
  RESILIENCE_SCORE_TRACE_CACHE_PREFIX,
  RESILIENCE_STATIC_META_KEY,
  ensureResilienceScoreCached,
  ensureResilienceScoreGenerationCached,
  getCachedResilienceScores,
  rankingCacheTagMatches,
  scoreTraceCacheKey,
  stampRankingCacheTag,
  warmMissingResilienceScores,
  type ResilienceScoreTraceSidecar,
} from '../server/worldmonitor/resilience/v1/_shared.ts';
import {
  getResilienceIndicators,
  toGetResilienceIndicatorsResponse,
} from '../server/worldmonitor/resilience/v1/get-resilience-indicators.ts';
import { createRedisFetch } from './helpers/fake-upstash-redis.mts';
import { fixtureReader, RESILIENCE_FIXTURES } from './helpers/resilience-fixtures.mts';

const ORIGINAL_FETCH = globalThis.fetch;
const ORIGINAL_URL = process.env.UPSTASH_REDIS_REST_URL;
const ORIGINAL_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN;
const ORIGINAL_VERCEL_ENV = process.env.VERCEL_ENV;
const ORIGINAL_FINANCIAL_SYSTEM = process.env.RESILIENCE_FIN_SYS_EXPOSURE_ENABLED;

interface CachedScoreFixture {
  domains: Array<{ dimensions: Array<{ id: string; score: number }> }>;
  _traceGenerationId: string;
  _traceCacheIdentity: string;
  [key: string]: unknown;
}

function checkCompactTrace(trace: ResilienceScoreTraceSidecar) {
  const { indicators, dimensions } = trace.snapshot;
  // The previous writer stored the full flat rows a second time, in registry order.
  const legacyDimensions = dimensions.map(dimension => {
    const rows = indicators.filter(row => row.dimension === dimension.id);
    assert.deepEqual(dimension.indicators, rows.map(row => ({
      literalContribution: row.literalContribution,
      effectiveContribution: row.effectiveContribution,
    })), dimension.id);
    return { ...dimension, indicators: rows };
  });
  const legacy = { indicators, dimensions: legacyDimensions };
  const options = { ...trace, now: new Date('2026-08-30T12:00:00Z') };
  const response = toGetResilienceIndicatorsResponse(trace.countryCode, null, trace.snapshot, options);
  assert.deepEqual(response, toGetResilienceIndicatorsResponse(trace.countryCode, null, legacy, options));
  return response;
}

afterEach(() => {
  globalThis.fetch = ORIGINAL_FETCH;
  if (ORIGINAL_URL == null) delete process.env.UPSTASH_REDIS_REST_URL;
  else process.env.UPSTASH_REDIS_REST_URL = ORIGINAL_URL;
  if (ORIGINAL_TOKEN == null) delete process.env.UPSTASH_REDIS_REST_TOKEN;
  else process.env.UPSTASH_REDIS_REST_TOKEN = ORIGINAL_TOKEN;
  if (ORIGINAL_VERCEL_ENV == null) delete process.env.VERCEL_ENV;
  else process.env.VERCEL_ENV = ORIGINAL_VERCEL_ENV;
  if (ORIGINAL_FINANCIAL_SYSTEM == null) delete process.env.RESILIENCE_FIN_SYS_EXPOSURE_ENABLED;
  else process.env.RESILIENCE_FIN_SYS_EXPOSURE_ENABLED = ORIGINAL_FINANCIAL_SYSTEM;
});

describe('static metadata during ranking warm', () => {
  async function warm(meta: unknown, timeouts = 0) {
    process.env.UPSTASH_REDIS_REST_URL = 'https://redis.example';
    process.env.UPSTASH_REDIS_REST_TOKEN = 'token';
    process.env.VERCEL_ENV = 'production';
    const { fetchImpl, redis } = createRedisFetch(RESILIENCE_FIXTURES);
    if (meta == null) redis.delete(RESILIENCE_STATIC_META_KEY);
    else redis.set(RESILIENCE_STATIC_META_KEY, JSON.stringify(meta));
    let reads = 0;
    globalThis.fetch = async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (new URL(url).pathname === `/get/${encodeURIComponent(RESILIENCE_STATIC_META_KEY)}`) {
        if (++reads <= timeouts) throw new Error('timeout');
      }
      return fetchImpl(input, init);
    };
    const scores = await warmMissingResilienceScores(['AF', 'DE', 'CA']);
    return { scores, reads, redis };
  }

  const meta = { fetchedAt: Date.parse('2026-08-30T12:00:00Z'), failedDatasets: ['wgi'] };

  test('one raw GET supplies the date and failed datasets for every country', async () => {
    const { scores, reads, redis } = await warm(meta);
    assert.equal(scores.size, 3);
    assert.equal(reads, 1);
    for (const score of scores.values()) {
      assert.equal(score.dataVersion, '2026-08-30');
      const continuity = score.domains.flatMap(d => d.dimensions).find(d => d.id === 'stateContinuity');
      assert.equal(continuity?.imputationClass, 'source-failure');
      const cached = JSON.parse(redis.get(RESILIENCE_SCORE_CACHE_PREFIX + score.countryCode)!) as CachedScoreFixture;
      const trace = JSON.parse(redis.get(scoreTraceCacheKey(score.countryCode, cached._traceGenerationId))!);
      const response = checkCompactTrace(trace);
      assert.ok(response.indicators.some(row => row.dimension === 'stateContinuity' && row.state === 'source-failure'));
    }
  });

  test('joined countries share one recovery after three timeouts', async () => {
    const { scores, reads } = await warm(meta, 3);
    assert.equal(reads, 4);
    assert.equal(scores.get('AF')?.dataVersion, new Date().toISOString().slice(0, 10));
    assert.equal(scores.get('DE')?.dataVersion, '2026-08-30');
    assert.equal(scores.get('CA')?.dataVersion, '2026-08-30');
  });

  test('a genuine miss uses today after only the initial and joined reads', async () => {
    const { scores, reads } = await warm(null);
    assert.equal(scores.size, 3);
    assert.equal(reads, 2);
    for (const score of scores.values()) assert.equal(score.dataVersion, new Date().toISOString().slice(0, 10));
  });

  test('an invalid seed date cannot publish a score or trace dated today', async () => {
    const { scores, reads, redis } = await warm({ ...meta, fetchedAt: 'invalid-date' });
    assert.equal(reads, 1);
    assert.equal(scores.size, 0);
    assert.deepEqual(scores.failures.map(f => f.stage), ['compute', 'compute', 'compute']);
    assert.deepEqual([...redis.keys()].filter(key =>
      key.startsWith(RESILIENCE_SCORE_CACHE_PREFIX) || key.startsWith(RESILIENCE_SCORE_TRACE_CACHE_PREFIX)), []);
  });

  test('scoring starts while a custom metadata read is pending and survives its rejection', async () => {
    process.env.UPSTASH_REDIS_REST_URL = 'https://redis.example';
    process.env.UPSTASH_REDIS_REST_TOKEN = 'token';
    globalThis.fetch = createRedisFetch(RESILIENCE_FIXTURES).fetchImpl;
    let scoringStarted = false;
    let overlapped = false;
    const score = await ensureResilienceScoreCached('NO', async (key) => {
      if (key === RESILIENCE_STATIC_META_KEY) {
        await new Promise<void>(resolve => setImmediate(resolve));
        overlapped = scoringStarted;
        throw new Error('metadata unavailable');
      }
      if (key === 'resilience:static:NO') scoringStarted = true;
      return fixtureReader(key);
    });
    assert.ok(overlapped);
    assert.equal(score.dataVersion, new Date().toISOString().slice(0, 10));
  });
});

describe('resilience score trace generations', () => {
  test('the indicator endpoint explains the cached public score without rescoring newer seeds', async () => {
    process.env.UPSTASH_REDIS_REST_URL = 'https://redis.example';
    process.env.UPSTASH_REDIS_REST_TOKEN = 'token';
    process.env.VERCEL_ENV = 'production';
    const redisState = createRedisFetch({
      'seed-meta:resilience:static': { fetchedAt: Date.parse('2026-08-30T00:00:00.000Z') },
    });
    globalThis.fetch = redisState.fetchImpl;

    const score = await ensureResilienceScoreCached('NO', fixtureReader);
    assert.equal(score.dataVersion, '2024-04-03', 'the custom reader supplies the date, even when Redis differs');
    const cachedRaw = redisState.redis.get(`${RESILIENCE_SCORE_CACHE_PREFIX}NO`);
    assert.ok(cachedRaw);
    const cached = JSON.parse(cachedRaw) as Record<string, unknown>;
    assert.equal(typeof cached._traceGenerationId, 'string');
    assert.equal('_traceGenerationId' in score, false, 'private generation metadata must not cross the score API');

    let newerSeedReads = 0;
    const newerReader = async () => {
      newerSeedReads += 1;
      return { changedAfterScorePublication: true };
    };
    const generation = await ensureResilienceScoreGenerationCached('NO', newerReader);
    assert.equal(generation.trace.dataVersion, score.dataVersion);
    assert.equal(newerSeedReads, 0, 'a warm linked trace must not rescore newer seeds');
    const compact = checkCompactTrace(generation.trace);
    assert.ok(compact.indicators.some(row => row.state === 'inactive'));
    for (const dimension of compact.dimensions) {
      const roundedTotal = compact.indicators
        .filter(row => row.dimension === dimension.id)
        .reduce((sum, row) => sum + row.literalContribution, 0);
      assert.equal(dimension.literalContributionTotal, Number(roundedTotal.toFixed(4)));
    }

    const scoreDimensions = new Map(
      generation.score.domains.flatMap((domain) => domain.dimensions).map((dimension) => [dimension.id, dimension.score]),
    );
    for (const dimension of generation.trace.snapshot.dimensions) {
      assert.equal(dimension.score, scoreDimensions.get(dimension.id), `${dimension.id} must match the public score generation`);
      const contributionTotal = Number(dimension.indicators
        .reduce((sum, indicator) => sum + indicator.effectiveContribution, 0)
        .toFixed(4));
      if (dimension.active) {
        assert.equal(contributionTotal, dimension.score, `${dimension.id} contributions must reconcile to the public score`);
      }
    }

    const response = await getResilienceIndicators(
      { request: new Request('https://worldmonitor.app/api/resilience/v1/get-resilience-indicators?countryCode=NO') } as never,
      { countryCode: 'NO' },
    );
    for (const dimension of response.dimensions) {
      assert.equal(dimension.score, scoreDimensions.get(dimension.id));
      if (dimension.reconciliationAvailable) {
        assert.equal(dimension.effectiveContributionTotal, dimension.score);
      }
    }
  });

  test('a concurrent score-cache winner is paired with its own trace', async () => {
    process.env.UPSTASH_REDIS_REST_URL = 'https://redis.example';
    process.env.UPSTASH_REDIS_REST_TOKEN = 'token';
    process.env.VERCEL_ENV = 'production';
    const redisState = createRedisFetch({
      'seed-meta:resilience:static': { fetchedAt: Date.parse('2026-08-30T00:00:00.000Z') },
    });
    globalThis.fetch = redisState.fetchImpl;

    await ensureResilienceScoreCached('NO', fixtureReader);
    const scoreKey = `${RESILIENCE_SCORE_CACHE_PREFIX}NO`;
    const firstCached = JSON.parse(redisState.redis.get(scoreKey)!) as CachedScoreFixture;
    const secondCached = structuredClone(firstCached);
    const dimension = secondCached.domains[0].dimensions[0];
    const winningScore = dimension.score === 17 ? 18 : 17;
    dimension.score = winningScore;
    secondCached._traceGenerationId = 'concurrent-winner';

    const firstTraceKey = scoreTraceCacheKey('NO', String(firstCached._traceGenerationId));
    const secondTrace = structuredClone(JSON.parse(redisState.redis.get(firstTraceKey)!));
    secondTrace.generationId = 'concurrent-winner';
    secondTrace.snapshot.dimensions.find((item: { id: string }) => item.id === dimension.id).score = winningScore;
    redisState.redis.set(
      scoreTraceCacheKey('NO', 'concurrent-winner'),
      JSON.stringify(secondTrace),
    );

    let scoreReads = 0;
    globalThis.fetch = (async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (new URL(url).pathname === `/get/${encodeURIComponent(scoreKey)}`) {
        scoreReads += 1;
        if (scoreReads === 2) redisState.redis.set(scoreKey, JSON.stringify(secondCached));
      }
      return redisState.fetchImpl(input, init);
    }) as typeof fetch;

    const generation = await ensureResilienceScoreGenerationCached('NO', fixtureReader);
    const publicDimension = generation.score.domains
      .flatMap((domain) => domain.dimensions)
      .find((item) => item.id === dimension.id);
    const traceDimension = generation.trace.snapshot.dimensions.find((item) => item.id === dimension.id);
    assert.equal(publicDimension?.score, winningScore);
    assert.equal(traceDimension?.score, winningScore);
    assert.equal(generation.trace.generationId, 'concurrent-winner');
  });

  test('finance activation invalidates score and ranking cache identities', async () => {
    process.env.UPSTASH_REDIS_REST_URL = 'https://redis.example';
    process.env.UPSTASH_REDIS_REST_TOKEN = 'token';
    process.env.VERCEL_ENV = 'production';
    process.env.RESILIENCE_FIN_SYS_EXPOSURE_ENABLED = 'false';
    const redisState = createRedisFetch({
      'seed-meta:resilience:static': { fetchedAt: Date.parse('2026-08-30T00:00:00.000Z') },
    });
    globalThis.fetch = redisState.fetchImpl;

    await ensureResilienceScoreCached('NO', fixtureReader);
    const ranking = stampRankingCacheTag({ items: [] });
    assert.equal((await getCachedResilienceScores(['NO'])).size, 1);
    assert.equal(rankingCacheTagMatches(ranking), true);

    process.env.RESILIENCE_FIN_SYS_EXPOSURE_ENABLED = 'true';
    assert.equal((await getCachedResilienceScores(['NO'])).size, 0);
    assert.equal(rankingCacheTagMatches(ranking), false);
  });
});

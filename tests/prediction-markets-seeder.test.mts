import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildBootstrapPools } from '../scripts/_prediction-classify.mjs';
import { PUBLISH_BLOCKED_EXIT_CODE } from '../scripts/_seed-utils.mjs';
import fixture from './fixtures/prediction-markets-raw-candidates.json' with { type: 'json' };
import { createRedisFetch } from './helpers/fake-upstash-redis.mts';

const bootstrapKey = 'prediction:markets-bootstrap:v1';
const metaKey = 'seed-meta:prediction:markets';
const countryKey = 'prediction:markets-country-index:v1';
const redisUrl = 'https://prediction-seed-test.invalid';

const kalshiEvents = Array.from({ length: 6 }, (_, index) => ({
  title: `Will the Fed cut rates at meeting ${index + 1}?`,
  markets: [{
    ticker: `KXFED-${index}`,
    market_type: 'binary',
    status: 'active',
    last_price_dollars: '0.40',
    volume_fp: '10000',
  }],
}));

for (const partialSuccess of [false, true]) {
  const scenario = partialSuccess ? 'one-empty-tag' : 'all-tags-failed';
  test(`prediction bootstrap with healthy Kalshi and ${scenario}`, async (t) => {
    const env = {
      UPSTASH_REDIS_REST_URL: redisUrl,
      UPSTASH_REDIS_REST_TOKEN: 'test-token',
      WM_ALLOW_ENV_LOAD_IN_TESTS: '0',
    };
    for (const [key, value] of Object.entries(env)) {
      const previous = process.env[key];
      process.env[key] = value;
      t.after(() => {
        if (previous === undefined) delete process.env[key];
        else process.env[key] = previous;
      });
    }

    const { pools } = buildBootstrapPools(fixture.markets, { now: Date.parse('2026-08-04T00:00:00Z') });
    const meta = {
      fetchedAt: 1,
      recordCount: Object.values(pools).flat().length,
      schemaVersion: 1,
      sourceVersion: 'prediction-markets-v1',
      state: 'OK',
    };
    const previous = { _seed: meta, data: { ...pools, fetchedAt: 1 } };
    const previousCountry = { countries: { US: [{ title: 'Previous market' }] }, fetchedAt: 1 };
    const { fetchImpl, redis, expires } = createRedisFetch({
      [bootstrapKey]: previous,
      [metaKey]: meta,
      [countryKey]: previousCountry,
    });
    t.mock.method(globalThis, 'fetch', async (input: string, init?: RequestInit) => {
      const url = new URL(input);
      if (url.origin === redisUrl) return fetchImpl(input, init);
      if (url.hostname === 'gamma-api.polymarket.com') {
        if (partialSuccess && url.searchParams.get('tag_slug') === 'tech') return Response.json([]);
        throw new TypeError('fetch failed', { cause: new Error('connection reset') });
      }
      if (url.hostname === 'api.elections.kalshi.com') {
        if (url.pathname.endsWith('/events')) return Response.json({ events: kalshiEvents });
        if (url.pathname.endsWith('/markets/orderbooks')) return Response.json({ orderbooks: [] });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });
    const sigtermListeners = new Set(process.rawListeners('SIGTERM'));
    t.after(() => {
      for (const listener of process.rawListeners('SIGTERM')) {
        if (!sigtermListeners.has(listener)) process.removeListener('SIGTERM', listener);
      }
    });
    const exit = new Error('Seeder exited');
    const exitMock = t.mock.method(process, 'exit', () => { throw exit; });
    await assert.rejects(import(`../scripts/seed-prediction-markets.mjs?${scenario}`), (error) => error === exit);

    const stored = JSON.parse(redis.get(bootstrapKey)!);
    assert.equal(redis.get(countryKey), JSON.stringify(previousCountry));
    if (partialSuccess) {
      assert.deepEqual(Object.keys(stored.data).sort(), ['fetchedAt', 'finance', 'geopolitical', 'tech']);
      assert.equal(stored.data.finance.length, kalshiEvents.length);
      assert.deepEqual(stored.data.tech, []);
      assert.equal(stored._seed.recordCount, kalshiEvents.length);
      assert.equal(exitMock.mock.calls[0].arguments[0], 0);
    } else {
      assert.equal(stored._seed.recordCount, meta.recordCount, 'keep the last-good bootstrap after total Polymarket failure');
      assert.deepEqual(stored, previous);
      assert.equal(redis.get(metaKey), JSON.stringify(meta));
      assert.ok(expires.has(bootstrapKey), 'extend the last-good bootstrap TTL');
      assert.equal(exitMock.mock.calls[0].arguments[0], PUBLISH_BLOCKED_EXIT_CODE);
    }
  });
}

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

// `published` is the snapshot already in Redis when the run starts.
const scenarios = [
  { scenario: 'one-empty-tag', partialSuccess: true, published: 'both-venues' },
  { scenario: 'all-tags-failed', partialSuccess: false, published: 'both-venues' },
  { scenario: 'all-tags-failed-nothing-published', partialSuccess: false, published: 'none' },
  { scenario: 'all-tags-failed-kalshi-only-published', partialSuccess: false, published: 'kalshi-only' },
  { scenario: 'all-tags-failed-snapshot-unreadable', partialSuccess: false, published: 'unreadable' },
  { scenario: 'both-venues-failed-nothing-published', partialSuccess: false, published: 'none', kalshiDown: true },
];

for (const { scenario, partialSuccess, published, kalshiDown = false } of scenarios) {
  test(`prediction bootstrap with ${scenario}`, async (t) => {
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
    const previousPools = published === 'kalshi-only'
      ? { geopolitical: [], tech: [], finance: [{ title: 'Previous Kalshi market', yesPrice: 40, source: 'kalshi' }] }
      : pools;
    const previous = { _seed: meta, data: { ...previousPools, fetchedAt: 1 } };
    const previousCountry = { countries: { US: [{ title: 'Previous market' }] }, fetchedAt: 1 };
    const { fetchImpl, redis, expires } = createRedisFetch({
      ...(published === 'none' ? {} : { [bootstrapKey]: previous, [metaKey]: meta }),
      [countryKey]: previousCountry,
    });
    t.mock.method(globalThis, 'fetch', async (input: string, init?: RequestInit) => {
      const url = new URL(input);
      if (url.origin === redisUrl) {
        if (published === 'unreadable' && url.pathname === `/get/${encodeURIComponent(bootstrapKey)}`) {
          return new Response('unavailable', { status: 500 });
        }
        return fetchImpl(input, init);
      }
      if (url.hostname === 'gamma-api.polymarket.com') {
        if (partialSuccess && url.searchParams.get('tag_slug') === 'tech') return Response.json([]);
        throw new TypeError('fetch failed', { cause: new Error('connection reset') });
      }
      if (url.hostname === 'api.elections.kalshi.com') {
        if (kalshiDown) throw new TypeError('fetch failed');
        if (url.pathname.endsWith('/events')) return Response.json({ events: kalshiEvents });
        if (url.pathname.endsWith('/markets/orderbooks')) return Response.json({ orderbooks: [] });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });
    // Skip the 300 ms pause between the 23 tag requests; other timers are untouched.
    const realSetTimeout = globalThis.setTimeout;
    t.mock.method(globalThis, 'setTimeout', ((fn: () => void, ms?: number) => (
      realSetTimeout(fn, ms === 300 ? 0 : ms)
    )) as typeof setTimeout);
    const sigtermListeners = new Set(process.rawListeners('SIGTERM'));
    t.after(() => {
      for (const listener of process.rawListeners('SIGTERM')) {
        if (!sigtermListeners.has(listener)) process.removeListener('SIGTERM', listener);
      }
    });
    const exit = new Error('Seeder exited');
    const exitMock = t.mock.method(process, 'exit', () => { throw exit; });
    await assert.rejects(import(`../scripts/seed-prediction-markets.mjs?${scenario}`), (error) => error === exit);

    assert.equal(redis.get(countryKey), JSON.stringify(previousCountry));
    if (kalshiDown) {
      assert.equal(redis.has(bootstrapKey), false);
      assert.equal(exitMock.mock.calls[0].arguments[0], PUBLISH_BLOCKED_EXIT_CODE);
      return;
    }
    const stored = JSON.parse(redis.get(bootstrapKey)!);
    const publishes = partialSuccess || published === 'none' || published === 'kalshi-only';
    if (publishes) {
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

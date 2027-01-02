import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  GMX_MARKETS,
  GMX_SNAPSHOT_MAX_AGE_MS,
  computeLongShare,
  parseIntegerString,
  buildGmxOpenInterestSnapshot,
  validateGmxSnapshot,
} from '../scripts/shared/gmx-open-interest.js';
import {
  BITPONT_GMX_MARKETS_URL,
  CANONICAL_KEY,
  GMX_ACTIVATION_KEY,
  fetchGmxMarkets,
  runGmxOpenInterestSeed,
} from '../scripts/seed-gmx-open-interest.mjs';

const [BTC, ETH] = GMX_MARKETS;
const NOW = 1_798_824_362_223;

function market(meta, overrides = {}) {
  return {
    id: meta.symbol.toLowerCase(),
    address: meta.address,
    available: true,
    updatedAt: NOW - 2_000,
    longInterest: '30',
    shortInterest: '70',
    ...overrides,
  };
}

function payload(markets, overrides = {}) {
  return {
    state: 'available',
    freshness: 'observed',
    servedAt: NOW,
    observedAt: NOW,
    data: { network: 'arbitrum', at: NOW, markets },
    ...overrides,
  };
}

describe('GMX open interest parsing', () => {
  it('parses integer strings exactly and rejects other shapes', () => {
    assert.equal(parseIntegerString('0001'), null);
    assert.equal(parseIntegerString(' 42 ').value, 42n);
    assert.equal(parseIntegerString('-1'), null);
    assert.equal(parseIntegerString(42), null);
    assert.equal(parseIntegerString('1.5'), null);
  });

  it('computes the long share from big integer side totals', () => {
    assert.equal(computeLongShare('1', '3'), 0.25);
    // Values beyond Number.MAX_SAFE_INTEGER stay exact.
    const long = '6259841754507497084211082570680378050';
    const short = '6022868877696855888109554573081412505';
    assert.equal(computeLongShare(long, short), 0.509646);
  });

  it('suppresses the share for a zero total or unparseable side', () => {
    assert.equal(computeLongShare('0', '0'), null);
    assert.equal(computeLongShare('', '10'), null);
    assert.equal(computeLongShare('10', null), null);
  });

  it('identifies markets by network and address and uses updatedAt in ms', () => {
    const snapshot = buildGmxOpenInterestSnapshot(payload([
      market(ETH, { longInterest: '40', shortInterest: '60' }),
      market(BTC, { longInterest: '50', shortInterest: '50', updatedAt: NOW - 1_000 }),
    ]), NOW);
    const btc = snapshot.markets.find((m) => m.symbol === 'BTC');
    const eth = snapshot.markets.find((m) => m.symbol === 'ETH');
    assert.equal(btc.address, BTC.address);
    assert.equal(btc.updatedAt, NOW - 1_000);
    assert.equal(btc.longShare, 0.5);
    assert.equal(eth.longShare, 0.4);
    assert.equal(snapshot.network, 'arbitrum');
  });

  it('suppresses the share for unavailable, missing or stale markets', () => {
    const stale = buildGmxOpenInterestSnapshot(payload([
      market(BTC, { updatedAt: NOW - GMX_SNAPSHOT_MAX_AGE_MS - 1 }),
      market(ETH, { available: false }),
    ]), NOW);
    const btc = stale.markets.find((m) => m.symbol === 'BTC');
    const eth = stale.markets.find((m) => m.symbol === 'ETH');
    assert.equal(btc.longShare, null);
    assert.equal(btc.stale, true);
    assert.equal(eth.longShare, null);
    assert.equal(eth.unavailable, true);
    assert.equal(eth.longInterest, '');

    const missing = buildGmxOpenInterestSnapshot(payload([market(ETH)]), NOW);
    const missingBtc = missing.markets.find((m) => m.symbol === 'BTC');
    assert.equal(missingBtc.unavailable, true);
    assert.equal(missingBtc.longShare, null);

    const flaggedStale = buildGmxOpenInterestSnapshot(payload([market(BTC), market(ETH)], { freshness: 'stale' }), NOW);
    assert.ok(flaggedStale.markets.every((m) => m.stale && m.longShare === null));
  });

  it('rejects a non-arbitrum or malformed payload', () => {
    assert.throws(() => buildGmxOpenInterestSnapshot({ data: { network: 'base', markets: [] } }, NOW), /network/);
    assert.throws(() => buildGmxOpenInterestSnapshot({ data: { network: 'arbitrum' } }, NOW), /markets/);
    assert.throws(() => buildGmxOpenInterestSnapshot({}, NOW), /missing data/);
  });

  it('requires both configured rows and at least one readable market', () => {
    const both = buildGmxOpenInterestSnapshot(payload([market(BTC), market(ETH)]), NOW);
    assert.equal(validateGmxSnapshot(both), true);
    const unavailable = buildGmxOpenInterestSnapshot(payload([
      market(BTC, { available: false }),
      market(ETH, { available: false }),
    ]), NOW);
    assert.equal(validateGmxSnapshot(unavailable), false);
    assert.equal(validateGmxSnapshot({ markets: [both.markets[0]] }), false);
    assert.equal(validateGmxSnapshot(null), false);
  });
});

describe('GMX seeder', () => {
  it('fetches the Bitpont gmx.markets endpoint with a user agent', async () => {
    let request;
    const body = payload([market(BTC), market(ETH)]);
    await fetchGmxMarkets(async (url, init) => {
      request = { url, init };
      return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
    });
    assert.equal(request.url, BITPONT_GMX_MARKETS_URL);
    assert.equal(request.init.method, 'GET');
    assert.ok(request.init.headers['User-Agent']);
  });

  it('honors Retry-After on 429 as a retryable provider error', async () => {
    await assert.rejects(
      () => fetchGmxMarkets(async () => new Response('{}', {
        status: 429,
        headers: { 'Content-Type': 'application/json', 'Retry-After': '12' },
      })),
      (err) => err.status === 429 && err.retryAfterMs === 12_000 && err.nonRetryable !== true,
    );
  });

  it('rejects a non-JSON content type', async () => {
    await assert.rejects(
      () => fetchGmxMarkets(async () => new Response('<html>', { status: 200, headers: { 'Content-Type': 'text/html' } })),
      /content-type/,
    );
  });

  it('publishes the canonical snapshot under the market:gmx-open-interest:v1 key', async () => {
    let captured;
    await runGmxOpenInterestSeed({
      fetchGmxMarketsImpl: async () => payload([market(BTC), market(ETH)]),
      runSeedImpl: async (domain, resource, key, fetchFn, options) => {
        captured = { domain, resource, key, options, data: await fetchFn() };
        return captured.data;
      },
    });
    assert.equal(CANONICAL_KEY, 'market:gmx-open-interest:v1');
    assert.equal(captured.domain, 'market');
    assert.equal(captured.resource, 'gmx-open-interest');
    assert.equal(captured.key, CANONICAL_KEY);
    assert.equal(captured.options.validateFn(captured.data), true);
    assert.equal(captured.data.markets.length, 2);
    assert.equal(captured.options.maxStaleMin, 30);
    assert.equal(captured.options.ttlSeconds > captured.options.maxStaleMin * 60, true);
  });

  it('writes the activation marker only after a fresh readable publish', async () => {
    let activateCalls = 0;
    let capturedOptions;
    await runGmxOpenInterestSeed({
      fetchGmxMarketsImpl: async () => payload([market(BTC, { available: false }), market(ETH, { available: false })]),
      runSeedImpl: async (_d, _r, _k, fetchFn, options) => {
        capturedOptions = options;
        return fetchFn();
      },
      markActivatedImpl: async () => { activateCalls += 1; },
    });
    capturedOptions.afterFreshness({ markets: [{ unavailable: true }, { unavailable: true }] });
    assert.equal(activateCalls, 0);
    capturedOptions.afterFreshness({ markets: [{ unavailable: false }] });
    assert.equal(activateCalls, 1);
    assert.equal(GMX_ACTIVATION_KEY, 'seed-activated:market:gmx-open-interest');
  });
});

describe('getGmxOpenInterest handler', () => {
  const cacheStore = new Map();
  const originalFetch = globalThis.fetch;
  const originalEnv = {
    UPSTASH_REDIS_REST_URL: process.env.UPSTASH_REDIS_REST_URL,
    UPSTASH_REDIS_REST_TOKEN: process.env.UPSTASH_REDIS_REST_TOKEN,
    VERCEL_ENV: process.env.VERCEL_ENV,
  };
  let mapGmxOpenInterest;
  let getGmxOpenInterest;

  before(async () => {
    process.env.UPSTASH_REDIS_REST_URL = 'https://stub-upstash.test';
    process.env.UPSTASH_REDIS_REST_TOKEN = 'stub-token';
    process.env.VERCEL_ENV = 'production';
    globalThis.fetch = async (url) => {
      const urlStr = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
      const getMatch = urlStr.match(/\/get\/([^/?#]+)$/);
      if (getMatch) {
        const key = decodeURIComponent(getMatch[1]);
        return new Response(JSON.stringify({ result: cacheStore.has(key) ? JSON.stringify(cacheStore.get(key)) : null }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return originalFetch(url);
    };
    ({ mapGmxOpenInterest, getGmxOpenInterest } = await import('../server/worldmonitor/market/v1/get-gmx-open-interest.ts'));
  });

  after(() => {
    globalThis.fetch = originalFetch;
    for (const [name, value] of Object.entries(originalEnv)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  beforeEach(() => cacheStore.clear());

  it('maps a valid cached snapshot into the RPC response', async () => {
    cacheStore.set(CANONICAL_KEY, buildGmxOpenInterestSnapshot(payload([
      market(BTC, { longInterest: '51', shortInterest: '49' }),
      market(ETH, { updatedAt: NOW - GMX_SNAPSHOT_MAX_AGE_MS - 1 }),
    ]), NOW));
    const resp = await getGmxOpenInterest({}, {});
    assert.equal(resp.unavailable, false);
    assert.equal(resp.network, 'arbitrum');
    assert.equal(resp.markets.length, 2);
    const btc = resp.markets.find((m) => m.symbol === 'BTC');
    const eth = resp.markets.find((m) => m.symbol === 'ETH');
    assert.equal(btc.longShare, 0.51);
    assert.equal(btc.longInterest, '51');
    assert.equal(eth.stale, true);
    assert.equal(eth.longShare, undefined);
  });

  it('reports unavailable for a missing or malformed snapshot', () => {
    assert.equal(mapGmxOpenInterest(null).unavailable, true);
    assert.deepEqual(mapGmxOpenInterest({ markets: [] }), {
      ts: 0, fetchedAt: '', network: 'arbitrum', markets: [], unavailable: true,
    });
  });

  it('reports unavailable when Redis is empty', async () => {
    const resp = await getGmxOpenInterest({}, {});
    assert.equal(resp.unavailable, true);
    assert.deepEqual(resp.markets, []);
  });
});

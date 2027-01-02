import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  GMX_MARKETS,
  GMX_SNAPSHOT_MAX_AGE_MS,
  applyGmxFreshness,
  computeLongShare,
  parseIntegerString,
  buildGmxOpenInterestSnapshot,
  validateGmxSnapshot,
} from '../scripts/shared/gmx-open-interest.js';
import {
  BITPONT_GMX_MARKETS_URL,
  CANONICAL_KEY,
  GMX_ACTIVATION_KEY,
  GMX_COOLDOWN_KEY,
  fetchGmxMarkets,
  recordGmxCooldown,
  readGmxCooldown,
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

  it('re-checks freshness at read time and suppresses an aged snapshot share', () => {
    const fresh = buildGmxOpenInterestSnapshot(payload([market(BTC), market(ETH)]), NOW);
    assert.equal(applyGmxFreshness(fresh, NOW).markets[0].longShare, 0.3);
    const aged = applyGmxFreshness(fresh, NOW + GMX_SNAPSHOT_MAX_AGE_MS + 1);
    assert.ok(aged.markets.every((m) => m.stale === true && m.longShare === null));
    // An old market row is suppressed even when the snapshot itself is new.
    const oneOld = buildGmxOpenInterestSnapshot(payload([
      market(BTC),
      market(ETH, { updatedAt: NOW - GMX_SNAPSHOT_MAX_AGE_MS - 1 }),
    ]), NOW);
    const agedOne = applyGmxFreshness(oneOld, NOW + 1_000);
    assert.equal(agedOne.markets.find((m) => m.symbol === 'ETH').longInterest, '30');
    assert.equal(agedOne.markets.find((m) => m.symbol === 'ETH').longShare, null);
  });
});

describe('GMX seeder', () => {
  it('fetches the Bitpont gmx.markets endpoint with a user agent', async () => {
    let request;
    const body = payload([market(BTC), market(ETH)]);
    await fetchGmxMarkets(async (url, init) => {
      request = { url, init };
      return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }, { readCooldown: async () => 0, recordCooldown: async () => true });
    assert.equal(request.url, BITPONT_GMX_MARKETS_URL);
    assert.equal(request.init.method, 'GET');
    assert.ok(request.init.headers['User-Agent']);
  });

  it('honors Retry-After on 429 as a retryable provider error', async () => {
    await assert.rejects(
      () => fetchGmxMarkets(async () => new Response('{}', {
        status: 429,
        headers: { 'Content-Type': 'application/json', 'Retry-After': '12' },
      }), { readCooldown: async () => 0, recordCooldown: async () => true }),
      (err) => err.status === 429 && err.retryAfterMs === 12_000 && err.nonRetryable !== true,
    );
  });

  it('persists an uncapped Retry-After deadline and defers the next fetch until it expires', async () => {
    let stored = null;
    const command = async (_url, _token, cmd) => {
      if (cmd[0] === 'GET') return { result: stored };
      stored = cmd[2];
      return { result: 'OK' };
    };
    const creds = { url: 'https://fixture', token: 'fixture' };
    const now = 1_798_824_362_223;
    // Retry-After: 900 exceeds the shared 60s retry cap; the whole cooldown persists.
    await assert.rejects(
      () => fetchGmxMarkets(async () => new Response('{}', {
        status: 429,
        headers: { 'Content-Type': 'application/json', 'Retry-After': '900' },
      }), {
        now: () => now,
        readCooldown: (opts) => readGmxCooldown({ ...opts, creds, command }),
        recordCooldown: (ms, opts) => recordGmxCooldown(ms, { ...opts, creds, command }),
      }),
      (err) => err.status === 429 && err.nonRetryable === true,
    );
    assert.ok(stored, 'cooldown deadline is stored');
    const remaining = await readGmxCooldown({ now: now + 1_000, creds, command });
    assert.equal(remaining, 899_000);
    let calls = 0;
    await assert.rejects(
      () => fetchGmxMarkets(async () => { calls += 1; return new Response('{}'); }, {
        now: () => now + 5 * 60_000,
        readCooldown: (opts) => readGmxCooldown({ ...opts, creds, command }),
        recordCooldown: (ms, opts) => recordGmxCooldown(ms, { ...opts, creds, command }),
      }),
      (err) => err.nonRetryable === true && /cooldown active/.test(err.message),
    );
    assert.equal(calls, 0, 'no upstream request during the persisted cooldown');
    assert.equal(GMX_COOLDOWN_KEY, 'market:gmx-open-interest:cooldown:v1');
  });

  it('does not shorten an existing longer cooldown with a shorter 429 hint', async () => {
    const creds = { url: 'https://fixture', token: 'fixture' };
    const now = 1_798_824_362_223;
    let stored = JSON.stringify({ until: now + 600_000, cooldownMs: 600_000, recordedAt: now });
    const writes = [];
    const command = async (_url, _token, cmd) => {
      if (cmd[0] === 'GET') return { result: stored };
      writes.push(cmd);
      stored = cmd[2];
      return { result: 'OK' };
    };
    await recordGmxCooldown(60_000, { now, creds, command, readCooldown: (opts) => readGmxCooldown({ ...opts, creds, command }) });
    assert.equal(writes.length, 0, 'shorter deadline never overwrites the longer one');
  });

  it('rejects a non-JSON content type', async () => {
    await assert.rejects(
      () => fetchGmxMarkets(async () => new Response('<html>', { status: 200, headers: { 'Content-Type': 'text/html' } }), { readCooldown: async () => 0, recordCooldown: async () => true }),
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
    const liveNow = Date.now();
    cacheStore.set(CANONICAL_KEY, buildGmxOpenInterestSnapshot(payload([
      market(BTC, { longInterest: '51', shortInterest: '49', updatedAt: liveNow - 2_000 }),
      market(ETH, { updatedAt: liveNow - GMX_SNAPSHOT_MAX_AGE_MS - 1 }),
    ], { servedAt: liveNow, observedAt: liveNow }), liveNow));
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

  it('suppresses a share and flags stale when the retained snapshot ages past the window', () => {
    const fresh = buildGmxOpenInterestSnapshot(payload([
      market(BTC, { longInterest: '51', shortInterest: '49' }),
      market(ETH),
    ]), NOW);
    assert.equal(fresh.markets.find((m) => m.symbol === 'BTC').stale, false);
    const aged = mapGmxOpenInterest(fresh, NOW + GMX_SNAPSHOT_MAX_AGE_MS + 1);
    const agedBtc = aged.markets.find((m) => m.symbol === 'BTC');
    assert.equal(agedBtc.stale, true);
    assert.equal(agedBtc.longShare, undefined);
    assert.equal(agedBtc.longInterest, '51', 'raw totals stay available');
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

  it('suppresses a stale stored share on the public bootstrap path too', async () => {
    const { sanitizeBootstrapValue: edgeSanitize } = await import('../api/_bootstrap-public-payload.js');
    const { sanitizeBootstrapValue: workerSanitize } = await import('../scripts/_bootstrap-public-payload.mjs');
    const old = Date.now() - GMX_SNAPSHOT_MAX_AGE_MS - 60_000;
    const snapshot = buildGmxOpenInterestSnapshot(payload([
      market(BTC, { longInterest: '51', shortInterest: '49', updatedAt: old }),
      market(ETH, { updatedAt: old }),
    ]), old + 2_000);
    // The seed published while fresh (stale: false); both edge copies must
    // re-check the clocks and suppress the shares once they age at serve time.
    assert.equal(snapshot.markets[0].stale, false);
    const seeded = {
      ...snapshot,
      markets: snapshot.markets.map((m) => ({ ...m, stale: false, longShare: 0.5 })),
    };
    for (const sanitize of [edgeSanitize, workerSanitize]) {
      const served = sanitize('gmxOpenInterest', seeded);
      assert.ok(served.markets.every((m) => m.stale === true && m.longShare === null));
      assert.equal(served.markets[0].longInterest, '51');
    }
  });
});

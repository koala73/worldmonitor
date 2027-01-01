/**
 * Regression tests for #6775 / audit R12: the market-stocks and commodities
 * seeders in ais-relay.cjs each write envelopes and a bare seed-meta key.
 * `envelopeWrite` defaults `fetchedAt` to `Date.now()` when the caller's
 * `meta` doesn't supply one — so unless the seeder computes `fetchedAt` once
 * and threads it through every write, each write for a single logical
 * publish samples the clock independently, and `_seed.fetchedAt` (envelope)
 * disagrees with `seed-meta.fetchedAt` for that same publish.
 *
 * ais-relay.cjs starts an HTTP/WebSocket server, poll loops, and intervals at
 * top level (no require.main guard), so it cannot be require()d from a test.
 * Instead we lift the real function bodies (envelopeWrite, buildEnvelope, and
 * the seeder under test) out of the production source and eval them together,
 * so the assertions run against the shipped code, not a copy. Free variables
 * the extracted code relies on (fetch helpers, Redis primitives, config) are
 * supplied as globals, mirroring scripts/ais-relay-entity-decode.test.cjs.
 *
 * Run: node --test scripts/ais-relay-seed-fetchedat.test.cjs
 */
'use strict';

const { strict: assert } = require('node:assert');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const test = require('node:test');
const { energyQuoteProvenance } = require('./shared/oil-quote-provenance.cjs');
const {
  mergeLastGoodQuotes,
  planYahooRefresh,
  resolveMergedQuotesAsOf,
} = require('./shared/market-quote-refresh.cjs');
const { QUOTE_SPARKLINE_MAX_POINTS, capQuoteSparklines } = require('./shared/quote-sparkline.cjs');

const relaySource = readFileSync(join(__dirname, 'ais-relay.cjs'), 'utf8');

// Extracts one or more top-level function declarations (async or sync) from
// the relay source and evaluates them together in a single Function scope so
// they can call one another (e.g. envelopeWrite -> buildEnvelope) exactly as
// they do in production. Any identifier the bundle doesn't define itself
// (fetch helpers, Redis primitives, module-level config/state) resolves
// against globalThis at call time — set those up as globals before calling.
function loadFunctions(names) {
  const bodies = names.map((name) => {
    const match = relaySource.match(new RegExp(`(?:async\\s+)?function ${name}\\([^)]*\\) \\{[\\s\\S]*?\\n\\}`));
    assert.ok(match, `could not locate ${name}() in ais-relay.cjs`);
    return match[0];
  });
  // eslint-disable-next-line no-new-func
  return new Function(`${bodies.join('\n')}\nreturn { ${names.join(', ')} };`)();
}

const { envelopeWrite, buildEnvelope } = loadFunctions(['buildEnvelope', 'envelopeWrite']);
void buildEnvelope; // pulled in only so envelopeWrite can call it
globalThis.envelopeWrite = envelopeWrite;
// seedMarketQuotes caps the sparklines it publishes with the shared helper the relay requires at load.
globalThis.capQuoteSparklines = capQuoteSparklines;

// Records every upstashSet(key, value, ttlSeconds) call — both the ones made
// indirectly through envelopeWrite and the seeder's own bare seed-meta write.
function captureUpstashSet() {
  const calls = [];
  const upstashSet = async (key, value, ttlSeconds) => {
    calls.push({ key, value, ttlSeconds });
    return true;
  };
  return { calls, upstashSet };
}

// Makes Date.now() return a strictly increasing value on every call, so a
// bug that samples the clock independently at each write is guaranteed to
// disagree between writes (as opposed to two real Date.now() calls a
// microtask apart landing on the same millisecond and hiding the bug).
function mockIncrementingClock() {
  let counter = 1_700_000_000_000;
  const original = Date.now;
  Date.now = () => counter++;
  return () => { Date.now = original; };
}

function fetchedAtValuesFor(calls, keys) {
  return calls
    .filter((c) => keys.includes(c.key))
    .map((c) => (c.value && c.value._seed ? c.value._seed.fetchedAt : c.value.fetchedAt));
}

test('seedCommodityQuotes: envelope fetchedAt matches seed-meta fetchedAt for one publish', async () => {
  const { seedCommodityQuotes } = loadFunctions(['seedCommodityQuotes']);
  globalThis.seedCommodityQuotes = seedCommodityQuotes;
  globalThis.energyQuoteProvenance = energyQuoteProvenance;

  globalThis.COMMODITY_SYMBOLS = ['CL=F', 'NG=F', 'GC=F'];
  globalThis.COMMODITY_META = new Map([
    ['CL=F', { name: 'Crude Oil', display: 'Crude Oil' }],
    ['NG=F', { name: 'Natural Gas', display: 'NATGAS' }],
    ['GC=F', { name: 'Gold', display: 'Gold' }],
  ]);
  const lastTradeAt = 1_699_999_880;
  globalThis.fetchYahooChartDirect = async () => ({ price: 100, change: 1, sparkline: [1, 2, 3], lastTradeAt });
  globalThis._commoditySparkline = async (_symbol, quote) => ({ sparkline: quote.sparkline });
  globalThis.sleep = async () => {};
  globalThis.upstashExpire = async () => true;
  globalThis.MARKET_SEED_TTL = 7200;
  globalThis.publishNotificationEvent = async () => {};
  globalThis.marketAlertCoalesceKey = () => 'coalesce-key';

  const { calls, upstashSet } = captureUpstashSet();
  globalThis.upstashSet = upstashSet;
  const restoreClock = mockIncrementingClock();

  try {
    const count = await seedCommodityQuotes();
    assert.equal(count, 3);
  } finally {
    restoreClock();
  }

  assert.deepEqual(calls.map(c => [c.key, c.ttlSeconds]), [
    ['market:commodities-bootstrap:v1', 7200],
    ['seed-meta:market:commodities', 604800],
  ]);
  const [{ value: { data, _seed } }, { value: meta }] = calls;
  assert.equal(_seed.sourceVersion, 'market-commodities');
  assert.equal(_seed.recordCount, 3);
  assert.ok(Number.isFinite(_seed.fetchedAt));
  assert.deepEqual(meta, { fetchedAt: _seed.fetchedAt, recordCount: 3 });
  const { quotes, ...status } = data;
  assert.deepEqual(status, { finnhubSkipped: false, skipReason: '', rateLimited: false });
  const [wti, natgas, gold] = quotes;
  for (const energy of [wti, natgas]) {
    assert.equal(energy.priceBasis, 'futures');
    assert.equal(energy.priceSource, 'Yahoo Finance');
    assert.equal(energy.priceAt, lastTradeAt * 1000);
  }
  assert.equal(gold.priceAt, undefined);
});

test('seedCommodityQuotes: either failed write reports PARTIAL, no quotes only extends bootstrap', async (t) => {
  const { seedCommodityQuotes } = loadFunctions(['seedCommodityQuotes']);
  const log = t.mock.method(console, 'log', () => {});
  const keys = ['market:commodities-bootstrap:v1', 'seed-meta:market:commodities'];
  const expired = [];
  Object.assign(globalThis, {
    COMMODITY_SYMBOLS: ['GC=F', 'SI=F'], COMMODITY_META: new Map(), MARKET_SEED_TTL: 7200,
    energyQuoteProvenance, sleep: async () => {}, _commoditySparkline: async () => ({ sparkline: [] }),
    fetchYahooChartDirect: async symbol => symbol === 'GC=F' ? { price: 100, change: 1 } : null,
    upstashExpire: async (...args) => expired.push(args),
  });
  for (const failed of keys) {
    const writes = [];
    globalThis.upstashSet = async (key, value) => {
      writes.push([key, (value._seed ?? value).recordCount]);
      return key !== failed;
    };
    assert.equal(await seedCommodityQuotes(), 1);
    assert.deepEqual(writes, keys.map(key => [key, 1]));
    assert.match(log.mock.calls.at(-1).arguments[0], /redis: PARTIAL/);
  }
  assert.deepEqual(expired, []);
  const { calls, upstashSet } = captureUpstashSet();
  globalThis.upstashSet = upstashSet;
  globalThis.fetchYahooChartDirect = async () => null;
  assert.equal(await seedCommodityQuotes(), 0);
  assert.deepEqual(calls, []);
  assert.deepEqual(expired, [[keys[0], 7200]]);
});

test('seedMarketQuotes: envelope fetchedAt matches seed-meta fetchedAt for one publish', async () => {
  const { seedMarketQuotes } = loadFunctions(['seedMarketQuotes']);
  globalThis.seedMarketQuotes = seedMarketQuotes;

  globalThis.MARKET_SYMBOLS = ['AAPL', 'MSFT'];
  globalThis.MARKET_AUXILIARY_SYMBOLS = [];
  globalThis.YAHOO_ONLY = new Set(globalThis.MARKET_SYMBOLS); // route everything through the Yahoo-only path
  globalThis.MARKET_META = new Map([
    ['AAPL', { name: 'Apple', display: 'Apple' }],
    ['MSFT', { name: 'Microsoft', display: 'Microsoft' }],
  ]);
  globalThis.FINNHUB_API_KEY = '';
  globalThis.fetchFinnhubQuoteDirect = async () => null;
  globalThis.envelopeRead = async () => null; // no previous payload to merge
  globalThis.planYahooRefresh = planYahooRefresh;
  globalThis.mergeLastGoodQuotes = mergeLastGoodQuotes;
  globalThis.resolveMergedQuotesAsOf = resolveMergedQuotesAsOf;
  globalThis._lastYahooMarketRefreshAt = 0;
  globalThis.MARKET_YAHOO_REFRESH_INTERVAL_MS = 300_000;
  globalThis.fetchYahooChartDirect = async () => ({ price: 200, change: 1, sparkline: [1, 2, 3] });
  globalThis.sleep = async () => {};
  globalThis.MARKET_SEED_TTL = 7200;
  globalThis.CHINA_COUNTRY_STOCK_SYMBOL = '000001.SS'; // not in MARKET_SYMBOLS -> China index branch skipped
  globalThis.writeChinaCountryStockIndex = async () => {};
  globalThis._lastEquityQuoteCount = 0;
  globalThis.publishNotificationEvent = async () => {};
  globalThis.marketAlertCoalesceKey = () => 'coalesce-key';

  const { calls, upstashSet } = captureUpstashSet();
  globalThis.upstashSet = upstashSet;
  const restoreClock = mockIncrementingClock();

  try {
    const count = await seedMarketQuotes();
    assert.equal(count, 2);
  } finally {
    restoreClock();
  }

  const quotesKey = `market:quotes:v1:${[...globalThis.MARKET_SYMBOLS].sort().join(',')}`;
  const envelopeKeys = [quotesKey, 'market:stocks-bootstrap:v1'];
  const seedMetaKey = 'seed-meta:market:stocks';

  assert.equal(calls.filter((c) => envelopeKeys.includes(c.key)).length, 2, 'expected two enveloped writes');
  assert.equal(calls.filter((c) => c.key === seedMetaKey).length, 1, 'expected one seed-meta write');

  const envelopeFetchedAts = fetchedAtValuesFor(calls, envelopeKeys);
  const seedMetaFetchedAt = fetchedAtValuesFor(calls, [seedMetaKey])[0];

  assert.ok(envelopeFetchedAts.every((ts) => ts === envelopeFetchedAts[0]), `envelope fetchedAt values must agree with each other, saw: ${JSON.stringify(envelopeFetchedAts)}`);
  assert.equal(seedMetaFetchedAt, envelopeFetchedAts[0], 'seed-meta.fetchedAt must equal the envelopes\' _seed.fetchedAt for one logical publish');
});

test('seedMarketQuotes refreshes the CN weekly index even when the daily move is unavailable', async () => {
  const { seedMarketQuotes } = loadFunctions(['seedMarketQuotes', 'writeChinaCountryStockIndex']);
  const { calls, upstashSet } = captureUpstashSet();
  const symbol = '000001.SS';
  let closes = [3300];
  Object.assign(globalThis, {
    MARKET_SYMBOLS: [symbol], MARKET_AUXILIARY_SYMBOLS: [], MARKET_META: new Map(),
    CHINA_COUNTRY_STOCK_SYMBOL: symbol, YAHOO_ONLY: new Set([symbol]), FINNHUB_API_KEY: '',
    MARKET_SEED_TTL: 7200, MARKET_YAHOO_REFRESH_INTERVAL_MS: 900_000,
    _lastYahooMarketRefreshAt: 0, planYahooRefresh, upstashSet,
    chinaCountryStockIndexHelpersPromise: import('./_country-stock-index.mjs'),
    envelopeRead: async () => null, sleep: async () => {},
    fetchYahooChartDirect: async (_, query) => query === '?range=1mo&interval=1d' ? { sparkline: closes } : null,
  });

  await seedMarketQuotes();
  assert.deepEqual(calls, []);
  closes = [3300, 3320, 3340, 3350, 3360, 3370];
  globalThis._lastYahooMarketRefreshAt = 0;
  await seedMarketQuotes();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].key, 'market:stock-index:v1:CN');
  assert.equal(calls[0].value.price, 3370);
  assert.equal(calls[0].ttlSeconds, 7200);
  await seedMarketQuotes();
  assert.equal(calls.length, 1, 'skip weekly refresh between bulk Yahoo cycles');
});

test('seedMarketQuotes: two consecutive cycles refresh only NQ auxiliaries after bulk Yahoo is throttled', async () => {
  const { seedMarketQuotes } = loadFunctions(['seedMarketQuotes']);
  const nqAuxiliary = ['NQ=F', 'QQQ', '^VXN', '^TNX'];
  const fetchedByCycle = [];
  let currentCycle = -1;

  globalThis.seedMarketQuotes = seedMarketQuotes;
  globalThis.MARKET_SYMBOLS = ['^GSPC', ...nqAuxiliary];
  globalThis.MARKET_AUXILIARY_SYMBOLS = [...nqAuxiliary];
  globalThis.YAHOO_ONLY = new Set(globalThis.MARKET_SYMBOLS);
  globalThis.MARKET_META = new Map(
    globalThis.MARKET_SYMBOLS.map((symbol) => [symbol, { name: symbol, display: symbol }]),
  );
  globalThis.FINNHUB_API_KEY = '';
  globalThis.fetchFinnhubQuoteDirect = async () => null;
  let previousPayload = null;
  globalThis.envelopeRead = async () => previousPayload;
  const publishEnvelope = globalThis.envelopeWrite;
  globalThis.envelopeWrite = async (key, payload, ttl, meta) => {
    if (key === 'market:stocks-bootstrap:v1') previousPayload = payload;
    return publishEnvelope(key, payload, ttl, meta);
  };
  globalThis.planYahooRefresh = planYahooRefresh;
  globalThis.mergeLastGoodQuotes = mergeLastGoodQuotes;
  globalThis.resolveMergedQuotesAsOf = resolveMergedQuotesAsOf;
  globalThis._lastYahooMarketRefreshAt = 0;
  globalThis.MARKET_YAHOO_REFRESH_INTERVAL_MS = 900_000;
  globalThis.fetchYahooChartDirect = async (symbol) => {
    fetchedByCycle[currentCycle].push(symbol);
    return { price: 100, change: 1, sparkline: [1, 2, 3] };
  };
  globalThis.sleep = async () => {};
  globalThis.MARKET_SEED_TTL = 7200;
  globalThis.CHINA_COUNTRY_STOCK_SYMBOL = '000001.SS';
  globalThis.writeChinaCountryStockIndex = async () => {};
  globalThis._lastEquityQuoteCount = 0;
  globalThis.publishNotificationEvent = async () => {};
  globalThis.marketAlertCoalesceKey = () => 'coalesce-key';
  globalThis.upstashSet = async () => true;

  const restoreClock = mockIncrementingClock();
  try {
    for (let cycle = 0; cycle < 2; cycle++) {
      currentCycle = cycle;
      fetchedByCycle[cycle] = [];
      const count = await seedMarketQuotes();
      assert.equal(count, globalThis.MARKET_SYMBOLS.length);
    }
  } finally {
    restoreClock();
  }

  assert.deepEqual(fetchedByCycle[0], ['^GSPC', ...nqAuxiliary]);
  assert.deepEqual(fetchedByCycle[1], nqAuxiliary);
});

test('seedMarketQuotes: publishes 1-minute stock sparklines capped to the dashboard sample', async () => {
  const { seedMarketQuotes } = loadFunctions(['seedMarketQuotes']);
  const minuteCloses = Array.from({ length: 764 }, (_, i) => 100 + i);

  globalThis.MARKET_SYMBOLS = ['^NSEI'];
  globalThis.MARKET_AUXILIARY_SYMBOLS = [];
  globalThis.YAHOO_ONLY = new Set(globalThis.MARKET_SYMBOLS);
  globalThis.MARKET_META = new Map([['^NSEI', { name: 'Nifty 50', display: 'NIFTY' }]]);
  globalThis.FINNHUB_API_KEY = '';
  globalThis.fetchFinnhubQuoteDirect = async () => null;
  globalThis.envelopeRead = async () => null;
  globalThis.planYahooRefresh = planYahooRefresh;
  globalThis.mergeLastGoodQuotes = mergeLastGoodQuotes;
  globalThis.resolveMergedQuotesAsOf = resolveMergedQuotesAsOf;
  globalThis._lastYahooMarketRefreshAt = 0;
  globalThis.MARKET_YAHOO_REFRESH_INTERVAL_MS = 300_000;
  globalThis.fetchYahooChartDirect = async () => ({ price: 200, change: 1, sparkline: minuteCloses });
  globalThis.sleep = async () => {};
  globalThis.MARKET_SEED_TTL = 7200;
  globalThis.CHINA_COUNTRY_STOCK_SYMBOL = '000001.SS';
  globalThis.writeChinaCountryStockIndex = async () => {};
  globalThis._lastEquityQuoteCount = 0;
  globalThis.publishNotificationEvent = async () => {};
  globalThis.marketAlertCoalesceKey = () => 'coalesce-key';
  const { calls, upstashSet } = captureUpstashSet();
  globalThis.upstashSet = upstashSet;

  const restoreClock = mockIncrementingClock();
  try {
    assert.equal(await seedMarketQuotes(), 1);
  } finally {
    restoreClock();
  }

  const bootstrap = calls.find((c) => c.key === 'market:stocks-bootstrap:v1');
  assert.ok(bootstrap, 'expected a stocks-bootstrap write');
  const [quote] = bootstrap.value.data.quotes;
  assert.equal(quote.sparkline.length, QUOTE_SPARKLINE_MAX_POINTS);
  assert.equal(quote.sparkline[0], minuteCloses[0]);
  assert.equal(quote.sparkline.at(-1), minuteCloses.at(-1));
});

// #12039: a stock row kept from last-good kept its old change but no time, so
// the analyst labelled a Friday move kept into Tuesday's session as today's.
test('seedMarketQuotes: each fresh row carries its provider trade time, and a kept row keeps its own', async () => {
  const { seedMarketQuotes } = loadFunctions(['seedMarketQuotes']);
  const friday = Date.parse('2026-12-04T21:00:00Z');
  const tuesdayFinnhub = 1796742000; // seconds, as Finnhub's `t`
  const tuesdayYahoo = 1796742060; // seconds, as Yahoo's regularMarketTime

  globalThis.seedMarketQuotes = seedMarketQuotes;
  globalThis.MARKET_SYMBOLS = ['AAPL', 'MSFT', '^GSPC'];
  globalThis.MARKET_AUXILIARY_SYMBOLS = [];
  globalThis.YAHOO_ONLY = new Set(['^GSPC']);
  globalThis.MARKET_META = new Map(globalThis.MARKET_SYMBOLS.map((symbol) => [symbol, { name: symbol, display: symbol }]));
  globalThis.FINNHUB_API_KEY = 'test-key';
  // MSFT misses this refresh: its row is kept from the previous payload.
  globalThis.fetchFinnhubQuoteDirect = async (symbol) => (symbol === 'AAPL' ? { price: 350, changePercent: 1.2, lastTradeAt: tuesdayFinnhub } : null);
  globalThis.envelopeRead = async () => ({
    quotes: [{ symbol: 'MSFT', name: 'MSFT', display: 'MSFT', price: 450, change: -3.66, sparkline: [], priceAt: friday }],
    asOf: new Date(friday).toISOString(),
  });
  globalThis.planYahooRefresh = planYahooRefresh;
  globalThis.mergeLastGoodQuotes = mergeLastGoodQuotes;
  globalThis.resolveMergedQuotesAsOf = resolveMergedQuotesAsOf;
  globalThis._lastYahooMarketRefreshAt = 0; // due: Yahoo also retries the Finnhub miss, and misses it too
  globalThis.MARKET_YAHOO_REFRESH_INTERVAL_MS = 300_000;
  globalThis.fetchYahooChartDirect = async (symbol) => (symbol === '^GSPC' ? { price: 7300, change: 0.1, sparkline: [], lastTradeAt: tuesdayYahoo } : null);
  globalThis.sleep = async () => {};
  globalThis.MARKET_SEED_TTL = 7200;
  globalThis.CHINA_COUNTRY_STOCK_SYMBOL = '000001.SS';
  globalThis.writeChinaCountryStockIndex = async () => {};
  globalThis._lastEquityQuoteCount = 0;
  globalThis.publishNotificationEvent = async () => {};
  globalThis.marketAlertCoalesceKey = () => 'coalesce-key';
  const { calls, upstashSet } = captureUpstashSet();
  globalThis.upstashSet = upstashSet;

  assert.equal(await seedMarketQuotes(), 3);

  const bootstrap = calls.find((c) => c.key === 'market:stocks-bootstrap:v1');
  const bySymbol = new Map(bootstrap.value.data.quotes.map((q) => [q.symbol, q]));
  assert.equal(bySymbol.get('AAPL').priceAt, tuesdayFinnhub * 1000, 'Finnhub row');
  assert.equal(bySymbol.get('^GSPC').priceAt, tuesdayYahoo * 1000, 'Yahoo row');
  assert.equal(bySymbol.get('MSFT').priceAt, friday, 'the kept row keeps the time it was observed');
});

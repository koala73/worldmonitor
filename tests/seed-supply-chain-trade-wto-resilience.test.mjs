import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import {
  wtoFetch,
  deriveWtoSeverityStatus,
  fetchTariffTrends,
  _setAllReportersForTesting,
  retainLastGoodTradeKeys,
  TRADE_FLOW_COVERAGE_KEY,
  TARIFF_COVERAGE_KEY,
  TRADE_TTL,
  TARIFF_TTL,
} from '../scripts/seed-supply-chain-trade.mjs';

const ORIG_FETCH = globalThis.fetch;
const ORIG_WTO_KEY = process.env.WTO_API_KEY;
const ORIG_FRED_KEY = process.env.FRED_API_KEY;

beforeEach(() => {
  process.env.WTO_API_KEY = 'test-key';
  // Hermetic: keep fetchEffectiveTariffRateFromFred from making real FRED
  // calls. fredFetchJson uses curl-via-proxy which bypasses globalThis.fetch
  // stubs. Unsetting the key short-circuits to `return null` at line 309.
  delete process.env.FRED_API_KEY;
});

afterEach(() => {
  globalThis.fetch = ORIG_FETCH;
  if (ORIG_WTO_KEY === undefined) delete process.env.WTO_API_KEY;
  else process.env.WTO_API_KEY = ORIG_WTO_KEY;
  if (ORIG_FRED_KEY !== undefined) process.env.FRED_API_KEY = ORIG_FRED_KEY;
});

describe('wtoFetch: resilience contract — returns null on every failure mode', () => {
  it('returns null when fetch rejects with AbortError (timeout)', async () => {
    globalThis.fetch = async () => {
      const err = new Error('The operation was aborted due to timeout');
      err.name = 'TimeoutError';
      throw err;
    };
    const result = await wtoFetch('/data', { i: 'TP_A_0010', r: '840,124,156' });
    assert.equal(result, null, 'timeout must produce null, not throw');
  });

  it('returns null when fetch rejects with a network error', async () => {
    globalThis.fetch = async () => {
      const err = new Error('fetch failed');
      err.cause = { code: 'ECONNRESET' };
      throw err;
    };
    const result = await wtoFetch('/data', { i: 'TP_A_0010', r: '840' });
    assert.equal(result, null, 'network error must produce null, not throw');
  });

  it('returns null on HTTP 5xx', async () => {
    globalThis.fetch = async () => new Response('upstream down', { status: 503 });
    const result = await wtoFetch('/data', { i: 'TP_A_0010', r: '840' });
    assert.equal(result, null);
  });

  it('returns null on HTTP 401 (auth) — stays graceful, does not crash the bundle', async () => {
    globalThis.fetch = async () => new Response('{"statusCode":401}', { status: 401 });
    const result = await wtoFetch('/data', { i: 'TP_A_0010', r: '840' });
    assert.equal(result, null);
  });

  it('returns {Dataset: []} on HTTP 204 (no content for the query)', async () => {
    globalThis.fetch = async () => new Response(null, { status: 204 });
    const result = await wtoFetch('/data', { i: 'TP_A_0010', r: '999' });
    assert.deepEqual(result, { Dataset: [] });
  });

  it('returns parsed JSON on 200', async () => {
    globalThis.fetch = async () => new Response(JSON.stringify({ Dataset: [{ ReportingEconomyCode: '840', Year: 2025, Value: 3.4 }] }), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    });
    const result = await wtoFetch('/data', { i: 'TP_A_0010', r: '840' });
    assert.equal(Array.isArray(result?.Dataset), true);
    assert.equal(result.Dataset[0].ReportingEconomyCode, '840');
  });

  it('returns null when JSON parse fails (truncated response)', async () => {
    globalThis.fetch = async () => new Response('{"Dataset":[{"R', { status: 200 });
    const result = await wtoFetch('/data', { i: 'TP_A_0010', r: '840' });
    assert.equal(result, null);
  });

  it('decodes Latin-1 /data bodies so accented reporter names survive', async () => {
    const body = JSON.stringify({ Dataset: [{ ReportingEconomyCode: '792', ReportingEconomy: 'T\u00fcrkiye' }] });
    globalThis.fetch = async () => new Response(Buffer.from(body, 'latin1'), { status: 200 });
    const result = await wtoFetch('/data', { i: 'TP_A_0010', r: '792' });
    assert.equal(result.Dataset[0].ReportingEconomy, 'T\u00fcrkiye');
  });

  it('keeps UTF-8 bodies as UTF-8', async () => {
    const body = JSON.stringify({ Dataset: [{ ReportingEconomyCode: '384', ReportingEconomy: "C\u00f4te d'Ivoire" }] });
    globalThis.fetch = async () => new Response(Buffer.from(body, 'utf8'), { status: 200 });
    const result = await wtoFetch('/data', { i: 'TP_A_0010', r: '384' });
    assert.equal(result.Dataset[0].ReportingEconomy, "C\u00f4te d'Ivoire");
  });

  it('returns null when WTO_API_KEY is unset', async () => {
    delete process.env.WTO_API_KEY;
    let fetchCalled = false;
    globalThis.fetch = async () => { fetchCalled = true; return new Response('{}', { status: 200 }); };
    const result = await wtoFetch('/data', { i: 'TP_A_0010', r: '840' });
    assert.equal(result, null);
    assert.equal(fetchCalled, false, 'must short-circuit before fetch when key is missing');
  });
});

describe('fetchTariffTrends: per-batch isolation under timeout', () => {
  // Direct regression test for the 2026-05-01 06:08 UTC incident.
  // Calls the real `fetchTariffTrends` (not a copy of its loop) so a future
  // refactor that drops the `if (!data) continue` guard, removes the
  // wtoFetch null contract, or reverts the wtoFetch try/catch will fail
  // here regardless of which line went wrong.
  //
  // Setup:
  //   - 60 reporters → BATCH_SIZE=30 → 2 sequential batches.
  //   - Stub fetch:
  //       - FRED URLs (fetchEffectiveTariffRateFromFred): respond 404 so
  //         it returns null without blocking; tariffs proceeds either way.
  //       - WTO /data batch 1: throw TimeoutError (the 06:08 condition).
  //       - WTO /data batch 2: return one valid datapoint for reporter 840.
  //   - Pre-fix expected behavior: fetchTariffTrends rejects, batch 2's
  //     reporter 840 never makes it to `trends`.
  //   - Post-fix expected behavior: batch 1's null is skipped, batch 2's
  //     data lands in `trends.trends` keyed by `trade:tariffs:v2:840`.
  it('one batch timing out yields the surviving batches\' data instead of rejecting', async () => {
    // Two batches × BATCH_SIZE=30 reporters; reporter 840 is in batch 2 so
    // the timed-out first batch must not prevent the USA write.
    const batch1 = Array.from({ length: 30 }, (_, i) => String(100 + i));
    const batch2 = ['840', '124', '156', ...Array.from({ length: 27 }, (_, i) => String(200 + i))];
    _setAllReportersForTesting([...batch1, ...batch2]);

    let wtoDataCallCount = 0;
    globalThis.fetch = async (input) => {
      const url = typeof input === 'string' ? input : input.url;

      // FRED is short-circuited by the missing FRED_API_KEY (see beforeEach),
      // so the only fetch traffic that reaches here is WTO /data.
      if (url.includes('api.wto.org/timeseries/v1/data')) {
        wtoDataCallCount++;
        if (wtoDataCallCount === 1) {
          const err = new Error('The operation was aborted due to timeout');
          err.name = 'TimeoutError';
          throw err;
        }
        return new Response(JSON.stringify({
          Dataset: [{
            ReportingEconomyCode: '840',
            ReportingEconomy: 'United States',
            Year: 2025,
            Value: 3.4,
          }],
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }

      throw new Error(`Unexpected fetch URL in test: ${url}`);
    };

    // Must not reject. Pre-fix this would throw.
    const result = await fetchTariffTrends();

    assert.equal(wtoDataCallCount, 2, 'both batches must be attempted (timeout in batch 1 must not skip batch 2)');
    assert.equal(typeof result, 'object', 'must return the {trends,manifest} object, not reject');
    assert.ok(result.trends, 'must expose the trends map');
    assert.ok(result.trends['trade:tariffs:v2:840'], 'USA reporter from batch 2 must be present in trends');
    assert.equal(
      result.trends['trade:tariffs:v2:840'].datapoints[0].tariffRate,
      3.4,
      'datapoint from the surviving batch must be intact',
    );
    // Codes only in the timed-out batch stay advertised (upstream failure),
    // while the empty-answered survivors of batch 2 are removed.
    assert.ok(result.manifest.reporters.includes('840'));
  });
});

describe('WTO trade-policy severity contract', () => {
  it('derives high/moderate/low bands from the seeded WTO values', () => {
    assert.equal(deriveWtoSeverityStatus(12), 'high');
    assert.equal(deriveWtoSeverityStatus(7), 'moderate');
    assert.equal(deriveWtoSeverityStatus(3), 'low');
  });
});

describe('retainLastGoodTradeKeys: a WTO outage cannot expire the last good fleet', () => {
  // 2026-12-17/18: WTO answered HTTP 500 to every request for a day. No key was
  // rewritten, so all 428 trade-flow and tariff keys came within 1.6h of
  // expiring while seed-meta still reported full counts. The retention runs
  // before any WTO call, so a run that ends at the fetch deadline, a fallback
  // reporter list that omits a code (918, the EU tariff key) and an unset
  // WTO_API_KEY all still keep every key the last good manifest names.
  const REDIS = 'https://redis.test';
  let pipelines;
  let store;
  const ORIG_URL = process.env.UPSTASH_REDIS_REST_URL;
  const ORIG_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN;

  beforeEach(() => {
    process.env.UPSTASH_REDIS_REST_URL = REDIS;
    process.env.UPSTASH_REDIS_REST_TOKEN = 'test-token';
    pipelines = [];
    store = new Map();
    globalThis.fetch = async (input, init) => {
      const href = String(input);
      if (href.startsWith(`${REDIS}/get/`)) {
        const value = store.get(decodeURIComponent(href.slice(`${REDIS}/get/`.length)));
        return new Response(JSON.stringify({ result: value === undefined ? null : JSON.stringify(value) }), { status: 200 });
      }
      if (href === `${REDIS}/pipeline`) {
        const body = JSON.parse(String(init.body));
        pipelines.push(body);
        return new Response(JSON.stringify(body.map(() => ({ result: 1 }))), { status: 200 });
      }
      throw new Error(`unexpected fetch ${href}`);
    };
  });
  afterEach(() => {
    if (ORIG_URL === undefined) delete process.env.UPSTASH_REDIS_REST_URL; else process.env.UPSTASH_REDIS_REST_URL = ORIG_URL;
    if (ORIG_TOKEN === undefined) delete process.env.UPSTASH_REDIS_REST_TOKEN; else process.env.UPSTASH_REDIS_REST_TOKEN = ORIG_TOKEN;
  });

  it('extends every key the last good manifests name, and the manifests', async () => {
    store.set(TRADE_FLOW_COVERAGE_KEY, { pairs: ['156:000', '840:000'], startYear: 1996, endYear: 2026 });
    store.set(TARIFF_COVERAGE_KEY, { reporters: ['840', '918'], startYear: 2015, endYear: 2025 });

    await retainLastGoodTradeKeys();

    assert.deepEqual(pipelines.flat(), [
      ['EXPIRE', TRADE_FLOW_COVERAGE_KEY, TRADE_TTL],
      ['EXPIRE', 'trade:flows:v2:156:000', TRADE_TTL],
      ['EXPIRE', 'trade:flows:v2:840:000', TRADE_TTL],
      ['EXPIRE', TARIFF_COVERAGE_KEY, TARIFF_TTL],
      ['EXPIRE', 'trade:tariffs:v2:840', TARIFF_TTL],
      ['EXPIRE', 'trade:tariffs:v2:918', TARIFF_TTL],
    ]);
  });

  it('extends nothing it cannot name, and ignores malformed ids', async () => {
    store.set(TRADE_FLOW_COVERAGE_KEY, { pairs: ['840:000', '../x', 7] });
    await retainLastGoodTradeKeys();
    assert.deepEqual(pipelines.flat(), [
      ['EXPIRE', TRADE_FLOW_COVERAGE_KEY, TRADE_TTL],
      ['EXPIRE', 'trade:flows:v2:840:000', TRADE_TTL],
    ]);
  });

  it('never throws when Redis is unreachable', async () => {
    globalThis.fetch = async () => { throw new Error('network down'); };
    await retainLastGoodTradeKeys();
  });
});

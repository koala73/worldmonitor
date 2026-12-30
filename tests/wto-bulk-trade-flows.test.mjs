// WTO's timeseries API answered HTTP 500 to every request from 2026-12-17 on,
// while stats.wto.org kept serving the same two indicators as one ZIP. These
// tests pin the fallback: the bulk file stands in for pairs the API failed on,
// and anything doubtful about the file leaves the run as it was without it.
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { zipSync } from 'fflate';

import { WTO_BULK_FLOWS_URL, fetchWtoBulkFlowRows, parseWtoBulkFlowZip } from '../scripts/_wto-bulk-flows.mjs';
import {
  fetchTradeFlows, dominantFailureMode, tradeFlowSeedKey,
  _setAllReportersForTesting, _setReporterListIsFallbackForTesting,
} from '../scripts/seed-supply-chain-trade.mjs';

const YEAR = new Date().getFullYear();
// Header and row layout copied from merchandise_values_annual_dataset.csv, 2026-12-20.
const HEADER = 'IndicatorCategory,IndicatorCode,Indicator,ReporterCode,ReporterISO3A,Reporter,PartnerCode,PartnerISO3A,Partner,ProductClassificationCode,ProductClassification,ProductCode,Product,PeriodCode,Period,FrequencyCode,Frequency,UnitCode,Unit,Year,ValueFlagCode,ValueFlag,Value';
const row = (indicator, code, name, year, value, { product = 'TO', partner = '000', unit = 'USM' } = {}) =>
  ['Merchandise trade values', indicator, 'Merchandise trade by product group - annual', code, 'XXX', name, partner, '', 'World', 'SITC3',
    'Merchandise - SITC Revision 3 (aggregates)', product, 'Total merchandise', 'A', 'Annual', 'A', 'Annual', unit, 'Million US dollar', String(year), '', '', String(value)]
    .map(v => `"${v.replaceAll('"', '""')}"`).join(',');
const pair = (code, name, year, exports, imports) => [row('ITS_MTV_AX', code, name, year, exports), row('ITS_MTV_AM', code, name, year, imports)];
// Every byte below 0x100 in these names is the same in cp1252 and Latin-1.
const zip = (lines, header = HEADER) => Buffer.from(zipSync({
  'merchandise_values_annual_dataset.csv': new Uint8Array(Buffer.from([header, ...lines].join('\r\n') + '\r\n', 'latin1')),
}));
const filler = Array.from({ length: 250 }, (_, i) => pair(String(300 + i), `Economy ${i}`, YEAR - 1, 10, 20)).flat();
const FILE = () => zip([
  ...pair('156', 'China', YEAR - 2, 100, 80), ...pair('156', 'China', YEAR - 1, 110, 100),
  ...pair('792', 'Türkiye', YEAR - 1, 5, 6),
  ...pair('158', 'Separate Customs Territory of Taiwan, Penghu, Kinmen and Matsu', YEAR - 1, 7, 8),
  row('ITS_MTV_AX', '004', 'Afghanistan', YEAR - 1, 3), // one-sided
  ...pair('000', 'World', YEAR - 1, 1, 1), ...pair('OWE', 'Europe', YEAR - 1, 1, 1),
  row('ITS_MTV_AX', '156', 'China', YEAR - 1, 999, { product: 'AG' }),
  row('ITS_MTV_AX', '156', 'China', YEAR - 1, 999, { partner: '840' }),
  ...filler,
]);

describe('parseWtoBulkFlowZip', () => {
  it('reads World totals per economy, with quoted commas and accents intact', () => {
    const byReporter = parseWtoBulkFlowZip(FILE());
    assert.equal(byReporter.size, 254);
    assert.deepEqual(byReporter.get('156').map(r => [r.indicator, r.year, r.value]), [
      ['ITS_MTV_AX', YEAR - 2, 100], ['ITS_MTV_AM', YEAR - 2, 80], ['ITS_MTV_AX', YEAR - 1, 110], ['ITS_MTV_AM', YEAR - 1, 100],
    ]);
    assert.equal(byReporter.get('792')[0].reporterName, 'Türkiye');
    assert.equal(byReporter.get('158')[0].reporterName, 'Separate Customs Territory of Taiwan, Penghu, Kinmen and Matsu');
    assert.ok(!byReporter.has('000') && !byReporter.has('OWE'), 'World and region totals are not economies');
  });

  it('refuses a file that is not the dataset it expects', () => {
    assert.throws(() => parseWtoBulkFlowZip(zip(filler, HEADER.replace('Year', 'Yr'))), /header changed/);
    assert.throws(() => parseWtoBulkFlowZip(zip(pair('156', 'China', YEAR - 1, 1, 2))), /economies/);
    assert.throws(() => parseWtoBulkFlowZip(zip(filler.map(l => l.replace(`"${YEAR - 1}"`, `"${YEAR - 4}"`)))), /newest year/);
    assert.throws(() => parseWtoBulkFlowZip(zip([...filler, row('ITS_MTV_AX', '156', 'China', YEAR - 1, 1, { unit: 'USD' })])), /unit/);
    assert.throws(() => parseWtoBulkFlowZip(zip([...filler, '"ITS_MTV_AX","156"'])), /row/);
    assert.throws(() => parseWtoBulkFlowZip(FILE().subarray(0, 2000)), /incomplete|invalid zip data/);
    assert.throws(() => parseWtoBulkFlowZip(Buffer.from('<html></html>')), /readable/);
    assert.throws(() => parseWtoBulkFlowZip(FILE(), { maxBytes: 1000 }), /expands past/);
  });
});

describe('fetchTradeFlows during a WTO API outage', () => {
  const ORIG = { fetch: globalThis.fetch, key: process.env.WTO_API_KEY, url: process.env.UPSTASH_REDIS_REST_URL, token: process.env.UPSTASH_REDIS_REST_TOKEN };
  let calls, stored, api, bulk;
  beforeEach(() => {
    process.env.WTO_API_KEY = 'test-key';
    process.env.UPSTASH_REDIS_REST_URL = 'https://redis.test';
    process.env.UPSTASH_REDIS_REST_TOKEN = 'test-token';
    calls = { api: 0, bulk: 0 };
    stored = new Map();
    api = () => new Response('{"statusCode":500}', { status: 500 });
    bulk = () => new Response(FILE());
    globalThis.fetch = async (input) => {
      const href = String(input);
      if (href.startsWith('https://redis.test/get/')) {
        const value = stored.get(decodeURIComponent(href.slice('https://redis.test/get/'.length)));
        return Response.json({ result: value === undefined ? null : JSON.stringify(value) });
      }
      if (href === WTO_BULK_FLOWS_URL) { calls.bulk++; return bulk(); }
      if (href.startsWith('https://api.wto.org/')) { calls.api++; return api(new URL(href).searchParams); }
      throw new Error(`unexpected fetch to ${href}`);
    };
  });
  afterEach(() => {
    globalThis.fetch = ORIG.fetch;
    for (const [name, v] of [['WTO_API_KEY', ORIG.key], ['UPSTASH_REDIS_REST_URL', ORIG.url], ['UPSTASH_REDIS_REST_TOKEN', ORIG.token]]) {
      if (v === undefined) delete process.env[name]; else process.env[name] = v;
    }
    _setAllReportersForTesting([]);
    _setReporterListIsFallbackForTesting(false);
  });

  it('seeds every economy in the bulk file when even the reporter list failed', async () => {
    _setAllReportersForTesting(['156', '792']);
    _setReporterListIsFallbackForTesting(true);
    const run = await fetchTradeFlows();
    assert.equal(calls.api, 0, 'a dead API is not asked 239 more times');
    assert.equal(run.coverage.pairsSeeded, 253);
    assert.equal(run.coverage.pairsAttempted, 254);
    assert.equal(run.coverage.upstreamFailures, 1, 'a one-sided economy is unanswered, never empty');
    assert.deepEqual(run.coverage.emptyPairIds, []);
    assert.equal(dominantFailureMode(run.coverage), 'upstream');
    assert.equal(run.manifest.reporterListIsFallback, true, 'the last manifest from WTO stays in place');
    const china = run.flows[tradeFlowSeedKey('156', '000')];
    assert.equal(china.coverageEndYear, YEAR - 1);
    assert.deepEqual(china.flows.at(-1), {
      reportingCountry: 'China', partnerCountry: 'World', year: YEAR - 1, exportValueUsd: 110, importValueUsd: 100,
      yoyExportChange: 10, yoyImportChange: 25, productSector: 'Total merchandise',
    });
  });

  it('switches to the bulk file when the API dies mid-run, keeping what the API answered', async () => {
    const codes = ['156', '004', '999', ...Array.from({ length: 30 }, (_, i) => String(300 + i))];
    _setAllReportersForTesting(codes);
    api = (p) => {
      if (p.get('r') === '004') return new Response(null, { status: 204 });
      if (p.get('r') !== '156') return new Response('down', { status: 500 });
      return Response.json({ Dataset: [{ Year: YEAR - 1, Value: 777, ReportingEconomy: 'China', PartnerEconomy: 'World' }] });
    };
    const run = await fetchTradeFlows();
    assert.equal(calls.bulk, 1);
    assert.ok(calls.api < codes.length * 2, 'stops asking once the API is clearly down');
    assert.equal(run.flows[tradeFlowSeedKey('156', '000')].flows[0].exportValueUsd, 777);
    assert.deepEqual(run.coverage.emptyPairIds, ['004:000'], 'an empty API answer stays an answer');
    assert.equal(run.coverage.pairsSeeded, 31);
    assert.equal(run.coverage.upstreamFailures, 1, 'an economy missing from the file stays a failure');
    assert.ok(run.manifest.pairs.includes('999:000'));
  });

  it('leaves isolated failures to the next run', async () => {
    _setAllReportersForTesting(['156', '792']);
    api = (p) => (p.get('r') === '792' ? new Response('down', { status: 500 })
      : Response.json({ Dataset: [{ Year: YEAR - 1, Value: 1, ReportingEconomy: 'China' }] }));
    const run = await fetchTradeFlows();
    assert.equal(calls.bulk, 0);
    assert.equal(run.coverage.upstreamFailures, 1);
  });

  it('never replaces a stored series that reaches a later year than the file', async () => {
    _setAllReportersForTesting(['156']);
    _setReporterListIsFallbackForTesting(true);
    stored.set(tradeFlowSeedKey('156', '000'), { flows: [{ year: YEAR }], coverageEndYear: YEAR });
    const run = await fetchTradeFlows();
    assert.equal(run.flows[tradeFlowSeedKey('156', '000')], undefined);
    assert.equal(run.coverage.upstreamFailures, 2);
  });

  it('compares the last year with both sides, not the last year with any row', async () => {
    _setAllReportersForTesting(['156']);
    _setReporterListIsFallbackForTesting(true);
    bulk = () => new Response(zip([...pair('156', 'China', YEAR - 2, 100, 80), row('ITS_MTV_AX', '156', 'China', YEAR - 1, 110), ...filler]));
    stored.set(tradeFlowSeedKey('156', '000'), { flows: [{ year: YEAR - 1 }], coverageEndYear: YEAR - 1 });
    const run = await fetchTradeFlows();
    assert.equal(run.flows[tradeFlowSeedKey('156', '000')], undefined);
    assert.equal(run.coverage.pairsSeeded, 250);
    assert.equal(run.coverage.upstreamFailures, 1);
  });

  it('keeps a stored series with a year the file lacks, unless that year has left the window', async () => {
    const key = tradeFlowSeedKey('156', '000');
    const storedYears = (...years) => stored.set(key, { flows: years.map(year => ({ year })), coverageEndYear: years.at(-1) });
    _setAllReportersForTesting(['156']);
    _setReporterListIsFallbackForTesting(true);
    storedYears(YEAR - 5, YEAR - 2, YEAR - 1);
    assert.equal((await fetchTradeFlows()).flows[key], undefined, 'a shorter history does not replace a fuller one');
    storedYears(YEAR - 31, YEAR - 2, YEAR - 1);
    assert.ok((await fetchTradeFlows()).flows[key], 'a year outside the 30-year window does not block an update');
  });

  it('keeps a stored series it could not read', async () => {
    _setAllReportersForTesting(['156']);
    _setReporterListIsFallbackForTesting(true);
    const inner = globalThis.fetch;
    globalThis.fetch = async (input) => (String(input).endsWith(encodeURIComponent(tradeFlowSeedKey('156', '000')))
      ? new Response('unavailable', { status: 503 }) : inner(input));
    const run = await fetchTradeFlows();
    assert.equal(run.flows[tradeFlowSeedKey('156', '000')], undefined);
    assert.ok(run.flows[tradeFlowSeedKey('792', '000')], 'other economies are still seeded');
  });

  it('behaves as before when the bulk file is unusable', async () => {
    _setAllReportersForTesting(['156', '792']);
    _setReporterListIsFallbackForTesting(true);
    for (const answer of [() => new Response('gone', { status: 404 }), () => new Response('<html>'), () => { throw new Error('fetch failed'); }]) {
      bulk = answer;
      calls.api = 0;
      const run = await fetchTradeFlows();
      assert.deepEqual(run.flows, {});
      assert.equal(calls.api, 4, 'the API is still asked');
      assert.equal(run.coverage.upstreamFailures, 2);
      assert.deepEqual(run.manifest.pairs, ['156:000', '792:000']);
    }
  });

  it('caps the download', async () => {
    bulk = () => new Response(FILE(), { headers: { 'content-length': String(500_000_000) } });
    await assert.rejects(fetchWtoBulkFlowRows(), /size/);
    bulk = () => new Response(FILE());
    await assert.rejects(fetchWtoBulkFlowRows({ maxDownloadBytes: 1000 }), /size/);
  });
});

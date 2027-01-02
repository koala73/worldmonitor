import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parseStatkz } from '../scripts/lib/food-prices-adapters/statkz.mjs';
import { collectFoodSource } from '../scripts/lib/food-prices-fetch.mjs';
import { mergeFoodSnapshot } from '../scripts/lib/food-prices-seed.mjs';

const context = { countryCode: 'AFG', country: 'Afghanistan', referenceDate: '2026-09-15', fetchedAt: '2026-10-28T12:00:00Z' };
test('food-price first-failure receipts report SEED_ERROR before activation', async () => {
  const { __testing__: { classifyKey, STANDALONE_KEYS, SEED_META } } = await import('../api/health.js');
  const name = 'foodPricesTwmoa';
  const entry = classifyKey(name, STANDALONE_KEYS[name], { allowOnDemand: true }, {
    keyStrens: new Map(), keyErrors: new Map(), keyMetaErrors: new Map(),
    keyMetaValues: new Map([[SEED_META[name].key, JSON.stringify({ status: 'error', firstFailureAt: Date.now(), recordCount: 0 })]]),
    activationStates: new Map([[name, false]]), now: Date.now(),
  });
  assert.equal(entry.status, 'SEED_ERROR');
});

test('a failed country fetch retains its last-good brief without advancing its fetch clock', () => {
  const merged = mergeFoodSnapshot({ contexts: [context] }, { contexts: [{ countryCode: 'AFG', referenceDate: '', fetchedAt: '', fetchFailed: true }], observations: [], fetchedAt: '2026-10-29T12:00:00Z' });
  assert.equal(merged.contexts[0].referenceDate, '2026-09-15');
  assert.equal(merged.contexts[0].fetchedAt, context.fetchedAt);
  assert.equal(merged.contexts[0].fetchFailed, true);
});
test('transport errors, cross-host redirects and oversized bodies fail before publishing', async () => {
  for (const response of [new Response('blocked', { status: 403 }), new Response(null, { status: 302, headers: { location: 'https://evil.example/report' } }), new Response('large', { headers: { 'content-length': '9000000' } })]) {
    await assert.rejects(collectFoodSource('da', { fetchFn: async () => response, pause: async () => {} }), /HTTP|publisher|size/);
  }
});
test('seed history retains the prior week and incoming corrections replace old values', () => {
  const row = { date: '2026-10-22', market: 'A', marketType: 'retail', item: 'Rice', unit: 'kg', currency: 'PHP', price: 50 };
  const next = { ...row, date: '2026-10-29', price: 55 };
  const result = mergeFoodSnapshot({ observations: [row] }, { observations: [next], contexts: [] });
  assert.equal(result.observations.length, 2);
  const corrected = mergeFoodSnapshot(result, { observations: [{ ...next, price: 56 }], contexts: [] });
  assert.equal(corrected.observations.length, 2);
  assert.equal(corrected.observations.at(-1).price, 56);
});

test('a report rollback cannot replace a newer successful price snapshot', () => {
  const row = { date: '2026-10-29', item: 'Rice', market: 'A', marketType: 'retail', unit: 'kg', currency: 'PHP', price: 50 };
  assert.throws(() => mergeFoodSnapshot({ observations: [row] }, { observations: [{ ...row, date: '2026-10-22' }], contexts: [] }), /regressed/);
});

test('dated context cannot erase retained prices when a publisher table becomes empty', () => {
  assert.throws(() => mergeFoodSnapshot({ observations: [{ date: '2026-10-01', price: 50 }] }, {
    observations: [], contexts: [{ countryCode: 'TN', referenceDate: '2026-11-01' }],
  }), /observations missing/);
});

test('an ONAGRI report with dated headers but an unparseable table fails before its first publish', async () => {
  await assert.rejects(collectFoodSource('onagri', {
    now: new Date('2026-11-05T12:00:00Z'), pause: async () => {},
    fetchFn: async url => new Response(url.includes('/fr/62')
      ? '<a href="/uploads/novembre-2026.html">Mercuriale Bir El Kassaa novembre 2026</a>'
      : '2026 2025 مليم/كلغ <table><tr><td>Changed table</td></tr></table>'),
  }), /ONAGRI report has no food prices/);
});

test('a missing prior-week annex does not suppress current prices', async () => {
  const { readFileSync } = await import('node:fs');
  const XLSX = await import('@e965/xlsx');
  const book = XLSX.utils.book_new();
  const sheets = JSON.parse(readFileSync(new URL('./fixtures/food-prices/pbs.json', import.meta.url), 'utf8'));
  for (const [index, rows] of sheets.entries()) {
    XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet(rows.map(row => row.map(cell => cell?.result ?? cell)), { UTC: true }), `Sheet${index}`);
  }
  const bytes = Buffer.from(XLSX.write(book, { type: 'buffer', bookType: 'xlsx', UTC: true }));
  const result = await collectFoodSource('pbs', {
    now: new Date('2026-10-29T12:00:00Z'), pause: async () => {},
    fetchFn: async url => {
      if (url.endsWith('/price-statistics/')) return new Response('annexureExcel: "wp-content/uploads/2026/10/Annex_22.10.2026.xlsx", annexureExcel: "wp-content/uploads/2026/10/Annex_15.10.2026.xlsx"');
      if (url.endsWith('Annex_22.10.2026.xlsx')) return new Response(bytes);
      return new Response('not found', { status: 404 });
    },
  });
  assert.ok(result.observations.length > 0);
  assert.ok(result.observations.every(row => row.date === '2026-10-22'));
});

test('a refreshed report removes withdrawn quotes and retains unfetched reports', () => {
  const rice = { date: '2026-10-29', item: 'Rice', market: 'A', marketType: 'retail', unit: 'kg', currency: 'PHP', price: 50 };
  const beans = { ...rice, item: 'Beans', price: 60 };
  const prior = { ...rice, date: '2026-10-22' };
  const next = mergeFoodSnapshot({ observations: [rice, beans, prior] }, { observations: [beans], contexts: [], refreshedReports: [{ date: rice.date }] });
  assert.deepEqual(next.observations.map(row => [row.item, row.date]), [['Rice', prior.date], ['Beans', beans.date]]);
  const partial = mergeFoodSnapshot({ observations: [rice, beans, prior] }, { observations: [beans], contexts: [], refreshedReports: [{ date: rice.date, item: 'Beans' }] });
  assert.equal(partial.observations.length, 3);
});

test('SNIIM prior-week HTTP failures do not block the current basket', async () => {
  const names = ['Cebolla Bola - Primera', 'Cebolla Morada - Primera', 'Chile Jalapeño - Primera', 'Tomate Saladette - Primera', 'Papa Alpha - Primera'];
  const result = await collectFoodSource('sniim', {
    now: new Date('2026-10-29T12:00:00Z'), pause: async () => {},
    fetchFn: async url => {
      if (!url.includes('ResultadosConsulta')) return new Response(`<select name="ddlProducto">${names.map((name, index) => `<option value="${index + 1}">${name}</option>`).join('')}</select>`);
      if (url.includes('21%2F10%2F2026')) return new Response('unavailable', { status: 503 });
      return new Response('Registros del 28/10/2026 al 28/10/2026<table><tr><td>Kilogramo</td><td>Origin</td><td>Market</td><td>10</td><td>30</td><td>20</td></tr></table>');
    },
  });
  assert.equal(result.observations.length, 5);
  assert.ok(result.observations.every(row => row.date === '2026-10-28'));
});

const SNIIM_ITEMS = ['Cebolla Bola - Primera', 'Cebolla Morada - Primera', 'Chile Jalapeño - Primera', 'Tomate Saladette - Primera', 'Papa Alpha - Primera'];
const sniimFetch = (reportFor, asked = []) => async url => {
  if (!url.includes('ResultadosConsulta')) return new Response(`<select name="ddlProducto">${SNIIM_ITEMS.map((name, index) => `<option value="${index + 1}">${name}</option>`).join('')}</select>`);
  const day = new URL(url).searchParams.get('fechaInicio');
  asked.push(day);
  return new Response(`Registros del ${day} al ${day}${reportFor(day)}`);
};
const SNIIM_ROWS = '<table><tr><td>Kilogramo</td><td>Origin</td><td>Market</td><td>10</td><td>30</td><td>20</td></tr></table>';
const SNIIM_EMPTY = '<p>NO HAY REGISTROS (cambie su consulta e intente nuevamente)</p>';

test('SNIIM steps back over a public holiday to the last day with prices', async () => {
  // 1 January 2027 was a Friday with no market reports, and both runs on 2 January failed on it.
  const asked = [];
  const result = await collectFoodSource('sniim', {
    now: new Date('2027-01-02T08:00:00Z'), pause: async () => {},
    fetchFn: sniimFetch(day => (day === '01/01/2027' ? SNIIM_EMPTY : SNIIM_ROWS), asked),
  });
  assert.deepEqual([...new Set(result.observations.map(row => row.date))], ['2026-12-31', '2026-12-24']);
  assert.equal(result.observations.length, 10);
  assert.equal(asked.filter(day => day === '01/01/2027').length, 5, 'a day is skipped only when every product is empty');
});

test('SNIIM keeps the latest day when only some products have no prices', async () => {
  let first = true;
  const result = await collectFoodSource('sniim', {
    now: new Date('2026-10-29T12:00:00Z'), pause: async () => {},
    fetchFn: sniimFetch(() => { const empty = first; first = false; return empty ? SNIIM_EMPTY : SNIIM_ROWS; }),
  });
  assert.equal(result.observations.filter(row => row.date === '2026-10-28').length, 4);
  assert.equal(result.observations.filter(row => row.date === '2026-10-21').length, 5);
});

test('SNIIM still fails on an unreadable report or a long run of empty days', async () => {
  const now = new Date('2027-01-02T08:00:00Z');
  const run = (reportFor, asked) => collectFoodSource('sniim', { now, pause: async () => {}, fetchFn: sniimFetch(reportFor, asked) });
  const changed = [];
  await assert.rejects(run(() => '<table><tr><td>new layout</td></tr></table>', changed), /no dated records/);
  assert.deepEqual([...new Set(changed)], ['01/01/2027'], 'a layout change must not fall back to older prices');
  let requests = 0;
  await assert.rejects(
    run(day => (day === '01/01/2027' ? SNIIM_EMPTY : requests++ === 0 ? '<p>new layout</p>' : SNIIM_ROWS), []),
    /no dated records/, 'one unreadable product must not be reported as refreshed beside valid ones',
  );
  const empty = [];
  await assert.rejects(run(() => SNIIM_EMPTY, empty), /SNIIM has no prices in the last 5 business days/);
  assert.deepEqual([...new Set(empty)], ['01/01/2027', '31/12/2026', '30/12/2026', '29/12/2026', '28/12/2026']);
});

test('each food bundle section leaves its fetch phase the snapshot read and margin, plus the publish reserve', async () => {
  const { readFileSync } = await import('node:fs');
  const { extractBundleSections, stripNumericUnderscores } = await import('./helpers/bundle-section-parser.mjs');
  const { resolveFetchDeadlineMs } = await import('../scripts/_seed-utils.mjs');
  const { FOOD_FETCH_MARGIN_MS } = await import('../scripts/lib/food-prices-seed.mjs');
  const sources = JSON.parse(readFileSync(new URL('../scripts/shared/food-price-sources.json', import.meta.url), 'utf8'));
  const sections = extractBundleSections(readFileSync(new URL('../scripts/seed-bundle-macro.mjs', import.meta.url), 'utf8'));
  for (const source of sources) {
    const section = sections.find(section => section.script === `seed-food-prices-${source.id}.mjs`);
    if (source.parkedIssue) {
      assert.equal(section, undefined, `${source.id} is parked (#${source.parkedIssue}) and must not be scheduled`);
      continue;
    }
    assert.ok(section, source.id);
    const wanted = source.fetchBudgetMs + FOOD_FETCH_MARGIN_MS;
    // The runner's section timeout must not clamp runSeed's fetch deadline below the collection
    // budget plus the margin that covers the last-good snapshot read.
    assert.equal(resolveFetchDeadlineMs({ fetchPhaseTimeoutMs: wanted, lockTtlMs: source.fetchBudgetMs + 600_000,
      sectionTimeoutMs: Number(stripNumericUnderscores(section.timeoutMsExpr)) }), wanted, source.id);
  }
});

test('CBSL goes through the proxy: its CloudFront edge refuses Railway egress', async () => {
  // Every Railway run since 2026-12-09 08:04 UTC got HTTP 403 from cbsl.gov.lk; the proxy and other networks get 200.
  const calls = [];
  const proxyFetchFn = async (url, _config, options) => {
    calls.push({ url, options });
    return { ok: true, status: 200, buffer: Buffer.from('<html>no report links</html>'), contentType: 'text/html', headers: {} };
  };
  await assert.rejects(collectFoodSource('cbsl', {
    now: new Date('2026-12-11T08:00:00Z'), pause: async () => {},
    proxyAuth: 'user:secret@gate.decodo.com:10001', proxyFetchFn, firstProxyExit: 0,
    fetchFn: async url => { throw new Error(`direct fetch must not run for ${url}`); },
  }), /cbsl has no report links/);
  assert.deepEqual(calls.map(call => call.url), ['https://www.cbsl.gov.lk/en/statistics/economic-indicators/price-report']);
});

test('NSCKG goes through the proxy: stat.gov.kg stopped accepting Railway connections', async () => {
  // Every Railway run since 2026-12-17 08:09 UTC timed out connecting to stat.gov.kg; the proxy and other networks get 200.
  const calls = [];
  const proxyFetchFn = async (url, _config, options) => {
    calls.push({ url, options });
    return { ok: true, status: 200, buffer: Buffer.from('<html>no workbook</html>'), contentType: 'text/html', headers: {} };
  };
  await assert.rejects(collectFoodSource('nsckg', {
    now: new Date('2026-12-20T08:00:00Z'), pause: async () => {},
    proxyAuth: 'user:secret@gate.decodo.com:10001', proxyFetchFn, firstProxyExit: 0,
    fetchFn: async url => { throw new Error(`direct fetch must not run for ${url}`); },
  }), /nsckg food workbook link missing/);
  assert.deepEqual(calls.map(call => call.url), ['https://stat.gov.kg/ru/daily-prices/']);
});

test('STATKZ goes through the proxy: stat.gov.kz stopped accepting Railway connections', async () => {
  // Railway runs timed out connecting to stat.gov.kz; the proxy and other networks get 200.
  const calls = [];
  const proxyFetchFn = async (url, _config, options) => {
    calls.push({ url, options });
    return { ok: true, status: 200, buffer: Buffer.from('<html>no reports</html>'), contentType: 'text/html', headers: {} };
  };
  await assert.rejects(collectFoodSource('statkz', {
    now: new Date('2026-12-25T08:00:00Z'), pause: async () => {},
    proxyAuth: 'user:secret@gate.decodo.com:10001', proxyFetchFn, firstProxyExit: 0,
    fetchFn: async url => { throw new Error(`direct fetch must not run for ${url}`); },
  }), /statkz has no weekly food price reports/);
  assert.deepEqual(calls.map(call => call.url), ['https://stat.gov.kz/en/industries/economy/prices/spreadsheets/']);
});

test('STATKZ finds the price sheet by title when the publisher renumbers the workbook', () => {
  // The 2026-12-29 workbook numbered two index sheets "2.", so the price sheet moved from "5." to "4.".
  const [date, sheets] = Object.entries(JSON.parse(readFileSync(new URL('./fixtures/food-prices/statkz.json', import.meta.url), 'utf8')))[0];
  const renumbered = sheets.map(rows => rows.map((row, index) => (index ? row : row.map(value => value?.replace(/^5\./, '4.')))));
  assert.match(renumbered[0][0][0], /^4\. Average prices/);
  const index = [['2. Price index for socially important food products from December 30, 2025 to December 29, 2026 (for the year)']];
  const rows = parseStatkz([index, ...renumbered], date);
  assert.ok(rows.length > 500);
  assert.deepEqual(rows, parseStatkz(sheets, date));
  assert.throws(() => parseStatkz([index], date), /average price sheet missing/);
});

test('AMMAN goes through the proxy: ammancity.gov.jo stopped accepting Railway connections', async () => {
  // Railway runs on 1 and 2 January 2027 timed out connecting; four of four proxied runs returned the day's prices.
  const calls = [];
  const proxyFetchFn = async url => {
    calls.push(url);
    return { ok: true, status: 200, buffer: Buffer.from('<html>no form</html>'), contentType: 'text/html', headers: {} };
  };
  await assert.rejects(collectFoodSource('amman', {
    now: new Date('2027-01-02T08:00:00Z'), pause: async () => {},
    proxyAuth: 'user:secret@gate.decodo.com:10001', proxyFetchFn, firstProxyExit: 0,
    fetchFn: async url => { throw new Error(`direct fetch must not run for ${url}`); },
  }), /amman ASP\.NET form state missing/);
  assert.deepEqual(calls, ['https://ammancity.gov.jo/ar/market/prices.aspx']);
});

test('TWMOA routes through a Taiwan-geolocated Decodo proxy exit', async () => {
  const calls = [];
  const payload = JSON.stringify([
    { '交易日期': '115.12.12', '作物代號': 'LA1', '作物名稱': '甘藍-初秋', '市場代號': '109', '市場名稱': '台北一', '平均價': 25.4, '交易量': 1200 },
  ]);
  const proxyFetchFn = async (url, config, options) => {
    calls.push({ url, config, options });
    return { ok: true, status: 200, buffer: Buffer.from(payload), contentType: 'application/json', headers: {} };
  };
  const result = await collectFoodSource('twmoa', {
    now: new Date('2026-12-12T12:00:00Z'), pause: async () => {},
    proxyAuth: 'gate.decodo.com:10001:sp123:secret', proxyFetchFn, firstProxyExit: 5,
    fetchFn: async url => { throw new Error(`direct fetch must not run for ${url}`); },
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].config.auth, 'user-sp123-country-tw:secret');
  assert.equal(calls[0].config.port, 10006);
  assert.equal(result.observations.length, 1);
  assert.equal(result.observations[0].date, '2026-12-12');
});

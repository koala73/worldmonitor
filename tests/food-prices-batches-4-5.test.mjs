import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as XLSX from '@e965/xlsx';
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import { test } from 'node:test';
import { parseFews, FEWS_COUNTRIES } from '../scripts/lib/food-prices-adapters/fews.mjs';
import { parseTaiwan } from '../scripts/lib/food-prices-adapters/twmoa.mjs';
import { parseGeostat } from '../scripts/lib/food-prices-adapters/geostat.mjs';
import { parseCso } from '../scripts/lib/food-prices-adapters/cso.mjs';
import { parseStatec, collect as collectStatec } from '../scripts/lib/food-prices-adapters/statec.mjs';
import { parseLatvia } from '../scripts/lib/food-prices-adapters/csblv.mjs';
import { parseMakstat } from '../scripts/lib/food-prices-adapters/makstat.mjs';
import { parseFoag, FOAG_CUBES, observationQuery } from '../scripts/lib/food-prices-adapters/foag.mjs';
import { PRICECATCHER_BASKET_CODES, PRICECATCHER_BASKET_NAMES, PRICECATCHER_DAILY_CODES, PRICECATCHER_ITEM_CODES, addPriceRows, aggregatePrices, basketObservations, basketSurveyDates, priceAccumulator, readPricecatcher, summarizePrices, collect as collectPricecatcher } from '../scripts/lib/food-prices-adapters/pricecatcher.mjs';
import { parseMercado, readMercadoArchive, collect as collectMercado } from '../scripts/lib/food-prices-adapters/mcba.mjs';
import { cubeCells, csvRows } from '../scripts/lib/food-prices-adapters/monthly.mjs';
import { collectFoodSource } from '../scripts/lib/food-prices-fetch.mjs';
import { mergeFoodSnapshot } from '../scripts/lib/food-prices-seed.mjs';
import { mergeHistory } from '../scripts/lib/food-prices.mjs';
import { FOOD_PRICE_ADAPTERS } from '../scripts/lib/food-prices-adapters/index.mjs';

const file = name => readFileSync(new URL(`./fixtures/food-prices/${name}`, import.meta.url));
const json = name => JSON.parse(file(`${name}.json`));
const now = new Date('2026-11-05T02:00:00Z');

for (const [id, country] of Object.entries(FEWS_COUNTRIES)) test(`${id}: public food only, normalised local-currency units and collecting organisation`, () => {
  const payload = json(`fews-${country.toLowerCase()}`);
  const rows = parseFews(payload, country, '2026-11-05');
  assert.ok(rows.length);
  for (const row of rows) {
    assert.ok(['kg', 'litre'].includes(row.unit));
    assert.ok(payload.some(raw => raw.product === row.item && raw.period_date === row.date && raw.common_unit_price === row.price && raw.currency === row.currency));
    assert.match(row.market, /\(.+\)$/);
  }
  const original = payload[0];
  assert.throws(() => parseFews([{ ...original, product: 'Diesel' }], country, '2026-11-05'), /no public/);
  assert.throws(() => parseFews([{ ...original, data_usage_policy: 'Private' }], country, '2026-11-05'), /no public/);
  assert.throws(() => parseFews(payload, 'XX', '2026-11-05'), /no public/);
});

test('FEWS prices for the running month wait until it ends, so the last complete month publishes', async () => {
  // FEWS dates a month by its last day, and on 15 December 2026 it posted part of South Sudan's December.
  const [raw] = json('fews-ss');
  const november = { ...raw, period_date: '2026-11-30', common_unit_price: 1100 };
  const payload = JSON.stringify([november, { ...raw, period_date: '2026-12-31', common_unit_price: 1200 }]);
  const collectAt = date => FOOD_PRICE_ADAPTERS.fewsss.collect({ now: new Date(date), get: async () => payload });
  const running = await collectAt('2026-12-20T08:00:00Z');
  assert.deepEqual(running.observations.map(row => [row.date, row.price]), [['2026-11-30', 1100]]);
  assert.deepEqual(running.refreshedReports, [{ date: '2026-11-30' }]);
  const lastDay = await collectAt('2026-12-31T08:00:00Z');
  assert.deepEqual(lastDay.observations.map(row => row.date), ['2026-11-30']);
  const ended = await collectAt('2027-01-01T08:00:00Z');
  assert.deepEqual(ended.observations.map(row => [row.date, row.price]), [['2026-12-31', 1200]]);
});

test('FEWS queries one completed month at a time so large countries stay under the response cap', async () => {
  const [raw] = json('fews-ye');
  const requested = [];
  const octRow = { ...raw, period_date: '2026-10-31', common_unit_price: 950 };
  const result = await FOOD_PRICE_ADAPTERS.fewsye.collect({
    now: new Date('2026-12-29T08:00:00Z'),
    get: async url => {
      requested.push(url);
      if (url.includes('start_date=2026-11-01&end_date=2026-11-30')) return '[]';
      if (url.includes('start_date=2026-10-01&end_date=2026-10-31')) return JSON.stringify([octRow]);
      throw new Error(`unexpected URL ${url}`);
    },
  });
  assert.deepEqual(requested, [
    'https://fdw.fews.net/api/marketpricefacts/?country_code=YE&format=json&start_date=2026-11-01&end_date=2026-11-30',
    'https://fdw.fews.net/api/marketpricefacts/?country_code=YE&format=json&start_date=2026-10-01&end_date=2026-10-31',
  ]);
  assert.deepEqual(result.observations.map(row => [row.date, row.price]), [['2026-10-31', 950]]);
  assert.equal(result.reportUrl, requested[1]);

  // Empty across all 3 lookback months throws the standard missing-prices error after checking all 3 months.
  const emptyUrls = [];
  await assert.rejects(
    () => FOOD_PRICE_ADAPTERS.fewsye.collect({
      now: new Date('2026-12-29T08:00:00Z'),
      get: async url => { emptyUrls.push(url); return '[]'; },
    }),
    /no public/,
  );
  assert.equal(emptyUrls.length, 3);
  assert.match(emptyUrls[2], /start_date=2026-09-01&end_date=2026-09-30/);

  // A malformed response aborts immediately instead of silently falling back to an older month.
  let shapeCalls = 0;
  await assert.rejects(
    () => FOOD_PRICE_ADAPTERS.fewsye.collect({
      now: new Date('2026-12-29T08:00:00Z'),
      get: async () => { shapeCalls += 1; return '{}'; },
    }),
    /shape changed/,
  );
  assert.equal(shapeCalls, 1);
});

test('Taiwan uses the ROC date and weighted transaction average, with separate crop and market codes', () => {
  const payload = json('twmoa');
  const rows = parseTaiwan(payload);
  const raw = payload.find(row => /^(?:甘藍|番茄|香蕉)/.test(row['作物名稱'] ?? ''));
  assert.equal(rows[0].date, '2026-11-05');
  assert.equal(rows[0].price, raw['平均價']);
  assert.equal(rows[0].currency, 'TWD');
  assert.match(rows[0].item, new RegExp(raw['作物代號']));
  assert.equal(parseTaiwan([{ ...raw, '交易日期': '115.02.30' }]).length, 0);
  assert.equal(parseTaiwan([{ ...raw, '交易量': 0 }]).length, 0);
});

test('Georgia and North Macedonia publish dated CPI summaries rather than currency prices', () => {
  const georgia = parseGeostat(json('geostat'));
  assert.equal(georgia.referenceDate, '2026-10-01');
  assert.match(georgia.title, /0\.0% month-on-month/);
  assert.doesNotMatch(georgia.title, /-0\.0/);
  const macedonia = parseMakstat(json('makstat'));
  assert.equal(macedonia.referenceDate, '2026-09-01');
  assert.match(macedonia.title, /year-on-year \(indices, not prices\)/);
  assert.throws(() => parseGeostat([[['different table']]]), /format changed/);
  const bad = json('makstat'); bad.value = bad.value.slice(1);
  assert.throws(() => parseMakstat(bad), /size changed/);
});

test('Ireland retains food pack sizes and excludes fuel, tobacco, alcohol and service rows', () => {
  const rows = parseCso(file('cso.csv').toString());
  assert.equal(rows.length, 44);
  assert.deepEqual(rows.find(row => row.item === 'Large eggs per half dozen'), {
    item: 'Large eggs per half dozen', market: 'National average', marketType: 'retail', unit: 'half dozen', currency: 'EUR', date: '2026-09-01', price: 2.471, origin: '',
  });
  assert.ok(!rows.some(row => /diesel|petrol|cigarettes|whiskey|cinema/i.test(row.item)));
  assert.throws(() => parseCso('other,value\nrice,2'), /format changed/);
});

test('Luxembourg is a June annual food benchmark with published pack sizes', () => {
  const rows = parseStatec(json('statec'));
  assert.equal(rows.length, 13);
  assert.ok(rows.every(row => row.date === '2026-06-01' && row.currency === 'EUR'));
  assert.equal(rows.find(row => /Potatoes/.test(row.item)).unit, '5 kg');
  assert.ok(!rows.some(row => /diesel|fuel|ticket|newspaper|medical/i.test(row.item)));
  const bad = json('statec'); bad.structure.name = 'Different survey';
  assert.throws(() => parseStatec(bad), /format changed/);
});

test('Luxembourg sends an explicit language instead of the Node fetch wildcard that causes languageTag1', async () => {
  const result = await collectStatec({ now, get: async (_url, options) => {
    assert.equal(options.headers['Accept-Language'], 'en');
    assert.equal(options.headers.Accept, 'application/json');
    return JSON.stringify(json('statec'));
  } });
  assert.equal(result.observations.length, 13);
});

test('Latvia reads category.index in response dimension order and preserves units', () => {
  const rows = parseLatvia(json('csblv'));
  assert.ok(rows.length > 100);
  assert.equal(rows.find(row => row.item === 'Rice' && row.date === '2026-09-01').price, 2.54);
  assert.equal(rows.find(row => row.item === 'Eggs').unit, '10 pcs');
  const bad = json('csblv'); bad.dimension.GOODS_SERVICES.category.index = { a: 0, b: 0 };
  assert.throws(() => parseLatvia(bad), /index changed/);
  assert.throws(() => cubeCells({ id: ['a'], size: [100_000], value: [] }, ['a']), /size changed/);
});

test('all Swiss cubes preserve series dimensions and convert centimes to CHF', () => {
  const fixture = json('foag');
  const labels = new Map();
  for (const row of fixture.labels) if (!labels.has(row.uri.value) || row.label['xml:lang'] === 'en') labels.set(row.uri.value, row.label.value);
  for (const cube of Object.values(FOAG_CUBES)) {
    const rows = parseFoag(fixture.observations[cube], labels);
    assert.ok(rows.length);
    assert.ok(rows.every(row => row.currency === 'CHF' && row.date === '2026-09-01'));
    assert.match(rows[0].item, /incl\. VAT/);
  }
  assert.equal(parseFoag(fixture.observations.Eggs, labels)[0].price, 1.0197);
  assert.throws(() => parseFoag(fixture.observations.Eggs, new Map()), /label missing/);
  const bad = structuredClone(fixture.observations.Eggs); bad[0].v3.value = 'https://agriculture.ld.admin.ch/foag/currency/USD';
  assert.throws(() => parseFoag(bad, labels), /currency changed/);
  assert.match(observationQuery('Eggs', '2026-09'), /LIMIT 5001/);
  assert.throws(() => observationQuery('other', '2026-09'), /unknown/);
});

const pricecatcherLookup = () => new Map(csvRows(file('pricecatcher-items.csv').toString(), ['item_code', 'item', 'unit']).map(row => [row.item_code, row]));
const pricecatcherCtx = (nowValue, get) => ({ now: new Date(nowValue), get, warn: () => {},
  dated: (date, offset) => new Date(+date + offset * 86400000).toISOString().slice(0, 10) });

test('Malaysia folds the publisher Brotli parquet into per-item medians across unique premises without keeping rows', async () => {
  const lookup = pricecatcherLookup();
  assert.deepEqual([...lookup.keys()].sort(), [...PRICECATCHER_ITEM_CODES].sort(), 'fixture lookup holds exactly the selected publisher rows');
  const acc = await readPricecatcher(file('pricecatcher.parquet'), priceAccumulator({ before: '2026-11-05', since: '2026-11-01' }));
  assert.equal(PRICECATCHER_DAILY_CODES.length, 39);
  assert.equal(PRICECATCHER_BASKET_CODES.length, 19);
  for (const date of ['2026-11-01', '2026-11-02', '2026-11-03', '2026-11-04']) {
    assert.ok(PRICECATCHER_DAILY_CODES.every(code => acc.groups.get(`${date}|${code}`)?.size >= 200), `every daily staple reports widely on ${date}`);
  }
  assert.ok(PRICECATCHER_BASKET_CODES.every(code => acc.groups.get(`2026-11-02|${code}`)?.size >= 50), 'every basket item is surveyed on 2 November');
  const prices = summarizePrices(acc, lookup);
  assert.equal(prices.find(row => row.date === '2026-11-04' && row.item === 'Eggs (grade A)').unit, '30 pieces');
  assert.equal(prices.find(row => row.date === '2026-11-04' && row.item === 'Tomatoes').price, 5.5);
  assert.ok(prices.every(row => row.currency === 'MYR' && ['kg', '30 pieces', '10 kg', '5 kg', 'piece'].includes(row.unit) && row.price > 0));
  assert.equal(prices.find(row => row.date === '2026-11-02' && row.item === 'Cooking oil, subsidised packet').price, 2.5);
  assert.equal(prices.find(row => row.date === '2026-11-02' && row.item === 'Rice, imported white (Faiza Emas)').unit, '10 kg');
  assert.equal(prices.find(row => row.date === '2026-11-02' && row.item === 'Pineapple').unit, 'piece');
  const early = summarizePrices(await readPricecatcher(file('pricecatcher.parquet'), priceAccumulator({ before: '2026-11-04', since: '2026-11-02' })), lookup);
  assert.deepEqual([...new Set(early.map(row => row.date))].sort(), ['2026-11-02', '2026-11-03']);
  const wrong = new Map(lookup); wrong.set('1', { item: 'AYAM BERSIH - STANDARD', unit: 'piece' });
  assert.throws(() => summarizePrices(acc, wrong), /unit or product changed/);
  const renamed = new Map(lookup); renamed.set('114', { item: 'TOMATO CERI', unit: '1kg' });
  assert.throws(() => summarizePrices(acc, renamed), /unit or product changed/);
});

test('Malaysia accepts a lookup unit that only changes its spacing', () => {
  // From 18 December 2026 four packaged items read `10kg` and `5kg` instead of `10 kg` and `5 kg`.
  const window = { before: '2026-11-05', since: '2026-11-01' };
  const quotes = Array.from({ length: 10 }, (_, index) => ({ date: '2026-11-04', premise_code: index + 1, item_code: 2066, price: 40 }));
  const withUnit = unit => { const lookup = pricecatcherLookup(); lookup.set('2066', { ...lookup.get('2066'), unit }); return lookup; };
  assert.equal(aggregatePrices(quotes, withUnit('10kg'), window)[0].unit, '10 kg');
  for (const unit of ['5kg', '1 0kg.', '10 g', undefined]) {
    assert.throws(() => aggregatePrices(quotes, withUnit(unit), window), /unit or product changed/, String(unit));
  }
});

test('Malaysia accepts a lookup product name that only changes its spacing', () => {
  // From 24 December 2026 item 1870 collapsed its double space (`CAP  FAIZA` -> `CAP FAIZA`).
  const window = { before: '2026-11-05', since: '2026-11-01' };
  const quotes = Array.from({ length: 10 }, (_, index) => ({ date: '2026-11-04', premise_code: index + 1, item_code: 1870, price: 3.1 }));
  const withItem = item => { const lookup = pricecatcherLookup(); lookup.set('1870', { ...lookup.get('1870'), item }); return lookup; };
  assert.equal(aggregatePrices(quotes, withItem('TEPUNG GANDUM NGP (BERBUNGKUS, CAP FAIZA)'), window)[0].item, 'Wheat flour (Faiza)');
  assert.equal(aggregatePrices(quotes, withItem('TEPUNG GANDUM NGP (BERBUNGKUS, CAP  FAIZA)'), window)[0].item, 'Wheat flour (Faiza)');
  for (const item of ['TEPUNG GANDUM NGP (BERBUNGKUS, CAP SAUH)', 'TEPUNG GANDUM NGP (BERBUNGKUS, CAPFAIZA)', '', undefined]) {
    assert.throws(() => aggregatePrices(quotes, withItem(item), window), /unit or product changed/, String(item));
  }
});

test('Malaysia keeps one quote per premise, rejects conflicts, requires ten premises and bounds stored quotes', () => {
  const lookup = pricecatcherLookup();
  const window = { before: '2026-11-05', since: '2026-11-01' };
  const quotes = (count, price = index => index + 1) => Array.from({ length: count }, (_, index) => ({ date: '2026-11-04', premise_code: index + 1, item_code: 114, price: price(index) }));
  assert.equal(aggregatePrices(quotes(9), lookup, window).length, 0);
  assert.equal(aggregatePrices([...quotes(10), ...quotes(10)], lookup, window)[0].price, 5.5, 'repeated identical quotes count once');
  assert.throws(() => aggregatePrices([...quotes(10), { date: '2026-11-04', premise_code: 1, item_code: 114, price: 9 }], lookup, window), /conflicting/);
  assert.throws(() => aggregatePrices([{ date: '2026-11-04', premise_code: 'x', item_code: 114, price: 1 }], lookup, window), /premise code/);
  assert.equal(aggregatePrices([...quotes(10), { date: '2026-11-04', premise_code: 99, item_code: 999999, price: 1 }], lookup, window).length, 1, 'unselected items are ignored');
  assert.throws(() => addPriceRows(priceAccumulator({ ...window, limit: 5 }), quotes(6)), /quotes exceed limit/);
});

test('Malaysia reports the latest completed local day carrying every selected staple', async () => {
  const warnings = [];
  const ctx = pricecatcherCtx('2026-11-04T20:00:00Z', async url => {
    if (url.endsWith('.csv')) return file('pricecatcher-items.csv').toString();
    if (url.endsWith('2026-11.parquet')) return file('pricecatcher.parquet');
    throw new Error('pricecatcher HTTP 404');
  });
  ctx.warn = message => warnings.push(message);
  const report = await collectPricecatcher(ctx);
  // 20:00Z is 04:00 on 5 November in Malaysia, so 4 November is complete; 28 October is outside the fixture.
  // Basket items carry the 2 November survey, the only one in the fixture, so they have no in-window baseline.
  const dates = new Map(report.observations.map(row => [row.item, row.date]));
  assert.equal(report.observations.length, PRICECATCHER_ITEM_CODES.length);
  assert.equal([...dates.values()].filter(date => date === '2026-11-04').length, PRICECATCHER_DAILY_CODES.length);
  assert.equal([...dates.values()].filter(date => date === '2026-11-02').length, PRICECATCHER_BASKET_CODES.length);
  // History refreshes per item and date, for every item and date checked.
  const markers = new Set(report.refreshedReports.map(marker => `${marker.date}|${marker.item}`));
  assert.ok(report.refreshedReports.every(marker => marker.item), 'no date-wide refresh');
  assert.ok(report.observations.every(row => markers.has(`${row.date}|${row.item}`)));
  assert.equal(report.refreshedReports.filter(marker => marker.date === '2026-11-02').length, PRICECATCHER_BASKET_CODES.length);
  // Basket items are refreshed on every loaded date in their window, so a withdrawn survey day cannot linger.
  const basketStored = { ...report.observations.find(row => row.date === '2026-11-02'), date: '2026-11-03', price: 1 };
  const cleared = mergeFoodSnapshot({ observations: [basketStored] }, { ...report, contexts: [] }, { surveyItems: PRICECATCHER_BASKET_NAMES });
  assert.ok(!cleared.observations.some(row => row.date === '2026-11-03'), 'a stored survey row on a non-survey loaded day is dropped');
  assert.equal(report.refreshedReports.filter(marker => marker.date === '2026-10-20').length, 0, 'unloaded October dates are left alone');
  // The October file did not load, so 28 October was not checked: no marker, and a stored baseline survives.
  assert.equal(report.refreshedReports.filter(marker => marker.date === '2026-10-28').length, 0);
  const stored = { ...report.observations.find(row => row.date === '2026-11-04'), date: '2026-10-28', price: 1 };
  const kept = mergeFoodSnapshot({ observations: [stored] }, { ...report, contexts: [] }, { surveyItems: PRICECATCHER_BASKET_NAMES });
  assert.ok(kept.observations.some(row => row.date === '2026-10-28'));
  assert.match(warnings.join(), /prior-month prices unavailable/);

  // When the October file loads but holds no 28 October quotes, that baseline was withdrawn and is dropped.
  const loaded = await collectPricecatcher(pricecatcherCtx('2026-11-04T20:00:00Z', async url => {
    if (url.endsWith('.csv')) return file('pricecatcher-items.csv').toString();
    return file('pricecatcher.parquet');
  }));
  // 28 October is the daily baseline day and inside the loaded basket window: every daily and basket item is marked.
  assert.equal(loaded.refreshedReports.filter(marker => marker.date === '2026-10-28').length, PRICECATCHER_ITEM_CODES.length);
  const dropped = mergeFoodSnapshot({ observations: [stored] }, { ...loaded, contexts: [] }, { surveyItems: PRICECATCHER_BASKET_NAMES });
  assert.ok(!dropped.observations.some(row => row.date === '2026-10-28'));
});

test('Malaysia detects basket-survey days from total basket quotes and pairs each item with a survey at least a week earlier', () => {
  const window = { before: '2026-11-18', since: '2026-10-01' };
  const quotes = (date, code, count) => Array.from({ length: count }, (_, index) => ({ date, premise_code: index + 1, item_code: Number(code), price: 2.5 }));
  const survey = (date, count = 100) => PRICECATCHER_BASKET_CODES.flatMap(code => quotes(date, code, count));
  // Real pattern: surveys on 2, 5 and 16 November; strays of up to ~50 premises on other days.
  const acc = addPriceRows(priceAccumulator(window), [...survey('2026-11-02'), ...survey('2026-11-05'), ...survey('2026-11-16'),
    ...survey('2026-11-09', 3), ...quotes('2026-11-17', '1589', 50), ...quotes('2026-11-17', '266', 30), ...quotes('2026-11-01', '114', 500)]);
  assert.deepEqual([...basketSurveyDates(acc)].sort(), ['2026-11-02', '2026-11-05', '2026-11-16']);
  const rows = summarizePrices(acc, pricecatcherLookup());
  assert.ok(rows.some(row => row.date === '2026-11-17' && row.item === 'White sugar, coarse'), 'stray days still pass the ten-premise floor');
  const picked = basketObservations(rows, basketSurveyDates(acc));
  assert.equal(picked.length, 2 * PRICECATCHER_BASKET_CODES.length);
  assert.deepEqual([...new Set(picked.map(row => row.date))].sort(), ['2026-11-05', '2026-11-16'], '16 November pairs with 5 November, not the 9th or the 17th');
  // A window holding only stray quotes promotes nothing.
  const strays = addPriceRows(priceAccumulator(window), [...quotes('2026-11-17', '1589', 50), ...quotes('2026-11-16', '266', 40)]);
  assert.equal(basketSurveyDates(strays).size, 0);
  // Without a survey seven or more days earlier, the latest survey stands alone.
  const recent = addPriceRows(priceAccumulator(window), [...survey('2026-11-12'), ...survey('2026-11-16')]);
  assert.deepEqual(basketObservations(summarizePrices(recent, pricecatcherLookup()), basketSurveyDates(recent)).map(row => row.date), PRICECATCHER_BASKET_CODES.map(() => '2026-11-16'));
});

test('Malaysia basket items read four weeks back, are registered as survey items, and keep re-sent baselines in history', () => {
  const sources = JSON.parse(readFileSync(new URL('../scripts/shared/food-price-sources.json', import.meta.url)));
  assert.deepEqual([...sources.find(source => source.id === 'pricecatcher').surveyItems].sort(), [...PRICECATCHER_BASKET_NAMES].sort());
  const quotes = (date, code) => Array.from({ length: 12 }, (_, index) => ({ date, premise_code: index + 1, item_code: Number(code), price: 3 }));
  const acc = addPriceRows(priceAccumulator({ before: '2026-11-21', since: '2026-11-06', basketSince: '2026-10-24' }),
    [...quotes('2026-11-05', '114'), ...quotes('2026-11-05', '266'), ...quotes('2026-10-23', '266')]);
  assert.deepEqual([...acc.groups.keys()], ['2026-11-05|266'], 'the basket window reaches further back than the daily window, and no further');
  // 20 November daily prices would prune 5 November history; the basket baseline the collector re-sends survives.
  const row = { item: 'Cooking oil, pure palm (Seri Murni)', market: 'M', marketType: 'retail', unit: '5 kg', currency: 'MYR', origin: '', price: 30 };
  const incoming = [{ ...row, item: 'Tomatoes', unit: 'kg', date: '2026-11-20' }, { ...row, date: '2026-11-16' }, { ...row, date: '2026-11-05' }];
  const stale = { ...row, date: '2026-10-30' };
  assert.deepEqual(mergeHistory([stale], incoming).map(row => row.date), ['2026-11-16', '2026-11-20'], 'other sources keep the 14-day prune');
  const kept = mergeFoodSnapshot({ observations: [stale] }, { observations: incoming, contexts: [] }, sources.find(source => source.id === 'pricecatcher'));
  assert.deepEqual(kept.observations.map(row => row.date), ['2026-11-05', '2026-11-16', '2026-11-20'], 'stale history is still pruned');
});

test('Malaysia chooses current and previous archives by local month and tolerates an unpublished current file', async () => {
  const calls = [];
  await assert.rejects(collectPricecatcher(pricecatcherCtx('2026-10-31T20:00:00Z', async url => {
    calls.push(url);
    if (url.endsWith('.csv')) return file('pricecatcher-items.csv').toString();
    if (url.endsWith('2026-11.parquet')) throw new Error('pricecatcher HTTP 404');
    return file('pricecatcher.parquet');
  })), /no prices/); // The November fixture has no completed October day; publishing must fail.
  assert.ok(calls.some(url => url.endsWith('2026-10.parquet')));
  assert.ok(!calls.some(url => url.endsWith('2026-09.parquet')));
});

test('Argentina decodes real legacy XLS, uses modal per-kg prices and omits conflicting duplicates and unweighed rows', () => {
  for (const name of ['mcba-vegetables', 'mcba-fruit']) {
    const reports = readMercadoArchive(file(`${name}.zip`));
    assert.ok(reports.some(rows => rows[0].date === '2026-07-01'), 'archive filename is not the report date');
    assert.ok(reports.some(rows => rows[0].date === '2026-11-04'));
    assert.ok(reports.flat().every(row => row.unit === 'kg' && row.currency === 'ARS'));
  }
  const header = ['ESP', 'VAR', 'PROC', 'ENV', 'KG', 'CAL', 'TAM', 'GRADO', 'MA041126', 'MO041126', 'MI041126', 'MAPK', 'MOPK', 'MIPK'];
  const row = ['PAPA', 'NEGRA', 'BS. AS.', 'BO', 20, '1A', '', '', 200, 180, 160, 10, 9, 8];
  const other = [...row]; other[0] = 'TOMATE';
  const conflict = [...row]; conflict[12] = 9.5;
  assert.deepEqual(parseMercado([header, row, conflict, other]).map(row => row.item), ['TOMATE · NEGRA · BO 20 kg · 1A']);
  assert.equal(parseMercado([header, row])[0].price, 9);
});

test('Argentina parses each archive in a heap-capped child', () => {
  // SheetJS reads a .xls entry by its content, and sheetRows does not stop it building
  // a cell for every cell a <hyperlink ref> spans: this 6 KB entry asks for about 270 MB.
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([['ESP']]), 'S');
  const files = unzipSync(XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }));
  const sheet = strFromU8(files['xl/worksheets/sheet1.xml']);
  const bomb = zipSync({ ...files, 'xl/worksheets/sheet1.xml': strToU8(sheet.replace('</worksheet>', '<hyperlinks><hyperlink ref="A1:Z60000" location="A1"/></hyperlinks></worksheet>')) });
  assert.ok(readMercadoArchive(file('mcba-fruit.zip'), { maxHeapMb: 64 }).length);
  assert.throws(() => readMercadoArchive(zipSync({ 'MO041126.xls': bomb }), { maxHeapMb: 64 }), /document parse exceeded 64 MB of heap/);
});

test('Argentina falls back to the previous archive when current-month archives are unpublished', async () => {
  for (const currentLinked of [false, true]) {
    const calls = [];
    const result = await collectMercado({ now: new Date('2026-12-02T12:00:00Z'), warn: () => {},
      dated: (date, offset) => new Date(+date + offset * 86400000).toISOString().slice(0, 10),
      links: () => [{ url: 'https://mercadocentral.gob.ar/unrelated%zz' }, ...['NOVIEMBRE', ...(currentLinked ? ['DICIEMBRE'] : [])].flatMap(month => ['FRUT', 'HORTALIZ'].map(kind => ({ url: `https://mercadocentral.gob.ar/${kind}_${month}_2026.ZIP` })))],
      get: async url => {
        calls.push(url);
        if (!url.endsWith('.ZIP')) return '';
        if (url.includes('DICIEMBRE')) throw new Error('mcba HTTP 404');
        return file(url.includes('HORTALIZ') ? 'mcba-vegetables.zip' : 'mcba-fruit.zip');
      },
    });
    assert.ok(result.observations.length);
    assert.ok(result.observations.every(row => row.date === '2026-11-04'));
    assert.ok(calls.some(url => url.includes('NOVIEMBRE')));
  }
});

test('a regressed country brief retains its last-good context while other countries advance', () => {
  const old = { countryCode: 'AFG', referenceDate: '2026-10-01', title: 'Last good' };
  const fresh = { countryCode: 'SDN', referenceDate: '2026-11-01', title: 'New brief' };
  const result = mergeFoodSnapshot({ contexts: [old] }, { observations: [], contexts: [{ ...old, referenceDate: '2026-09-01', title: 'Older' }, fresh] });
  assert.deepEqual(result.contexts, [{ ...old, fetchFailed: true }, fresh]);
});

test('CPI-only sources traverse the real collector; empty, changed and future reports fail closed', async () => {
  const payload = json('makstat');
  const collect = data => collectFoodSource('makstat', { now, pause: async () => {}, fetchFn: async (_url, options) => {
    if (options.method === 'POST') assert.deepEqual(JSON.parse(options.body).query[0].selection, { filter: 'item', values: ['2026M09'] });
    return new Response(JSON.stringify(options.method === 'POST' ? data : { variables: [{ code: 'Година', values: ['2015M01', '2026M09'] }] }));
  } });
  const result = await collect(payload);
  assert.equal(result.observations.length, 0);
  assert.equal(result.contexts[0].countryCode, 'MK');
  const future = json('makstat');
  const renamed = future.dimension['Година'].category;
  renamed.index = { '2099M01': 0, '2099M02': 1 };
  renamed.label = { '2099M01': '2099M01', '2099M02': '2099M02' };
  await assert.rejects(collect(future), /future/);
  await assert.rejects(collect({}), /dimensions changed/);
  const context = { countryCode: 'MK', referenceDate: '2026-10-01' };
  assert.throws(() => mergeFoodSnapshot({ contexts: [context] }, { observations: [], contexts: [{ ...context, referenceDate: '2026-09-01' }] }), /regressed/);
});

test('all new sources are registered in scripts/shared/food-price-sources.json with real collectors', () => {
  const sources = JSON.parse(readFileSync(new URL('../scripts/shared/food-price-sources.json', import.meta.url)));
  assert.match(
    readFileSync(new URL('../server/worldmonitor/economic/v1/food-prices.ts', import.meta.url), 'utf8'),
    /from\s+['"]\.\.\/\.\.\/\.\.\/\.\.\/scripts\/shared\/food-price-sources\.json['"]/,
    'server food-prices consumer must load the canonical scripts/shared/food-price-sources.json',
  );
  const ids = [...Object.keys(FEWS_COUNTRIES), 'twmoa', 'geostat', 'pricecatcher', 'mcba', 'cso', 'statec', ...Object.keys(FOAG_CUBES), 'csblv', 'makstat'];
  assert.equal(ids.length, 15);
  for (const id of ids) {
    const source = sources.find(source => source.id === id);
    assert.ok(source && typeof FOOD_PRICE_ADAPTERS[id].collect === 'function', id);
    assert.equal(source.contextOnly, !['twmoa', 'pricecatcher', 'mcba'].includes(id));
    assert.match(readFileSync(new URL(`../scripts/seed-food-prices-${id}.mjs`, import.meta.url), 'utf8'), new RegExp(`runFoodPriceSource\\('${id}'`));
  }
});

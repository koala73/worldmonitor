import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import * as XLSX from '@e965/xlsx';
import { collect, parseGastat, workbookUrl } from '../scripts/lib/food-prices-adapters/gastat.mjs';
import { collectFoodSource } from '../scripts/lib/food-prices-fetch.mjs';
import { mergeFoodSnapshot } from '../scripts/lib/food-prices-seed.mjs';

const { rows } = JSON.parse(readFileSync(new URL('./fixtures/food-prices/gastat.json', import.meta.url), 'utf8'));
const NOW = new Date('2026-11-30T08:00:00Z');
const OCT = { year: 2026, month: 10 };
const dated = (date, offset) => new Date(date.getTime() + offset * 86400000).toISOString().slice(0, 10);
const edit = (pick, change) => [rows.map((row, i) => (pick(row, i) ? change([...row]) : row))];
const named = name => row => String(row[9] ?? '').trim() === name;

async function workbook(sheet = rows, merges = []) {
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([['Average prices of goods and services, Oct 2026']], { UTC: true }), 'Contents');
  const table = XLSX.utils.aoa_to_sheet(sheet, { UTC: true });
  if (merges.length > 0) table['!merges'] = merges;
  XLSX.utils.book_append_sheet(book, table, '1');
  return Buffer.from(XLSX.write(book, { type: 'buffer', bookType: 'xlsx', UTC: true }));
}

test('GASTAT keeps the kingdom-wide food and beverage prices of the newest month', () => {
  const observations = parseGastat([rows], OCT);
  assert.equal(observations.length, 100);
  assert.ok(observations.every(row => row.date === '2026-10-01' && row.currency === 'SAR' && row.market === 'National average' && row.marketType === 'retail' && row.price > 0));
  assert.deepEqual(observations[0], { item: 'Basmati White Indian Rice (Al Mehideb)', market: 'National average', marketType: 'retail', unit: '10 kg', currency: 'SAR', date: '2026-10-01', price: 95.07, origin: '' });
  const find = item => observations.find(row => row.item === item);
  assert.deepEqual([find('Maza Indian Rice (Abu Kas)').unit, find('Perfetto Noodles').unit, find('Local Eggs').unit, find('Spinach').unit], ['10 kg', '250 g', '1 plate', '1 bundle']);
  assert.equal(find('Imported Honey (Langilies)').price, 82.02);
  assert.equal(find('Local Soft Drinks').price, 2.52);
  // Tobacco, clothing and everything after the food section stay out.
  assert.ok(!observations.some(row => /Marlboro|dress/i.test(row.item)));
  const keys = observations.map(row => `${row.item}|${row.unit}`);
  assert.equal(new Set(keys).size, keys.length);
});

test('GASTAT skips an item whose unit changed this month', () => {
  const [sheet] = edit(named('Local Lettuce'), row => { row[3] = '-'; return row; });
  assert.ok(!parseGastat([sheet], OCT).some(row => row.item === 'Local Lettuce'));
});

test('GASTAT reads group headings whose blank cells are empty strings, as in the January and February 2026 workbooks', () => {
  const [sheet] = edit(row => row[3] == null && !String(row[8] ?? '').trim(), row => { row[3] = ''; row[8] = ''; return row; });
  assert.deepEqual(parseGastat([sheet], OCT), parseGastat([rows], OCT));
});

test('GASTAT fails closed on the wrong month, moved columns, a missing food section or a broken row', () => {
  assert.throws(() => parseGastat([rows], { year: 2026, month: 11 }), /workbook is for Oct 2026, not nov 2026/);
  assert.throws(() => parseGastat([[]], OCT), /table missing/);
  assert.throws(() => parseGastat(edit((_, i) => i === 5, row => { row[4] = 'Aug'; return row; }), OCT), /columns format changed/);
  assert.throws(() => parseGastat(edit((_, i) => i === 6, row => { row[5] = 2026; return row; }), OCT), /columns format changed/);
  assert.throws(() => parseGastat(edit(named('FOOD AND BEVERAGES'), row => { row[9] = 'FOOD'; return row; }), OCT), /food section missing/);
  assert.throws(() => parseGastat(edit(named('Local Onion'), row => { row[3] = 0; return row; }), OCT), /food row format changed: Local Onion/);
  assert.throws(() => parseGastat(edit(named('Local Onion'), row => { row[8] = null; return row; }), OCT), /food row format changed/);
  assert.throws(() => parseGastat(edit(named('Local Onion'), row => { row[3] = ''; row[8] = ''; return row; }), OCT), /food row format changed: Local Onion/);
  assert.throws(() => parseGastat(edit(named('Sugar and sweets'), row => { row[9] = 'SUGAR AND SWEETS'; return row; }), OCT), /food section ends at SUGAR AND SWEETS, not TOBACCO/);
  assert.throws(() => parseGastat([rows.slice(0, rows.findIndex(named('TOBACCO')))], OCT), /no TOBACCO heading/);
  // A food section cut short by an early top-level heading is a layout change, not a smaller basket.
  assert.throws(() => parseGastat(edit(named('Fish and other seafood'), row => { row[9] = 'TOBACCO'; return row; }), OCT), /food section has \d+ items/);
});

test('GASTAT collect reads last month, and falls back one month while it is unpublished', async () => {
  const requests = [];
  const warnings = [];
  const bytes = await workbook();
  const ctx = get => ({ now: NOW, dated, get, warn: message => warnings.push(message), readWorkbook: async () => [rows] });
  const report = await collect(ctx(async (url, options) => { requests.push(url); assert.equal(options.binary, true); return bytes; }));
  assert.deepEqual(requests, [workbookUrl(2026, 10)]);
  assert.equal(report.reportUrl, 'https://www.stats.gov.sa/documents/d/guest/apgstables-oct2026-ar-en');
  assert.deepEqual(report.refreshedReports, [{ date: '2026-10-01' }]);

  const early = { ...ctx(async url => { requests.push(url); if (url.includes('nov2026')) throw new Error('gastat HTTP 404'); return bytes; }), now: new Date('2026-12-01T03:00:00Z') };
  requests.length = 0;
  assert.equal((await collect(early)).reportUrl, workbookUrl(2026, 10));
  assert.deepEqual(requests, [workbookUrl(2026, 11), workbookUrl(2026, 10)]);
  assert.match(warnings[0], /nov 2026 workbook not published yet/);
  // Other failures are not a missing month.
  await assert.rejects(collect(ctx(async () => { throw new Error('gastat HTTP 500'); })), /HTTP 500/);
  await assert.rejects(collect(ctx(async () => { throw new Error('gastat HTTP 404'); })), /HTTP 404/);
  // January reads December of the year before.
  assert.equal(workbookUrl(2025, 12), 'https://www.stats.gov.sa/documents/d/guest/apgstables-dec2025-ar-en');
});

test('GASTAT runs end to end on the publisher host and merges as a monthly report', async () => {
  const bytes = await workbook();
  const result = await collectFoodSource('gastat', { now: NOW, pause: async () => {}, fetchFn: async url => {
    assert.equal(url, workbookUrl(2026, 10));
    return new Response(bytes, { headers: { 'content-type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' } });
  } });
  assert.equal(result.observations.length, 100);
  const merged = mergeFoodSnapshot(undefined, result);
  assert.deepEqual([...new Set(merged.observations.map(row => row.date))], ['2026-10-01']);
  // The missing-month redirect stays on the publisher; a redirect elsewhere is refused.
  await assert.rejects(collectFoodSource('gastat', { now: NOW, pause: async () => {},
    fetchFn: async () => new Response(null, { status: 302, headers: { location: 'https://example.com/apgstables' } }) }), /left its publisher/);
});

test('GASTAT preserves vertically merged header labels when reading real XLSX merges', async () => {
  const mergedRows = rows.map((row, idx) => {
    const copy = [...row];
    if (idx >= 3 && idx <= 6) {
      copy[8] = null;
      copy[9] = null;
    }
    return copy;
  });
  const bytes = await workbook(mergedRows, [
    { s: { r: 2, c: 8 }, e: { r: 6, c: 8 } },
    { s: { r: 2, c: 9 }, e: { r: 6, c: 9 } },
  ]);
  const result = await collectFoodSource('gastat', {
    now: NOW,
    pause: async () => {},
    fetchFn: async () => new Response(bytes, { headers: { 'content-type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' } }),
  });
  assert.equal(result.observations.length, 100);
});

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { collect, parseTcb, parseTcbIndex } from '../scripts/lib/food-prices-adapters/tcb.mjs';

const file = name => readFileSync(new URL(`./fixtures/food-prices/${name}`, import.meta.url), 'utf8');
const pdfIndex = file('tcb-pdf-index.html');
const fixture = JSON.parse(file('tcb.json'));
const dated = (now, offset) => new Date(now.getTime() + offset * 86400000).toISOString().slice(0, 10);
const indexRow = (date, files = '', title = 'দৈনিক খুচরা বাজার দর') => `<tr><td data-column="title">${title}</td><td data-column="files">${files}</td><td data-column="publish_date">${date}</td></tr>`;

test('TCB keeps the latest PDF-only daily row visible', () => {
  const reports = parseTcbIndex(pdfIndex);
  assert.equal(reports[0].date, '2026-12-04');
  assert.equal(reports[0].url, undefined);
  assert.equal(reports[1].date, '2026-11-29');
  assert.match(reports[1].url, /\.xlsx$/);
});

test('TCB rejects unsupported latest reports before requesting an older workbook', async () => {
  for (const index of [pdfIndex, indexRow('০৪-১২-২০২৬') + fixture.index]) {
    const requests = [];
    await assert.rejects(collect({
      now: new Date('2026-12-06T12:00:00Z'), dated,
      get: async url => { requests.push(url); return index; },
    }), /tcb latest report 2026-12-04 has no supported XLSX attachment/);
    assert.deepEqual(requests, ['https://tcb.gov.bd/pages/daily-rmps']);
  }
});

test('TCB selects by date even when the unsupported newest row is last', async () => {
  await assert.rejects(collect({
    now: new Date('2026-12-06T12:00:00Z'), dated,
    get: async () => fixture.index + indexRow('04-12-2026'),
  }), /tcb latest report 2026-12-04 has no supported XLSX attachment/);
});

test('TCB still collects workbooks and ignores future or unrelated unsupported rows', async () => {
  const reports = parseTcbIndex(fixture.index);
  const warnings = [];
  const requests = [];
  const result = await collect({
    now: new Date('2026-11-01T12:00:00Z'), dated,
    get: async (url, options) => { requests.push(url); return options?.binary ? url : indexRow('02-11-2026') + indexRow('01-11-2026', '', 'Notice') + fixture.index; },
    readWorkbook: async url => fixture.reports[reports.find(report => report.url === url).date],
    warn: message => warnings.push(message),
  });
  assert.deepEqual(result.refreshedReports, [{ date: '2026-11-01' }]);
  assert.deepEqual([...new Set(result.observations.map(row => row.date))].sort(), ['2026-10-25', '2026-11-01']);
  assert.ok(result.observations.filter(row => row.date === '2026-11-01').length > 80);
  assert.equal(result.reportUrl, reports[0].url);
  assert.deepEqual(requests, ['https://tcb.gov.bd/pages/daily-rmps', reports[0].url]);
  assert.deepEqual(warnings, []);
});

test('TCB week-ago columns match the prices that week\'s own workbook published', () => {
  const weekAgo = parseTcb(fixture.reports['2026-11-01']).filter(row => row.date === '2026-10-25');
  const published = new Map(parseTcb(fixture.reports['2026-10-25']).filter(row => row.date === '2026-10-25').map(row => [`${row.item}|${row.unit}`, row.price]));
  assert.ok(weekAgo.length > 80);
  for (const row of weekAgo) assert.equal(row.price, published.get(`${row.item}|${row.unit}`), row.item);
});

test('TCB keeps the week-ago baseline when that day was published only as a PDF', async () => {
  const { sheets } = JSON.parse(file('tcb-2026-12-06.json'));
  const xlsx = 'https://objectstorage.example/office-tcb/2026/12/latest.xlsx';
  const warnings = [];
  const result = await collect({
    now: new Date('2026-12-06T12:00:00Z'), dated,
    get: async (url, options) => options?.binary ? url : indexRow('০৬-১২-২০২৬', `<a href="${xlsx}">xlsx</a>`) + pdfIndex,
    readWorkbook: async url => { assert.equal(url, xlsx); return sheets; },
    warn: message => warnings.push(message),
  });
  assert.deepEqual(result.refreshedReports, [{ date: '2026-12-06' }]);
  const price = (date, item) => result.observations.find(row => row.date === date && row.item === item)?.price;
  assert.equal(price('2026-12-06', 'Sugar (low)'), 110);
  assert.equal(price('2026-11-29', 'Sugar (low)'), 110);
  assert.ok(result.observations.filter(row => row.date === '2026-11-29').length > 80);
  assert.deepEqual(warnings, []);
});

test('TCB reads today only and warns when the week-ago columns are not a dated low/high pair', async () => {
  const sheets = structuredClone(fixture.reports['2026-11-01']);
  for (const row of sheets[0]) if (/পূর্বের/.test(String(row[4] ?? ''))) row[4] = 'অন্য';
  assert.ok(parseTcb(sheets).every(row => row.date === '2026-11-01'));
  const warnings = [];
  const result = await collect({
    now: new Date('2026-11-01T12:00:00Z'), dated,
    get: async (url, options) => options?.binary ? url : fixture.index,
    readWorkbook: async () => sheets,
    warn: message => warnings.push(message),
  });
  assert.ok(result.observations.length > 80);
  assert.deepEqual(warnings, ['no week-ago prices dated 2026-10-25 in the 2026-11-01 report']);
});

test('TCB maps the item rows renamed in the December 2026 workbooks', () => {
  const { sheets } = JSON.parse(file('tcb-2026-12-06.json'));
  const unknown = [];
  const rows = parseTcb(sheets, name => unknown.push(name));
  assert.deepEqual(unknown, []);
  assert.equal(rows.filter(row => row.date === '2026-12-06').length, 120);
  const price = item => rows.find(row => row.date === '2026-12-06' && row.item === item)?.price;
  assert.equal(price('Rice (fine, Nazirshail) (low)'), 80);
  assert.equal(price('Rice (fine, Miniket) (high)'), 80);
  assert.equal(price('Rice (medium, Pajam) (low)'), 54);
  assert.equal(price('Rice (medium, BR-28) (high)'), 60);
  assert.equal(price('Potato (old) (low)'), 25);
  assert.equal(price('Pangas fish (high)'), 260);
  assert.equal(price('Hilsa fish (high)'), 2000);
  assert.equal(price('Chicken (Sonali) (low)'), 310);
  assert.ok(rows.every(row => row.date === '2026-12-06' || row.date === '2026-11-29'));
});

test('TCB rejects a workbook dated after its index row even when its week-ago column matches', async () => {
  const { sheets } = JSON.parse(file('tcb-2026-12-06.json'));
  const xlsx = 'https://objectstorage.example/office-tcb/2026/12/mislabelled.xlsx';
  await assert.rejects(collect({
    now: new Date('2026-12-06T12:00:00Z'), dated,
    get: async (url, options) => options?.binary ? url : indexRow('২৯-১১-২০২৬', `<a href="${xlsx}">xlsx</a>`),
    readWorkbook: async () => sheets,
    warn: () => {},
  }), /tcb report date mismatch/);
});

test('TCB drops the week-ago columns when the low and high dates disagree', () => {
  const sheets = structuredClone(fixture.reports['2026-11-01']);
  for (const row of sheets[0]) if (String(row[5] ?? '').startsWith('2026-10-25')) row[5] = '2026-10-24T00:00:00.000Z';
  assert.ok(parseTcb(sheets).every(row => row.date === '2026-11-01'));
});

test('TCB ignores a week-ago header with an impossible calendar date', () => {
  const sheets = structuredClone(fixture.reports['2026-11-01']);
  for (const row of sheets[0]) for (const column of [4, 5]) if (String(row[column] ?? '').startsWith('2026-10-25')) row[column] = '2026-02-30T00:00:00.000Z';
  assert.ok(parseTcb(sheets).every(row => row.date === '2026-11-01'));
});

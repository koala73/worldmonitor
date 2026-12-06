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
  const result = await collect({
    now: new Date('2026-11-01T12:00:00Z'), dated,
    get: async (url, options) => options?.binary ? url : indexRow('02-11-2026') + indexRow('01-11-2026', '', 'Notice') + fixture.index,
    readWorkbook: async url => fixture.reports[reports.find(report => report.url === url).date],
    warn: message => warnings.push(message),
  });
  assert.deepEqual(result.refreshedReports, [{ date: '2026-11-01' }, { date: '2026-10-25' }]);
  assert.ok(result.observations.length > 80);
  assert.equal(result.reportUrl, reports[0].url);
  assert.ok(!warnings.some(message => /unavailable|no report/.test(message)));
});

test('TCB treats an unsupported prior-week report as optional without fetching it', async () => {
  const latest = parseTcbIndex(fixture.index)[0];
  const warnings = [];
  const requests = [];
  const result = await collect({
    now: new Date('2026-11-01T12:00:00Z'), dated,
    get: async (url, options) => {
      requests.push(url);
      return options?.binary ? url : fixture.index.replaceAll('.xlsx', '.pdf').replace(latest.url.replace('.xlsx', '.pdf'), latest.url);
    },
    readWorkbook: async () => fixture.reports['2026-11-01'],
    warn: message => warnings.push(message),
  });
  assert.deepEqual(result.refreshedReports, [{ date: '2026-11-01' }]);
  assert.ok(result.observations.length > 40);
  assert.deepEqual(requests, ['https://tcb.gov.bd/pages/daily-rmps', latest.url]);
  assert.ok(warnings.some(message => /prior-week report unavailable: tcb report 2026-10-25 has no supported XLSX attachment/.test(message)));
});

test('TCB maps the item rows renamed in the December 2026 workbooks', () => {
  const { sheets } = JSON.parse(file('tcb-2026-12-06.json'));
  const unknown = [];
  const rows = parseTcb(sheets, name => unknown.push(name));
  assert.deepEqual(unknown, []);
  assert.equal(rows.length, 120);
  const price = item => rows.find(row => row.item === item)?.price;
  assert.equal(price('Rice (fine, Nazirshail) (low)'), 80);
  assert.equal(price('Rice (fine, Miniket) (high)'), 80);
  assert.equal(price('Rice (medium, Pajam) (low)'), 54);
  assert.equal(price('Rice (medium, BR-28) (high)'), 60);
  assert.equal(price('Potato (old) (low)'), 25);
  assert.equal(price('Pangas fish (high)'), 260);
  assert.equal(price('Hilsa fish (high)'), 2000);
  assert.equal(price('Chicken (Sonali) (low)'), 310);
  assert.ok(rows.every(row => row.date === '2026-12-06'));
});

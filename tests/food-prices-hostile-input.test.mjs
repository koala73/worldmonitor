// Publisher pages and files are untrusted. Each parser must stay linear on hostile markup and refuse
// sizes that would exhaust the seeder, instead of stalling past its lock (CWE-1333, CWE-407, CWE-770).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import * as XLSX from '@e965/xlsx';
import { discoverReports, giewsCountries, htmlElements, parseSniim, pdfRows } from '../scripts/lib/food-prices.mjs';
import { pdfPages, readWorkbook, selectOptions } from '../scripts/lib/food-prices-fetch.mjs';
import { ammanFormState } from '../scripts/lib/food-prices-adapters/amman.mjs';
import { parseMaga } from '../scripts/lib/food-prices-adapters/maga.mjs';
import { mitRows, parseMit } from '../scripts/lib/food-prices-adapters/mit.mjs';
import { nuxtData } from '../scripts/lib/food-prices-adapters/nabc.mjs';
import { ocpvRows, parseOcpv } from '../scripts/lib/food-prices-adapters/ocpv.mjs';
import { simaRows } from '../scripts/lib/food-prices-adapters/sima.mjs';
import { discoverStatkz } from '../scripts/lib/food-prices-adapters/statkz.mjs';
import { parseTcbIndex } from '../scripts/lib/food-prices-adapters/tcb.mjs';
import { parseUcda } from '../scripts/lib/food-prices-adapters/ucda.mjs';

const fixture = name => readFileSync(new URL(`./fixtures/food-prices/${name}`, import.meta.url), 'utf8');
const N = 40000;
const quick = (label, run) => {
  const started = performance.now();
  try { run(); } catch (error) { if (error instanceof RangeError) throw error; }
  const ms = performance.now() - started;
  assert.ok(ms < 1000, `${label} took ${Math.round(ms)} ms`);
};

test('htmlElements pairs each opener with its close and ignores unclosed markup', () => {
  assert.deepEqual(htmlElements('<tr class="a"><td>1</td><TH>2</th></tr><tr>x', ['tr']).map(([open, inner]) => [open, inner]),
    [['<tr class="a">', '<td>1</td><TH>2</th>']]);
  assert.deepEqual(htmlElements('<td>1</th><td x="y">2</td>', ['td', 'th']).map(([, inner]) => inner), ['1', '2']);
  quick('unclosed openers', () => htmlElements('<td>'.repeat(N * 4), ['td', 'th']));
  quick('unclosed attributes', () => htmlElements('<tr class="'.repeat(N), ['tr']));
});

test('page parsers stay linear on unclosed rows, cells, options, anchors and scripts', () => {
  quick('GIEWS options', () => giewsCountries('<option value="country.jsp?code=AFG">'.repeat(N)));
  quick('report anchors', () => discoverReports('<a href="https://www.da.gov.ph/x.pdf">'.repeat(N), 'da'));
  quick('SNIIM table rows', () => parseSniim('<tr><td>'.repeat(N)));
  quick('form select', () => selectOptions(`<select name="m">${'<option value="1">'.repeat(N)}`, 'm'));
  quick('select opener', () => selectOptions('<select name="m" '.repeat(N), 'm'));
  quick('NABC payload', () => nuxtData('<script id="__NUXT_DATA__">'.repeat(N), 'x'));
  quick('TCB index cell', () => parseTcbIndex(`<tr>${'<td data-column="publish_date" '.repeat(N)}`));
  quick('Amman form state', () => ammanFormState('name="__VIEWSTATE" '.repeat(N)));
  quick('MAGA block opener', () => parseMaga('<div id="precios_diarios" '.repeat(N)));
  quick('MAGA headings and cells', () => parseMaga(`<div id="precios_diarios">${'<h4><tr ><td>'.repeat(N)}</table>`));
});

test('PDF row grouping stays linear and keeps the rows it found before', () => {
  const items = Array.from({ length: 200000 }, (_, i) => ({ text: 'x', x: i % 7, y: 100000 - i * 2 }));
  for (const [name, group] of [['DA/CBSL', pdfRows], ['MIT', mitRows], ['OCPV', ocpvRows], ['SIMA', simaRows]]) {
    quick(name, () => group(items));
    assert.deepEqual(group([{ text: 'b', x: 2, y: 10 }, { text: 'a', x: 1, y: 10.4 }, { text: 'c', x: 1, y: 8 }, { text: 'd', x: 1, y: 7 }])
      .map(row => row.items.map(item => item.text).join('')), ['ab', 'cd'], name);
  }
});

test('UCDA farmgate scan does not overflow the stack on a huge text layer', () => {
  const [page] = JSON.parse(fixture('ucda.json'));
  const header = page.find(item => item.text.trim() === 'Category of coffee');
  const huge = page.concat(Array.from({ length: 300000 }, (_, i) => ({ text: '1', x: 900 + (i % 50), y: (header?.y ?? 500) - 500 - i / 1000 })));
  quick('UCDA', () => parseUcda(huge));
});

test('UCDA title search stays linear when a page repeats an incomplete title prefix', () => {
  const [page] = JSON.parse(fixture('ucda.json'));
  const decoys = Array.from({ length: N }, (_, i) => ({ text: 'WEEK’S', x: 20, y: 900 + i / 100 }));
  let rows = [];
  quick('UCDA title decoys', () => { rows = parseUcda(decoys.concat(page), '2026-10-30'); });
  // Outside quick, whose catch would otherwise hide a parse that never reached the title search.
  assert.equal(rows.length, 17);
  assert.ok(rows.some(row => row.marketType === 'farmgate') && rows.some(row => row.marketType === 'export'));
});

test('workbooks with a cell far beyond any real sheet are refused before rows are materialised', async () => {
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, { A1048576: { t: 'n', v: 1 }, '!ref': 'A1048576:A1048576' }, 's');
  const bytes = Buffer.from(XLSX.write(book, { type: 'buffer', bookType: 'xlsx', UTC: true }));
  const started = performance.now();
  await assert.rejects(readWorkbook(bytes), /sheet exceeds size limit/);
  assert.ok(performance.now() - started < 3000);
  const wide = XLSX.utils.book_new();
  const wideCol = XLSX.utils.encode_cell({ r: 0, c: 15999 });
  XLSX.utils.book_append_sheet(wide, { [wideCol]: { t: 'n', v: 1 }, '!ref': `${wideCol}:${wideCol}` }, 's');
  await assert.rejects(readWorkbook(Buffer.from(XLSX.write(wide, { type: 'buffer', bookType: 'xlsx', UTC: true }))), /sheet exceeds size limit/);
  const normal = XLSX.utils.book_new();
  // A blank row keeps its slot: the PBS parser reads rows by offset from the header.
  XLSX.utils.book_append_sheet(normal, XLSX.utils.aoa_to_sheet([['a', 1], [], ['b', 2]], { UTC: true }), 's');
  assert.deepEqual(await readWorkbook(Buffer.from(XLSX.write(normal, { type: 'buffer', bookType: 'xlsx', UTC: true }))), [[['a', 1], [], ['b', 2]]]);
  const hugeMerge = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(hugeMerge, {
    A1: { t: 's', v: 'x' },
    '!ref': 'A1:A1',
    '!merges': [{ s: { r: 0, c: 0 }, e: { r: 500_000, c: 0 } }],
  }, 's');
  await assert.rejects(readWorkbook(Buffer.from(XLSX.write(hugeMerge, { type: 'buffer', bookType: 'xlsx', UTC: true }))), /sheet exceeds size limit/);
  const { strToU8, zipSync } = await import('fflate');
  const forgedTruncated = Buffer.from(zipSync({
    '[Content_Types].xml': strToU8('<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>'),
    '_rels/.rels': strToU8('<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>'),
    'xl/workbook.xml': strToU8('<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="s" sheetId="1" r:id="rId1"/></sheets></workbook>'),
    'xl/_rels/workbook.xml.rels': strToU8('<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>'),
    'xl/worksheets/sheet1.xml': strToU8('<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><dimension ref="A1:A1"/><sheetData><row r="1"><c r="A1"><v>1</v></c></row><row r="20002"><c r="A20002"><v>2</v></c></row></sheetData></worksheet>'),
  }, { level: 6 }));
  await assert.rejects(readWorkbook(forgedTruncated), /sheet exceeds size limit/);
});

test('NABC payload references nested past any real page are refused, not a stack overflow', () => {
  // A chain of single-element arrays: each link costs one recursive frame in the reviver.
  const nodes = [['ShallowReactive', 1], { data: 2 }, ['ShallowReactive', 3], { k: 4 }];
  for (let i = 4; i < 4 + 50000; i++) nodes.push([i + 1]);
  nodes.push('end');
  const html = `<script type="application/json" id="__NUXT_DATA__">${JSON.stringify(nodes)}</script>`;
  assert.throws(() => nuxtData(html, 'k'), /nested too deeply/);
  const shallow = [['ShallowReactive', 1], { data: 2 }, ['ShallowReactive', 3], { k: 4 }, [5], [6], 'leaf'];
  assert.deepEqual(nuxtData(`<script id="__NUXT_DATA__">${JSON.stringify(shallow)}</script>`, 'k'), [['leaf']]);
});

// A one-page PDF whose content stream shows `count` separate text items.
function textPdf(count) {
  const ops = Array.from({ length: count }, (_, i) => `BT /F1 8 Tf ${10 + (i % 8) * 70} ${760 - Math.floor(i / 8) % 70 * 10} Td (x${i}) Tj ET`).join('\n');
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${Buffer.byteLength(ops)} >>\nstream\n${ops}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let body = '%PDF-1.4\n';
  const offsets = objects.map((object, i) => { const at = Buffer.byteLength(body); body += `${i + 1} 0 obj\n${object}\nendobj\n`; return at; });
  const xref = Buffer.byteLength(body);
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map(at => `${String(at).padStart(10, '0')} 00000 n \n`).join('')}`;
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(body);
}

test('PDF text extraction stops once a document exceeds the item budget', async () => {
  const pages = await pdfPages(textPdf(300), { maxItems: 1000 });
  assert.equal(pages[0].length, 300);
  assert.equal(pages[0][0].text, 'x0');
  await assert.rejects(pdfPages(textPdf(3000), { maxItems: 1000 }), /text item limit/);
});

// One OCPV region block per header: a header row, its region name above it and one price row below.
function ocpvPage(blocks) {
  const items = [
    { text: 'PRIX A LA CONSOMMATION', x: 0, y: 2e6 }, { text: 'UNITE : F CFA/KG', x: 0, y: 2e6 - 2 },
    { text: 'SPECULATIONS', x: 0, y: 2e6 - 4 }, { text: 'SEMAINE ALLANT DU 1 AU 7 JANVIER 2026', x: 0, y: 2e6 - 6 },
  ];
  for (let k = 0; k < blocks; k++) {
    const y = 1e6 - k * 100;
    items.push({ text: 'mini', x: 300, y }, { text: 'maxi', x: 320, y }, { text: 'moy', x: 340, y },
      { text: `ZONE${k}`, x: 310, y: y + 30 }, { text: 'mil', x: 10, y: y - 20 }, { text: '100', x: 340, y: y - 20 });
  }
  return items;
}

test('OCPV region blocks are matched in one pass, not one page scan per header', () => {
  assert.deepEqual(parseOcpv([ocpvPage(3)]).map(row => [row.item, row.market, row.price]),
    [['Millet', 'Zone0', 100], ['Millet', 'Zone1', 100], ['Millet', 'Zone2', 100]]);
  quick('OCPV headers', () => parseOcpv([ocpvPage(20000)]));
});

// A MIT page with `rows` market rows, each carrying all sixteen price cells.
function mitPage(rows) {
  const crops = ['Maize (Mahindi)', 'Rice (Mchele)', 'Sorghum (Mtama)', 'Bulrush Millet (Uwele)', 'Finger Millet (Ulezi)', 'Wheat Grain (Ngano)', 'Beans (Maharage)', 'Irish Potatoes (Viazi'];
  const top = 1e6;
  const items = [{ text: 'BEI ZA JUMLA MAZAO MAKUU YA CHAKULA NCHINI (TZS / KILO 100) 3 March, 2026', x: 0, y: top + 40 }];
  for (let i = 0; i < 16; i++) items.push({ text: i % 2 ? 'Max Price' : 'Min Price', x: 120 + i * 20, y: top });
  crops.forEach((label, i) => items.push({ text: label, x: 120 + i * 40, y: top + 20 }));
  for (let r = 0; r < rows; r++) {
    const y = top - 10 - r * 6;
    items.push({ text: 'Arusha', x: 10, y }, { text: `Market${r}`, x: 70, y });
    for (let i = 0; i < 16; i++) items.push({ text: '1,000', x: 120 + i * 20, y });
  }
  return items;
}

test('MIT price cells are bucketed by row once, not rescanned per market row', () => {
  const rows = parseMit(mitPage(2), '2026-03-03');
  assert.equal(rows.length, 32);
  assert.deepEqual([rows[0].market, rows[0].item, rows[0].price, rows.at(-1).market], ['Market0, Arusha', 'Maize (low)', 1000, 'Market1, Arusha']);
  quick('MIT market rows', () => parseMit(mitPage(10000), '2026-03-03'));
});

test('stat.gov.kz discovery dedupes report links in linear time', () => {
  const title = 'Price index and average prices for socially important food products in the Republic of Kazakhstan (as 2 September 2026)';
  const many = Array.from({ length: N }, (_, i) => ({ text: title, url: `https://stat.gov.kz/api/iblock/element/${i}/file/en/` }));
  const twice = [many[0], many[1], many[0]];
  assert.deepEqual(discoverStatkz('', () => twice).map(report => report.url), [many[0].url, many[1].url]);
  quick('stat.gov.kz links', () => discoverStatkz('', () => many));
});

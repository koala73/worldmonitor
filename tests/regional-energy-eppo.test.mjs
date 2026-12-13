// Thailand EPPO daily Bangkok retail price structure (#12061). Fixtures are
// the 2026-12-11 workbook's first sheet and the WordPress media search as read
// on 2026-12-13 (see tests/fixtures/regional-energy/README.md).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fetchRegionalEnergyFeed } from '../scripts/_regional-energy-source.mjs';
import feeds from '../scripts/shared/regional-energy-feeds.json' with { type: 'json' };
import {
  EPPO_HOST, EPPO_MEDIA_URL, discoverEppoWorkbook, parseEppoRows,
} from '../scripts/lib/regional-fuel-feeds.mjs';
import { regionalFuelEntries, regionalFuelHasUsableFx } from '../scripts/seed-fuel-prices.mjs';

const fixture = name => readFileSync(new URL(`./fixtures/regional-energy/${name}`, import.meta.url), 'utf8');
const json = name => JSON.parse(fixture(name));
const NOW = Date.parse('2026-12-13T12:00:00Z');
const media = json('eppo-media.json');
// SheetJS reads date cells as Date objects; the fixture stores them as { date }.
const sheetRows = (name = 'eppo-rows-2026-12-11.json') =>
  json(name).rows.map(row => row.map(v => (v && typeof v === 'object' && v.date ? new Date(v.date) : v)));
const value = (points, area) => {
  const hits = points.filter(p => p.metric === 'fuel.retail_price' && p.area === area);
  assert.equal(hits.length, 1, area);
  return hits[0];
};
const workbookUrl = 'https://www.eppo.go.th/wp-content/uploads/2026/12/pt-price-st-2026-12-11.xlsx';
async function workbook(rows) {
  const XLSX = await import('@e965/xlsx');
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet(rows, { UTC: true }), 'Oil Price Structure');
  return Buffer.from(XLSX.write(book, { type: 'buffer', bookType: 'xlsx', UTC: true }));
}

describe('Thailand EPPO Bangkok retail prices', () => {
  it('discovers the newest daily workbook and breaks same-day ties by upload time', () => {
    assert.deepEqual(discoverEppoWorkbook(media), { day: '2026-12-11', url: workbookUrl });
    const older = media.filter(m => !m.source_url.includes('2026-12-11') && !m.source_url.includes('2026-12-9'));
    assert.deepEqual(discoverEppoWorkbook(older), {
      day: '2026-12-08',
      url: 'https://www.eppo.go.th/wp-content/uploads/2026/12/pt-price-st-2026-12-8-1.xlsx',
    });
    assert.throws(() => discoverEppoWorkbook(media.map(m => ({ ...m, source_url: m.source_url.replace('www.eppo.go.th', 'evil.example') }))), /Missing EPPO price workbook/);
    assert.throws(() => discoverEppoWorkbook(media.map(m => ({ ...m, mime_type: 'application/pdf' }))), /Missing EPPO price workbook/);
    assert.throws(() => discoverEppoWorkbook('nope'), /Invalid EPPO media index/);
  });

  it('reads file names whose month is not zero-padded, as EPPO names January to September', () => {
    const xlsx = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
    const upload = (folder, name, date_gmt) => ({ date_gmt, mime_type: xlsx, source_url: `https://www.eppo.go.th/wp-content/uploads/${folder}/pt-price-st-${name}.xlsx` });
    assert.deepEqual(discoverEppoWorkbook([
      upload('2027/01', '2027-1-5', '2027-01-05T02:00:00'),
      upload('2027/01', '2027-1-4', '2027-01-04T02:00:00'),
      // A late upload of the year's last file lands in the next month's folder.
      upload('2027/01', '2026-12-31', '2027-01-02T02:00:00'),
    ]), { day: '2027-01-05', url: 'https://www.eppo.go.th/wp-content/uploads/2027/01/pt-price-st-2027-1-5.xlsx' });
    assert.deepEqual(discoverEppoWorkbook([upload('2027/01', '2026-12-31', '2027-01-02T02:00:00')]).day, '2026-12-31');
    // A backfilled older day uploaded later never displaces the newest day.
    assert.deepEqual(discoverEppoWorkbook([
      upload('2026/09', '2026-9-30', '2026-09-30T02:45:39'),
      upload('2026/10', '2026-1-30', '2026-10-01T09:41:04'),
    ]).day, '2026-09-30');
    // A bulk backfill of old days (EPPO re-uploaded January files in April) is not the daily file.
    assert.throws(() => discoverEppoWorkbook([upload('2026/04', '2026-1-30', '2026-04-09T09:41:04')]), /Missing EPPO price workbook/);
    // A file stored in a folder dated before its own name is not a real upload of that day.
    assert.throws(() => discoverEppoWorkbook([upload('2026/11', '2026-12-1', '2026-11-30T02:00:00')]), /Missing EPPO price workbook/);
  });

  it('reads the Bangkok retail price of each litre product and LPG per kilogram', () => {
    const points = parseEppoRows(sheetRows());
    assert.equal(points.length, 8);
    assert.ok(points.every(p => p.period === '2026-12-11'));
    assert.equal(value(points, 'Gasohol 95 E10; Bangkok').value, 38.19);
    assert.equal(value(points, 'Gasohol 91; Bangkok').value, 37.82);
    assert.equal(value(points, 'Gasohol 95 E20; Bangkok').value, 29.6);
    assert.equal(value(points, 'Gasohol 95 E85; Bangkok').value, 31.38);
    assert.equal(value(points, 'Premium ULG 95; Bangkok').value, 47.68);
    assert.equal(value(points, 'Diesel; Bangkok').value, 39.34);
    assert.equal(value(points, 'Diesel B20; Bangkok').value, 32.9);
    const lpg = value(points, 'LPG; Bangkok');
    assert.equal(lpg.value, 25.866753);
    assert.equal(lpg.unit, 'THB/kg');
    assert.ok(!points.some(p => p.area.startsWith('FO ')), 'fuel oil rows carry no retail price');
    const keys = points.map(p => `${p.metric}|${p.area}|${p.period}`);
    assert.equal(new Set(keys).size, keys.length, 'duplicate metric|area|period');
  });

  it('fails closed on a changed sheet, a missing date, an unknown product, or a blank retail price', () => {
    const renamed = sheetRows().map(row => row.map(v => (v === 'RETAIL ' ? 'RETAIL PRICE' : v)));
    assert.throws(() => parseEppoRows(renamed), /Changed EPPO price columns/);
    const undated = sheetRows();
    undated[2] = undated[2].map(() => null);
    assert.throws(() => parseEppoRows(undated), /Missing EPPO price date/);
    const unknown = sheetRows().map(row => row.map(v => (v === 'GASOHOL91' ? 'GASOHOL97' : v)));
    assert.throws(() => parseEppoRows(unknown), /Unknown EPPO product GASOHOL97/);
    const blank = sheetRows();
    blank[6] = blank[6].map((v, i) => (i === 13 ? null : v));
    assert.throws(() => parseEppoRows(blank), /Missing EPPO GASOHOL91 retail price/);
    assert.throws(() => parseEppoRows([]), /Unknown EPPO price sheet/);
  });

  it('reads the workbook through the regional feed and rejects a sheet dated before its upload name', async () => {
    const calls = [];
    const fetchFn = async (url, options) => {
      calls.push(url);
      assert.match(options.headers['User-Agent'], /^WorldMonitor\/1\.0/);
      assert.equal(options.redirect, 'manual');
      if (url === EPPO_MEDIA_URL) return new Response(JSON.stringify(media));
      if (url === workbookUrl) return new Response(await workbook(sheetRows()));
      throw new Error(`unexpected request ${url}`);
    };
    const feed = feeds.find(f => f.id === 'eppo');
    assert.equal(feed.countryCode, 'TH');
    assert.equal(feed.licence, 'Unconfirmed');
    const data = await fetchRegionalEnergyFeed('eppo', { fetchFn, nowMs: NOW });
    assert.deepEqual(calls, [EPPO_MEDIA_URL, workbookUrl]);
    assert.equal(data.sourceId, 'eppo');
    assert.equal(data.observedAt, '2026-12-11T00:00:00.000Z');
    assert.equal(data.observations.length, 8);
    assert.equal(data.dataUrls.at(-1), workbookUrl);

    const staleRows = sheetRows();
    staleRows[2] = staleRows[2].map(v => (v instanceof Date ? new Date('2026-12-09T00:00:00Z') : v));
    const staleFetch = async url => new Response(url === EPPO_MEDIA_URL ? JSON.stringify(media) : await workbook(staleRows));
    await assert.rejects(fetchRegionalEnergyFeed('eppo', { fetchFn: staleFetch, nowMs: NOW }), /does not match its upload day/);
    assert.equal(new URL(EPPO_MEDIA_URL).hostname, EPPO_HOST);
  });
});

describe('Thailand fuel-price panel row', () => {
  const snapshot = { sourceId: 'eppo', observations: parseEppoRows(sheetRows()) };

  it('maps Gasohol 95 E10 and diesel as the Bangkok headline prices', () => {
    const [entry] = regionalFuelEntries({ eppo: snapshot }, NOW);
    assert.equal(entry.code, 'TH');
    assert.equal(entry.name, 'Thailand');
    assert.equal(entry.currency, 'THB');
    assert.deepEqual(entry.gasoline, {
      localPrice: 38.19,
      grade: 'Gasohol 95 E10',
      source: 'eppo.go.th',
      observedAt: '2026-12-11',
    });
    assert.deepEqual(entry.diesel, {
      localPrice: 39.34,
      grade: 'Diesel',
      source: 'eppo.go.th',
      observedAt: '2026-12-11',
    });
    assert.deepEqual(regionalFuelEntries({ eppo: snapshot }, Date.parse('2027-01-02T00:00:00Z')), [], 'expires after 21 days');
  });

  it('accepts the shared THB fallback rate', () => {
    const [entry] = regionalFuelEntries({ eppo: snapshot }, NOW);
    assert.equal(regionalFuelHasUsableFx(entry, { THB: 0.03 }), true);
    assert.equal(regionalFuelHasUsableFx(entry, {}), true);
  });
});

// Japan ANRE weekly retail fuel survey (#12569). The fixture workbook is
// 261209.xlsx as published 9 Dec 2026, and the HTML is the weekly section of
// the results page as read the same day. See tests/fixtures/regional-energy/README.md.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fetchRegionalEnergyFeed, readAnreBaseline } from '../scripts/_regional-energy-source.mjs';
import feeds from '../scripts/shared/regional-energy-feeds.json' with { type: 'json' };
import { readXlsxWorkbook, xlsxSheetRows } from '../scripts/_xlsx-utils.mjs';
import {
  ANRE_FETCH_HEADERS, ANRE_HOST, ANRE_PREFECTURE_SHEET, ANRE_RESULTS_URL,
  assertAnreSurveyCurrent, discoverAnreWorkbook, parseAnrePrices,
} from '../scripts/lib/regional-fuel-feeds.mjs';
import { regionalFuelEntries, regionalFuelHasUsableFx } from '../scripts/seed-fuel-prices.mjs';

const fixture = name => readFileSync(new URL(`./fixtures/regional-energy/${name}`, import.meta.url));
const html = fixture('anre-results-2026-12-15.html').toString('utf8');
const workbookUrl = 'https://www.enecho.meti.go.jp/statistics/petroleum_and_lpgas/pl007/xlsx/261209.xlsx';
const PUBLISHED = '2026-12-09';
const SURVEY = '2026-12-07';
const NOW = Date.parse('2026-12-15T12:00:00Z');
const sheetRows = () => {
  const book = readXlsxWorkbook(fixture('anre-261209.xlsx'));
  return xlsxSheetRows(book.Sheets[ANRE_PREFECTURE_SHEET], { clipCols: 16 });
};
const value = (points, area) => {
  const hits = points.filter(p => p.metric === 'fuel.retail_price' && p.area === area);
  assert.equal(hits.length, 1, area);
  return hits[0];
};

describe('Japan ANRE weekly retail prices', () => {
  it('reads the newest detail workbook and ignores the history file and the other surveys', () => {
    assert.deepEqual(discoverAnreWorkbook(html, NOW), { day: PUBLISHED, url: workbookUrl });
    const withOlder = `<a href="/statistics/petroleum_and_lpgas/pl007/xlsx/261202.xlsx">12月2日（水）結果詳細版</a>${html}`;
    assert.deepEqual(discoverAnreWorkbook(withOlder, NOW), { day: PUBLISHED, url: workbookUrl });
    assert.throws(() => discoverAnreWorkbook(html.replace('結果詳細版', '結果概要版'), NOW), /Missing ANRE price workbook/);
    const commented = `<!-- <a href="/files/000009999.xlsx">12月15日（火）結果詳細版</a> -->${html}`;
    assert.deepEqual(discoverAnreWorkbook(commented, NOW), { day: PUBLISHED, url: workbookUrl });
    assert.throws(() => discoverAnreWorkbook(html.replace(workbookUrl.replace('https://www.enecho.meti.go.jp', ''), 'https://evil.example/files/000008123.xlsx'), NOW), /Unapproved energy download URL/);
    assert.throws(() => discoverAnreWorkbook(null, NOW), /Invalid ANRE results page/);
  });

  it('reads the dateless file links the site has used since 16 Dec 2026', () => {
    const moved = fixture('anre-results-2026-12-20.html').toString('utf8');
    const url = 'https://www.enecho.meti.go.jp/files/000008123.xlsx';
    assert.deepEqual(discoverAnreWorkbook(moved, Date.parse('2026-12-20T06:00:00Z')), { day: '2026-12-16', url });
    // The label has no year: in January a December label is last year's.
    assert.deepEqual(discoverAnreWorkbook(moved, Date.parse('2027-01-04T00:00:00Z')), { day: '2026-12-16', url });
    // 16 December has begun in Japan at 15:00 UTC on the 15th.
    assert.equal(discoverAnreWorkbook(moved, Date.parse('2026-12-15T15:00:00Z')).day, '2026-12-16');
  });

  it('publishes the newest survey for every prefecture, bureau and the national average', () => {
    const points = parseAnrePrices(sheetRows(), PUBLISHED, NOW);
    assert.equal(points.length, 280);
    assert.ok(points.every(p => p.period === SURVEY));
    assert.equal(value(points, 'High-octane; national').value, 182.7);
    assert.equal(value(points, 'Regular; national').value, 171.8);
    assert.equal(value(points, 'Diesel; national').value, 161.5);
    const store = value(points, 'Kerosene store; national');
    assert.equal(store.value, 2630);
    assert.equal(store.unit, 'JPY/18l');
    assert.equal(value(points, 'Kerosene delivery; national').value, 2822);
    assert.equal(value(points, 'Regular; Tokyo').value, 172.1);
    assert.equal(value(points, 'Regular; Hokkaido').value, 172.6);
    assert.equal(value(points, 'Diesel; Okinawa').value, 169.2);
    const keys = points.map(p => `${p.metric}|${p.area}|${p.period}`);
    assert.equal(new Set(keys).size, keys.length);
  });

  it('fails closed on a changed sheet, a stale survey, an unknown place, or a blank price', () => {
    assert.throws(() => parseAnrePrices([], PUBLISHED, NOW), /Unknown ANRE price sheet/);
    assert.throws(() => parseAnrePrices(sheetRows(), '2026-12-20', NOW), /does not match its file/);
    assert.throws(() => parseAnrePrices(sheetRows(), PUBLISHED, Date.parse('2026-12-06T00:00:00Z')), /Future ANRE survey/);
    const oneColumn = sheetRows();
    const header = oneColumn.find(row => row.some(cell => String(cell ?? '').includes('レギュラー')));
    header[header.findIndex(cell => String(cell ?? '').includes('レギュラー'))] = '';
    assert.throws(() => parseAnrePrices(oneColumn, PUBLISHED, NOW), /Changed ANRE price columns/);
    const unknown = sheetRows();
    const placeRow = unknown.findIndex(row => String(row[1] ?? '').replace(/\s/g, '') === '東京');
    unknown[placeRow] = unknown[placeRow].map((cell, index) => (index === 1 ? '架空県' : cell));
    assert.throws(() => parseAnrePrices(unknown, PUBLISHED, NOW), /Unknown ANRE area/);
    const blank = sheetRows();
    const national = blank.findIndex(row => String(row[1] ?? '').replace(/\s/g, '') === '全国');
    blank[national] = blank[national].map((cell, index) => (index === 5 ? null : cell));
    assert.throws(() => parseAnrePrices(blank, PUBLISHED, NOW), /Missing ANRE Regular price for national/);
    const repacked = sheetRows().map(row => row.map(cell => (typeof cell === 'string' ? cell.replaceAll('18', '20') : cell)));
    assert.throws(() => parseAnrePrices(repacked, PUBLISHED, NOW), /Changed ANRE Kerosene store unit/);
  });

  it('fetches the results page and the workbook with a browser User-Agent and Referer', async () => {
    const calls = [];
    const bytes = fixture('anre-261209.xlsx');
    const fetchFn = async (url, options) => {
      calls.push(url);
      assert.equal(options.headers['User-Agent'], ANRE_FETCH_HEADERS['User-Agent']);
      assert.equal(options.headers.Referer, ANRE_RESULTS_URL);
      assert.match(options.headers['User-Agent'], /Chrome\//);
      assert.equal(options.redirect, 'manual');
      if (url === ANRE_RESULTS_URL) return new Response(html);
      if (url === workbookUrl) return new Response(bytes);
      throw new Error(`unexpected request ${url}`);
    };
    const feed = feeds.find(f => f.id === 'anre');
    assert.equal(feed.countryCode, 'JP');
    assert.equal(feed.intervalMin, 1440);
    assert.equal(feed.maxContentAgeMin, 30240);
    assert.equal(feed.utcOffsetMin, 540);
    assert.match(feed.licence, /PDL1\.0/);
    const data = await fetchRegionalEnergyFeed('anre', { fetchFn, nowMs: NOW, readSnapshot: async () => null });
    assert.deepEqual(calls, [ANRE_RESULTS_URL, workbookUrl]);
    assert.equal(data.sourceId, 'anre');
    assert.equal(data.observedAt, `${SURVEY}T00:00:00.000Z`);
    assert.equal(data.observations.length, 280);
    assert.equal(data.dataUrls.at(-1), workbookUrl);
    assert.equal(new URL(ANRE_RESULTS_URL).hostname, ANRE_HOST);
  });

  it('rejects a regressing survey and a survey outside the 21 day budget, and keeps a same-day correction', async () => {
    const bytes = fixture('anre-261209.xlsx');
    const fetchFn = async url => {
      if (url === ANRE_RESULTS_URL) return new Response(html);
      if (url === workbookUrl) return new Response(bytes);
      throw new Error(`unexpected request ${url}`);
    };
    const current = { observations: parseAnrePrices(sheetRows(), PUBLISHED, NOW) };
    await assert.rejects(
      fetchRegionalEnergyFeed('anre', {
        fetchFn,
        nowMs: NOW,
        readSnapshot: async () => ({ observations: [{ period: '2026-12-14', metric: 'fuel.retail_price' }] }),
      }),
      /ANRE survey regresses/,
    );
    await assert.rejects(
      fetchRegionalEnergyFeed('anre', { fetchFn, nowMs: Date.parse('2026-12-30T00:00:00Z'), readSnapshot: async () => null }),
      /ANRE survey is outside its age limit/,
    );
    const corrected = await fetchRegionalEnergyFeed('anre', { fetchFn, nowMs: NOW, readSnapshot: async () => current });
    assert.equal(corrected.observations[0].period, SURVEY);
    assert.doesNotThrow(() => assertAnreSurveyCurrent(current.observations, current, NOW, 21));
  });

  it('reads a missing baseline strictly and does not publish when that read fails', async () => {
    const calls = [];
    assert.equal(await readAnreBaseline(async (key, options) => {
      calls.push([key, options]);
      return null;
    }), null);
    assert.deepEqual(calls, [['energy:regional:anre:v1', { strict: true }]]); // pragma: allowlist secret
    const bytes = fixture('anre-261209.xlsx');
    const fetchFn = async url => {
      if (url === ANRE_RESULTS_URL) return new Response(html);
      if (url === workbookUrl) return new Response(bytes);
      throw new Error(`unexpected request ${url}`);
    };
    await assert.rejects(
      fetchRegionalEnergyFeed('anre', {
        fetchFn,
        nowMs: NOW,
        readSnapshot: async () => { throw new Error('Redis snapshot read failed: HTTP 503'); },
      }),
      /Redis snapshot read failed/,
    );
  });
});

describe('Japan fuel-price panel row', () => {
  const snapshot = { sourceId: 'anre', observations: parseAnrePrices(sheetRows(), PUBLISHED, NOW) };

  it('maps national regular gasoline and diesel in yen per litre', () => {
    const [entry] = regionalFuelEntries({ anre: snapshot }, NOW);
    assert.equal(entry.code, 'JP');
    assert.equal(entry.name, 'Japan');
    assert.equal(entry.currency, 'JPY');
    assert.deepEqual(entry.gasoline, {
      localPrice: 171.8,
      grade: 'Regular',
      source: 'enecho.meti.go.jp',
      observedAt: SURVEY,
    });
    assert.deepEqual(entry.diesel, {
      localPrice: 161.5,
      grade: 'Diesel',
      source: 'enecho.meti.go.jp',
      observedAt: SURVEY,
    });
    assert.deepEqual(regionalFuelEntries({ anre: snapshot }, Date.parse('2026-12-29T00:00:00Z')), [], 'expires after 21 days');
  });

  it('accepts the shared JPY fallback rate', () => {
    const [entry] = regionalFuelEntries({ anre: snapshot }, NOW);
    assert.ok(regionalFuelHasUsableFx(entry, { JPY: 0.0067 }));
    assert.ok(regionalFuelHasUsableFx(entry, {}));
  });
});

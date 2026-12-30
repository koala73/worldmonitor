import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import * as XLSX from '@e965/xlsx';
import { collect, foodWorkbooks, listingSurveyMonth, newestListingUrl, parseMicWorkbook } from '../scripts/lib/food-prices-adapters/mic.mjs';
import { collectFoodSource, readWorkbook } from '../scripts/lib/food-prices-fetch.mjs';
import { mergeFoodSnapshot } from '../scripts/lib/food-prices-seed.mjs';
import { buildFoodPriceSource, FOOD_PRICE_SOURCES } from '../server/worldmonitor/economic/v1/food-prices.ts';
import fixture from './fixtures/food-prices/mic.fixture.mjs';
const NOW = new Date('2026-12-15T04:12:00Z');
const clone = rows => rows.map(row => [...row]);
const find = (rows, name) => rows.find(row => row.item === name);

const CYCLE = `<ul><li><span>2026年</span></li>
<li><a href="/stat-search/files?layout=datalist&amp;cycle=1&amp;toukei=00200571&amp;tstat=000000680001&amp;year=20260&amp;month=888&amp;result_back=1">10月</a></li>
<li><a href="/stat-search/files?layout=datalist&amp;cycle=1&amp;toukei=00200571&amp;tstat=000000680001&amp;year=20260&amp;month=999&amp;result_back=1">11月</a></li>
</ul><ul><li><span>2025年</span></li>
<li><a href="/stat-search/files?layout=datalist&amp;cycle=1&amp;toukei=00200571&amp;tstat=000000680001&amp;year=20250&amp;month=24101212&amp;result_back=1">12月</a></li></ul>`;

const article = (table, title, id, range) => `<article class="stat-dataset_list-item"><span>表番号</span><span>${table}</span><span>${title}</span>
<span>調査年月</span> 2026年11月
<a href="/stat-search/files?stat_infid=${id}">${range}</a>
<a href="/stat-search/file-download?statInfId=${id}&amp;fileKind=0">EXCEL</a>
<a href="/stat-search/file-download?statInfId=${id}&amp;fileKind=4">EXCEL 閲覧用</a></article>`;
const LISTING = [
  article(2, '主要品目の東京都区部小売価格【2025年11月～2026年11月】', '000040599002', '「1101 まぐろ」～「9183 切り花（バラ）」'),
  article(2, '主要品目の東京都区部小売価格【2025年11月～2026年11月】', '000040599001', '「1001 うるち米（単一原料米，「コシヒカリ」）」～「2183 学校給食（中学校）」'),
  article(2, '主要品目の東京都区部小売価格【2025年11月～2026年11月】', '000040599003', '「3001 民営家賃」～「4515 浄化槽清掃代」'),
  article(3, '全国統一価格品目の価格【2026年11月】', '000040599004', '全国統一価格'),
].join('');

test('MIC keeps Tokyo ward food prices and the latest ten-day price when November has no monthly row', () => {
  const staple = parseMicWorkbook([fixture.staple], 'staple');
  const fresh = parseMicWorkbook([fixture.fresh], 'fresh');
  assert.equal(staple.monthKey, '2026-11');
  assert.equal(fresh.monthKey, '2026-11');
  assert.equal(staple.observations.length, 156);
  assert.equal(fresh.observations.length, 51);
  assert.deepEqual(find(staple.observations, 'うるち米(単一原料米,｢コシヒカリ｣)'), {
    item: 'うるち米(単一原料米,｢コシヒカリ｣)', market: 'Tokyo wards', marketType: 'retail', unit: '1袋・5kg',
    currency: 'JPY', date: '2026-11-01', price: 3544, origin: '',
  });
  assert.equal(find(staple.observations, '食パン').price, 574);
  assert.equal(find(staple.observations, '食パン').unit, '1kg');
  assert.equal(find(staple.observations, '鶏卵').price, 324);
  assert.equal(find(staple.observations, '鶏卵').unit, '1パック・10個');
  assert.deepEqual(find(fresh.observations, 'キャベツ'), {
    item: 'キャベツ', market: 'Tokyo wards', marketType: 'retail', unit: '1kg',
    currency: 'JPY', date: '2026-11-01', price: 253, origin: 'ten-day mid',
  });
  assert.ok(staple.observations.every(row => row.date === '2026-11-01' && row.origin === '' && row.market === 'Tokyo wards'));
  assert.ok(fresh.observations.every(row => row.origin === 'ten-day mid'));
  assert.ok(!staple.observations.some(row => /外食|学校給食|\(配達\)/.test(row.item)));
  assert.ok(staple.observations.some(row => row.item.includes('ミネラルウォーター')));
  assert.ok(!fresh.observations.some(row => row.item.startsWith('切り花')));
});

test('MIC prefers a monthly price, falls back within the month, and skips missing cells', () => {
  const fresh = clone(fixture.fresh);
  const cabbage = fresh.find(row => row[11] === '品目').indexOf('キャベツ');
  const mid = fresh.find(row => row[9] === '2026年11月' && row[10] === '中旬');
  const early = fresh.find(row => row[9] === '2026年11月' && row[10] === '上旬');
  const monthly = early.map((cell, index) => index === 8 || index === 10 ? null : cell);
  monthly[cabbage] = 999;
  assert.equal(find(parseMicWorkbook([[...fresh, monthly]], 'fresh').observations, 'キャベツ').price, 999);
  assert.equal(find(parseMicWorkbook([[...fresh, monthly]], 'fresh').observations, 'キャベツ').origin, '');

  mid[cabbage] = '...';
  const fallen = find(parseMicWorkbook([fresh], 'fresh').observations, 'キャベツ');
  assert.equal(fallen.price, early[cabbage]);
  assert.equal(fallen.origin, 'ten-day early');

  const staple = clone(fixture.staple);
  const names = staple.find(row => row[11] === '品目');
  const bread = names.indexOf('食パン');
  const november = staple.find(row => row[9] === '2026年11月');
  november[bread] = '-';
  const skipped = parseMicWorkbook([staple], 'staple');
  assert.equal(find(skipped.observations, '食パン'), undefined);
  assert.equal(skipped.observations.length, 155);
  november[bread] = 'Y';
  assert.throws(() => parseMicWorkbook([staple], 'staple'), /price cell changed/);
});

function workbook(rows) {
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet(rows), 'B002');
  return Buffer.from(XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }));
}

test('MIC rejects a shifted or overlong price row and keeps an in-place blank', async () => {
  const names = fixture.staple.find(row => row[11] === '品目');
  const bread = names.indexOf('食パン');
  const shifted = clone(fixture.staple);
  shifted.find(row => row[9] === '2026年11月').splice(bread, 1);
  await assert.rejects(async () => parseMicWorkbook(await readWorkbook(workbook(shifted)), 'staple'), /price row width changed/);
  const overlong = clone(fixture.staple);
  overlong.find(row => row[9] === '2026年11月').push(1);
  await assert.rejects(async () => parseMicWorkbook(await readWorkbook(workbook(overlong)), 'staple'), /price row width changed/);
  const blanked = clone(fixture.staple);
  blanked.find(row => row[9] === '2026年11月')[bread] = null;
  const parsed = parseMicWorkbook(await readWorkbook(workbook(blanked)), 'staple');
  assert.equal(find(parsed.observations, '食パン'), undefined);
  assert.equal(find(parsed.observations, 'うるち米(単一原料米,｢コシヒカリ｣)').price, 3544);
  assert.equal(parsed.observations.length, 155);
});

test('MIC rejects a repeated period, a label that disagrees with the time code, and a listing for another month', async () => {
  const fresh = clone(fixture.fresh);
  const mid = fresh.find(row => row[10] === '中旬').map(cell => cell);
  const cabbage = fresh.find(row => row[11] === '品目').indexOf('キャベツ');
  mid[cabbage] = 999;
  assert.throws(() => parseMicWorkbook([[...fresh, mid]], 'fresh'), /period repeated/);
  const relabeled = clone(fixture.staple);
  relabeled.find(row => row[9] === '2026年11月')[9] = '2026年12月';
  assert.throws(() => parseMicWorkbook([relabeled], 'staple'), /time code/);
  const december = LISTING.replaceAll('調査年月</span> 2026年11月', '調査年月</span> 2026年12月');
  await assert.rejects(collect({
    now: NOW,
    get: async url => url.includes('month=999') ? december : CYCLE,
    readWorkbook: async () => [fixture.staple],
  }), /listing 2026-12 is not the cycle month/);
});

test('MIC fails closed when the staple monthly row, the food count, or the workbook identity is wrong', () => {
  const staple = clone(fixture.staple);
  const november = staple.find(row => row[9] === '2026年11月');
  november[8] = 2;
  november[10] = '中旬';
  assert.throws(() => parseMicWorkbook([staple], 'staple'), /no monthly row/);
  const priced = clone(fixture.staple);
  const prices = priced.find(row => row[9] === '2026年11月');
  for (let column = 12; column < prices.length; column++) if (typeof prices[column] === 'number') prices[column] = '-';
  assert.throws(() => parseMicWorkbook([priced], 'staple'), /staple foods: 0/);
  assert.throws(() => parseMicWorkbook([fixture.fresh], 'staple'), /does not start at 1001/);
  assert.throws(() => parseMicWorkbook([[]], 'fresh'), /table missing/);
});

test('MIC reads the newest listing month and the two Table 2 food files, without a fixed file id', () => {
  const listing = newestListingUrl(CYCLE);
  assert.equal(listing, 'https://www.e-stat.go.jp/stat-search/files?layout=datalist&cycle=1&toukei=00200571&tstat=000000680001&year=20260&month=999&result_back=1');
  assert.throws(() => newestListingUrl(CYCLE.replace('11月', '9月')), /not in order/);
  assert.throws(() => newestListingUrl('<p>no years</p>'), /no survey years/);
  const files = foodWorkbooks(LISTING);
  assert.equal(files.staple, 'https://www.e-stat.go.jp/stat-search/file-download?statInfId=000040599001&fileKind=0');
  assert.equal(files.fresh, 'https://www.e-stat.go.jp/stat-search/file-download?statInfId=000040599002&fileKind=0');
  assert.throws(() => foodWorkbooks(LISTING.replace('「1001', '「1999')), /food workbooks missing/);
  assert.throws(() => foodWorkbooks('<p>no articles</p>'), /no tables/);
});

test('MIC discovery reads the November 2026 publisher pages', () => {
  const cycle = readFileSync(new URL('./fixtures/food-prices/mic-cycle.html', import.meta.url), 'utf8');
  const listing = readFileSync(new URL('./fixtures/food-prices/mic-listing.html', import.meta.url), 'utf8');
  const url = newestListingUrl(cycle);
  assert.match(url, /[?&]month=24101211(?:&|$)/);
  assert.doesNotMatch(url, /month=24101210/);
  assert.deepEqual(listingSurveyMonth(listing), { year: 2026, month: 11 });
  const files = foodWorkbooks(listing);
  assert.equal(files.staple, 'https://www.e-stat.go.jp/stat-search/file-download?statInfId=000040533657&fileKind=0');
  assert.equal(files.fresh, 'https://www.e-stat.go.jp/stat-search/file-download?statInfId=000040533656&fileKind=0');
});

test('MIC collection follows the listing and publishes one November report', async () => {
  const requests = [];
  const ctx = {
    now: NOW,
    get: async url => { requests.push(url); return url.includes('file-download') ? 'bytes' : url.includes('month=999') ? LISTING : CYCLE; },
    readWorkbook: async () => { throw new Error('use rows'); },
  };
  ctx.readWorkbook = async () => requests.at(-1).includes('000040599001') ? [fixture.staple] : [fixture.fresh];
  const report = await collect(ctx);
  assert.deepEqual(requests, [
    'https://www.e-stat.go.jp/stat-search/files?toukei=00200571&tstat=000000680001&layout=datalist&cycle=1',
    'https://www.e-stat.go.jp/stat-search/files?layout=datalist&cycle=1&toukei=00200571&tstat=000000680001&year=20260&month=999&result_back=1',
    'https://www.e-stat.go.jp/stat-search/file-download?statInfId=000040599001&fileKind=0',
    'https://www.e-stat.go.jp/stat-search/file-download?statInfId=000040599002&fileKind=0',
  ]);
  assert.equal(report.observations.length, 207);
  assert.deepEqual(report.refreshedReports, [{ date: '2026-11-01' }]);

  const bytes = new Map();
  for (const [id, rows] of [['000040599001', fixture.staple], ['000040599002', fixture.fresh]]) {
    const book = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet(rows), 'B002');
    bytes.set(id, Buffer.from(XLSX.write(book, { type: 'buffer', bookType: 'xlsx' })));
  }
  const result = await collectFoodSource('mic', {
    now: NOW, pause: async () => {},
    fetchFn: async url => new Response(bytes.get(new URL(url).searchParams.get('statInfId')) ?? (url.includes('month=999') ? LISTING : CYCLE), {
      headers: { 'content-type': url.includes('file-download') ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' : 'text/html' },
    }),
  });
  assert.equal(result.observations.length, 207);
  const source = buildFoodPriceSource(FOOD_PRICE_SOURCES.find(source => source.id === 'mic'), mergeFoodSnapshot(undefined, result), NOW.getTime());
  assert.equal(source.country, 'Japan');
  assert.ok(source.contextOnly);
  assert.equal(source.status, 'current');
  assert.equal(source.latestReportDate, '2026-11-01');
  assert.match(source.attribution, /Government of Japan Standard Terms of Use/);
  assert.equal(source.prices.length, 207);
  assert.ok(source.prices.every(row => row.market === 'Tokyo wards' && !row.wowAvailable));
  assert.equal(source.prices.find(row => row.item === 'キャベツ').origin, 'ten-day mid');
});

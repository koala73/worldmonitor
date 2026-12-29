import { htmlElements, isoDate, plainText } from '../food-prices.mjs';
import { priceReport } from './monthly.mjs';

// MIC (Japan Statistics Bureau) Retail Price Survey, trend edition, Table 2.
// The e-Stat file id changes every month, so collection starts at the cycle index and
// follows the newest survey month. Items are columns. Fish, vegetables and fruit often
// have ten-day rows and no monthly row for the newest month.
export const CYCLE_URL = 'https://www.e-stat.go.jp/stat-search/files?toukei=00200571&tstat=000000680001&layout=datalist&cycle=1';
const ORIGIN = 'https://www.e-stat.go.jp/';
const TEN_DAY = { '上旬': 'early', '中旬': 'mid', '下旬': 'late' };
const MIN_STAPLE = 140;
const MIN_FRESH = 40;

const text = value => String(value ?? '').replace(/\s+/g, ' ').trim();
const monthKey = (year, month) => `${year}-${String(month).padStart(2, '0')}`;
// The published month code repeats the month: 2026年11月 is 2026001111. The listing query's month token is not this code.
const timeCode = (year, month) => Number(`${year}00${String(month).padStart(2, '0')}${String(month).padStart(2, '0')}`);

function anchors(html, base) {
  return htmlElements(html, ['a']).flatMap(([open, inner]) => {
    const href = /href=["']([^"'<>]+)["']/i.exec(open)?.[1];
    if (!href) return [];
    try { return [{ url: new URL(plainText(href), base).href, text: plainText(inner) }]; } catch { return []; }
  });
}

function meta(rows, label) {
  const found = rows.filter(row => text(row[7]) === label);
  if (found.length !== 1) throw new Error(`MIC ${label} row missing`);
  return text(found[0][8]);
}

function labeledRow(rows, column, label) {
  const found = rows.filter(row => text(row[column]) === label);
  if (found.length !== 1) throw new Error(`MIC ${label} row missing`);
  return found[0];
}

// Missing survey cells are not prices. Any other token is a layout change.
function priceOf(value) {
  if (value == null || value === '' || value === '-' || value === '...' || value === '…') return null;
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
  throw new Error(`MIC price cell changed: ${text(value) || 'blank'}`);
}

function periodRank(row) {
  const label = text(row[10]);
  const code = row[8] == null || row[8] === '' ? 0 : Number(row[8]);
  const rank = label === '' ? 0 : Object.keys(TEN_DAY).indexOf(label) + 1;
  if (rank === 0 && code !== 0) throw new Error('MIC monthly row has a ten-day code');
  if (rank > 0 && code !== rank) throw new Error(`MIC ten-day code disagrees with ${label}`);
  if (label !== '' && rank === 0) throw new Error(`MIC ten-day label changed: ${label}`);
  return rank;
}

function keepItem(kind, code, name) {
  if (kind === 'staple' && code >= 2100) {
    if (!/外食|学校給食|配達/.test(name)) throw new Error(`MIC staple item ${code} is outside the food range`);
    return !name;
  }
  if (kind === 'fresh' && code >= 9000) {
    if (!name.startsWith('切り花')) throw new Error(`MIC fresh item ${code} is not a cut flower`);
    return !name;
  }
  return name.length > 0;
}

/**
 * Read one Table 2 workbook. `staple` is the rice-to-school-lunch file (1001-).
 * `fresh` is the fish-to-flower file (1101-). The newest month is the report.
 * A fresh item with no monthly price uses its latest priced ten-day in that month.
 */
export function parseMicWorkbook(sheets, kind) {
  if (kind !== 'staple' && kind !== 'fresh') throw new Error('MIC workbook kind changed');
  const rows = sheets.find(sheet => sheet.some(row => text(row[8]).includes('東京都区部小売価格')));
  if (!rows) throw new Error('MIC Tokyo retail price table missing');
  if (!meta(rows, '統計名：').includes('小売物価統計調査')) throw new Error('MIC survey name changed');
  if (meta(rows, '表番号：') !== '第２表') throw new Error('MIC table number changed');
  const codes = labeledRow(rows, 11, '銘柄符号');
  const names = labeledRow(rows, 11, '品目');
  const units = labeledRow(rows, 11, '単位');
  const axis = labeledRow(rows, 9, '時間軸（月）');
  if (text(axis[10]) !== '旬別') throw new Error('MIC time axis header changed');
  const firstCode = Number(codes[12]);
  if (kind === 'staple' && firstCode !== 1001) throw new Error('MIC staple workbook does not start at 1001');
  if (kind === 'fresh' && firstCode !== 1101) throw new Error('MIC fresh workbook does not start at 1101');

  const items = [];
  for (let column = 12; column < Math.max(codes.length, names.length, units.length); column++) {
    const name = text(names[column]);
    if (!name) {
      if (text(codes[column]) || text(units[column])) throw new Error('MIC item column has no name');
      continue;
    }
    const code = Number(codes[column]);
    if (!Number.isInteger(code) || code <= 0) throw new Error(`MIC item code changed: ${name}`);
    if (text(axis[column]) !== '円') throw new Error(`MIC price unit changed for ${name}`);
    const unit = text(units[column]).replace(/^\(/, '').replace(/\)$/, '').replace(/･/g, '・');
    if (!unit) throw new Error(`MIC unit missing for ${name}`);
    if (items.some(item => item.code === code)) throw new Error(`MIC item code repeated: ${code}`);
    if (keepItem(kind, code, name)) items.push({ column, code, name, unit });
  }
  if (items.length > 250) throw new Error('MIC item list changed');
  // Width includes eating-out, school-lunch and cut-flower columns that are filtered afterwards.
  const width = Math.max(codes.length, names.length, units.length, axis.length);
  if ([codes, names, units, axis].some(row => row.length !== width) || !text(names[width - 1])) throw new Error('MIC item columns changed');

  const byMonth = new Map();
  const seenPeriod = new Set();
  for (const row of rows) {
    const match = /^(\d{4})年(\d{1,2})月$/.exec(text(row[9]));
    if (!match) continue;
    const year = Number(match[1]);
    const month = Number(match[2]);
    const key = monthKey(year, month);
    if (!isoDate(year, month, 1)) throw new Error(`MIC month changed: ${text(row[9])}`);
    if (row.length !== width) throw new Error(`MIC price row width changed: ${row.length} columns, expected ${width}`);
    if (Number(row[7]) !== timeCode(year, month)) throw new Error(`MIC time code ${row[7]} does not match ${text(row[9])}`);
    const rank = periodRank(row);
    const period = `${key}:${rank}`;
    if (seenPeriod.has(period)) throw new Error(`MIC period repeated: ${text(row[9])} ${text(row[10]) || 'monthly'}`);
    seenPeriod.add(period);
    if (!byMonth.has(key)) byMonth.set(key, []);
    byMonth.get(key).push({ rank, cells: row, year, month });
  }
  const release = [...byMonth.keys()].sort().at(-1);
  const monthRows = release ? byMonth.get(release) : [];
  if (!monthRows.length) throw new Error('MIC workbook has no survey month');
  if (kind === 'staple' && !monthRows.some(row => row.rank === 0)) throw new Error('MIC staple month has no monthly row');
  const date = isoDate(monthRows[0].year, monthRows[0].month, 1);
  const observations = [];
  for (const item of items) {
    const monthly = monthRows.find(row => row.rank === 0);
    const monthlyPrice = monthly ? priceOf(monthly.cells[item.column]) : null;
    let amount = monthlyPrice;
    let rank = monthlyPrice == null ? -1 : 0;
    if (amount == null) {
      for (const row of monthRows.filter(row => row.rank > 0).sort((a, b) => b.rank - a.rank)) {
        const tenDay = priceOf(row.cells[item.column]);
        if (tenDay == null) continue;
        amount = tenDay;
        rank = row.rank;
        break;
      }
    }
    if (amount == null) continue;
    observations.push({
      item: item.name, market: 'Tokyo wards', marketType: 'retail', unit: item.unit, currency: 'JPY',
      date, price: amount, origin: rank === 0 ? '' : `ten-day ${TEN_DAY[Object.keys(TEN_DAY)[rank - 1]]}`,
    });
  }
  const floor = kind === 'staple' ? MIN_STAPLE : MIN_FRESH;
  if (observations.length < floor) throw new Error(`MIC ${kind} foods: ${observations.length}`);
  return { monthKey: release, observations };
}

/** Newest survey month on the cycle index. Months are listed in calendar order, newest year first. */
export function newestListingUrl(html) {
  const years = [...String(html).matchAll(/<span>(\d{4})年<\/span>/g)];
  if (!years.length) throw new Error('MIC listing has no survey years');
  const block = String(html).slice(years[0].index, years[1]?.index ?? String(html).length);
  const months = anchors(block, ORIGIN).filter(link => {
    const url = new URL(link.url);
    return url.hostname === 'www.e-stat.go.jp' && url.pathname === '/stat-search/files'
      && url.searchParams.get('cycle') === '1' && url.searchParams.get('toukei') === '00200571'
      && url.searchParams.get('month') && /^\d{1,2}月$/.test(link.text);
  });
  if (!months.length || months.length > 12) throw new Error('MIC survey month list changed');
  const numbers = months.map(link => Number(link.text.replace('月', '')));
  if (numbers.some((month, index) => month < 1 || month > 12 || (index > 0 && month <= numbers[index - 1]))) {
    throw new Error('MIC survey months are not in order');
  }
  return months.at(-1).url;
}

/** Visible 調査年月 on the Table 2 listing. The month query parameter is an opaque publisher token. */
export function listingSurveyMonth(html) {
  const found = [];
  for (const article of String(html).split(/<article\b/i).slice(1)) {
    const body = plainText(article);
    if (!body.includes('東京都区部小売価格') || !/表番号\s*2(?!\d)/.test(body)) continue;
    const match = /調査年月\s*(\d{4})年(\d{1,2})月/.exec(body);
    if (!match) throw new Error('MIC listing survey month missing');
    found.push({ year: Number(match[1]), month: Number(match[2]) });
  }
  if (!found.length) throw new Error('MIC listing survey month missing');
  if (found.some(month => month.year !== found[0].year || month.month !== found[0].month)) throw new Error('MIC listing survey months disagree');
  if (!isoDate(found[0].year, found[0].month, 1)) throw new Error('MIC listing survey month changed');
  return found[0];
}

/** Table 2 Tokyo food workbooks, chosen by title. File ids are whatever the listing publishes. */
export function foodWorkbooks(html) {
  const articles = String(html).split(/<article\b/i).slice(1);
  if (!articles.length) throw new Error('MIC month listing has no tables');
  const files = {};
  for (const article of articles) {
    const body = plainText(article);
    if (!body.includes('東京都区部小売価格') || !/表番号\s*2(?!\d)/.test(body)) continue;
    const found = anchors(`<article${article}`, ORIGIN);
    const title = found.map(link => link.text).find(label => label.startsWith('「1001') || label.startsWith('「1101'));
    const downloads = found.filter(link => {
      const url = new URL(link.url);
      return url.hostname === 'www.e-stat.go.jp' && url.pathname === '/stat-search/file-download'
        && url.searchParams.get('fileKind') === '0' && /^\d+$/.test(url.searchParams.get('statInfId') ?? '');
    });
    if (!title) continue;
    if (downloads.length !== 1) throw new Error('MIC Tokyo food workbook link changed');
    const slot = title.startsWith('「1001') ? 'staple' : 'fresh';
    if (files[slot]) throw new Error('MIC Tokyo food workbook duplicated');
    files[slot] = downloads[0].url;
  }
  if (!files.staple || !files.fresh || files.staple === files.fresh) throw new Error('MIC Tokyo food workbooks missing');
  return files;
}

/** Read the newest Tokyo ward food prices from the cycle index, then the two Table 2 workbooks. */
export async function collect(ctx) {
  const cycle = await ctx.get(CYCLE_URL);
  const listingUrl = newestListingUrl(cycle);
  const years = [...String(cycle).matchAll(/<span>(\d{4})年<\/span>/g)];
  const cycleYear = Number(years[0]?.[1]);
  const listedLink = anchors(String(cycle).slice(years[0]?.index ?? 0, years[1]?.index ?? String(cycle).length), ORIGIN)
    .find(link => link.url === listingUrl);
  const cycleMonthNumber = Number(String(listedLink?.text ?? '').replace('月', ''));
  const listing = await ctx.get(listingUrl);
  const listed = listingSurveyMonth(listing);
  if (listed.year !== cycleYear || listed.month !== cycleMonthNumber) throw new Error(`MIC listing ${listed.year}-${listed.month} is not the cycle month ${cycleYear}-${cycleMonthNumber}`);
  const files = foodWorkbooks(listing);
  const staple = parseMicWorkbook(await ctx.readWorkbook(await ctx.get(files.staple, { binary: !0 })), 'staple');
  const fresh = parseMicWorkbook(await ctx.readWorkbook(await ctx.get(files.fresh, { binary: !0 })), 'fresh');
  const expected = monthKey(listed.year, listed.month);
  if (staple.monthKey !== expected || fresh.monthKey !== expected) throw new Error(`MIC workbook month ${staple.monthKey}/${fresh.monthKey} is not the listed ${expected}`);
  return priceReport([...staple.observations, ...fresh.observations], listingUrl, ctx.now);
}

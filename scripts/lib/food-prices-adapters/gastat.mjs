import { isoDate } from '../food-prices.mjs';
import { positive, priceReport } from './monthly.mjs';

// GASTAT (Saudi General Authority for Statistics) monthly average prices of goods and services. Each month is a
// separate workbook named by month (apgstables-oct2026-ar-en); a month not yet published redirects to a 404 page.
export const PAGE_URL = 'https://www.stats.gov.sa/en/w/average-prices-of-goods-and-services';
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
export const workbookUrl = (year, month) => `https://www.stats.gov.sa/documents/d/guest/apgstables-${MONTHS[month - 1]}${year}-ar-en`;
// The food section holds about 100 items; fewer means the layout or the basket changed.
const MIN_FOODS = 60;

const text = value => String(value ?? '').replace(/\s+/g, ' ').trim();
const monthIndex = value => MONTHS.indexOf(text(value).slice(0, 3).toLowerCase()) + 1;
// Labels mix case and spacing ("imported Honey (Langilies)", "Maza Indian Rice( Abu Kas)").
const itemName = value => {
  const name = text(value).replace(/\s*\(\s*/g, ' (').replace(/\s+\)/g, ')').replace(/,\s*\(/g, ' (');
  return name.charAt(0).toUpperCase() + name.slice(1);
};
const unitName = value => text(value).replace(/^(\d+(?:\.\d+)?) gm$/i, '$1 g').replace(/^1 (Bundle|Pack|Piece)$/, (_, unit) => `1 ${unit.toLowerCase()}`);

/** Read the kingdom-wide food and beverage prices of the workbook's newest month, failing on any layout change. */
export function parseGastat(sheets, { year, month }) {
  const rows = sheets.find(sheet => sheet.some(row => /Average Prices and Monthly & Annual Changes in the Kingdom/i.test(text(row[1]))));
  if (!rows) throw new Error('GASTAT average prices table missing');
  const title = rows.map(row => text(row[1])).find(cell => /Changes in the Kingdom/i.test(cell));
  const [, titleMonth, titleYear] = /Kingdom, (\w{3})\w* (\d{4})$/i.exec(title) ?? [];
  if (monthIndex(titleMonth) !== month || Number(titleYear) !== year) throw new Error(`GASTAT workbook is for ${titleMonth} ${titleYear}, not ${MONTHS[month - 1]} ${year}`);
  const years = rows.findIndex(row => text(row[8]) === 'Unit' && text(row[9]) === 'Items' && Number(row[3]) === year);
  const names = rows[years - 1] ?? [];
  // Columns: this month, last month, the same month a year earlier.
  const previousMonth = month === 1 ? [year - 1, 12] : [year, month - 1];
  if (years < 1 || monthIndex(names[3]) !== month || monthIndex(names[4]) !== previousMonth[1] || Number(rows[years][4]) !== previousMonth[0]
    || monthIndex(names[5]) !== month || Number(rows[years][5]) !== year - 1) throw new Error('GASTAT price columns format changed');
  const date = isoDate(year, month, 1);
  const start = rows.findIndex(row => text(row[9]) === 'FOOD AND BEVERAGES');
  if (start < years) throw new Error('GASTAT food section missing');
  const observations = [];
  let ended = false;
  for (const row of rows.slice(start + 1)) {
    const name = text(row[9]);
    const heading = [3, 4, 5, 8].every(column => !text(row[column]));
    // Top-level groups are upper case ("TOBACCO"); food subgroups are not ("Fish and other seafood").
    if (heading && name && name === name.toUpperCase()) {
      if (name !== 'TOBACCO') throw new Error(`GASTAT food section ends at ${name}, not TOBACCO`);
      ended = true;
      break;
    }
    if (heading) continue;
    // "-" marks a unit change this month; that item has no comparable price.
    if (text(row[3]) === '-') continue;
    if (!name || !text(row[8]) || !positive(row[3])) throw new Error(`GASTAT food row format changed: ${name || 'unnamed'}`);
    observations.push({ item: itemName(name), market: 'National average', marketType: 'retail', unit: unitName(row[8]), currency: 'SAR', date, price: Number(row[3]), origin: '' });
  }
  if (!ended) throw new Error('GASTAT food section has no TOBACCO heading after it');
  if (observations.length < MIN_FOODS) throw new Error(`GASTAT food section has ${observations.length} items`);
  return observations;
}

/** Read last month's workbook, or the month before when last month's is not out yet. */
export async function collect(ctx) {
  const now = new Date(ctx.now);
  for (const back of [1, 2]) {
    const at = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - back, 1));
    const target = { year: at.getUTCFullYear(), month: at.getUTCMonth() + 1 };
    const url = workbookUrl(target.year, target.month);
    let bytes;
    try {
      bytes = await ctx.get(url, { binary: true });
    } catch (error) {
      if (back === 2 || !/\bHTTP 404$/.test(error?.message)) throw error;
      ctx.warn(`GASTAT ${MONTHS[target.month - 1]} ${target.year} workbook not published yet; reading the month before`);
      continue;
    }
    return priceReport(parseGastat(await ctx.readWorkbook(bytes), target), url, ctx.now);
  }
}

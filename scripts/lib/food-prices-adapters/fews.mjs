import { isoDate } from '../food-prices.mjs';
import { positive, priceReport } from './monthly.mjs';

export const FEWS_COUNTRIES = { fewssd: 'SD', fewsss: 'SS', fewsye: 'YE', fewsht: 'HT' };
const URL_BASE = 'https://fdw.fews.net/api/marketpricefacts/';
const FOOD = /\b(?:rice|wheat|flour|maize|corn|sorghum|millet|bean|beans|oil|sugar|salt|cassava|groundnut|lentil|cowpea)\b/i;
const LOOKBACK_MONTHS = 3;

function selectFewsRows(payload, country, today) {
  if (!Array.isArray(payload) || payload.length > 20_000) throw new Error('FEWS NET response shape changed');
  const result = payload.flatMap(row => {
    if (row.country_code !== country || row.data_usage_policy !== 'Public' || row.collection_status !== 'Published'
      || row.collection_schedule !== 'Monthly' || !FOOD.test(row.product) || !['Retail', 'Wholesale'].includes(row.price_type)) return [];
    const date = /^\d{4}-\d{2}-\d{2}$/.test(row.period_date) ? isoDate(...row.period_date.split('-')) : '';
    // common_unit_price retains local currency and normalises local pack sizes; common_currency_price is USD.
    if (!date || date >= today || !positive(row.common_unit_price) || !['kg', 'L'].includes(row.common_unit)
      || !/^[A-Z]{3}$/.test(row.currency) || !row.market || !row.product_source || !row.source_organization) return [];
    return [{ item: row.product, market: `${row.market} (${row.source_organization})`, marketType: row.price_type.toLowerCase(),
      unit: row.common_unit === 'L' ? 'litre' : 'kg', currency: row.currency, date, price: Number(row.common_unit_price), origin: row.product_source }];
  });
  if (!result.length) return [];
  const latest = result.map(row => row.date).sort().at(-1);
  return result.filter(row => row.date === latest);
}

/** Select the latest public monthly food prices for one country, retaining local currency and market identity.
 * FEWS dates a month by its last day and posts part of it early, so a month is left out until the day after it ends. */
export function parseFews(payload, country, today) {
  const rows = selectFewsRows(payload, country, today);
  if (!rows.length) throw new Error('FEWS NET has no public monthly food prices');
  return rows;
}

/** Collect a bounded recent window of monthly prices for the configured FEWS country. The Data Warehouse answers
 * Railway's egress with HTTP 403 on every run (200 elsewhere), so requests take the shared proxy route.
 * Query one completed calendar month at a time (newest first) so high-volume countries like Yemen stay under
 * the 8 MB response cap instead of fetching three months only to discard all but the latest. */
export const fewsAdapter = country => ({ proxy: true, collect: async ctx => {
  const today = ctx.now.toISOString().slice(0, 10);
  const year = ctx.now.getUTCFullYear();
  const month = ctx.now.getUTCMonth();
  for (let offset = 1; offset <= LOOKBACK_MONTHS; offset += 1) {
    const start = new Date(Date.UTC(year, month - offset, 1)).toISOString().slice(0, 10);
    const end = new Date(Date.UTC(year, month - offset + 1, 0)).toISOString().slice(0, 10);
    const url = `${URL_BASE}?${new URLSearchParams({ country_code: country, format: 'json', start_date: start, end_date: end })}`;
    const rows = selectFewsRows(JSON.parse(await ctx.get(url)), country, today);
    if (rows.length) return priceReport(rows, url, ctx.now);
  }
  throw new Error('FEWS NET has no public monthly food prices');
} });

import { XMLParser } from 'fast-xml-parser';
import { isoDate } from '../food-prices.mjs';
import { monthDate, positive, priceReport } from './monthly.mjs';

const DATA_URL = 'https://bdm.insee.fr/series/sdmx/data/IPC-PM-2015?lastNObservations=1';
const BASKET = new Map([['000442423', 'Baguette'], ['000641429', 'Tomatoes'], ['000641367', 'Apples']]);
const parser = new XMLParser({
  removeNSPrefix: true, ignoreAttributes: false, attributeNamePrefix: '', attributesGroupName: 'attrs',
  parseAttributeValue: false, processEntities: false, isArray: name => name === 'Series' || name === 'Obs',
});

/** Read the latest published reference month for three retail prices in metropolitan France. */
export async function collect({ get, now }) {
  const xml = await get(DATA_URL);
  // IPC-PM-2015 currently contains around 300 series in 165 kB, including annual prices and fuel.
  if (xml.length > 2_000_000) throw new Error('INSEE dataflow exceeds the expected size');
  const series = parser.parse(xml, true).StructureSpecificData?.DataSet?.Series;
  if (!Array.isArray(series)) throw new Error('INSEE price dataflow missing');
  const oldest = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 3, 1)).toISOString().slice(0, 10);
  const today = now.toISOString().slice(0, 10);
  const quotes = [];
  const seen = new Set();
  for (const { attrs, Obs = [] } of series) {
    const item = BASKET.get(attrs?.IDBANK);
    if (!item || attrs.SERIE_ARRETEE === 'TRUE') continue;
    if (seen.has(item) || Obs.length > 1) throw new Error(`INSEE returned ambiguous observations for ${item}`);
    seen.add(item);
    if (attrs.FREQ !== 'M' || attrs.REF_AREA !== 'FM' || attrs.NATURE !== 'PRIX_MOYEN' || attrs.UNIT_MEASURE !== 'EUROS'
      || attrs.UNIT_MULT !== '0' || attrs.SERIE_ARRETEE !== 'FALSE'
      || attrs.TITLE_EN !== `Monthly average consumer prices in metropolitan France - ${item} (1 kg)`) {
      throw new Error(`INSEE price or unit metadata changed for ${item}`);
    }
    const obs = Obs[0]?.attrs;
    const missing = obs?.OBS_STATUS === 'O';
    if (!missing && obs?.OBS_STATUS !== 'A') continue;
    const date = monthDate(obs.TIME_PERIOD);
    if (!date || date > today) throw new Error(`INSEE invalid or future month for ${item}`);
    if (date < oldest) continue;
    if (missing) {
      if (obs.OBS_VALUE && obs.OBS_VALUE !== 'NaN') throw new Error(`INSEE missing price has a value for ${item}`);
    } else if (!/^\d+(?:\.\d+)?$/.test(obs.OBS_VALUE) || !positive(obs.OBS_VALUE)) throw new Error(`INSEE invalid price for ${item}`);
    const updated = attrs.LAST_UPDATE;
    if (updated && (isoDate(...updated.split('-')) !== updated || updated < date || updated > today)) throw new Error('INSEE invalid last-update date');
    quotes.push({ item, date, price: missing ? null : Number(obs.OBS_VALUE), updated });
  }
  // Only one explicit missing observation per basket item for the same month can replace all prices.
  const basketMissing = quotes.length === BASKET.size && quotes.every(quote => quote.price === null && quote.date === quotes[0].date);
  const reported = basketMissing ? quotes : quotes.filter(quote => quote.price !== null);
  const latest = reported.map(quote => quote.date).sort().at(-1);
  const current = reported.filter(quote => quote.date === latest);
  const report = basketMissing
    ? { observations: [], contexts: [], reportUrl: DATA_URL, refreshedReports: [{ date: latest, allPricesMissing: true }] }
    : priceReport(current.map(({ item, date, price }) => ({
      item, date, price, market: 'Metropolitan France', marketType: 'retail', unit: 'kg', currency: 'EUR', origin: '',
    })), DATA_URL, now);
  // Keep the release date in the credit. The report date still describes the month the prices measure.
  const updated = current.map(quote => quote.updated).filter(Boolean).sort().at(-1);
  if (updated || basketMissing) {
    // Name the linked release like the other monthly contexts; the publisher credit stays in `attribution`.
    const release = updated ? `${updated} release` : '';
    const title = basketMissing
      ? `Insee average retail prices: no prices for baguettes, tomatoes or apples${release ? ` (${release})` : ''}`
      : `Insee average retail prices: ${release}`;
    report.contexts.push({ country: 'France', countryCode: 'FR', referenceDate: latest, url: DATA_URL, title });
  }
  return report;
}

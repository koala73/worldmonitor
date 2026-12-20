// Batch 3 regional fuel-price feeds (#10051): QatarEnergy (QA), Zambia ERB (ZM),
// Ghana NPA (GH), Burkina Faso SONABHY (BF), Zimbabwe ZERA (ZW), Philippines DOE
// (PH), Timor-Leste ANP (TL), Colombia CREG (CO) and Uruguay URSEA (UY).
// Parsers take a provider document and return observations; discovery helpers
// turn an index page into the document URLs to read, newest first.
import {
  cleanHtml, text, blocks, rows, number, observation, publicUrl,
  validDay, ymd, EN_MONTHS, EN_MONTH_RE, addUnique, decodeTitle, csv, pad2,
} from './regional-energy-feeds.mjs';

const monthIndex = name => {
  const i = EN_MONTHS.findIndex(m => m.startsWith(name.slice(0, 3).toUpperCase()));
  if (name.length < 3 || i < 0) throw new Error(`Unknown month ${name}`);
  return i + 1;
};
const ES_MONTHS = ['ENERO', 'FEBRERO', 'MARZO', 'ABRIL', 'MAYO', 'JUNIO', 'JULIO', 'AGOSTO', 'SEPTIEMBRE', 'OCTUBRE', 'NOVIEMBRE', 'DICIEMBRE'];
const esMonthIndex = name => {
  const upper = name.toUpperCase().replace('SETIEMBRE', 'SEPTIEMBRE');
  const i = ES_MONTHS.indexOf(upper);
  if (i < 0) throw new Error(`Unknown month ${name}`);
  return i + 1;
};
// Named Latin-1 entities the CREG page uses for accented city names.
const ENTITIES = { amp: '&', quot: '"', apos: "'", nbsp: ' ', aacute: 'á', eacute: 'é', iacute: 'í', oacute: 'ó', uacute: 'ú', ntilde: 'ñ', Aacute: 'Á', Eacute: 'É', Iacute: 'Í', Oacute: 'Ó', Uacute: 'Ú', Ntilde: 'Ñ', uuml: 'ü' };
export const decodeEntities = s => String(s).replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[A-Za-z]{2,8});/g, (m, code) => {
  if (code[0] === '#') return String.fromCodePoint(Number(code[1] === 'x' ? `0${code.slice(1)}` : code.slice(1)));
  return Object.hasOwn(ENTITIES, code) ? ENTITIES[code] : m;
});
// Text runs on one line of one page, left to right.
const pageLine = (items, ref, tolerance = 2) => items.filter(i => i.page === ref.page && Math.abs(i.y - ref.y) <= tolerance).sort((a, b) => a.x - b.x);
const centre = i => i.x + i.width / 2;
const inBand = (i, x, halfWidth) => Math.abs(centre(i) - x) <= halfWidth;
const positive = (point, min, max, what) => {
  if (!(point.value >= min && point.value <= max)) throw new Error(`Implausible ${what}`);
  return point;
};

// ---- QatarEnergy: monthly fuel price history (PDF) ----

export const QATARENERGY_PDF_URL = 'https://www.qatarenergy.qa/en/Documents/Fuel%20Prices.pdf';
const QA_PRODUCTS = ['Gasoline Premium', 'Gasoline Super', 'Diesel'];

// Items come from pdfAllItems: the history table is on the second page. A
// month's price applies from its first day, so the period is that day.
export function parseQatarFuel(items) {
  if (!Array.isArray(items) || !items.length) throw new Error('Empty QatarEnergy PDF');
  const title = items.find(i => /^Fuel Price History/.test(i.text.trim()));
  if (!title) throw new Error('Unknown QatarEnergy document');
  const page = items.filter(i => i.page === title.page);
  const gasoline = page.filter(i => i.text.trim() === 'Gasoline').sort((a, b) => a.x - b.x);
  const premium = page.find(i => i.text.trim() === 'Premium'), superItem = page.find(i => i.text.trim() === 'Super'), diesel = page.find(i => i.text.trim() === 'Diesel');
  if (gasoline.length !== 2 || !premium || !superItem || !diesel || !(centre(premium) < centre(superItem) && centre(superItem) < centre(diesel))) throw new Error('Changed QatarEnergy price columns');
  const columns = [centre(gasoline[0]), centre(gasoline[1]), centre(diesel)];
  const step = columns[1] - columns[0];
  const points = new Map();
  for (const label of page) {
    const m = label.text.trim().match(/^([A-Za-z]{3,9})\.? (20\d{2})$/);
    if (!m || centre(label) >= columns[0] - step / 2) continue;
    const period = ymd(m[2], monthIndex(m[1]), 1);
    const line = pageLine(page, label).filter(i => i !== label);
    columns.forEach((x, c) => {
      // pdfjs splits "1.95" into runs; join the runs within the column band.
      const cell = line.filter(i => inBand(i, x, step / 2) && /^[\d.]+$/.test(i.text.trim())).map(i => i.text.trim()).join('');
      if (!cell) throw new Error(`Missing QatarEnergy ${QA_PRODUCTS[c]} price for ${period}`);
      addUnique(points, positive(observation('fuel.retail_price', period, cell, 'QAR/l', QA_PRODUCTS[c]), 0.5, 20, 'QatarEnergy price'));
    });
  }
  if (points.size < 3 * QA_PRODUCTS.length) throw new Error('Missing QatarEnergy price history');
  return [...points.values()];
}

// ---- Zambia ERB: monthly uniform pump price build-up (PDF) ----

const ERB_HOST = 'www.erb.org.zm';
// Category 24 is "Price build-up" (https://www.erb.org.zm/category/price-build-up/).
// A search, not the "Price build-up" category: the November 2026 release was
// posted outside that category, and the title pattern below filters the rest.
export const ERB_INDEX_URL = `https://${ERB_HOST}/wp-json/wp/v2/posts?search=${encodeURIComponent('Petroleum Pump Prices')}&orderby=date&order=desc&per_page=10&_fields=id,date,date_gmt,link,title,content`;
const ERB_TITLE = new RegExp(`^(${EN_MONTH_RE})\\s+(20\\d{2})\\s+Petroleum Pump Prices`, 'i');

// Newest first: the pump price build-up PDF of each monthly release and the
// day its prices take effect (the first of the month).
export function discoverErbBuildUps(index) {
  if (!Array.isArray(index)) throw new Error('Invalid ERB post index');
  const releases = [];
  for (const post of index) {
    const m = decodeTitle(post?.title?.rendered ?? '').match(ERB_TITLE);
    if (!m || typeof post.content?.rendered !== 'string' || typeof post.date_gmt !== 'string') continue;
    const period = ymd(m[2], monthIndex(m[1]), 1);
    const url = [...cleanHtml(post.content.rendered).matchAll(/href="(https:\/\/[^"<>\s]{1,300}\.pdf)"/gi)]
      .map(h => h[1]).find(u => /\/FuelPumpPrices\/[^/]*PUMP-PRICE-BUILD-UP\.pdf$/i.test(u) && !/WHOLESALE/i.test(u));
    if (!url) throw new Error(`Missing ERB pump price build-up for ${period}`);
    releases.push({ period, url: publicUrl(url, [ERB_HOST]), postedAt: post.date_gmt });
  }
  if (!releases.length) throw new Error('Missing ERB pump price post');
  return releases.sort((a, b) => b.period.localeCompare(a.period) || b.postedAt.localeCompare(a.postedAt));
}

const ERB_PRODUCTS = ['Petrol', 'Diesel', 'Kerosene'];
const ERB_ROWS = { 'Uniform Pump Price': 'fuel.retail_price', 'WHOLESALE PRICE TO OMC': 'fuel.wholesale_price' };

// The build-up prices every product per cubic metre; retail pumps price per
// litre, so the feed publishes ZMW per litre.
export function parseErbBuildUp(items, period) {
  if (!Array.isArray(items) || !items.length) throw new Error('Empty ERB PDF');
  validDay(period);
  // November 2026 dated the build-up heading; December 2026 printed it bare and
  // dated only "<MONTH> <YEAR> PRICE ADJUSTMENT". Every dated heading must name
  // the release month, and at least one must exist.
  const dated = new RegExp(`^(${EN_MONTH_RE}) (20\\d{2}) (?:PUMP PRICE BUILD UP|PRICE ADJUSTMENT)$`, 'i');
  const months = items.map(i => i.text.trim().match(dated)).filter(Boolean).map(m => ymd(m[2], monthIndex(m[1]), 1));
  if (!months.length || months.some(m => m !== period)) throw new Error('ERB build-up month does not match its release');
  const headers = ERB_PRODUCTS.map(p => items.find(i => i.text.trim().toUpperCase() === p.toUpperCase()));
  if (headers.some(x => !x) || headers.some((x, i) => i && centre(x) <= centre(headers[i - 1]))) throw new Error('Changed ERB build-up columns');
  if (items.filter(i => /^ZMW\/\s*M$/.test(i.text.trim())).length !== 3) throw new Error('Changed ERB build-up unit');
  const step = centre(headers[1]) - centre(headers[0]);
  const points = new Map();
  for (const label of items) {
    const metric = ERB_ROWS[label.text.trim()];
    if (!metric) continue;
    const line = pageLine(items, label).filter(i => i !== label);
    headers.forEach((header, c) => {
      const cell = line.filter(i => inBand(i, centre(header), step / 2) && i.text.trim() !== '-').map(i => i.text.trim());
      if (cell.length !== 1) throw new Error(`Changed ERB ${label.text.trim()} row`);
      const perLitre = Number((number(cell[0]) / 1000).toFixed(5));
      addUnique(points, positive(observation(metric, period, perLitre, 'ZMW/l', ERB_PRODUCTS[c]), 1, 500, 'ERB price'));
    });
  }
  if (points.size !== Object.keys(ERB_ROWS).length * ERB_PRODUCTS.length) throw new Error('Missing ERB build-up rows');
  return [...points.values()];
}

// ---- Ghana NPA: ex-pump price listing (XLSX via the industry-data documents portal) ----

const NPA_HOST = 'npa.gov.gh';
// The portal's default order is newest upload first, so the first page holds
// any new listing; the computation templates in the same category carry a
// different title.
export const NPA_DOCUMENTS_URL = `https://${NPA_HOST}/api/industry-data/documents?category=Ex-Pump+Prices&search=Ex+Pump+Prices+of+OMCs&fileType=xlsx&pageSize=20`;
const NPA_LISTING_TITLE = new RegExp(`^Ex[- ]Pump Prices of OMCs and LPGMCs as of (\\d{1,2})(?:st|nd|rd|th)? (${EN_MONTH_RE}),? (20\\d{2})`, 'i');
const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

// Re-uploads carry "revised" or "1" suffixes; the newest "as of" day wins, then the newest upload.
export function discoverNpaWorkbook(index) {
  if (!Array.isArray(index?.documents)) throw new Error('Invalid NPA documents index');
  const files = index.documents.flatMap(doc => {
    const m = typeof doc?.title === 'string' ? npaLabel(doc.title).match(NPA_LISTING_TITLE) : null;
    if (!m || doc.mimeType !== XLSX_MIME || typeof doc.fileUrl !== 'string' || typeof doc.publishedAt !== 'string') return [];
    return [{ day: ymd(m[3], monthIndex(m[2]), m[1]), url: publicUrl(new URL(doc.fileUrl, `https://${NPA_HOST}/`).href, [NPA_HOST]), uploadedAt: doc.publishedAt }];
  }).sort((a, b) => b.day.localeCompare(a.day) || b.uploadedAt.localeCompare(a.uploadedAt));
  if (!files.length) throw new Error('Missing NPA ex-pump workbook');
  return files[0];
}

// True when the portal's newest listing is older than the retail prices already
// saved: the portal that replaced the old site on 2026-12-19 lacks the October listings.
export function npaListingRegresses(day, previous) {
  return (previous?.observations ?? []).some(point => typeof point?.metric === 'string' && point.metric.startsWith('fuel.retail_price')
    && /^\d{4}-\d{2}-\d{2}$/.test(point.period ?? '') && day < point.period);
}

const npaLabel = v => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : v);
const NPA_UNITS = { 'GHS/Lt': 'GHS/l', 'GHS/Kg': 'GHS/kg' };
const NPA_SUMMARY = { Max: 'fuel.retail_price.high', Min: 'fuel.retail_price.low', Average: 'fuel.retail_price' };

// Rows of the newest "Ex-Pump Prices" sheet: one company per row, then the
// Max, Min and Average rows the NPA prints under the listing. The average is
// the headline retail price; Max and Min bound the listing.
export function parseNpaExPumpRows(sheetRows) {
  const title = sheetRows.flat().map(npaLabel).find(v => typeof v === 'string' && /^EX-PUMP PRICES OF OMCs\/LPGMCs AS OF /i.test(v));
  const d = title?.match(/AS OF (\d{1,2})(?:st|nd|rd|th)? ([A-Za-z]+),? (20\d{2})$/i);
  if (!d) throw new Error('Unknown NPA ex-pump sheet');
  const period = ymd(d[3], monthIndex(d[2]), d[1]);
  const headerAt = sheetRows.findIndex(row => npaLabel(row[1]) === 'NO.' && npaLabel(row[2]) === 'COMPANY');
  if (headerAt < 0) throw new Error('Changed NPA ex-pump header');
  // Product headers run from the third column to the first blank cell; the
  // sheet carries a stray blank cell further right.
  const headerCells = sheetRows[headerAt].slice(3).map(npaLabel);
  const end = headerCells.findIndex(h => h == null || h === '');
  const products = headerCells.slice(0, end < 0 ? headerCells.length : end).map(h => {
    const m = typeof h === 'string' && h.match(/^(.+?) \((GHS\/(?:Lt|Kg))\)$/);
    if (!m || !NPA_UNITS[m[2]]) throw new Error('Changed NPA ex-pump header');
    return { name: m[1].replace(/\s*-\s*/g, ' ').replace(/\s+/g, ' '), unit: NPA_UNITS[m[2]] };
  });
  if (products.length < 3 || !products.some(p => /^DIESEL$/i.test(p.name))) throw new Error('Changed NPA ex-pump products');
  let companies = 0;
  const points = new Map();
  for (const row of sheetRows.slice(headerAt + 1)) {
    const label = npaLabel(row[2]);
    if (typeof label !== 'string') continue;
    const summary = label.match(/^(Max|Min|Average) \(GH[Sp]\/Lt\)$/);
    if (!summary) { if (Number.isInteger(row[1])) companies++; continue; }
    products.forEach((product, c) => {
      const raw = row[c + 3];
      if (raw == null || raw === '' || raw === '-') return;
      const area = summary[1] === 'Average' ? `${titleCase(product.name)}; average of OMCs` : `${titleCase(product.name)}; across OMCs`;
      addUnique(points, positive(observation(NPA_SUMMARY[summary[1]], period, Number(number(raw).toFixed(4)), product.unit, area), 1, 200, 'NPA price'));
    });
  }
  if (companies < 20) throw new Error('NPA ex-pump listing is incomplete');
  if (!points.size || !products.every(p => points.has(`fuel.retail_price|${titleCase(p.name)}; average of OMCs|${period}`))) throw new Error('Missing NPA price summary rows');
  return [...points.values()];
}
const titleCase = s => s.split(' ').map(w => (/^[A-Z]{2,}\d*$/.test(w) && !/^RON\d*$|^LPG$|^MGO$/.test(w) ? w[0] + w.slice(1).toLowerCase() : w)).join(' ');

// ---- Ghana NPA: ex-pump price floors (data block of the industry-data page) ----

// The floors have no JSON endpoint; the page streams them as Next.js payload rows.
export const NPA_INDUSTRY_DATA_URL = `https://${NPA_HOST}/industry-data`;
// Named as in the ex-pump listing. The site labels all five "GH₵/Litre", but
// NPA's signed notices head the column "GHS/Lt or Kg" and LPG is sold by weight.
const NPA_FLOOR_PRODUCTS = {
  PMS: ['Regular Petrol RON 91', 'GHS/l'], AGO: ['Diesel', 'GHS/l'], KEROSENE: ['Kerosene', 'GHS/l'],
  'MGO-LOCAL': ['MGO Local', 'GHS/l'], LPG: ['LPG', 'GHS/kg'],
};

const findKey = (node, key) => {
  if (!node || typeof node !== 'object') return undefined;
  if (Object.hasOwn(node, key)) return node[key];
  for (const child of Object.values(node)) {
    const hit = findKey(child, key);
    if (hit !== undefined) return hit;
  }
  return undefined;
};

// The floor is the lowest price a marketer may charge for a two-week window,
// before its own margins, so it has its own metric beside the retail prices.
// `current` says whether any window covers nowMs; NPA skips some windows.
export function parseNpaPriceFloors(html, nowMs) {
  const payload = [...String(html).matchAll(/<script[^>]*>self\.__next_f\.push\((\[1,"(?:[^"\\]|\\.)*"\])\)<\/script>/g)].map(m => JSON.parse(m[1])[1]).join('');
  const row = payload.split('\n').find(line => line.includes('"priceBands":['));
  const bands = row && findKey(JSON.parse(row.replace(/^[0-9a-f]+:/, '')), 'priceBands');
  if (!Array.isArray(bands)) throw new Error('Missing NPA price floors');
  const points = new Map();
  let current = false;
  for (const band of bands) {
    const from = String(band.effectiveFrom).match(/^(\d{4}-\d{2}-\d{2})T00:00:00\.000Z$/)?.[1];
    const until = Date.parse(band.effectiveTo);
    if (!from || !validDay(from) || !(until > Date.parse(band.effectiveFrom)) || !Array.isArray(band.products) || !band.products.length) throw new Error('Changed NPA price floor window');
    // Ghana keeps UTC, so a window posted ahead starts at its own timestamp.
    if (Date.parse(band.effectiveFrom) > nowMs) continue;
    if (until >= nowMs) current = true;
    for (const product of band.products) {
      const known = Object.hasOwn(NPA_FLOOR_PRODUCTS, product.code) ? NPA_FLOOR_PRODUCTS[product.code] : null;
      if (!known) throw new Error(`Changed NPA price floor product ${product.code}`);
      if (product.unit !== 'GH₵/Litre' && !(product.code === 'LPG' && product.unit === 'GH₵/Kg')) throw new Error(`Changed NPA price floor unit ${product.unit}`);
      addUnique(points, positive(observation('fuel.price_floor', from, product.floorPrice, known[1], known[0]), 1, 200, 'NPA price floor'));
    }
    if (Object.keys(NPA_FLOOR_PRODUCTS).some(code => !band.products.some(p => p.code === code))) throw new Error(`Incomplete NPA price floor window ${from}`);
  }
  if (!points.size) throw new Error('Missing NPA price floors');
  return { points: [...points.values()], current };
}

// ---- Burkina Faso SONABHY: official retail tariffs (Strapi JSON behind a Nuxt page) ----

const SONABHY_HOST = 'www.sonabhy.bf';
export const SONABHY_PAGE_URL = `https://${SONABHY_HOST}/tarif-hydrocarbures/`;
// The Strapi CMS the page named on 2026-11-02; a page that names another host fails the run.
export const SONABHY_CMS_URL = 'https://king-prawn-app-6bsvl.ondigitalocean.app/api';
export const SONABHY_API_HOSTS = [new URL(SONABHY_CMS_URL).hostname];

// The page's Nuxt state names the CMS the site reads; read that, so the
// prices served are the ones the official page shows.
export function discoverSonabhyState(html) {
  const m = cleanHtml(String(html)).match(/<script[^<>]*\ssrc="(\/_nuxt\/static\/\d{1,12}\/tarif-hydrocarbures\/state\.js)"/);
  if (!m) throw new Error('Missing SONABHY page state');
  return publicUrl(`https://${SONABHY_HOST}${m[1]}`, [SONABHY_HOST]);
}

export function discoverSonabhyApi(stateJs) {
  const m = String(stateJs).match(/strapi:\{url:"([^"]{1,300})"\}/);
  if (!m) throw new Error('Missing SONABHY CMS address');
  const base = m[1].replace(/\\u002F/g, '/').replace(/\/+$/, '');
  return publicUrl(`${base}/tarif-consommateurs`, SONABHY_API_HOSTS);
}

const BF_QUANTITIES = { '1 litre': 'XOF/l', '12,5 Kg': 'XOF/12.5kg', '6 Kg': 'XOF/6kg', '2,75 Kg': 'XOF/2.75kg' };

// Two joint orders are published: the price structure and the retail prices.
// Only the retail order is read, at its newest order date.
export function parseSonabhyTariffs(payload) {
  const entries = Array.isArray(payload?.data) ? payload.data : null;
  if (!entries) throw new Error('Invalid SONABHY tariff payload');
  const retail = entries
    .filter(e => /prix de vente/i.test(e?.attributes?.titre ?? '') && Array.isArray(e.attributes.liste_tarif?.data))
    .sort((a, b) => validDay(b.attributes.date_arrete).localeCompare(validDay(a.attributes.date_arrete)));
  if (!retail.length) throw new Error('Missing SONABHY retail tariff order');
  const { date_arrete: period, liste_tarif } = retail[0].attributes;
  const points = new Map();
  for (const city of liste_tarif.data) {
    if (typeof city?.ville !== 'string' || !city.ville || !Array.isArray(city.produits)) throw new Error('Changed SONABHY tariff list');
    for (const product of city.produits) {
      const unit = BF_QUANTITIES[product?.quantite];
      const m = String(product?.tarif ?? '').match(/^(\d{1,3}(?:[ .]\d{3})*|\d+) F CFA$/);
      if (!unit || !m || typeof product.nom !== 'string' || !product.nom) throw new Error(`Changed SONABHY tariff for ${city.ville}`);
      addUnique(points, positive(observation('fuel.retail_price', period, m[1].replace(/[ .]/g, ''), unit, `${product.nom}; ${city.ville}`), 100, 100000, 'SONABHY tariff'));
    }
  }
  if (![...points.keys()].some(k => /^fuel\.retail_price\|Super 91; Ouagadougou\|/.test(k))) throw new Error('Missing SONABHY Ouagadougou super price');
  return [...points.values()];
}

// ---- Zimbabwe ZERA: current energy prices widget (HTML) ----

export const ZERA_HOME_URL = 'https://www.zera.co.zw/';
const ZERA_HEADINGS = { 'Petrol Blend (E20)': 'fuel.retail_price', 'Diesel (D50)': 'fuel.retail_price', LPG: 'fuel.retail_price', Electricity: 'electricity.tariff' };
const ZERA_PERIODS = [
  [/^(USD|ZWG) Per Litre$/i, cur => [`${cur}/l`, '']],
  [/^(USD|ZWG) Per Kg$/i, cur => [`${cur}/kg`, '']],
  [/^(USD|ZWG) Per (?:first 50 Units|50 first Units)$/i, cur => [`${cur}/50kWh`, 'first 50 units']],
];

// The widget prints each product once with a USD price and a ZWG price; only
// the first price table of a product carries its heading. "As Of" is day-month-year.
export function parseZeraPrices(html) {
  const source = cleanHtml(String(html));
  // ZERA's widget switched between "As Of:" and "As of:" on 2026-12-11.
  const asOf = source.match(/As Of:\s*(\d{2})-(\d{2})-(20\d{2})/i);
  if (!asOf) throw new Error('Missing ZERA price date');
  const period = ymd(asOf[3], asOf[2], asOf[1]);
  // The class attribute may be quoted or, on the minified page, bare, and other attributes may follow it.
  const tokens = [...source.matchAll(/bdt-price-table-(heading|integer-part|period)(?=[\s">])[^<>]*>([^<]{0,80})</g)]
    .map(m => ({ kind: m[1], value: text(m[2]) }));
  const points = new Map();
  let product = null, price = null;
  for (const token of tokens) {
    if (token.kind === 'heading') {
      if (!Object.hasOwn(ZERA_HEADINGS, token.value)) throw new Error(`Unknown ZERA product ${token.value}`);
      product = token.value; price = null;
    } else if (token.kind === 'integer-part') {
      if (price !== null) throw new Error('Changed ZERA price table');
      price = token.value;
    } else {
      const rule = ZERA_PERIODS.find(([re]) => re.test(token.value));
      if (!product || price === null || !rule) throw new Error(`Changed ZERA price table: ${token.value}`);
      const currency = token.value.slice(0, 3).toUpperCase();
      const [unit, detail] = rule[1](currency);
      // The USD price is the headline; the ZWG price of the same product is its own series.
      const area = [product, detail, currency === 'ZWG' ? 'in ZWG' : ''].filter(Boolean).join('; ');
      addUnique(points, positive(observation(ZERA_HEADINGS[product], period, price, unit, area), 0.01, 10000, 'ZERA price'));
      price = null;
    }
  }
  for (const heading of ['Petrol Blend (E20)', 'Diesel (D50)']) {
    if (!points.has(`fuel.retail_price|${heading}|${period}`)) throw new Error(`Missing ZERA ${heading} price`);
  }
  return [...points.values()];
}

// ---- Philippines DOE: weekly NCR liquid fuel price monitoring (PDF) ----

export const DOE_HOST = 'doe.gov.ph';
// The site's media host; every weekly PDF link on the page starts with this.
export const DOE_MEDIA_BASE = 'https://d24qbtp4vooyzi.cloudfront.net/api/media/file/';
export const DOE_MEDIA_HOST = new URL(DOE_MEDIA_BASE).hostname;
export const DOE_NCR_PAGE_URL = `https://${DOE_HOST}/data-and-prices/liquid-fuels/retail-pump-prices/ncr-pump-prices`;
const DOE_LABEL = new RegExp(`^(${EN_MONTH_RE}) (\\d{1,2}) to (?:(${EN_MONTH_RE}) )?(\\d{1,2})$`, 'i');

// The page is server-rendered React; each weekly PDF link and its label sit in
// the serialized payload. Labels carry no year, so the year is the one that
// puts the week within the past year of `nowMs` (Manila time).
export function discoverDoeNcrPdfs(html, nowMs = Date.now()) {
  const source = String(html).replace(/\\"/g, '"').replace(/\\u0026/g, '&');
  const today = new Date(nowMs + 8 * 3600000).toISOString().slice(0, 10);
  const weeks = new Map();
  for (const m of source.matchAll(/"href":"(https:\/\/[^"<>\s]{1,300}\.pdf(?:\?[^"<>\s]{0,80})?)"[^\]]{0,400}?"children":\["([^"]{1,60})"/g)) {
    const label = m[2].trim().match(DOE_LABEL);
    if (!label || !m[1].startsWith(DOE_MEDIA_BASE)) continue;
    const url = publicUrl(m[1], [DOE_MEDIA_HOST]);
    const month = monthIndex(label[1]), day = Number(label[2]);
    const year = Number(today.slice(0, 4));
    // A week start after next week cannot be this year's; it is last year's.
    let weekStart = ymd(year, month, day);
    if (weekStart > validDay(new Date(Date.parse(`${today}T00:00:00Z`) + 7 * 86400000).toISOString().slice(0, 10))) weekStart = ymd(year - 1, month, day);
    if (!weeks.has(weekStart)) weeks.set(weekStart, url);
  }
  if (!weeks.size) throw new Error('Missing DOE NCR price monitoring PDF');
  return [...weeks].sort((a, b) => b[0].localeCompare(a[0])).map(([weekStart, url]) => ({ weekStart, url }));
}

const DOE_PRODUCTS = ['RON 100', 'RON 97', 'RON 95', 'RON 91', 'DIESEL', 'DIESEL PLUS', 'KEROSENE'];

// Each city block lists every product with brand prices, the overall range and
// the common price. Only the range and common price are read. The week start
// is the period: prices hold for the monitored week.
export function parseDoeNcrPrices(items) {
  if (!Array.isArray(items) || !items.length) throw new Error('Empty DOE PDF');
  const week = items.map(i => i.text.trim().match(new RegExp(`^\\(For the week of (${EN_MONTH_RE}) (\\d{1,2}) ?- ?(?:(${EN_MONTH_RE}) )?(\\d{1,2}), (20\\d{2})\\)$`, 'i'))).find(Boolean);
  if (!week || !items.some(i => /^Price Monitoring of Liquid Fuels$/i.test(i.text.trim())) || !items.some(i => i.text.trim() === 'NCR')) throw new Error('Unknown DOE price monitoring document');
  const startMonth = monthIndex(week[1]), endMonth = week[3] ? monthIndex(week[3]) : startMonth;
  const period = ymd(Number(week[5]) - (startMonth > endMonth ? 1 : 0), startMonth, week[2]);
  const pages = [...new Set(items.map(i => i.page))].sort((a, b) => a - b);
  const points = new Map();
  const assigned = new Set();
  let cities = 0;
  for (const page of pages) {
    const onPage = items.filter(i => i.page === page);
    const range = onPage.find(i => i.text.trim() === 'OVERALL RANGE'), common = onPage.find(i => i.text.trim() === 'COMMON'), area = onPage.find(i => i.text.trim() === 'AREA'), productHeader = onPage.find(i => i.text.trim() === 'PRODUCT');
    if (!range || !common || !area || !productHeader) throw new Error('Changed DOE price monitoring layout');
    const productLines = onPage
      .filter(i => DOE_PRODUCTS.includes(i.text.trim()) && Math.abs(i.x - productHeader.x) < 25)
      .sort((a, b) => b.y - a.y);
    const cityLabels = onPage.filter(i => i.x < productHeader.x - 10 && i.y < area.y - 5 && /^[A-ZÑ][\p{L}.'-]+(?: [A-ZÑ][\p{L}.'-]+)* City$/u.test(i.text.trim()));
    // A block runs from one RON 100 line to the next.
    const blocks = [];
    for (const line of productLines) {
      if (line.text.trim() === DOE_PRODUCTS[0] || !blocks.length) blocks.push([]);
      blocks.at(-1).push(line);
    }
    for (const block of blocks) {
      if (block.length < 4) throw new Error('Changed DOE price monitoring block');
      const top = block[0].y + 6, bottom = block.at(-1).y - 6;
      const labels = cityLabels.filter(i => i.y <= top && i.y >= bottom).map(i => i.text.trim());
      const city = [...new Set(labels.filter(l => !assigned.has(l)))];
      if (city.length !== 1) throw new Error('Ambiguous DOE city block');
      assigned.add(city[0]);
      cities++;
      for (const line of block) {
        const product = line.text.trim();
        const cells = pageLine(onPage, line, 3).filter(i => i !== line && i.x > range.x - 12);
        const low = cells.find(i => Math.abs(i.x - range.x) <= 12), high = cells.find(i => i.x >= range.x + 25 && i.x <= range.x + 50);
        const commonCell = cells.find(i => i.x >= common.x - 12 && i.x <= common.x + 20);
        if (low && high) {
          addUnique(points, positive(observation('fuel.retail_price.low', period, low.text.trim(), 'PHP/l', `${titleCase(product)}; ${city[0]}`), 10, 500, 'DOE price'));
          addUnique(points, positive(observation('fuel.retail_price.high', period, high.text.trim(), 'PHP/l', `${titleCase(product)}; ${city[0]}`), 10, 500, 'DOE price'));
        } else if (low || high) throw new Error(`Changed DOE ${product} range for ${city[0]}`);
        if (commonCell && commonCell.text.trim() !== '#N/A') {
          addUnique(points, positive(observation('fuel.retail_price', period, commonCell.text.trim(), 'PHP/l', `${titleCase(product)}; ${city[0]}; common price`), 10, 500, 'DOE price'));
        }
      }
    }
  }
  if (cities < 10 || !points.size) throw new Error('DOE price monitoring is incomplete');
  return [...points.values()];
}

// ---- Timor-Leste ANP: daily fuel prices at every filling station (PDF via WP posts) ----

const ANPTL_HOST = 'www.anp.tl';
// Category 65 is "Daily Fuel Price" (https://www.anp.tl/category/daily-fuel-price/).
export const ANPTL_INDEX_URL = `https://${ANPTL_HOST}/wp-json/wp/v2/posts?categories=65&per_page=10&_fields=id,date,date_gmt,link,title`;
const ANPTL_TITLE = new RegExp(`^Daily Fuel Price\\s*[–-]\\s*(\\d{1,2})(?:\\s*-\\s*(\\d{1,2}))?\\s+(${EN_MONTH_RE})\\s+(20\\d{2})$`, 'i');

// Newest first; the Tetum edition of each post is skipped. A post names the
// days its listing covers; prices hold from the first day.
export function discoverAnpTlPosts(index) {
  if (!Array.isArray(index)) throw new Error('Invalid ANP post index');
  const posts = index.flatMap(p => {
    const m = decodeTitle(p?.title?.rendered ?? '').match(ANPTL_TITLE);
    if (!m || !Number.isSafeInteger(p.id) || p.id <= 0 || typeof p.date_gmt !== 'string' || typeof p.link !== 'string') return [];
    const link = new URL(p.link);
    if (link.hostname !== ANPTL_HOST || link.pathname.startsWith('/tl/')) return [];
    const month = monthIndex(m[3]);
    const firstDay = ymd(m[4], month, m[1]);
    if (m[2] && ymd(m[4], month, m[2]) < firstDay) throw new Error('Invalid ANP price window');
    return [{ period: firstDay, postedAt: p.date_gmt, url: publicUrl(`https://${ANPTL_HOST}/wp-json/wp/v2/posts/${p.id}?_fields=id,date,date_gmt,link,title,content`, [ANPTL_HOST]) }];
  }).sort((a, b) => b.period.localeCompare(a.period) || b.postedAt.localeCompare(a.postedAt));
  if (!posts.length) throw new Error('Missing ANP daily fuel price post');
  return posts;
}

export function discoverAnpTlPdf(post) {
  const html = post?.content?.rendered;
  if (typeof html !== 'string') throw new Error('Invalid ANP post');
  const url = cleanHtml(html).match(/href="(https:\/\/www\.anp\.tl\/wp-content\/uploads\/[^"<>\s]{1,300}\.pdf)"/i)?.[1];
  if (!url) throw new Error('Missing ANP fuel price PDF');
  return publicUrl(url, [ANPTL_HOST]);
}

const TL_PRODUCTS = ['Petrol', 'Diesel'];
const tlPrice = s => {
  const m = String(s).trim().match(/^(\d{1,2}),(\d{2})$/);
  if (!m) throw new Error('Invalid ANP station price');
  return Number(`${m[1]}.${m[2]}`);
};

// Items come from pdfAllItems. Each station row is: number, municipality,
// station name, then "$" and a price for petrol and for diesel. Stations
// without prices are listed unpriced and skipped. The feed publishes the
// lowest and highest listed price per municipality and nationally.
export function parseAnpTlStations(items, period) {
  if (!Array.isArray(items) || !items.length) throw new Error('Empty ANP PDF');
  validDay(period);
  if (!items.some(i => /^DAILY FUEL PRICES FROM ALL FUEL FILLING STATIONS/i.test(i.text.trim()))) throw new Error('Unknown ANP fuel price document');
  const header = items.find(i => i.text.trim() === 'Municipality');
  const petrol = items.find(i => i.text.trim() === 'Petrol'), diesel = items.find(i => i.text.trim() === 'Diesel');
  if (!header || !petrol || !diesel || petrol.x >= diesel.x) throw new Error('Changed ANP station columns');
  const stations = [];
  for (const no of items) {
    if (!/^\d{1,3}$/.test(no.text.trim()) || no.x >= header.x) continue;
    const line = pageLine(items, no).filter(i => i !== no);
    const dollar = line.findIndex(i => i.text.trim() === '$');
    const [municipality, ...rest] = (dollar < 0 ? line : line.slice(0, dollar)).map(i => i.text.trim());
    if (!municipality || !rest.length) throw new Error('Changed ANP station row');
    if (dollar < 0) { stations.push({ municipality, name: rest.join(' ') }); continue; }
    const prices = line.slice(dollar).map(i => i.text.trim());
    if (prices.length !== 4 || prices[0] !== '$' || prices[2] !== '$') throw new Error(`Changed ANP price cells for ${rest.join(' ')}`);
    stations.push({ municipality, name: rest.join(' '), petrol: tlPrice(prices[1]), diesel: tlPrice(prices[3]) });
  }
  const priced = stations.filter(s => s.petrol != null);
  if (stations.length < 40 || priced.length < 30) throw new Error('ANP station listing is incomplete');
  const points = new Map();
  const publish = (area, values) => {
    addUnique(points, positive(observation('fuel.retail_price.low', period, Math.min(...values), 'USD/l', area), 0.3, 10, 'ANP price'));
    addUnique(points, positive(observation('fuel.retail_price.high', period, Math.max(...values), 'USD/l', area), 0.3, 10, 'ANP price'));
  };
  for (const product of TL_PRODUCTS) {
    const key = product.toLowerCase();
    publish(`${product}; all municipalities`, priced.map(s => s[key]));
    for (const municipality of [...new Set(priced.map(s => s.municipality))]) {
      publish(`${product}; ${municipality}`, priced.filter(s => s.municipality === municipality).map(s => s[key]));
    }
  }
  return [...points.values()];
}

// ---- Colombia CREG: regulated gasoline and diesel prices by city (HTML tables) ----

export const CREG_PAGE_URL = 'https://creg.gov.co/publicaciones/15565/precios-de-combustibles-liquidos/';
const CREG_CAPTION = /^Precios vigentes a partir del (\d{1,2}) de ([a-záé]+) del? (20\d{2})/i;
const CREG_HEADER = ['No.', 'Ciudad', 'Gasolina MC ($/gal)', 'ACPM ($/gal)'];
const CREG_PRODUCTS = ['Gasolina MC', 'ACPM'];
// Pesos print with a dot for thousands ("16.331") and, if ever, a decimal comma.
const copNumber = s => {
  const m = String(s).trim().match(/^(\d{1,3}(?:\.\d{3})*)(?:,(\d+))?$/);
  if (!m) throw new Error('Invalid CREG price');
  return Number(`${m[1].replace(/\./g, '')}${m[2] ? `.${m[2]}` : ''}`);
};

// Each table is one price change, captioned with its effective day. The
// three newest tables are read so a month-on-month change is available.
export function parseCregPrices(html) {
  const source = cleanHtml(String(html));
  const tables = blocks(source, 'table').map(table => {
    const caption = blocks(table.inner, 'caption')[0];
    const m = caption && decodeEntities(text(caption.inner)).match(CREG_CAPTION);
    return m ? { period: ymd(m[3], esMonthIndex(m[2]), m[1]), inner: table.inner } : null;
  }).filter(Boolean).sort((a, b) => b.period.localeCompare(a.period)).slice(0, 3);
  if (!tables.length) throw new Error('Missing CREG price tables');
  const points = new Map();
  for (const table of tables) {
    const [header, ...data] = rows(table.inner).map(row => row.map(decodeEntities));
    if (header?.join('|') !== CREG_HEADER.join('|')) throw new Error('Changed CREG price table');
    let citiesRead = 0;
    for (const row of data) {
      if (row.length !== 4) throw new Error('Changed CREG price row');
      const city = row[1];
      if (!city) throw new Error('Changed CREG price row');
      if (/^\d+$/.test(row[0])) citiesRead++;
      CREG_PRODUCTS.forEach((product, c) => addUnique(points, positive(observation('fuel.retail_price', table.period, copNumber(row[c + 2]), 'COP/gal', `${product}; ${city}`), 1000, 100000, 'CREG price')));
    }
    if (citiesRead < 10 || !points.has(`fuel.retail_price|Gasolina MC; Bogotá|${table.period}`)) throw new Error('CREG price table is incomplete');
  }
  return [...points.values()];
}

// ---- Uruguay URSEA: maximum retail prices, PMIT and reference prices (HTML) ----

const URSEA_HOST = 'www.gub.uy';
const URSEA_BASE = `https://${URSEA_HOST}/unidad-reguladora-servicios-energia-agua`;
export const URSEA_TOPIC_URL = `${URSEA_BASE}/tematica/hidrocarburos`;

// The topic page lists items newest first. Returns, newest first, the news
// items that announce the Executive's maximum retail prices and the
// reference-price publications.
export function discoverUrseaPages(html) {
  const source = cleanHtml(String(html));
  const links = kind => [...new Set([...source.matchAll(/(?:<article about|href)="(\/unidad-reguladora-servicios-energia-agua\/comunicacion\/[^"<>\s]{1,200})"/g)].map(m => m[1]))]
    .filter(path => kind.test(path)).map(path => publicUrl(`https://${URSEA_HOST}${path}`, [URSEA_HOST]));
  const result = {
    maximum: links(/\/noticias\/ursea-determino-valor-del-pmit-poder-ejecutivo-actualizo-pvp(?:-\d+)?$/),
    reference: links(/\/publicaciones\/precios-venta-publico-referencia-para-gasolinas-gasoil-50-s(?:-\d+)?$/),
  };
  if (!result.maximum.length || !result.reference.length) throw new Error('Missing URSEA price pages');
  return result;
}

const UY_RETAIL = { 'Gasolina Súper 95': 'UYU/l', 'Gasolina Premium 97': 'UYU/l', 'Gas Oil 50S': 'UYU/l', 'Gas Oil 10S': 'UYU/l', 'Supergás (GLP)': 'UYU/kg' };
const UY_PMIT = { 'Gasolina Premium 97': 'UYU/l', 'Gasolina Super 95': 'UYU/l', Queroseno: 'UYU/l', 'Gas Oil 50s': 'UYU/l', 'Gas Oil 10s': 'UYU/l', 'GLP Envasado': 'UYU/kg' };
const uyNumber = s => number(String(s).replace(/^\$\s*/, ''), true);
const uyEffectiveDay = (source, what) => {
  const m = text(source).match(/a partir de las 00:00 (?:horas |h )?del (\d{1,2})\.?[º°]? de ([a-záé]+) de (20\d{2})/i);
  if (!m) throw new Error(`Missing URSEA ${what} effective date`);
  return ymd(m[3], esMonthIndex(m[2]), m[1]);
};

// The news item lists the Executive's maximum pump prices and tabulates the
// PMIT, the maximum wholesale price to service stations, both effective the
// same day.
export function parseUrseaMaximumPrices(html) {
  const source = cleanHtml(String(html));
  const main = blocks(source, 'main')[0]?.inner ?? source;
  const period = uyEffectiveDay(main, 'maximum price');
  const points = new Map();
  for (const item of blocks(main, 'li').map(li => text(li.inner))) {
    const m = item.match(/^(.{3,40}?):\s*\$\s*(\d{1,3},\d{2})$/);
    if (!m || !Object.hasOwn(UY_RETAIL, m[1])) continue;
    addUnique(points, positive(observation('fuel.retail_price', period, uyNumber(m[2]), UY_RETAIL[m[1]], m[1]), 5, 500, 'URSEA price'));
  }
  for (const table of blocks(main, 'table')) {
    const data = rows(table.inner);
    if (!/^PMIT/.test(data[0]?.[1] ?? '')) continue;
    for (const row of data.slice(1)) {
      if (row.length !== 2 || !Object.hasOwn(UY_PMIT, row[0])) continue;
      addUnique(points, positive(observation('fuel.wholesale_price', period, uyNumber(row[1]), UY_PMIT[row[0]], `${row[0]}; PMIT`), 5, 500, 'URSEA price'));
    }
  }
  for (const product of ['Gasolina Súper 95', 'Gas Oil 50S']) {
    if (!points.has(`fuel.retail_price|${product}|${period}`)) throw new Error(`Missing URSEA ${product} maximum price`);
  }
  return [...points.values()];
}

const UY_REFERENCE_COLUMNS = { 'Super 95($/l)': 'Gasolina Súper 95', 'Premium 97 ($/l)': 'Gasolina Premium 97', 'Gasoil 50-S ($/l)': 'Gas Oil 50S' };

// The publication tabulates the reference retail price built from the newest
// import parity price (PPI), for the month the table names.
export function parseUrseaReferencePrices(html) {
  const source = cleanHtml(String(html));
  const table = blocks(source, 'table').map(t => rows(t.inner)).find(data => /^Precios vigentes per[ií]odo /i.test(data[0]?.[0] ?? ''));
  if (!table) throw new Error('Missing URSEA reference price table');
  const m = table[0][0].match(/^Precios vigentes per[ií]odo (\d{1,2})\/(\d{1,2}) al \d{1,2}\/\d{1,2} del (20\d{2})$/i);
  if (!m) throw new Error('Changed URSEA reference price period');
  const period = ymd(m[3], m[2], m[1]);
  const products = table[0].slice(1).map(h => UY_REFERENCE_COLUMNS[h.replace(/\s+/g, ' ')]);
  if (products.length !== 3 || products.some(p => !p)) throw new Error('Changed URSEA reference price columns');
  const parity = table.filter(row => /^PPI \d{1,2} /i.test(row[0] ?? '')).at(-1);
  const reference = table.find(row => /^Precio de venta al p[uú]blico \(de referencia\)$/i.test(row[0] ?? ''));
  if (!parity || !reference || parity.length !== 4 || reference.length !== 4) throw new Error('Changed URSEA reference price rows');
  const points = new Map();
  products.forEach((product, c) => {
    addUnique(points, positive(observation('fuel.import_parity_price', period, uyNumber(parity[c + 1]), 'UYU/l', `${product}; PPI, before taxes`), 5, 500, 'URSEA price'));
    addUnique(points, positive(observation('fuel.reference_price', period, uyNumber(reference[c + 1]), 'UYU/l', product), 5, 500, 'URSEA price'));
  });
  return [...points.values()];
}


// ---- Western Australia FuelWatch: daily station retail prices (CSV, #10838) ----
// The CC BY 4.0 "FuelWatch Historic Fuel Prices" dataset (data.wa.gov.au) is one
// CSV per month, rewritten each night with the previous day's station prices.
// The FuelWatch RSS feed is not used: it is marked "All Rights Reserved".

export const FUELWATCH_HOST = 'warsydprdstafuelwatch.blob.core.windows.net';
const FUELWATCH_UTC_OFFSET_MS = 8 * 3600000;
/** This month's file in Perth time, then last month's (a new file appears only after its first day). */
export function fuelWatchCsvUrls(nowMs = Date.now()) {
  const perth = new Date(nowMs + FUELWATCH_UTC_OFFSET_MS);
  const months = [[perth.getUTCFullYear(), perth.getUTCMonth()], [perth.getUTCFullYear(), perth.getUTCMonth() - 1]];
  return months.map(([y, m]) => {
    const first = new Date(Date.UTC(y, m, 1));
    return `https://${FUELWATCH_HOST}/historical-reports/FuelWatchRetail-${pad2(first.getUTCMonth() + 1)}-${first.getUTCFullYear()}.csv`;
  });
}

const FUELWATCH_PRODUCTS = ['ULP', 'PULP', '98 RON', 'Diesel'];
const FUELWATCH_HEADLINE = ['ULP', 'Diesel'];
const FUELWATCH_COLUMNS = ['PUBLISH_DATE', 'TRADING_NAME', 'PRODUCT_DESCRIPTION', 'PRODUCT_PRICE', 'ADDRESS', 'LOCATION'];
const FUELWATCH_MAX_UNREADABLE = 0.05;
const median = values => {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return +(sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2).toFixed(4);
};

// Prices are cents per litre. Each station appears once per product per day; the
// feed publishes the median of stations on the newest day the file holds.
export function parseFuelWatchPrices(source, nowMs = Date.now(), { minStations = 400 } = {}) {
  const { header, records, ragged } = csv(String(source), ',', { skipRagged: true });
  if (FUELWATCH_COLUMNS.some(c => !header.includes(c))) throw new Error('Changed FuelWatch price columns');
  const today = new Date(nowMs + FUELWATCH_UTC_OFFSET_MS).toISOString().slice(0, 10);
  const days = new Map();
  let considered = ragged, unreadable = ragged;
  for (const r of records) {
    if (!FUELWATCH_PRODUCTS.includes(r.PRODUCT_DESCRIPTION)) continue;
    considered++;
    const d = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(r.PUBLISH_DATE);
    const price = /^\d+(?:\.\d+)?$/.test(r.PRODUCT_PRICE) ? Number(r.PRODUCT_PRICE) : NaN;
    let day = null;
    try { day = d && ymd(d[3], d[2], d[1]); } catch { day = null; }
    if (!day || !(price > 0)) { unreadable++; continue; }
    if (day > today) continue;
    if (!days.has(day)) days.set(day, new Map());
    days.get(day).set(`${r.PRODUCT_DESCRIPTION}|${r.TRADING_NAME}|${r.ADDRESS}|${r.LOCATION}`, { product: r.PRODUCT_DESCRIPTION, price });
  }
  if (!considered || unreadable / considered > FUELWATCH_MAX_UNREADABLE) throw new Error('Unreadable FuelWatch rows');
  // The newest day whose ULP and diesel samples are complete, so a partly
  // written last day falls back to the day before it.
  const complete = day => FUELWATCH_HEADLINE.every(product =>
    [...days.get(day).values()].filter(s => s.product === product).length >= minStations);
  const period = [...days.keys()].sort().reverse().find(complete);
  if (!period) throw new Error('FuelWatch station sample is incomplete');
  const stations = [...days.get(period).values()];
  const points = new Map();
  for (const product of FUELWATCH_PRODUCTS) {
    const prices = stations.filter(s => s.product === product).map(s => s.price / 100);
    if (prices.length < minStations) continue;
    addUnique(points, positive(observation('fuel.retail_price', period, median(prices), 'AUD/l', `${product}; median of stations`), 0.5, 10, 'FuelWatch price'));
  }
  return [...points.values()];
}

// ---- Argentina Secretaría de Energía: declared pump prices per station (CSV, #11154) ----

const SEARG_HOST = 'datos.energia.gob.ar';
export const SEARG_CSV_URL = `https://${SEARG_HOST}/dataset/1c181390-5045-475e-94dc-410429be4b17/resource/80ac25de-a44a-4445-9215-090cf55cfda5/download/precios-en-surtidor-resolucin-3142016.csv`;
// CNG (idproducto 6) is priced per cubic metre and is left out.
const SEARG_PRODUCTS = new Map([
  ['2', 'Nafta (súper) entre 92 y 95 Ron'],
  ['3', 'Nafta (premium) de más de 95 Ron'],
  ['19', 'Gas Oil Grado 2'],
  ['21', 'Gas Oil Grado 3'],
]);
const SEARG_HEADLINE = ['2', '19'];
const SEARG_COLUMNS = ['idempresa', 'idproducto', 'producto', 'idtipohorario', 'tipohorario', 'precio', 'fecha_vigencia'];
const SEARG_DAYTIME = ['2', 'Diurno'];
const SEARG_WINDOW_MS = 30 * 86400000;
const SEARG_MAX_UNREADABLE = 0.05;
// Argentina has no daylight saving time.
const SEARG_OFFSET = '-03:00';

const seargMedian = values => {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return +(sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2).toFixed(2);
};

// Each row is a station's latest declaration for one product and tariff, so
// abandoned stations keep rows from years back. The national figure is the
// median daytime price over stations that declared within 30 days of the
// newest declaration, dated by that declaration's day in Argentina.
export function parseSeArgentinaPrices(source, nowMs = Date.now(), { minStations = 200 } = {}) {
  // Free-text address and company cells make a stray ragged row plausible in an
  // export this size; those rows count as unreadable instead of failing the file.
  const { header, records, ragged } = csv(String(source), ',', { skipRagged: true });
  if (SEARG_COLUMNS.some(c => !header.includes(c))) throw new Error('Changed Secretaría de Energía price columns');
  const latest = new Map();
  let considered = ragged, unreadable = ragged;
  for (const r of records) {
    const product = SEARG_PRODUCTS.get(r.idproducto);
    if (!product) continue;
    if (r.producto !== product) throw new Error(`Changed Secretaría de Energía product ${r.idproducto}`);
    const daytime = r.idtipohorario === SEARG_DAYTIME[0];
    if (daytime !== (r.tipohorario === SEARG_DAYTIME[1])) throw new Error('Changed Secretaría de Energía tariff codes');
    if (!daytime) continue;
    considered++;
    const when = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}(?::\d{2})?)$/.exec(r.fecha_vigencia);
    const ms = when ? Date.parse(`${when[1]}T${when[2]}${SEARG_OFFSET}`) : NaN;
    const price = r.precio === '' ? NaN : Number(r.precio);
    if (!Number.isFinite(ms) || !(price > 0)) { unreadable++; continue; }
    if (ms > nowMs) continue;
    const key = `${r.idproducto}|${r.idempresa}`;
    if (!latest.has(key) || latest.get(key).ms < ms) latest.set(key, { product: r.idproducto, ms, price });
  }
  if (!considered || unreadable / considered > SEARG_MAX_UNREADABLE) throw new Error('Unreadable Secretaría de Energía rows');
  const declarations = [...latest.values()];
  const newest = Math.max(...declarations.map(d => d.ms));
  if (!Number.isFinite(newest)) throw new Error('Secretaría de Energía station sample is incomplete');
  const period = validDay(new Date(newest - 3 * 3600000).toISOString().slice(0, 10));
  const points = new Map();
  for (const [id, product] of SEARG_PRODUCTS) {
    const prices = declarations.filter(d => d.product === id && d.ms >= newest - SEARG_WINDOW_MS).map(d => d.price);
    if (prices.length < minStations) {
      if (SEARG_HEADLINE.includes(id)) throw new Error('Secretaría de Energía station sample is incomplete');
      continue;
    }
    addUnique(points, positive(observation('fuel.retail_price', period, seargMedian(prices), 'ARS/l', `${product}; median of stations`), 1, 1e7, 'Secretaría de Energía price'));
  }
  return [...points.values()];
}

// ---- Taiwan MOEA Energy Administration oil111: county pump and LPG surveys (#10113) ----
// The oil111 site's open-data declaration (/oil111/opendataannouncement) licenses
// its data free of charge, non-exclusively and irrevocably, with attribution.
// Each county row splits its survey into plain (A), offshore (B) and mountain (C)
// stations; a group's mean is weighted by its surveyed-station count.

export const OIL111_HOST = 'www2.moeaea.gov.tw';
export const OIL111_REQUESTS = [
  { product: 'Unleaded 92', path: 'Gasoline', oil: '01', unit: 'week', title: '各縣市92無鉛汽油週均價' },
  { product: 'Unleaded 95', path: 'Gasoline', oil: '02', unit: 'week', title: '各縣市95無鉛汽油週均價' },
  { product: 'Unleaded 98', path: 'Gasoline', oil: '03', unit: 'week', title: '各縣市98無鉛汽油週均價' },
  { product: 'Super diesel', path: 'Gasoline', oil: '04', unit: 'week', title: '各縣市超級柴油週均價' },
  { product: 'LPG 20 kg cylinder', path: 'LPG', oil: '05', unit: 'month' },
].map(r => ({ ...r, url: `https://${OIL111_HOST}/oil111/${r.path}/CountyCityAvg/load`, form: `unit=${r.unit}&oil=${r.oil}&start=lastone` }));
const OIL111_COUNTIES = {
  臺北市: 'Taipei City', 基隆市: 'Keelung City', 新北市: 'New Taipei City', 宜蘭縣: 'Yilan County',
  新竹市: 'Hsinchu City', 新竹縣: 'Hsinchu County', 桃園市: 'Taoyuan City', 苗栗縣: 'Miaoli County',
  臺中市: 'Taichung City', 彰化縣: 'Changhua County', 南投縣: 'Nantou County', 嘉義市: 'Chiayi City',
  嘉義縣: 'Chiayi County', 雲林縣: 'Yunlin County', 臺南市: 'Tainan City', 高雄市: 'Kaohsiung City',
  澎湖縣: 'Penghu County', 屏東縣: 'Pingtung County', 臺東縣: 'Taitung County', 花蓮縣: 'Hualien County',
  金門縣: 'Kinmen County', 連江縣: 'Lienchiang County',
};
const OIL111_MIN_COUNTIES = 15;
const OIL111_GROUPS = ['A', 'B', 'C'];

// Mean of the groups with surveyed stations, weighted by their station counts.
// Every count is present; only an explicit zero marks a group without stations.
function oil111Mean(row, countKey, [min, max]) {
  let total = 0, count = 0;
  for (const g of OIL111_GROUPS) {
    const n = row[`${g}${countKey}`], price = row[`${g}avg`];
    if (!Number.isInteger(n) || n < 0) throw new Error('Changed oil111 survey groups');
    if (n === 0) continue;
    if (!Number.isFinite(price)) throw new Error('Changed oil111 survey groups');
    if (price < min || price > max) throw new Error('Implausible oil111 price');
    total += price * n;
    count += n;
  }
  return count ? +(total / count).toFixed(2) : null;
}

/** One survey response as a national mean and one mean per county, in TWD/l or TWD per 20 kg cylinder. */
export function parseOil111Survey(payload, request, nowMs = Date.now()) {
  const data = payload?.data;
  const rows = data?.[request.path === 'LPG' ? 'dataarray' : 'gasoline'];
  if (payload?.res !== '01' || !Array.isArray(rows) || (request.title && data.title !== request.title)) throw new Error(`Changed oil111 ${request.product} survey`);
  let period;
  if (request.unit === 'week') {
    const m = /^(\d{4})\/(\d{2})\/(\d{2}) ~ (\d{4})\/(\d{2})\/(\d{2})$/.exec(data.start ?? '');
    if (!m) throw new Error(`Changed oil111 ${request.product} week`);
    const start = ymd(m[1], m[2], m[3]);
    period = ymd(m[4], m[5], m[6]);
    if (Date.parse(period) - Date.parse(start) !== 6 * 86400000) throw new Error(`Changed oil111 ${request.product} week`);
  } else {
    const m = /^(\d{4})\/(\d{2})$/.exec(data.start ?? '');
    if (!m) throw new Error(`Changed oil111 ${request.product} month`);
    period = ymd(m[1], m[2], 1);
  }
  const today = new Date(nowMs + 8 * 3600000).toISOString().slice(0, 10);
  if (period > today) throw new Error(`Future oil111 ${request.product} survey`);
  const [unit, min, max] = request.path === 'LPG' ? ['TWD/20kg', 200, 3000] : ['TWD/l', 5, 100];
  const plausible = (point) => positive(point, min, max, 'oil111 price');
  const points = new Map();
  const national = oil111Mean(data, 'num', [min, max]);
  if (national == null) throw new Error(`Missing oil111 ${request.product} national mean`);
  addUnique(points, plausible(observation('fuel.retail_price', period, national, unit, request.product)));
  let counties = 0;
  const seen = new Set();
  for (const row of rows) {
    const county = Object.hasOwn(OIL111_COUNTIES, row?.City) ? OIL111_COUNTIES[row.City] : undefined;
    if (!county) throw new Error(`Changed oil111 county ${row?.City}`);
    if (seen.has(county)) throw new Error(`Duplicate oil111 county ${row.City}`);
    seen.add(county);
    if (row.SurDate !== data.start) throw new Error(`Changed oil111 ${request.product} survey`);
    const mean = oil111Mean(row, 'snum', [min, max]);
    if (mean == null) continue; // No station in this county sells the grade or reported it.
    counties++;
    addUnique(points, plausible(observation('fuel.retail_price', period, mean, unit, `${request.product}; ${county}`)));
  }
  if (counties < OIL111_MIN_COUNTIES) throw new Error(`Incomplete oil111 ${request.product} county survey`);
  return [...points.values()];
}

// ---- Peru Osinergmin SCOP: daily retail-distributor fuel price register (#11559) ----
// Each row is a distributor's registered min/max price range in PEN/gal for one
// product and delivery province. These are retail-distributor (minorista) prices,
// not station pump prices. The file also contains a few service-station rows
// ("ESTACIÓN DE SERVICIOS / GRIFOS") which are excluded so the series stays pure.

export const OSINERGMIN_HOST = 'www.osinergmin.gob.pe';
export const OSINERGMIN_CSV_URL = `https://${OSINERGMIN_HOST}/seccion/centro_documental/hidrocarburos/SCOP/SCOP-DOCS/Reporte-Diario/CL-Registro-precios-DMIN.csv`;
const OSINERGMIN_ACTIVITY = 'DISTRIBUIDORES MINORISTAS DE COMBUSTIBLE LIQUIDOS';
const OSINERGMIN_PRODUCTS = [
  'Diesel B5 S-50',
  'DIESEL B5',
  'PETRÓLEO INDUSTRIAL Nº 6',
  'PETRÓLEO INDUSTRIAL Nº 500',
];
const OSINERGMIN_HEADLINE = 'Diesel B5 S-50';
const OSINERGMIN_COLUMNS = [
  'ACTIVIDAD', 'REGISTRO_DE_HIDROCARBUROS', 'FECHA_DE_REGISTRO',
  'PRODUCTO', 'PRECIO_MIN_SOLES', 'PRECIO_MAX_SOLES', 'UNIDAD',
];
const OSINERGMIN_WINDOW_MS = 30 * 86400000;
const OSINERGMIN_MAX_UNREADABLE = 0.05;
// Peru is UTC-5 year-round with no daylight saving time.
const OSINERGMIN_OFFSET = '-05:00';

const rawMedian = values => {
  const s = [...values].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

const osinergminPrice = raw => {
  if (!/^\d+(?:[.,]\d+)?$/.test(raw)) return NaN;
  const value = Number(raw.replace(',', '.'));
  return Number.isFinite(value) && value > 0 ? value : NaN;
};

/** Parse Osinergmin's semicolon-separated SCOP distributor CSV into PEN/gal midpoint medians. */
export function parseOsinergminPrices(source, nowMs = Date.now(), { minDistributors = 10 } = {}) {
  const { header, records, ragged } = csv(String(source), ';', { skipRagged: true });
  if (OSINERGMIN_COLUMNS.some(c => !header.includes(c))) throw new Error('Changed Osinergmin price columns');
  const latest = new Map();
  let considered = ragged, unreadable = ragged;
  for (const r of records) {
    if (r.ACTIVIDAD !== OSINERGMIN_ACTIVITY) continue;
    if (!OSINERGMIN_PRODUCTS.includes(r.PRODUCTO)) continue;
    if (r.UNIDAD !== 'Galones') throw new Error(`Changed Osinergmin unit ${r.UNIDAD}`);
    considered++;
    const when = /^(\d{4})\/(\d{2})\/(\d{2}) (\d{2}:\d{2}:\d{2})(?:\.(\d+))?$/.exec(r.FECHA_DE_REGISTRO);
    const isoDay = when ? `${when[1]}-${when[2]}-${when[3]}` : '';
    const frac = when?.[5] ? `.${when[5].slice(0, 3).padEnd(3, '0')}` : '';
    const rawMs = when ? Date.parse(`${isoDay}T${when[4]}${frac}${OSINERGMIN_OFFSET}`) : NaN;
    const ms = Number.isFinite(rawMs) && new Date(rawMs - 5 * 3600000).toISOString().slice(0, 10) === isoDay ? rawMs : NaN;
    const min = osinergminPrice(r.PRECIO_MIN_SOLES);
    const max = osinergminPrice(r.PRECIO_MAX_SOLES);
    if (!Number.isFinite(ms) || !Number.isFinite(min) || !Number.isFinite(max) || min > max || !r.REGISTRO_DE_HIDROCARBUROS) {
      unreadable++;
      continue;
    }
    if (ms > nowMs) continue;
    const key = `${r.PRODUCTO}|${r.REGISTRO_DE_HIDROCARBUROS}`;
    const mid = (min + max) / 2;
    const prev = latest.get(key);
    if (!prev || ms > prev.ms) latest.set(key, { product: r.PRODUCTO, ms, mids: [mid] });
    else if (ms === prev.ms) prev.mids.push(mid);
  }
  if (!considered || unreadable / considered > OSINERGMIN_MAX_UNREADABLE) throw new Error('Unreadable Osinergmin rows');
  const declarations = [...latest.values()];
  const newest = declarations.reduce((maxMs, d) => (d.ms > maxMs ? d.ms : maxMs), -Infinity);
  if (!Number.isFinite(newest)) throw new Error('Osinergmin distributor sample is incomplete');
  const points = new Map();
  for (const product of OSINERGMIN_PRODUCTS) {
    const sample = declarations.filter(d => d.product === product && d.ms >= newest - OSINERGMIN_WINDOW_MS);
    if (product === OSINERGMIN_HEADLINE && sample.length < minDistributors) {
      throw new Error('Osinergmin distributor sample is incomplete');
    }
    if (!sample.length) continue;
    const mids = sample.map(d => rawMedian(d.mids));
    const productNewest = sample.reduce((maxMs, d) => (d.ms > maxMs ? d.ms : maxMs), -Infinity);
    const period = validDay(new Date(productNewest - 5 * 3600000).toISOString().slice(0, 10));
    addUnique(points, positive(observation('fuel.distributor_price', period, seargMedian(mids), 'PEN/gal', `${product}; median of distributors`), 1, 200, 'Osinergmin price'));
  }
  return [...points.values()];
}

// ---- Thailand EPPO: daily Bangkok retail price structure (#12061) ----
// The daily workbook's first sheet is the English price structure. Its RETAIL
// column is the reference pump price of the largest operator (the sheet notes
// it is for public reference, not a government control price); the wholesale
// columns are computed reference values, so only retail prices are published.
// The two fuel-oil rows carry no retail price and are skipped.

export const EPPO_HOST = 'www.eppo.go.th';
export const EPPO_MEDIA_URL = `https://${EPPO_HOST}/wp-json/wp/v2/media?search=pt-price-st&per_page=30&orderby=date&order=desc&_fields=date,date_gmt,slug,source_url,mime_type`;
const EPPO_FILE = /^https:\/\/www\.eppo\.go\.th\/wp-content\/uploads\/(20\d{2})\/(\d{2})\/pt-price-st-(20\d{2})-(\d{1,2})-(\d{1,2})(?:-\d+)?\.xlsx$/;

// The newest pt-price-st workbook in the media library; a re-uploaded file for
// the same day (the `-<n>` suffix) wins on its upload time. File names do not
// zero-pad the month or day (pt-price-st-2026-9-30.xlsx).
export function discoverEppoWorkbook(media) {
  if (!Array.isArray(media)) throw new Error('Invalid EPPO media index');
  let best;
  for (const item of media) {
    if (item?.mime_type && item.mime_type !== 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet') continue;
    const m = typeof item?.source_url === 'string' && item.source_url.match(EPPO_FILE);
    // Uploaded in its own month, or the next one for a late month-end file. Older
    // days re-uploaded in bulk (January files backfilled in April) are skipped.
    const uploadLag = m && (Number(m[1]) * 12 + Number(m[2])) - (Number(m[3]) * 12 + Number(m[4]));
    if (!m || uploadLag < 0 || uploadLag > 1) continue;
    let day;
    try { day = ymd(m[3], m[4], m[5]); } catch { continue; }
    const postedAt = typeof item.date_gmt === 'string' ? item.date_gmt : '';
    if (!best || day > best.day || (day === best.day && postedAt > best.postedAt)) {
      best = { day, url: publicUrl(item.source_url, [EPPO_HOST]), postedAt };
    }
  }
  if (!best) throw new Error('Missing EPPO price workbook');
  return { day: best.day, url: best.url };
}

const EPPO_PRODUCTS = {
  'GASOHOL95 E10': ['Gasohol 95 E10; Bangkok', 'THB/l'],
  'GASOHOL91': ['Gasohol 91; Bangkok', 'THB/l'],
  'GASOHOL95 E20': ['Gasohol 95 E20; Bangkok', 'THB/l'],
  'GASOHOL95 E85': ['Gasohol 95 E85; Bangkok', 'THB/l'],
  'ULG95 (Premium)': ['Premium ULG 95; Bangkok', 'THB/l'],
  'H-DIESEL': ['Diesel; Bangkok', 'THB/l'],
  'H-DIESEL B20': ['Diesel B20; Bangkok', 'THB/l'],
  'FO 600 (1) 2%S': null,
  'FO 1500 (2) 2%S': null,
  'LPG (BAHT/KILOGRAM)': ['LPG; Bangkok', 'THB/kg'],
};
const EPPO_COLUMNS = ['EX-REFIN.', 'DISCOUNT', 'EXCISE TAX', 'M. TAX', 'OIL FUND', 'CONSV. FUND', 'WHOLESALE (WS)', 'VAT (WS)', 'WS&VAT', 'MARKETING MARGIN', 'VAT (MM)', 'RETAIL'];
const eppoLabel = v => (typeof v === 'string' ? v.trim().replace(/\s+/g, ' ') : v);
const eppoDay = v => {
  if (v instanceof Date && Number.isFinite(v.getTime())) return v.toISOString().slice(0, 10);
  if (Number.isInteger(v) && v > 30000 && v < 60000) return new Date(Date.UTC(1899, 11, 30) + v * 86400000).toISOString().slice(0, 10);
  if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}/.test(v)) return v.slice(0, 10);
  return null;
};

/** Parse the English EPPO price-structure sheet into Bangkok retail prices. */
export function parseEppoRows(sheetRows) {
  const titleAt = sheetRows.findIndex(row => row.some(v => eppoLabel(v) === 'PRICE STRUCTURE OF PETROLEUM PRODUCT IN BANGKOK'));
  const headerAt = sheetRows.findIndex(row => eppoLabel(row[1]) === 'UNIT: BAHT/LITRE' || row.some(v => eppoLabel(v) === 'UNIT: BAHT/LITRE'));
  if (titleAt < 0 || headerAt < 0 || headerAt <= titleAt) throw new Error('Unknown EPPO price sheet');
  const header = sheetRows[headerAt].map(eppoLabel);
  const labelCol = header.indexOf('UNIT: BAHT/LITRE');
  const retailCol = header.indexOf('RETAIL');
  if (labelCol < 0 || retailCol < 0 || EPPO_COLUMNS.some(c => !header.includes(c))) throw new Error('Changed EPPO price columns');
  let period;
  for (const row of sheetRows.slice(titleAt, headerAt)) {
    for (const v of row) { period = eppoDay(v); if (period) break; }
    if (period) break;
  }
  if (!period) throw new Error('Missing EPPO price date');
  validDay(period);
  const points = new Map();
  for (const row of sheetRows.slice(headerAt + 1)) {
    const label = eppoLabel(row[labelCol]);
    if (typeof label !== 'string' || !label) continue;
    if (label === 'Exchange Rate') break;
    if (!Object.hasOwn(EPPO_PRODUCTS, label)) throw new Error(`Unknown EPPO product ${label}`);
    const product = EPPO_PRODUCTS[label];
    if (!product) continue;
    const raw = row[retailCol];
    if (raw == null || raw === '') throw new Error(`Missing EPPO ${label} retail price`);
    addUnique(points, positive(observation('fuel.retail_price', period, raw, product[1], product[0]), 5, 100, 'EPPO price'));
  }
  const expected = Object.values(EPPO_PRODUCTS).filter(Boolean).length;
  if (points.size !== expected) throw new Error('Missing EPPO retail prices');
  return [...points.values()];
}

// ---- Japan ANRE: weekly service-station price survey (#12569) ----
// The results page links one detail workbook, named for its publication day
// (YYMMDD.xlsx). The s5 file is the history back to 1990 and the letter-suffixed
// files are other surveys, so only an unsuffixed detail file is the weekly release.
// The prefecture sheet's newest columns are the Monday survey: high-octane,
// regular and diesel in yen per litre, and kerosene store and delivery prices
// per 18 litres, for every prefecture, bureau and the national average.
// ANRE answers 403 unless the request sends a browser User-Agent and this page
// as Referer (checked 2026-12-15). The WorldMonitor User-Agent is refused.

export const ANRE_HOST = 'www.enecho.meti.go.jp';
export const ANRE_RESULTS_URL = `https://${ANRE_HOST}/statistics/petroleum_and_lpgas/pl007/results.html`;
export const ANRE_PREFECTURE_SHEET = '公表資料（都道府県別）';
export const ANRE_FETCH_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36',
  Referer: ANRE_RESULTS_URL,
};
// "12月16日（水）結果詳細版". The label is the only date on the link: since the
// 16 Dec 2026 release the file is /files/<serial>.xlsx, not YYMMDD.xlsx.
const ANRE_FILE = /<a\b[^>]*\bhref="([^"]+\.xlsx)"[^>]*>\s*(\d{1,2})月(\d{1,2})日（[^）]*）\s*結果詳細版/g;
const anreNorm = value => String(value ?? '').replace(/[\s\u3000]/g, '').replace(/[¥￥\\]/g, ''); // pragma: allowlist secret
const anreDay = value => {
  if (value instanceof Date && Number.isFinite(value.getTime())) return validDay(value.toISOString().slice(0, 10));
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(value)) return validDay(value.slice(0, 10));
  return null;
};

// Newest detail workbook on the results page. Its label is the publication day,
// not the Monday the prices were surveyed, and has no year: it is the latest
// such day that has begun in Japan. parseAnrePrices checks it against the sheet.
export function discoverAnreWorkbook(html, nowMs = Date.now()) {
  if (typeof html !== 'string') throw new Error('Invalid ANRE results page');
  // Comments are not published links. The page warns that a refresh can still
  // show an older copy, and a commented newer file must not win.
  const weekly = cleanHtml(html).split(/<h2\b[^>]*\bid=["']headline2["']/i)[0];
  const today = new Date(nowMs + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const year = Number(today.slice(0, 4));
  let best;
  for (const match of weekly.matchAll(ANRE_FILE)) {
    let day;
    try {
      day = ymd(year, match[2], match[3]);
      if (day > today) day = ymd(year - 1, match[2], match[3]);
    } catch { continue; }
    const url = publicUrl(new URL(match[1], ANRE_RESULTS_URL).href, [ANRE_HOST]);
    if (!best || day > best.day) best = { day, url };
  }
  if (!best) throw new Error('Missing ANRE price workbook');
  return best;
}

// Labels as printed, after spaces and the yen sign (stored as a backslash) are removed.
const ANRE_PLACES = {
  '北海道局': 'Hokkaido', '青森': 'Aomori', '岩手': 'Iwate', '宮城': 'Miyagi', '秋田': 'Akita', '山形': 'Yamagata', '福島': 'Fukushima', '東北局': 'Tohoku',
  '茨城': 'Ibaraki', '栃木': 'Tochigi', '群馬': 'Gunma', '埼玉': 'Saitama', '千葉': 'Chiba', '東京': 'Tokyo', '神奈川': 'Kanagawa', '新潟': 'Niigata', '長野': 'Nagano', '山梨': 'Yamanashi', '静岡': 'Shizuoka', '関東局': 'Kanto',
  '愛知': 'Aichi', '岐阜': 'Gifu', '三重': 'Mie', '富山': 'Toyama', '石川': 'Ishikawa', '中部局': 'Chubu',
  '福井': 'Fukui', '滋賀': 'Shiga', '京都': 'Kyoto', '奈良': 'Nara', '大阪': 'Osaka', '兵庫': 'Hyogo', '和歌山': 'Wakayama', '近畿局': 'Kinki',
  '鳥取': 'Tottori', '島根': 'Shimane', '岡山': 'Okayama', '広島': 'Hiroshima', '山口': 'Yamaguchi', '中国局': 'Chugoku',
  '徳島': 'Tokushima', '香川': 'Kagawa', '愛媛': 'Ehime', '高知': 'Kochi', '四国局': 'Shikoku',
  '福岡': 'Fukuoka', '佐賀': 'Saga', '長崎': 'Nagasaki', '熊本': 'Kumamoto', '大分': 'Oita', '宮崎': 'Miyazaki', '鹿児島': 'Kagoshima', '九州局': 'Kyushu',
  '沖縄局': 'Okinawa', '九州沖縄局': 'Kyushu and Okinawa', '全国': 'national',
};
const ANRE_PRODUCTS = [
  { name: 'High-octane', unit: 'JPY/l', min: 100, max: 300, pack: '', match: label => label.startsWith('ハイオク') },
  { name: 'Regular', unit: 'JPY/l', min: 100, max: 300, pack: '', match: label => label.startsWith('レギュラー') },
  { name: 'Diesel', unit: 'JPY/l', min: 100, max: 300, pack: '', match: label => label.startsWith('軽油') },
  { name: 'Kerosene store', unit: 'JPY/18l', min: 1000 + 500, max: 6000, pack: '18', match: label => label.startsWith('店頭') },
  { name: 'Kerosene delivery', unit: 'JPY/18l', min: 1000 + 500, max: 6000, pack: '18', match: label => label.startsWith('配達') },
];

function anreColumnUnit(rawHeader, product) {
  const raw = String(rawHeader ?? '');
  const label = anreNorm(raw);
  if (!/[¥￥\\]/.test(raw) || !label.includes('㍑')) throw new Error(`Changed ANRE ${product.name} unit`);
  const pack = label.match(/(\d+)(?=㍑)/)?.[1] ?? '';
  if (pack !== product.pack) throw new Error(`Changed ANRE ${product.name} unit`);
}

/** Parse the prefecture sheet of one weekly ANRE workbook. `publishedOn` is the link label's day. */
export function parseAnrePrices(rows, publishedOn, nowMs = Date.now()) {
  if (!Array.isArray(rows) || !rows.slice(0, 4).some(row => row?.some(cell => anreNorm(cell).includes('都道府県別')))) throw new Error('Unknown ANRE price sheet');
  const headerAt = rows.findIndex(row => row?.some(cell => anreNorm(cell).startsWith('レギュラー')));
  const dates = headerAt >= 0 ? rows[headerAt + 1] : null;
  if (!dates) throw new Error('Unknown ANRE price sheet');
  const header = rows[headerAt].map(anreNorm);
  const rawHeader = rows[headerAt];
  let survey;
  const columns = ANRE_PRODUCTS.map(product => {
    const cols = header.flatMap((label, index) => product.match(label) ? [index] : []);
    if (cols.length < 2) throw new Error('Changed ANRE price columns');
    const col = Math.max(...cols);
    anreColumnUnit(rawHeader[col], product);
    const day = anreDay(dates[col]);
    if (!day) throw new Error('Missing ANRE survey date');
    const earlier = cols.filter(index => index !== col).map(index => anreDay(dates[index])).filter(Boolean);
    if (earlier.some(prior => prior >= day)) throw new Error('Changed ANRE price columns');
    if (!survey) survey = day;
    else if (survey !== day) throw new Error('ANRE products disagree on the survey date');
    return { ...product, col };
  });
  const published = validDay(publishedOn);
  const gapDays = (Date.parse(`${published}T00:00:00Z`) - Date.parse(`${survey}T00:00:00Z`)) / 86400000;
  if (gapDays < 0 || gapDays > 7) throw new Error('ANRE survey date does not match its file');
  const today = new Date(nowMs + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
  if (survey > today) throw new Error('Future ANRE survey');
  const points = new Map();
  const seen = new Set();
  for (const row of rows.slice(headerAt + 2)) {
    const key = anreNorm(row?.[1]);
    if (!key) continue;
    if (!Object.hasOwn(ANRE_PLACES, key)) throw new Error(`Unknown ANRE area ${key}`);
    if (seen.has(key)) throw new Error(`Duplicate ANRE area ${key}`);
    seen.add(key);
    const place = ANRE_PLACES[key];
    for (const product of columns) {
      const raw = row[product.col];
      if (raw == null || raw === '') throw new Error(`Missing ANRE ${product.name} price for ${place}`);
      addUnique(points, positive(observation('fuel.retail_price', survey, raw, product.unit, `${product.name}; ${place}`), product.min, product.max, 'ANRE price'));
    }
    if (key === '全国') break;
  }
  if (seen.size !== Object.keys(ANRE_PLACES).length) throw new Error('Incomplete ANRE survey');
  return [...points.values()];
}

// A stale results page must not replace a newer survey, and a survey older
// than the feed's content budget must not publish. The same survey day can
// still correct a price.
export function assertAnreSurveyCurrent(points, previous, nowMs, maxAgeDays) {
  const survey = points?.[0]?.period;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(survey ?? '') || points.some(point => point.period !== survey)) {
    throw new Error('Missing ANRE survey date');
  }
  const ageMs = nowMs - Date.parse(`${survey}T00:00:00Z`);
  if (!(ageMs >= 0) || ageMs > maxAgeDays * 86400000) throw new Error('ANRE survey is outside its age limit');
  const saved = (previous?.observations ?? [])
    .map(point => point?.period)
    .filter(period => /^\d{4}-\d{2}-\d{2}$/.test(period ?? ''))
    .sort()
    .at(-1);
  if (saved && survey < saved) throw new Error('ANRE survey regresses');
}

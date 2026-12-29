#!/usr/bin/env node

import { unzipSync, strFromU8 } from 'fflate';
import { readXlsxWorkbook, xlsxSheetRows } from './_xlsx-utils.mjs';
import { assertZipExpansionWithin, callBounded } from './_zip-expansion.mjs';
import { loadEnvFile, CHROME_UA, EIA_USER_AGENT, runSeed, readSeedSnapshot, writeExtraKey, getSharedFxRates, SHARED_FX_FALLBACKS, resolveProxyForConnect, httpsProxyFetchRaw } from './_seed-utils.mjs';
import { WDS_VECTORS_URL, fetchApprovedWdsJson, parseVectorSeries } from './lib/statcan-wds.mjs';
import { calendarIsoDate } from './_calendar-date.mjs';

loadEnvFile(import.meta.url);

const _proxyAuth = resolveProxyForConnect();

// Startup diagnostic — makes silent proxy misconfig immediately visible in logs.
if (_proxyAuth) {
  const hostHint = _proxyAuth.split('@').pop().split(':')[0];
  console.log(`  [PROXY] configured via PROXY_URL (host=${hostHint})`);
} else {
  console.warn(`  [PROXY] NOT configured — PROXY_URL empty; datacenter-blocked sources (BR/MX) will fail`);
}

async function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

// Retry wrapper: 3 attempts, 1.5s/3s backoff. Use for all upstream calls so a
// single transient 5xx/network blip on a publish-gating source (US/GB/MY/EU)
// doesn't reject the whole weekly snapshot. baseDelayMs is injectable for tests.
export async function withFuelRetry(label, fn, { tries = 3, baseDelayMs = 1500 } = {}) {
  let lastErr;
  for (let i = 1; i <= tries; i++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (i < tries) {
        const delay = baseDelayMs * i;
        console.warn(`  [${label}] attempt ${i}/${tries} failed (${err.message}) — retry in ${delay}ms`);
        await sleep(delay);
      }
    }
  }
  throw lastErr;
}

async function fetchDirect(url, { timeoutMs, accept }) {
  const r = await globalThis.fetch(url, {
    headers: { 'User-Agent': CHROME_UA, Accept: accept },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r;
}

async function fetchViaProxy(url, { timeoutMs, accept }) {
  if (!_proxyAuth) throw new Error('proxy not configured');
  const { buffer, contentType } = await httpsProxyFetchRaw(url, _proxyAuth, { accept, timeoutMs });
  return new Response(buffer, { headers: { 'Content-Type': contentType || 'text/plain' } });
}

// Direct-first: try direct, fall back to proxy. Use for sources that usually work.
async function fetchWithProxyFallback(url, { timeoutMs = 20_000, accept = 'text/csv,text/plain,*/*' } = {}) {
  try {
    return await fetchDirect(url, { timeoutMs, accept });
  } catch (directErr) {
    if (!_proxyAuth) throw directErr;
    console.warn(`    direct failed (${directErr.message}) — retrying via proxy`);
    return await fetchViaProxy(url, { timeoutMs, accept });
  }
}

// Proxy-first: try proxy, fall back to direct. Use for sources known to block
// datacenter IPs (gov.br TLS failures from Railway,
// MX CRE with intermittent IPv4 routing). Saves a failed direct call every run.
async function fetchWithProxyPreferred(url, { timeoutMs = 20_000, accept = 'text/csv,text/plain,*/*' } = {}) {
  if (_proxyAuth) {
    try {
      return await fetchViaProxy(url, { timeoutMs, accept });
    } catch (proxyErr) {
      console.warn(`    proxy failed (${proxyErr.message}) — falling back to direct`);
    }
  }
  return await fetchDirect(url, { timeoutMs, accept });
}

const CANONICAL_KEY = 'economic:fuel-prices:v1';
export const CACHE_TTL = 864000; // 10 days — weekly seed with 3-day cron-drift buffer
const MIN_COUNTRIES = 5;
const MAX_DROP_PCT = 50;

const MIN_WOW_AGE_MS = 6 * 24 * 60 * 60 * 1000; // 6 days minimum between snapshots
const WOW_ANOMALY_THRESHOLD = 15; // % change that signals a data bug

// USD/L sanity range globally
const USD_L_MIN = 0.02;
const USD_L_MAX = 3.50;

// EU country name to ISO2 mapping
const EU_COUNTRY_MAP = {
  'Austria': 'AT', 'Belgium': 'BE', 'Bulgaria': 'BG', 'Croatia': 'HR',
  'Cyprus': 'CY', 'Czech Republic': 'CZ', 'Czechia': 'CZ', 'Denmark': 'DK', 'Estonia': 'EE',
  'Finland': 'FI', 'France': 'FR', 'Germany': 'DE', 'Greece': 'GR',
  'Hungary': 'HU', 'Ireland': 'IE', 'Italy': 'IT', 'Latvia': 'LV',
  'Lithuania': 'LT', 'Luxembourg': 'LU', 'Malta': 'MT', 'Netherlands': 'NL',
  'Poland': 'PL', 'Portugal': 'PT', 'Romania': 'RO', 'Slovakia': 'SK',
  'Slovenia': 'SI', 'Spain': 'ES', 'Sweden': 'SE',
};

const EU_COUNTRY_INFO = {
  AT: { name: 'Austria',      currency: 'EUR', flag: '🇦🇹' },
  BE: { name: 'Belgium',      currency: 'EUR', flag: '🇧🇪' },
  BG: { name: 'Bulgaria',     currency: 'BGN', flag: '🇧🇬' },
  HR: { name: 'Croatia',      currency: 'EUR', flag: '🇭🇷' },
  CY: { name: 'Cyprus',       currency: 'EUR', flag: '🇨🇾' },
  CZ: { name: 'Czech Republic', currency: 'CZK', flag: '🇨🇿' },
  DK: { name: 'Denmark',      currency: 'DKK', flag: '🇩🇰' },
  EE: { name: 'Estonia',      currency: 'EUR', flag: '🇪🇪' },
  FI: { name: 'Finland',      currency: 'EUR', flag: '🇫🇮' },
  FR: { name: 'France',       currency: 'EUR', flag: '🇫🇷' },
  DE: { name: 'Germany',      currency: 'EUR', flag: '🇩🇪' },
  GR: { name: 'Greece',       currency: 'EUR', flag: '🇬🇷' },
  HU: { name: 'Hungary',      currency: 'HUF', flag: '🇭🇺' },
  IE: { name: 'Ireland',      currency: 'EUR', flag: '🇮🇪' },
  IT: { name: 'Italy',        currency: 'EUR', flag: '🇮🇹' },
  LV: { name: 'Latvia',       currency: 'EUR', flag: '🇱🇻' },
  LT: { name: 'Lithuania',    currency: 'EUR', flag: '🇱🇹' },
  LU: { name: 'Luxembourg',   currency: 'EUR', flag: '🇱🇺' },
  MT: { name: 'Malta',        currency: 'EUR', flag: '🇲🇹' },
  NL: { name: 'Netherlands',  currency: 'EUR', flag: '🇳🇱' },
  PL: { name: 'Poland',       currency: 'PLN', flag: '🇵🇱' },
  PT: { name: 'Portugal',     currency: 'EUR', flag: '🇵🇹' },
  RO: { name: 'Romania',      currency: 'RON', flag: '🇷🇴' },
  SK: { name: 'Slovakia',     currency: 'EUR', flag: '🇸🇰' },
  SI: { name: 'Slovenia',     currency: 'EUR', flag: '🇸🇮' },
  ES: { name: 'Spain',        currency: 'EUR', flag: '🇪🇸' },
  SE: { name: 'Sweden',       currency: 'SEK', flag: '🇸🇪' },
};

/** Convert local currency per litre with shared FX, or return null when no rate exists. */
export function toUsdPerLiter(localPrice, currency, fxRates) {
  if (currency === 'USD') return localPrice;
  const rate = fxRates[currency] ?? SHARED_FX_FALLBACKS[currency] ?? null;
  if (!rate) return null;
  return +(localPrice * rate).toFixed(4);
}

function isSaneUsd(usdPrice) {
  return usdPrice != null && usdPrice >= USD_L_MIN && usdPrice <= USD_L_MAX;
}

async function fetchMalaysia() {
  try {
    const url = 'https://api.data.gov.my/data-catalogue?id=fuelprice&limit=20&sort=-date';
    // MY is a critical + untolerated source — retry transient errors so one blip
    // doesn't reject the whole publish.
    const resp = await withFuelRetry('MY', async () => {
      const r = await globalThis.fetch(url, {
        headers: { 'User-Agent': CHROME_UA },
        signal: AbortSignal.timeout(20000),
      });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return r;
    });
    const data = await resp.json();
    if (!Array.isArray(data) || data.length === 0) return [];
    const row = data.find(r => r.series_type === 'level') ?? data[0];
    const observedAt = row.date ?? '';
    const ron95 = typeof row.ron95 === 'number' ? row.ron95 : null;
    const diesel = typeof row.diesel === 'number' ? row.diesel : null;
    console.log(`  [MY] RON95=${ron95}, Diesel=${diesel}, date=${observedAt}`);
    return [{
      code: 'MY', name: 'Malaysia', currency: 'MYR', flag: '🇲🇾',
      gasoline: ron95 != null ? { localPrice: ron95, grade: 'RON95', source: 'data.gov.my', observedAt } : null,
      diesel: diesel != null ? { localPrice: diesel, grade: 'Euro5', source: 'data.gov.my', observedAt } : null,
    }];
  } catch (err) {
    console.warn(`  [MY] fetchMalaysia error: ${err.message}`);
    return [];
  }
}

const MINETUR_MAX_AGE_DAYS = 7;

async function fetchSpain() {
  try {
    const url = 'https://sedeaplicaciones.minetur.gob.es/ServiciosRESTCarburantes/PreciosCarburantes/EstacionesTerrestres/';
    const resp = await globalThis.fetch(url, {
      headers: { 'User-Agent': CHROME_UA },
      signal: AbortSignal.timeout(60000),
    });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const data = await resp.json();
    const fecha = typeof data?.Fecha === 'string' ? data.Fecha.trim() : '';
    const date = /^(\d{2})\/(\d{2})\/(\d{4})(?:\s|$)/.exec(fecha);
    const observedAt = date && `${date[3]}-${date[2]}-${date[1]}`;
    if (!fuelDateIsFresh(observedAt, MINETUR_MAX_AGE_DAYS, Date.now())) {
      console.warn('  [ES] Missing, invalid or stale Fecha in Minetur response');
      return [];
    }
    const stations = data?.ListaEESSPrecio;
    if (!Array.isArray(stations) || stations.length === 0) return [];

    function parseSpainPrice(str) {
      if (!str || str.trim() === '') return null;
      const v = parseFloat(str.replace(',', '.'));
      return v > 0 ? v : null;
    }

    const gasolinePrices = [];
    const dieselPrices = [];
    for (const s of stations) {
      const g = parseSpainPrice(s['Precio Gasolina 95 E5']);
      const d = parseSpainPrice(s['Precio Gasoleo A']);
      if (g != null) gasolinePrices.push(g);
      if (d != null) dieselPrices.push(d);
    }

    const avgGasoline = gasolinePrices.length > 0
      ? +(gasolinePrices.reduce((a, b) => a + b, 0) / gasolinePrices.length).toFixed(4)
      : null;
    const avgDiesel = dieselPrices.length > 0
      ? +(dieselPrices.reduce((a, b) => a + b, 0) / dieselPrices.length).toFixed(4)
      : null;

    console.log(`  [ES] Gasoline=${avgGasoline} EUR/L, Diesel=${avgDiesel} EUR/L (${stations.length} stations)`);
    return [{
      code: 'ES', name: 'Spain', currency: 'EUR', flag: '🇪🇸',
      gasoline: avgGasoline != null ? { localPrice: avgGasoline, grade: 'E5', source: 'minetur.gob.es', observedAt } : null,
      diesel: avgDiesel != null ? { localPrice: avgDiesel, grade: 'Diesel A', source: 'minetur.gob.es', observedAt } : null,
    }];
  } catch (err) {
    console.warn(`  [ES] fetchSpain error: ${err.message}`);
    return [];
  }
}

const CRE_SOURCE = 'cre.gob.mx';

// MX: datos.gob.mx/v2 went unresponsive in 2026 — IPv4 connect hangs forever
// even from residential IPs. Switched to CRE's publicacionexterna XML feed,
// which publishes daily station-level prices (regular/premium/diesel in MXN/L).
async function fetchMexico() {
  const url = 'https://publicacionexterna.azurewebsites.net/publicaciones/prices';
  try {
    console.log(`  [MX] CRE XML: ${url}`);
    const resp = await withFuelRetry('MX', () =>
      fetchWithProxyPreferred(url, { accept: 'application/xml,text/xml,*/*', timeoutMs: 30000 }),
    );
    const xml = await resp.text();
    const { regular, diesel } = parseCREStationPrices(xml);
    if (!regular.length && !diesel.length) {
      console.warn(`  [MX] CRE returned ${xml.length} bytes but no usable <gas_price> rows`);
      return [];
    }
    const avg = (a) => a.length ? +(a.reduce((s, v) => s + v, 0) / a.length).toFixed(4) : null;
    const avgRegular = avg(regular);
    const avgDiesel = avg(diesel);
    console.log(`  [MX] Regular=${avgRegular} MXN/L (${regular.length}), Diesel=${avgDiesel} MXN/L (${diesel.length})`);
    return [{
      code: 'MX', name: 'Mexico', currency: 'MXN', flag: '🇲🇽',
      gasoline: avgRegular != null ? { localPrice: avgRegular, grade: 'Regular', source: CRE_SOURCE } : null,
      diesel: avgDiesel != null ? { localPrice: avgDiesel, grade: 'Diesel', source: CRE_SOURCE } : null,
    }];
  } catch (err) {
    console.warn(`  [MX] fetchMexico error: ${err.message}`);
    return [];
  }
}

export async function fetchUS_EIA({ baseDelayMs } = {}) {
  try {
    const apiKey = process.env.EIA_API_KEY || '';
    if (!apiKey) {
      console.warn('  [US] EIA_API_KEY not set, skipping');
      return [];
    }
    const url = `https://api.eia.gov/v2/petroleum/pri/gnd/data/?api_key=${apiKey}&data[]=value&facets[series][]=EMM_EPMR_PTE_NUS_DPG&facets[series][]=EMD_EPD2DXL0_PTE_NUS_DPG&sort[0][column]=period&sort[0][direction]=desc&length=4`;
    console.log(`  [US] Fetching EIA: ${url.replace(/api_key=[^&]+/, 'api_key=***')}`);
    // EIA's gateway intermittently 502s. US is a critical + untolerated source,
    // so a single unretried blip rejects the whole publish — retry transient errors.
    const resp = await withFuelRetry('US', async () => {
      const r = await globalThis.fetch(url, {
        headers: { 'User-Agent': EIA_USER_AGENT },
        signal: AbortSignal.timeout(20000),
      });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return r;
    }, { baseDelayMs });
    const data = await resp.json();
    const rows = data?.response?.data;
    if (!Array.isArray(rows) || rows.length === 0) return [];

    const GALLONS_TO_LITERS = 3.785411784;
    let gasolineUSDPerGal = null;
    let dieselUSDPerGal = null;

    for (const row of rows) {
      if (row.series === 'EMM_EPMR_PTE_NUS_DPG' && gasolineUSDPerGal == null) {
        gasolineUSDPerGal = typeof row.value === 'number' ? row.value : parseFloat(row.value);
      }
      if (row.series === 'EMD_EPD2DXL0_PTE_NUS_DPG' && dieselUSDPerGal == null) {
        dieselUSDPerGal = typeof row.value === 'number' ? row.value : parseFloat(row.value);
      }
    }

    const gasolineUSDPerL = gasolineUSDPerGal != null ? +(gasolineUSDPerGal / GALLONS_TO_LITERS).toFixed(4) : null;
    const dieselUSDPerL = dieselUSDPerGal != null ? +(dieselUSDPerGal / GALLONS_TO_LITERS).toFixed(4) : null;
    const observedAt = rows[0]?.period ?? new Date().toISOString().slice(0, 10);

    console.log(`  [US] Gasoline=${gasolineUSDPerL} USD/L, Diesel=${dieselUSDPerL} USD/L (period=${observedAt})`);
    return [{
      code: 'US', name: 'United States', currency: 'USD', flag: '🇺🇸',
      gasoline: gasolineUSDPerL != null ? { localPrice: gasolineUSDPerL, usdPrice: gasolineUSDPerL, grade: 'Regular', source: 'eia.gov', observedAt } : null,
      diesel: dieselUSDPerL != null ? { localPrice: dieselUSDPerL, usdPrice: dieselUSDPerL, grade: 'Diesel', source: 'eia.gov', observedAt } : null,
    }];
  } catch (err) {
    console.warn(`  [US] fetchUS_EIA error: ${err.message}`);
    return [];
  }
}

// EU Oil Bulletin XLSX: EUR per 1000 liters. EC dropped the CSV format; document ID is stable.
// "Prices with taxes latest prices" — updated weekly in-place with the same document UUID.
const EU_XLSX_URL = 'https://energy.ec.europa.eu/document/download/264c2d0f-f161-4ea3-a777-78faae59bea0_en';

function parseEUPrice(raw) {
  if (raw == null || raw === '') return null;
  const s = String(raw).trim().replace(/\s/g, '');
  if (!s) return null;
  // Handle both "1234.56" (xlsx default) and "1.234,56" / "1,234.56" with thousand separators
  let normalized = s;
  const dotIdx = s.lastIndexOf('.');
  const commaIdx = s.lastIndexOf(',');
  if (dotIdx > -1 && commaIdx > -1) {
    normalized = dotIdx > commaIdx ? s.replace(/,/g, '') : s.replace(/\./g, '').replace(',', '.');
  } else if (commaIdx > -1) {
    normalized = s.replace(',', '.');
  }
  const v = parseFloat(normalized);
  return v > 0 ? +(v / 1000).toFixed(4) : null;
}

async function fetchEU_CSV() {
  try {
    console.log(`  [EU] Fetching XLSX from EC document store`);
    // EU-CSV supplies 27 of the ≥30 countries the publish gate requires, so a
    // transient failure here also rejects the whole snapshot — retry it.
    const resp = await withFuelRetry('EU', async () => {
      const r = await globalThis.fetch(EU_XLSX_URL, {
        headers: { 'User-Agent': CHROME_UA },
        signal: AbortSignal.timeout(60000),
      });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return r;
    });

    const buf = Buffer.from(await resp.arrayBuffer());
    const workbook = readXlsxWorkbook(buf);
    const sheetNames = workbook.SheetNames;
    console.log(`  [EU] XLSX sheets: ${sheetNames.join(', ')}`);

    // Find the "with taxes" sheet, or fall back to first sheet
    const sheetName = sheetNames.find(n => /with.tax/i.test(n))
      ?? sheetNames.find(n => /price/i.test(n))
      ?? sheetNames[0];
    const sheet = workbook.Sheets[sheetName];

    // Convert to array-of-arrays (like xlsx's header:1 mode)
    const rows = xlsxSheetRows(sheet, { maxRows: 20_000, maxCols: 512, includeEmptyRows: true }).map((row) =>
      row.map(v => {
        if (v == null) return '';
        if (v instanceof Date) {
          const d = v.getUTCDate().toString().padStart(2, '0');
          const m = (v.getUTCMonth() + 1).toString().padStart(2, '0');
          return `${d}/${m}/${v.getUTCFullYear()}`;
        }
        return String(v);
      }),
    );

    // EU Oil Bulletin XLSX format (confirmed from live file):
    // Row 0: "in EUR" | "Euro-super 95 (I)" | "Gas oil automobile..." | ...  ← column headers
    // Row 1: "16/03/2026" | "1000 l" | "1000 l" | ...                        ← date + units
    // Row 2+: "Austria" | "1,743.00" | "1,954.00" | ...                      ← data
    // The first column has no "Country" label — it's headed "in EUR".
    // Detect header row by finding "Euro-super" in any cell.
    let headerRowIdx = -1;
    for (let i = 0; i < Math.min(rows.length, 10); i++) {
      if (rows[i].some(cell => /euro.super/i.test(String(cell)))) {
        headerRowIdx = i;
        break;
      }
    }
    if (headerRowIdx < 0) {
      console.warn(`  [EU] XLSX: no Euro-super column found. First 3 rows: ${rows.slice(0, 3).map(r => r.slice(0, 5).join('|')).join(' // ')}`);
      return [];
    }

    const header = rows[headerRowIdx].map(c => String(c).trim());
    // Country is always column 0 (labeled "in EUR", not "Country")
    const countryIdx = 0;
    // Gasoline: "Euro-super 95 (I)" — with taxes column
    const gasolIdx = header.findIndex(h => /euro.super.95/i.test(h));
    // Diesel: "Gas oil automobile" / "Automotive gas oil"
    const dieselIdx = header.findIndex(h => /gas.oil|gasoil/i.test(h));

    if (gasolIdx < 0 || dieselIdx < 0) {
      console.warn(`  [EU] XLSX: couldn't find price columns. Headers: ${header.join(' | ')}`);
    }

    // Row after header is the date/units row — extract the observed date from it
    const dateRow = rows[headerRowIdx + 1] ?? [];
    const rawDate = String(dateRow[0] ?? '').trim();
    const ddmmyyyy = rawDate.match(/^(\d{2})\/(\d{2})\/(\d{4})/);
    const observedAt = ddmmyyyy
      ? `${ddmmyyyy[3]}-${ddmmyyyy[2]}-${ddmmyyyy[1]}`
      : new Date().toISOString().slice(0, 10);

    const euResults = [];
    // Data starts 2 rows after header (skip the date/units row)
    for (let i = headerRowIdx + 2; i < rows.length; i++) {
      const row = rows[i];
      const countryName = String(row[countryIdx] ?? '').trim();
      if (!countryName) continue;
      const iso2 = EU_COUNTRY_MAP[countryName];
      if (!iso2) continue;
      const info = EU_COUNTRY_INFO[iso2];
      if (!info) continue;

      const gasPrice = gasolIdx >= 0 ? parseEUPrice(row[gasolIdx]) : null;
      const dslPrice = dieselIdx >= 0 ? parseEUPrice(row[dieselIdx]) : null;

      euResults.push({
        code: iso2,
        name: info.name,
        currency: 'EUR',
        flag: info.flag,
        gasoline: gasPrice != null ? { localPrice: gasPrice, grade: 'E5', source: 'energy.ec.europa.eu', observedAt } : null,
        diesel: dslPrice != null ? { localPrice: dslPrice, grade: 'Diesel', source: 'energy.ec.europa.eu', observedAt } : null,
      });
    }

    console.log(`  [EU] Parsed ${euResults.length} countries from XLSX (sheet=${sheetName})`);
    return euResults;
  } catch (err) {
    console.warn(`  [EU] fetchEU_XLSX error: ${err.message}`);
    return [];
  }
}

async function fetchBrazil() {
  // Two CSVs: gasoline/ethanol and diesel/gnv. Aggregate per-station to national mean.
  // Decimal separator: comma. Date format: DD/MM/YYYY.
  const GAS_URL = 'https://www.gov.br/anp/pt-br/centrais-de-conteudo/dados-abertos/arquivos/shpc/qus/ultimas-4-semanas-gasolina-etanol.csv';
  const DSL_URL = 'https://www.gov.br/anp/pt-br/centrais-de-conteudo/dados-abertos/arquivos/shpc/qus/ultimas-4-semanas-diesel-gnv.csv';

  function parseBRPrice(str) {
    if (!str) return null;
    const v = parseFloat(str.replace(',', '.'));
    return v > 0 ? v : null;
  }

  function parseBRDate(str) {
    // DD/MM/YYYY -> YYYY-MM-DD for ISO sort
    if (!str) return '';
    const [d, m, y] = str.split('/');
    return y && m && d ? `${y}-${m}-${d}` : str;
  }

  function nationalMean(csvText, productoFilter, priceField) {
    const lines = csvText.split('\n').map(l => l.trim()).filter(Boolean);
    if (lines.length < 2) return null;
    const header = lines[0].split(';').map(h => h.replace(/^"|"$/g, '').trim());
    const prodIdx = header.findIndex(h => /produto/i.test(h));
    const priceIdx = header.findIndex(h => h.toLowerCase().includes(priceField.toLowerCase()));
    const dateIdx = header.findIndex(h => /data.*coleta/i.test(h));
    if (prodIdx < 0 || priceIdx < 0 || dateIdx < 0) return null;

    const rows = lines.slice(1).map(l => l.split(';').map(c => c.replace(/^"|"$/g, '').trim()));
    const filtered = rows.filter(r => r[prodIdx] === productoFilter);
    if (!filtered.length) return null;

    // Pre-compute ISO dates once to avoid double-converting per row
    const withDates = filtered.map(r => ({ r, iso: parseBRDate(r[dateIdx]) }));
    const maxDate = withDates.map(x => x.iso).filter(Boolean).sort().at(-1);
    const latest = withDates.filter(x => x.iso === maxDate).map(x => x.r);
    const prices = latest.map(r => parseBRPrice(r[priceIdx])).filter(v => v != null);
    if (!prices.length) return { avg: null, date: maxDate };
    const avg = +(prices.reduce((a, b) => a + b, 0) / prices.length).toFixed(4);
    return { avg, date: maxDate };
  }

  try {
    console.log(`  [BR] gas CSV: ${GAS_URL}`);
    console.log(`  [BR] dsl CSV: ${DSL_URL}`);
    // Use allSettled so a 429 on the diesel CSV doesn't discard gasoline data.
    // gov.br returns generic undici "fetch failed" from Railway IPs — proxy-preferred + retry
    // is the only path that consistently works from datacenter networks.
    const [gasResult, dslResult] = await Promise.allSettled([
      withFuelRetry('BR-gas', () => fetchWithProxyPreferred(GAS_URL, { timeoutMs: 30000 }))
        .then(r => r.text()),
      withFuelRetry('BR-dsl', () => fetchWithProxyPreferred(DSL_URL, { timeoutMs: 30000 }))
        .then(r => r.text()),
    ]);
    if (gasResult.status === 'rejected') console.warn(`  [BR] gas CSV failed after retries: ${gasResult.reason?.message || gasResult.reason}`);
    if (dslResult.status === 'rejected') console.warn(`  [BR] dsl CSV failed after retries: ${dslResult.reason?.message || dslResult.reason}`);

    const gas = gasResult.status === 'fulfilled' ? nationalMean(gasResult.value, 'GASOLINA', 'valor de venda') : null;
    const dsl = dslResult.status === 'fulfilled' ? nationalMean(dslResult.value, 'DIESEL', 'valor de venda') : null;
    if (!gas && !dsl) return [];

    console.log(`  [BR] Gasoline=${gas?.avg} BRL/L (${gas?.date}), Diesel=${dsl?.avg} BRL/L (${dsl?.date})`);
    return [{
      code: 'BR', name: 'Brazil', currency: 'BRL', flag: '🇧🇷',
      gasoline: gas?.avg != null ? { localPrice: gas.avg, grade: 'Regular', source: 'gov.br/anp', observedAt: gas.date } : null,
      diesel: dsl?.avg != null ? { localPrice: dsl.avg, grade: 'Diesel', source: 'gov.br/anp', observedAt: dsl.date } : null,
    }];
  } catch (err) {
    console.warn(`  [BR] fetchBrazil error: ${err.message}`);
    return [];
  }
}

// New Zealand: the Commerce Commission's fuel price monitoring data (CC BY 4.0).
// MBIE's weekly CSV, the previous source, sits behind an Incapsula JS bot wall
// (#4010). The regulator publishes a spreadsheet of daily national average retail
// prices (NZ c/L) with each fortnightly report, under a dated file name, so the
// newest link is read from the reports page.
const COMCOM_ORIGIN = 'https://www.comcom.govt.nz';
const COMCOM_FUEL_PAGE = `${COMCOM_ORIGIN}/regulated-industries/fuel/quarterly-monitoring-reports/`;
const HONEST_UA = 'WorldMonitor/1.0 (+https://www.worldmonitor.app)';
const NZ_MAX_AGE_DAYS = 35;
const XLSX_MAX_COLUMNS = 16_384;
// Rows are padded to their rightmost cell, so cap the summed width: a 25-byte
// far-right cell otherwise costs 16,384 slots.
const XLSX_MAX_ROW_SLOTS = 5_000_000;
// Each shared-string item is a heap object, so a 47 MB table of empty items
// adds over a gigabyte. ComCom's workbooks hold a few thousand.
const XLSX_MAX_SHARED_STRINGS = 200_000;
const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];

export function latestComComFuelDataUrl(html) {
  let best = null;
  for (const m of String(html).matchAll(/href="(\/assets\/[^"]*?Fuel-price-monitoring-Data-to-(\d{1,2})-([A-Za-z]+)-(\d{4})\.xlsx)"/g)) {
    const month = MONTHS.indexOf(m[3].toLowerCase());
    if (month < 0) continue;
    const time = Date.UTC(Number(m[4]), month, Number(m[2]));
    if (!best || time > best.time) best = { time, url: COMCOM_ORIGIN + m[1] };
  }
  return best?.url ?? null;
}

function xmlText(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_, e) => {
    const k = e.toLowerCase();
    if (k[0] === '#') return String.fromCodePoint(k[1] === 'x' ? parseInt(k.slice(2), 16) : parseInt(k.slice(1), 10));
    return { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }[k];
  });
}

function joinedText(xml) {
  return [...xml.matchAll(/<(?:\w+:)?t\b[^>]*>([\s\S]*?)<\/(?:\w+:)?t>/g)].map(m => xmlText(m[1])).join('');
}

// Reads the first worksheet as rows of strings. ExcelJS cannot load workbooks whose
// SpreadsheetML elements carry a namespace prefix (<x:worksheet>, as the OpenXML SDK
// writes them), so this reads the parts directly and accepts either form.
const XLSX_FIRST_SHEET_PARTS = /^xl\/(?:workbook\.xml|sharedStrings\.xml|_rels\/workbook\.xml\.rels|worksheets\/[^/]+\.xml)$/;

// Every element this reader walks costs heap (one <si> with millions of text
// runs, millions of rows), so the read runs in a heap- and time-capped child.
export function readXlsxFirstSheet(bytes, limits) {
  const input = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  // Bound the archive before piping it anywhere: unzipSync preallocates declared sizes.
  assertZipExpansionWithin(Buffer.from(input.buffer, input.byteOffset, input.byteLength), 50_000_000);
  return callBounded(import.meta.url, 'parseXlsxFirstSheet', input, [], limits);
}

export function parseXlsxFirstSheet(bytes) {
  const input = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  // unzipSync preallocates each entry's declared size, so bound the archive first.
  assertZipExpansionWithin(Buffer.from(input.buffer, input.byteOffset, input.byteLength), 50_000_000);
  const files = unzipSync(input, { filter: (file) => XLSX_FIRST_SHEET_PARTS.test(file.name) });
  const part = name => (files[name] ? strFromU8(files[name]) : null);
  let sheetPath = 'xl/worksheets/sheet1.xml';
  const workbook = part('xl/workbook.xml');
  const rels = part('xl/_rels/workbook.xml.rels');
  const firstSheetId = workbook?.match(/<(?:\w+:)?sheet\b[^>]*?\br:id="([^"]+)"/)?.[1];
  if (firstSheetId && rels) {
    const target = [...rels.matchAll(/<Relationship\b[^>]*>/g)].map(m => m[0])
      .find(tag => tag.includes(`Id="${firstSheetId}"`))?.match(/Target="([^"]+)"/)?.[1];
    if (target) sheetPath = target.startsWith('/') ? target.slice(1) : `xl/${target}`;
  }
  const sheet = part(sheetPath);
  if (!sheet) throw new Error(`worksheet ${sheetPath} missing`);
  const shared = [];
  for (const item of (part('xl/sharedStrings.xml') ?? '').matchAll(/<(?:\w+:)?si\b[^>]*>([\s\S]*?)<\/(?:\w+:)?si>/g)) {
    if (shared.length >= XLSX_MAX_SHARED_STRINGS) throw new Error(`shared string table exceeds ${XLSX_MAX_SHARED_STRINGS} items`);
    shared.push(joinedText(item[1]));
  }
  const rows = [];
  let slots = 0;
  for (const rowMatch of sheet.matchAll(/<(?:\w+:)?row\b[^>]*>([\s\S]*?)<\/(?:\w+:)?row>/g)) {
    const row = [];
    let position = 0;
    for (const cell of rowMatch[1].matchAll(/<(?:\w+:)?c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:\w+:)?c>)/g)) {
      const attrs = cell[1];
      const ref = attrs.match(/\br="([A-Z]+)\d+"/)?.[1];
      const col = ref ? [...ref].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1 : position;
      // Excel stops at column XFD (16,384). A larger index would pad the row
      // until the heap runs out, which no try/catch can recover from.
      if (col >= XLSX_MAX_COLUMNS) throw new Error(`cell column ${ref ?? col} is past the last Excel column`);
      position = col + 1;
      const body = cell[2] ?? '';
      const type = attrs.match(/\bt="([^"]+)"/)?.[1];
      const raw = body.match(/<(?:\w+:)?v>([\s\S]*?)<\/(?:\w+:)?v>/)?.[1];
      let value = '';
      if (type === 's' && raw != null) value = shared[Number(raw)] ?? '';
      else if (type === 'inlineStr') value = joinedText(body);
      else if (raw != null) value = xmlText(raw);
      if (col >= row.length) {
        slots += col + 1 - row.length;
        if (slots > XLSX_MAX_ROW_SLOTS) throw new Error(`worksheet exceeds ${XLSX_MAX_ROW_SLOTS} cells`);
      }
      while (row.length < col) row.push('');
      row[col] = value;
    }
    rows.push(row);
  }
  return rows;
}

// rows: [DATE, FUEL_TYPE, REFINED_COSTS, RETAIL_PRICES_AVG], DATE as d/mm/yyyy and
// prices in NZ cents per litre. Returns the latest day carrying both 91 and diesel.
export function parseNzComComFuel(rows, nowMs = Date.now()) {
  const header = (rows?.[0] ?? []).map(h => String(h).trim().toUpperCase());
  if (header.join('|') !== 'DATE|FUEL_TYPE|REFINED_COSTS|RETAIL_PRICES_AVG') return null;
  const byDay = new Map();
  for (const [date, fuel, , retail] of rows.slice(1)) {
    const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(String(date ?? '').trim());
    if (!m) continue;
    const iso = calendarIsoDate(`${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`);
    if (!iso) continue;
    const day = byDay.get(iso) ?? {};
    // Blank cells read as '' and must stay missing, not become 0.
    day[String(fuel).trim()] = String(retail ?? '').trim() === '' ? NaN : Number(retail);
    byDay.set(iso, day);
  }
  // NZ pump prices run roughly 150-500 c/L; anything far outside means a unit
  // change or a bad cell. Only a day where both prices pass is used, so a bad
  // newest row falls back to the day before instead of publishing a null fuel.
  const plausible = cents => Number.isFinite(cents) && cents >= 50 && cents <= 1000;
  const latest = [...byDay.keys()].sort().reverse().find(iso => plausible(byDay.get(iso)['91']) && plausible(byDay.get(iso).Diesel));
  if (!latest || nowMs - Date.parse(`${latest}T00:00:00Z`) > NZ_MAX_AGE_DAYS * 86_400_000) return null;
  const litre = cents => +(cents / 100).toFixed(4);
  return {
    code: 'NZ', name: 'New Zealand', currency: 'NZD', flag: '🇳🇿',
    gasoline: { localPrice: litre(byDay.get(latest)['91']), grade: 'Regular 91', source: 'comcom.govt.nz', observedAt: latest },
    diesel: { localPrice: litre(byDay.get(latest).Diesel), grade: 'Diesel', source: 'comcom.govt.nz', observedAt: latest },
  };
}

async function fetchComCom(url, accept) {
  const r = await globalThis.fetch(url, { headers: { 'User-Agent': HONEST_UA, Accept: accept }, signal: AbortSignal.timeout(30_000) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r;
}

async function fetchNewZealand() {
  try {
    const page = await withFuelRetry('NZ', () => fetchComCom(COMCOM_FUEL_PAGE, 'text/html'));
    const url = latestComComFuelDataUrl(await page.text());
    if (!url) {
      console.warn('  [NZ] no fuel price data spreadsheet linked from the Commerce Commission page');
      return [];
    }
    console.log(`  [NZ] XLSX: ${url}`);
    const resp = await withFuelRetry('NZ', () => fetchComCom(url, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,*/*'));
    const entry = parseNzComComFuel(readXlsxFirstSheet(new Uint8Array(await resp.arrayBuffer())));
    if (!entry) {
      console.warn('  [NZ] spreadsheet layout changed or latest day older than 35 days');
      return [];
    }
    console.log(`  [NZ] Gasoline=${entry.gasoline?.localPrice} NZD/L, Diesel=${entry.diesel?.localPrice} NZD/L (${entry.gasoline?.observedAt ?? entry.diesel?.observedAt})`);
    return [entry];
  } catch (err) {
    console.warn(`  [NZ] fetchNewZealand error: ${err.message}`);
    return [];
  }
}

async function fetchUK_DESNZ() {
  // Gov.uk DESNZ weekly road fuel prices CSV. Published weekly, covers 2018-present.
  // ULSP = unleaded petrol (gasoline), ULSD = diesel. Prices in pence/litre.
  // URL changes weekly; discover via Content API.
  try {
    console.log('  [GB] Discovering DESNZ CSV URL...');
    // GB is a critical + untolerated source — retry both the discovery call and
    // the CSV fetch so one transient blip doesn't reject the whole publish.
    const apiResp = await withFuelRetry('GB-api', async () => {
      const r = await globalThis.fetch('https://www.gov.uk/api/content/government/statistics/weekly-road-fuel-prices', {
        headers: { 'User-Agent': CHROME_UA }, signal: AbortSignal.timeout(15000),
      });
      if (!r.ok) throw new Error(`Content API HTTP ${r.status}`);
      return r;
    });
    const apiData = await apiResp.json();
    const csvAttach = apiData?.details?.attachments?.find(a => a.content_type?.includes('csv') && a.title?.includes('2018'));
    if (!csvAttach?.url) throw new Error('CSV attachment not found in Content API');

    const csvResp = await withFuelRetry('GB-csv', async () => {
      const r = await globalThis.fetch(csvAttach.url, {
        headers: { 'User-Agent': CHROME_UA }, signal: AbortSignal.timeout(20000),
      });
      if (!r.ok) throw new Error(`CSV HTTP ${r.status}`);
      return r;
    });
    const lines = (await csvResp.text()).split('\n').filter(l => l.trim());
    // Header: Date,ULSP Pump price pence/litre,ULSD Pump price pence/litre,...
    const dataLines = lines.slice(1).filter(l => l.split(',').length >= 3);
    if (!dataLines.length) throw new Error('No data rows in CSV');

    const lastLine = dataLines.at(-1).split(',');
    const dateStr = lastLine[0]?.trim();
    const ulsp = parseFloat(lastLine[1]);
    const ulsd = parseFloat(lastLine[2]);
    const gasPrice = ulsp > 0 ? +(ulsp / 100).toFixed(4) : null;
    const dslPrice = ulsd > 0 ? +(ulsd / 100).toFixed(4) : null;

    // Parse DD/MM/YYYY -> YYYY-MM-DD
    const dm = dateStr?.match(/(\d{2})\/(\d{2})\/(\d{4})/);
    const observedAt = dm ? `${dm[3]}-${dm[2]}-${dm[1]}` : dateStr;

    console.log(`  [GB] ULSP=${gasPrice} GBP/L, ULSD=${dslPrice} GBP/L (${observedAt})`);
    return [{
      code: 'GB', name: 'United Kingdom', currency: 'GBP', flag: '🇬🇧',
      gasoline: gasPrice != null ? { localPrice: gasPrice, grade: 'E10', source: 'gov.uk/desnz', observedAt } : null,
      diesel: dslPrice != null ? { localPrice: dslPrice, grade: 'B7', source: 'gov.uk/desnz', observedAt } : null,
    }];
  } catch (err) {
    console.warn(`  [GB] fetchUK_DESNZ error: ${err.message}`);
    return [];
  }
}

// Retail prices the regional energy feeds already publish under
// energy:regional:<id>:v1 (scripts/_regional-energy-source.mjs, #9893, #10051). Reading
// them from Redis keeps each provider fetched once. ANP backs up fetchBrazil,
// which runs first and wins when it succeeds.
const LITRES_PER_US_GALLON = 3.785411784;
const REGIONAL_FUEL_SOURCES = [
  {
    id: 'mem', code: 'GT', name: 'Guatemala', currency: 'GTQ', flag: '🇬🇹', source: 'mem.gob.gt', maxAgeDays: 21,
    // Averages MEM monitors in Guatemala City, per US gallon.
    gasoline: { area: 'Gasolina Regular; Guatemala City', unit: 'GTQ/gal', grade: 'Regular', perLitre: 1 / LITRES_PER_US_GALLON },
    diesel: { area: 'Diésel; Guatemala City', unit: 'GTQ/gal', grade: 'Diesel', perLitre: 1 / LITRES_PER_US_GALLON },
  },
  {
    // Schedule 1 is Viti Levu within 3 km of a public road, the main schedule.
    id: 'fccc', code: 'FJ', name: 'Fiji', currency: 'FJD', flag: '🇫🇯', source: 'fccc.gov.fj', maxAgeDays: 45,
    gasoline: { area: 'Motor Spirit; Schedule 1', unit: 'FJD/l', grade: 'Motor Spirit' },
    diesel: { area: 'Diesel; Schedule 1', unit: 'FJD/l', grade: 'Diesel' },
  },
  {
    id: 'iccc', code: 'PG', name: 'Papua New Guinea', currency: 'PGK', flag: '🇵🇬', source: 'iccc.gov.pg', maxAgeDays: 45,
    gasoline: { area: 'Petrol; Port Moresby', unit: 'PGK/l', grade: 'Petrol' },
    diesel: { area: 'Diesel; Port Moresby', unit: 'PGK/l', grade: 'Diesel' },
  },
  {
    id: 'anp', code: 'BR', name: 'Brazil', currency: 'BRL', flag: '🇧🇷', source: 'gov.br/anp', maxAgeDays: 21,
    gasoline: { area: 'GASOLINA COMUM', unit: 'BRL/l', grade: 'Regular' },
    diesel: { area: 'OLEO DIESEL', unit: 'BRL/l', grade: 'Diesel' },
  },

  // Batch 3 (#10051). Timor-Leste's ANP lists every station with no national
  // price, so it is served on the energy profile only.
  {
    id: 'qatarenergy', code: 'QA', name: 'Qatar', currency: 'QAR', flag: '🇶🇦', source: 'qatarenergy.qa', maxAgeDays: 45,
    gasoline: { area: 'Gasoline Super', unit: 'QAR/l', grade: 'Super 95' },
    diesel: { area: 'Diesel', unit: 'QAR/l', grade: 'Diesel' },
  },
  {
    id: 'erb', code: 'ZM', name: 'Zambia', currency: 'ZMW', flag: '🇿🇲', source: 'erb.org.zm', maxAgeDays: 45,
    gasoline: { area: 'Petrol', unit: 'ZMW/l', grade: 'Petrol' },
    diesel: { area: 'Diesel', unit: 'ZMW/l', grade: 'Diesel' },
  },
  {
    // The NPA lists every marketer; its average row is the headline.
    id: 'npa', code: 'GH', name: 'Ghana', currency: 'GHS', flag: '🇬🇭', source: 'npa.gov.gh', maxAgeDays: 21,
    gasoline: { area: 'Regular Petrol RON 91; average of OMCs', unit: 'GHS/l', grade: 'RON 91' },
    diesel: { area: 'Diesel; average of OMCs', unit: 'GHS/l', grade: 'Diesel' },
  },
  {
    // Prices are set by joint order and hold until the next one, so the age budget is long.
    id: 'sonabhy', code: 'BF', name: 'Burkina Faso', currency: 'XOF', flag: '🇧🇫', source: 'sonabhy.bf', maxAgeDays: 400,
    gasoline: { area: 'Super 91; Ouagadougou', unit: 'XOF/l', grade: 'Super 91' },
    diesel: { area: 'Gazoil; Ouagadougou', unit: 'XOF/l', grade: 'Diesel' },
  },
  {
    id: 'zera', code: 'ZW', name: 'Zimbabwe', currency: 'USD', flag: '🇿🇼', source: 'zera.co.zw', maxAgeDays: 45,
    gasoline: { area: 'Petrol Blend (E20)', unit: 'USD/l', grade: 'E20' },
    diesel: { area: 'Diesel (D50)', unit: 'USD/l', grade: 'D50' },
  },
  {
    // The DOE monitors Metro Manila by city; the capital's common price is the headline.
    id: 'doe', code: 'PH', name: 'Philippines', currency: 'PHP', flag: '🇵🇭', source: 'doe.gov.ph', maxAgeDays: 21,
    gasoline: { area: 'RON 91; Manila City; common price', unit: 'PHP/l', grade: 'RON 91' },
    diesel: { area: 'Diesel; Manila City; common price', unit: 'PHP/l', grade: 'Diesel' },
  },
  {
    id: 'creg', code: 'CO', name: 'Colombia', currency: 'COP', flag: '🇨🇴', source: 'creg.gov.co', maxAgeDays: 45,
    gasoline: { area: 'Gasolina MC; Bogotá', unit: 'COP/gal', grade: 'Regular', perLitre: 1 / LITRES_PER_US_GALLON },
    diesel: { area: 'ACPM; Bogotá', unit: 'COP/gal', grade: 'Diesel', perLitre: 1 / LITRES_PER_US_GALLON },
  },
  {
    // The Executive's maximum pump prices, which the stations charge.
    id: 'ursea', code: 'UY', name: 'Uruguay', currency: 'UYU', flag: '🇺🇾', source: 'gub.uy/ursea', maxAgeDays: 45,
    gasoline: { area: 'Gasolina Súper 95', unit: 'UYU/l', grade: 'Super 95' },
    diesel: { area: 'Gas Oil 50S', unit: 'UYU/l', grade: 'Diesel 50S' },
  },
  {
    // Western Australia only (#10838): FuelWatch covers no other state, so the
    // row is named for it rather than for Australia.
    id: 'fuelwatch', code: 'AU', name: 'Australia (Western Australia)', currency: 'AUD', flag: '🇦🇺', source: 'FuelWatch (WA)', maxAgeDays: 5,
    gasoline: { area: 'ULP; median of stations', unit: 'AUD/l', grade: 'ULP 91 (WA station median)' },
    diesel: { area: 'Diesel; median of stations', unit: 'AUD/l', grade: 'Diesel (WA station median)' },
  },
  {
    // Median of station declarations (#11154). The peso moves too fast for the
    // static shared fallback rate, so the row needs a live ARS quote.
    id: 'searg', code: 'AR', name: 'Argentina', currency: 'ARS', flag: '🇦🇷', source: 'datos.energia.gob.ar', maxAgeDays: 14, liveFxOnly: true,
    gasoline: { area: 'Nafta (súper) entre 92 y 95 Ron; median of stations', unit: 'ARS/l', grade: 'Súper (92–95 RON)' },
    diesel: { area: 'Gas Oil Grado 2; median of stations', unit: 'ARS/l', grade: 'Grado 2' },
  },
  {
    // Retail-distributor price range midpoint (#11559), not station pump prices.
    // The register covers diesel and industrial fuel oils, so gasoline is omitted.
    id: 'osinergmin', code: 'PE', name: 'Peru (distributor)', currency: 'PEN', flag: '🇵🇪', source: 'osinergmin.gob.pe', maxAgeDays: 14,
    metric: 'fuel.distributor_price',
    gasoline: null,
    diesel: { area: 'Diesel B5 S-50; median of distributors', unit: 'PEN/gal', grade: 'Diesel B5 S-50 (distributor midpoint)', perLitre: 1 / LITRES_PER_US_GALLON },
  },
  {
    // Bangkok reference pump prices (#12061), not a government control price.
    id: 'eppo', code: 'TH', name: 'Thailand', currency: 'THB', flag: '🇹🇭', source: 'eppo.go.th', maxAgeDays: 21,
    gasoline: { area: 'Gasohol 95 E10; Bangkok', unit: 'THB/l', grade: 'Gasohol 95 E10' },
    diesel: { area: 'Diesel; Bangkok', unit: 'THB/l', grade: 'Diesel' },
  },
  {
    // National cash averages from the weekly service-station survey (#12569).
    id: 'anre', code: 'JP', name: 'Japan', currency: 'JPY', flag: '🇯🇵', source: 'enecho.meti.go.jp', maxAgeDays: 21,
    gasoline: { area: 'Regular; national', unit: 'JPY/l', grade: 'Regular' },
    diesel: { area: 'Diesel; national', unit: 'JPY/l', grade: 'Diesel' },
  },
];
export const REGIONAL_FUEL_CURRENCIES = [...new Set(REGIONAL_FUEL_SOURCES.map(s => s.currency))];

// getSharedFxRates fetches only the first five currencies from Yahoo when the shared
// cache lacks them; the rest use SHARED_FX_FALLBACKS. Currencies with no fallback go
// first so their countries are not dropped for want of a rate, then EUR, which prices
// every EU row. (EU rows are all published as EUR, so no BGN quote is needed.)
export const FUEL_FX_CURRENCIES = (() => {
  const all = [...new Set(['EUR', 'MYR', 'MXN', 'PLN', 'CZK', 'DKK', 'HUF', 'RON', 'SEK', 'BRL', 'NZD', 'GBP', 'NOK', 'ISK', 'TWD', 'CAD', ...REGIONAL_FUEL_CURRENCIES])];
  return [...all.filter(c => SHARED_FX_FALLBACKS[c] == null), ...all.filter(c => SHARED_FX_FALLBACKS[c] != null)];
})();

/** Accept a real observation day within its source's age limit, never a future day. */
function fuelDateIsFresh(date, maxAgeDays, nowMs) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date ?? '')) return false;
  const ms = Date.parse(`${date}T00:00:00Z`);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === date
    && ms <= nowMs && nowMs - ms <= maxAgeDays * 86400000;
}

/** Read the newest SSB month in NOK/l, retaining its month start and publication lag. */
export function parseNorwayFuel(data, nowMs = Date.now()) {
  // PxWeb JSON keys follow the declared dimension order; never assume row order.
  const dimensions = data?.columns?.filter(c => c.type !== 'c').map(c => c.code);
  if (dimensions?.length !== 2 || !dimensions.includes('PetroleumProd') || !dimensions.includes('Tid')
    || data.columns.find(c => c.type === 'c')?.code !== 'Priser' || !Array.isArray(data.data)) return null;
  const productIndex = dimensions.indexOf('PetroleumProd'), monthIndex = dimensions.indexOf('Tid');
  const rows = data.data.filter(r => /^\d{4}M(0[1-9]|1[0-2])$/.test(r.key?.[monthIndex] ?? ''));
  // Keep the actual month start as observedAt. Age from month end accommodates
  // SSB's monthly cadence and roughly three-week publication lag.
  const latest = rows.map(r => r.key[monthIndex]).sort().at(-1);
  if (!latest) return null;
  const [year, month] = latest.split('M').map(Number);
  const monthEnd = new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);
  if (!fuelDateIsFresh(monthEnd, 65, nowMs)) return null;
  const observedAt = `${year}-${String(month).padStart(2, '0')}-01`;
  const pick = (product, grade) => {
    const raw = rows.find(r => r.key[productIndex] === product && r.key[monthIndex] === latest)?.values?.[0];
    const price = raw == null || String(raw).trim() === '' ? NaN : Number(raw);
    return Number.isFinite(price) && price >= 5 && price <= 60
      ? { localPrice: price, grade, source: 'Statistics Norway (SSB), table 09654', observedAt } : null;
  };
  const gasoline = pick('031', 'RON95 (monthly mean)'), diesel = pick('035', 'Diesel (monthly mean)');
  return gasoline || diesel ? { code: 'NO', name: 'Norway', currency: 'NOK', flag: '🇳🇴', gasoline, diesel } : null;
}

/** Query SSB table 09654 for the latest three petrol/diesel months without credentials. */
export async function fetchNorway() {
  const response = await globalThis.fetch('https://data.ssb.no/api/v0/en/table/09654', {
    method: 'POST', headers: { 'User-Agent': CHROME_UA, 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(20000),
    body: JSON.stringify({ query: [
      { code: 'PetroleumProd', selection: { filter: 'item', values: ['031', '035'] } },
      { code: 'ContentsCode', selection: { filter: 'item', values: ['Priser'] } },
      { code: 'Tid', selection: { filter: 'top', values: ['3'] } },
    ], response: { format: 'json' } }),
  });
  if (!response.ok) throw new Error(`SSB HTTP ${response.status}`);
  const entry = parseNorwayFuel(await response.json());
  return entry ? [entry] : [];
}

// Statistics Canada table 18-10-0001-01, Canada, regular unleaded at self-service
// stations (#10838). StatCan publishes diesel for 18 cities but not for Canada, so
// the row carries gasoline only rather than a city's diesel price.
export const STATCAN_FUEL_VECTOR_ID = 1352087861;

/** Read the newest monthly Canada average in cents/l as CAD/l, dated to its month start. */
export function parseCanadaFuel(doc, nowMs = Date.now()) {
  const latest = parseVectorSeries(doc, STATCAN_FUEL_VECTOR_ID).points.at(-1);
  if (!latest || !/^\d{4}-\d{2}-01$/.test(latest.refPer)) return null;
  const [year, month] = latest.refPer.split('-').map(Number);
  // Age from month end: StatCan releases a month about six weeks after it starts.
  const monthEnd = new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);
  if (!fuelDateIsFresh(monthEnd, 65, nowMs)) return null;
  const price = latest.value / 100;
  if (!(price >= 0.5 && price <= 5)) return null;
  return {
    code: 'CA', name: 'Canada', currency: 'CAD', flag: '🇨🇦',
    gasoline: { localPrice: +price.toFixed(4), grade: 'Regular unleaded (self-serve, monthly mean)', source: 'Statistics Canada, table 18-10-0001-01', observedAt: latest.refPer },
    diesel: null,
  };
}

/** Query the WDS for the last three months; StatCan refuses Railway egress, so proxy exits back up the direct request. */
export async function fetchCanada({ fetchFn, proxyAuth = resolveProxyForConnect(), nowMs = Date.now() } = {}) {
  const doc = await fetchApprovedWdsJson(WDS_VECTORS_URL, {
    method: 'POST',
    body: JSON.stringify([{ vectorId: STATCAN_FUEL_VECTOR_ID, latestN: 3 }]),
    cacheKey: `statcan-wds:fuel:${STATCAN_FUEL_VECTOR_ID}`,
    proxyAuth,
    ...(fetchFn ? { fetchFn } : {}),
  });
  const entry = parseCanadaFuel(doc, nowMs);
  return entry ? [entry] : [];
}

/** Average ordinary ISK/l station prices using the pinned file revision as the data date. */
export function parseIcelandFuel(data, revisionDate, nowMs = Date.now()) {
  const observedAt = revisionDate?.slice(0, 10);
  if (!fuelDateIsFresh(observedAt, 14, nowMs) || !Array.isArray(data?.stations)) return null;
  // Ordinary pump prices only; discount/key-card prices are not generally available.
  const mean = (field, grade) => {
    const prices = data.stations.map(s => s[field]).filter(v => Number.isFinite(v) && v >= 50 && v <= 600);
    return prices.length ? { localPrice: +(prices.reduce((a, b) => a + b, 0) / prices.length).toFixed(4),
      grade, source: 'Gasvaktin (community; station mean)', observedAt } : null;
  };
  const gasoline = mean('bensin95', 'RON95'), diesel = mean('diesel', 'Diesel');
  return gasoline || diesel ? { code: 'IS', name: 'Iceland', currency: 'ISK', flag: '🇮🇸', gasoline, diesel } : null;
}

/** Fetch Gasvaktin at a dated Git revision, omitting it when ISK conversion is unavailable. */
export async function fetchIceland(fxRates) {
  // ISK has no static shared fallback. Do not count a source as successful when
  // neither price can be converted; the cold-cache FX budget requests ISK first.
  if (!(fxRates.ISK > 0)) return [];
  const commits = await fetchDirect('https://api.github.com/repos/gasvaktin/gasvaktin/commits?path=vaktin/gas.min.json&per_page=1',
    { timeoutMs: 20000, accept: 'application/vnd.github+json' });
  const revision = (await commits.json())?.[0];
  if (!/^[a-f0-9]{40}$/.test(revision?.sha ?? '')) throw new Error('Gasvaktin revision missing');
  // Pin content to its date: fetching master after commit discovery could race an update.
  const response = await fetchDirect(`https://raw.githubusercontent.com/gasvaktin/gasvaktin/${revision.sha}/vaktin/gas.min.json`,
    { timeoutMs: 20000, accept: 'application/json' });
  const entry = parseIcelandFuel(await response.json(), revision.commit?.committer?.date);
  return entry ? [entry] : [];
}

/** Derive a weekly TWD/l mean weighted by group report counts; reject unusable surveys. */
export function parseTaiwanFuel(payload, oil, nowMs = Date.now()) {
  const data = payload?.data;
  if (payload?.res !== '01' || !Array.isArray(data?.gasoline)
    || !data.title?.includes(oil === '01' ? '92無鉛汽油' : '柴油')) return null;
  const period = /^(\d{4})\/(\d{2})\/(\d{2}) ~ (\d{4})\/(\d{2})\/(\d{2})$/.exec(data.start ?? '');
  if (!period) return null;
  const start = period.slice(1, 4).join('-'), observedAt = period.slice(4, 7).join('-');
  if (!fuelDateIsFresh(start, 28, nowMs) || !fuelDateIsFresh(observedAt, 21, nowMs)
    || Date.parse(observedAt) - Date.parse(start) !== 6 * 86400000) return null;
  // Weight all surveyed groups by reports, rather than averaging county means
  // or treating the mainland-only Aavg as a national price. B/C can be absent.
  let total = 0, count = 0;
  for (const group of ['A', 'B', 'C']) {
    const n = data[`${group}num`], price = data[`${group}avg`];
    if (!Number.isInteger(n) || n < 0) return null;
    if (n === 0) continue;
    if (!Number.isFinite(price) || price < 5 || price > 100) return null;
    total += price * n;
    count += n;
  }
  return count ? { localPrice: +(total / count).toFixed(4), grade: oil === '01' ? 'RON92 (survey mean)' : 'Diesel (survey mean)',
    source: 'Taiwan MOEA Energy Administration oil111', observedAt } : null;
}

/** Retry each oil111 grade independently so one outage cannot discard the other grade. */
export async function fetchTaiwan({ baseDelayMs } = {}) {
  const results = await Promise.allSettled(['01', '04'].map(oil => withFuelRetry(`TW-${oil}`, async () => {
    const body = new FormData();
    body.set('unit', 'week'); body.set('oil', oil); body.set('start', 'lastone');
    const response = await globalThis.fetch('https://www2.moeaea.gov.tw/oil111/Gasoline/CountyCityAvg/load', {
      method: 'POST', body, headers: { 'User-Agent': CHROME_UA }, signal: AbortSignal.timeout(20000),
    });
    if (!response.ok) throw new Error(`Taiwan oil111 HTTP ${response.status}`);
    return parseTaiwanFuel(await response.json(), oil);
  }, { baseDelayMs })));
  const [gasoline, diesel] = results.map((result, i) => {
    if (result.status === 'fulfilled') return result.value;
    console.warn(`  [TW-${['01', '04'][i]}] request failed: ${result.reason?.message ?? result.reason}`);
    return null;
  });
  return gasoline || diesel ? [{ code: 'TW', name: 'Taiwan', currency: 'TWD', flag: '🇹🇼', gasoline, diesel }] : [];
}

// snapshots maps a feed id to its cached record (or null). Returns fuel-panel
// entries with each fuel's newest retail price, or none when it is stale, its
// unit changed or the record belongs to another feed.
export function regionalFuelEntries(snapshots, nowMs = Date.now()) {
  const entries = [];
  for (const src of REGIONAL_FUEL_SOURCES) {
    const record = snapshots?.[src.id];
    if (record?.sourceId !== src.id || !Array.isArray(record.observations)) continue;
    const metric = src.metric ?? 'fuel.retail_price';
    const pick = fuel => {
      if (!fuel) return null;
      const newest = record.observations
        .filter(p => p?.metric === metric && p.area === fuel.area && p.unit === fuel.unit
          && Number.isFinite(p.value) && p.value > 0 && calendarIsoDate(p.period))
        .sort((a, b) => b.period.localeCompare(a.period))[0];
      if (!newest || nowMs - Date.parse(`${newest.period}T00:00:00Z`) > src.maxAgeDays * 86400000) return null;
      return { localPrice: +(newest.value * (fuel.perLitre ?? 1)).toFixed(4), grade: fuel.grade, source: src.source, observedAt: newest.period };
    };
    const gasoline = pick(src.gasoline), diesel = pick(src.diesel);
    if (!gasoline && !diesel) continue;
    entries.push({ code: src.code, name: src.name, currency: src.currency, flag: src.flag, gasoline, diesel });
  }
  return entries;
}

// GTQ, FJD and PGK have no shared fallback rate. Without a live quote a row
// would publish with no USD price, so it is left out. A liveFxOnly source also
// refuses the static fallback, which getSharedFxRates lists in fallbackCurrencies.
export function regionalFuelHasUsableFx(entry, fxRates) {
  const src = REGIONAL_FUEL_SOURCES.find(s => s.code === entry.code);
  if (src?.liveFxOnly) return fxRates[entry.currency] > 0 && !fxRates.fallbackCurrencies?.includes(entry.currency);
  return Boolean(fxRates[entry.currency] ?? SHARED_FX_FALLBACKS[entry.currency]);
}

async function fetchRegionalFuel(fxRates) {
  const snapshots = {};
  for (const { id } of REGIONAL_FUEL_SOURCES) snapshots[id] = await readSeedSnapshot(`energy:regional:${id}:v1`);
  const entries = regionalFuelEntries(snapshots).filter(e => {
    if (regionalFuelHasUsableFx(e, fxRates)) return true;
    console.warn(`  [${e.code}] no live ${e.currency}/USD rate — skipping`);
    return false;
  });
  for (const e of entries) console.log(`  [${e.code}] Gasoline=${e.gasoline?.localPrice} ${e.currency}/L (${e.gasoline?.observedAt}), Diesel=${e.diesel?.localPrice} ${e.currency}/L (${e.diesel?.observedAt}) via ${e.gasoline?.source ?? e.diesel?.source}`);
  return entries;
}

// Pure helpers exported for unit testing. Must stay above the isMain guard
// so `import` from tests doesn't trigger the imperative seed run below.

// Extract per-station MXN/L prices from the CRE XML feed. Used by fetchMexico.
// Filters to the sane range (5..100 MXN/L) to drop placeholder/test rows.
export function parseCREStationPrices(xml) {
  const re = (type) => new RegExp(`<gas_price\\s+type="${type}">([\\d.]+)</gas_price>`, 'g');
  const collect = (type) => [...xml.matchAll(re(type))].map(m => parseFloat(m[1]))
    .filter(v => Number.isFinite(v) && v > 5 && v < 100);
  return { regular: collect('regular'), diesel: collect('diesel') };
}

// Sources whose failure must not gate publish. Brazil ANP (gov.br) is
// unreachable from Railway IPs both ways: Decodo proxy 403s all .gov.br
// CONNECTs by policy, and direct fetch fails undici TLS handshake. Until a
// working route is found, gating publish on Brazil's freshness means every
// run exits 1 → Railway "Deployment crashed" banner + STALE_SEED flip.
//
// New Zealand stays tolerated: MBIE's weekly CSV went behind an Incapsula JS
// bot wall ~2026-05-20 (#4010) and gating on NZ left the whole snapshot stale
// for 12 days. NZ now comes from the Commerce Commission's fortnightly data
// spreadsheet, which has no wall, but one regulator file published every two
// weeks is still not worth failing a 35-country publish over.
// Regional feeds (FJ, PG, GT and the ANP backup for BR) come from other
// seeders' Redis keys. A missing or stale feed drops those rows but must not
// block the multi-country snapshot.
// These additions are optional coverage: outages/stale data omit their rows and
// remain visible in failedSources/allSourcesFresh without blocking core coverage.
const TOLERATED_FAILURES = new Set(['Spain-Minetur', 'Brazil', 'New Zealand', 'Regional feeds', 'Norway-SSB', 'Iceland-Gasvaktin', 'Taiwan-MOEA', 'Canada-StatCan']);

// Publish gate. Exported so tests can lock in the contract.
//
// All entries in `countries` are FRESH from this run (no stale-carry-forward —
// that was removed after review: carrying previous-week's data as if current
// created a freshness bug because the proto/UI have no badge for staleness).
// A degraded run that can't meet this gate fails publish; the 10-day cache TTL
// serves the last healthy snapshot and health flips to STALE_SEED after its
// maxStaleMin window.
//
// Contract:
//   - ≥30 countries (EU-CSV alone is 27 + at least 3 of US/GB/MY/BR/MX/NZ).
//   - US + GB + MY present (each uniquely covers a non-EU region).
//   - No untolerated failed sources — partial failures of critical regions
//     must not publish as healthy, but TOLERATED_FAILURES (e.g. structurally
//     unreachable Brazil ANP) don't gate publish.
export function validateFuel(d) {
  const codes = new Set((d?.countries ?? []).map(c => c.code));
  const total = d?.countries?.length ?? 0;
  const criticalPresent = ['US', 'GB', 'MY'].every(code => codes.has(code));
  const untoleratedFailures = Array.isArray(d?.failedSources)
    ? d.failedSources.filter(name => !TOLERATED_FAILURES.has(name))
    : [];
  return total >= 30 && criticalPresent && untoleratedFailures.length === 0;
}

/** Merge usable prices by source priority; return whether this entry has any valid USD price. */
export function mergeFuelCountry(countryMap, entry, fxRates) {
  const { code, name, currency, flag, gasoline: gas, diesel: dsl } = entry;
  const existing = countryMap.get(code) ?? { code, name, currency, flag, gasoline: null, diesel: null, fxRate: 0 };
  const fxRate = currency === 'USD' ? 1 : (fxRates[currency] ?? SHARED_FX_FALLBACKS[currency] ?? 0);
  let validEntry = false;

  if (gas != null) {
    const usdPrice = gas.usdPrice ?? toUsdPerLiter(gas.localPrice, currency, fxRates);
    if (isSaneUsd(usdPrice)) {
      validEntry = true;
      if (existing.gasoline == null) existing.gasoline = { ...gas, usdPrice };
    } else if (usdPrice != null) {
      console.warn(`  [SANITY] ${code} gasoline USD/L=${usdPrice} out of range — dropping`);
    }
  }
  if (dsl != null) {
    const usdPrice = dsl.usdPrice ?? toUsdPerLiter(dsl.localPrice, currency, fxRates);
    if (isSaneUsd(usdPrice)) {
      validEntry = true;
      if (existing.diesel == null) existing.diesel = { ...dsl, usdPrice };
    } else if (usdPrice != null) {
      console.warn(`  [SANITY] ${code} diesel USD/L=${usdPrice} out of range — dropping`);
    }
  }
  if (validEntry) {
    existing.fxRate = fxRate;
    countryMap.set(code, existing);
  }
  return validEntry;
}

async function collectFuelPrices() {
const prevSnapshot = await readSeedSnapshot(`${CANONICAL_KEY}:prev`, { strict: true }).catch(err => {
  console.warn(`  [WoW] Could not read previous snapshot: ${err.message}`);
  return undefined;
});

const fxSymbols = {};
for (const ccy of FUEL_FX_CURRENCIES) {
  fxSymbols[ccy] = `${ccy}USD=X`;
}

const fxRates = await getSharedFxRates(fxSymbols, SHARED_FX_FALLBACKS);
console.log('  [FX] Rates loaded:', Object.keys(fxRates).join(', '));

const fetchResults = await Promise.allSettled([
  fetchMalaysia(),
  fetchMexico(),
  fetchUS_EIA(),
  fetchSpain(), // The EU bulletin can fill gaps in the national feed.
  fetchEU_CSV(),
  fetchBrazil(),
  fetchNewZealand(),
  fetchUK_DESNZ(),
  fetchRegionalFuel(fxRates),
  withFuelRetry('NO', fetchNorway),
  withFuelRetry('IS', () => fetchIceland(fxRates)),
  fetchTaiwan(),
  fetchCanada().catch(err => { console.warn(`  [CA] fetchCanada error: ${err.message}`); return []; }),
]);

const sourceNames = ['Malaysia', 'Mexico', 'US-EIA', 'Spain-Minetur', 'EU-CSV', 'Brazil', 'New Zealand', 'UK-DESNZ', 'Regional feeds', 'Norway-SSB', 'Iceland-Gasvaktin', 'Taiwan-MOEA', 'Canada-StatCan'];
let successfulSources = 0;
const failedSources = [];

const countryMap = new Map();

for (let i = 0; i < fetchResults.length; i++) {
  const result = fetchResults[i];
  const name = sourceNames[i];
  const accepted = result.status === 'fulfilled'
    ? result.value.filter(entry => mergeFuelCountry(countryMap, entry, fxRates)) : [];
  if (accepted.length > 0) {
    successfulSources++;
    console.log(`  [SOURCE] ${name}: ${accepted.length} countries`);
  } else {
    failedSources.push(name);
    if (result.status === 'rejected') {
      console.warn(`  [SOURCE] ${name}: rejected — ${result.reason?.message || result.reason}`);
    } else {
      console.warn(`  [SOURCE] ${name}: 0 countries`);
    }
  }
}

// Stale-carry-forward was removed after review: it inserted week-old data
// into the published payload with a `stale:true` field that no proto schema
// or panel knew how to render, so BR/MX/NZ carried-forward entries would
// display as ordinary current prices. That's a freshness bug, not resilience.
//
// Instead: on partial failure, the strict validator (≥30 countries + US/GB/MY
// + no failed sources) rejects the publish. The 10-day cache TTL keeps the
// last healthy snapshot serving the panel, and health flips to STALE_SEED
// once maxStaleMin is exceeded — a correct, visible failure signal.
if (failedSources.length > 0) {
  const untolerated = failedSources.filter(n => !TOLERATED_FAILURES.has(n));
  if (untolerated.length > 0) {
    console.warn(`  [DEGRADED] ${failedSources.length} source(s) failed this run (${untolerated.length} untolerated) — publish will be rejected by validator, previous snapshot will continue serving until cache TTL`);
  } else {
    console.warn(`  [DEGRADED] ${failedSources.length} tolerated source(s) failed (${failedSources.join(', ')}) — publishing without them`);
  }
}

const countries = Array.from(countryMap.values());

// Coverage warnings — log but always publish what we have
if (countries.length < MIN_COUNTRIES) {
  console.warn(`  [COVERAGE] Only ${countries.length} countries (min=${MIN_COUNTRIES}) — publishing anyway`);
}
if (prevSnapshot?.countries?.length) {
  const prevCount = prevSnapshot.countries.length;
  const dropPct = (prevCount - countries.length) / prevCount * 100;
  if (dropPct > MAX_DROP_PCT) {
    console.warn(`  [COVERAGE] Drop: was ${prevCount}, now ${countries.length} (${dropPct.toFixed(1)}% drop) — publishing anyway`);
  }
}

// Compute WoW per fuel entry
const fetchedAt = Date.now();
const prevAge = fetchedAt - Date.parse(prevSnapshot?.fetchedAt);
const hasBaseline = Array.isArray(prevSnapshot?.countries) && prevSnapshot.countries.length > 0 && prevAge >= 0;
const prevTooRecent = hasBaseline && prevAge < MIN_WOW_AGE_MS;

if (prevTooRecent) {
  console.warn(`  [WoW] Skipping WoW — previous snapshot is only ${Math.round(prevAge / 3600000)}h old (need 144h+)`);
}

const wowAvailable = hasBaseline && !prevTooRecent;

if (wowAvailable) {
  const prevMap = new Map(prevSnapshot.countries.map(c => [c.code, c]));
  for (const country of countries) {
    const prev = prevMap.get(country.code);
    if (!prev) continue;

    // Spain's national station mean and EU bulletin use different methods.
    const compareGasoline = country.code !== 'ES' || country.gasoline?.source === prev.gasoline?.source;
    const compareDiesel = country.code !== 'ES' || country.diesel?.source === prev.diesel?.source;
    if (compareGasoline && country.gasoline && prev.gasoline?.usdPrice > 0 && country.gasoline.usdPrice > 0) {
      const raw = +((country.gasoline.usdPrice - prev.gasoline.usdPrice) / prev.gasoline.usdPrice * 100).toFixed(2);
      if (Math.abs(raw) > WOW_ANOMALY_THRESHOLD) {
        console.warn(`  [WoW] ANOMALY ${country.flag} ${country.name} gasoline: ${raw}% — omitting`);
      } else {
        country.gasoline.wowPct = raw;
      }
    }
    if (compareDiesel && country.diesel && prev.diesel?.usdPrice > 0 && country.diesel.usdPrice > 0) {
      const raw = +((country.diesel.usdPrice - prev.diesel.usdPrice) / prev.diesel.usdPrice * 100).toFixed(2);
      if (Math.abs(raw) > WOW_ANOMALY_THRESHOLD) {
        console.warn(`  [WoW] ANOMALY ${country.flag} ${country.name} diesel: ${raw}% — omitting`);
      } else {
        country.diesel.wowPct = raw;
      }
    }
  }
}

// All entries are fresh this run (carry-forward removed).
const withGasoline = countries.filter(c => c.gasoline?.usdPrice > 0);
const withDiesel = countries.filter(c => c.diesel?.usdPrice > 0);

const cheapestGasoline = withGasoline.length
  ? withGasoline.reduce((a, b) => a.gasoline.usdPrice < b.gasoline.usdPrice ? a : b).code
  : '';
const cheapestDiesel = withDiesel.length
  ? withDiesel.reduce((a, b) => a.diesel.usdPrice < b.diesel.usdPrice ? a : b).code
  : '';
const mostExpensiveGasoline = withGasoline.length
  ? withGasoline.reduce((a, b) => a.gasoline.usdPrice > b.gasoline.usdPrice ? a : b).code
  : '';
const mostExpensiveDiesel = withDiesel.length
  ? withDiesel.reduce((a, b) => a.diesel.usdPrice > b.diesel.usdPrice ? a : b).code
  : '';

const allSourcesFresh = failedSources.length === 0;
const untoleratedFailures = failedSources.filter(name => !TOLERATED_FAILURES.has(name));
const publishBlocking = untoleratedFailures.length > 0;
console.log(`\n  Summary: ${countries.length} countries, ${successfulSources}/${sourceNames.length} sources`);
if (publishBlocking) console.warn(`  [FRESHNESS] Failed sources this run: ${failedSources.join(', ')} — publish will be rejected, prev snapshot keeps serving`);
else if (!allSourcesFresh) console.warn(`  [FRESHNESS] Tolerated failures this run: ${failedSources.join(', ')} — publishing without them`);
console.log(`  Cheapest gasoline: ${cheapestGasoline}, Cheapest diesel: ${cheapestDiesel}`);
console.log(`  Most expensive gasoline: ${mostExpensiveGasoline}, Most expensive diesel: ${mostExpensiveDiesel}`);

const snapshot = {
  countries,
  fetchedAt: new Date(fetchedAt).toISOString(),
  cheapestGasoline,
  cheapestDiesel,
  mostExpensiveGasoline,
  mostExpensiveDiesel,
  wowAvailable,
  prevFetchedAt: wowAvailable ? (prevSnapshot.fetchedAt ?? '') : '',
  sourceCount: successfulSources,
  totalSources: sourceNames.length,
  failedSources,
  countryCount: countries.length,
  allSourcesFresh,
};
return { snapshot, rotatePrev: prevSnapshot !== undefined && !prevTooRecent };
}

async function main() {
  const declareRecords = data => data.countries.length;
  const source = { sourceVersion: 'multi-source-fuel-prices-v1', schemaVersion: 1 };

  await runSeed('economic', 'fuel-prices', CANONICAL_KEY, collectFuelPrices, {
    ttlSeconds: CACHE_TTL,
    publishTransform: ({ snapshot }) => snapshot,
    async beforePublish({ snapshot: data }) {
      const mexico = data.countries.find(country => country.code === 'MX');
      if (!mexico) return;
      // The canonical snapshot contains the last published average. The WoW
      // snapshot can lag it when runs publish less than six days apart.
      const previous = await readSeedSnapshot(CANONICAL_KEY, { strict: true });
      const previousMexico = previous?.countries?.find(country => country.code === 'MX');
      const now = Date.parse(data.fetchedAt);
      if (Date.parse(previous?.fetchedAt) > now) {
        throw new Error('A newer fuel-price snapshot has already been published');
      }
      const today = data.fetchedAt.slice(0, 10);
      for (const grade of ['gasoline', 'diesel']) {
        const fuel = mexico[grade];
        const prior = previousMexico?.[grade] ?? previous?.mexicoMissingGrades?.[grade];
        const hasBaseline = prior?.source === CRE_SOURCE && Number.isFinite(prior.localPrice)
          && fuelDateIsFresh(prior.observedAt, Infinity, now);
        if (fuel) {
          fuel.observedAt = hasBaseline && prior.localPrice === fuel.localPrice ? prior.observedAt : today;
        } else if (hasBaseline) {
          // Keep the baseline in the same atomic snapshot while the public grade is null.
          data.mexicoMissingGrades ??= {};
          data.mexicoMissingGrades[grade] = {
            localPrice: prior.localPrice, observedAt: prior.observedAt, source: prior.source,
          };
        }
      }
    },
    validateFn: validateFuel,
    emptyDataIsFailure: true,
    recordCount: declareRecords,
    declareRecords,
    ...source,
    maxStaleMin: 10080,
    async afterPublish({ snapshot: data, rotatePrev }, { recordCount, lockFence }) {
      if (!rotatePrev) return;
      await writeExtraKey(`${CANONICAL_KEY}:prev`, data, CACHE_TTL * 2, {
        ...source,
        fetchedAt: Date.parse(data.fetchedAt),
        recordCount,
        state: 'OK',
      }, { lockFence });
    },
  });
}

if (process.argv[1]?.endsWith('seed-fuel-prices.mjs')) {
  main().catch((err) => {
    const cause = err.cause ? ` (cause: ${err.cause.message || err.cause.code || err.cause})` : '';
    console.error('FATAL:', (err.message || err) + cause);
    process.exit(1);
  });
}

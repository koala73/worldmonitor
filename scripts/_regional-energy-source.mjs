import feeds from './shared/regional-energy-feeds.json' with { type: 'json' };
import { readFileSync } from 'node:fs';
import { checkServerIdentity, rootCertificates } from 'node:tls';
import { Agent, buildConnector, fetch as undiciFetch } from 'undici';
import { getOptionalUpstashCreds, upstashCommand } from './_upstash-rest.mjs';
import { assertZipExpansionWithin } from './_zip-expansion.mjs';
import {
  parsePgcb, parseNiso, parseCammesa, parseEskom, parseOns, parseAnpTrade,
  parseAnpPriceRows, parsePetrobangla, parseGse, pdfItems, pdfAllItems,
  discoverEskomCsv, discoverGsePdf, discoverPetrobanglaPdf, buildFeedSnapshot, inEffect, effectiveAt,
  discoverEvnPost, parseEvn,
  KOREM_FIXED_URLS, koremEnergySeriesUrl, koremLastDateUrl, koremCtUrls, parseKorem,
  COES_DEMAND_URL, coesDemandBody, parseCoes,
  ICCC_INDEX_URL, discoverPngFuelPosts, parsePngFuelPost,
  FCCC_INDEX_URL, discoverFijiFuelPdfs, parseFijiFuel,
  MEM_MAX_UPLOADS_PER_MONTH, memUploadFolders, memWorkbookUrl, parseMemPriceRows,
  localDay, previousDay, emsLoadUrl, emsJson, parseEmsLive, parseEmsConsolidated,
  NOSBIH_AJAX_URL, nosbihForm, parseNosbih, MEPSO_HOME_URL, discoverMepsoPdfs, parseMepso,
} from './lib/regional-energy-feeds.mjs';
import {
  QATARENERGY_PDF_URL, parseQatarFuel,
  ERB_INDEX_URL, discoverErbBuildUps, parseErbBuildUp,
  NPA_DOCUMENTS_URL, NPA_INDUSTRY_DATA_URL, discoverNpaWorkbook, npaListingRegresses, parseNpaExPumpRows, parseNpaPriceFloors,
  SONABHY_PAGE_URL, SONABHY_API_HOSTS, discoverSonabhyState, discoverSonabhyApi, parseSonabhyTariffs,
  ZERA_HOME_URL, parseZeraPrices,
  DOE_HOST, DOE_MEDIA_HOST, DOE_NCR_PAGE_URL, discoverDoeNcrPdfs, parseDoeNcrPrices,
  ANPTL_INDEX_URL, discoverAnpTlPosts, discoverAnpTlPdf, parseAnpTlStations,
  CREG_PAGE_URL, parseCregPrices,
  URSEA_TOPIC_URL, discoverUrseaPages, parseUrseaMaximumPrices, parseUrseaReferencePrices,
  FUELWATCH_HOST, fuelWatchCsvUrls, parseFuelWatchPrices,
  SEARG_CSV_URL, parseSeArgentinaPrices,
  OIL111_HOST, OIL111_REQUESTS, parseOil111Survey,
  OSINERGMIN_HOST, OSINERGMIN_CSV_URL, parseOsinergminPrices,
  EPPO_HOST, EPPO_MEDIA_URL, discoverEppoWorkbook, parseEppoRows,
  ANRE_HOST, ANRE_RESULTS_URL, ANRE_PREFECTURE_SHEET, ANRE_FETCH_HEADERS, discoverAnreWorkbook, parseAnrePrices,
  assertAnreSurveyCurrent,
} from './lib/regional-fuel-feeds.mjs';

const USER_AGENT = 'WorldMonitor/1.0 (+https://www.worldmonitor.app)';
// The ANP national price sheet uses about a dozen columns, MEM's ten.
const SHEET_COLUMNS = 64;
const DOWNLOAD_HOSTS = new Set([
  'erp.powergrid.gov.bd', 'petrobangla.org.bd', 'www.niggrid.org',
  'www.eskom.co.za', 'api.cammesa.com', 'admin.gse.com.ge',
  'dados.ons.org.br', 'ons-aws-prod-opendata.s3.amazonaws.com',
  'www.gov.br', 'objectstorage.ap-dcc-gazipur-1.oraclecloud15.com',
  'evn.com.vn', 'portal.korem.kz', 'www.coes.org.pe',
  'iccc.gov.pg', 'fccc.gov.fj', 'mem.gob.gt',
  'www.qatarenergy.qa', 'www.erb.org.zm', 'npa.gov.gh', 'www.sonabhy.bf', ...SONABHY_API_HOSTS,
  'www.zera.co.zw', DOE_HOST, DOE_MEDIA_HOST, 'www.anp.tl', 'creg.gov.co', 'www.gub.uy',
  FUELWATCH_HOST,
  'datos.energia.gob.ar',
  OIL111_HOST,
  OSINERGMIN_HOST,
  EPPO_HOST,
  ANRE_HOST,
  'transparency.ems.rs', 'www.nosbih.ba', 'www.mepso.com.mk',
]);
// NOS BiH answers its AJAX POST over HTTP/1.1 with neither a length nor
// chunking, so the body ends only when the connection closes. On a kept-alive
// connection it never does (measured 2026-11-26: curl --http1.1 hangs, the same
// request with Connection: close returns in 0.5 s).
const CLOSE_AFTER_RESPONSE = new Set(['www.nosbih.ba']);
const ANP_PRICE_PAGE_URLS = ['precos', 'arquivos-precos'].map(dir => `https://www.gov.br/anp/pt-br/assuntos/precos-e-defesa-da-concorrencia/${dir}/levantamento-de-precos-de-combustiveis-ultimas-semanas-pesquisadas`);
export const regionalEnergyKey = id => `energy:regional:${id}:v1`;
export const regionalEnergyMetaKey = id => `seed-meta:energy:regional-${id}`;
const issuerAgents = new Map();
// @railway-runtime-dependency ./data/regional-energy/nosbih-issuer.pem
// @railway-runtime-dependency ./data/regional-energy/pgcb-issuer.pem
// @railway-runtime-dependency ./data/regional-energy/petrobangla-issuer.pem

// Owner-approved, time-boxed exceptions for a provider whose certificate has
// expired. ZERA's *.zera.co.zw certificate (RapidSSL, serial
// 04B2C5AC5AAE081820F1B5D38DB8A02E) expired on 2026-12-02 and was still being
// served on 2026-12-08 (#11967). Its chain verified cleanly as of 2026-11-30, so
// expiry is its only fault. The allowance accepts exactly that certificate,
// only for an expiry error, and lapses on `until`; after that the feed fails
// TLS again and health reports it stale.
export const EXPIRED_CERT_ALLOWANCES = {
  'www.zera.co.zw': {
    fingerprint256: '91:15:2E:4E:54:E2:B0:44:BE:36:6D:09:1A:E3:CB:75:C2:93:B3:32:39:5F:20:85:9D:09:15:0A:12:0C:53:01',
    until: Date.parse('2027-01-07T00:00:00Z'),
  },
};
const allowanceAgents = new Map();

function expiredCertProblem(socket, { hostname, fingerprint256, until, nowMs }) {
  // No error means Node's chain and hostname checks both passed (a renewed
  // certificate): nothing to excuse.
  const error = socket.authorizationError;
  if (!error) return null;
  const code = String(error?.code ?? error);
  const fail = (message, errCode = code) => Object.assign(new Error(message), { code: errCode });
  if (nowMs >= until) return fail(`${hostname} expired-certificate allowance ended ${new Date(until).toISOString().slice(0, 10)} (${code})`);
  if (code !== 'CERT_HAS_EXPIRED') return fail(`${hostname} TLS verification failed: ${code}`);
  // Node reports a single verification error, and expiry hides any other
  // fault in the chain. The fingerprint pin is therefore the trust anchor: a
  // server can only complete the handshake with this exact certificate by
  // holding its private key.
  const cert = socket.getPeerCertificate();
  if (cert?.fingerprint256 !== fingerprint256) return fail(`${hostname} certificate does not match the pinned expired certificate`);
  // Node skips the hostname check once chain verification fails, so run it here.
  return checkServerIdentity(hostname, cert) ?? null;
}

// An undici Agent that tolerates one pinned, expired certificate for
// `hostname`. TLS sessions are not cached, so every connection is re-checked.
// `ca` replaces the trust store; only tests pass it.
export function expiredCertAllowanceAgent({ hostname, fingerprint256, until, now = Date.now, ca }) {
  const connector = buildConnector({ rejectUnauthorized: false, maxCachedSessions: 0, ...(ca ? { ca } : {}) });
  return new Agent({
    connect(opts, callback) {
      return connector(opts, (err, socket) => {
        if (err) return callback(err);
        const problem = expiredCertProblem(socket, { hostname, fingerprint256, until, nowMs: now() });
        if (problem) {
          socket.destroy();
          return callback(problem);
        }
        return callback(null, socket);
      });
    },
  });
}

function sourceFetch(url, options) {
  const hostname = new URL(url).hostname;
  const allowance = EXPIRED_CERT_ALLOWANCES[hostname];
  if (allowance && Date.now() < allowance.until) {
    if (!allowanceAgents.has(hostname)) {
      console.warn(`  [regional-energy] ${hostname}: accepting its pinned expired certificate until ${new Date(allowance.until).toISOString().slice(0, 10)} (#11967)`);
      allowanceAgents.set(hostname, expiredCertAllowanceAgent({ hostname, ...allowance }));
    }
    return undiciFetch(url, { ...options, dispatcher: allowanceAgents.get(hostname) });
  }
  const issuer = {
    'www.nosbih.ba': 'nosbih',
    'erp.powergrid.gov.bd': 'pgcb',
    'petrobangla.org.bd': 'petrobangla',
  }[hostname];
  if (!issuer) return globalThis.fetch(url, options);
  if (!issuerAgents.has(issuer)) {
    // These servers omit their intermediates. Complete their chains using
    // their public issuers, while retaining Node's roots and TLS checks.
    const intermediate = readFileSync(new URL(`./data/regional-energy/${issuer}-issuer.pem`, import.meta.url), 'utf8');
    issuerAgents.set(issuer, new Agent({ connect: { ca: [...rootCertificates, intermediate] } }));
  }
  return undiciFetch(url, { ...options, dispatcher: issuerAgents.get(issuer) });
}

// ZIP headers are not trusted: inflate each entry with a bounded output
// before the XLSX parser inflates the same bytes without one.
function assertWorkbookWithinBudget(bytes, source) {
  try {
    assertZipExpansionWithin(bytes, 50_000_000);
  } catch (err) {
    throw new Error(/expands past/.test(err.message) ? `${source} workbook exceeds size budget` : `${source} workbook is ${err.message}`);
  }
}
// Loads one worksheet as arrays of cell values within the first SHEET_COLUMNS.
async function readSheetRows(bytes, sheetName, source) {
  assertWorkbookWithinBudget(bytes, source);
  const { readXlsxWorkbook, xlsxSheetRows } = await import('./_xlsx-utils.mjs');
  const book = readXlsxWorkbook(bytes, { sheets: [sheetName] });
  const sheet = book.Sheets[sheetName];
  if (!sheet) throw new Error(`Missing ${source} price sheet`);
  return xlsxSheetRows(sheet, { clipCols: SHEET_COLUMNS, preserveErrors: true });
}

// Parses only the first worksheet (`sheets: 0`). The NPA ex-pump workbook keeps
// one sheet per publication day (hundreds of sheets, ~3 MB); parsing only the
// first sheet avoids materialising the rest of the workbook.
async function readFirstSheetRows(bytes, source) {
  assertWorkbookWithinBudget(bytes, source);
  const { readXlsxWorkbook, xlsxSheetRows } = await import('./_xlsx-utils.mjs');
  const book = readXlsxWorkbook(bytes, { sheets: 0 });
  const firstName = book.SheetNames[0];
  const sheet = firstName ? book.Sheets[firstName] : null;
  if (!sheet) throw new Error(`Missing ${source} worksheet`);
  return xlsxSheetRows(sheet, { clipCols: SHEET_COLUMNS, preserveErrors: true });
}

// `pdfReader` is an injection seam for tests ONLY: it receives the downloaded
// bytes and their URL and returns text items in place of pdfjs.
// A failed Redis read must not look like a missing key. Strict mode still
// returns null when the key is absent, and throws on HTTP and envelope errors.
export async function readFeedBaseline(id, readSeedSnapshot) {
  const reader = readSeedSnapshot ?? (await import('./_seed-utils.mjs')).readSeedSnapshot;
  return reader(regionalEnergyKey(id), { strict: true }); // pragma: allowlist secret
}
export const readAnreBaseline = readSeedSnapshot => readFeedBaseline('anre', readSeedSnapshot);

// EMS answers in about a second. An attempt makes at most four reads, and
// runSeed stops fetching 80 s into the section, so one that hangs cannot use it
// up. runSeed retries only when the attempt fails as a whole.
const EMS_READ_TIMEOUT_MS = 12000;

// Every partial run renews fetchedAt, so kept live hours would keep reading as
// current. EMS's newest hour started about two hours ago; kept ones go once it
// is three hours older than that, when a fully failed feed turns stale.
const EMS_LIVE_KEEP_MS = 5 * 3600000;

// EMS's load has two parts: today's operational hours (area "provisional") and
// the newest consolidated day, which covers the hours after local midnight.
// Either can break while the other works, so each is read on its own. A failed
// part keeps its hours from the previous snapshot (live ones only while they
// are recent) and is named in `failedPart`, which health counts. The attempt
// fails when neither part can be read, nothing is left to publish, or the
// previous snapshot cannot be read: publishing then would erase those hours.
async function readEmsLoad({ read, baseline, nowMs }) {
  const today = localDay(nowMs);
  const readDay = async day => emsJson(await read(emsLoadUrl(day), 'text', undefined, EMS_READ_TIMEOUT_MS));
  const parts = [{
    name: 'live', area: 'provisional', load: async () => {
      const points = parseEmsLive(await readDay(today), today);
      // Hours appear a little over an hour behind, so none four
      // hours into the local day is a fault. Elapsed time, not the clock hour:
      // a clock change does not alter how fast EMS adds them.
      if (!points.length && localDay(nowMs - 4 * 3600000) === today) throw new Error('EMS serves no live hours for today');
      return points;
    },
  }, {
    name: 'realised', area: '', load: async () => {
      for (let back = 1; back <= 3; back++) {
        const day = previousDay(today, back);
        const points = parseEmsConsolidated(await readDay(day), day);
        if (points.length) return points;
      }
      throw new Error('EMS serves no consolidated day in the last three');
    },
  }];
  const points = [], failed = [];
  for (const part of parts) {
    try {
      points.push(...await part.load());
    } catch (error) {
      console.warn(`  EMS ${part.name} load failed: ${error.message}`);
      failed.push({ ...part, error });
    }
  }
  if (!failed.length) return { points };
  if (failed.length === parts.length) throw failed[0].error;
  const [{ name, area, error }] = failed;
  const kept = ((await baseline())?.observations ?? []).filter(p => p.area === area);
  const newest = Math.max(...kept.map(p => Date.parse(p.period)));
  if (name !== 'live' || nowMs - newest <= EMS_LIVE_KEEP_MS) points.push(...kept);
  if (!points.length) throw error;
  return { points, failedPart: name };
}

// Seed-meta fields for health's `sourceFailure` policy on regionalEnergyEms.
// The count covers consecutive runs with either part failed. A null count
// (unreadable history) makes health warn at once.
export function emsFreshnessPatch(failedPart, previousMeta) {
  if (!failedPart) return { sourceState: 'ok', errorCode: null, lastSourceFailureCode: null, consecutiveSourceFailures: 0 };
  const code = `EMS_${failedPart.toUpperCase()}_FAILED`;
  const count = previousMeta?.sourceState === 'degraded' ? previousMeta.consecutiveSourceFailures : 0;
  return {
    sourceState: 'degraded', errorCode: code, lastSourceFailureCode: code,
    consecutiveSourceFailures: Number.isInteger(count) && count >= 0 ? Math.min(count + 1, 100) : null,
  };
}

// Added by seed-regional-energy-ems.mjs to the shared seed options.
export const EMS_SEED_OPTIONS = {
  publishTransform: ({ _failedPart, ...snapshot }) => snapshot,
  afterPublish: async ({ _failedPart }) => {
    if (!_failedPart) return { freshnessMetaPatch: emsFreshnessPatch(null) };
    const { readExistingSeedMetaStrict } = await import('./_seed-utils.mjs');
    const previous = await readExistingSeedMetaStrict('energy', 'regional-ems').catch(() => ({ sourceState: 'degraded' }));
    return { freshnessMetaPatch: emsFreshnessPatch(_failedPart, previous) };
  },
};

export async function fetchRegionalEnergyFeed(id, { fetchFn = sourceFetch, nowMs = Date.now(), pdfReader = null, readSnapshot = null } = {}) {
  const feed = feeds.find(f => f.id === id);
  if (!feed) throw new Error(`Unknown regional energy feed ${id}`);
  const downloaded = [];
  const baseline = () => (readSnapshot ? readSnapshot() : readFeedBaseline(id));
  const approved = url => {
    if (url.protocol !== 'https:' || url.username || url.password || url.port || !DOWNLOAD_HOSTS.has(url.hostname)) throw new Error('Unapproved regional energy URL');
  };
  // Probes a file a provider names predictably. Only 404 means absent: a
  // challenge, redirect or outage fails the run rather than skipping a file.
  const exists = async input => {
    const url = new URL(input);
    approved(url);
    const response = await fetchFn(url.href, { method: 'HEAD', headers: { 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(25000), redirect: 'manual' });
    if (response.status === 404) return false;
    if (!response.ok) throw new Error(`${id} provider HTTP ${response.status}`);
    return true;
  };
  // `form` sends a urlencoded POST body; a redirect would drop it, so a POST must not redirect.
  // `timeoutMs` covers the whole response, body included.
  const read = async (input, format = 'text', form = undefined, timeoutMs = 25000, maxBytes = 25_000_000, extraHeaders = undefined, urls = downloaded) => { // pragma: allowlist secret
    let url = new URL(input);
    for (let hop = 0; hop < 4; hop++) {
      approved(url);
      const base = { 'User-Agent': USER_AGENT, ...(extraHeaders ?? {}), ...(CLOSE_AFTER_RESPONSE.has(url.hostname) ? { Connection: 'close' } : {}) };
      const request = form === undefined
        ? { headers: base }
        : { method: 'POST', body: form, headers: { ...base, 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' } };
      const response = await fetchFn(url.href, { ...request, signal: AbortSignal.timeout(timeoutMs), redirect: 'manual' });
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        if (form !== undefined) throw new Error('Unexpected regional energy POST redirect');
        const location = response.headers.get('location');
        if (!location) throw new Error('Missing regional energy redirect location');
        url = new URL(location, url); continue;
      }
      if (!response.ok) throw Object.assign(new Error(`${id} provider HTTP ${response.status}`), { status: response.status });
      if (Number(response.headers.get('content-length')) > maxBytes) throw new Error('Energy download exceeds size budget');
      const parts = [];
      let size = 0;
      for await (const chunk of response.body) {
        size += chunk.byteLength;
        if (size > maxBytes) throw new Error('Energy download exceeds size budget');
        parts.push(chunk);
      }
      const bytes = Buffer.concat(parts);
      urls.push(url.href);
      if (format === 'bytes') return bytes;
      const body = bytes.toString('utf8');
      return format === 'json' ? JSON.parse(body) : body;
    }
    throw new Error('Too many regional energy redirects');
  };
  const readPdf = async (input, pages = 'first') => {
    const bytes = await read(input, 'bytes');
    return pdfReader ? pdfReader(bytes, new URL(input).href) : (pages === 'all' ? pdfAllItems : pdfItems)(bytes);
  };

  let points;
  let carriedUrls = [];
  let failedPart;
  if (id === 'pgcb') points = parsePgcb(await read(feed.sourceUrl));
  if (id === 'niso') points = parseNiso(await read(feed.sourceUrl));
  if (id === 'petrobangla') {
    const url = discoverPetrobanglaPdf(await read(`${feed.sourceUrl}?filters=${encodeURIComponent(JSON.stringify({ reports_type: '6922d2b181fc96cef9e99f16' }))}`));
    points = parsePetrobangla(await pdfItems(await read(url, 'bytes')));
  }
  if (id === 'cammesa') {
    const base = 'https://api.cammesa.com/demanda-svc';
    const demand = await read(`${base}/demanda/ObtieneDemandaYTemperaturaRegion?id_region=1002`, 'json');
    const generation = await read(`${base}/generacion/ObtieneGeneracioEnergiaPorRegion?id_region=1002`, 'json');
    points = parseCammesa(demand, generation);
  }
  if (id === 'eskom') {
    const datasets = ['System_hourly_actual_and_forecasted_demand', 'Weekly_unplanned_outages', 'Hourly_Generation'];
    const csvs = [];
    for (const title of datasets) {
      const media = await read(`https://www.eskom.co.za/dataportal/wp-json/wp/v2/media?search=${encodeURIComponent(title)}&per_page=20&orderby=date&order=desc`, 'json');
      csvs.push(await read(discoverEskomCsv(media, title)));
    }
    points = parseEskom(...csvs);
  }
  if (id === 'gse') {
    const url = discoverGsePdf(await read(feed.sourceUrl, 'json'));
    points = parseGse(await pdfItems(await read(url, 'bytes')));
  }
  if (id === 'ons') {
    const catalog = await read(feed.sourceUrl, 'json');
    if (catalog.success !== true) throw new Error('ONS catalog unavailable');
    const resources = (catalog.result?.resources ?? []).filter(r => r.format === 'CSV' && /BALANCO_ENERGIA_SUBSISTEMA_20\d{2}\.csv$/.test(r.url)).sort((a, b) => b.url.localeCompare(a.url));
    if (!resources.length) throw new Error('Missing ONS balance CSV');
    points = parseOns(await read(resources[0].url));
  }
  if (id === 'anp') {
    const tradePage = await read('https://www.gov.br/anp/pt-br/centrais-de-conteudo/dados-abertos/importacoes-e-exportacoes');
    const tradeUrl = [...tradePage.matchAll(/href="([^"]+)"/g)].find(m => /\/ie\/derivados\/importacoes-exportacoes-derivados-[^/]+\.csv$/.test(m[1]))?.[1];
    if (!tradeUrl) throw new Error('Missing ANP petroleum trade CSV');
    const trade = parseAnpTrade(await read(tradeUrl));
    // ANP has moved this page between /precos/ and /arquivos-precos/ and back,
    // so take the first path that serves a workbook link. An HTTP error moves on
    // to the next path; a network failure or timeout still fails the run. If no
    // path links a workbook, a non-404 HTTP error is reported over "not found".
    let priceUrl;
    let pageError;
    for (const pageUrl of ANP_PRICE_PAGE_URLS) {
      let pricePage;
      try {
        pricePage = await read(pageUrl);
      } catch (err) {
        if (err.status === undefined) throw err;
        if (err.status !== 404) pageError ??= err;
        continue;
      }
      priceUrl = [...pricePage.matchAll(/href="([^"]+)"/g)].find(m => /\/resumo[_-]semanal[_-]lpc[_-].+\.xlsx$/.test(m[1]))?.[1];
      if (priceUrl) break;
    }
    if (!priceUrl && pageError) throw pageError;
    if (!priceUrl) throw Object.assign(new Error(`ANP_PRICE_PAGE_NOT_FOUND: no ANP weekly price workbook link at ${ANP_PRICE_PAGE_URLS.join(' or ')}`), { code: 'ANP_PRICE_PAGE_NOT_FOUND' });
    const sheetRows = await readSheetRows(await read(priceUrl, 'bytes'), 'BRASIL', 'ANP');
    points = [...trade, ...parseAnpPriceRows(sheetRows)];
  }
  if (id === 'mem') {
    // Newest folder first; within a folder the highest suffix is the newest upload.
    let url;
    for (const folder of memUploadFolders(nowMs)) {
      for (const nameYear of folder.nameYears) {
        for (let n = 0; n <= MEM_MAX_UPLOADS_PER_MONTH; n++) {
          const candidate = memWorkbookUrl(folder.year, folder.month, nameYear, n);
          if (!(await exists(candidate))) break;
          url = candidate;
        }
        if (url) break;
      }
      if (url) break;
    }
    if (!url) throw new Error('Missing MEM daily price workbook');
    points = parseMemPriceRows(await readSheetRows(await read(url, 'bytes'), 'PUBLICACIÓN WEB', 'MEM'));
  }
  if (id === 'evn') {
    const postUrl = discoverEvnPost(await read(feed.sourceUrl));
    // Keep dry-run stdout as JSON; log before the post fetch so failures retain discovery evidence.
    console.error(`[evn] Discovered bulletin: ${postUrl}`);
    points = parseEvn(await read(postUrl));
  }
  if (id === 'korem') {
    const summary = await read(KOREM_FIXED_URLS.summary, 'json');
    const maxConsumption = await read(KOREM_FIXED_URLS.maxConsumption, 'json');
    const torgNames = await read(KOREM_FIXED_URLS.torgNames, 'json');
    const zones = await read(KOREM_FIXED_URLS.zones, 'json');
    const series = await read(koremEnergySeriesUrl(summary), 'json');
    const ct = [];
    for (const plan of koremCtUrls(torgNames, zones, await read(koremLastDateUrl(torgNames), 'json'))) {
      ct.push({ zone: plan.zone, prices: await read(plan.prices, 'json'), volumes: await read(plan.volumes, 'json') });
    }
    points = parseKorem({ series, maxConsumption, ct });
  }
  if (id === 'coes') points = parseCoes(await read(COES_DEMAND_URL, 'json', coesDemandBody(nowMs)));
  if (id === 'iccc' || id === 'fccc') {
    // Releases are posted before they take effect. Use the newest release
    // already in effect, reading at most three.
    const candidates = id === 'iccc' ? discoverPngFuelPosts(await read(ICCC_INDEX_URL, 'json')) : discoverFijiFuelPdfs(await read(FCCC_INDEX_URL, 'json'));
    for (const url of candidates.slice(0, 3)) {
      const parsed = id === 'iccc' ? parsePngFuelPost(await read(url, 'json')) : parseFijiFuel(await pdfAllItems(await read(url, 'bytes')));
      points = inEffect(parsed, nowMs, feed.utcOffsetMin);
      if (points.length) break;
    }
    if (!points?.length) throw new Error(`No ${id} fuel price release in effect`);
  }
  if (id === 'qatarenergy') points = parseQatarFuel(await readPdf(QATARENERGY_PDF_URL, 'all'));
  if (id === 'erb') {
    // Each monthly release is posted the day before its prices start; read
    // the newest release in effect, at most three.
    for (const release of discoverErbBuildUps(await read(ERB_INDEX_URL, 'json')).slice(0, 3)) {
      points = inEffect(parseErbBuildUp(await readPdf(release.url), release.period), nowMs, feed.utcOffsetMin);
      if (points.length) break;
    }
    if (!points?.length) throw new Error('No erb pump price release in effect');
  }
  if (id === 'npa') {
    const listing = discoverNpaWorkbook(await read(NPA_DOCUMENTS_URL, 'json', undefined, 20000));
    const previous = await baseline();
    const readFloors = async () => {
      const urls = [];
      const parsed = parseNpaPriceFloors(await read(NPA_INDUSTRY_DATA_URL, 'text', undefined, undefined, undefined, undefined, urls), nowMs);
      return { ...parsed, urls };
    };
    if (npaListingRegresses(listing.day, previous)) {
      const floors = await readFloors();
      downloaded.push(...floors.urls);
      if (!floors.current) throw new Error(`NPA listing of ${listing.day} is older than the saved prices and no price floor in effect is listed`);
      // Keep the newer saved prices, each with its own date, after the floors now in effect.
      console.warn(`NPA listing of ${listing.day} is older than the saved prices; keeping those`);
      points = [...floors.points, ...previous.observations.filter(p => p.metric !== 'fuel.price_floor')];
      carriedUrls = previous.dataUrls ?? [];
    } else {
      // Beside a usable listing the floors are extra: they may fail, and they
      // load alongside the workbook, with less time, so they cannot delay it.
      const { raceFetchDeadline } = await import('./_seed-utils.mjs');
      const [workbook, floors] = await Promise.all([
        read(listing.url, 'bytes', undefined, 55000),
        raceFetchDeadline(readFloors(), 40000, 'NPA price floors').catch(err => {
          console.warn(`NPA price floors skipped: ${err?.message || err}`);
          return { points: [], urls: [] };
        }),
      ]);
      // The last link is the feed's main one, so the workbook stays there.
      downloaded.unshift(...floors.urls);
      // The workbook keeps one sheet per day with the newest first; only that
      // sheet is read, and it must be the day the upload is named for.
      const prices = parseNpaExPumpRows(await readFirstSheetRows(workbook, 'NPA'));
      if (prices[0].period !== listing.day) throw new Error('NPA listing sheet does not match its upload day');
      points = [...prices, ...floors.points];
    }
  }
  if (id === 'sonabhy') {
    const state = await read(discoverSonabhyState(await read(SONABHY_PAGE_URL)));
    points = parseSonabhyTariffs(await read(discoverSonabhyApi(state), 'json'));
  }
  if (id === 'zera') points = parseZeraPrices(await read(ZERA_HOME_URL));
  if (id === 'doe') {
    // The monitoring sheet is posted during its week; a sheet posted early
    // waits for its week to start, and the previous week serves meanwhile.
    for (const week of discoverDoeNcrPdfs(await read(DOE_NCR_PAGE_URL), nowMs).slice(0, 3)) {
      const parsed = parseDoeNcrPrices(await readPdf(week.url, 'all'));
      if (parsed[0].period !== week.weekStart) throw new Error('DOE monitoring week does not match its link');
      points = inEffect(parsed, nowMs, feed.utcOffsetMin);
      if (points.length) break;
    }
    if (!points?.length) throw new Error('No doe price monitoring week in effect');
  }
  if (id === 'anptl') {
    const [post] = discoverAnpTlPosts(await read(ANPTL_INDEX_URL, 'json'));
    points = parseAnpTlStations(await readPdf(discoverAnpTlPdf(await read(post.url, 'json')), 'all'), post.period);
  }
  if (id === 'creg') points = parseCregPrices(await read(CREG_PAGE_URL));
  if (id === 'ursea') {
    // Maximum prices and reference prices are published days ahead of the
    // month they apply to; each falls back to its previous publication.
    const pages = discoverUrseaPages(await read(URSEA_TOPIC_URL));
    const inForce = async (urls, parse) => {
      for (const url of urls.slice(0, 2)) {
        const current = inEffect(parse(await read(url)), nowMs, feed.utcOffsetMin);
        if (current.length) return current;
      }
      throw new Error('No ursea price publication in effect');
    };
    points = [...await inForce(pages.maximum, parseUrseaMaximumPrices), ...await inForce(pages.reference, parseUrseaReferencePrices)];
  }
  if (id === 'fuelwatch') {
    // About 10 MB per month. This month's file is missing (HTTP 404), empty or
    // without a complete day until its first day is written; then last month's is
    // read. A started file that is corrupt fails the run instead, so the last
    // good snapshot stays.
    const [current, previous] = fuelWatchCsvUrls(nowMs);
    const readMonth = url => read(url, 'text', undefined, 60000);
    let body = '';
    try { body = await readMonth(current); } catch (err) { if (err.message !== `${id} provider HTTP 404`) throw err; }
    if (String(body).trim().split(/\r?\n/).length > 1) {
      try { points = parseFuelWatchPrices(body, nowMs); } catch (err) { if (err.message !== 'FuelWatch station sample is incomplete') throw err; }
    }
    if (!points?.length) points = parseFuelWatchPrices(await readMonth(previous), nowMs);
  }
  if (id === 'searg') {
    // About 9 MB of station rows from a host that is often slow to answer. runSeed
    // ends the fetch phase 40 s before the 120 s section timeout, so the read stops at 75 s.
    points = parseSeArgentinaPrices(await read(SEARG_CSV_URL, 'text', undefined, 75000), nowMs);
  }
  if (id === 'oil111') {
    // Five small POST responses: four weekly pump surveys and the monthly LPG survey.
    points = [];
    for (const request of OIL111_REQUESTS) points.push(...parseOil111Survey(await read(request.url, 'json', request.form), request, nowMs));
  }
  if (id === 'ems') {
    ({ points, failedPart } = await readEmsLoad({ read, baseline, nowMs }));
  }
  if (id === 'nosbih') {
    const today = localDay(nowMs);
    points = [];
    for (const day of [previousDay(today), today]) points.push(...parseNosbih(await read(NOSBIH_AJAX_URL, 'json', nosbihForm(day)), day));
  }
  if (id === 'mepso') {
    // A report covering a DST change day is skipped for the one before it.
    for (const report of discoverMepsoPdfs(await read(MEPSO_HOME_URL)).slice(0, 3)) {
      try {
        points = parseMepso(await readPdf(report.url), report.day);
        break;
      } catch (err) {
        if (!/covers a DST change day/.test(err.message)) throw err;
      }
    }
  }
  if (id === 'osinergmin') {
    // Fixed-width space-padded CSV (~27 MB for ~1,300 rows). Allow 40 MB and 75 s
    // inside the 120 s section timeout.
    points = parseOsinergminPrices(await read(OSINERGMIN_CSV_URL, 'text', undefined, 75000, 40_000_000), nowMs);
  }
  if (id === 'eppo') {
    const workbook = discoverEppoWorkbook(await read(EPPO_MEDIA_URL, 'json'));
    const prices = parseEppoRows(await readSheetRows(await read(workbook.url, 'bytes'), 'Oil Price Structure', 'EPPO'));
    if (prices[0].period !== workbook.day) throw new Error('EPPO price sheet does not match its upload day');
    points = prices;
  }
  if (id === 'anre') {
    // The results page and the workbook both refuse a non-browser User-Agent.
    const page = await read(ANRE_RESULTS_URL, 'text', undefined, undefined, 2_000_000, ANRE_FETCH_HEADERS);
    const workbook = discoverAnreWorkbook(page, nowMs);
    const rows = await readSheetRows(await read(workbook.url, 'bytes', undefined, undefined, 5_000_000, ANRE_FETCH_HEADERS), ANRE_PREFECTURE_SHEET, 'ANRE');
    points = parseAnrePrices(rows, workbook.day, nowMs);
    const previous = await baseline();
    assertAnreSurveyCurrent(points, previous, nowMs, feed.maxContentAgeMin / 1440);
  }
  if (feed.publishesAhead) points = inEffect(points, nowMs, feed.utcOffsetMin);
  const snapshot = buildFeedSnapshot(id, points, downloaded.at(-1), nowMs);
  const dataUrls = carriedUrls.length ? [...new Set([...carriedUrls, ...downloaded])] : downloaded;
  return { ...snapshot, dataUrls, ...(failedPart ? { _failedPart: failedPart } : {}) };
}

// Health reads a future newestItemAt as stale content. Date periods start at
// the provider's local midnight, and items published up to an hour ahead (COES
// schedules) count only once they have started.
export function regionalEnergyContentMeta(data, runStartedAtMs = Date.now()) {
  const offset = feeds.find(f => f.id === data.sourceId)?.utcOffsetMin;
  const times = data.observations.map(p => effectiveAt(p.period, offset)).filter(t => t <= runStartedAtMs);
  if (!times.length) return null;
  return { newestItemAt: Math.max(...times), oldestItemAt: Math.min(...times) };
}

export function regionalEnergySeedOptions(id) {
  const feed = feeds.find(f => f.id === id);
  if (!feed) throw new Error('Unknown regional energy feed');
  return {
    ttlSeconds: 14 * 86400,
    sourceVersion: `regional-energy-${id}-v1`,
    schemaVersion: 1,
    declareRecords: data => data.observations.length,
    recordCount: data => data.observations.length,
    validateFn: data => data.sourceId === id && data.observations.length > 0,
    emptyDataIsFailure: true,
    recordInitialFetchFailure: true,
    maxStaleMin: feed.intervalMin * 3,
    contentMeta: regionalEnergyContentMeta,
    maxContentAgeMin: feed.maxContentAgeMin,
    lockTtlMs: 300000,
    fetchPhaseTimeoutMs: 240000,
    afterFreshness: async () => {
      const creds = getOptionalUpstashCreds();
      if (!creds) throw new Error('Missing regional energy activation credentials');
      await upstashCommand(creds, ['SET', `seed-activated:energy:regional-${id}`, '1']);
    },
  };
}

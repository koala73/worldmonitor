// EMSC-CSEM SeismicPortal FDSN EMSC-RTS, CC BY 4.0
// (https://www.seismicportal.eu/terms.html). Never follow links from the
// response itself.
import { CHROME_UA, httpRetryError } from '../_seed-utils.mjs';
import { EARTHQUAKES_WINDOW_MS, USGS_MIN_MAGNITUDE, readBoundedText } from './nrcan-atom.mjs';

export const EMSC_CATALOG_URL = 'https://www.seismicportal.eu/fdsnws/event/1/query';
// An M4.5+ week is about 120 events (Dec 2026). The parser rejects a page that
// reaches the limit, so this leaves room for a great quake's aftershocks.
export const EMSC_PAGE_LIMIT = 2000;
const MAX_EMSC_BYTES = 4 * 1024 * 1024; // about 540 bytes per event

// `evtype` is the two-letter ISF event type (www.isc.ac.uk/standards/isf).
// Suspected, felt, damaging and induced quakes are still quakes. Nuclear
// explosions stay too: the USGS feed keeps them and test-site scoring needs them.
const SEISMIC_TYPES = new Set(['ke', 'se', 'fe', 'de', 'ki', 'si', 'kn', 'sn']);
// Rockbursts, mine, chemical and experimental explosions, and landslides. EMSC
// also sends `kl` for landslides.
const WITHDRAWN_TYPES = new Set(['kr', 'sr', 'km', 'sm', 'kh', 'sh', 'kx', 'sx', 'ls', 'kl']);

// Date.parse rolls an impossible date such as 02-30 into the next month.
function parseUtc(value) {
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 19) === value.slice(0, 19) ? ms : NaN;
}

const REGION_WORDS = [
  [/\bP\.N\.G\.|\bPNG\b\.?/g, 'PAPUA NEW GUINEA'],
  [/\bN\.Z\./g, 'NEW ZEALAND'],
  [/\bN\. MARIANA\b/g, 'NORTHERN MARIANA'],
  [/\bFED\. STATES\b/g, 'FEDERATED STATES'],
  [/\b(?:BDR|BORD)\b\.?/g, 'BORDER'],
  [/\b(?:REG|RG)\b\.?/g, 'REGION'],
  [/\b(?:ISL|IS)\b\.?/g, 'ISLANDS'],
  [/\bCALIF\b\.?/g, 'CALIFORNIA'],
  [/\bMEX\b\./g, 'MEXICO'],
  [/\bMAC\b\./g, 'MACEDONIA'],
  [/\bS\.E\./g, 'SOUTHEAST'],
  [/\bN\b\.?(?= )/g, 'NORTH'],
  [/(?<!')\bS\b\.?(?= )/g, 'SOUTH'],
  [/\bE\b\.?(?= )/g, 'EAST'],
  [/\bW\b\.?(?= )/g, 'WEST'],
];

// EMSC sends capitals and abbreviations ("NEW IRELAND REGION, P.N.G."). Spelled
// out, the name reads like the other agencies' and resolves to the right country.
function regionName(raw) {
  let name = String(raw ?? '').trim();
  for (const [pattern, word] of REGION_WORDS) name = name.replace(pattern, word);
  return name.toLowerCase()
    .replace(/(^|[\s\-(,.])(\p{L}')?(\p{L})/gu, (_match, lead, prefix = '', letter) => lead + prefix.toUpperCase() + letter.toUpperCase())
    .replace(/(?<=\S )(Of|The|And)\b/g, word => word.toLowerCase())
    .replace(/\bUsa\b/g, 'USA');
}

export async function fetchEmscCatalog({ fetchFn = globalThis.fetch, nowMs = Date.now() } = {}) {
  const url = new URL(EMSC_CATALOG_URL);
  url.search = new URLSearchParams({
    format: 'json', limit: String(EMSC_PAGE_LIMIT), minmag: String(USGS_MIN_MAGNITUDE),
    starttime: new Date(nowMs - EARTHQUAKES_WINDOW_MS).toISOString().slice(0, 19),
  }).toString();
  const resp = await fetchFn(url.href, {
    headers: { Accept: 'application/json', 'User-Agent': CHROME_UA },
    redirect: 'error',
    signal: AbortSignal.timeout(15_000),
  });
  if (!resp.ok) {
    await resp.body?.cancel?.();
    throw httpRetryError(resp, { remainingBudgetMs: 2_000 });
  }
  // FDSN answers 204 with no body when nothing matches. The world does not go a
  // week without an M4.5, so keep the last good events.
  if (resp.status === 204) throw new Error('EMSC returned no events (HTTP 204)');
  return parseEmscGeojson(JSON.parse(await readBoundedText(resp, MAX_EMSC_BYTES)), { catalogUrl: url.href, nowMs });
}

export function parseEmscGeojson(collection, { catalogUrl, nowMs = Date.now() }) {
  const detail = new URL('/eventdetails.html', catalogUrl);
  if (detail.protocol !== 'https:' || detail.host !== 'www.seismicportal.eu'
      || detail.username || detail.password) {
    throw new TypeError('Expected an EMSC SeismicPortal catalog URL');
  }
  const features = collection?.features;
  // A partial page must not replace a complete snapshot. The live service sends
  // only the page's own `count`, so a page that fills the requested limit is the
  // one sign of truncation. `totalCount` is the older documented shape.
  const limit = new URL(catalogUrl).searchParams.get('limit');
  if (collection?.type !== 'FeatureCollection' || !Array.isArray(features)
      || (collection.metadata?.totalCount != null && collection.metadata.totalCount !== features.length)
      || (limit !== null && !(features.length < Number(limit)))) {
    throw new SyntaxError('Incomplete EMSC earthquake collection');
  }

  const revisions = new Map();
  // Events whose only or latest row cannot be read. That is not a withdrawal, so
  // fetchMergedEarthquakes keeps their last good version for a limited time.
  const unreadable = new Set();
  const utc = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;
  for (const feature of features) {
    const p = feature?.properties;
    const id = p?.unid ?? feature?.id;
    if (feature?.type !== 'Feature' || p?.source_catalog !== 'EMSC-RTS'
        || typeof id !== 'string' || !id.trim() || id.length > 95
        || (feature.id != null && feature.id !== id)) continue;

    const occurredAt = utc.test(p.time) ? parseUtc(p.time) : NaN;
    const updatedAt = utc.test(p.lastupdate) ? parseUtc(p.lastupdate) : NaN;
    if (!Number.isFinite(occurredAt) || !Number.isFinite(updatedAt)
        || occurredAt <= 0 || occurredAt > nowMs || updatedAt < occurredAt || updatedAt > nowMs) {
      unreadable.add(id);
      continue;
    }
    // Date.parse truncates sub-millisecond corrections. Compare the fixed-width
    // UTC timestamps without the final Z so fractional digits sort in order.
    const revision = p.lastupdate.slice(0, -1);
    const previous = revisions.get(id);
    if (previous && previous.revision >= revision) continue;
    revisions.set(id, { feature, occurredAt, updatedAt, revision });
  }

  const earthquakes = [];
  let withdrawnAt = null;
  let newestAt = null;
  let oldestAt = null;
  for (const [id, { feature, occurredAt, updatedAt }] of revisions) {
    const p = feature.properties;
    unreadable.add(id);
    // Select the latest revision BEFORE filtering, so a downgrade or
    // reclassification cannot leave an obsolete, publishable event behind.
    if (feature.geometry?.type !== 'Point' || !Array.isArray(feature.geometry.coordinates)) continue;
    const [longitude, latitude, elevation] = feature.geometry.coordinates;
    // FDSN depth is positive down in km. The optional GeoJSON Z is its inverse.
    const depthKm = p.depth ?? (Number.isFinite(elevation) ? -elevation : null);
    if (![longitude, latitude, p.mag, depthKm].every(Number.isFinite)
        || Math.abs(longitude) > 180 || Math.abs(latitude) > 90) continue;

    unreadable.delete(id);
    if (!SEISMIC_TYPES.has(p.evtype)) {
      // A validated reclassification withdraws the earthquake. Unknown codes
      // (including EMSC's `ue` and `uk`) cannot establish coverage on their own.
      if (WITHDRAWN_TYPES.has(p.evtype)) withdrawnAt = Math.max(withdrawnAt ?? updatedAt, updatedAt);
      continue;
    }

    detail.searchParams.set('unid', id);
    earthquakes.push({
      id: `emsc:${id}`, source: 'emsc', sourceUrl: detail.href,
      location: { latitude, longitude }, depthKm, magnitude: p.mag,
      place: regionName(p.flynn_region), occurredAt,
    });
    newestAt = Math.max(newestAt ?? updatedAt, updatedAt);
    oldestAt = Math.min(oldestAt ?? occurredAt, occurredAt);
  }
  // Use the correction clock only when no earthquakes remain. A failed fetch
  // would instead restore the previous snapshot, including the withdrawn event.
  if (!earthquakes.length && withdrawnAt === null) throw new SyntaxError('No usable EMSC earthquake records');
  return { earthquakes, newestAt: newestAt ?? withdrawnAt, oldestAt, unreadableIds: [...unreadable].map(id => `emsc:${id}`) };
}

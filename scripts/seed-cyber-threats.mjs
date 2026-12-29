#!/usr/bin/env node

import { isIP } from 'node:net';
import { loadEnvFile, CHROME_UA, runSeed, verifySeedKey, readSeedSnapshot, writeExtraKey } from './_seed-utils.mjs';
import { cyberHistoryAfterPublish, withHistoryAfterPublish } from './_intel-history-collectors.mjs';

loadEnvFile(import.meta.url);

const ABUSEIPDB_RATE_KEY = 'rate:abuseipdb:last-call';
const ABUSEIPDB_CACHE_KEY = 'cache:abuseipdb:threats';
const ABUSEIPDB_MIN_INTERVAL_MS = 2 * 60 * 60 * 1000; // 2h — keeps daily calls under 100/day limit

const CANONICAL_KEY = 'cyber:threats:v2';
const BOOTSTRAP_KEY = 'cyber:threats-bootstrap:v2';
// 6h, three 2h cron cycles. It must outlive health's 240-minute budget: at 3h,
// one run killed by a deploy let the layer expire at 3h while health still
// called it fresh until 4h, so the map showed no threats for that hour.
const CACHE_TTL = 21600;

// Issue #4008: the bulk sources (AbuseIPDB blacklist, C2Intel plaintext) carry
// no upstream first-seen, so `firstSeenAt` was 0 for the majority of records,
// leaving downstream consumers (cyberDigital discovery-day grouping, #3971/#4009)
// without a usable discovery timestamp. We persist a WorldMonitor-observed
// first-seen per indicator across runs: upstream first-seen wins when present,
// otherwise the first run that observes an indicator stamps it. The map is
// rebuilt from the current feed each run, so it self-prunes to ~feed size
// instead of growing unbounded. Internal cache key (cache: prefix), not public.
const FIRST_SEEN_KEY = 'cache:cyber:first-seen:v1';
const FIRST_SEEN_TTL = 14 * 24 * 60 * 60; // 14d — refreshed every run; survives multi-day cron gaps
const GEO_CACHE_KEY = 'cache:cyber:geoip:v1';
const GEO_CACHE_TTL = 7 * 24 * 60 * 60; // 7d — persists resolved IP->geo across runs so coverage converges
const GEO_CACHE_TTL_MS = GEO_CACHE_TTL * 1000;
const GEO_CACHE_MAX_ENTRIES = 5000;

const FEODO_URL = 'https://feodotracker.abuse.ch/downloads/ipblocklist.json';
const URLHAUS_RECENT_URL = (limit) => `https://urlhaus-api.abuse.ch/v1/urls/recent/limit/${limit}/`;
const C2INTEL_URL = 'https://raw.githubusercontent.com/drb-ra/C2IntelFeeds/master/feeds/IPC2s-30day.csv';
const OTX_INDICATORS_URL = 'https://otx.alienvault.com/api/v1/indicators/export?types=IPv4&modified_since=';
const ABUSEIPDB_BLACKLIST_URL = 'https://api.abuseipdb.com/api/v2/blacklist';

const UPSTREAM_TIMEOUT_MS = 10_000;
const MAX_LIMIT = 1000;
// OTX filters the export by `types=` (a singular `type=` is ignored and returns every
// indicator type). It serves 1000 rows per page with OTX-hosted `next` links, and `count`
// is the number of DISTINCT indicators (14d on 2026-10-06: 239 rows, 234 distinct, count 234).
// Coverage needs every page; the cap bounds a runaway cursor.
const OTX_MAX_PAGES = 10;
const DEFAULT_DAYS = 14;
const MAX_CACHED_THREATS = 2000;
const GEO_MAX_UNRESOLVED = 500;
const GEO_CONCURRENCY = 12;
const GEO_OVERALL_TIMEOUT_MS = 25_000;
const GEO_PER_IP_TIMEOUT_MS = 2000;

export const THREAT_TYPE_MAP = {
  c2_server: 'CYBER_THREAT_TYPE_C2_SERVER',
  malware_host: 'CYBER_THREAT_TYPE_MALWARE_HOST',
  phishing: 'CYBER_THREAT_TYPE_PHISHING',
  malicious_url: 'CYBER_THREAT_TYPE_MALICIOUS_URL',
};

export const SOURCE_MAP = {
  feodo: 'CYBER_THREAT_SOURCE_FEODO',
  urlhaus: 'CYBER_THREAT_SOURCE_URLHAUS',
  c2intel: 'CYBER_THREAT_SOURCE_C2INTEL',
  otx: 'CYBER_THREAT_SOURCE_OTX',
  abuseipdb: 'CYBER_THREAT_SOURCE_ABUSEIPDB',
};

const INDICATOR_TYPE_MAP = {
  ip: 'CYBER_THREAT_INDICATOR_TYPE_IP',
  domain: 'CYBER_THREAT_INDICATOR_TYPE_DOMAIN',
  url: 'CYBER_THREAT_INDICATOR_TYPE_URL',
};

export const SEVERITY_MAP = {
  low: 'CRITICALITY_LEVEL_LOW',
  medium: 'CRITICALITY_LEVEL_MEDIUM',
  high: 'CRITICALITY_LEVEL_HIGH',
  critical: 'CRITICALITY_LEVEL_CRITICAL',
};

const SEVERITY_RANK = {
  CRITICALITY_LEVEL_CRITICAL: 4,
  CRITICALITY_LEVEL_HIGH: 3,
  CRITICALITY_LEVEL_MEDIUM: 2,
  CRITICALITY_LEVEL_LOW: 1,
  CRITICALITY_LEVEL_UNSPECIFIED: 0,
};

const COUNTRY_CENTROIDS = {
  US:[39.8,-98.6],CA:[56.1,-106.3],MX:[23.6,-102.6],BR:[-14.2,-51.9],AR:[-38.4,-63.6],
  GB:[55.4,-3.4],DE:[51.2,10.5],FR:[46.2,2.2],IT:[41.9,12.6],ES:[40.5,-3.7],
  NL:[52.1,5.3],BE:[50.5,4.5],SE:[60.1,18.6],NO:[60.5,8.5],FI:[61.9,25.7],
  DK:[56.3,9.5],PL:[51.9,19.1],CZ:[49.8,15.5],AT:[47.5,14.6],CH:[46.8,8.2],
  PT:[39.4,-8.2],IE:[53.1,-8.2],RO:[45.9,25.0],HU:[47.2,19.5],BG:[42.7,25.5],
  HR:[45.1,15.2],SK:[48.7,19.7],UA:[48.4,31.2],RU:[61.5,105.3],BY:[53.7,28.0],
  TR:[39.0,35.2],GR:[39.1,21.8],RS:[44.0,21.0],CN:[35.9,104.2],JP:[36.2,138.3],
  KR:[35.9,127.8],IN:[20.6,79.0],PK:[30.4,69.3],BD:[23.7,90.4],ID:[-0.8,113.9],
  TH:[15.9,101.0],VN:[14.1,108.3],PH:[12.9,121.8],MY:[4.2,101.9],SG:[1.4,103.8],
  TW:[23.7,121.0],HK:[22.4,114.1],AU:[-25.3,133.8],NZ:[-40.9,174.9],
  ZA:[-30.6,22.9],NG:[9.1,8.7],EG:[26.8,30.8],KE:[-0.02,37.9],ET:[9.1,40.5],
  MA:[31.8,-7.1],DZ:[28.0,1.7],TN:[33.9,9.5],GH:[7.9,-1.0],
  SA:[23.9,45.1],AE:[23.4,53.8],IL:[31.0,34.9],IR:[32.4,53.7],IQ:[33.2,43.7],
  KW:[29.3,47.5],QA:[25.4,51.2],BH:[26.0,50.6],JO:[30.6,36.2],LB:[33.9,35.9],
  CL:[-35.7,-71.5],CO:[4.6,-74.3],PE:[-9.2,-75.0],VE:[6.4,-66.6],
  KZ:[48.0,68.0],UZ:[41.4,64.6],GE:[42.3,43.4],AZ:[40.1,47.6],AM:[40.1,45.0],
  LT:[55.2,23.9],LV:[56.9,24.1],EE:[58.6,25.0],
  HN:[15.2,-86.2],GT:[15.8,-90.2],PA:[8.5,-80.8],CR:[9.7,-84.0],
  SN:[14.5,-14.5],CM:[7.4,12.4],CI:[7.5,-5.5],TZ:[-6.4,34.9],UG:[1.4,32.3],
};

// ========================================================================
// Helpers
// ========================================================================

function clean(value, maxLen = 120) {
  if (typeof value !== 'string') return '';
  return value.trim().replace(/\s+/g, ' ').slice(0, maxLen);
}

function toNum(value) {
  const n = typeof value === 'number' ? value : parseFloat(String(value ?? ''));
  return Number.isFinite(n) ? n : null;
}

function validCoords(lat, lon) {
  return lat !== null && lon !== null && lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180 && (lat !== 0 || lon !== 0);
}

function isIPv4(v) {
  if (!/^(\d{1,3}\.){3}\d{1,3}$/.test(v)) return false;
  return v.split('.').map(Number).every((n) => Number.isInteger(n) && n >= 0 && n <= 255);
}

function isIPv6(v) { return /^[0-9a-f:]+$/i.test(v) && v.includes(':'); }

function isIp(v) {
  const c = clean(v, 80).toLowerCase();
  return c && (isIPv4(c) || isIPv6(c));
}

function normCountry(v) {
  const r = clean(String(v ?? ''), 64);
  if (!r) return '';
  return /^[a-z]{2}$/i.test(r) ? r.toUpperCase() : r;
}

function toEpochMs(v) {
  if (!v) return 0;
  const raw = clean(String(v), 80);
  if (!raw) return 0;
  const d = new Date(raw);
  if (!Number.isNaN(d.getTime())) return d.getTime();
  const norm = raw.replace(' UTC', 'Z').replace(' GMT', 'Z').replace(' +00:00', 'Z').replace(' ', 'T');
  const d2 = new Date(norm);
  return Number.isNaN(d2.getTime()) ? 0 : d2.getTime();
}

function normTags(input, max = 8) {
  const tags = Array.isArray(input) ? input : typeof input === 'string' ? input.split(/[;,|]/g) : [];
  const out = [];
  const seen = new Set();
  for (const t of tags) {
    const c = clean(String(t ?? ''), 40).toLowerCase();
    if (!c || seen.has(c)) continue;
    seen.add(c);
    out.push(c);
    if (out.length >= max) break;
  }
  return out;
}

function djb2(s) {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) & 0xffffffff;
  return h;
}

function countryCentroid(cc, seed) {
  if (!cc) return null;
  const coords = COUNTRY_CENTROIDS[cc.toUpperCase()];
  if (!coords) return null;
  const k = seed || cc;
  const latOff = (((djb2(k) & 0xffff) / 0xffff) - 0.5) * 2;
  const lonOff = (((djb2(k + ':lon') & 0xffff) / 0xffff) - 0.5) * 2;
  return { lat: coords[0] + latOff, lon: coords[1] + lonOff };
}

function sanitize(t) {
  const indicator = clean(t.indicator, 255);
  if (!indicator) return null;
  if ((t.indicatorType || 'ip') === 'ip' && !isIp(indicator)) return null;
  return {
    id: clean(t.id, 255) || `${t.source || 'feodo'}:${t.indicatorType || 'ip'}:${indicator}`,
    type: t.type || 'malicious_url',
    source: t.source || 'feodo',
    indicator,
    indicatorType: t.indicatorType || 'ip',
    hostIp: t.hostIp && isIp(t.hostIp) ? clean(t.hostIp, 80).toLowerCase() : '',
    lat: t.lat ?? null,
    lon: t.lon ?? null,
    country: t.country || '',
    severity: t.severity || 'medium',
    malwareFamily: clean(t.malwareFamily, 80),
    tags: t.tags || [],
    firstSeen: t.firstSeen || 0,
    lastSeen: t.lastSeen || 0,
  };
}

// ========================================================================
// GeoIP hydration
// ========================================================================

async function fetchGeoIp(ip, signal) {
  try {
    const resp = await fetch(`https://ipinfo.io/${encodeURIComponent(ip)}/json`, {
      headers: { 'User-Agent': CHROME_UA },
      signal: signal || AbortSignal.timeout(GEO_PER_IP_TIMEOUT_MS),
    });
    if (resp.ok) {
      const d = await resp.json();
      const parts = (d.loc || '').split(',');
      const lat = toNum(parts[0]);
      const lon = toNum(parts[1]);
      if (validCoords(lat, lon)) return { lat, lon, country: normCountry(d.country) };
    }
  } catch { /* fall through */ }
  if (signal?.aborted) return null;
  try {
    const resp = await fetch(`https://freeipapi.com/api/json/${encodeURIComponent(ip)}`, {
      headers: { 'User-Agent': CHROME_UA },
      signal: signal || AbortSignal.timeout(GEO_PER_IP_TIMEOUT_MS),
    });
    if (!resp.ok) return null;
    const d = await resp.json();
    const lat = toNum(d.latitude);
    const lon = toNum(d.longitude);
    if (!validCoords(lat, lon)) return null;
    return { lat, lon, country: normCountry(d.countryCode || d.countryName) };
  } catch { return null; }
}

function geoTargetIp(t) {
  if (t.indicatorType === 'ip') {
    const ip = clean(t.indicator, 80).toLowerCase();
    return isIp(ip) ? ip : '';
  }
  const hostIp = clean(t.hostIp || '', 80).toLowerCase();
  return isIp(hostIp) ? hostIp : '';
}

async function hydrateCoordinates(threats, nowMs = Date.now()) {
  const validCache = new Map();
  let prunedCount = 0;
  let cacheReadFailed = false;
  try {
    const raw = await readSeedSnapshot(GEO_CACHE_KEY, { strict: true });
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      for (const [ip, entry] of Object.entries(raw)) {
        const normIp = clean(ip, 80).toLowerCase();
        const lat = toNum(entry?.lat);
        const lon = toNum(entry?.lon);
        const cachedAt = typeof entry?.cachedAt === 'number' && Number.isFinite(entry.cachedAt) ? entry.cachedAt : 0;
        const fresh = cachedAt > 0 && cachedAt <= nowMs + 60_000 && nowMs - cachedAt < GEO_CACHE_TTL_MS;
        if (isIp(normIp) && validCoords(lat, lon) && fresh) {
          validCache.set(normIp, { lat, lon, country: normCountry(entry?.country), cachedAt });
        } else {
          prunedCount += 1;
        }
      }
    }
  } catch (e) {
    cacheReadFailed = true;
    console.warn(`  GeoIP cache read failed — ${e?.message || e}`);
  }

  const unresolvedIps = [];
  const seenUnresolved = new Set();
  const seenCached = new Set();
  for (const t of threats) {
    if (validCoords(t.lat, t.lon)) continue;
    const ip = geoTargetIp(t);
    if (!ip) continue;
    if (validCache.has(ip)) {
      seenCached.add(ip);
      continue;
    }
    if (seenUnresolved.has(ip)) continue;
    seenUnresolved.add(ip);
    unresolvedIps.push(ip);
  }

  const capped = unresolvedIps.slice(0, GEO_MAX_UNRESOLVED);
  const resolved = new Map();
  const controller = new AbortController();
  if (typeof controller.signal.setMaxListeners === 'function') {
    controller.signal.setMaxListeners(capped.length * 2 + 20);
  }
  const timeout = setTimeout(() => controller.abort(), GEO_OVERALL_TIMEOUT_MS);

  const queue = [...capped];
  const workerCount = Math.min(GEO_CONCURRENCY, queue.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (queue.length > 0 && !controller.signal.aborted) {
      const ip = queue.shift();
      if (!ip) continue;
      const geo = await fetchGeoIp(ip, controller.signal);
      if (geo) resolved.set(ip, { ...geo, cachedAt: nowMs });
    }
  });

  try { await Promise.all(workers); } catch { /* aborted */ }
  clearTimeout(timeout);

  if (!cacheReadFailed && (resolved.size > 0 || prunedCount > 0)) {
    const mergedEntries = new Map(validCache);
    for (const [ip, geo] of resolved) mergedEntries.set(ip, geo);
    const ordered = Array.from(mergedEntries.entries());
    if (ordered.length > GEO_CACHE_MAX_ENTRIES) {
      ordered.sort((a, b) => b[1].cachedAt - a[1].cachedAt);
      ordered.length = GEO_CACHE_MAX_ENTRIES;
    }
    const nextCache = Object.fromEntries(ordered);
    try {
      await writeExtraKey(GEO_CACHE_KEY, nextCache, GEO_CACHE_TTL);
    } catch (e) {
      console.warn(`  GeoIP cache write failed — ${e?.message || e}`);
    }
  }

  console.log(`  GeoIP: ${seenCached.size} cached, resolved ${resolved.size}/${capped.length} new IPs (${unresolvedIps.length} uncached)`);

  return threats.map((t) => {
    if (validCoords(t.lat, t.lon)) return t;
    const ip = geoTargetIp(t);
    const lookup = ip ? (validCache.get(ip) || resolved.get(ip)) : null;
    if (lookup) return { ...t, lat: lookup.lat, lon: lookup.lon, country: t.country || lookup.country };
    const cent = countryCentroid(t.country, t.indicator);
    if (cent) return { ...t, lat: cent.lat, lon: cent.lon };
    return t;
  });
}

// ========================================================================
// Source fetchers
// ========================================================================

const PROVIDER_MAX_DECODED_BYTES = 4 * 1024 * 1024;

function utf8JsonBytes(value) {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

function boundedText(value, maxBytes, required = false) {
  return typeof value === 'string' && value.length <= maxBytes
    && (!required || value.length > 0) && Buffer.byteLength(value, 'utf8') <= maxBytes;
}

function providerResult(ok, threats = [], observedAt = null, reason = 'upstream-error') {
  return { ok, threats, observedAt, outcome: ok ? 'observed' : 'unavailable', reason: ok ? 'success' : reason };
}

function providerRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length <= 64
    && !['error', 'errors', 'message', 'detail'].some(key => Object.hasOwn(value, key))
    && value.success !== false;
}

function providerIp(value) {
  return boundedText(value, 80, true) && isIP(value.trim()) !== 0;
}

function providerRow(row, source) {
  if (!providerRecord(row) || utf8JsonBytes(row) > 16384) return false;
  const fields = {
    feodo: ['ip_address', 'dst_ip', 'ip', 'ioc', 'host', 'status', 'c2_status', 'first_seen',
      'first_seen_utc', 'dateadded', 'last_online', 'last_seen', 'last_seen_utc',
      'malware', 'malware_family', 'family', 'tags', 'country', 'country_code',
      'port', 'hostname', 'as_number', 'as_name'],
    urlhaus: ['url', 'ioc', 'url_status', 'status', 'tags', 'host', 'ip_address', 'ip',
      'date_added', 'dateadded', 'firstseen', 'first_seen', 'last_online', 'last_seen',
      'threat', 'threat_type', 'country', 'country_code', 'id', 'urlhaus_reference',
      'urlhaus_link', 'reporter', 'blacklists', 'larted', 'takedown_time'],
    otx: ['indicator', 'ip', 'tags', 'title', 'description', 'created', 'modified', 'type', 'id', 'content'],
    abuseipdb: ['ipAddress', 'ip', 'abuseConfidenceScore', 'countryCode', 'country', 'lastReportedAt'],
  };
  if (Object.keys(row).some(key => !fields[source].includes(key)
    && !['latitude', 'lat', 'longitude', 'lon'].includes(key))) return false;
  const stringFields = ['ip_address', 'dst_ip', 'ip', 'ioc', 'host', 'indicator', 'ipAddress',
    'url', 'status', 'c2_status', 'url_status', 'country', 'country_code', 'countryCode',
    'malware', 'malware_family', 'family', 'threat', 'threat_type', 'title', 'description', 'type'];
  if (stringFields.some(key => row[key] != null && !boundedText(row[key], key === 'url' ? 1024 : 4096))) return false;
  const dateFields = ['first_seen', 'first_seen_utc', 'dateadded', 'last_online', 'last_seen',
    'last_seen_utc', 'date_added', 'firstseen', 'created', 'modified', 'lastReportedAt'];
  if (dateFields.some(key => row[key] != null && row[key] !== ''
    && (!boundedText(row[key], 80, true) || toEpochMs(row[key]) <= 0))) return false;
  if (row.tags != null && !(boundedText(row.tags, 4096)
    || (Array.isArray(row.tags) && row.tags.length <= 16 && row.tags.every(tag => boundedText(tag, 160))))) return false;
  for (const [keys, max] of [[['latitude', 'lat'], 90], [['longitude', 'lon'], 180]]) {
    if (keys.some(key => row[key] != null && ((typeof row[key] !== 'number' && !boundedText(row[key], 80, true))
      || !Number.isFinite(Number(row[key])) || toNum(row[key]) !== Number(row[key])
      || Math.abs(Number(row[key])) > max))) return false;
  }
  if (source === 'feodo') {
    const status = clean(row.status || row.c2_status || '', 30).toLowerCase();
    return providerIp(row.ip_address || row.dst_ip || row.ip || row.ioc || row.host)
      && ['', 'online', 'offline'].includes(status);
  }
  if (source === 'urlhaus') {
    const status = clean(row.url_status || row.status || '', 30).toLowerCase();
    const rawUrl = row.url || row.ioc;
    if (!boundedText(rawUrl, 1024, true) || !['', 'online', 'offline'].includes(status)) return false;
    try {
      const parsed = new URL(rawUrl);
      return ['http:', 'https:'].includes(parsed.protocol) && !!parsed.hostname;
    } catch { return false; }
  }
  if (source === 'otx') return providerIp(row.indicator || row.ip)
    && (row.type == null || ['IPv4', 'IPv6'].includes(row.type));
  const score = row.abuseConfidenceScore;
  return providerIp(row.ipAddress || row.ip) && typeof score === 'number'
    && Number.isInteger(score) && score >= 0 && score <= 100;
}

function otxIncomplete() {
  return Object.assign(new Error('Incomplete OTX page cannot establish source coverage'), { code: 'OTX_INCOMPLETE_PAGE' });
}

// A `next` cursor is followed only on the export endpoint itself; anything else means
// coverage cannot be established and nothing is fetched (the API key never leaves OTX).
function otxNextUrl(next) {
  if (next == null) return null;
  if (typeof next !== 'string') return undefined;
  let url;
  try { url = new URL(next); } catch { throw otxIncomplete(); }
  const exportUrl = new URL(OTX_INDICATORS_URL);
  if (url.origin !== exportUrl.origin || url.pathname !== exportUrl.pathname) throw otxIncomplete();
  return url.href;
}

// Page-level coverage checks run before row validation so a known-incomplete export is
// reported as incomplete even when its rows or wrapper are also malformed.
function otxPageCoverage(payload, page) {
  if (Array.isArray(payload)) {
    if (page > 1 || payload.length > MAX_LIMIT) throw otxIncomplete();
    return { next: null, count: null };
  }
  const rows = payload?.results;
  if (Array.isArray(rows) && rows.length > MAX_LIMIT) throw otxIncomplete();
  if (page === 1 && typeof payload?.previous === 'string') throw otxIncomplete();
  const next = otxNextUrl(payload?.next);
  const count = Number.isSafeInteger(payload?.count) && payload.count >= 0 ? payload.count : null;
  return { next, count };
}

async function providerRows(response, source, containerKeys, bareArray = false, otxPage = null) {
  let payload;
  try { payload = await response.json(); } catch { return null; }
  if (source === 'otx') {
    const { next, count } = otxPageCoverage(payload, otxPage.page);
    if (next === undefined) return null;
    if (count !== null && otxPage.count !== null && count !== otxPage.count) throw otxIncomplete();
    const pageRows = Array.isArray(payload) ? payload : payload?.results;
    if (Array.isArray(pageRows)) {
      for (const row of pageRows) otxPage.indicators.add(row?.indicator ?? row?.ip);
    }
    otxPage.count = count ?? otxPage.count;
    if (!next && otxPage.count !== null && Array.isArray(pageRows) && otxPage.indicators.size !== otxPage.count) {
      throw otxIncomplete();
    }
    otxPage.next = next;
  }
  if (utf8JsonBytes(payload) > PROVIDER_MAX_DECODED_BYTES) return null;
  let rows;
  if (bareArray && Array.isArray(payload)) rows = payload;
  else {
    if (!providerRecord(payload)) return null;
    const allowed = source === 'urlhaus' ? ['urls', 'data', 'query_status']
      : source === 'otx' ? ['results', 'count', 'next', 'previous']
      : source === 'abuseipdb' ? ['data', 'meta'] : ['data'];
    if (Object.keys(payload).some(key => !allowed.includes(key))) return null;
    if (source === 'otx' && ((payload.count !== undefined && (!Number.isSafeInteger(payload.count) || payload.count < 0))
      || ['next', 'previous'].some(key => payload[key] != null && !boundedText(payload[key], 4096)))) return null;
    if (source === 'abuseipdb' && payload.meta !== undefined
      && (!providerRecord(payload.meta) || Object.keys(payload.meta).some(key => key !== 'generatedAt')
        || (payload.meta.generatedAt !== undefined
          && (!boundedText(payload.meta.generatedAt, 80, true) || toEpochMs(payload.meta.generatedAt) <= 0)))) return null;
    if (source === 'urlhaus' && payload.query_status === 'no_results') {
      if (Object.keys(payload).some(key => !['query_status', 'urls'].includes(key))
        || (payload.urls !== undefined && (!Array.isArray(payload.urls) || payload.urls.length !== 0))) return null;
      return [];
    }
    if (payload.query_status !== undefined && payload.query_status !== 'ok') return null;
    const present = containerKeys.filter(key => Object.hasOwn(payload, key));
    if (present.length !== 1 || !Array.isArray(payload[present[0]])) return null;
    rows = payload[present[0]];
  }
  if (rows.length > 10000 || !rows.every(row => providerRow(row, source))) return null;
  return rows;
}

function c2IntelRows(text) {
  if (!boundedText(text, PROVIDER_MAX_DECODED_BYTES)) return null;
  const lines = text.split('\n');
  if (lines.length > 10000) return null;
  const rows = [];
  let header = false;
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (!boundedText(line, 16384)) return null;
    if (/^#?\s*ip,(?:description|ioc)$/i.test(line)) {
      if (header || rows.length > 0) return null;
      header = true;
      continue;
    }
    if (line.startsWith('#')) continue;
    const comma = line.indexOf(',');
    if (comma < 0 || !providerIp(line.slice(0, comma))
      || !boundedText(line.slice(comma + 1), 4096, true) || !line.slice(comma + 1).trim()) return null;
    rows.push(line);
  }
  return rows.length > 0 || header || !text.trim() ? rows : null;
}

async function fetchFeodo(cutoffMs) {
  try {
    const resp = await fetch(FEODO_URL, {
      headers: { Accept: 'application/json', 'User-Agent': CHROME_UA },
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
    if (!resp.ok) return providerResult(false);
    const records = await providerRows(resp, 'feodo', ['data'], true);
    if (records === null) return providerResult(false, [], null, 'invalid-payload');
    const threats = [];
    for (const r of records) {
      const ip = clean(r?.ip_address || r?.dst_ip || r?.ip || r?.ioc || r?.host, 80).toLowerCase();
      if (!isIp(ip)) continue;
      const status = clean(r?.status || r?.c2_status || '', 30).toLowerCase();
      if (status && status !== 'online' && status !== 'offline') continue;
      const firstSeen = toEpochMs(r?.first_seen || r?.first_seen_utc || r?.dateadded);
      const lastSeen = toEpochMs(r?.last_online || r?.last_seen || r?.last_seen_utc || r?.first_seen || r?.first_seen_utc);
      if ((lastSeen || firstSeen) && (lastSeen || firstSeen) < cutoffMs) continue;
      const mf = clean(r?.malware || r?.malware_family || r?.family, 80);
      const sev = status === 'online' && /emotet|qakbot|trickbot|dridex|ransom/i.test(mf) ? 'critical'
        : status === 'online' ? 'high' : 'medium';
      const t = sanitize({
        id: `feodo:${ip}`, type: 'c2_server', source: 'feodo', indicator: ip, indicatorType: 'ip',
        lat: toNum(r?.latitude ?? r?.lat), lon: toNum(r?.longitude ?? r?.lon),
        country: normCountry(r?.country || r?.country_code), severity: sev, malwareFamily: mf,
        tags: normTags(['botnet', 'c2', ...(normTags(r?.tags))]), firstSeen, lastSeen,
      });
      if (t) threats.push(t);
      if (threats.length >= MAX_LIMIT) break;
    }
    console.log(`  Feodo: ${threats.length} threats`);
    return providerResult(true, threats, Date.now());
  } catch (e) {
    console.warn(`  Feodo: failed — ${e.message}`);
    return providerResult(false);
  }
}

async function fetchUrlhaus(cutoffMs) {
  const authKey = clean(process.env.URLHAUS_AUTH_KEY || '', 200);
  if (!authKey) { console.log('  URLhaus: skipped (no URLHAUS_AUTH_KEY)'); return { ...providerResult(false, [], null, 'missing-key'), outcome: 'unconfigured' }; }
  try {
    const resp = await fetch(URLHAUS_RECENT_URL(MAX_LIMIT), {
      method: 'GET',
      headers: { Accept: 'application/json', 'Auth-Key': authKey, 'User-Agent': CHROME_UA },
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
    if (!resp.ok) return providerResult(false);
    const rows = await providerRows(resp, 'urlhaus', ['urls', 'data']);
    if (rows === null) return providerResult(false, [], null, 'invalid-payload');
    const threats = [];
    for (const r of rows) {
      const rawUrl = clean(r?.url || r?.ioc || '', 1024);
      const status = clean(r?.url_status || r?.status || '', 30).toLowerCase();
      if (status && status !== 'online') continue;
      const tags = normTags(r?.tags);
      let hostname = '';
      if (rawUrl) { try { hostname = clean(new URL(rawUrl).hostname, 255).toLowerCase(); } catch {} }
      const recordHost = clean(r?.host, 80).toLowerCase();
      const recordIp = clean(r?.ip_address || r?.ip, 80).toLowerCase();
      const ipCand = isIp(recordHost) ? recordHost : (isIp(hostname) ? hostname : '');
      const hostIp = !ipCand && isIp(recordIp) ? recordIp : '';
      const indType = ipCand ? 'ip' : (hostname ? 'domain' : 'url');
      const indicator = ipCand || hostname || rawUrl;
      if (!indicator) continue;
      // URLhaus /v1/urls/recent/ returns `date_added` (snake_case, e.g.
      // "2026-06-01 12:00:00 UTC"); the prior `dateadded` key never matched, so
      // both timestamps fell through to 0 (#4008). Keep the old keys as fallbacks.
      const firstSeen = toEpochMs(r?.date_added || r?.dateadded || r?.firstseen || r?.first_seen);
      const lastSeen = toEpochMs(r?.last_online || r?.last_seen || r?.date_added || r?.dateadded);
      if ((lastSeen || firstSeen) && (lastSeen || firstSeen) < cutoffMs) continue;
      const threat = clean(r?.threat || r?.threat_type || '', 40).toLowerCase();
      const allTags = tags.join(' ');
      const type = threat.includes('phish') || allTags.includes('phish') ? 'phishing'
        : threat.includes('malware') || threat.includes('payload') || allTags.includes('malware') ? 'malware_host'
        : 'malicious_url';
      const sev = type === 'phishing' ? 'medium'
        : tags.includes('ransomware') || tags.includes('botnet') ? 'critical'
        : type === 'malware_host' ? 'high' : 'medium';
      const t = sanitize({
        id: `urlhaus:${indType}:${indicator}`, type, source: 'urlhaus', indicator, indicatorType: indType, hostIp,
        lat: toNum(r?.latitude ?? r?.lat), lon: toNum(r?.longitude ?? r?.lon),
        country: normCountry(r?.country || r?.country_code), severity: sev,
        // URLhaus's threat field is a classification, not a malware family.
        malwareFamily: '', tags: normTags([threat, ...tags], 9), firstSeen, lastSeen,
      });
      if (t) threats.push(t);
      if (threats.length >= MAX_LIMIT) break;
    }
    console.log(`  URLhaus: ${threats.length} threats`);
    return providerResult(true, threats, Date.now());
  } catch (e) {
    console.warn(`  URLhaus: failed — ${e.message}`);
    return providerResult(false);
  }
}

async function fetchC2Intel() {
  try {
    const resp = await fetch(C2INTEL_URL, {
      headers: { Accept: 'text/plain', 'User-Agent': CHROME_UA },
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
    if (!resp.ok) return providerResult(false);
    const rows = c2IntelRows(await resp.text());
    if (rows === null) return providerResult(false, [], null, 'invalid-payload');
    const threats = [];
    for (const line of rows) {
      if (!line || line.startsWith('#')) continue;
      const ci = line.indexOf(',');
      if (ci < 0) continue;
      const ip = clean(line.slice(0, ci), 80).toLowerCase();
      if (!isIp(ip)) continue;
      const desc = clean(line.slice(ci + 1), 200);
      const mf = desc.replace(/^Possible\s+/i, '').replace(/\s+C2\s+IP$/i, '').trim() || 'Unknown';
      const tags = ['c2'];
      const dl = desc.toLowerCase();
      if (dl.includes('cobaltstrike') || dl.includes('cobalt strike')) tags.push('cobaltstrike');
      if (dl.includes('metasploit')) tags.push('metasploit');
      if (dl.includes('sliver')) tags.push('sliver');
      if (dl.includes('brute ratel') || dl.includes('bruteratel')) tags.push('bruteratel');
      const sev = /cobaltstrike|cobalt.strike|brute.?ratel/i.test(desc) ? 'high' : 'medium';
      const t = sanitize({
        id: `c2intel:${ip}`, type: 'c2_server', source: 'c2intel', indicator: ip, indicatorType: 'ip',
        lat: null, lon: null, country: '', severity: sev, malwareFamily: mf, tags: normTags(tags),
        firstSeen: 0, lastSeen: 0,
      });
      if (t) threats.push(t);
      if (threats.length >= MAX_LIMIT) break;
    }
    console.log(`  C2Intel: ${threats.length} threats`);
    return providerResult(true, threats, Date.now());
  } catch (e) {
    console.warn(`  C2Intel: failed — ${e.message}`);
    return providerResult(false);
  }
}

async function fetchOtx(days) {
  const apiKey = clean(process.env.OTX_API_KEY || '', 200);
  if (!apiKey) { console.log('  OTX: skipped (no OTX_API_KEY)'); return { ...providerResult(false, [], null, 'missing-key'), outcome: 'unconfigured' }; }
  try {
    const since = new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);
    const otxPage = { page: 0, indicators: new Set(), count: null, next: `${OTX_INDICATORS_URL}${encodeURIComponent(since)}` };
    const results = [];
    while (otxPage.next) {
      if (++otxPage.page > OTX_MAX_PAGES) throw otxIncomplete();
      const resp = await fetch(otxPage.next, {
        headers: { Accept: 'application/json', 'X-OTX-API-KEY': apiKey, 'User-Agent': CHROME_UA },
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      });
      if (!resp.ok) return providerResult(false);
      const rows = await providerRows(resp, 'otx', ['results'], true, otxPage);
      if (rows === null) return providerResult(false, [], null, 'invalid-payload');
      results.push(...rows);
    }
    const threats = [];
    for (const r of results) {
      const ip = clean(r?.indicator || r?.ip || '', 80).toLowerCase();
      if (!isIp(ip)) continue;
      const tags = normTags(r?.tags || []);
      const sev = tags.some((t) => /ransomware|apt|c2|botnet/.test(t)) ? 'high' : 'medium';
      const type = tags.some((t) => /c2|botnet/.test(t)) ? 'c2_server' : 'malware_host';
      const title = clean(r?.title || r?.description || '', 200);
      const t = sanitize({
        id: `otx:${ip}`, type, source: 'otx', indicator: ip, indicatorType: 'ip',
        lat: null, lon: null, country: '', severity: sev, malwareFamily: title, tags,
        firstSeen: toEpochMs(r?.created), lastSeen: toEpochMs(r?.modified || r?.created),
      });
      if (t) threats.push(t);
      if (threats.length >= MAX_LIMIT) break;
    }
    console.log(`  OTX: ${threats.length} threats`);
    return providerResult(true, threats, Date.now());
  } catch (e) {
    console.warn(`  OTX: failed — ${e.message}`);
    return providerResult(false, [], null, e.code === 'OTX_INCOMPLETE_PAGE' ? 'incomplete-page' : 'upstream-error');
  }
}

// A failed blacklist call (non-OK, e.g. a 429 from the daily cap, an invalid body, or a thrown error) falls back to the
// last good 24h list instead of publishing 0 rows, so the feed does not flap between
// 500 rows and none. The retained rows carry no fresh observation clock.
async function retainedAbuseIpDb(label, reason = 'upstream-error') {
  const cached = await verifySeedKey(ABUSEIPDB_CACHE_KEY).catch(() => null);
  if (Array.isArray(cached) && cached.length > 0) {
    console.warn(`  AbuseIPDB: ${label} — keeping ${cached.length} cached threats`);
    return { ...providerResult(true, cached), outcome: 'retained', reason: `${reason}-cache` };
  }
  console.warn(`  AbuseIPDB: ${label} — no cache`);
  return providerResult(false, [], null, reason);
}

async function fetchAbuseIpDb() {
  const apiKey = clean(process.env.ABUSEIPDB_API_KEY || '', 200);
  if (!apiKey) { console.log('  AbuseIPDB: skipped (no ABUSEIPDB_API_KEY)'); return { ...providerResult(false, [], null, 'missing-key'), outcome: 'unconfigured' }; }

  try {
    const lastCall = await verifySeedKey(ABUSEIPDB_RATE_KEY);
    const lastTs = lastCall?.calledAt || 0;
    if (Date.now() - lastTs < ABUSEIPDB_MIN_INTERVAL_MS) {
      const cached = await verifySeedKey(ABUSEIPDB_CACHE_KEY);
      if (Array.isArray(cached) && cached.length > 0) {
        console.log(`  AbuseIPDB: ${cached.length} threats (cached, called ${Math.round((Date.now() - lastTs) / 60000)}m ago)`);
        return { ...providerResult(true, cached), outcome: 'retained', reason: 'rate-cache' };
      }
      console.log('  AbuseIPDB: skipped (rate limit, no cache)');
      return providerResult(false, [], null, 'rate-cache-missing');
    }
  } catch (e) {
    console.warn('  AbuseIPDB: rate-limit check failed (Redis) — proceeding with caution:', e?.message || e);
    // Proceed to API call: a transient Redis blip should not permanently disable
    // the source. The 2h rate-limit interval + 10-min cron means at most 1 extra
    // call per Redis outage window, well within the 100/day free-plan budget.
  }

  try {
    const url = `${ABUSEIPDB_BLACKLIST_URL}?confidenceMinimum=90&limit=${Math.min(MAX_LIMIT, 500)}`;
    const resp = await fetch(url, {
      headers: { Accept: 'application/json', Key: apiKey, 'User-Agent': CHROME_UA },
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
    if (!resp.ok) return retainedAbuseIpDb(`HTTP ${resp.status}`);
    const records = await providerRows(resp, 'abuseipdb', ['data']);
    if (records === null) return retainedAbuseIpDb('invalid payload', 'invalid-payload');
    const threats = [];
    for (const r of records) {
      const ip = clean(r?.ipAddress || r?.ip || '', 80).toLowerCase();
      if (!isIp(ip)) continue;
      const score = toNum(r?.abuseConfidenceScore) ?? 0;
      const sev = score >= 95 ? 'critical' : (score >= 80 ? 'high' : 'medium');
      const t = sanitize({
        id: `abuseipdb:${ip}`, type: 'malware_host', source: 'abuseipdb', indicator: ip, indicatorType: 'ip',
        lat: toNum(r?.latitude ?? r?.lat), lon: toNum(r?.longitude ?? r?.lon),
        country: normCountry(r?.countryCode || r?.country), severity: sev, malwareFamily: '',
        tags: normTags([`score:${score}`]), firstSeen: 0, lastSeen: toEpochMs(r?.lastReportedAt),
      });
      if (t) threats.push(t);
      if (threats.length >= MAX_LIMIT) break;
    }
    console.log(`  AbuseIPDB: ${threats.length} threats`);
    await writeExtraKey(ABUSEIPDB_CACHE_KEY, threats, 86400).catch(() => {});
    await writeExtraKey(ABUSEIPDB_RATE_KEY, { calledAt: Date.now() }, 86400).catch(() => {});
    return providerResult(true, threats, Date.now());
  } catch (e) {
    return retainedAbuseIpDb(`failed — ${e.message}`);
  }
}

// ========================================================================
// Dedup + proto mapping
// ========================================================================

export function dedupeThreats(threats) {
  const map = new Map();
  for (const t of threats) {
    const key = `${t.source}:${t.indicatorType}:${t.indicator}`;
    const existing = map.get(key);
    if (!existing) { map.set(key, t); continue; }
    const eSeen = existing.lastSeen || existing.firstSeen;
    const cSeen = t.lastSeen || t.firstSeen;
    if (cSeen >= eSeen) {
      map.set(key, {
        ...existing,
        ...t,
        hostIp: t.hostIp || existing.hostIp || '',
        tags: normTags([...existing.tags, ...t.tags], t.source === 'urlhaus' ? 9 : 8),
      });
    } else if (!existing.hostIp && t.hostIp) {
      map.set(key, { ...existing, hostIp: t.hostIp });
    }
  }
  return Array.from(map.values());
}

// Issue #4008 — pure merge of WorldMonitor-observed first-seen. Resolves one
// canonical first-seen per indicator = min(every upstream date present this run,
// the prior persisted value); if no real date exists anywhere, stamps `nowMs`
// (first sighting). Two passes so the value is order-independent: every
// occurrence of the same IOC (e.g. seen via URLhaus + AbuseIPDB in one run) gets
// the SAME firstSeen even on the first run, regardless of which source's row
// comes first. Mutates each threat's `firstSeen` in place and returns the next
// persisted map, rebuilt from only the indicators present this run (self-pruning).
// Keyed by indicator identity (`indicatorType:indicator`). Pure (no I/O) so it is
// unit-testable.
export function mergeObservedFirstSeen(threats, priorMap, nowMs) {
  const prior = priorMap && typeof priorMap === 'object' ? priorMap : {};
  const next = {};
  // Pass 1: fold the earliest *real* (>0) date across all occurrences + prior.
  // Keys with no real date anywhere are recorded as 0 (resolved to nowMs below).
  for (const t of threats) {
    const key = `${t.indicatorType}:${t.indicator}`;
    const upstream = Number(t.firstSeen) > 0 ? Number(t.firstSeen) : 0;
    const stored = Number(prior[key]) > 0 ? Number(prior[key]) : 0;
    const candidates = [upstream, stored, next[key]].filter((v) => Number(v) > 0);
    next[key] = candidates.length ? Math.min(...candidates) : (next[key] ?? 0);
  }
  // Pass 2: any key still without a real date is a first sighting → nowMs; then
  // assign the resolved value to every occurrence so the snapshot is consistent.
  for (const t of threats) {
    const key = `${t.indicatorType}:${t.indicator}`;
    if (!(Number(next[key]) > 0)) next[key] = nowMs;
    t.firstSeen = next[key];
  }
  return { threats, nextMap: next };
}

// Redis wrapper around mergeObservedFirstSeen. Read/write failures are non-fatal:
// a missing prior map degrades to stamping `nowMs`, and a failed write just means
// next run re-stamps — neither should fail the seed.
async function applyObservedFirstSeen(threats, nowMs) {
  let prior = {};
  try {
    const raw = await verifySeedKey(FIRST_SEEN_KEY);
    if (raw && typeof raw === 'object') prior = raw;
  } catch (e) {
    console.warn(`  first-seen map read failed — ${e?.message || e}`);
  }
  const { nextMap } = mergeObservedFirstSeen(threats, prior, nowMs);
  try {
    await writeExtraKey(FIRST_SEEN_KEY, nextMap, FIRST_SEEN_TTL);
  } catch (e) {
    console.warn(`  first-seen map write failed — ${e?.message || e}`);
  }
}

export function toProto(raw) {
  return {
    id: raw.id,
    type: THREAT_TYPE_MAP[raw.type] || 'CYBER_THREAT_TYPE_UNSPECIFIED',
    source: SOURCE_MAP[raw.source] || 'CYBER_THREAT_SOURCE_UNSPECIFIED',
    indicator: raw.indicator,
    indicatorType: INDICATOR_TYPE_MAP[raw.indicatorType] || 'CYBER_THREAT_INDICATOR_TYPE_UNSPECIFIED',
    location: validCoords(raw.lat, raw.lon) ? { latitude: raw.lat, longitude: raw.lon } : undefined,
    country: raw.country,
    severity: SEVERITY_MAP[raw.severity] || 'CRITICALITY_LEVEL_UNSPECIFIED',
    malwareFamily: raw.malwareFamily,
    tags: raw.tags,
    firstSeenAt: raw.firstSeen,
    lastSeenAt: raw.lastSeen,
  };
}

// ========================================================================
// Main fetch function
// ========================================================================

async function fetchAllThreats() {
  const now = Date.now();
  const cutoffMs = now - DEFAULT_DAYS * 86400000;

  const [feodo, urlhaus, c2intel, otx, abuseipdb] = await Promise.all([
    fetchFeodo(cutoffMs),
    fetchUrlhaus(cutoffMs),
    fetchC2Intel(),
    fetchOtx(DEFAULT_DAYS),
    fetchAbuseIpDb(),
  ]);

  if (otx.reason === 'incomplete-page') {
    throw Object.assign(new Error('Incomplete OTX page prevents an unqualified cyber snapshot'), {
      code: 'OTX_INCOMPLETE_PAGE', nonRetryable: true,
    });
  }

  // A retained AbuseIPDB list (rate window or failed call) keeps the feed populated but is
  // not a fresh observation: a run where nothing was observed must fail, so seed-meta ages.
  const anyObserved = [feodo, urlhaus, c2intel, otx, abuseipdb].some((p) => p.ok && p.outcome === 'observed');
  if (!anyObserved) throw new Error('All 5 IOC sources failed');

  const combined = dedupeThreats([
    ...feodo.threats, ...urlhaus.threats, ...c2intel.threats, ...otx.threats, ...abuseipdb.threats,
  ]);

  console.log(`  Combined (deduped): ${combined.length}`);

  // #4008: stamp a stable per-indicator first-seen (upstream when present, else
  // WorldMonitor-observed) before sort/proto so `firstSeenAt` is populated for
  // every source, including AbuseIPDB/C2Intel which carry no upstream date.
  await applyObservedFirstSeen(combined, now);

  const hydrated = await hydrateCoordinates(combined, now);

  // Keep all threats — geo-resolved first, then unresolved (so the seed never returns 0
  // when GeoIP APIs are rate-limited). Frontend handles missing location gracefully.
  const results = hydrated.slice();
  const geoCount = results.filter((t) => validCoords(t.lat, t.lon)).length;
  console.log(`  Geo resolved: ${geoCount}/${results.length}`);

  results.sort((a, b) => {
    const bySev = (SEVERITY_RANK[SEVERITY_MAP[b.severity] || ''] || 0) - (SEVERITY_RANK[SEVERITY_MAP[a.severity] || ''] || 0);
    if (bySev !== 0) return bySev;
    return (b.lastSeen || b.firstSeen) - (a.lastSeen || a.firstSeen);
  });

  const threats = results.slice(0, MAX_CACHED_THREATS).map(toProto);
  const locatedThreats = threats.filter((t) => Boolean(t.location)).length;
  const unlocatedThreats = threats.length - locatedThreats;
  console.log(`  Final threats: ${threats.length} (${locatedThreats} with coords, ${unlocatedThreats} without)`);

  return { threats };
}

function validate(data) {
  return Array.isArray(data?.threats) && data.threats.length >= 1;
}

export function declareRecords(data) {
  return Array.isArray(data?.threats) ? data.threats.length : 0;
}

export function cyberThreatsAfterPublish(data) {
  const threats = Array.isArray(data?.threats) ? data.threats : [];
  const locatedCount = threats.filter(
    (t) => validCoords(t?.location?.latitude ?? null, t?.location?.longitude ?? null),
  ).length;
  return {
    freshnessMetaPatch: {
      locatedCount,
      unlocatedCount: threats.length - locatedCount,
    },
  };
}

// isMain guard so tests can import the pure helpers (mergeObservedFirstSeen,
// declareRecords) without triggering a live seed run. Matches the repo
// convention (see feedback_seed_isMain_guard); Railway still runs the seed via
// `node scripts/seed-cyber-threats.mjs` because argv[1] resolves to this file.
const isMain = process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/^.*[\\/]/, ''));
if (isMain) {
  runSeed('cyber', 'threats', CANONICAL_KEY, fetchAllThreats, {
    validateFn: validate,
    ttlSeconds: CACHE_TTL,
    sourceVersion: 'multi-ioc-v2',
    extraKeys: [{ key: BOOTSTRAP_KEY, declareRecords }],

    declareRecords,
    schemaVersion: 1,
    maxStaleMin: 240,
    afterPublish: withHistoryAfterPublish(cyberThreatsAfterPublish, cyberHistoryAfterPublish),
  }).catch((err) => {
    const _cause = err.cause ? ` (cause: ${err.cause.message || err.cause.code || err.cause})` : ''; console.error('FATAL:', (err.message || err) + _cause);
    process.exit(1);
  });
}

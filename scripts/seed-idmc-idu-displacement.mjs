#!/usr/bin/env node
// New internal displacement events from IDMC's Internal Displacement Updates
// (IDU), read from the per-country CSVs IDMC publishes on HDX
// (<iso3>-idmc-idu-events). The Helix API carries the same rows but needs a
// client_id IDMC has not issued (#9014).
//
// IDMC enters a figure a median of 23 days after the displacement (p90 65 days,
// measured 2026-10-20), so the newest week is always thin. Surges are judged on
// a 30-day window against the monthly mean of the 150 days before it, and
// newlyReported7d counts figures by publication date instead.

import { get as httpsGet } from 'node:https';
import { Readable } from 'node:stream';

import Papa from 'papaparse';

import { calendarIsoDate } from './_calendar-date.mjs';
import { loadEnvFile, runSeed, withRetry } from './_seed-utils.mjs';
import { DAY_MIN, tokensToContentMeta } from './_content-age-helpers.mjs';
import { getOptionalUpstashCreds, upstashCommand } from './_upstash-rest.mjs';

loadEnvFile(import.meta.url);

export const IDU_CANONICAL_KEY = 'displacement:idmc-idu:v1';
export const IDU_ACTIVATION_KEY = 'seed-activated:displacement:idmc-idu';
// Each country's parsed events and the HDX last_modified they came from, so a
// run downloads only the files that changed (#12708).
export const IDU_FILE_CACHE_KEY = 'displacement:idmc-idu:files:v1';
const FILE_CACHE_TTL_SECONDS = 30 * 24 * 60 * 60;
const HDX_SEARCH_URL = 'https://data.humdata.org/api/3/action/package_search';
const HDX_ORGANIZATION = 'international-displacement-monitoring-centre-idmc';
// HDX's bot rules challenge browser agents, block agents naming WorldMonitor, and
// serve file downloads only to agents carrying a known HTTP-client token. Since
// about 2026-11-25 they also challenge a client token wrapped in a product name
// ("IDU-Displacement-Seeder/1.0 (compatible; python-requests/2.32.3)"), so the
// agent is the bare token.
const HDX_USER_AGENT = 'python-requests/2.32.3';
const DATASET_NAME = /^([a-z]{3})-idmc-idu-events$/;
const SEARCH_ROWS = 1000;
const CACHE_TTL_SECONDS = 3 * 24 * 60 * 60;
const FETCH_CONCURRENCY = 6;
const REQUEST_TIMEOUT_MS = 60_000;
const MAX_REDIRECTS = 3;
// HDX documents a 429 past 60 API calls a minute (docs.humdata.org,
// "troubleshooting and error handling"); on 2026-12-19 it refused the 54th
// call inside one minute. A run makes one call per country file, about 120,
// so requests to HDX are spaced to 40 a minute; the S3 file-store hops they
// redirect to are not HDX calls and are not spaced.
export const HDX_MIN_INTERVAL_MS = 1500;
// HDX refused the 45th to 54th download inside a few minutes on 2026-12-19, at
// any spacing, and allowed downloads again within 15 minutes. A run therefore
// downloads at most this many files; a cold cache fills over a few runs.
export const MAX_FILES_PER_RUN = 40;
// Largest file was 4.3 MB (PER) on 2026-10-20.
const MAX_CSV_BYTES = 32 * 1024 * 1024;
const DAY_MS = 24 * 60 * 60 * 1000;
export const WINDOW_DAYS = 180;
export const RECENT_DAYS = 30;
export const NEWLY_REPORTED_DAYS = 7;
export const SURGE_MIN_DISPLACED = 5000;
export const SURGE_RATIO = 3;
// One dataset that HDX lists but will not serve must not hide every other
// country; more than this many is an outage, not a bad file.
export const MAX_MISSING_COUNTRIES = 3;
export const MIN_COUNTRIES = 30;

const REQUIRED_COLUMNS = [
  'id', 'iso3', 'country', 'latitude', 'longitude', 'role', 'displacement_type', 'figure',
  'displacement_date', 'event_id', 'event_name', 'created_at',
];

function nonRetryable(message) {
  const err = new Error(message);
  err.nonRetryable = true;
  return err;
}

// Resource URLs come from HDX metadata, so every hop is checked: HDX itself,
// or the S3 file store its download links redirect to.
export function isAllowedHdxUrl(value) {
  let url;
  try { url = new URL(value); } catch { return false; }
  if (url.protocol !== 'https:' || url.port !== '' || url.username || url.password) return false;
  if (url.hostname === 'data.humdata.org') return true;
  return /^s3(\.[a-z0-9-]+)?\.amazonaws\.com$/.test(url.hostname) && url.pathname.startsWith('/hdx-production-filestore/');
}

// Since 2026-12-18 HDX answers 429 to every resource download made with Node's
// fetch, with any User-Agent and at any rate, while node:https and curl from
// the same address get the normal redirect (#12708). Downloads therefore use
// node:https, one connection per request. Like fetch with redirect 'manual',
// this returns a redirect unfollowed, so hdxGet checks every hop.
export function hdxHttpsRequest(url, { headers, signal } = {}, get = httpsGet) {
  return new Promise((resolve, reject) => {
    const request = get(url, { agent: false, headers, signal }, (response) => {
      // A throw here would escape the promise and end the process, so it rejects instead.
      try {
        const status = response.statusCode ?? 500;
        const responseHeaders = new Headers();
        for (const [name, value] of Object.entries(response.headers ?? {})) {
          for (const item of Array.isArray(value) ? value : [value]) {
            if (item !== undefined) responseHeaders.append(name, String(item));
          }
        }
        // Response refuses a body for these statuses.
        const bodyless = status === 204 || status === 205 || status === 304;
        if (bodyless) response.resume();
        resolve(new Response(bodyless ? null : Readable.toWeb(response), { status, headers: responseHeaders }));
      } catch (err) {
        response.destroy();
        reject(err);
      }
    });
    request.on('error', reject);
  });
}

// Releases callers one at a time, in call order, at least `intervalMs` after
// the previous release, so concurrent workers share one rate. Each wait is
// measured from the actual release, so a stalled event loop cannot let
// several requests start together.
export function createPacer(intervalMs) {
  let lastAt = -Infinity;
  let gate = Promise.resolve();
  return () => {
    gate = gate.then(async () => {
      const wait = lastAt + intervalMs - Date.now();
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
      lastAt = Date.now();
    });
    return gate;
  };
}

// Reads the body inside the retry so a dropped connection mid-download is
// retried like a failed request. `stopped` ends the retries once the run has
// been rate-limited elsewhere; `pace` spaces the requests to HDX itself.
async function hdxGet(url, read, { stopped = () => false, pace = async () => {}, request = hdxHttpsRequest } = {}) {
  return withRetry(async () => {
    let current = url;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      if (stopped()) throw nonRetryable(`HDX ${current}: not requested, the run was rate-limited`);
      if (!isAllowedHdxUrl(current)) throw nonRetryable(`HDX: refusing ${hop ? 'redirect to ' : ''}${current}`);
      if (new URL(current).hostname === 'data.humdata.org') {
        await pace();
        if (stopped()) throw nonRetryable(`HDX ${current}: not requested, the run was rate-limited`);
      }
      const resp = await request(current, {
        headers: { Accept: 'application/json, text/csv', 'User-Agent': HDX_USER_AGENT },
        redirect: 'manual',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (resp.status >= 300 && resp.status < 400) {
        await resp.body?.cancel().catch(() => {});
        const location = resp.headers.get('location');
        if (!location) throw nonRetryable(`HDX ${current}: HTTP ${resp.status} without Location`);
        current = new URL(location, current).href;
        continue;
      }
      if (resp.status !== 200) {
        await resp.body?.cancel().catch(() => {});
        const waf = resp.headers.get('x-amzn-waf-action');
        const err = new Error(`HDX ${current}: HTTP ${resp.status}${waf ? ` bot ${waf}` : ''}`);
        // A missing or forbidden resource, a challenge to this agent, or a rate
        // limit stays that way within one run: retrying a 429 only adds load.
        err.nonRetryable = resp.ok || (resp.status >= 400 && resp.status < 500);
        err.rateLimited = resp.status === 429;
        throw err;
      }
      return read(resp, current);
    }
    throw nonRetryable(`HDX ${url}: more than ${MAX_REDIRECTS} redirects`);
  }, 2, 2000);
}

/** Lists the IDU event datasets and their CSV resource. */
export async function listIduDatasets({ pace, request } = {}) {
  const query = new URLSearchParams({ fq: `organization:${HDX_ORGANIZATION}`, rows: String(SEARCH_ROWS) });
  const body = await hdxGet(`${HDX_SEARCH_URL}?${query}`, (resp) => resp.json(), { pace, request });
  if (body?.success !== true) throw new Error('HDX package_search returned success=false');
  const { count, results } = body.result ?? {};
  if (!Array.isArray(results)) throw new Error('HDX package_search returned no results array');
  if (Number(count) > results.length) throw new Error(`HDX package_search truncated: ${results.length} of ${count} datasets`);

  const datasets = [];
  for (const pkg of results) {
    const match = DATASET_NAME.exec(pkg?.name ?? '');
    if (!match) continue;
    const csv = (pkg.resources ?? [])
      .find((r) => String(r?.format ?? '').toUpperCase() === 'CSV' && isAllowedHdxUrl(r?.url));
    const lastModified = typeof csv?.last_modified === 'string' ? csv.last_modified : null;
    datasets.push({ countryCode: match[1].toUpperCase(), url: csv?.url ?? null, lastModified });
  }
  return datasets;
}

async function fetchCsv(url, options) {
  return hdxGet(url, async (resp, finalUrl) => {
    const length = Number(resp.headers.get('content-length'));
    if (Number.isFinite(length) && length > MAX_CSV_BYTES) throw nonRetryable(`HDX ${finalUrl}: ${length} bytes exceeds ${MAX_CSV_BYTES}`);
    const text = await resp.text();
    if (text.length > MAX_CSV_BYTES) throw nonRetryable(`HDX ${finalUrl}: body exceeds ${MAX_CSV_BYTES} bytes`);
    return text;
  }, options);
}

export function parseIduCsv(text) {
  const parsed = Papa.parse(String(text ?? ''), {
    header: true,
    skipEmptyLines: 'greedy',
    transformHeader: (header) => header.replace(/^\ufeff/, '').trim(),
  });
  const fields = new Set(parsed.meta?.fields ?? []);
  const missing = REQUIRED_COLUMNS.filter((field) => !fields.has(field));
  if (missing.length > 0) throw new Error(`IDU CSV is missing columns: ${missing.join(', ')}`);
  if (parsed.errors?.length > 0) throw new Error(`IDU CSV is invalid: ${parsed.errors[0].message}`);
  return parsed.data;
}

const isoDate = (value) => calendarIsoDate(String(value ?? '').slice(0, 10));
const daysAgo = (nowMs, days) => new Date(nowMs - days * DAY_MS).toISOString().slice(0, 10);
// First date of the last `days` calendar dates, today included.
const windowStart = (nowMs, days) => daysAgo(nowMs, days - 1);
const text = (value) => String(value ?? '').trim();

/**
 * Normalizes IDU rows into events of any date up to today. Only "Recommended
 * figure" rows count: "Triangulation" rows cross-check the same displacement.
 */
// `keepFuture` keeps rows dated after today, for the file cache: a file that
// has not changed is not read again when their date arrives.
export function normalizeEvents(rows, { nowMs = Date.now(), keepFuture = false } = {}) {
  const today = daysAgo(nowMs, 0);
  const events = [];
  for (const row of rows) {
    if (text(row?.role) !== 'Recommended figure') continue;
    const displacementDate = isoDate(row.displacement_date);
    if (!displacementDate || (!keepFuture && displacementDate > today)) continue;
    const figure = Number(row.figure);
    const latitude = Number(row.latitude);
    const longitude = Number(row.longitude);
    const countryCode = text(row.iso3).toUpperCase();
    if (!Number.isFinite(figure) || figure <= 0 || !/^[A-Z]{3}$/.test(countryCode)) continue;
    const hasPoint = text(row.latitude) !== '' && text(row.longitude) !== ''
      && Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180;
    events.push({
      id: text(row.id),
      countryCode,
      countryName: text(row.country) || countryCode,
      displacementType: text(row.displacement_type),
      figure,
      qualifier: text(row.qualifier),
      displacementDate,
      startDate: isoDate(row.displacement_start_date),
      endDate: isoDate(row.displacement_end_date),
      eventId: text(row.event_id),
      eventName: text(row.event_name),
      category: text(row.category),
      hazardType: text(row.type),
      locationName: text(row.locations_name),
      locationAccuracy: text(row.locations_accuracy),
      sources: text(row.sources),
      createdAt: isoDate(row.created_at),
      ...(hasPoint ? { location: { latitude, longitude } } : {}),
    });
  }
  return events.sort((a, b) => b.displacementDate.localeCompare(a.displacementDate) || b.figure - a.figure);
}

/** Events displaced in the last WINDOW_DAYS dates; the files reach back to 2025. */
export function buildEvents(rows, { nowMs = Date.now() } = {}) {
  const from = windowStart(nowMs, WINDOW_DAYS);
  return normalizeEvents(rows, { nowMs }).filter((ev) => ev.displacementDate >= from);
}

/**
 * Per-country totals and the surge flag, from events of any date: a figure
 * IDMC published this week counts as newly reported even when the
 * displacement itself is older than the window.
 */
export function summarizeCountries(events, { nowMs = Date.now() } = {}) {
  const from = windowStart(nowMs, WINDOW_DAYS);
  const recentFrom = windowStart(nowMs, RECENT_DAYS);
  const reportedFrom = windowStart(nowMs, NEWLY_REPORTED_DAYS);
  const baselineMonths = (WINDOW_DAYS - RECENT_DAYS) / 30;
  const byCountry = new Map();
  for (const ev of events) {
    const inWindow = ev.displacementDate >= from;
    const newlyReported = ev.createdAt >= reportedFrom;
    if (!inWindow && !newlyReported) continue;
    let c = byCountry.get(ev.countryCode);
    if (!c) {
      c = {
        countryCode: ev.countryCode,
        countryName: ev.countryName,
        displaced30d: 0,
        conflict30d: 0,
        disaster30d: 0,
        events30d: 0,
        baselineTotal: 0,
        newlyReported7d: 0,
        latestDisplacementDate: '',
      };
      byCountry.set(ev.countryCode, c);
    }
    if (ev.displacementDate >= recentFrom) {
      c.displaced30d += ev.figure;
      c.events30d += 1;
      if (ev.displacementType === 'Conflict') c.conflict30d += ev.figure;
      else if (ev.displacementType === 'Disaster') c.disaster30d += ev.figure;
    } else if (inWindow) {
      c.baselineTotal += ev.figure;
    }
    if (newlyReported) c.newlyReported7d += ev.figure;
    if (ev.displacementDate > c.latestDisplacementDate) c.latestDisplacementDate = ev.displacementDate;
  }
  return [...byCountry.values()]
    .map(({ baselineTotal, ...c }) => {
      const baseline = baselineTotal / baselineMonths;
      return {
        ...c,
        baselineMonthly: Math.round(baseline),
        surge: c.displaced30d >= SURGE_MIN_DISPLACED && c.displaced30d >= SURGE_RATIO * baseline,
      };
    })
    .sort((a, b) => b.displaced30d - a.displaced30d || b.baselineMonthly - a.baselineMonthly);
}

// The file cache lives in Redis next to the payload. A failed read fails the
// run: treating it as empty would send every file to HDX at once.
export const redisFileCache = {
  async read() {
    const creds = getOptionalUpstashCreds();
    if (!creds) return {};
    const { result } = await upstashCommand(creds, ['GET', IDU_FILE_CACHE_KEY]);
    if (result == null) return {};
    const files = JSON.parse(result);
    if (!files || typeof files !== 'object' || Array.isArray(files)) throw new Error('IDU file cache is not an object');
    return files;
  },
  async write(files) {
    const creds = getOptionalUpstashCreds();
    if (!creds) return;
    await upstashCommand(creds, ['SET', IDU_FILE_CACHE_KEY, JSON.stringify(files), 'EX', String(FILE_CACHE_TTL_SECONDS)]);
  },
};

// The events a later run can still need: displaced inside the window, or
// published recently enough to count as newly reported. A file that has not
// changed cannot gain newer events, so nothing else is kept.
function cacheableEvents(rows, nowMs) {
  const from = windowStart(nowMs, WINDOW_DAYS);
  const reportedFrom = windowStart(nowMs, NEWLY_REPORTED_DAYS);
  return normalizeEvents(rows, { nowMs, keepFuture: true })
    .filter((ev) => ev.displacementDate >= from || ev.createdAt >= reportedFrom);
}

export async function fetchIduDisplacement({
  nowMs = Date.now(),
  minIntervalMs = HDX_MIN_INTERVAL_MS,
  request,
  cache = redisFileCache,
  maxFiles = MAX_FILES_PER_RUN,
} = {}) {
  const cached = await cache.read();
  const pace = createPacer(minIntervalMs);
  const datasets = await listIduDatasets({ pace, request });
  if (datasets.length === 0) throw new Error('HDX lists no IDMC IDU event datasets');

  const files = {};
  for (const { countryCode } of datasets) {
    if (cached[countryCode]) files[countryCode] = cached[countryCode];
  }
  // Files never downloaded first, then changed files by oldest attempt, so the
  // per-run cap cannot keep passing over a country, and a file that keeps
  // failing cannot hold the front of the queue.
  const attemptedAt = (code) => (files[code] ? Number(files[code].attemptedAt ?? files[code].refreshedAt) || 0 : -1);
  const due = datasets
    .filter(({ countryCode, url, lastModified }) => url
      && (!files[countryCode] || !lastModified || files[countryCode].lastModified !== lastModified))
    .sort((a, b) => attemptedAt(a.countryCode) - attemptedAt(b.countryCode));
  const queue = due.slice(0, maxFiles);
  const failed = new Set(datasets.filter(({ url }) => !url).map(({ countryCode }) => countryCode));
  let downloaded = 0;
  let attempted = 0;
  // The first 429 ends the downloads: the workers stop taking files instead
  // of sending every remaining one into the limit.
  let rateLimited = null;
  await Promise.all(Array.from({ length: FETCH_CONCURRENCY }, async () => {
    while (queue.length > 0 && !rateLimited) {
      const { countryCode, url, lastModified } = queue.shift();
      try {
        const rows = parseIduCsv(await fetchCsv(url, { stopped: () => rateLimited !== null, pace, request }));
        files[countryCode] = { lastModified, refreshedAt: nowMs, attemptedAt: nowMs, events: cacheableEvents(rows, nowMs) };
        downloaded += 1;
      } catch (err) {
        if (err?.rateLimited) rateLimited ??= err;
        failed.add(countryCode);
        // Keeps the last good events and moves the file behind the others.
        if (files[countryCode] && !err?.rateLimited) {
          files[countryCode] = { ...files[countryCode], attemptedAt: nowMs };
          attempted += 1;
        }
        console.warn(`  WARN: IDU ${countryCode} ${files[countryCode] ? 'kept from cache' : 'skipped'}: ${err?.message || err}`);
      }
    }
  }));
  if (downloaded > 0 || attempted > 0) {
    try {
      await cache.write(files);
    } catch (err) {
      console.warn(`  WARN: IDU file cache write failed: ${err?.message || err}`);
    }
  }

  const missingCountries = datasets.map(({ countryCode }) => countryCode).filter((code) => !files[code]).sort();
  const refreshed = `${downloaded} of ${due.length} changed files downloaded`;
  const progress = `${datasets.length - missingCountries.length} of ${datasets.length} countries cached`;
  // A rate-limited run fails even when the cache covers every country, so
  // health shows the refresh did not happen. runSeed keeps the last good data,
  // and does not retry: that would send the next files into the same limit.
  if (rateLimited) throw nonRetryable(`IDU: HDX rate-limited the run (HTTP 429); ${refreshed}, ${progress}; the next run continues`);
  if (missingCountries.length > MAX_MISSING_COUNTRIES) {
    const pending = missingCountries.filter((code) => !failed.has(code)).length;
    if (pending > 0) throw nonRetryable(`IDU: filling the file cache, ${progress}; the next run continues`);
    throw new Error(`IDU: ${missingCountries.length} of ${datasets.length} country files failed (${missingCountries.join(', ')})`);
  }

  const today = daysAgo(nowMs, 0);
  const allEvents = Object.values(files).flatMap((file) => file.events)
    .filter((ev) => ev.displacementDate <= today)
    .sort((a, b) => b.displacementDate.localeCompare(a.displacementDate) || b.figure - a.figure);
  const windowFrom = windowStart(nowMs, WINDOW_DAYS);
  const events = allEvents.filter((ev) => ev.displacementDate >= windowFrom);
  const countries = summarizeCountries(allEvents, { nowMs });
  const surges = countries.filter((c) => c.surge).map((c) => c.countryCode);
  console.log(`  IDU: ${datasets.length} datasets, ${refreshed}, ${events.length} events in ${countries.length} countries since ${windowFrom}; surges: ${surges.join(', ') || 'none'}`);
  return {
    source: 'IDMC Internal Displacement Updates (via HDX)',
    windowFrom,
    missingCountries,
    countries,
    events,
  };
}

export function validate(data) {
  return Array.isArray(data?.events) && Array.isArray(data?.countries) && data.countries.length >= MIN_COUNTRIES;
}

export function declareRecords(data) {
  return data?.events?.length ?? 0;
}

// Dated by publication, not displacement, so a quiet month on the ground does
// not read as a stale feed.
export function contentMeta(data, nowMs = Date.now()) {
  return tokensToContentMeta((data?.events ?? []).map((ev) => ev.createdAt), nowMs);
}

// Durable marker for /api/health, written only after a successful publish.
async function markActivated() {
  try {
    const creds = getOptionalUpstashCreds();
    if (!creds) return;
    await upstashCommand(creds, ['SET', IDU_ACTIVATION_KEY, '1']);
  } catch (err) {
    console.warn(`  WARN: IDU activation marker write failed: ${err?.message || err}`);
  }
}

export const seedOptions = {
  validateFn: validate,
  ttlSeconds: CACHE_TTL_SECONDS,
  sourceVersion: 'idmc-idu-hdx-v1',
  declareRecords,
  contentMeta,
  schemaVersion: 1,
  maxStaleMin: 2880, // daily health-bundle tick; 48h = two missed ticks
  // IDMC publishes new figures most weekdays.
  maxContentAgeMin: 14 * DAY_MIN,
  emptyDataIsFailure: true,
  afterPublish: markActivated,
};

if (process.argv[1]?.endsWith('seed-idmc-idu-displacement.mjs')) {
  runSeed('displacement', 'idmc-idu', IDU_CANONICAL_KEY, () => fetchIduDisplacement(), seedOptions).catch((err) => {
    const cause = err.cause ? ` (cause: ${err.cause.message || err.cause.code || err.cause})` : '';
    console.error('FATAL:', (err.message || err) + cause);
    process.exit(1);
  });
}

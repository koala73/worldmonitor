// US restricted-party lists that are not in the Consolidated Screening List:
// DoD Section 1260H Chinese military companies (with their named subsidiaries),
// FAR Section 889 covered telecom companies, the FCC Covered List and the DHS
// UFLPA Entity List. None of them is in the CSL, so most of their names returned
// no screening result.
//
// The rows come from the us-restricted-parties daily release
// (data CC BY 4.0, rebuilt daily from the Federal Register, the eCFR, the FCC
// Covered List page and the DHS UFLPA Entity List; each row keeps its source link).
// Every list file is checked against the sha256 and record count in the same
// release's manifest.json, so a file from a different release, a truncated
// download or an edited file is an ingest failure, not data.
//
// Like the CSL, these rows feed screening and the change feed only, never
// pressure scores or country counts. Tests import this module, not the seeder.
//
// Optional paid source: with US_RESTRICTED_PARTIES_KEY set, the same four files
// are read from the publisher's premium build (same names, same manifest hash
// and count checks). It adds LEI, UEI, EIN and CIK identifiers, kept as lei:,
// uei:, ein: and cik: ids that screening matches like IMO numbers, and rows for
// companies under a listed party (LISTED: false). Those rows are not listings:
// they come back as `related`, with no source list and the id of their listed
// parent, so they are screened but never diffed into the change feed. The key
// is sent only to that host. Unset, or when the premium manifest cannot be read
// or accepted within its share of the deadline, the free release above is used
// exactly as before.

import { createHash } from 'node:crypto';
import { withSourceRequestDiagnostics } from './lib/source-request-diagnostics.mjs';
import { CHROME_UA } from './_seed-utils.mjs';
import { normalizeName, readResponseLimited } from './_sema-sanctions.mjs';
import { calendarIsoDate } from './_calendar-date.mjs';

export const URP_RELEASE_URL = 'https://github.com/Mattbusel/us-restricted-parties/releases/latest/download/';
export const URP_MANIFEST_URL = `${URP_RELEASE_URL}manifest.json`;
export const URP_PREMIUM_URL = 'https://feed.tensorust.com/v1/latest/';
const URP_PREMIUM_HOST = new URL(URP_PREMIUM_URL).hostname;
// Each list file is under 200 KB today; the manifest is about 8 KB.
export const URP_MAX_BYTES = 4 * 1024 * 1024;
// Runs alongside SEMA (45s), so it adds nothing to the fetch phase.
export const URP_TIMEOUT_MS = 30_000;
const URP_MIN_BUDGET_MS = 5_000;
// The premium manifest gets this share of the fetch budget, so a stalled
// premium host leaves the free manifest and files the rest.
export const URP_PREMIUM_MANIFEST_SHARE = 1 / 3;
// Release downloads redirect from github.com to GitHub's asset host.
const URP_ASSET_ORIGIN = 'https://release-assets.githubusercontent.com';
const URP_HOSTS = new Set([
  new URL(URP_RELEASE_URL).hostname,
  new URL(URP_ASSET_ORIGIN).hostname,
  'objects.githubusercontent.com',
  URP_PREMIUM_HOST,
]);
const URP_REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const URP_MAX_REDIRECTS = 3;
const NOTICE_MAX = 200;
const ALIAS_MAX = 10;

// manifest list key -> seeder source key. One key per list, so each list gets
// its own health, retention, coverage gap and 5% removal guard. The release also
// carries an interim BIOSECURE file; it repeats 1260H rows, so it is not read.
const URP_LISTS = {
  us_dod_1260h: 'US-1260H',
  us_far_889: 'US-889',
  us_fcc_covered: 'US-FCC',
  us_dhs_uflpa: 'US-UFLPA',
};
export const URP_SOURCES = Object.values(URP_LISTS);
// RECORD_IDs are the list key plus a slug of the name, stable across builds.
export const URP_ROW_ID = /^[a-z0-9_]{1,32}-[a-z0-9-]{1,160}$/;
// Premium identifier types kept for screening: id prefix and value shape. The
// other types the premium build carries (ticker, FCC FRN) are not screened.
const URP_ID_TYPES = {
  LEI: ['lei', /^[A-Z0-9]{18}\d{2}$/],
  US_UEI: ['uei', /^[A-Z0-9]{12}$/],
  US_EIN: ['ein', /^\d{9}$/],
  SEC_CIK: ['cik', /^\d{1,10}$/],
};

const text = value => (typeof value === 'string' ? value.trim() : '');
const dayMs = value => {
  const day = text(value);
  const ms = calendarIsoDate(day) ? Date.parse(`${day}T00:00:00Z`) : NaN;
  return Number.isFinite(ms) ? ms : null;
};

/** A premium IDENTIFIERS entry as a screening id such as `lei:5493001NTNQJDH60PM02`, or ''. */
function urpIdentifier(entry) {
  const [prefix, shape] = URP_ID_TYPES[text(entry?.TRUSTED_ID_TYPE)] ?? [];
  const value = text(entry?.TRUSTED_ID_NUMBER).toUpperCase().replace(/-/g, '');
  if (!prefix || !shape.test(value)) return '';
  // SEC zero-pads CIKs to ten digits; keep the bare number.
  return `${prefix}:${prefix === 'cik' ? value.replace(/^0+(?=\d)/, '') : value}`;
}

function urpRecord(row, list, source) {
  const name = text(row?.NAME_ORG);
  const recordId = text(row?.RECORD_ID);
  if (!name || !URP_ROW_ID.test(recordId) || !recordId.startsWith(`${list}-`)) return null;
  const own = normalizeName(name);
  const aliases = [];
  for (const entry of Array.isArray(row.NAMES) ? row.NAMES : []) {
    const alias = entry?.NAME_TYPE === 'ALIAS' ? text(entry.NAME_ORG) : '';
    const normalized = normalizeName(alias);
    if (normalized && normalized !== own && !aliases.some(a => normalizeName(a) === normalized)) aliases.push(alias);
    if (aliases.length === ALIAS_MAX) break;
  }
  // A bare Federal Register document number reads as a citation with its prefix.
  const doc = text(row.SOURCE_DOC);
  const notice = /^\d{4}-\d{4,6}$/.test(doc) ? `FR Doc ${doc}` : doc;
  const url = text(row.SOURCE_URL);
  // Premium rows carry Senzing IDENTIFIERS; free rows have none.
  const identifiers = [];
  for (const entry of Array.isArray(row.IDENTIFIERS) ? row.IDENTIFIERS : []) {
    const id = urpIdentifier(entry);
    if (id && !identifiers.includes(id)) identifiers.push(id);
    if (identifiers.length === ALIAS_MAX) break;
  }
  // A premium row for a company under a listed party (LISTED: false) is not a
  // listing. It names its listed parent by RECORD_ID in RELATIONSHIPS.
  const related = row.LISTED === false;
  const parents = [];
  for (const relation of related && Array.isArray(row.RELATIONSHIPS) ? row.RELATIONSHIPS : []) {
    const key = text(relation?.REL_POINTER_KEY);
    const parent = `${source}:${key}`;
    if (URP_ROW_ID.test(key) && key.startsWith(`${list}-`) && key !== recordId && !parents.includes(parent)) parents.push(parent);
  }
  if (related && !parents.length) return null;
  return {
    id: `${source}:${recordId}`,
    name,
    entityType: row.RECORD_TYPE === 'ORGANIZATION' ? 'SANCTIONS_ENTITY_TYPE_ENTITY' : 'SANCTIONS_ENTITY_TYPE_UNSPECIFIED',
    countryCodes: [],
    countryNames: [],
    programs: [],
    sourceLists: related ? [] : [source],
    effectiveAt: String(dayMs(row.LISTED_ON) ?? 0),
    _aliases: aliases,
    _identifiers: identifiers,
    ...(related ? { _listedParents: parents } : {}),
    ...(notice ? { _notice: notice.slice(0, NOTICE_MAX) } : {}),
    ...(url.startsWith('https://') ? { _url: url } : {}),
  };
}

export const sha256Hex = body => createHash('sha256').update(body).digest('hex');

/**
 * Parse one list file against its manifest entry. A hash or count mismatch, or
 * a file with no usable rows, is an error for that list so it is retained.
 * `records` are the listings; `related` are premium rows for companies under a
 * listed party, each kept only while that party is a listing in the same file.
 */
export function parseUrpList(list, body, entry, nowMs) {
  if (!entry || typeof entry !== 'object' || typeof entry.sha256 !== 'string') return { records: [], publishedAt: 0, error: 'URP_LIST_MISSING' };
  if (sha256Hex(body) !== entry.sha256.toLowerCase()) return { records: [], publishedAt: 0, error: 'URP_HASH_MISMATCH' };
  const source = URP_LISTS[list];
  const records = new Map();
  const relatedRows = new Map();
  let lines = 0;
  for (const line of body.toString('utf8').split('\n')) {
    if (!line.trim()) continue;
    lines += 1;
    let row;
    try { row = JSON.parse(line); } catch { return { records: [], publishedAt: 0, error: 'URP_INVALID_ROW' }; }
    const record = urpRecord(row, list, source);
    if (!record || records.has(record.id) || relatedRows.has(record.id)) continue;
    (record._listedParents ? relatedRows : records).set(record.id, record);
  }
  if (!Number.isSafeInteger(entry.records) || entry.records <= 0 || entry.records !== lines) {
    return { records: [], publishedAt: 0, error: 'URP_COUNT_MISMATCH' };
  }
  if (!records.size) return { records: [], publishedAt: 0, error: 'URP_LIST_MISSING' };
  // This timestamp comes from the published build. Unchanged bytes can
  // suppress a release, so its age does not tell us if a later fetch failed.
  const fetchedAt = Date.parse(text(entry.fetched_at));
  if (!Number.isSafeInteger(fetchedAt) || fetchedAt <= 0 || fetchedAt > nowMs) {
    return { records: [], publishedAt: 0, error: 'URP_FETCH_UNCONFIRMED' };
  }
  const related = [];
  for (const record of relatedRows.values()) {
    const parents = record._listedParents.filter(id => records.has(id));
    if (parents.length) related.push({ ...record, _listedParents: parents });
  }
  return { records: [...records.values()], related, publishedAt: fetchedAt, error: null };
}

/** Milliseconds the downloads may take before `deadlineAt`, or 0 when too little is left. */
export function urpFetchBudget(deadlineAt, nowMs, timeoutMs = URP_TIMEOUT_MS) {
  const budget = Math.min(timeoutMs, deadlineAt - nowMs);
  return budget >= URP_MIN_BUDGET_MS ? budget : 0;
}

async function download(fetchFn, url, { accept, signal, maxBytes, observe = () => {}, key = '' }) {
  let target = new URL(url);
  for (let hop = 0; ; hop += 1) {
    if (target.protocol !== 'https:' || !URP_HOSTS.has(target.hostname)) throw new Error('URP_UNEXPECTED_HOST');
    const headers = { Accept: accept, 'User-Agent': CHROME_UA };
    if (key && target.hostname === URP_PREMIUM_HOST) headers.Authorization = `Bearer ${key}`;
    const response = await fetchFn(target.href, { headers, redirect: 'manual', signal });
    observe(response);
    if (response.ok) {
      const { text: body } = await readResponseLimited(response, maxBytes);
      return Buffer.from(body, 'utf8');
    }
    await response.body?.cancel();
    if (!URP_REDIRECT_STATUSES.has(response.status)) throw new Error(`HTTP ${response.status}`);
    const location = response.headers.get('Location');
    if (!location || hop === URP_MAX_REDIRECTS) throw new Error('URP_INVALID_REDIRECT');
    target = new URL(location, target);
  }
}

/**
 * Fetch the manifest and the four list files without throwing. A failed manifest
 * is an error for every list; a failed list file is an error for that list only.
 */
export async function ingestUsRestrictedEntries({
  fetchFn = globalThis.fetch,
  now = Date.now(),
  maxBytes = URP_MAX_BYTES,
  timeoutMs = URP_TIMEOUT_MS,
  deadlineAt = Infinity,
  premiumKey = process.env.US_RESTRICTED_PARTIES_KEY,
} = {}) {
  const key = typeof premiumKey === 'string' ? premiumKey.trim() : '';
  const budget = urpFetchBudget(deadlineAt, Date.now(), timeoutMs);
  if (!budget) return { lists: {}, error: 'URP_FETCH_DEADLINE' };
  try {
    return await withSourceRequestDiagnostics({ source: 'us-restricted-parties' }, async observe => {
      const signal = AbortSignal.timeout(budget);
      let base = URP_RELEASE_URL;
      let manifest = null;
      if (key) {
        // Its own shorter deadline: a stalled premium host must not use up the
        // budget the free manifest and files need.
        const premiumSignal = AbortSignal.any([signal, AbortSignal.timeout(Math.floor(budget * URP_PREMIUM_MANIFEST_SHARE))]);
        try {
          const premium = JSON.parse((await download(fetchFn, `${URP_PREMIUM_URL}manifest.json`,
            { accept: 'application/json', signal: premiumSignal, maxBytes, observe, key })).toString('utf8'));
          if (premium && typeof premium.lists === 'object' && premium.lists !== null) {
            manifest = premium;
            base = URP_PREMIUM_URL;
          }
        } catch {
          // Optional source: any failure reads the free release for this run.
        }
      }
      manifest ??= JSON.parse((await download(fetchFn, URP_MANIFEST_URL,
        { accept: 'application/json', signal, maxBytes, observe })).toString('utf8'));
      if (!manifest || typeof manifest.lists !== 'object' || manifest.lists === null) return { lists: {}, error: 'URP_INVALID_MANIFEST' };
      const results = await Promise.all(Object.entries(URP_LISTS).map(async ([list, source]) => {
        if (Object.hasOwn(manifest.errors ?? {}, list)) {
          return [source, { records: [], publishedAt: 0, error: 'URP_UPSTREAM_FAILED' }];
        }
        const entry = manifest.lists[list];
        const file = typeof entry?.file === 'string' && /^[a-z0-9_]+\.jsonl$/.test(entry.file) ? entry.file : null;
        if (!file) {
          return [source, { records: [], publishedAt: 0, error: 'URP_LIST_MISSING' }];
        }
        try {
          const body = await download(fetchFn, `${base}${file}`, {
            accept: 'application/x-ndjson, */*', signal, maxBytes, key: base === URP_PREMIUM_URL ? key : '',
          });
          return [source, parseUrpList(list, body, entry, now)];
        } catch {
          return [source, { records: [], publishedAt: 0, error: signal.aborted ? 'URP_FETCH_DEADLINE' : 'URP_FETCH_FAILED' }];
        }
      }));
      return { lists: Object.fromEntries(results), error: null, premium: base === URP_PREMIUM_URL };
    });
  } catch (err) {
    const code = err?.cause?.code;
    const cause = typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(code) ? ` (cause: ${code})` : '';
    const error = String(err?.message || err || 'URP_FETCH_FAILED')
      .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').slice(0, 512 - cause.length) + cause;
    return { lists: {}, error };
  }
}

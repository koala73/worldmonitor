#!/usr/bin/env node

import { loadEnvFile, runSeed, CHROME_UA } from './_seed-utils.mjs';
import { createPortwatchRequestTrace } from './_portwatch-request-diagnostics.mjs';
import { portwatchHistoryAfterPublish } from './_intel-history-collectors.mjs';

loadEnvFile(import.meta.url);

export const CANONICAL_KEY = 'portwatch:disruptions:active:v1';
const TTL = 7_200; // 2h — 2× the 1h cron interval

const LAYER_URL =
  'https://services9.arcgis.com/weJ1QsnbMYJlCHdG/arcgis/rest/services/portwatch_disruptions_database/FeatureServer/0';
const ARCGIS_BASE = `${LAYER_URL}/query`;
// The Hub's CSV export of the same layer is a cached file, not a query, so it
// still answers when the IMF organization's shared query quota is spent (from
// 2026-12-14 every feature query returned 200 {"error":{"code":429}}).
const CSV_EXPORT_URL =
  'https://hub.arcgis.com/api/download/v1/items/d9b37bf4b2104c85aebdcc0c1d8a2ab7/csv?redirect=true&layers=0';
const CSV_TIMEOUT = 30_000;
const LAYER_INFO_TIMEOUT = 15_000;
const FETCH_TIMEOUT = 30_000;
const DAYS_BACK = 30; // events that ended within 30 days, or are still active
const DAY_MS = 86_400_000;
const FIELDS = [
  'eventid', 'eventtype', 'eventname', 'alertlevel', 'country',
  'fromdate', 'todate', 'severitytext', 'lat', 'long',
  'affectedports', 'n_affectedports',
];

// Format a JS timestamp as an ArcGIS SQL timestamp literal:
//   timestamp 'YYYY-MM-DD HH:MM:SS'
// The ArcGIS SQL parser rejects bare epoch-ms numbers against Date-typed
// fields with "Cannot perform query. Invalid query parameters." (observed
// 3× retry failure in prod, every run, portwatch:disruptions:active:v1
// missing from Redis).
export function toArcgisTimestamp(epochMs) {
  return new Date(epochMs).toISOString().slice(0, 19).replace('T', ' ');
}

function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c !== '"') cell += c;
      else if (text[i + 1] === '"') { cell += '"'; i++; }
      else quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\n') { row.push(cell.replace(/\r$/, '')); rows.push(row); row = []; cell = ''; }
    else cell += c;
  }
  if (quoted) throw new Error('CSV export ends inside an unterminated quoted field');
  if (cell !== '' || row.length) { row.push(cell.replace(/\r$/, '')); rows.push(row); }
  return rows;
}

// The export writes ArcGIS dates as UTC "M/D/YYYY h:mm:ss AM"; the query returns epoch ms.
function exportDateMs(value) {
  if (value === '') return null;
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4}) (\d{1,2}):(\d{2}):(\d{2}) (AM|PM)$/.exec(value);
  if (!m) throw new Error(`CSV export has an invalid date ${JSON.stringify(value)}`);
  const [, month, day, year, hour, minute, second, half] = m;
  return Date.UTC(+year, +month - 1, +day, (+hour % 12) + (half === 'PM' ? 12 : 0), +minute, +second);
}

/**
 * The events the query would return, read from the Hub CSV export: rows whose
 * todate is within DAYS_BACK or empty, newest fromdate first, each turned into
 * the query's attributes and adapted by adaptDisruptionFeature. Throws when
 * the header or a row is malformed, so fetchAll falls back to the query.
 */
export function disruptionsFromCsv(text, now = Date.now()) {
  const [header = [], ...rows] = parseCsv(text.replace(/^\uFEFF/, ''));
  for (const name of FIELDS) {
    if (!header.includes(name)) throw new Error(`CSV export missing column ${name}`);
  }
  const since = now - DAYS_BACK * DAY_MS;
  return rows
    .filter(cells => cells.some(cell => cell !== ''))
    .map((cells) => {
      if (cells.length !== header.length) throw new Error(`CSV export has a malformed row for event ${cells[0]}`);
      const a = Object.fromEntries(header.map((name, i) => [name, cells[i]]));
      return { ...a, eventid: a.eventid === '' ? null : a.eventid, fromdate: exportDateMs(a.fromdate), todate: exportDateMs(a.todate) };
    })
    .filter(a => a.eventid != null && (a.todate == null || a.todate > since))
    .sort((x, y) => (y.fromdate ?? 0) - (x.fromdate ?? 0))
    .map(a => adaptDisruptionFeature(a, now));
}

async function fetchCsvExport(now) {
  const resp = await fetch(CSV_EXPORT_URL, {
    headers: { 'User-Agent': CHROME_UA, Accept: 'text/csv' },
    signal: AbortSignal.timeout(CSV_TIMEOUT),
  });
  // 202 means the Hub is still generating the file.
  if (resp.status !== 200) throw new Error(`Hub CSV HTTP ${resp.status}`);
  const lastEditMs = Number(resp.headers.get('x-ms-meta-lastEditDate'));
  const events = disruptionsFromCsv(await resp.text(), now);
  if (!events.length) throw new Error('CSV export has no disruption events in the window');
  return { events, lastEditMs: lastEditMs > 0 ? lastEditMs : null };
}

async function fetchLayerLastEditMs() {
  try {
    const resp = await fetch(`${LAYER_URL}?f=json`, {
      headers: { 'User-Agent': CHROME_UA, Accept: 'application/json' },
      signal: AbortSignal.timeout(LAYER_INFO_TIMEOUT),
    });
    if (!resp.ok) return null;
    const ms = Number((await resp.json())?.editingInfo?.dataLastEditDate);
    return ms > 0 ? ms : null;
  } catch {
    return null;
  }
}

/**
 * Reads the Hub CSV export first and publishes it without a query when the
 * layer has not been edited since the export was generated. Otherwise it
 * queries, and falls back to the export only when the export is not known to
 * trail the layer, so an over-quota run never replaces newer data with older.
 */
export async function fetchAll() {
  const now = Date.now();
  let csv = null;
  try {
    csv = await fetchCsvExport(now);
  } catch (error) {
    console.warn(`[PW-Disruptions] Hub CSV export unusable (${error?.message || error}); querying ArcGIS`);
  }
  let csvTrails = false;
  if (csv) {
    const layerEditMs = await fetchLayerLastEditMs();
    if (csv.lastEditMs != null && layerEditMs != null) {
      if (layerEditMs <= csv.lastEditMs) {
        console.log(`[PW-Disruptions] source=hub-csv: ${csv.events.length} events`);
        return { events: csv.events, fetchedAt: new Date().toISOString() };
      }
      csvTrails = true;
      console.warn('[PW-Disruptions] Hub CSV export trails the layer; querying ArcGIS');
    }
  }
  try {
    return await fetchFromQuery(now);
  } catch (error) {
    if (!csv || csvTrails) throw error;
    console.warn(`[PW-Disruptions] query failed (${error?.message || error}); source=hub-csv: ${csv.events.length} events`);
    return { events: csv.events, fetchedAt: new Date().toISOString() };
  }
}

async function fetchFromQuery(now) {
  const sinceEpoch = now - DAYS_BACK * DAY_MS;
  const sinceSql = toArcgisTimestamp(sinceEpoch);

  const params = new URLSearchParams({
    where: `todate > timestamp '${sinceSql}' OR todate IS NULL`,
    outFields: FIELDS.join(','),
    orderByFields: 'fromdate DESC',
    resultRecordCount: '2000', // ArcGIS service max; no pagination — global disruptions rarely exceed a few hundred
    outSR: '4326',
    f: 'json',
  });

  const url = `${ARCGIS_BASE}?${params}`;
  const trace = createPortwatchRequestTrace(url, 'direct');
  let resp;
  let body;
  let phase = 'fetch';
  try {
    resp = await fetch(url, {
      headers: { 'User-Agent': CHROME_UA, Accept: 'application/json' },
      signal: AbortSignal.timeout(FETCH_TIMEOUT),
    });
    phase = 'http';
    if (!resp.ok) throw new Error(`ArcGIS HTTP ${resp.status}`);
    phase = 'json';
    body = await resp.json();
    phase = 'arcgis';
    if (body.error) throw new Error(`ArcGIS disruptions error: ${body.error.message}`);
  } catch (error) {
    trace.fail(error, { phase, response: resp, arcgisError: body?.error });
    throw error;
  }

  const events = (body.features ?? [])
    .filter(f => f.attributes?.eventid != null)
    .map(f => adaptDisruptionFeature(f.attributes, now));

  if (!events.length) throw new Error('No disruption events returned from ArcGIS');
  return { events, fetchedAt: new Date().toISOString() };
}

/**
 * Adapt one ArcGIS disruption feature's attributes into the published shape.
 *
 * Pure and exported so the field coercions are exercised against this function
 * rather than a re-implementation: an event with no `todate` is open-ended and
 * therefore ACTIVE (not expired), `affectedports` is a comma-separated string
 * that must survive stray whitespace and empty segments, and `alertlevel` is
 * upper-cased because downstream hazard matching compares against 'RED'/'ORANGE'.
 */
export function adaptDisruptionFeature(a, now = Date.now()) {
  return {
    eventId: Number(a.eventid),
    eventType: String(a.eventtype || ''),
    eventName: String(a.eventname || ''),
    alertLevel: String(a.alertlevel || '').toUpperCase(),
    country: String(a.country || ''),
    fromDate: a.fromdate ? new Date(a.fromdate).toISOString().slice(0, 10) : '',
    toDate: a.todate ? new Date(a.todate).toISOString().slice(0, 10) : null,
    active: !a.todate || a.todate > now,
    severityText: String(a.severitytext || ''),
    lat: Number(a.lat ?? 0),
    lon: Number(a.long ?? 0),
    affectedPorts: a.affectedports
      ? String(a.affectedports).split(',').map(s => s.trim()).filter(Boolean)
      : [],
    affectedPortCount: Number(a.n_affectedports ?? 0),
  };
}

export function validateFn(data) {
  return data && Array.isArray(data.events) && data.events.length > 0;
}

export function declareRecords(data) {
  return data?.events?.length ?? 0;
}

const isMain = process.argv[1]?.endsWith('seed-portwatch-disruptions.mjs');
if (isMain) {
  runSeed('portwatch', 'disruptions', CANONICAL_KEY, fetchAll, {
    validateFn,
    ttlSeconds: TTL,
    sourceVersion: 'imf-portwatch-disruptions-arcgis-v1',
    recordCount: (data) => data?.events?.length ?? 0,
    declareRecords,
    schemaVersion: 1,
    maxStaleMin: 150,
    afterPublish: portwatchHistoryAfterPublish,
  }).catch((err) => {
    const cause = err.cause ? ` (cause: ${err.cause.message || err.cause.code || err.cause})` : '';
    console.error('FATAL:', (err.message || err) + cause);
    process.exit(1);
  });
}

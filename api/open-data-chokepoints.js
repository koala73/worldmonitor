import { readRawJsonFromUpstash } from './_upstash-json.js';

export const config = { runtime: 'edge' };

// Serves the chokepoint status open dataset at /data/v{1,2}/chokepoints/*
// (vercel.json rewrites those paths here with ?version=). Each schema major
// version is its own archive. scripts/build-open-data-chokepoints.mjs publishes
// v2 every day; v1 stopped at its last day when disruption_score dropped AIS
// congestion (#13158) and is served as it stands. README.md and schema.json
// stay static.
export const OPEN_DATA_CHOKEPOINT_ARCHIVES = Object.freeze({
  1: Object.freeze({ index: 'open-data:chokepoints:v1:index', dayPrefix: 'open-data:chokepoints:v1:day:' }),
  2: Object.freeze({ index: 'open-data:chokepoints:v2:index', dayPrefix: 'open-data:chokepoints:v2:day:' }),
});

const FILE_RE = /^(latest|\d{4}-\d{2}-\d{2})\.(json|csv)$/;
const CONTENT_TYPES = { json: 'application/json; charset=utf-8', csv: 'text/csv; charset=utf-8' };
const HIT_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Cache-Control': 'public, max-age=3600',
  'CDN-Cache-Control': 'public, s-maxage=3600, stale-while-revalidate=600',
  'Vercel-CDN-Cache-Control': 'public, s-maxage=3600, stale-while-revalidate=600',
};
// vercel.json gives every /data/v1 and /data/v2 path an hour of Vercel-CDN-Cache-Control,
// so misses and errors must set it too or a 404 outlives the next publish.
const MISS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Cache-Control': 'public, max-age=60',
  'CDN-Cache-Control': 'public, s-maxage=60',
  'Vercel-CDN-Cache-Control': 'public, s-maxage=60',
};
const ERROR_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Cache-Control': 'no-store',
  'CDN-Cache-Control': 'no-store',
  'Vercel-CDN-Cache-Control': 'no-store',
  'Retry-After': '60',
};
// The first archived date. A date outside [ARCHIVE_START, today UTC] cannot
// exist, so it is refused without a Redis read: the caller cannot mint
// unbounded distinct misses that each spend a command.
const ARCHIVE_START = '2026-09-10';

function isArchivableDate(date, nowMs) {
  const parsed = new Date(`${date}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) return false;
  return date >= ARCHIVE_START && date <= new Date(nowMs).toISOString().slice(0, 10);
}

const text = (body, status, headers) => new Response(body, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8', ...headers } });

const readKey = (key) => readRawJsonFromUpstash(key, 3_000, true);

async function readFile(keys, file, nowMs) {
  if (file === 'index.json') {
    const index = await readKey(keys.index);
    return index && { body: `${JSON.stringify(index, null, 2)}\n`, type: CONTENT_TYPES.json };
  }
  const match = FILE_RE.exec(file);
  if (!match) return null;
  let [, date, format] = match;
  if (date === 'latest') {
    date = (await readKey(keys.index))?.latest;
    if (!date) return null;
  } else if (!isArchivableDate(date, nowMs)) {
    return null;
  }
  const day = await readKey(`${keys.dayPrefix}${date}`);
  return day && typeof day[format] === 'string' && { body: day[format], type: CONTENT_TYPES[format] };
}

export default async function handler(req) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return text('Method not allowed\n', 405, { Allow: 'GET, HEAD', 'Cache-Control': 'no-store' });
  }
  const params = new URL(req.url).searchParams;
  const file = params.get('file') ?? '';
  const version = params.get('version') ?? '';
  const keys = Object.hasOwn(OPEN_DATA_CHOKEPOINT_ARCHIVES, version) ? OPEN_DATA_CHOKEPOINT_ARCHIVES[version] : null;
  if (!keys) return text(`No such dataset version: ${version}\n`, 404, MISS_HEADERS);
  let found;
  try {
    found = await readFile(keys, file, Date.now());
  } catch {
    return text('Open data store unavailable, retry shortly\n', 503, ERROR_HEADERS);
  }
  if (!found) return text(`No such file: ${file}\n`, 404, MISS_HEADERS);
  return new Response(req.method === 'HEAD' ? null : found.body, { status: 200, headers: { 'Content-Type': found.type, ...HIT_HEADERS } });
}

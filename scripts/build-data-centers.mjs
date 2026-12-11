#!/usr/bin/env node
// Rebuilds public/data/data-centers.json, the data behind the "Data Centers" map layer.
//
// Two sources, merged into one list of dots:
//
//  1. OpenStreetMap (QLever planet endpoint): every element tagged as a data centre.
//     LICENCE: ODbL 1.0. The output is a derivative database; it must keep the
//     "© OpenStreetMap contributors" credit and the link to https://www.openstreetmap.org/copyright,
//     and stays under the ODbL. The map popup shows both.
//
//  2. PNNL "Global Data Center Environmental Footprint and Heat Island Dataset"
//     (Chakraborty, 2026, https://doi.org/10.5281/zenodo.23955405), CC BY 4.0. Its locations and
//     IT power come from 451 Research by S&P Global and are reprinted with permission of S&P Global
//     ON THE CONDITION THAT THEY STAY FREE: never gate this layer or file behind Pro, the paid
//     API, PREMIUM_RPC_PATHS or the MCP tools. The S&P reprint notice below must be shown with every
//     451 Research value.
//
// Merge: each 451 row joins the nearest OpenStreetMap dot within 400 m, and its IT power (kW -> MW,
// kept to the kW) is summed onto that dot. A row with no OSM dot nearby becomes its own dot under
// `facilities451`.
//
// Usage:
//   node scripts/build-data-centers.mjs                                  fetch OSM and the PNNL CSV, rewrite the file
//   node scripts/build-data-centers.mjs --osm-tsv <f> --pnnl-csv <f>   rebuild offline from saved responses
//   node scripts/build-data-centers.mjs --out <path> --extracted-at YYYY-MM-DD
//
// Output is deterministic for a given pair of inputs. The run fails outside the expected size range
// so a truncated download never lands.

import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_OUT = resolve(ROOT, 'public/data/data-centers.json');
const QLEVER_URL = 'https://qlever.dev/api/osm-planet';
const PNNL_CSV_URL = 'https://zenodo.org/api/records/23955405/files/DataCenter_Comprehensive_Archive.csv/content';
// Generic on purpose: this identifies the kind of client, not the project or an owner.
const USER_AGENT = 'datacenter-coordinate-check/1.0';
const OSM_MIN = 3000;
const OSM_MAX = 20000;
const PNNL_MIN = 5000;
const NESTED_METRES = 300;
const MERGE_METRES = 400;

export const OSM_TAGS = [
  'telecom=data_center',
  'building=data_center',
  'industrial=data_center',
  'man_made=data_center',
  'telecom=data_centre',
  'building=data_centre',
];

export const SP_REPRINT_NOTICE =
  'Locations and IT power: 451 Research by S&P Global. Copyright © 2026 S&P Global and/or its Affiliates. All Rights Reserved. Reprinted with permission of S&P Global.';

export const QUERY = `PREFIX osmkey: <https://www.openstreetmap.org/wiki/Key:>
PREFIX geo: <http://www.opengis.net/ont/geosparql#>
PREFIX geof: <http://www.opengis.net/def/function/geosparql/>
SELECT ?o ?k ?name ?operator (geof:centroid(?g) AS ?c) WHERE {
  { ?o osmkey:telecom "data_center" BIND("telecom" AS ?k) } UNION { ?o osmkey:building "data_center" BIND("building" AS ?k) } UNION { ?o osmkey:man_made "data_center" BIND("man_made" AS ?k) } UNION { ?o osmkey:industrial "data_center" BIND("industrial" AS ?k) } UNION { ?o osmkey:building "data_centre" BIND("building" AS ?k) } UNION { ?o osmkey:telecom "data_centre" BIND("telecom" AS ?k) }
  ?o geo:hasGeometry/geo:asWKT ?g .
  OPTIONAL { ?o osmkey:name ?name }
  OPTIONAL { ?o osmkey:operator ?operator }
}
`;

const ID_RE = /^<https:\/\/www\.openstreetmap\.org\/(node|way|relation)\/(\d+)>/;
const POINT_RE = /^"?POINT\(([-\d.]+) ([-\d.]+)\)/;

function literal(cell) {
  if (!cell || !cell.startsWith('"')) return '';
  const quoted = /^("(?:[^"\\]|\\.)*")/.exec(cell);
  if (!quoted) return '';
  try {
    return JSON.parse(quoted[1]);
  } catch {
    return quoted[1].slice(1, -1);
  }
}

/** One row per (element, matched key); merged by element id into a single candidate. */
export function parseQleverTsv(tsv) {
  const rows = new Map();
  const lines = tsv.split('\n');
  for (let i = 1; i < lines.length; i++) {
    const cols = lines[i].replace(/\r$/, '').split('\t');
    if (cols.length < 5) continue;
    const [oid, key, name, operator, centroid] = cols;
    const idMatch = ID_RE.exec(oid);
    const point = POINT_RE.exec(centroid);
    if (!idMatch || !point) continue;
    const id = idMatch[1][0] + idMatch[2];
    let row = rows.get(id);
    if (!row) {
      row = { id, lon: Number(point[1]), lat: Number(point[2]), keys: new Set(), name: '', operator: '' };
      rows.set(id, row);
    }
    row.keys.add(literal(key));
    row.name ||= literal(name);
    row.operator ||= literal(operator);
  }
  return [...rows.values()];
}

function metresApart(a, b) {
  const dLat = (a.lat - b.lat) * 111000;
  const dLon = (a.lon - b.lon) * 111000 * Math.cos((a.lat * Math.PI) / 180);
  return Math.hypot(dLat, dLon);
}

const CELL = 0.01;
const cellIndex = (deg) => Math.floor(deg / CELL);
const cellKey = (latIndex, lonIndex) => `${latIndex}:${lonIndex}`;

function buildGrid(points) {
  const grid = new Map();
  for (const p of points) {
    const k = cellKey(cellIndex(p.lat), cellIndex(p.lon));
    (grid.get(k) ?? grid.set(k, []).get(k)).push(p);
  }
  return grid;
}

/**
 * Points in every grid cell that can hold a point within `maxMetres` of (lat, lon). A 0.01-degree cell
 * is ~1.1 km tall, but its width shrinks with latitude (~400 m at 69 degrees), so the longitude span is
 * computed from the latitude rather than fixed.
 */
function* neighbours(grid, lat, lon, maxMetres) {
  const latSpan = Math.ceil(maxMetres / (111000 * CELL));
  const cosLat = Math.max(Math.cos((Math.min(Math.abs(lat) + latSpan * CELL, 89.9) * Math.PI) / 180), 1e-3);
  const lonSpan = Math.min(Math.ceil(maxMetres / (111000 * CELL * cosLat)), Math.ceil(360 / CELL));
  // Offsets go on integer cell indices: adding degree offsets before flooring can skip a cell.
  const latIndex = cellIndex(lat);
  const lonIndex = cellIndex(lon);
  for (let dy = -latSpan; dy <= latSpan; dy++) {
    for (let dx = -lonSpan; dx <= lonSpan; dx++) {
      yield* grid.get(cellKey(latIndex + dy, lonIndex + dx)) ?? [];
    }
  }
}

const isBareBuilding = (r) => r.keys.size === 1 && r.keys.has('building') && !r.name;

/**
 * Drops unnamed features tagged only `building=data_center` that sit within 300 m of another
 * feature: those are outbuildings of a campus that is already mapped as its own feature.
 */
export function dropNestedBuildings(rows) {
  const grid = buildGrid(rows.filter((r) => !isBareBuilding(r)));
  const near = (r) => {
    for (const other of neighbours(grid, r.lat, r.lon, NESTED_METRES)) if (other !== r && metresApart(r, other) < NESTED_METRES) return true;
    return false;
  };
  return rows.filter((r) => !(isBareBuilding(r) && near(r)));
}

/** RFC 4180 CSV: quoted fields, doubled quotes, CRLF or LF. Returns an array of string arrays. */
export function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; } else quoted = false;
      } else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { row.push(field); field = ''; }
    else if (ch === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
    else if (ch !== '\r') field += ch;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows;
}

/** PNNL rows with usable coordinates; `mw` is IT power in MW at one decimal, or null when the archive has none. */
export function parsePnnlCsv(text) {
  const [header, ...records] = parseCsv(text);
  const col = (name) => {
    const i = header.indexOf(name);
    if (i < 0) throw new Error(`PNNL CSV: missing column ${name}`);
    return i;
  };
  const [iLat, iLon, iCountry, iPower] = ['latitude', 'longitude', 'Country_Name', 'Averaged Datacenter IT Power'].map(col);
  const out = [];
  for (const rec of records) {
    if (rec.length <= iPower) continue;
    const lat = Number(rec[iLat]);
    const lon = Number(rec[iLon]);
    if (rec[iLat] === '' || rec[iLon] === '' || !Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) continue;
    const kw = rec[iPower] === '' ? Number.NaN : Number(rec[iPower]);
    out.push({ lat, lon, country: rec[iCountry].trim(), mw: Number.isFinite(kw) ? Math.round(kw) / 1000 : null });
  }
  return out;
}

const round5 = (n) => Number(n.toFixed(5));
// MW to the kW: sites under 50 kW must not round to 0 MW.
const roundKw = (n) => Math.round(n * 1000) / 1000;
const byId = (a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);

/** Joins 451 rows onto the nearest OSM row within 400 m; the rest become their own dots. */
export function mergePnnl(osmRows, pnnlRows) {
  const grid = buildGrid(osmRows);
  const power = new Map();
  const extra = [];
  for (const p of pnnlRows) {
    let best = null;
    let bestDist = MERGE_METRES;
    for (const o of neighbours(grid, p.lat, p.lon, MERGE_METRES)) {
      const d = metresApart(p, o);
      if (d < bestDist) { best = o; bestDist = d; }
    }
    if (best) {
      if (p.mw !== null) power.set(best.id, roundKw((power.get(best.id) ?? 0) + p.mw));
    } else {
      extra.push([round5(p.lat), round5(p.lon), p.country, p.mw]);
    }
  }
  extra.sort((a, b) => a[0] - b[0] || a[1] - b[1] || (a[2] < b[2] ? -1 : a[2] > b[2] ? 1 : 0));
  return { power, extra };
}

export function buildDataset(osmCandidates, pnnlRows, extractedAt) {
  const osmRows = dropNestedBuildings(osmCandidates);
  const { power, extra } = mergePnnl(osmRows, pnnlRows);
  const features = osmRows
    .map((r) => [r.id, round5(r.lat), round5(r.lon), r.name.trim(), r.operator.trim(), power.get(r.id) ?? null])
    .sort(byId);
  return {
    tags: OSM_TAGS,
    fields: ['osmId', 'lat', 'lon', 'name', 'operator', 'itPowerMW'],
    features,
    facilities451: { fields: ['lat', 'lon', 'country', 'itPowerMW'], features: extra },
    sources: [
      {
        name: 'OpenStreetMap',
        license: 'ODbL-1.0',
        attribution: '© OpenStreetMap contributors',
        url: 'https://www.openstreetmap.org/copyright',
        extractedAt,
      },
      {
        name: 'Global Data Center Environmental Footprint and Heat Island Dataset (Chakraborty, PNNL, 2026)',
        license: 'CC-BY-4.0',
        url: 'https://doi.org/10.5281/zenodo.23955405',
        attribution: SP_REPRINT_NOTICE,
      },
    ],
  };
}

// Invisible format characters (e.g. the Persian ZWNJ legitimately used in OSM
// names) are written as \uXXXX escapes so the committed file holds no hidden
// Unicode; JSON.parse returns the identical string.
export function serializeDataset(dataset) {
  const json = JSON.stringify(dataset).replace(
    /[\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
  return `${json}\n`;
}

async function fetchText(url, init = {}, timeoutMs = 180_000) {
  const response = await fetch(url, {
    ...init,
    headers: { 'User-Agent': USER_AGENT, ...init.headers },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) throw new Error(`${url} HTTP ${response.status}`);
  return response.text();
}

const fetchOsmTsv = () => fetchText(QLEVER_URL, {
  method: 'POST',
  headers: { Accept: 'text/tab-separated-values', 'Content-Type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams({ query: QUERY }),
});

function parseArgs(argv) {
  const args = { out: DEFAULT_OUT, osmTsv: null, pnnlCsv: null, extractedAt: new Date().toISOString().slice(0, 10) };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (flag === '--out' && value) args.out = resolve(value);
    else if (flag === '--osm-tsv' && value) args.osmTsv = resolve(value);
    else if (flag === '--pnnl-csv' && value) args.pnnlCsv = resolve(value);
    else if (flag === '--extracted-at' && value) args.extractedAt = value;
    else throw new Error(`Unknown or incomplete argument: ${flag}`);
    i++;
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(args.extractedAt)) throw new Error('--extracted-at must be YYYY-MM-DD');
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const osmTsv = args.osmTsv ? readFileSync(args.osmTsv, 'utf8') : await fetchOsmTsv();
  const pnnlCsv = args.pnnlCsv ? readFileSync(args.pnnlCsv, 'utf8') : await fetchText(PNNL_CSV_URL);
  const candidates = parseQleverTsv(osmTsv);
  const pnnl = parsePnnlCsv(pnnlCsv);
  const dataset = buildDataset(candidates, pnnl, args.extractedAt);
  const osmCount = dataset.features.length;
  if (osmCount < OSM_MIN || osmCount > OSM_MAX) {
    throw new Error(`Refusing to write ${osmCount} OSM features (expected ${OSM_MIN}-${OSM_MAX}); the response looks truncated or the query drifted`);
  }
  if (pnnl.length < PNNL_MIN) throw new Error(`Refusing to write: only ${pnnl.length} PNNL rows (expected at least ${PNNL_MIN})`);
  writeFileSync(args.out, serializeDataset(dataset));
  const withPower = dataset.features.filter((f) => f[5] !== null).length;
  console.log(
    `[data-centers] OSM ${candidates.length} candidates -> ${osmCount} dots (${withPower} with 451 IT power); `
    + `PNNL ${pnnl.length} rows -> ${dataset.facilities451.features.length} own dots; `
    + `total ${osmCount + dataset.facilities451.features.length} -> ${args.out}`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(`[data-centers] ${err.message}`);
    process.exit(1);
  });
}

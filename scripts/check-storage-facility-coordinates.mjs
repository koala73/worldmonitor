#!/usr/bin/env node
// @ts-check
//
// Checks whether each above-ground storage facility in
// scripts/data/storage-facilities.json sits on its mapped storage tanks.
//
// For every crude tank farm and LNG terminal it asks OpenStreetMap (Overpass)
// for `man_made=storage_tank` features within 15 km, then counts how many are
// within 3 km of the registry point (the 6 km square the imagery crop uses).
// Each site lands in one of four rows:
//
//   on-site       a quarter or more of the tanks within 15 km are within 3 km
//   partial       some tanks within 3 km, but under a quarter
//   miss          tanks within 15 km, none within 3 km
//   unmapped      no tanks mapped within 15 km
//
// `--propose <file>` also writes, for every site, the tank cluster the point
// would move to, with the OSM name/operator tags of that cluster so a reviewer
// can check it belongs to the named facility. The script never edits the
// registry.
//
// Usage:
//   node scripts/check-storage-facility-coordinates.mjs [--cache-dir DIR]
//        [--refresh] [--propose FILE] [--only id,id] [--strict]
//
// `--strict` exits 1 when any site is in the `miss` row (the acceptance rule
// of #12264). Overpass responses are cached per site and per coordinate, so a
// rerun after a coordinate change fetches only the moved sites.
//
// Data from OpenStreetMap, © OpenStreetMap contributors, ODbL 1.0.

import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, resolve, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

export const ABOVE_GROUND_TYPES = new Set(['crude_tank_farm', 'lng_import', 'lng_export']);
export const SITE_RADIUS_KM = 3;
export const SEARCH_RADIUS_KM = 15;
const CLUSTER_LINK_KM = 0.4;

// Other public mirrors (kumi, private.coffee, mail.ru) returned database or
// gateway errors when this script was written, so only the main one is used.
const OVERPASS_ENDPOINTS = ['https://overpass-api.de/api/interpreter'];
const USER_AGENT = 'worldmonitor-storage-registry-check/1.0 (+https://www.worldmonitor.app)';

/** @param {number} lat1 @param {number} lon1 @param {number} lat2 @param {number} lon2 */
export function haversineKm(lat1, lon1, lat2, lon2) {
  const toRad = (/** @type {number} */ d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * 6371.0088 * Math.asin(Math.min(1, Math.sqrt(a)));
}

/**
 * @typedef {{ lat: number, lon: number, areaM2: number, tags: Record<string, string> }} Tank
 * @typedef {'on-site' | 'partial' | 'miss' | 'unmapped'} Row
 */

/**
 * @param {number} within3
 * @param {number} within15
 * @returns {Row}
 */
export function classify(within3, within15) {
  if (within15 === 0) return 'unmapped';
  if (within3 === 0) return 'miss';
  return within3 / within15 >= 0.25 ? 'on-site' : 'partial';
}

// A tank mapped as a bare node has no footprint; assume a small 15 m tank.
const NODE_TANK_AREA_M2 = Math.PI * 7.5 ** 2;

/**
 * Overpass element → point with an approximate footprint. Nodes carry
 * lat/lon; ways and relations carry `bounds` when queried with `out bb`, and
 * the footprint is the ellipse inscribed in that box. Footprint matters
 * because an LNG terminal is a few 80 m tanks beside chemical plants with
 * dozens of 15 m ones: counting tanks picks the chemical plant.
 * @param {any} el
 * @returns {Tank | null}
 */
export function elementPoint(el) {
  const tags = el.tags ?? {};
  if (typeof el.lat === 'number' && typeof el.lon === 'number') {
    return { lat: el.lat, lon: el.lon, areaM2: NODE_TANK_AREA_M2, tags };
  }
  const b = el.bounds;
  if (b && [b.minlat, b.minlon, b.maxlat, b.maxlon].every((v) => typeof v === 'number')) {
    const lat = (b.minlat + b.maxlat) / 2;
    const lon = (b.minlon + b.maxlon) / 2;
    const h = (b.maxlat - b.minlat) * 111_320;
    const w = (b.maxlon - b.minlon) * 111_320 * Math.cos((lat * Math.PI) / 180);
    return { lat, lon, areaM2: Math.max(NODE_TANK_AREA_M2, (Math.PI / 4) * w * h), tags };
  }
  const c = el.center;
  if (c && typeof c.lat === 'number' && typeof c.lon === 'number') {
    return { lat: c.lat, lon: c.lon, areaM2: NODE_TANK_AREA_M2, tags };
  }
  return null;
}

/** @param {Tank[]} tanks */
export const totalArea = (tanks) => tanks.reduce((sum, t) => sum + t.areaM2, 0);

/**
 * Single-linkage clusters: tanks closer than `linkKm` to any member join.
 * @param {Tank[]} tanks
 * @param {number} [linkKm]
 * @returns {Tank[][]}
 */
export function clusterTanks(tanks, linkKm = CLUSTER_LINK_KM) {
  const parent = tanks.map((_, i) => i);
  const find = (/** @type {number} */ i) => {
    while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; }
    return i;
  };
  for (let i = 0; i < tanks.length; i++) {
    for (let j = i + 1; j < tanks.length; j++) {
      if (haversineKm(tanks[i].lat, tanks[i].lon, tanks[j].lat, tanks[j].lon) <= linkKm) {
        parent[find(i)] = find(j);
      }
    }
  }
  /** @type {Map<number, Tank[]>} */
  const groups = new Map();
  tanks.forEach((t, i) => {
    const root = find(i);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root)?.push(t);
  });
  return [...groups.values()];
}

/**
 * The tank with the most tank footprint of `pool` within `radiusKm`; ties go
 * to the one with the smallest summed distance (a medoid). Always a real
 * tank, so the point never lands in the water between two lobes of a harbour.
 * @param {Tank[]} candidates
 * @param {Tank[]} pool
 * @param {number} radiusKm
 */
export function densestTank(candidates, pool, radiusKm) {
  let best = candidates[0];
  let bestArea = -1;
  let bestCount = 0;
  let bestSum = Infinity;
  for (const c of candidates) {
    let area = 0;
    let count = 0;
    let sum = 0;
    for (const t of pool) {
      const d = haversineKm(c.lat, c.lon, t.lat, t.lon);
      if (d <= radiusKm) { area += t.areaM2; count++; }
      sum += d;
    }
    if (area > bestArea || (area === bestArea && sum < bestSum)) {
      best = c; bestArea = area; bestCount = count; bestSum = sum;
    }
  }
  return { tank: best, count: bestCount };
}

const STOPWORDS = new Set([
  'lng', 'terminal', 'crude', 'storage', 'oil', 'gas', 'hub', 'tank', 'farm', 'the', 'and', 'of',
  'export', 'import', 'complex', 'petroleum', 'plant', 'port', 'multi', 'operator', 'formerly',
  'company', 'co', 'ltd', 'inc', 'llc', 'sa', 'ag', 'plc', 'corp', 'corporation', 'energy', 'de',
  'la', 'le', 'del', 'des', 'commercial', 'national', 'regas', 'regasification', 'liquefaction',
  'project', 'facility', 'station', 'reserve', 'strategic', 'phase', 'train', 'trains', 'terminals', 'storage', 'tanks', 'base',
]);

/** @param {string} s */
export function nameTokens(s) {
  return new Set(
    s.toLowerCase()
      .normalize('NFKD').replace(/[̀-ͯ]/g, '')
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length >= 3 && !STOPWORDS.has(w)),
  );
}

/**
 * Tokens shared between the facility's name/operator and the OSM name,
 * operator, owner and brand tags of the given features.
 * @param {{ name: string, operator: string }} facility
 * @param {Array<{ tags: Record<string, string> }>} features
 */
export function tagMatches(facility, features) {
  const want = new Set([...nameTokens(facility.name), ...nameTokens(facility.operator)]);
  const hits = new Set();
  for (const f of features) {
    for (const key of ['name', 'name:en', 'operator', 'owner', 'brand']) {
      const v = f.tags?.[key];
      if (!v) continue;
      for (const tok of nameTokens(v)) if (want.has(tok)) hits.add(tok);
    }
  }
  return [...hits].sort();
}

/**
 * @param {{ id: string, name: string, operator: string, location: { lat: number, lon: number } }} facility
 * @param {Tank[]} tanks       storage tanks within SEARCH_RADIUS_KM
 * @param {Array<Tank>} named  named industrial / terminal areas within SEARCH_RADIUS_KM
 */
export function assessSite(facility, tanks, named) {
  const { lat, lon } = facility.location;
  const within3 = tanks.filter((t) => haversineKm(lat, lon, t.lat, t.lon) <= SITE_RADIUS_KM).length;
  const row = classify(within3, tanks.length);
  if (tanks.length === 0) return { row, within3, within15: 0, proposal: null };

  const clusters = clusterTanks(tanks).map((members) => {
    const { tank } = densestTank(members, members, SITE_RADIUS_KM);
    const centreDistKm = haversineKm(lat, lon, tank.lat, tank.lon);
    const nearbyNamed = named.filter((n) => haversineKm(n.lat, n.lon, tank.lat, tank.lon) <= 1.5);
    const matches = tagMatches(facility, [...members, ...nearbyNamed]);
    return { members, tank, centreDistKm, matches, nearbyNamed };
  });

  // A cluster whose own tags or surrounding named area mention the facility
  // wins outright; otherwise favour size and closeness together.
  const score = (/** @type {typeof clusters[number]} */ c) =>
    (c.matches.length > 0 ? 1e9 * c.matches.length : 0) + totalArea(c.members) / (1 + c.centreDistKm) ** 2;
  clusters.sort((a, b) => score(b) - score(a));
  const chosen = clusters[0];

  // A site already on its tanks only snaps to the densest tank within 3 km
  // of where it is: a name match elsewhere is more often a sister refinery
  // or power plant than a better centre. Other sites relocate to the chosen
  // cluster, re-centred over every tank within 3 km of it so a hub split
  // into several clusters is still covered.
  const mode = row === 'on-site' ? 'refine' : 'relocate';
  const near = (/** @type {Tank} */ origin) =>
    tanks.filter((t) => haversineKm(origin.lat, origin.lon, t.lat, t.lon) <= SITE_RADIUS_KM);
  const centre = mode === 'refine'
    ? densestTank(near({ lat, lon, areaM2: 0, tags: {} }), tanks, SITE_RADIUS_KM)
    : densestTank(chosen.members, near(chosen.tank), SITE_RADIUS_KM);
  const centreTanks = near(centre.tank);
  const alternative = clusters[mode === 'refine' ? 0 : 1];
  const centreNamed = named.filter((n) => haversineKm(n.lat, n.lon, centre.tank.lat, centre.tank.lon) <= SITE_RADIUS_KM);

  const round4 = (/** @type {number} */ v) => Math.round(v * 1e4) / 1e4;
  return {
    row,
    within3,
    within15: tanks.length,
    proposal: {
      lat: round4(centre.tank.lat),
      lon: round4(centre.tank.lon),
      moveKm: Math.round(haversineKm(lat, lon, centre.tank.lat, centre.tank.lon) * 100) / 100,
      mode,
      tanksWithin3: centre.count,
      clusterSize: chosen.members.length,
      clusterCount: clusters.length,
      tagMatches: tagMatches(facility, [...centreTanks, ...centreNamed]),
      clusterLabels: [...new Set([...centreTanks, ...centreNamed]
        .flatMap((t) => [t.tags.name, t.tags.operator, t.tags.owner].filter(Boolean)))].slice(0, 8),
      // The best other cluster: in refine mode, the one relocation would pick.
      alternative: alternative
        ? {
          lat: round4(alternative.tank.lat),
          lon: round4(alternative.tank.lon),
          size: alternative.members.length,
          distKm: Math.round(alternative.centreDistKm * 100) / 100,
          tagMatches: alternative.matches,
        }
        : null,
    },
  };
}

/**
 * One query for a batch of sites. The public Overpass servers queue each
 * request, so fewer, larger requests finish far sooner than one per site;
 * the response is split back per site by distance.
 * @param {Array<{ lat: number, lon: number }>} points
 */
function overpassQuery(points) {
  // Bounding boxes use Overpass's spatial index; `around:` with several
  // centres timed out at 180 s on the public server. Distance is filtered
  // locally afterwards.
  const boxes = points.map((p) => {
    const dLat = SEARCH_RADIUS_KM / 111.32;
    const dLon = SEARCH_RADIUS_KM / (111.32 * Math.max(0.05, Math.cos((p.lat * Math.PI) / 180)));
    return `${(p.lat - dLat).toFixed(4)},${(p.lon - dLon).toFixed(4)},${(p.lat + dLat).toFixed(4)},${(p.lon + dLon).toFixed(4)}`;
  });
  const tanks = boxes.map((b) => `  nwr["man_made"="storage_tank"](${b});`).join('\n');
  const areas = boxes.map((b) => `  wr["industrial"]["name"](${b});\n  wr["man_made"="works"]["name"](${b});\n  wr["landuse"="industrial"]["name"](${b});`).join('\n');
  return `[out:json][timeout:300];
(
${tanks}
);
out tags bb;
(
${areas}
);
out tags bb;`;
}

/** @param {number} ms */
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * @param {Array<{ lat: number, lon: number }>} points
 * @returns {Promise<any>}
 */
async function fetchOverpass(points) {
  const body = new URLSearchParams({ data: overpassQuery(points) });
  let delay = 5_000;
  for (let attempt = 0; attempt < 10; attempt++) {
    const endpoint = OVERPASS_ENDPOINTS[attempt % OVERPASS_ENDPOINTS.length];
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        body,
        headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
        signal: AbortSignal.timeout(360_000),
      });
      const text = await res.text();
      if (res.ok && text.trimStart().startsWith('{')) {
        const json = JSON.parse(text);
        if (json.remark && /runtime error|timed out|out of memory/i.test(json.remark)) {
          throw new Error(`overpass remark: ${json.remark}`);
        }
        return json;
      }
      throw new Error(`HTTP ${res.status} from ${endpoint}: ${text.slice(0, 80).replace(/\s+/g, ' ')}`);
    } catch (err) {
      console.error(`  retry ${attempt + 1} in ${delay / 1000}s: ${/** @type {Error} */ (err).message}`);
      await wait(delay);
      delay = Math.min(delay * 2, 120_000);
    }
  }
  throw new Error(`Overpass failed for ${points.length} sites`);
}

const BATCH_SIZE = 5;

function parseArgs(/** @type {string[]} */ argv) {
  /** @type {{ cacheDir: string, refresh: boolean, propose: string | null, only: Set<string> | null, strict: boolean, registry: string }} */
  const opts = {
    cacheDir: join(tmpdir(), 'wm-storage-osm-cache'),
    refresh: false,
    propose: null,
    only: null,
    strict: false,
    registry: resolve(dirname(fileURLToPath(import.meta.url)), 'data', 'storage-facilities.json'),
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--cache-dir') opts.cacheDir = resolve(argv[++i]);
    else if (a === '--refresh') opts.refresh = true;
    else if (a === '--propose') opts.propose = resolve(argv[++i]);
    else if (a === '--only') opts.only = new Set(argv[++i].split(','));
    else if (a === '--strict') opts.strict = true;
    else if (a === '--registry') opts.registry = resolve(argv[++i]);
    else throw new Error(`unknown argument ${a}`);
  }
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  mkdirSync(opts.cacheDir, { recursive: true });
  const registry = JSON.parse(readFileSync(opts.registry, 'utf-8'));
  const sites = Object.values(registry.facilities)
    .filter((/** @type {any} */ f) => ABOVE_GROUND_TYPES.has(f.facilityType))
    .filter((/** @type {any} */ f) => !opts.only || opts.only.has(f.id));

  /** @type {Record<Row, number>} */
  const totals = { 'on-site': 0, partial: 0, miss: 0, unmapped: 0 };
  /** @type {any[]} */
  const results = [];
  /** @type {string[]} */
  const failed = [];
  const cacheFile = (/** @type {any} */ f) => join(opts.cacheDir, `${f.id}@${f.location.lat},${f.location.lon}.json`);

  // Fetch every uncached site in batches, then cache each site's own slice
  // (elements within the search radius) so reruns and moved sites stay cheap.
  const toFetch = sites.filter((f) => opts.refresh || !existsSync(cacheFile(f)));
  for (let i = 0; i < toFetch.length; i += BATCH_SIZE) {
    const batch = toFetch.slice(i, i + BATCH_SIZE);
    console.error(`[${i + batch.length}/${toFetch.length}] fetching ${batch.map((f) => f.id).join(', ')}`);
    let data;
    try {
      data = await fetchOverpass(batch.map((f) => f.location));
    } catch (err) {
      console.error(`  FAILED: ${/** @type {Error} */ (err).message}`);
      failed.push(...batch.map((f) => f.id));
      continue;
    }
    for (const f of batch) {
      const elements = (data.elements ?? []).filter((/** @type {any} */ el) => {
        const p = elementPoint(el);
        return p && haversineKm(f.location.lat, f.location.lon, p.lat, p.lon) <= SEARCH_RADIUS_KM + 1;
      });
      writeFileSync(cacheFile(f), JSON.stringify({ elements }));
    }
    await wait(2_000);
  }

  for (const f of sites) {
    if (failed.includes(f.id)) continue;
    const { lat, lon } = f.location;
    const data = JSON.parse(readFileSync(cacheFile(f), 'utf-8'));
    const points = (data.elements ?? []).map(elementPoint).filter(Boolean);
    const isTank = (/** @type {Tank} */ p) => p.tags.man_made === 'storage_tank';
    const tanks = points.filter(isTank)
      .filter((/** @type {Tank} */ t) => haversineKm(lat, lon, t.lat, t.lon) <= SEARCH_RADIUS_KM);
    const named = points.filter((/** @type {Tank} */ p) => !isTank(p));
    const assessed = assessSite(f, tanks, named);
    totals[assessed.row]++;
    results.push({
      id: f.id,
      name: f.name,
      operator: f.operator,
      facilityType: f.facilityType,
      country: f.country,
      current: { lat, lon },
      locationSource: f.locationSource ?? null,
      ...assessed,
    });
  }

  const byType = (/** @type {string} */ row, /** @type {(t: string) => boolean} */ pred) =>
    results.filter((r) => r.row === row && pred(r.facilityType)).length;
  const crude = (/** @type {string} */ t) => t === 'crude_tank_farm';
  const lng = (/** @type {string} */ t) => t !== 'crude_tank_farm';
  console.log('| Outcome | Crude tank farms | LNG terminals | All |');
  console.log('|---|---|---|---|');
  for (const row of /** @type {Row[]} */ (['on-site', 'partial', 'miss', 'unmapped'])) {
    console.log(`| ${row} | ${byType(row, crude)} | ${byType(row, lng)} | ${totals[row]} |`);
  }
  console.log(`| checked | ${results.filter((r) => crude(r.facilityType)).length} | ${results.filter((r) => lng(r.facilityType)).length} | ${results.length} |`);
  const misses = results.filter((r) => r.row === 'miss');
  if (misses.length) console.log(`\nmiss: ${misses.map((r) => `${r.id} (${r.within15})`).join(', ')}`);
  const unmapped = results.filter((r) => r.row === 'unmapped');
  if (unmapped.length) console.log(`unmapped: ${unmapped.map((r) => r.id).join(', ')}`);
  if (failed.length) console.log(`failed: ${failed.join(', ')}`);

  if (opts.propose) {
    writeFileSync(opts.propose, `${JSON.stringify(results, null, 2)}\n`);
    console.error(`proposals written to ${opts.propose}`);
  }
  if (failed.length) process.exitCode = 2;
  else if (opts.strict && misses.length) process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

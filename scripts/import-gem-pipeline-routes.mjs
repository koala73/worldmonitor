// @ts-check
//
// Operator-run import: GEM pipeline tracker route geometry (CC BY 4.0) ->
// src/data/pipeline-routes-{oil,gas}.json, keyed by registry pipeline id.
//
// Like import-gem-pipelines.mjs this is local-file-only. The GIS download sits
// behind GEM's registration form, so the operator downloads the GeoJSON and runs:
//
//   node scripts/import-gem-pipeline-routes.mjs --fuel oil --geojson /path/to/GEM-GOIT-*.geojson            (report only)
//   node scripts/import-gem-pipeline-routes.mjs --fuel oil --geojson /path/to/GEM-GOIT-*.geojson --write    (write the routes file)
//
// Matching: a registry pipeline takes the route record whose name equals its
// name (or "<PipelineName> - <SegmentName>") AND whose end points sit within
// ENDPOINT_TOLERANCE_KM of the registry's own start and end points. Hand-curated
// registry entries whose names differ from GEM list their GEM ProjectIDs in
// scripts/data/pipeline-route-map.json. A pipeline with no verified route keeps
// its straight line; a wrong route is worse than none.

import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve as resolvePath } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ENDPOINT_TOLERANCE_KM = 30;
// Registry end points are often a terminal's town centre while the route runs to the
// terminal gate, so a looser end tolerance is accepted when the lengths agree too.
export const LOOSE_ENDPOINT_TOLERANCE_KM = 100;
export const LENGTH_AGREEMENT = 0.03;
/** Ceiling for a reviewed per-mapping tolerance; anything further is a wrong mapping, not a loose end point. */
export const MAX_REVIEWED_TOLERANCE_KM = 250;
export const SIMPLIFY_TOLERANCE_DEG = 0.01; // ~1.1 km; invisible below street zoom at 1-4 px line width
export const COORD_DECIMALS = 3;

/** Ordered worst to best; a merged route takes the worst grade among its pieces. */
export const ACCURACY_ORDER = [
  'very low (straight line/schematic)',
  'low',
  'medium',
  'high',
  'very high (within meters)',
];

/** @param {string} v */
export function normalizeName(v) {
  return String(v ?? '')
    .toLowerCase()
    .replace(/ł/g, 'l').replace(/ø/g, 'o').replace(/đ/g, 'd')
    .normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, ' ').replace(/\s+/g, ' ').trim();
}

/** @param {[number, number]} a @param {[number, number]} b */
export function haversineKm(a, b) {
  const r = Math.PI / 180;
  const dLat = (b[1] - a[1]) * r;
  const dLon = (b[0] - a[0]) * r;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a[1] * r) * Math.cos(b[1] * r) * Math.sin(dLon / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(h));
}

/** @param {any} g @returns {Array<Array<[number, number]>>} */
export function linesOf(g) {
  if (!g) return [];
  if (g.type === 'LineString') return [g.coordinates];
  if (g.type === 'MultiLineString') return g.coordinates;
  if (g.type === 'GeometryCollection') return g.geometries.flatMap(linesOf);
  return [];
}

/**
 * Douglas-Peucker in degrees. Iterative so a 10,000-vertex line cannot overflow the stack.
 * @param {Array<[number, number]>} pts @param {number} tol
 */
export function simplifyLine(pts, tol) {
  if (pts.length < 3) return pts;
  const keep = new Uint8Array(pts.length);
  keep[0] = 1;
  keep[pts.length - 1] = 1;
  const stack = [[0, pts.length - 1]];
  while (stack.length) {
    const [a, b] = /** @type {number[]} */ (stack.pop());
    const [x1, y1] = pts[a];
    const [x2, y2] = pts[b];
    const dx = x2 - x1;
    const dy = y2 - y1;
    const len2 = dx * dx + dy * dy;
    let maxD = 0;
    let maxI = -1;
    for (let i = a + 1; i < b; i++) {
      const [x, y] = pts[i];
      const t = len2 ? Math.max(0, Math.min(1, ((x - x1) * dx + (y - y1) * dy) / len2)) : 0;
      const d = Math.hypot(x - (x1 + t * dx), y - (y1 + t * dy));
      if (d > maxD) { maxD = d; maxI = i; }
    }
    if (maxD > tol && maxI > 0) {
      keep[maxI] = 1;
      stack.push([a, maxI], [maxI, b]);
    }
  }
  return pts.filter((_, i) => keep[i]);
}

/** @param {[number, number]} p */
const round = (p) => /** @type {[number, number]} */ ([+p[0].toFixed(COORD_DECIMALS), +p[1].toFixed(COORD_DECIMALS)]);

/**
 * Distance between the registry end points and the nearest route ends, trying both
 * directions. Returns the worse of the two ends so one bad end fails the match.
 * @param {Array<Array<[number, number]>>} lines
 * @param {{lat:number,lon:number}} start @param {{lat:number,lon:number}} end
 */
export function endpointErrorKm(lines, start, end) {
  const ends = lines.flatMap((l) => (l.length ? [l[0], l[l.length - 1]] : []));
  if (!ends.length) return Infinity;
  const near = (/** @type {{lat:number,lon:number}} */ p) => {
    let best = Infinity;
    for (const e of ends) {
      const d = haversineKm([p.lon, p.lat], /** @type {[number, number]} */ (e));
      if (d < best) best = d;
    }
    return best;
  };
  return Math.max(near(start), near(end));
}

/**
 * How far the registry end points sit from the route itself: the distance from each registry
 * end point to the nearest route vertex, worse of the two. Unlike endpointErrorKm this does not
 * depend on which line of a multi-line route an end point falls on.
 * @param {Array<Array<[number, number]>>} lines
 * @param {{lat:number,lon:number}} start @param {{lat:number,lon:number}} end
 */
export function routeReachKm(lines, start, end) {
  const pts = lines.flat();
  if (!pts.length) return Infinity;
  const near = (/** @type {{lat:number,lon:number}} */ p) => {
    let best = Infinity;
    for (const q of pts) best = Math.min(best, haversineKm([p.lon, p.lat], q));
    return best;
  };
  return Math.max(near(start), near(end));
}

/**
 * Drops every segment a route has already drawn (GEM records repeat sections of some
 * pipelines), splitting a line where a repeat is removed. Zero-length segments go too.
 * @param {Array<Array<[number, number]>>} lines
 */
export function dropRepeatedSegments(lines) {
  const seen = new Set();
  /** @type {Array<Array<[number, number]>>} */
  const out = [];
  for (const line of lines) {
    /** @type {Array<[number, number]>} */
    let run = [];
    for (let i = 1; i < line.length; i++) {
      const a = line[i - 1].join(',');
      const b = line[i].join(',');
      const key = a < b ? `${a}|${b}` : `${b}|${a}`;
      if (a === b || seen.has(key)) {
        if (run.length >= 2) out.push(run);
        run = [];
        continue;
      }
      seen.add(key);
      if (!run.length) run.push(line[i - 1]);
      run.push(line[i]);
    }
    if (run.length >= 2) out.push(run);
  }
  return out;
}

/**
 * A curated mapping is either a list of GEM ProjectIDs or, when the registry's own end points
 * are known to sit further from the route than LOOSE_ENDPOINT_TOLERANCE_KM, an object naming
 * the reviewed tolerance and the reason.
 * @param {string[] | {projects: string[], endpointToleranceKm?: number, reason?: string} | undefined} v
 * @param {string} id
 * @returns {{projects: string[], toleranceKm: number} | null}
 */
export function overrideSpec(v, id) {
  if (!v) return null;
  if (Array.isArray(v)) return v.length ? { projects: v, toleranceKm: LOOSE_ENDPOINT_TOLERANCE_KM } : null;
  if (!Array.isArray(v.projects) || !v.projects.length) throw new Error(`pipeline-route-map: ${id} has no projects`);
  const toleranceKm = v.endpointToleranceKm ?? LOOSE_ENDPOINT_TOLERANCE_KM;
  if (typeof toleranceKm !== 'number' || !Number.isFinite(toleranceKm) || toleranceKm <= 0) {
    throw new Error(`pipeline-route-map: ${id} has invalid endpointToleranceKm`);
  }
  if (toleranceKm > LOOSE_ENDPOINT_TOLERANCE_KM && !String(v.reason ?? '').trim()) {
    throw new Error(`pipeline-route-map: ${id} raises endpointToleranceKm without a reason`);
  }
  if (toleranceKm > MAX_REVIEWED_TOLERANCE_KM) {
    throw new Error(`pipeline-route-map: ${id} endpointToleranceKm is above ${MAX_REVIEWED_TOLERANCE_KM}`);
  }
  return { projects: v.projects, toleranceKm };
}

/** @param {any} feature @param {{lengthKm?: number}} entry */
export function lengthAgrees(feature, entry) {
  const routeKm = Number(feature.properties?.LengthMergedKm);
  const regKm = Number(entry.lengthKm);
  if (!Number.isFinite(routeKm) || !Number.isFinite(regKm) || routeKm <= 0 || regKm <= 0) return false;
  return Math.abs(routeKm / regKm - 1) <= LENGTH_AGREEMENT;
}

/**
 * @param {any[]} features GeoJSON features
 * @param {Array<any>} registry registry entries (need id, name, startPoint, endPoint)
 * @param {Record<string, any>} [overrides] registry id -> GEM ProjectIDs, or {projects, endpointToleranceKm, reason}
 */
export function matchRoutes(features, registry, overrides = {}) {
  /** @type {Map<string, any[]>} */
  const byName = new Map();
  /** @type {Map<string, any[]>} */
  const byProject = new Map();
  const push = (/** @type {Map<string, any[]>} */ m, /** @type {string} */ k, /** @type {any} */ f) => {
    if (!k) return;
    const arr = m.get(k);
    if (arr) arr.push(f); else m.set(k, [f]);
  };
  for (const f of features) {
    const p = f.properties ?? {};
    push(byName, normalizeName(p.PipelineName), f);
    if (p.SegmentName) push(byName, normalizeName(`${p.PipelineName} - ${p.SegmentName}`), f);
    push(byProject, String(p.ProjectID ?? ''), f);
  }

  /** @type {Record<string, {accuracy: string, lines: Array<Array<[number, number]>>}>} */
  const routes = {};
  const stats = { matched: 0, viaOverride: 0, incompleteOverride: 0, overrideTooFar: 0, duplicateOfCurated: 0, rejectedByEndpoints: 0, noNameMatch: 0, multiplePass: 0, straightOnly: 0 };
  /** @type {string[]} */
  const rejected = [];
  /** @type {string[]} */
  const unmatched = [];
  /** @type {Record<string, {endErrKm: number, lengthRatio: number | null}>} */
  const overrideChecks = {};
  /** @type {Record<string, string[]>} */
  const incompleteOverrides = {};
  /** Curated routes whose registry end points sit too far from the route, km. @type {Record<string, number>} */
  const overridesTooFar = {};
  /** ProjectID a name-matched entry took its route from. @type {Map<string, string>} */
  const nameMatchedProject = new Map();

  for (const entry of registry) {
    const key = normalizeName(entry.name);
    const spec = overrideSpec(overrides[entry.id], entry.id);
    const override = spec?.projects;
    /** @type {any[]} */
    let candidates;
    if (override && override.length) {
      // Every mapped ProjectID must still exist in this release and carry geometry. Publishing
      // the segments that remain would draw part of the pipeline as if it were all of it.
      const missing = override.filter((pid) => !(byProject.get(pid) ?? []).some((f) => linesOf(f.geometry).some((l) => l.length >= 2)));
      if (missing.length) { stats.incompleteOverride++; incompleteOverrides[entry.id] = missing; continue; }
      candidates = override.flatMap((pid) => byProject.get(pid) ?? []);
    } else {
      candidates = byName.get(key) ?? [];
    }
    if (!candidates.length) { stats.noNameMatch++; unmatched.push(entry.id); continue; }

    let pool;
    if (override && override.length) {
      // Curated mapping: several GEM segments make up one registry pipeline, so keep all of them.
      pool = candidates;
    } else {
      const scored = candidates
        .map((f) => ({ f, err: endpointErrorKm(linesOf(f.geometry), entry.startPoint, entry.endPoint) }))
        .filter((c) => c.err <= ENDPOINT_TOLERANCE_KM || (c.err <= LOOSE_ENDPOINT_TOLERANCE_KM && lengthAgrees(c.f, entry)))
        // Records that share a start point (a main line and its expansion) can both pass; the
        // one whose length agrees with the registry is the record the entry was imported from.
        .sort((a, b) => Number(lengthAgrees(b.f, entry)) - Number(lengthAgrees(a.f, entry)) || a.err - b.err);
      if (!scored.length) { stats.rejectedByEndpoints++; rejected.push(entry.id); continue; }
      if (scored.length > 1) stats.multiplePass++;
      pool = [scored[0].f];
    }

    const rawLines = pool.flatMap((f) => linesOf(f.geometry)).filter((l) => l.length >= 2);
    if (!rawLines.length) { stats.noNameMatch++; unmatched.push(entry.id); continue; }
    if (!override || !override.length) {
      nameMatchedProject.set(entry.id, String(pool[0].properties?.ProjectID ?? ''));
    }
    if (spec) {
      // Curated mappings skip the name gate, so the route must still reach the registry end points.
      const reach = routeReachKm(rawLines, entry.startPoint, entry.endPoint);
      if (reach > spec.toleranceKm) { stats.overrideTooFar++; overridesTooFar[entry.id] = Math.round(reach); continue; }
    }
    const lines = dropRepeatedSegments(rawLines.map((l) => simplifyLine(l, SIMPLIFY_TOLERANCE_DEG).map(round)));
    if (!lines.length) { stats.straightOnly++; continue; }
    // Only a single two-vertex line is a straight line the map would draw anyway. Several short
    // pieces can still turn where they meet.
    if (lines.length === 1 && lines[0].length <= 2) { stats.straightOnly++; continue; }

    const grades = pool.map((f) => ACCURACY_ORDER.indexOf(String(f.properties?.RouteAccuracy ?? '')));
    const known = grades.filter((g) => g >= 0);
    const accuracy = known.length ? ACCURACY_ORDER[Math.min(...known)] : 'unknown';
    routes[entry.id] = { accuracy, lines };
    stats.matched++;
    if (override && override.length) {
      stats.viaOverride++;
      // Surface end distance and length ratio for the operator to read.
      // A ratio well below 1 means GEM covers only part of the registry pipeline.
      const routeKm = pool.reduce((sum, f) => sum + (Number(f.properties?.LengthMergedKm) || 0), 0);
      overrideChecks[entry.id] = {
        endErrKm: Math.round(routeReachKm(rawLines, entry.startPoint, entry.endPoint)),
        lengthRatio: entry.lengthKm ? +(routeKm / entry.lengthKm).toFixed(2) : null,
      };
    }
  }

  // The registry holds some pipelines twice: a hand-curated entry and a GEM-imported one for
  // the same project. With routes both would draw on identical geometry, so the GEM copy is
  // recorded as a duplicate of the curated entry (whose route was published) and the map draws
  // only the curated one. A GEM segment that is part of a curated multi-segment route (one
  // Druzhba section, say) is treated the same way: the curated route already draws it.
  /** @type {Map<string, string>} */
  const curatedOwner = new Map();
  for (const entry of registry) {
    const ids = overrideSpec(overrides[entry.id], entry.id)?.projects;
    if (!ids || !routes[entry.id]) continue;
    for (const pid of ids) if (!curatedOwner.has(pid)) curatedOwner.set(pid, entry.id);
  }
  /** @type {Record<string, string>} */
  const duplicates = {};
  for (const [id, pid] of nameMatchedProject) {
    const owner = curatedOwner.get(pid);
    if (!owner || owner === id) continue;
    duplicates[id] = owner;
    if (routes[id]) {
      delete routes[id];
      stats.matched--;
    }
    stats.duplicateOfCurated++;
  }
  return { routes, stats, rejected, unmatched, overrideChecks, incompleteOverrides, overridesTooFar, duplicates };
}

/**
 * Loads curated route overrides for `fuel`. Returns `{}` only when the mapping file does
 * not exist (`ENOENT`); JSON syntax errors and other I/O errors rethrow so `--write` cannot
 * silently overwrite routes with empty overrides.
 * @param {string} filePath
 * @param {'oil' | 'gas'} fuel
 * @returns {Record<string, any>}
 */
export function loadRouteOverrides(filePath, fuel) {
  try {
    return JSON.parse(readFileSync(filePath, 'utf8'))[fuel] ?? {};
  } catch (err) {
    if (err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT') return {};
    throw err;
  }
}

function main() {
  const args = process.argv.slice(2);
  const arg = (/** @type {string} */ name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
  const fuel = arg('--fuel');
  const geojsonPath = arg('--geojson');
  if ((fuel !== 'oil' && fuel !== 'gas') || !geojsonPath) {
    console.error('Usage: node scripts/import-gem-pipeline-routes.mjs --fuel oil|gas --geojson <file> [--write]');
    process.exit(1);
  }
  const here = dirname(fileURLToPath(import.meta.url));
  const registry = Object.values(JSON.parse(readFileSync(resolvePath(here, `data/pipelines-${fuel}.json`), 'utf8')).pipelines);
  const overrides = loadRouteOverrides(resolvePath(here, 'data/pipeline-route-map.json'), fuel);
  const geo = JSON.parse(readFileSync(geojsonPath, 'utf8'));
  const { routes, stats, rejected, unmatched, overrideChecks, incompleteOverrides, overridesTooFar, duplicates } = matchRoutes(geo.features, /** @type {any[]} */ (registry), overrides);
  console.error(`Override checks (end error km, route/registry length): ${JSON.stringify(overrideChecks)}`);

  const byGrade = {};
  for (const r of Object.values(routes)) byGrade[r.accuracy] = (byGrade[r.accuracy] ?? 0) + 1;
  console.error(JSON.stringify({ registry: registry.length, routed: Object.keys(routes).length, byGrade, ...stats }, null, 2));
  if (Object.keys(incompleteOverrides).length) console.error(`Mapped ProjectIDs missing from this release (pipeline left on its straight line): ${JSON.stringify(incompleteOverrides)}`);
  if (Object.keys(overridesTooFar).length) console.error(`Curated routes too far from the registry end points (km; pipeline left on its straight line): ${JSON.stringify(overridesTooFar)}`);
  if (Object.keys(duplicates).length) console.error(`Duplicates of curated entries, not drawn (${Object.keys(duplicates).length}): ${JSON.stringify(duplicates)}`);
  if (rejected.length) console.error(`Rejected on endpoints (${rejected.length}): ${rejected.join(', ')}`);
  console.error(`No route record (${unmatched.length}): ${unmatched.join(', ')}`);

  if (args.includes('--write')) {
    const out = {
      source: fuel === 'oil'
        ? 'Global Energy Monitor, Global Oil Infrastructure Tracker (CC BY 4.0)'
        : 'Global Energy Monitor, Global Gas Infrastructure Tracker (CC BY 4.0)',
      release: arg('--release') ?? 'unspecified',
      routes,
      // Registry id -> curated registry id it duplicates. The map does not draw these.
      duplicates,
    };
    const path = resolvePath(here, `../src/data/pipeline-routes-${fuel}.json`);
    writeFileSync(path, JSON.stringify(out) + '\n');
    console.error(`Wrote ${path} (${Buffer.byteLength(JSON.stringify(out))} bytes)`);
  }
}

if (process.argv[1] && process.argv[1].endsWith('import-gem-pipeline-routes.mjs')) main();

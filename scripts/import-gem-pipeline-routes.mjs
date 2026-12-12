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
/** Dense national networks (e.g. NGTL, Tennessee Gas) carry hundreds of tiny gathering stubs; peel leaf stubs shorter than this. */
export const DEAD_END_PRUNE_KM = 5;
export const DEAD_END_PRUNE_MIN_LINES = 30;
export const DEAD_END_PRUNE_MIN_TOTAL_KM = 200;
/** Endpoints within this distance of another polyline are treated as a junction or shapefile gap, not a dead-end tip. */
export const DEAD_END_GAP_GUARD_KM = 0.5;
/** Minimum cosine similarity (~60° max deflection) to continue a trunk chain straight through a junction. */
const JUNCTION_CONTINUE_MIN_DOT = 0.5;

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

/** Shortest signed longitude delta in [-180, 180]. @param {number} d */
function wrapLonDelta(d) {
  return ((((d + 180) % 360) + 360) % 360) - 180;
}

/**
 * Splits a polyline wherever consecutive vertices cross the 180° meridian
 * (|lon2 - lon1| > 180), inserting exact boundary vertices at ±180 so every
 * output piece stays inside [-180, 180] with |Δlon| <= 180.
 * @param {Array<[number, number]>} line
 * @returns {Array<Array<[number, number]>>}
 */
export function splitAntimeridian(line) {
  if (line.length < 2) return line.length ? [line] : [];
  /** @type {Array<Array<[number, number]>>} */
  const out = [];
  /** @type {Array<[number, number]>} */
  let cur = [line[0]];
  for (let i = 1; i < line.length; i++) {
    const a = line[i - 1];
    const b = line[i];
    const rawDiff = b[0] - a[0];
    if (Math.abs(rawDiff) <= 180) {
      cur.push(b);
      continue;
    }
    const exitLon = rawDiff < 0 ? 180 : -180;
    const enterLon = -exitLon;
    const dLon = wrapLonDelta(rawDiff);
    const t = dLon === 0 ? 0.5 : (exitLon - a[0]) / dLon;
    const crossLat = a[1] + t * (b[1] - a[1]);
    const prev = cur[cur.length - 1];
    if (prev[0] !== exitLon || prev[1] !== crossLat) cur.push([exitLon, crossLat]);
    if (cur.length >= 2) out.push(cur);
    cur = b[0] === enterLon && b[1] === crossLat ? [b] : [[enterLon, crossLat], b];
  }
  if (cur.length >= 2) out.push(cur);
  return out;
}

/** @param {any} g @returns {Array<Array<[number, number]>>} */
export function linesOf(g) {
  if (!g) return [];
  if (g.type === 'LineString') return splitAntimeridian(g.coordinates);
  if (g.type === 'MultiLineString') return g.coordinates.flatMap(splitAntimeridian);
  if (g.type === 'GeometryCollection') return g.geometries.flatMap(linesOf);
  return [];
}

/**
 * Douglas-Peucker in degrees. Iterative so a 10,000-vertex line cannot overflow the stack.
 * When `pinnedIndices` is supplied, every listed index is preserved (splitting simplification
 * into independent spans between pinned junctions so shared branch vertices never drift off a trunk).
 * @param {Array<[number, number]>} pts
 * @param {number} tol
 * @param {ReadonlySet<number>} [pinnedIndices]
 */
export function simplifyLine(pts, tol, pinnedIndices) {
  if (pts.length < 3) return pts;
  const keep = new Uint8Array(pts.length);
  keep[0] = 1;
  keep[pts.length - 1] = 1;
  /** @type {Array<[number, number]>} */
  const stack = [];
  if (pinnedIndices && pinnedIndices.size > 0) {
    const anchors = [0];
    for (let i = 1; i < pts.length - 1; i++) {
      if (pinnedIndices.has(i)) {
        keep[i] = 1;
        anchors.push(i);
      }
    }
    anchors.push(pts.length - 1);
    for (let k = 0; k < anchors.length - 1; k++) {
      if (anchors[k + 1] - anchors[k] > 1) stack.push([anchors[k], anchors[k + 1]]);
    }
  } else {
    stack.push([0, pts.length - 1]);
  }
  while (stack.length) {
    const [a, b] = /** @type {[number, number]} */ (stack.pop());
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
 * Shortest distance (km) from point `p` ([lon, lat]) to segment `a -> b`,
 * wrapping longitude differences across the 180° meridian.
 * @param {[number, number]} p
 * @param {[number, number]} a
 * @param {[number, number]} b
 */
function pointToSegmentKm(p, a, b) {
  const cosLat = Math.cos((p[1] * Math.PI) / 180);
  const dLonAB = wrapLonDelta(b[0] - a[0]);
  const dLonAP = wrapLonDelta(p[0] - a[0]);
  const dx = dLonAB * cosLat;
  const dy = b[1] - a[1];
  const len2 = dx * dx + dy * dy;
  if (len2 === 0) return haversineKm(p, a);
  const t = Math.max(0, Math.min(1, (dLonAP * cosLat * dx + (p[1] - a[1]) * dy) / len2));
  const projLon = wrapLonDelta(a[0] + t * dLonAB);
  return haversineKm(p, [projLon, a[1] + t * dy]);
}

/**
 * How far the registry end points sit from the route itself: the distance from each registry
 * end point to the nearest point on any route segment, worse of the two. Measuring against
 * segments (not only vertices) ensures a simplified straight stretch passing through a
 * registry end point still reports zero reach error.
 * @param {Array<Array<[number, number]>>} lines
 * @param {{lat:number,lon:number}} start @param {{lat:number,lon:number}} end
 */
export function routeReachKm(lines, start, end) {
  let hasPoint = false;
  for (const l of lines) { if (l.length) { hasPoint = true; break; } }
  if (!hasPoint) return Infinity;
  const near = (/** @type {{lat:number,lon:number}} */ p) => {
    /** @type {[number, number]} */
    const pt = [p.lon, p.lat];
    let best = Infinity;
    for (const l of lines) {
      if (l.length === 1) {
        best = Math.min(best, haversineKm(pt, l[0]));
      } else {
        for (let i = 1; i < l.length; i++) {
          const d = pointToSegmentKm(pt, l[i - 1], l[i]);
          if (d < best) best = d;
        }
      }
    }
    return best;
  };
  return Math.max(near(start), near(end));
}

/** @param {Array<[number, number]>} line */
function lineLengthKm(line) {
  let km = 0;
  for (let i = 1; i < line.length; i++) km += haversineKm(line[i - 1], line[i]);
  return km;
}

/**
 * Grid key of a point: its coordinates at `decimals` precision, or exactly when omitted.
 * @param {[number, number]} p
 * @param {number} [decimals]
 */
function pointKey(p, decimals) {
  return decimals === undefined ? `${p[0]},${p[1]}` : `${p[0].toFixed(decimals)},${p[1].toFixed(decimals)}`;
}

/**
 * How many distinct polylines visit each grid cell (`pointKey` at `decimals`), counting
 * interior vertices too, so a cell shared with any other polyline reads >= 2.
 * @param {Array<Array<[number, number]>>} lines
 * @param {number} decimals
 */
function countPolylineHits(lines, decimals) {
  /** @type {Map<string, number>} */
  const hits = new Map();
  for (const l of lines) {
    /** @type {Set<string>} */
    const inLine = new Set();
    for (const p of l) inLine.add(pointKey(p, decimals));
    for (const k of inLine) hits.set(k, (hits.get(k) ?? 0) + 1);
  }
  return hits;
}

/**
 * Stitches connected polylines whose endpoints match at `decimals` precision so
 * shapefile-exploded 2-vertex segments become long chains before Douglas-Peucker
 * simplification. At degree-2 vertices (not touched by the interior of another polyline)
 * stitching is exact; when `throughJunctions` is true, the longest trunk also claims
 * the straightest continuation (deflection <= 60°) through higher-degree junctions while
 * side branches remain separate polylines starting at the junction.
 * @param {Array<Array<[number, number]>>} rawLines
 * @param {number} [decimals]
 * @param {boolean} [throughJunctions]
 * @param {ReadonlySet<string>} [blockedKeys] point keys belonging to another piece of the same
 *   network; treated as junctions so degree-2 merging never folds across them
 */
export function mergeConnectedLines(rawLines, decimals = 5, throughJunctions = true, blockedKeys) {
  const segs = dropRepeatedSegments(rawLines, decimals);
  if (segs.length <= 1) return segs;

  /** @type {Map<string, Array<{idx: number, end: 0 | 1}>>} */
  const adj = new Map();
  /** Keys that appear as an interior vertex of any segment (or external junction), so endpoints meeting there are junctions, not degree-2 bends. @type {Set<string>} */
  const interiorKeys = new Set(blockedKeys);
  const addAdj = (/** @type {string} */ k, /** @type {number} */ idx, /** @type {0 | 1} */ end) => {
    let arr = adj.get(k);
    if (!arr) { arr = []; adj.set(k, arr); }
    arr.push({ idx, end });
  };
  for (let i = 0; i < segs.length; i++) {
    const s = segs[i];
    addAdj(pointKey(s[0], decimals), i, 0);
    addAdj(pointKey(s[s.length - 1], decimals), i, 1);
    for (let j = 1; j < s.length - 1; j++) interiorKeys.add(pointKey(s[j], decimals));
  }

  const dirOut = (/** @type {Array<[number, number]>} */ seg, /** @type {0 | 1} */ end) => {
    const a = end === 0 ? seg[0] : seg[seg.length - 1];
    const b = end === 0 ? seg[1] : seg[seg.length - 2];
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const len = Math.hypot(dx, dy) || 1;
    return [dx / len, dy / len];
  };

  // Start from longer segments first so main trunks claim straight continuations through junctions.
  const degLens = segs.map((s) => {
    let total = 0;
    for (let i = 1; i < s.length; i++) total += Math.hypot(s[i][0] - s[i - 1][0], s[i][1] - s[i - 1][1]);
    return total;
  });
  const order = segs.map((_, i) => i).sort((a, b) => degLens[b] - degLens[a]);

  const used = new Uint8Array(segs.length);
  /** @type {Array<Array<[number, number]>>} */
  const merged = [];

  /** Extends `chain` strictly at its tail (O(1) amortized push; reverse around it to extend the head). */
  const extendTail = (/** @type {Array<[number, number]>} */ chain) => {
    while (true) {
      const pt = chain[chain.length - 1];
      const prev = chain[chain.length - 2];
      const k = pointKey(pt, decimals);
      const allInc = adj.get(k) ?? [];
      const inc = allInc.filter((e) => !used[e.idx]);
      if (!inc.length) break;

      const isPureDegree2 = allInc.length === 2 && inc.length === 1 && !interiorKeys.has(k);
      let pick = null;
      if (isPureDegree2) {
        pick = inc[0];
      } else if (throughJunctions) {
        const dx = pt[0] - prev[0];
        const dy = pt[1] - prev[1];
        const len = Math.hypot(dx, dy) || 1;
        const inX = dx / len;
        const inY = dy / len;
        let bestDot = JUNCTION_CONTINUE_MIN_DOT;
        for (const cand of inc) {
          const [outX, outY] = dirOut(segs[cand.idx], cand.end);
          const dot = inX * outX + inY * outY;
          if (dot > bestDot) { bestDot = dot; pick = cand; }
        }
      }
      if (!pick) break;
      used[pick.idx] = 1;
      const s = segs[pick.idx];
      if (pick.end === 0) {
        for (let j = 1; j < s.length; j++) chain.push(s[j]);
      } else {
        for (let j = s.length - 2; j >= 0; j--) chain.push(s[j]);
      }
    }
  };

  for (const i of order) {
    if (used[i]) continue;
    used[i] = 1;
    const chain = segs[i].slice();
    extendTail(chain);
    chain.reverse();
    extendTail(chain);
    chain.reverse();
    merged.push(chain);
  }
  return merged;
}

/**
 * Peels tiny single-ended dead-end gathering/meter stubs (< `minKm`) from dense national
 * networks while keeping every trunk, loop, interior bridge, gap-bounded section, and
 * isolated corridor segment intact. Connectivity is measured by point-to-segment distance
 * in a wrapped spatial grid rather than a single quantized cell, so grid-boundary splits,
 * mid-segment T-junctions, antimeridian cuts, and minor shapefile/station gaps (<= `gapGuardKm`)
 * are never misclassified as dead-end tips. Re-merges strictly degree-2 chains exposed by pruning.
 * @param {Array<Array<[number, number]>>} lines
 * @param {number} [minKm]
 * @param {number} [mergeDecimals]
 * @param {number} [gapGuardKm]
 * @param {Array<Array<[number, number]>>} [anchorLines] lines of the same network compacted
 *   apart: they anchor endpoints but are never pruned
 * @param {number} [networkLineCount] line count of the whole network before any piece was
 *   merged apart, checked against the density floor
 * @param {number} [networkTotalKm] total length of the whole deduplicated network (km),
 *   checked against the length floor
 */
export function pruneDeadEndStubs(
  lines,
  minKm = DEAD_END_PRUNE_KM,
  mergeDecimals = 5,
  gapGuardKm = DEAD_END_GAP_GUARD_KM,
  anchorLines = [],
  networkLineCount = lines.length,
  networkTotalKm,
) {
  if (networkLineCount <= DEAD_END_PRUNE_MIN_LINES) return lines;
  const totalKm = networkTotalKm ?? [...lines, ...anchorLines].reduce((sum, l) => sum + lineLengthKm(l), 0);
  if (totalKm < DEAD_END_PRUNE_MIN_TOTAL_KM) return lines;

  const CELL_DEG = 0.02; // ~2.2 km latitude
  const NUM_LON_CELLS = Math.round(360 / CELL_DEG);
  const lonCell = (/** @type {number} */ lon) => {
    const raw = Math.floor((lon + 180) / CELL_DEG);
    return ((raw % NUM_LON_CELLS) + NUM_LON_CELLS) % NUM_LON_CELLS;
  };
  const latCell = (/** @type {number} */ lat) => Math.floor((lat + 90) / CELL_DEG);

  const anchorKeys = anchorLines.length
    ? new Set(anchorLines.flat().map((p) => pointKey(p, mergeDecimals)))
    : undefined;
  let cur = lines;
  for (let pass = 0; pass < 3; pass++) {
    /** @type {Map<string, Array<{li: number, a: [number, number], b: [number, number]}>>} */
    const grid = new Map();
    const addCell = (/** @type {number} */ cx, /** @type {number} */ cy, /** @type {{li: number, a: [number, number], b: [number, number]}} */ item) => {
      const k = `${cx},${cy}`;
      let arr = grid.get(k);
      if (!arr) { arr = []; grid.set(k, arr); }
      arr.push(item);
    };
    const indexed = [...cur, ...anchorLines];
    for (let li = 0; li < indexed.length; li++) {
      const l = indexed[li];
      for (let i = 1; i < l.length; i++) {
        const a = l[i - 1];
        const b = l[i];
        const dLon = wrapLonDelta(b[0] - a[0]);
        const dLat = b[1] - a[1];
        const steps = Math.max(1, Math.ceil(Math.hypot(dLon, dLat) / (CELL_DEG * 0.5)));
        const item = { li, a, b };
        /** @type {Set<string>} */
        const added = new Set();
        for (let s = 0; s <= steps; s++) {
          const t = s / steps;
          const cx = lonCell(wrapLonDelta(a[0] + t * dLon));
          const cy = latCell(a[1] + t * dLat);
          const ck = `${cx},${cy}`;
          if (!added.has(ck)) {
            added.add(ck);
            addCell(cx, cy, item);
          }
        }
      }
    }

    const nearLines = (/** @type {[number, number]} */ pt, /** @type {number} */ selfIdx) => {
      const cx0 = lonCell(pt[0]);
      const cy0 = latCell(pt[1]);
      const cosLat = Math.max(0.05, Math.cos((pt[1] * Math.PI) / 180));
      const dxR = Math.max(1, Math.ceil(gapGuardKm / (111.2 * CELL_DEG * cosLat)));
      const dyR = Math.max(1, Math.ceil(gapGuardKm / (111.2 * CELL_DEG)));
      /** @type {Map<number, number>} */
      const found = new Map();
      for (let dx = -dxR; dx <= dxR; dx++) {
        const cx = ((cx0 + dx) % NUM_LON_CELLS + NUM_LON_CELLS) % NUM_LON_CELLS;
        for (let dy = -dyR; dy <= dyR; dy++) {
          const bucket = grid.get(`${cx},${cy0 + dy}`);
          if (!bucket) continue;
          for (const { li, a, b } of bucket) {
            if (li === selfIdx) continue;
            const d = pointToSegmentKm(pt, a, b);
            if (d <= gapGuardKm && d < (found.get(li) ?? Infinity)) {
              found.set(li, d);
            }
          }
        }
      }
      return found;
    };

    const next = cur.filter((l, li) => {
      const len = lineLengthKm(l);
      if (len >= minKm) return true;
      const start = l[0];
      const end = l[l.length - 1];
      // A closed or near-closed ring is never a dead-end leaf.
      if (haversineKm(start, end) <= 0.05) return true;

      const nearS = nearLines(start, li);
      const nearE = nearLines(end, li);
      const tightS = new Set([...nearS.entries()].filter(([, d]) => d <= 0.1).map(([id]) => id));
      const tightE = new Set([...nearE.entries()].filter(([, d]) => d <= 0.1).map(([id]) => id));

      // An endpoint is anchored (junction or gap continuation) if it lies within a small
      // fraction of the segment's length from any other polyline, OR within `gapGuardKm`
      // of a different polyline that is closer here than at the opposite end.
      const isAnchored = (/** @type {Map<number, number>} */ nearMap, /** @type {Map<number, number>} */ oppNear, /** @type {Set<number>} */ oppTight) => {
        const selfThresh = Math.min(gapGuardKm, len * 0.25);
        for (const [otherId, d] of nearMap) {
          if (d <= selfThresh) return true;
          if (!oppTight.has(otherId) && d <= gapGuardKm && d < (oppNear.get(otherId) ?? Infinity)) return true;
        }
        return false;
      };
      const anchoredS = isAnchored(nearS, nearE, tightE);
      const anchoredE = isAnchored(nearE, nearS, tightS);
      // Prune only true single-ended dead-end stubs (attached at one end, free at the other).
      // Keep interior bridges/gap-bounded pieces (both anchored) and isolated corridor pieces (neither anchored).
      return anchoredS === anchoredE;
    });
    if (next.length === cur.length || next.length === 0) break;
    cur = mergeConnectedLines(next, mergeDecimals, false, anchorKeys);
  }
  return cur;
}

/**
 * Simplifies every polyline while pinning interior vertices shared with any other polyline
 * at `decimals` precision, so side branches never detach from a simplified trunk. Vertices
 * shared with `otherLines` (drawn alongside but compacted apart) are pinned too.
 * @param {Array<Array<[number, number]>>} lines
 * @param {number} decimals
 * @param {Array<Array<[number, number]>>} [otherLines]
 */
function simplifyPreservingJunctions(lines, decimals, otherLines = []) {
  const polylineHits = countPolylineHits(lines, decimals);
  const otherKeys = new Set(otherLines.flat().map((p) => pointKey(p, decimals)));
  return lines.map((l) => {
    /** @type {Set<number>} */
    const pinned = new Set();
    for (let i = 1; i < l.length - 1; i++) {
      const key = pointKey(l[i], decimals);
      if ((polylineHits.get(key) ?? 0) >= 2 || otherKeys.has(key)) pinned.add(i);
    }
    return simplifyLine(l, SIMPLIFY_TOLERANCE_DEG, pinned).map(round);
  });
}

/**
 * Compacts raw GEM polylines into clean, simplified, deduplicated chains:
 * 1) Split any segments crossing the 180° meridian into [-180, 180] pieces.
 * 2) Strictly degree-2 stitch at 5 decimals (~1 m) to undo shapefile-exploded 2-vertex segments
 *    without simplifying or merging across junctions, keeping every bridge and trunk junction intact.
 * 3) On dense national networks (>30 lines, >=200 km), prune single-ended dead-end stubs shorter
 *    than 5 km while preserving closed loops, interior bridges, antimeridian cuts, and gap-bounded pieces.
 * 4) Stitch straight continuations through remaining junctions, simplify while pinning shared
 *    junction vertices, round, and deduplicate, then run a final 3-decimal (~111 m) merge pass
 *    to bridge minor station gaps.
 * A route compacted in pieces passes the other pieces' raw lines as `otherLines`, so a stub that
 * bridges to another piece is not pruned as a dead end and a vertex where a piece meets them
 * survives simplification: the pieces stay joined.
 * @param {Array<Array<[number, number]>>} rawLines
 * @param {Array<Array<[number, number]>>} [otherLines]
 */
export function compactRouteLines(rawLines, otherLines = []) {
  const split = rawLines.flatMap(splitAntimeridian);
  if (!split.length) return [];
  const splitAnchors = otherLines.flatMap(splitAntimeridian);
  const anchorKeys = splitAnchors.length ? new Set(splitAnchors.flat().map((p) => pointKey(p, 5))) : undefined;
  const deg2 = mergeConnectedLines(split, 5, false, anchorKeys);
  if (!deg2.length) return [];
  // The density and length floors see the whole route as one compaction of it would,
  // and degree-2-merged anchors keep an exploded trunk as one polyline while preserving
  // whole-network junctions on both sides.
  const whole = splitAnchors.length ? mergeConnectedLines([...split, ...splitAnchors], 5, false) : deg2;
  const splitKeys = splitAnchors.length && whole.length > DEAD_END_PRUNE_MIN_LINES
    ? new Set(split.flat().map((p) => pointKey(p, 5)))
    : undefined;
  const anchors = splitKeys ? mergeConnectedLines(splitAnchors, 5, false, splitKeys) : [];
  const wholeTotalKm = whole.length > DEAD_END_PRUNE_MIN_LINES
    ? whole.reduce((sum, l) => sum + lineLengthKm(l), 0)
    : 0;
  const pruned = pruneDeadEndStubs(deg2, DEAD_END_PRUNE_KM, 5, DEAD_END_GAP_GUARD_KM, anchors, whole.length, wholeTotalKm);
  const stitched = mergeConnectedLines(pruned, 5, true);
  const pass1 = dropRepeatedSegments(simplifyPreservingJunctions(stitched, 5, otherLines));
  if (!pass1.length) return [];
  return dropRepeatedSegments(
    simplifyPreservingJunctions(mergeConnectedLines(pass1, COORD_DECIMALS, true), COORD_DECIMALS, otherLines),
  );
}

/**
 * Drops every segment a route has already drawn (GEM records repeat sections of some
 * pipelines), splitting a line where a repeat is removed. Segments compare undirected, by
 * exact coordinates or at `decimals` precision. A zero-length step (two consecutive points
 * in the same cell) is skipped without splitting the line.
 * @param {Array<Array<[number, number]>>} lines
 * @param {number} [decimals]
 */
export function dropRepeatedSegments(lines, decimals) {
  const seen = new Set();
  /** @type {Array<Array<[number, number]>>} */
  const out = [];
  for (const line of lines) {
    if (!line.length) continue;
    /** @type {Array<[number, number]>} */
    let run = [];
    let prevPt = line[0];
    let prevKey = pointKey(prevPt, decimals);
    for (let i = 1; i < line.length; i++) {
      const pt = line[i];
      const keyPt = pointKey(pt, decimals);
      if (keyPt === prevKey) continue;
      const key = prevKey < keyPt ? `${prevKey}|${keyPt}` : `${keyPt}|${prevKey}`;
      if (seen.has(key)) {
        if (run.length >= 2) out.push(run);
        run = [];
      } else {
        seen.add(key);
        if (!run.length) run.push(prevPt);
        run.push(pt);
      }
      prevPt = pt;
      prevKey = keyPt;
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

  /** @type {Record<string, {accuracy: string, lines: Array<Array<[number, number]>>, sections?: Record<string, {start: number, end: number, accuracy: string}>}>} */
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

    const rawLines = usableLines(pool);
    if (!rawLines.length) { stats.noNameMatch++; unmatched.push(entry.id); continue; }
    if (!override || !override.length) {
      nameMatchedProject.set(entry.id, String(pool[0].properties?.ProjectID ?? ''));
    }
    const lines = compactRouteLines(rawLines);
    if (!lines.length) { stats.straightOnly++; continue; }
    // Only a single two-vertex line is a straight line the map would draw anyway. Several short
    // pieces can still turn where they meet.
    if (lines.length === 1 && lines[0].length <= 2) { stats.straightOnly++; continue; }

    // Validate reach against the compacted geometry that will actually be published, not just
    // rawLines, so dense-network stub pruning cannot silently strip an endpoint-critical segment.
    const publishedReach = routeReachKm(lines, entry.startPoint, entry.endPoint);
    if (spec) {
      if (publishedReach > spec.toleranceKm) {
        stats.overrideTooFar++;
        overridesTooFar[entry.id] = Math.round(publishedReach);
        continue;
      }
    } else {
      const maxAllowedKm = (lengthAgrees(pool[0], entry) ? LOOSE_ENDPOINT_TOLERANCE_KM : ENDPOINT_TOLERANCE_KM) + 2;
      if (publishedReach > maxAllowedKm) {
        stats.rejectedByEndpoints++;
        rejected.push(entry.id);
        continue;
      }
    }

    routes[entry.id] = { accuracy: worstAccuracy(pool), lines };
    stats.matched++;
    if (override && override.length) {
      stats.viaOverride++;
      // Surface end distance and length ratio for the operator to read.
      // A ratio well below 1 means GEM covers only part of the registry pipeline.
      const routeKm = pool.reduce((sum, f) => sum + (Number(f.properties?.LengthMergedKm) || 0), 0);
      overrideChecks[entry.id] = {
        endErrKm: Math.round(publishedReach),
        lengthRatio: entry.lengthKm ? +(routeKm / entry.lengthKm).toFixed(2) : null,
      };
    }
  }

  // The registry holds some pipelines twice: a hand-curated entry and a GEM-imported one for
  // the same project. With routes both would draw on identical geometry, so the GEM copy is
  // recorded as a duplicate of the curated entry (whose route was published) and the map draws
  // only the curated one. A GEM segment that is part of a curated multi-segment route (one
  // Druzhba section, say) is treated the same way: the curated route already draws it. A
  // project several curated routes list (the trunk Druzhba north and south share) is recorded
  // as a duplicate of the first of them.
  /** @type {Map<string, string[]>} ProjectID -> curated routes that list it, in registry order */
  const curatedOwners = new Map();
  for (const entry of registry) {
    const ids = overrideSpec(overrides[entry.id], entry.id)?.projects;
    if (!ids || !routes[entry.id]) continue;
    for (const pid of ids) curatedOwners.set(pid, [...(curatedOwners.get(pid) ?? []), entry.id]);
  }
  /** @type {Record<string, string>} */
  const duplicates = {};
  for (const [id, pid] of nameMatchedProject) {
    const owner = curatedOwners.get(pid)?.[0];
    if (!owner || owner === id) continue;
    duplicates[id] = owner;
    if (routes[id]) {
      delete routes[id];
      stats.matched--;
    }
    stats.duplicateOfCurated++;
  }

  /** @type {Map<string, Map<string, string>>} owner -> section registry id -> ProjectID */
  const sectionsByOwner = new Map();
  /** @type {Map<string, number>} */
  const duplicatesPerProject = new Map();
  for (const id of Object.keys(duplicates)) {
    const pid = /** @type {string} */ (nameMatchedProject.get(id));
    duplicatesPerProject.set(pid, (duplicatesPerProject.get(pid) ?? 0) + 1);
  }
  // A section is marked on every curated route that lists its project, so each of them can
  // skip its lines when the map draws the section on its own.
  for (const id of Object.keys(duplicates)) {
    const pid = /** @type {string} */ (nameMatchedProject.get(id));
    if (duplicatesPerProject.get(pid) !== 1) continue;
    for (const owner of curatedOwners.get(pid) ?? []) {
      const projects = overrideSpec(overrides[owner], owner)?.projects ?? [];
      if (projects.length < 2) continue;
      const sections = sectionsByOwner.get(owner) ?? new Map();
      sections.set(id, pid);
      sectionsByOwner.set(owner, sections);
    }
  }
  const featuresOf = (/** @type {string[]} */ pids) => pids.flatMap((pid) => byProject.get(pid) ?? []);
  for (const [owner, sections] of sectionsByOwner) {
    const spec = /** @type {{projects: string[], toleranceKm: number}} */ (overrideSpec(overrides[owner], owner));
    const sectionPids = new Set(sections.values());
    const rawOf = (/** @type {string} */ pid) => usableLines(featuresOf([pid]));
    const linesOutside = (/** @type {string[]} */ pids) => spec.projects.filter((pid) => !pids.includes(pid)).flatMap(rawOf);
    const restPids = spec.projects.filter((pid) => !sectionPids.has(pid));
    let lines = compactRouteLines(restPids.flatMap(rawOf), linesOutside(restPids));
    /** @type {Record<string, {start: number, end: number, accuracy: string}>} */
    const ranges = {};
    for (const [id, pid] of sections) {
      const features = featuresOf([pid]);
      const merged = dropRepeatedSegments([...lines, ...compactRouteLines(usableLines(features), linesOutside([pid]))]);
      if (merged.length === lines.length) continue;
      ranges[id] = { start: lines.length, end: merged.length, accuracy: worstAccuracy(features) };
      lines = merged;
    }
    const entry = registry.find((e) => e.id === owner);
    if (!Object.keys(ranges).length || routeReachKm(lines, entry.startPoint, entry.endPoint) > spec.toleranceKm) continue;
    routes[owner] = { ...routes[owner], lines, sections: ranges };
  }
  // A section marked on some of its curated routes but not all: when it splits out, the map
  // skips it only on the routes that mark it, so the others draw it a second time.
  /** @type {Record<string, string[]>} section registry id -> curated routes without its range */
  const sectionsNotMarked = {};
  const sectionIds = new Set([...sectionsByOwner.values()].flatMap((sections) => [...sections.keys()]));
  for (const id of sectionIds) {
    const owners = [...sectionsByOwner].filter(([, sections]) => sections.has(id)).map(([owner]) => owner);
    if (!owners.some((owner) => routes[owner]?.sections?.[id])) continue;
    const missing = owners.filter((owner) => !routes[owner]?.sections?.[id]);
    if (missing.length) sectionsNotMarked[id] = missing;
  }
  return { routes, stats, rejected, unmatched, overrideChecks, incompleteOverrides, overridesTooFar, duplicates, sectionsNotMarked };
}

/** @param {any[]} features */
function usableLines(features) {
  return features.flatMap((f) => linesOf(f.geometry)).filter((l) => l.length >= 2);
}

/** @param {any[]} features */
function worstAccuracy(features) {
  const known = features.map((f) => ACCURACY_ORDER.indexOf(String(f.properties?.RouteAccuracy ?? ''))).filter((g) => g >= 0);
  return known.length ? ACCURACY_ORDER[Math.min(...known)] : 'unknown';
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
  const { routes, stats, rejected, unmatched, overrideChecks, incompleteOverrides, overridesTooFar, duplicates, sectionsNotMarked } = matchRoutes(geo.features, /** @type {any[]} */ (registry), overrides);
  console.error(`Override checks (end error km, route/registry length): ${JSON.stringify(overrideChecks)}`);

  const byGrade = {};
  for (const r of Object.values(routes)) byGrade[r.accuracy] = (byGrade[r.accuracy] ?? 0) + 1;
  console.error(JSON.stringify({ registry: registry.length, routed: Object.keys(routes).length, byGrade, ...stats }, null, 2));
  if (Object.keys(incompleteOverrides).length) console.error(`Mapped ProjectIDs missing from this release (pipeline left on its straight line): ${JSON.stringify(incompleteOverrides)}`);
  if (Object.keys(overridesTooFar).length) console.error(`Curated routes too far from the registry end points (km; pipeline left on its straight line): ${JSON.stringify(overridesTooFar)}`);
  if (Object.keys(sectionsNotMarked).length) console.error(`Sections shared by curated routes but not marked on all of them (the map would draw them twice when they split out): ${JSON.stringify(sectionsNotMarked)}`);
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

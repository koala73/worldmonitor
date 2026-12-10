// @ts-check
//
// Tests for scripts/import-gem-pipeline-routes.mjs and the shipped routes file.

import { strict as assert } from 'node:assert';
import { test, describe } from 'node:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  matchRoutes,
  simplifyLine,
  normalizeName,
  endpointErrorKm,
  lengthAgrees,
  routeReachKm,
  dropRepeatedSegments,
  overrideSpec,
  loadRouteOverrides,
  ENDPOINT_TOLERANCE_KM,
  LOOSE_ENDPOINT_TOLERANCE_KM,
} from '../scripts/import-gem-pipeline-routes.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));

/** A straight-ish line from (lon0,lat0) to (lon1,lat1) with n vertices and a bend in the middle. */
function bentLine(lon0, lat0, lon1, lat1, n = 12) {
  const pts = [];
  for (let i = 0; i < n; i++) {
    const t = i / (n - 1);
    pts.push([lon0 + (lon1 - lon0) * t, lat0 + (lat1 - lat0) * t + Math.sin(t * Math.PI) * 0.5]);
  }
  return pts;
}

const feature = (props, coords) => ({
  type: 'Feature',
  properties: { ProjectID: 'P1', PipelineName: 'Alpha Oil Pipeline', SegmentName: '', RouteAccuracy: 'high', LengthMergedKm: '100', ...props },
  geometry: coords ? { type: 'LineString', coordinates: coords } : null,
});

const entry = (over = {}) => ({
  id: 'alpha-oil-pipeline-xx',
  name: 'Alpha Oil Pipeline',
  lengthKm: 100,
  startPoint: { lat: 10, lon: 20 },
  endPoint: { lat: 11, lon: 21 },
  ...over,
});

describe('normalizeName', () => {
  test('folds case, punctuation and accents', () => {
    assert.equal(normalizeName('Baku–Tbilisi–Ceyhan (BTC)'), 'baku tbilisi ceyhan btc');
    assert.equal(normalizeName('Łódź  Line'), normalizeName('lodz line'));
  });
});

describe('simplifyLine', () => {
  test('keeps both ends and drops collinear points', () => {
    const out = simplifyLine([[0, 0], [1, 0], [2, 0], [3, 0]], 0.001);
    assert.deepEqual(out, [[0, 0], [3, 0]]);
  });
  test('keeps a vertex that bends further than the tolerance', () => {
    const out = simplifyLine([[0, 0], [1, 1], [2, 0]], 0.1);
    assert.equal(out.length, 3);
  });
  test('survives a very long line without recursion limits', () => {
    const pts = Array.from({ length: 50000 }, (_, i) => [i * 0.0001, Math.sin(i / 50) * 0.01]);
    assert.ok(simplifyLine(pts, 0.001).length < pts.length);
  });
});

describe('matchRoutes', () => {
  const line = bentLine(20, 10, 21, 11);

  test('matches by name when the route ends sit on the registry end points', () => {
    const { routes, stats } = matchRoutes([feature({}, line)], [entry()]);
    assert.equal(stats.matched, 1);
    assert.ok(routes['alpha-oil-pipeline-xx'].lines[0].length >= 3);
    assert.equal(routes['alpha-oil-pipeline-xx'].accuracy, 'high');
  });

  test('matches "<PipelineName> - <SegmentName>" registry names', () => {
    const f = feature({ SegmentName: 'Phase 2' }, line);
    const { stats } = matchRoutes([f], [entry({ name: 'Alpha Oil Pipeline - Phase 2' })]);
    assert.equal(stats.matched, 1);
  });

  test('rejects a same-name route whose ends are nowhere near the registry points', () => {
    const far = bentLine(80, 40, 81, 41);
    const { routes, stats, rejected } = matchRoutes([feature({}, far)], [entry()]);
    assert.equal(stats.matched, 0);
    assert.equal(stats.rejectedByEndpoints, 1);
    assert.deepEqual(rejected, ['alpha-oil-pipeline-xx']);
    assert.deepEqual(routes, {});
  });

  test('accepts ends up to 100 km off only when the lengths agree within 3%', () => {
    // ~55 km north of the registry start (0.5 deg), beyond the tight gate, inside the loose one.
    const shifted = bentLine(20, 10.5, 21, 11.5);
    const agree = matchRoutes([feature({ LengthMergedKm: '101' }, shifted)], [entry()]);
    assert.equal(agree.stats.matched, 1);
    const disagree = matchRoutes([feature({ LengthMergedKm: '140' }, shifted)], [entry()]);
    assert.equal(disagree.stats.matched, 0);
  });

  test('chooses the best of several same-name records and reports the ambiguity', () => {
    const good = feature({ ProjectID: 'P1' }, line);
    const other = feature({ ProjectID: 'P2' }, bentLine(20.05, 10.05, 21.05, 11.05));
    const { stats } = matchRoutes([other, good], [entry()]);
    assert.equal(stats.matched, 1);
    assert.equal(stats.multiplePass, 1);
  });

  test('skips records with no geometry and leaves the pipeline unmatched', () => {
    const { routes, stats } = matchRoutes([feature({ RouteAccuracy: 'no route' }, null)], [entry()]);
    assert.deepEqual(routes, {});
    assert.equal(stats.rejectedByEndpoints, 1);
  });

  test('does not ship a route that simplifies to a straight line', () => {
    const straight = [[20, 10], [20.5, 10.5], [21, 11]];
    const { routes, stats } = matchRoutes([feature({}, straight)], [entry()]);
    assert.deepEqual(routes, {});
    assert.equal(stats.straightOnly, 1);
  });

  test('an override merges several GEM records and reports its checks', () => {
    const a = feature({ ProjectID: 'PA', PipelineName: 'Other A', RouteAccuracy: 'high' }, bentLine(20, 10, 20.5, 10.5));
    const b = feature({ ProjectID: 'PB', PipelineName: 'Other B', RouteAccuracy: 'low', LengthMergedKm: '50' }, bentLine(20.5, 10.5, 21, 11));
    const { routes, stats, overrideChecks } = matchRoutes([a, b], [entry({ name: 'Curated Name' })], { 'alpha-oil-pipeline-xx': ['PA', 'PB'] });
    assert.equal(stats.viaOverride, 1);
    assert.equal(routes['alpha-oil-pipeline-xx'].lines.length, 2);
    assert.equal(routes['alpha-oil-pipeline-xx'].accuracy, 'low', 'merged route takes the worst grade');
    assert.ok(overrideChecks['alpha-oil-pipeline-xx'].endErrKm <= ENDPOINT_TOLERANCE_KM);
    assert.equal(overrideChecks['alpha-oil-pipeline-xx'].lengthRatio, 1.5);
  });

  test('an override with only some of its ProjectIDs present is left on the straight line and reported', () => {
    const a = feature({ ProjectID: 'PA', PipelineName: 'Other A' }, bentLine(20, 10, 20.5, 10.5));
    const { routes, stats, incompleteOverrides } = matchRoutes([a], [entry({ name: 'Curated Name' })], { 'alpha-oil-pipeline-xx': ['PA', 'PB'] });
    assert.deepEqual(routes, {}, 'a partial route must not be published as the whole pipeline');
    assert.equal(stats.incompleteOverride, 1);
    assert.deepEqual(incompleteOverrides, { 'alpha-oil-pipeline-xx': ['PB'] });
  });

  test('an override whose ProjectID exists but has no geometry counts as missing', () => {
    const a = feature({ ProjectID: 'PA', PipelineName: 'Other A' }, bentLine(20, 10, 20.5, 10.5));
    const b = feature({ ProjectID: 'PB', PipelineName: 'Other B', RouteAccuracy: 'no route' }, null);
    const { routes, incompleteOverrides } = matchRoutes([a, b], [entry({ name: 'Curated Name' })], { 'alpha-oil-pipeline-xx': ['PA', 'PB'] });
    assert.deepEqual(routes, {});
    assert.deepEqual(incompleteOverrides, { 'alpha-oil-pipeline-xx': ['PB'] });
  });

  test('keeps a route split into two-vertex pieces that bend where they meet', () => {
    const f = {
      type: 'Feature',
      properties: { ProjectID: 'P1', PipelineName: 'Alpha Oil Pipeline', SegmentName: '', RouteAccuracy: 'high', LengthMergedKm: '100' },
      geometry: { type: 'MultiLineString', coordinates: [[[20, 10], [20.5, 11]], [[20.5, 11], [21, 11]]] },
    };
    const { routes, stats } = matchRoutes([f], [entry()]);
    assert.equal(stats.straightOnly, 0);
    assert.equal(routes['alpha-oil-pipeline-xx'].lines.length, 2);
  });

  test('an override naming an unknown ProjectID leaves the pipeline on its straight line', () => {
    const { routes, stats } = matchRoutes([], [entry()], { 'alpha-oil-pipeline-xx': ['P9999'] });
    assert.deepEqual(routes, {});
    assert.equal(stats.incompleteOverride, 1);
  });
});

describe('curated route reach', () => {
  // Route runs from (20,10) to (21,11); the registry start is moved about 150 km away.
  const far = entry({ name: 'Curated Name', startPoint: { lat: 10, lon: 18.63 } });
  const route = () => [feature({ ProjectID: 'PA', PipelineName: 'Other A' }, bentLine(20, 10, 21, 11))];

  test('a curated route that misses a registry end point by more than 100 km is not published', () => {
    const { routes, stats, overridesTooFar } = matchRoutes(route(), [far], { 'alpha-oil-pipeline-xx': ['PA'] });
    assert.deepEqual(routes, {});
    assert.equal(stats.overrideTooFar, 1);
    assert.ok(overridesTooFar['alpha-oil-pipeline-xx'] > LOOSE_ENDPOINT_TOLERANCE_KM);
  });

  test('a reviewed tolerance with a reason lets it through', () => {
    const map = { 'alpha-oil-pipeline-xx': { projects: ['PA'], endpointToleranceKm: 160, reason: 'registry start is off' } };
    const { routes } = matchRoutes(route(), [far], map);
    assert.ok(routes['alpha-oil-pipeline-xx']);
  });

  test('the GEM copy of a curated pipeline that failed the reach check keeps its own route', () => {
    const gemCopy = entry();
    const { routes, duplicates } = matchRoutes(
      [feature({ ProjectID: 'P1' }, bentLine(20, 10, 21, 11))],
      [gemCopy, { ...far, id: 'alpha' }],
      { alpha: ['P1'] },
    );
    assert.equal(routes.alpha, undefined);
    assert.ok(routes['alpha-oil-pipeline-xx']);
    assert.deepEqual(duplicates, {});
  });

  test('reach is measured to the nearest route point, not to a line end', () => {
    // Registry end point in the middle of the second of two lines: close to the route, far from any line end.
    const lines = [bentLine(20, 10, 21, 11), bentLine(21, 11, 23, 11)];
    assert.ok(routeReachKm(lines, { lat: 10, lon: 20 }, { lat: 11.5, lon: 22 }) < 20);
    assert.ok(endpointErrorKm(lines, { lat: 10, lon: 20 }, { lat: 11.5, lon: 22 }) > 100);
  });

  test('overrideSpec requires a reason to raise the tolerance and caps it', () => {
    assert.deepEqual(overrideSpec(['PA'], 'x'), { projects: ['PA'], toleranceKm: LOOSE_ENDPOINT_TOLERANCE_KM });
    assert.throws(() => overrideSpec({ projects: ['PA'], endpointToleranceKm: 150 }, 'x'), /without a reason/);
    assert.throws(() => overrideSpec({ projects: ['PA'], endpointToleranceKm: 900, reason: 'r' }, 'x'), /above/);
    assert.throws(() => overrideSpec({ projects: [] }, 'x'), /no projects/);
  });
});

describe('dropRepeatedSegments', () => {
  test('removes a line repeated by a second record', () => {
    const l = [[0, 0], [1, 1], [2, 0]];
    assert.deepEqual(dropRepeatedSegments([l, [...l]]), [l]);
  });
  test('treats a segment drawn backwards as the same segment', () => {
    assert.deepEqual(dropRepeatedSegments([[[0, 0], [1, 1]], [[1, 1], [0, 0]]]), [[[0, 0], [1, 1]]]);
  });
  test('splits a line where a repeated stretch is removed and keeps the rest', () => {
    const out = dropRepeatedSegments([[[0, 0], [1, 0]], [[3, 0], [2, 0], [1, 0], [0, 0], [0, 1], [0, 2]]]);
    assert.deepEqual(out, [[[0, 0], [1, 0]], [[3, 0], [2, 0], [1, 0]], [[0, 0], [0, 1], [0, 2]]]);
  });
  test('drops zero-length segments left by rounding', () => {
    assert.deepEqual(dropRepeatedSegments([[[0, 0], [0, 0], [1, 1]]]), [[[0, 0], [1, 1]]]);
  });
  test('a route whose records repeat each other ships each stretch once', () => {
    const l = bentLine(20, 10, 21, 11);
    const f = { type: 'Feature', properties: { ProjectID: 'P1', PipelineName: 'Alpha Oil Pipeline', SegmentName: '', RouteAccuracy: 'high', LengthMergedKm: '100' },
      geometry: { type: 'MultiLineString', coordinates: [l, l, l] } };
    const { routes } = matchRoutes([f], [entry()]);
    assert.equal(routes['alpha-oil-pipeline-xx'].lines.length, 1);
  });
});

describe('duplicates of curated entries', () => {
  const line = bentLine(20, 10, 21, 11);
  const gemCopy = entry({ id: 'alpha-oil-pipeline-xx' });
  const curated = entry({ id: 'alpha', name: 'Alpha (curated name)' });

  test('a GEM copy of a curated pipeline gets no route and is recorded as its duplicate', () => {
    const { routes, duplicates, stats } = matchRoutes([feature({ ProjectID: 'P1' }, line)], [gemCopy, curated], { alpha: ['P1'] });
    assert.ok(routes.alpha, 'curated entry keeps the route');
    assert.equal(routes['alpha-oil-pipeline-xx'], undefined);
    assert.deepEqual(duplicates, { 'alpha-oil-pipeline-xx': 'alpha' });
    assert.equal(stats.duplicateOfCurated, 1);
  });

  test('is not a duplicate when the curated mapping was incomplete and drew nothing', () => {
    const { routes, duplicates } = matchRoutes([feature({ ProjectID: 'P1' }, line)], [gemCopy, curated], { alpha: ['P1', 'P-missing'] });
    assert.ok(routes['alpha-oil-pipeline-xx'], 'GEM copy keeps its own route');
    assert.deepEqual(duplicates, {});
  });

  test('prefers the same-name record whose length agrees over a closer expansion line', () => {
    const main = feature({ ProjectID: 'PMAIN', LengthMergedKm: '100' }, bentLine(20, 10, 21, 11.05));
    const expansion = feature({ ProjectID: 'PEXP', SegmentName: '', LengthMergedKm: '70' }, line);
    const { routes } = matchRoutes([expansion, main], [gemCopy]);
    const last = routes['alpha-oil-pipeline-xx'].lines[0].at(-1);
    assert.equal(last[1], 11.05, 'took the main line, not the expansion');
  });

  test('records a straight-line GEM copy as a duplicate of its curated multi-segment pipeline', () => {
    const straightSegment = feature({ ProjectID: 'P1', PipelineName: 'Alpha Oil Pipeline' }, [[20, 10], [20.5, 10.5]]);
    const bentSegment = feature({ ProjectID: 'P2', PipelineName: 'Other Segment' }, bentLine(20.5, 10.5, 21, 11));
    const straightGemCopy = entry({ id: 'alpha-oil-pipeline-xx', endPoint: { lat: 10.5, lon: 20.5 } });
    const { routes, duplicates, stats } = matchRoutes([straightSegment, bentSegment], [straightGemCopy, curated], { alpha: ['P1', 'P2'] });
    assert.ok(routes.alpha, 'curated multi-segment route is published');
    assert.equal(routes['alpha-oil-pipeline-xx'], undefined);
    assert.deepEqual(duplicates, { 'alpha-oil-pipeline-xx': 'alpha' });
    assert.equal(stats.duplicateOfCurated, 1);
  });
});

describe('helpers', () => {
  test('endpointErrorKm tries both directions and returns the worse end', () => {
    const lines = [bentLine(21, 11, 20, 10)]; // drawn end-to-start
    const err = endpointErrorKm(lines, { lat: 10, lon: 20 }, { lat: 11, lon: 21 });
    assert.ok(err < 1);
  });

  test('endpointErrorKm handles large MultiLineStrings without overflowing the call stack', () => {
    /** @type {Array<Array<[number, number]>>} */
    const many = Array.from({ length: 70_000 }, (_, i) => [[20 + i * 0.00001, 10], [21, 11]]);
    const err = endpointErrorKm(many, { lat: 10, lon: 20 }, { lat: 11, lon: 21 });
    assert.ok(err < 1);
  });

  test('lengthAgrees is false when either length is missing', () => {
    assert.equal(lengthAgrees({ properties: {} }, { lengthKm: 100 }), false);
    assert.equal(lengthAgrees({ properties: { LengthMergedKm: '100' } }, {}), false);
  });

  test('overrideSpec rejects non-finite or non-positive endpointToleranceKm', () => {
    assert.throws(() => overrideSpec({ projects: ['PA'], endpointToleranceKm: Number.NaN, reason: 'r' }, 'x'), /invalid endpointToleranceKm/);
    assert.throws(() => overrideSpec({ projects: ['PA'], endpointToleranceKm: 0, reason: 'r' }, 'x'), /invalid endpointToleranceKm/);
  });

  test('loadRouteOverrides returns {} on ENOENT but throws on malformed JSON', () => {
    const dir = mkdtempSync(resolve(tmpdir(), 'wm-route-map-'));
    try {
      assert.deepEqual(loadRouteOverrides(resolve(dir, 'missing.json'), 'oil'), {});
      const badFile = resolve(dir, 'bad.json');
      writeFileSync(badFile, '{ "oil": { "cpc": ["P0646",] } }');
      assert.throws(() => loadRouteOverrides(badFile, 'oil'), SyntaxError);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('shipped routes file', () => {
  const routesFile = JSON.parse(readFileSync(resolve(__dirname, '../src/data/pipeline-routes-oil.json'), 'utf8'));
  const registry = JSON.parse(readFileSync(resolve(__dirname, '../scripts/data/pipelines-oil.json'), 'utf8')).pipelines;
  const routeMap = JSON.parse(readFileSync(resolve(__dirname, '../scripts/data/pipeline-route-map.json'), 'utf8'));

  test('names its source and release', () => {
    assert.match(routesFile.source, /Global Energy Monitor/);
    assert.match(routesFile.source, /CC BY 4\.0/);
    assert.notEqual(routesFile.release, 'unspecified');
  });

  test('every route id exists in the registry', () => {
    for (const id of Object.keys(routesFile.routes)) assert.ok(registry[id], `route for unknown registry id ${id}`);
  });

  test('every duplicate points at a curated entry that has a route and is in the registry', () => {
    for (const [id, curated] of Object.entries(routesFile.duplicates ?? {})) {
      assert.ok(registry[id], `duplicate ${id} not in registry`);
      assert.ok(registry[curated], `curated ${curated} not in registry`);
      assert.ok(routesFile.routes[curated], `curated ${curated} has no route`);
      assert.equal(routesFile.routes[id], undefined, `duplicate ${id} still has a route`);
    }
  });

  test('every curated mapping id exists in the registry and parses', () => {
    for (const [id, v] of Object.entries(routeMap.oil)) {
      assert.ok(registry[id], `mapping for unknown registry id ${id}`);
      assert.doesNotThrow(() => overrideSpec(v, id));
    }
  });

  test('every curated route reaches its registry end points within its tolerance', () => {
    for (const [id, v] of Object.entries(routeMap.oil)) {
      const r = routesFile.routes[id];
      if (!r) continue;
      const reach = routeReachKm(r.lines, registry[id].startPoint, registry[id].endPoint);
      // Shipped lines are simplified to ~1 km, so allow that on top of the tolerance.
      assert.ok(reach <= /** @type {any} */ (overrideSpec(v, id)).toleranceKm + 2, `${id} is ${Math.round(reach)} km from a registry end point`);
    }
  });

  test('no route draws the same segment twice', () => {
    for (const [id, r] of Object.entries(routesFile.routes)) {
      const seen = new Set();
      for (const l of r.lines) for (let i = 1; i < l.length; i++) {
        const a = l[i - 1].join(','), b = l[i].join(',');
        const key = a < b ? `${a}|${b}` : `${b}|${a}`;
        assert.ok(!seen.has(key), `${id} repeats segment ${key}`);
        seen.add(key);
      }
    }
  });

  test('every route has valid [lon, lat] vertices and at least one real bend', () => {
    for (const [id, r] of Object.entries(routesFile.routes)) {
      assert.ok(r.lines.length >= 1, id);
      assert.ok(r.lines.length > 1 || r.lines.some((l) => l.length > 2), `${id} has no bend`);
      for (const l of r.lines) for (const [lon, lat] of l) {
        assert.ok(lon >= -180 && lon <= 180 && lat >= -90 && lat <= 90, `${id} vertex out of range`);
      }
    }
  });

  test('stays inside the size budget for an on-demand file', () => {
    const bytes = readFileSync(resolve(__dirname, '../src/data/pipeline-routes-oil.json')).length;
    assert.ok(bytes < 400_000, `routes file is ${bytes} bytes`);
  });
});
